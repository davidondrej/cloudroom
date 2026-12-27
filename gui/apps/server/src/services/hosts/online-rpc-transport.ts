import { randomUUID } from "node:crypto";
import { getHost, getSessionById } from "@cloudroom/db";
import type {
  HostDaemonOnlineRpcResponseMessage,
  HostDaemonRpcCommand,
} from "@cloudroom/host-daemon-contract";
import { ApiError } from "../../errors.js";
import type { WorkSessionDeps } from "../../types.js";
import { HostOnlineRpcCancelledError } from "../../ws/hub.js";
import { cloudroom, localBurnCoach } from "../cloudroom/commands.js";
import { inactiveHostUnavailableDetails } from "../lib/lifecycle-api-errors.js";
import {
  takesInstructions,
  withInstructionInput,
} from "../threads/custom-instructions.js";

const LIVENESS_POLL_INTERVAL_MS = 250;

export interface RpcDispatchArgs {
  command: HostDaemonRpcCommand;
  hostId: string;
  onSent?: (sessionId: string) => void;
  signal?: AbortSignal;
  timeoutMs: number;
}

// Commands to a host leave in the order they were made, also after a wait,
// so a cancel never overtakes the command it cancels (#2171).
const sendTailsByHub = new WeakMap<object, Map<string, Promise<void>>>();

function getSendTailMap(hub: object): Map<string, Promise<void>> {
  let byHost = sendTailsByHub.get(hub);
  if (!byHost) {
    byHost = new Map();
    sendTailsByHub.set(hub, byHost);
  }
  return byHost;
}

export function assertRpcNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new HostOnlineRpcCancelledError();
  }
}

function abortablePause(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new HostOnlineRpcCancelledError());
  }
  return new Promise<void>((resolve, reject) => {
    const handleAbort = () => {
      clearTimeout(timer);
      reject(new HostOnlineRpcCancelledError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", handleAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", handleAbort, { once: true });
  });
}

function loadActiveDaemonSession(
  deps: Pick<WorkSessionDeps, "db" | "hub">,
  hostId: string,
) {
  const sessionId = deps.hub.getDaemonSessionIdForHost(hostId);
  if (!sessionId) {
    return null;
  }
  const session = getSessionById(deps.db, { sessionId });
  if (!session || session.status !== "active") {
    return null;
  }
  const effectiveLeaseExpiresAt = deps.hub.getEffectiveDaemonLeaseExpiresAt(
    session.id,
    session.leaseExpiresAt,
  );
  return { session, effectiveLeaseExpiresAt };
}

export function silentDaemonSession(
  deps: Pick<WorkSessionDeps, "db" | "hub">,
  hostId: string,
) {
  const active = loadActiveDaemonSession(deps, hostId);
  if (!active || active.effectiveLeaseExpiresAt > Date.now()) {
    return null;
  }
  return {
    ...active.session,
    leaseExpiresAt: active.effectiveLeaseExpiresAt,
  };
}

/** Whether the host's daemon sent anything since `since`: every message renews its lease (#3493). */
export function daemonSpokeSince(
  deps: Pick<WorkSessionDeps, "db" | "hub">,
  hostId: string,
  since: number,
): boolean {
  const active = loadActiveDaemonSession(deps, hostId);
  if (!active) {
    return false;
  }
  const lastHeardAt =
    active.effectiveLeaseExpiresAt - active.session.leaseTimeoutMs;
  return lastHeardAt >= since;
}

