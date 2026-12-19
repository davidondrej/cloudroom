import { localBurnCoach } from "../cloudroom/commands.js";
import { takesInstructions, withInstructionInput } from "../threads/custom-instructions.js";
import { hostCommandMayWake } from "./wake-policy.js";
import { isHostCleanupAllowed } from "./cleanup-context.js";
import { assertMachineLifecycleAdmission } from "../machines/lifecycle.js";
import { getHost, getSessionById, getThread } from "@cloudroom/db";
import { stripTextGitUrlCredentials } from "@cloudroom/domain";
import { randomUUID } from "node:crypto";
import {
  type HostDaemonOnlineRpcResponseMessage,
  type HostDaemonOnlineRpcResultForCommand,
  type HostDaemonRetryableOnlineRpcCommand,
  parseHostDaemonRpcResultForCommand,
  type HostDaemonRpcCommand,
  type HostDaemonRpcResultForCommand,
} from "@cloudroom/host-daemon-contract";
import { ApiError } from "../../errors.js";
import type { WorkSessionDeps } from "../../types.js";
import {
  HostOnlineRpcCancelledError,
  HostOnlineRpcTimeoutError,
  HostOnlineRpcUnavailableError,
} from "../../ws/hub.js";
import { ensureHostSessionReadyForWork } from "./host-lifecycle.js";
import {
  inactiveHostUnavailableDetails,
  isSuspendedHostUnavailableError,
} from "../lib/lifecycle-api-errors.js";
import { DAEMON_SETUP_DISCONNECT_GRACE_MS } from "../../constants.js";

const HOST_DAEMON_REGISTRATION_WAIT_MS = 1_000;
// A Local thread start rides out a daemon or relay blip instead of failing
// with "Host is not connected" (#879).
const THREAD_START_HOST_WAIT_MS = DAEMON_SETUP_DISCONNECT_GRACE_MS;
export const HOST_CONNECTION_INTERRUPTED = "host_connection_interrupted";

interface CallHostOnlineRpcArgs<TCommand extends HostDaemonRpcCommand> {
  command: TCommand;
  hostId: string;
  onSent?: (sessionId: string) => void;
  signal?: AbortSignal;
  timeoutMs: number;
}

interface CallHostRetryableOnlineRpcArgs<
  TCommand extends HostDaemonRetryableOnlineRpcCommand,
> {
  command: TCommand;
  hostId: string;
  onSent?: () => void;
  signal?: AbortSignal;
  timeoutMs: number;
}

export function callHostOnlineRpc<TCommand extends HostDaemonRpcCommand>(
  deps: WorkSessionDeps,
  args: CallHostOnlineRpcArgs<TCommand>,
): Promise<HostDaemonRpcResultForCommand<TCommand>>;
export async function callHostOnlineRpc(
  deps: WorkSessionDeps,
  args: CallHostOnlineRpcArgs<HostDaemonRpcCommand>,
): Promise<HostDaemonRpcResultForCommand> {
  throwIfAborted(args.signal);
  assertHostActiveForRead(deps, args);
  return callHostOnlineRpcWithRetry(deps, args, {
    retryOnTransportFailure: false,
    waitForTransportFailure: false,
  });
}

export function callHostOnlineRpcForWork<TCommand extends HostDaemonRpcCommand>(
  deps: WorkSessionDeps,
  args: CallHostOnlineRpcArgs<TCommand>,
): Promise<HostDaemonRpcResultForCommand<TCommand>>;
export async function callHostOnlineRpcForWork(
  deps: WorkSessionDeps,
  args: CallHostOnlineRpcArgs<HostDaemonRpcCommand>,
): Promise<HostDaemonRpcResultForCommand> {
  throwIfAborted(args.signal);
  await prepareHostForWork(deps, args, false);
  throwIfAborted(args.signal);
  return callHostOnlineRpcWithRetry(deps, args, {
    retryOnTransportFailure: false,
    waitForTransportFailure: false,
  });
}

export function callHostRetryableOnlineRpc<
  TCommand extends HostDaemonRetryableOnlineRpcCommand,
