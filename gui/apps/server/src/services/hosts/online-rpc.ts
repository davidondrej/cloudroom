import { randomUUID } from "node:crypto";
import { getThread } from "@cloudroom/db";
import { stripTextGitUrlCredentials } from "@cloudroom/domain";
import {
  parseHostDaemonRpcResultForCommand,
  type HostDaemonOnlineRpcResponseMessage,
  type HostDaemonOnlineRpcResultForCommand,
  type HostDaemonRetryableOnlineRpcCommand,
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
import {
  admitHostForWorkRpc,
  awaitHostReconnectAndAdmit,
  enforcePassiveHostAdmission,
  getPendingEnvironmentAttachPreparation,
  HOST_CONNECTION_INTERRUPTED,
  rethrowMappedTransportError,
  threadStartHostOfflineError,
  threadStartHostWaitMs,
} from "./online-rpc-policy.js";
import {
  assertRpcNotAborted,
  dispatchHostOnlineRpc,
} from "./online-rpc-transport.js";

export {
  HOST_CONNECTION_INTERRUPTED,
  hostCommandTimeoutError,
  hostUnavailableReason,
  isHostOnlineRpcCancelledError,
  isHostUnavailableApiError,
  threadStartHostOfflineError,
  threadStartHostWaitMs,
} from "./online-rpc-policy.js";
export {
  daemonSpokeSince,
  silentDaemonSession,
} from "./online-rpc-transport.js";

interface RpcCallInput<TCommand extends HostDaemonRpcCommand> {
  command: TCommand;
  hostId: string;
  onSent?: (sessionId: string) => void;
  signal?: AbortSignal;
  timeoutMs: number;
}

interface RetryableRpcCallInput<
  TCommand extends HostDaemonRetryableOnlineRpcCommand,
> {
  command: TCommand;
  hostId: string;
  onSent?: () => void;
  signal?: AbortSignal;
  timeoutMs: number;
}

interface DispatchMode {
  retryTransport: boolean;
  waitWhenUnavailable: boolean;
}

function decodeDaemonRpcResponse(
  command: HostDaemonRpcCommand,
  reply: HostDaemonOnlineRpcResponseMessage,
): HostDaemonRpcResultForCommand {
  if (!reply.ok) {
    // Older daemons send clone errors with the remote's token (#2190).
    throw new ApiError(
      502,
      reply.errorCode,
      stripTextGitUrlCredentials(reply.errorMessage),
      false,
    );
  }
  if (reply.commandType !== command.type) {
    throw new ApiError(
      500,
      "command_result_type_mismatch",
      `Host RPC ${reply.requestId} completed with unexpected type ${reply.commandType}`,
    );
  }
  return parseHostDaemonRpcResultForCommand(command, reply.result);
}

async function handleDroppedStartThread(
  deps: WorkSessionDeps,
  args: RpcCallInput<HostDaemonRpcCommand>,
): Promise<never> {
  // The start may have reached the daemon, so never resend it. Wait for
  // the host: once back, its reconnect has already marked the thread
  // active if the start arrived.
  // Already true when a reconnect replaced the dropped socket.
  const budgetMs = threadStartHostWaitMs(deps.hub, args.hostId) ?? 0;
  const reconnected = await deps.hub.waitForDaemonForHost(
    args.hostId,
    budgetMs,
    args.signal,
  );
  if (reconnected) {
    throw new ApiError(
      502,
      HOST_CONNECTION_INTERRUPTED,
      "The connection to the host dropped while the thread was starting, so it may still start. Wait a minute, then retry the thread if it hasn't.",
      false,
    );
  }
  throw threadStartHostOfflineError();
}

async function retryAfterTimeoutWithLateReply(
  deps: WorkSessionDeps,
  args: RpcCallInput<HostDaemonRpcCommand>,
  first: { requestId: string; sessionId: string | null },
  remainingMs: number,
): Promise<HostDaemonOnlineRpcResponseMessage> {
  const retryCall = dispatchHostOnlineRpc(deps, {
    ...args,
    timeoutMs: remainingMs,
  }).catch((err: unknown) =>
    rethrowMappedTransportError(err, args.command.type),
  );

  if (first.sessionId === null) {
    return retryCall;
  }

  // A busy host may still answer the first send successfully before the
  // deadline, so that counts too. Otherwise the retry's outcome stands (#2915).
  const cancelLate = new AbortController();
  const lateSignal = args.signal
    ? AbortSignal.any([cancelLate.signal, args.signal])
    : cancelLate.signal;

  const lateAnswer = deps.hub
    .waitForHostOnlineRpcReply({
      requestId: first.requestId,
      sessionId: first.sessionId,
      signal: lateSignal,
      timeoutMs: remainingMs,
    })
    .then((msg) => (msg.ok ? msg : Promise.reject(msg)));

  try {
    return await Promise.any([retryCall, lateAnswer]).catch(() => retryCall);
  } finally {
    cancelLate.abort();
  }
}

async function recoverTransportFailure(
  deps: WorkSessionDeps,
  args: RpcCallInput<HostDaemonRpcCommand>,
  mode: DispatchMode,
  err: unknown,
  attempt: {
    deadlineAt: number | null;
    requestId: string;
    sessionId: string | null;
    startingThread: boolean;
  },
): Promise<HostDaemonOnlineRpcResponseMessage> {
  if (err instanceof HostOnlineRpcCancelledError) {
    throw err;
  }
  if (!mode.retryTransport) {
    if (
      err instanceof HostOnlineRpcUnavailableError &&
      attempt.startingThread
    ) {
      return handleDroppedStartThread(deps, args);
    }
    rethrowMappedTransportError(err, args.command.type);
  }

  assertRpcNotAborted(args.signal);

  if (err instanceof HostOnlineRpcUnavailableError) {
    if (!mode.waitWhenUnavailable) {
      rethrowMappedTransportError(err, args.command.type);
    }
    await awaitHostReconnectAndAdmit(deps, args);
    return dispatchHostOnlineRpc(deps, args).catch((retryErr: unknown) =>
      rethrowMappedTransportError(retryErr, args.command.type),
    );
  }

  if (err instanceof HostOnlineRpcTimeoutError) {
    const leftMs =
      attempt.deadlineAt === null ? 0 : attempt.deadlineAt - Date.now();
    if (leftMs <= 0) {
      rethrowMappedTransportError(err, args.command.type);
    }
    return retryAfterTimeoutWithLateReply(deps, args, attempt, leftMs);
  }

  rethrowMappedTransportError(err, args.command.type);
}

function executeOnlineRpc(
  deps: WorkSessionDeps,
  args: RpcCallInput<HostDaemonRpcCommand>,
  mode: DispatchMode,
): Promise<HostDaemonRpcResultForCommand> {
  assertRpcNotAborted(args.signal);

  const splitBudget = mode.retryTransport && args.timeoutMs > 1;
  const deadlineAt = splitBudget ? Date.now() + args.timeoutMs : null;
  const firstTimeoutMs =
    deadlineAt === null
      ? args.timeoutMs
      : Math.max(1, Math.floor(args.timeoutMs / 2));

  // Read before sending: a reconnect can mark the thread active before the
  // dropped request's rejection arrives.
  const startingThread =
    args.command.type === "thread.start" &&
    getThread(deps.db, args.command.threadId)?.status === "starting";

  const requestId = randomUUID();
  let sessionId: string | null = null;

  return dispatchHostOnlineRpc(
    deps,
    {
      ...args,
      onSent: (sid) => {
        sessionId = sid;
        args.onSent?.(sid);
      },
      timeoutMs: firstTimeoutMs,
    },
    requestId,
  )
    .catch((firstErr: unknown) =>
      recoverTransportFailure(deps, args, mode, firstErr, {
        deadlineAt,
        requestId,
        sessionId,
        startingThread,
      }),
    )
    .then((reply) => decodeDaemonRpcResponse(args.command, reply));
}

function runWithWorkAdmission(
  deps: WorkSessionDeps,
  args: RpcCallInput<HostDaemonRpcCommand>,
  mode: DispatchMode,
  requirePreAbortCheck: boolean,
): Promise<HostDaemonRpcResultForCommand> {
  try {
    if (requirePreAbortCheck) {
      assertRpcNotAborted(args.signal);
    }
    if (args.command.type === "environment.attach.cancel") {
      const pendingAttach = getPendingEnvironmentAttachPreparation(
        deps.db,
        args.command.environmentId,
      );
      if (pendingAttach !== undefined) {
        return pendingAttach.then(() =>
          runWithWorkAdmission(deps, args, mode, requirePreAbortCheck),
        );
      }
    }
    const pending = admitHostForWorkRpc(deps, args, mode.waitWhenUnavailable);
    if (pending !== undefined) {
      return pending.then(() => executeOnlineRpc(deps, args, mode));
    }
    return executeOnlineRpc(deps, args, mode);
  } catch (syncErr) {
    return Promise.reject(syncErr);
  }
}

export function callHostOnlineRpc<TCommand extends HostDaemonRpcCommand>(
  deps: WorkSessionDeps,
  args: RpcCallInput<TCommand>,
): Promise<HostDaemonRpcResultForCommand<TCommand>>;
export function callHostOnlineRpc(
  deps: WorkSessionDeps,
  args: RpcCallInput<HostDaemonRpcCommand>,
): Promise<HostDaemonRpcResultForCommand> {
  try {
    assertRpcNotAborted(args.signal);
    if (args.command.type === "environment.attach.cancel") {
      const pendingAttach = getPendingEnvironmentAttachPreparation(
        deps.db,
        args.command.environmentId,
      );
      if (pendingAttach !== undefined) {
        return pendingAttach.then(() => callHostOnlineRpc(deps, args));
      }
    }
    enforcePassiveHostAdmission(deps, args.hostId, args.command);
    return executeOnlineRpc(deps, args, {
      retryTransport: false,
      waitWhenUnavailable: false,
    });
  } catch (syncErr) {
    return Promise.reject(syncErr);
  }
}

export function callHostOnlineRpcForWork<TCommand extends HostDaemonRpcCommand>(
  deps: WorkSessionDeps,
  args: RpcCallInput<TCommand>,
): Promise<HostDaemonRpcResultForCommand<TCommand>>;
export function callHostOnlineRpcForWork(
  deps: WorkSessionDeps,
  args: RpcCallInput<HostDaemonRpcCommand>,
): Promise<HostDaemonRpcResultForCommand> {
  return runWithWorkAdmission(
    deps,
    args,
    { retryTransport: false, waitWhenUnavailable: false },
    true,
  );
}

export function callHostRetryableOnlineRpc<
  TCommand extends HostDaemonRetryableOnlineRpcCommand,
>(
  deps: WorkSessionDeps,
  args: RetryableRpcCallInput<TCommand>,
): Promise<HostDaemonOnlineRpcResultForCommand<TCommand>>;
export function callHostRetryableOnlineRpc(
  deps: WorkSessionDeps,
  args: RetryableRpcCallInput<HostDaemonRetryableOnlineRpcCommand>,
): Promise<HostDaemonOnlineRpcResultForCommand> {
  try {
    enforcePassiveHostAdmission(deps, args.hostId, args.command);
    return executeOnlineRpc(deps, args, {
      retryTransport: true,
      waitWhenUnavailable: false,
    }) as Promise<HostDaemonOnlineRpcResultForCommand>;
  } catch (syncErr) {
    return Promise.reject(syncErr);
  }
}

export function callHostRetryableOnlineRpcForWork<
  TCommand extends HostDaemonRetryableOnlineRpcCommand,
>(
  deps: WorkSessionDeps,
  args: RetryableRpcCallInput<TCommand>,
): Promise<HostDaemonOnlineRpcResultForCommand<TCommand>>;
export function callHostRetryableOnlineRpcForWork(
  deps: WorkSessionDeps,
  args: RetryableRpcCallInput<HostDaemonRetryableOnlineRpcCommand>,
): Promise<HostDaemonOnlineRpcResultForCommand> {
  return runWithWorkAdmission(
    deps,
    args,
    { retryTransport: true, waitWhenUnavailable: true },
    false,
  ) as Promise<HostDaemonOnlineRpcResultForCommand>;
}
