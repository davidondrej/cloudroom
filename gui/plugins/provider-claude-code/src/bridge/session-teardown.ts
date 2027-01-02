import {
  BRIDGE_NOTIFICATION_METHODS,
  THREAD_DELTA_NOTIFICATION_METHOD,
  type ThreadDelta,
} from "@cloudroom/plugin-sdk/provider-bridge";
import type { ClaudeSessionLifecycle } from "./session-lifecycle.js";
import type {
  BridgeIoChannel,
  ClaudeSessionRestart,
  ThreadAttachment,
} from "./types.js";

export interface TeardownRegistries {
  attachments: Map<string, ThreadAttachment>;
  closingSessions: Map<string, Promise<void>>;
  createSession: (attachment: ThreadAttachment) => ClaudeSessionLifecycle;
  io: BridgeIoChannel;
  sendSessionReset: (threadId: string) => void;
  sendThreadIdentity: (threadId: string, providerThreadId: string) => void;
  startResidentSession: (
    attachment: ThreadAttachment,
    resumeProviderThreadId?: string,
  ) => ClaudeSessionLifecycle;
  stopRequestedThreads: Set<string>;
  unconfirmedStops: Map<string, Set<ClaudeSessionLifecycle>>;
}

function sendDeltas(
  io: BridgeIoChannel,
  threadId: string,
  deltas: readonly ThreadDelta[],
): void {
  if (deltas.length === 0) return;
  io.send({
    jsonrpc: "2.0",
    method: THREAD_DELTA_NOTIFICATION_METHOD,
    params: { deltas: [...deltas], threadId },
  });
}

/** Warn instead of failing the next turn when a closing stop fails (#1364). */
export function warnSessionStopFailed(
  io: BridgeIoChannel,
  threadId: string,
  error: unknown,
): void {
  sendDeltas(io, threadId, [
    {
      category: "general",
      kind: "provider.warning",
      summary: error instanceof Error ? error.message : String(error),
    },
  ]);
}

export function emitSessionReplacement(args: {
  io: BridgeIoChannel;
  providerThreadId: string | null;
  reason: string;
  session: ClaudeSessionLifecycle;
  showRuntimeNote?: boolean;
  threadId: string;
}): void {
  sendDeltas(
    args.io,
    args.threadId,
    args.session.translator.buildSessionSettlementDeltas(args.threadId),
  );
  args.io.send({
    jsonrpc: "2.0",
    method: BRIDGE_NOTIFICATION_METHODS.sessionReplaced,
    params: {
      contextLost: false,
      providerThreadId: args.providerThreadId,
      reason: args.reason,
      showRuntimeNote: args.showRuntimeNote ?? false,
      threadId: args.threadId,
    },
  });
}

export function holdUnconfirmedStop(
  reg: TeardownRegistries,
  threadId: string,
  session: ClaudeSessionLifecycle,
): void {
  let set = reg.unconfirmedStops.get(threadId);
  if (!set) {
    set = new Set();
    reg.unconfirmedStops.set(threadId, set);
  }
  set.add(session);
}

/** Retries unconfirmed Windows stops before resuming or closing (#3108). */
export async function retryUnconfirmedSessionStops(
  reg: TeardownRegistries,
  threadId: string,
  beforeTurn = false,
): Promise<void> {
  const held = reg.unconfirmedStops.get(threadId);
  if (!held) return;
  const outcomes = await Promise.allSettled(
    Array.from(held, async (session) => {
      await session.session.stop();
      held.delete(session);
      session.sendEndedTasks();
    }),
  );
  if (held.size === 0) reg.unconfirmedStops.delete(threadId);

  const failed = outcomes.find(
    (item): item is PromiseRejectedResult => item.status === "rejected",
  );
  if (!failed) return;
  if ([...held].some((s) => s.session.isRunning())) {
    throw new Error(
      "An earlier Claude process for this thread is still running, and Cloudroom is stopping it. Try again in a moment.",
    );
  }
  if (beforeTurn && [...held].every((s) => s.session.claudeExited())) {
    for (const s of held) s.sendEndedTasks();
    return;
  }
  const reason =
    failed.reason instanceof Error
      ? failed.reason.message
      : String(failed.reason);
  throw new Error(`${reason} Restart Cloudroom to try again.`);
}