>(
  deps: WorkSessionDeps,
  args: CallHostRetryableOnlineRpcArgs<TCommand>,
): Promise<HostDaemonOnlineRpcResultForCommand<TCommand>>;
export async function callHostRetryableOnlineRpc(
  deps: WorkSessionDeps,
  args: CallHostRetryableOnlineRpcArgs<HostDaemonRetryableOnlineRpcCommand>,
): Promise<HostDaemonOnlineRpcResultForCommand> {
  assertHostActiveForRead(deps, args);
  return callHostOnlineRpcWithRetry(deps, args, {
    retryOnTransportFailure: true,
    waitForTransportFailure: false,
  });
}

export function callHostRetryableOnlineRpcForWork<
  TCommand extends HostDaemonRetryableOnlineRpcCommand,
>(
  deps: WorkSessionDeps,
  args: CallHostRetryableOnlineRpcArgs<TCommand>,
): Promise<HostDaemonOnlineRpcResultForCommand<TCommand>>;
export async function callHostRetryableOnlineRpcForWork(
  deps: WorkSessionDeps,
  args: CallHostRetryableOnlineRpcArgs<HostDaemonRetryableOnlineRpcCommand>,
): Promise<HostDaemonOnlineRpcResultForCommand> {
  await prepareHostForWork(deps, args, true);
  return callHostOnlineRpcWithRetry(deps, args, {
    retryOnTransportFailure: true,
    waitForTransportFailure: true,
  });
}

function isCleanupRpc(
  deps: WorkSessionDeps,
  args: CallHostOnlineRpcArgs<HostDaemonRpcCommand>,
): boolean {
  return (
    getHost(deps.db, args.hostId)?.phase === "removing" &&
    isHostCleanupAllowed(deps, args.hostId) &&
    (args.command.type === "plugin.host.call" ||
      (args.command.type === "environment.hook.run" &&
        args.command.kind === "teardown"))
  );
}

function assertHostActiveForRead(
  deps: WorkSessionDeps,
  args: CallHostOnlineRpcArgs<HostDaemonRpcCommand>,
): void {
  if (
    isCleanupRpc(deps, args) ||
    args.command.type === "thread.stop" ||
    args.command.type === "thread.storage.delete" ||
    args.command.type === "environment.hook.cancel" ||
    args.command.type === "plugin.host.cancel" ||
    args.command.type === "plugin.host.dispose"
  ) {
    return;
  }
  const host = getHost(deps.db, args.hostId);
  if (host !== null && host.phase !== "active") {
    const details = inactiveHostUnavailableDetails("disconnected", host);
    throw new ApiError(
      502,
      "host_unavailable",
      details.reason === "suspended"
        ? "Host is suspended"
        : "Host is not connected",
      { details, retryable: false },
    );
  }
}

async function prepareHostForWork(
  deps: WorkSessionDeps,
  args: CallHostOnlineRpcArgs<HostDaemonRpcCommand>,
  retryOnTransportFailure: boolean,
): Promise<void> {
  if (isCleanupRpc(deps, args)) return;
  if (!hostCommandMayWake(args.command)) {
    assertHostActiveForRead(deps, args);
    return;
  }
  const host = getHost(deps.db, args.hostId);
  if (host?.phase === "suspended" || host?.phase === "resuming") {
    deps.logger.info(
      {
        hostId: args.hostId,
        commandType: args.command.type,
        ...("threadId" in args.command
          ? { threadId: args.command.threadId }
          : {}),
      },
      "Host command requested machine wake",
    );
  }
  await ensureHostSessionReadyForWork(deps, { hostId: args.hostId }).catch(
    async (error) => {
      if (!retryOnTransportFailure || !isHostUnavailableApiError(error)) {
        throw error;
      }
      await waitForRetryableHostRpcTransport(deps, args);
    },
  );
  assertMachineLifecycleAdmission(deps, args.hostId);
  if (
    (args.command.type === "thread.start" ||
      args.command.type === "turn.submit") &&
    getHost(deps.db, args.hostId)?.machineOperationId !== null &&
    !["active", "starting"].includes(
      getThread(deps.db, args.command.threadId)?.status ?? "",
    )
  ) {
    throw new ApiError(
      409,
      "machine_dispatch_interrupted",
      "This turn was interrupted while waiting for machine preservation; submit a new continuation turn",
    );
  }
}