// Every daemon message renews its lease, and the daemon drops a socket after
// that much silence, but the server keeps it until a close arrives, so the
// machine still lists as connected. A command sent into it waits out its
// timeout with its delivery unknown (#2171). Wait up to one more lease for the
// daemon to speak, and send nothing if it stays silent, as terminals do (#1631).
async function waitUntilDaemonAnswers(
  deps: Pick<WorkSessionDeps, "db" | "hub">,
  args: RpcDispatchArgs,
  startedAt: number,
): Promise<void> {
  while (true) {
    assertRpcNotAborted(args.signal);
    const silent = silentDaemonSession(deps, args.hostId);
    if (silent === null) {
      return;
    }
    const now = Date.now();
    const waitLimitMs = Math.min(args.timeoutMs, silent.leaseTimeoutMs);
    if (now - startedAt >= waitLimitMs) {
      const host = getHost(deps.db, args.hostId);
      const silentSeconds = Math.round(
        (now - silent.leaseExpiresAt + silent.leaseTimeoutMs) / 1_000,
      );
      throw new ApiError(
        502,
        "host_unavailable",
        `${host?.name ?? "The machine"} has sent nothing for ${silentSeconds} s, so its connection is stale. Nothing was sent to it (step: ${args.command.type}). Check that it is awake and online, then try again.`,
        {
          details: inactiveHostUnavailableDetails(
            "disconnected",
            host ?? undefined,
          ),
          retryable: false,
        },
      );
    }
    await abortablePause(LIVENESS_POLL_INTERVAL_MS, args.signal);
  }
}

function prepareBurnCoachDispatch(
  deps: Pick<WorkSessionDeps, "db">,
  args: RpcDispatchArgs,
): { command: HostDaemonRpcCommand; onSent?: (sessionId: string) => void } {
  // Check after any host wait, so queued child reports share one cooldown.
  // Only the outgoing Local prompt gets the note. Keep the saved message unchanged.
  const { command, onSent } = args;
  if (command.type !== "thread.start" && command.type !== "turn.submit") {
    return { command, ...(onSent ? { onSent } : {}) };
  }
  const coach = localBurnCoach(deps.db, command.threadId);
  if (!coach || !takesInstructions(command.input)) {
    return { command, ...(onSent ? { onSent } : {}) };
  }
  const augmented = withInstructionInput(command, [
    ...command.input,
    {
      type: "text",
      text: `\n${coach.note}`,
      mentions: [],
      visibility: "agent-only",
    },
  ]);
  return {
    command: { ...command, ...augmented },
    onSent: (sessionId) => {
      coach.sent();
      onSent?.(sessionId);
    },
  };
}

export function dispatchHostOnlineRpc(
  deps: WorkSessionDeps,
  args: RpcDispatchArgs,
  requestId: string = randomUUID(),
): Promise<HostDaemonOnlineRpcResponseMessage> {
  if (args.signal?.aborted) {
    return Promise.reject(new HostOnlineRpcCancelledError());
  }

  const sendNow = () => {
    if (args.signal?.aborted) {
      return Promise.reject(new HostOnlineRpcCancelledError());
    }
    const { command, onSent } = prepareBurnCoachDispatch(deps, args);
    if (
      (command.type === "thread.start" || command.type === "turn.submit") &&
      command.bridgeLaunch.pluginId === "provider-uncensored"
    ) {
      cloudroom(deps).sandboxes.assertUncensoredGrant(command.options.providerOptions.uncensored);
    }
    return deps.hub.requestHostOnlineRpc({
      hostId: args.hostId,
      message: {
        type: "host-rpc.request",
        requestId,
        command,
      },
      ...(onSent ? { onSent } : {}),
      ...(args.signal ? { signal: args.signal } : {}),
      timeoutMs: args.timeoutMs,
    });
  };

  const tails = getSendTailMap(deps.hub);
  const previous = tails.get(args.hostId);
  if (
    previous === undefined &&
    silentDaemonSession(deps, args.hostId) === null
  ) {
    return sendNow();
  }

  const queuedAt = Date.now();
  // Resolves once sent, not once answered, so the next command can follow.
  const sendTicket = (previous ?? Promise.resolve()).then(async () => {
    assertRpcNotAborted(args.signal);
    await waitUntilDaemonAnswers(deps, args, queuedAt);
    assertRpcNotAborted(args.signal);
    return { replyPromise: sendNow() };
  });

  const tailMarker = sendTicket.then(
    () => undefined,
    () => undefined,
  );
  tails.set(args.hostId, tailMarker);
  void tailMarker.then(() => {
    if (tails.get(args.hostId) === tailMarker) {
      tails.delete(args.hostId);
    }
  });

  return sendTicket.then(({ replyPromise }) => replyPromise);
}