export async function closeThreadSession(
  reg: TeardownRegistries,
  args: {
    graceful?: boolean;
    gracefulTimeoutMs?: number;
    message: string;
    notifyHost?: boolean;
    threadId: string;
  },
): Promise<void> {
  const inFlight = reg.closingSessions.get(args.threadId);
  if (inFlight) return inFlight;

  const attachment = reg.attachments.get(args.threadId);
  if (!attachment) return retryUnconfirmedSessionStops(reg, args.threadId);

  attachment.closing = true;
  reg.stopRequestedThreads.delete(args.threadId);
  const session = attachment.residentSession;
  session?.markClosing(args.message, args.notifyHost === true);

  const promise = Promise.resolve()
    .then(async () => {
      if (session) {
        await session
          .closeTransport(args.graceful !== false, args.gracefulTimeoutMs)
          .catch((err: unknown) => {
            if (process.platform === "win32") {
              holdUnconfirmedStop(reg, args.threadId, session);
              warnSessionStopFailed(reg.io, args.threadId, err);
            }
            throw err;
          });
        session.sendEndedTasks();
      }
      await retryUnconfirmedSessionStops(reg, args.threadId);
    })
    .then(
      () => {
        if (reg.attachments.get(args.threadId) === attachment) {
          reg.attachments.delete(args.threadId);
        }
      },
      (err: unknown) => {
        attachment.closing = false;
        attachment.residentSession = null;
        throw err;
      },
    )
    .finally(() => {
      reg.closingSessions.delete(args.threadId);
    });

  reg.closingSessions.set(args.threadId, promise);
  return promise;
}

export async function closeReplacedThreadSession(
  reg: TeardownRegistries,
  threadId: string,
): Promise<void> {
  const attachment = reg.attachments.get(threadId);
  const task = closeThreadSession(reg, {
    graceful: false,
    message: "Thread session replaced while awaiting permission approval",
    notifyHost: true,
    threadId,
  });
  await (process.platform === "win32" ? task.catch(() => {}) : task);
  if (reg.attachments.get(threadId) === attachment) {
    reg.attachments.delete(threadId);
  }
}

export function replaceThreadSession(
  reg: TeardownRegistries,
  args: {
    attachment: ThreadAttachment;
    providerThreadId: string;
    restart: ClaudeSessionRestart;
    session: ClaudeSessionLifecycle;
    threadId: string;
  },
): ClaudeSessionLifecycle {
  // Surface a runtime note when restarting a live session stops background work (#4559).
  const hasLiveTasks =
    !args.session.streamEnded &&
    args.session.translator.runningTaskIds(args.threadId).length > 0;
  const effectiveRestart: ClaudeSessionRestart = hasLiveTasks
    ? {
        reason: `${args.restart.reason.replace(/\.?$/, ".")} Claude's running background commands and agents were stopped.`,
        showRuntimeNote: true,
      }
    : args.restart;

  args.session.markClosing(effectiveRestart.reason, true);
  emitSessionReplacement({
    io: reg.io,
    providerThreadId: args.providerThreadId,
    reason: effectiveRestart.reason,
    session: args.session,
    showRuntimeNote: effectiveRestart.showRuntimeNote,
    threadId: args.threadId,
  });
  if (process.platform === "win32") {
    holdUnconfirmedStop(reg, args.threadId, args.session);
    void args.session.session.stop().catch((err: unknown) => {
      warnSessionStopFailed(reg.io, args.threadId, err);
    });
  } else {
    void args.session.session.stop();
  }

  const replacement = reg.createSession(args.attachment);
  args.attachment.residentSession = replacement;
  reg.startResidentSession(args.attachment, args.providerThreadId);
  // A session Claude never saved restarts under a new ID (#568).
  reg.sendThreadIdentity(
    args.threadId,
    args.attachment.providerThreadId ?? args.providerThreadId,
  );
  reg.sendSessionReset(args.threadId);
  return replacement;
}