async function callHostOnlineRpcWithRetry(
  deps: WorkSessionDeps,
  args: CallHostOnlineRpcArgs<HostDaemonRpcCommand>,
  options: {
    retryOnTransportFailure: false;
    waitForTransportFailure: false;
  },
): Promise<HostDaemonRpcResultForCommand>;
async function callHostOnlineRpcWithRetry(
  deps: WorkSessionDeps,
  args: CallHostRetryableOnlineRpcArgs<HostDaemonRetryableOnlineRpcCommand>,
  options: {
    retryOnTransportFailure: true;
    waitForTransportFailure: boolean;
  },
): Promise<HostDaemonOnlineRpcResultForCommand>;
async function callHostOnlineRpcWithRetry(
  deps: WorkSessionDeps,
  args: CallHostOnlineRpcArgs<HostDaemonRpcCommand>,
  options: {
    retryOnTransportFailure: boolean;
    waitForTransportFailure: boolean;
  },
): Promise<HostDaemonRpcResultForCommand> {
  const timeoutRetryDeadline =
    options.retryOnTransportFailure && args.timeoutMs > 1
      ? Date.now() + args.timeoutMs
      : null;
  const firstAttemptArgs =
    timeoutRetryDeadline === null
      ? args
      : {
          ...args,
          timeoutMs: Math.max(1, Math.floor(args.timeoutMs / 2)),
        };
  // Read before sending: a reconnect can mark the thread active before the
  // dropped request's rejection arrives.
  const startsNewThread =
    args.command.type === "thread.start" &&
    getThread(deps.db, args.command.threadId)?.status === "starting";
  throwIfAborted(args.signal);
  const firstRequestId = randomUUID();
  let firstSessionId: string | null = null;
  const response = await requestHostOnlineRpcResponse(
    deps,
    {
      ...firstAttemptArgs,
      onSent: (sessionId) => {
        firstSessionId = sessionId;
        args.onSent?.(sessionId);
      },
    },
    firstRequestId,
  ).catch(async (error) => {
    if (error instanceof HostOnlineRpcCancelledError) {
      throw error;
    }
    if (!options.retryOnTransportFailure) {
      // The start may have reached the daemon, so never resend it. Wait for
      // the host: once back, its reconnect has already marked the thread
      // active if the start arrived.
      if (error instanceof HostOnlineRpcUnavailableError && startsNewThread) {
        // Already true when a reconnect replaced the dropped socket.
        const waitMs = threadStartHostWaitMs(deps.hub, args.hostId) ?? 0;
        if (
          await deps.hub.waitForDaemonForHost(args.hostId, waitMs, args.signal)
        ) {
          throw new ApiError(
            502,
            HOST_CONNECTION_INTERRUPTED,
            "The connection to the host dropped while the thread was starting, so it may still start. Wait a minute, then retry the thread if it hasn't.",
            false,
          );
        }
        throw threadStartHostOfflineError();
      }
      throwOnlineRpcError(error, args.command.type);
    }
    throwIfAborted(args.signal);
    if (error instanceof HostOnlineRpcUnavailableError) {
      if (!options.waitForTransportFailure)
        throwOnlineRpcError(error, args.command.type);
      await waitForRetryableHostRpcTransport(deps, args);
      return requestHostOnlineRpcResponse(deps, args).catch((retryError) => {
        throwOnlineRpcError(retryError, args.command.type);
      });
    }
    if (!(error instanceof HostOnlineRpcTimeoutError)) {
      throwOnlineRpcError(error, args.command.type);
    }
    const retryTimeoutMs =
      timeoutRetryDeadline === null ? 0 : timeoutRetryDeadline - Date.now();
    if (retryTimeoutMs <= 0) {
      throwOnlineRpcError(error, args.command.type);
    }
    const retry = requestHostOnlineRpcResponse(deps, {
      ...args,
      timeoutMs: retryTimeoutMs,
    }).catch((retryError) => {
      throwOnlineRpcError(retryError, args.command.type);
    });
    if (firstSessionId === null) return retry;
    // A busy host may still answer the first send successfully before the
    // deadline, so that counts too. Otherwise the retry's outcome stands (#2915).
    const stopListening = new AbortController();
    const lateFirstSuccess = deps.hub
      .waitForHostOnlineRpcReply({
        sessionId: firstSessionId,
        requestId: firstRequestId,
        signal: args.signal
          ? AbortSignal.any([stopListening.signal, args.signal])
          : stopListening.signal,
        timeoutMs: retryTimeoutMs,
      })
      .then((reply) => (reply.ok ? reply : Promise.reject(reply)));
    return Promise.any([retry, lateFirstSuccess])
      .catch(() => retry)
      .finally(() => stopListening.abort());
  });

  if (!response.ok) {
    // Older daemons send clone errors with the remote's token (#2190).
    throw new ApiError(
      502,
      response.errorCode,
      stripTextGitUrlCredentials(response.errorMessage),
      false,
    );
  }

  if (response.commandType !== args.command.type) {
    throw new ApiError(
      500,
      "command_result_type_mismatch",
      `Host RPC ${response.requestId} completed with unexpected type ${response.commandType}`,
    );
  }

  return parseHostDaemonRpcResultForCommand(args.command, response.result);
}

async function waitForRetryableHostRpcTransport(
  deps: WorkSessionDeps,
  args: CallHostOnlineRpcArgs<HostDaemonRpcCommand>,
): Promise<void> {
  throwIfAborted(args.signal);
  if (!deps.hub.hasDaemonForHost(args.hostId)) {
    await deps.hub.waitForDaemonForHost(
      args.hostId,
      HOST_DAEMON_REGISTRATION_WAIT_MS,
      args.signal,
    );
  }
  throwIfAborted(args.signal);
  await prepareHostForWork(deps, args, false);
}

/**
 * How much longer a thread start waits for a host whose daemon dropped.
 * Null when it hasn't dropped since this server started, so nothing waits.
 */
export function threadStartHostWaitMs(
  hub: Pick<WorkSessionDeps["hub"], "getDaemonDisconnectedAt">,
  hostId: string,
): number | null {
  const droppedAt = hub.getDaemonDisconnectedAt(hostId);
  return droppedAt === null
    ? null
    : Math.max(0, droppedAt + THREAD_START_HOST_WAIT_MS - Date.now());
}

export function threadStartHostOfflineError(): ApiError {
  return new ApiError(
    502,
    "host_unavailable",
    `Host is offline. It did not reconnect within ${THREAD_START_HOST_WAIT_MS / 1000} seconds. Retry the thread once it is back online.`,
    false,
  );
}

export function isHostUnavailableApiError(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.status === 502 &&
    error.body.code === "host_unavailable"
  );
}

/** The machine's state when a host_unavailable stopped a call: suspended if its details say so, else offline (#3519). */
export function hostUnavailableReason(
  error: unknown,
): "disconnected" | "suspended" | null {
  if (!isHostUnavailableApiError(error)) return null;
  return isSuspendedHostUnavailableError(error) ? "suspended" : "disconnected";
}

export function isHostOnlineRpcCancelledError(error: unknown): boolean {
  return error instanceof HostOnlineRpcCancelledError;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new HostOnlineRpcCancelledError();
  }
}

function waitWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new HostOnlineRpcCancelledError());
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new HostOnlineRpcCancelledError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// Commands to a host leave in the order they were made, also after a wait,
// so a cancel never overtakes the command it cancels (#2171).
const hostSendQueues = new WeakMap<object, Map<string, Promise<void>>>();

function requestHostOnlineRpcResponse(
  deps: Pick<WorkSessionDeps, "db" | "hub">,
  args: CallHostOnlineRpcArgs<HostDaemonRpcCommand>,
  requestId: string = randomUUID(),
): Promise<HostDaemonOnlineRpcResponseMessage> {
  if (args.signal?.aborted) {
    return Promise.reject(new HostOnlineRpcCancelledError());
  }
  const send = () => {
    if (args.signal?.aborted) {
      return Promise.reject(new HostOnlineRpcCancelledError());
    }
    // Check after any host wait, so queued child reports share one cooldown.
    // Only the outgoing Local prompt gets the note. Keep the saved message unchanged.
    let { command, onSent } = args;
    if (command.type === "thread.start" || command.type === "turn.submit") {
      const coach = localBurnCoach(deps.db, command.threadId);
      if (coach && takesInstructions(command.input)) {
        const input = withInstructionInput(command, [
          ...command.input,
          { type: "text", text: `\n${coach.note}`, mentions: [], visibility: "agent-only" },
        ]);
        command = { ...command, ...input };
        onSent = (sessionId) => {
          coach.sent();
          args.onSent?.(sessionId);
        };
      }
    }
    return deps.hub.requestHostOnlineRpc({
      hostId: args.hostId,
      message: { type: "host-rpc.request", requestId, command },
      ...(onSent ? { onSent } : {}),
      ...(args.signal ? { signal: args.signal } : {}),
      timeoutMs: args.timeoutMs,
    });
  };
  const queue =
    hostSendQueues.get(deps.hub) ?? new Map<string, Promise<void>>();
  hostSendQueues.set(deps.hub, queue);
  const ahead = queue.get(args.hostId);
  if (ahead === undefined && silentDaemonSession(deps, args.hostId) === null) {
    return send();
  }
  const startedAt = Date.now();
  // Resolves once sent, not once answered, so the next command can follow.
  const sending = (ahead ?? Promise.resolve()).then(async () => {
    throwIfAborted(args.signal);
    await waitForAnsweringDaemon(deps, args, startedAt);
    throwIfAborted(args.signal);
    return { response: send() };
  });
  const released = sending.then(
    () => undefined,
    () => undefined,
  );
  queue.set(args.hostId, released);
  void released.then(() => {
    if (queue.get(args.hostId) === released) queue.delete(args.hostId);
  });
  return sending.then(({ response }) => response);
}

export function silentDaemonSession(
  deps: Pick<WorkSessionDeps, "db" | "hub">,
  hostId: string,
) {
  const sessionId = deps.hub.getDaemonSessionIdForHost(hostId);
  const session = sessionId && getSessionById(deps.db, { sessionId });
  if (!session || session.status !== "active") {
    return null;
  }
  const leaseExpiresAt = deps.hub.getEffectiveDaemonLeaseExpiresAt(
    session.id,
    session.leaseExpiresAt,
  );
  return leaseExpiresAt <= Date.now() ? { ...session, leaseExpiresAt } : null;
}

/** Whether the host's daemon sent anything since `since`: every message renews its lease (#3493). */
export function daemonSpokeSince(
  deps: Pick<WorkSessionDeps, "db" | "hub">,
  hostId: string,
  since: number,
): boolean {
  const sessionId = deps.hub.getDaemonSessionIdForHost(hostId);
  const session = sessionId && getSessionById(deps.db, { sessionId });
  return (
    !!session &&
    session.status === "active" &&
    deps.hub.getEffectiveDaemonLeaseExpiresAt(
      session.id,
      session.leaseExpiresAt,
    ) -
      session.leaseTimeoutMs >=
      since
  );
}

// Every daemon message renews its lease, and the daemon drops a socket after
// that much silence, but the server keeps it until a close arrives, so the
// machine still lists as connected. A command sent into it waits out its
// timeout with its delivery unknown (#2171). Wait up to one more lease for the
// daemon to speak, and send nothing if it stays silent, as terminals do (#1631).
async function waitForAnsweringDaemon(
  deps: Pick<WorkSessionDeps, "db" | "hub">,
  args: CallHostOnlineRpcArgs<HostDaemonRpcCommand>,
  startedAt: number,
): Promise<void> {
  for (;;) {
    throwIfAborted(args.signal);
    const session = silentDaemonSession(deps, args.hostId);
    if (session === null) return;
    const now = Date.now();
    if (now - startedAt >= Math.min(args.timeoutMs, session.leaseTimeoutMs)) {
      const host = getHost(deps.db, args.hostId);
      const silentS = Math.round(
        (now - session.leaseExpiresAt + session.leaseTimeoutMs) / 1000,
      );
      throw new ApiError(
        502,
        "host_unavailable",
        `${host?.name ?? "The machine"} has sent nothing for ${silentS} s, so its connection is stale. Nothing was sent to it (step: ${args.command.type}). Check that it is awake and online, then try again.`,
        {
          details: inactiveHostUnavailableDetails(
            "disconnected",
            host ?? undefined,
          ),
          retryable: false,
        },
      );
    }
    await waitWithAbort(250, args.signal);
  }
}

export function hostCommandTimeoutError(step?: string): ApiError {
  return new ApiError(
    504,
    "command_timeout",
    // The step says which command the host never answered (#3283).
    `Timed out waiting for command result${step ? ` (step: ${step})` : ""}`,
  );
}

function throwOnlineRpcError(error: unknown, step: string): never {
  if (error instanceof HostOnlineRpcTimeoutError) {
    throw hostCommandTimeoutError(step);
  }

  if (error instanceof HostOnlineRpcUnavailableError) {
    throw new ApiError(502, "host_unavailable", "Host is not connected", false);
  }

  throw error;
}
