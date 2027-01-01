import { getHost, getThread } from "@cloudroom/db";
import type { HostDaemonRpcCommand } from "@cloudroom/host-daemon-contract";
import { DAEMON_SETUP_DISCONNECT_GRACE_MS } from "../../constants.js";
import { ApiError } from "../../errors.js";
import type { WorkSessionDeps } from "../../types.js";
import {
  HostOnlineRpcCancelledError,
  HostOnlineRpcTimeoutError,
  HostOnlineRpcUnavailableError,
} from "../../ws/hub.js";
import {
  inactiveHostUnavailableDetails,
  isSuspendedHostUnavailableError,
} from "../lib/lifecycle-api-errors.js";
import { perDbRegistry } from "../lib/per-db-registry.js";
import { assertMachineLifecycleAdmission } from "../machines/lifecycle.js";
import { isHostCleanupAllowed } from "./cleanup-context.js";
import {
  ensureHostSessionReadyForWork,
  tryEnsureHostSessionReadySync,
} from "./host-lifecycle.js";
import { assertRpcNotAborted } from "./online-rpc-transport.js";
import { hostCommandMayWake } from "./wake-policy.js";

const RECONNECT_WAIT_MS = 1_000;
// A Local thread start rides out a daemon or relay blip instead of failing
// with "Host is not connected" (#879).
const THREAD_START_RECONNECT_MS = DAEMON_SETUP_DISCONNECT_GRACE_MS;

export const HOST_CONNECTION_INTERRUPTED = "host_connection_interrupted";

const PASSIVE_BYPASS_TYPES: ReadonlySet<HostDaemonRpcCommand["type"]> = new Set(
  [
    "environment.hook.cancel",
    "plugin.host.cancel",
    "plugin.host.dispose",
    "terminal.list",
    "terminal.read",
    "thread.stop",
    "thread.storage.delete",
  ],
);

export interface HostRpcAdmissionArgs {
  command: HostDaemonRpcCommand;
  hostId: string;
  signal?: AbortSignal;
}

class HostRpcAdmissionGuard {
  constructor(private readonly sessionDeps: WorkSessionDeps) {}

  private allowedDuringRemoval(
    hostId: string,
    cmd: HostDaemonRpcCommand,
  ): boolean {
    const teardownAllowed =
      cmd.type === "plugin.host.call" ||
      (cmd.type === "environment.hook.run" && cmd.kind === "teardown");
    return (
      teardownAllowed &&
      isHostCleanupAllowed(this.sessionDeps, hostId) &&
      getHost(this.sessionDeps.db, hostId)?.phase === "removing"
    );
  }

  enforcePassive(hostId: string, cmd: HostDaemonRpcCommand): void {
    if (
      PASSIVE_BYPASS_TYPES.has(cmd.type) ||
      this.allowedDuringRemoval(hostId, cmd)
    ) {
      return;
    }
    const row = getHost(this.sessionDeps.db, hostId);
    if (!row || row.phase === "active") {
      return;
    }
    const details = inactiveHostUnavailableDetails("disconnected", row);
    const label =
      details.reason === "suspended"
        ? "Host is suspended"
        : "Host is not connected";
    throw new ApiError(502, "host_unavailable", label, {
      details,
      retryable: false,
    });
  }

  private assertNotInterruptedByPause(req: HostRpcAdmissionArgs): void {
    assertMachineLifecycleAdmission(this.sessionDeps, req.hostId);
    if (
      req.command.type !== "thread.start" &&
      req.command.type !== "turn.submit"
    ) {
      return;
    }
    const row = getHost(this.sessionDeps.db, req.hostId);
    if (!row?.machineOperationId) {
      return;
    }
    const threadStatus = getThread(
      this.sessionDeps.db,
      req.command.threadId,
    )?.status;
    if (threadStatus !== "active" && threadStatus !== "starting") {
      throw new ApiError(
        409,
        "machine_dispatch_interrupted",
        "This turn was interrupted while waiting for machine preservation; submit a new continuation turn",
      );
    }
  }

  async waitForReconnectAndAdmit(req: HostRpcAdmissionArgs): Promise<void> {
    assertRpcNotAborted(req.signal);
    if (!this.sessionDeps.hub.hasDaemonForHost(req.hostId)) {
      await this.sessionDeps.hub.waitForDaemonForHost(
        req.hostId,
        RECONNECT_WAIT_MS,
        req.signal,
      );
    }
    assertRpcNotAborted(req.signal);
    await this.admitForWork(req, false);
  }

  private async admitAsync(
    req: HostRpcAdmissionArgs,
    allowReconnectWait: boolean,
  ): Promise<void> {
    const hostRow = getHost(this.sessionDeps.db, req.hostId);
    if (hostRow?.phase === "suspended" || hostRow?.phase === "resuming") {
      this.sessionDeps.logger.info(
        {
          commandType: req.command.type,
          hostId: req.hostId,
          ...("threadId" in req.command
            ? { threadId: req.command.threadId }
            : {}),
        },
        "Host command requested machine wake",
      );
    }

    try {
      await ensureHostSessionReadyForWork(this.sessionDeps, {
        hostId: req.hostId,
      });
    } catch (caught) {
      if (!allowReconnectWait || !isHostUnavailableApiError(caught)) {
        throw caught;
      }
      await this.waitForReconnectAndAdmit(req);
      return;
    }
    this.assertNotInterruptedByPause(req);
  }

  admitForWork(
    req: HostRpcAdmissionArgs,
    allowReconnectWait: boolean,
  ): void | Promise<void> {
    if (this.allowedDuringRemoval(req.hostId, req.command)) {
      return;
    }
    if (!hostCommandMayWake(req.command)) {
      this.enforcePassive(req.hostId, req.command);
      return;
    }

    try {
      const ready = tryEnsureHostSessionReadySync(this.sessionDeps, {
        hostId: req.hostId,
      });
      if (ready !== null) {
        this.assertNotInterruptedByPause(req);
        return;
      }
    } catch (caught) {
      if (allowReconnectWait && isHostUnavailableApiError(caught)) {
        return this.waitForReconnectAndAdmit(req);
      }
      throw caught;
    }

    return this.admitAsync(req, allowReconnectWait);
  }
}

export function enforcePassiveHostAdmission(
  sessionDeps: WorkSessionDeps,
  hostId: string,
  cmd: HostDaemonRpcCommand,
): void {
  new HostRpcAdmissionGuard(sessionDeps).enforcePassive(hostId, cmd);
}

export function awaitHostReconnectAndAdmit(
  sessionDeps: WorkSessionDeps,
  req: HostRpcAdmissionArgs,
): Promise<void> {
  return new HostRpcAdmissionGuard(sessionDeps).waitForReconnectAndAdmit(req);
}

/**
 * Admits a work RPC synchronously when the host is already active and connected,
 * or returns a Promise when wake/maintenance/reconnect waiting is required.
 */
export function admitHostForWorkRpc(
  sessionDeps: WorkSessionDeps,
  req: HostRpcAdmissionArgs,
  allowReconnectWait: boolean,
): void | Promise<void> {
  return new HostRpcAdmissionGuard(sessionDeps).admitForWork(
    req,
    allowReconnectWait,
  );
}

export function hostCommandTimeoutError(step?: string): ApiError {
  // The step says which command the host never answered (#3283).
  const msg = step
    ? `Timed out waiting for command result (step: ${step})`
    : "Timed out waiting for command result";
  return new ApiError(504, "command_timeout", msg);
}

export function rethrowMappedTransportError(
  caught: unknown,
  step: string,
): never {
  if (caught instanceof HostOnlineRpcTimeoutError) {
    throw hostCommandTimeoutError(step);
  }
  if (caught instanceof HostOnlineRpcUnavailableError) {
    throw new ApiError(502, "host_unavailable", "Host is not connected", false);
  }
  throw caught;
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
    : Math.max(0, droppedAt + THREAD_START_RECONNECT_MS - Date.now());
}

export function threadStartHostOfflineError(): ApiError {
  const waitSec = THREAD_START_RECONNECT_MS / 1_000;
  return new ApiError(
    502,
    "host_unavailable",
    `Host is offline. It did not reconnect within ${waitSec} seconds. Retry the thread once it is back online.`,
    false,
  );
}

export function isHostUnavailableApiError(caught: unknown): boolean {
  return (
    caught instanceof ApiError &&
    caught.status === 502 &&
    caught.body.code === "host_unavailable"
  );
}

/** The machine's state when a host_unavailable stopped a call: suspended if its details say so, else offline (#3519). */
export function hostUnavailableReason(
  caught: unknown,
): "disconnected" | "suspended" | null {
  if (!isHostUnavailableApiError(caught)) {
    return null;
  }
  return isSuspendedHostUnavailableError(caught) ? "suspended" : "disconnected";
}

export function isHostOnlineRpcCancelledError(caught: unknown): boolean {
  return caught instanceof HostOnlineRpcCancelledError;
}

const pendingAttachPrepByDb = new WeakMap<object, Map<string, Promise<void>>>();

/**
 * Reserves ordering for an async `environment.attach` payload preparation so a
 * concurrent `environment.attach.cancel` waits until the attach enters the RPC
 * send queue instead of overtaking it (#2171).
 */
export function beginEnvironmentAttachPreparation(
  db: object,
  environmentId: string,
): () => void {
  const perEnv = perDbRegistry(pendingAttachPrepByDb, db);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const prior = perEnv.get(environmentId);
  const chained = prior ? prior.then(() => gate) : gate;
  perEnv.set(environmentId, chained);
  return () => {
    if (perEnv.get(environmentId) === chained) {
      perEnv.delete(environmentId);
    }
    release();
  };
}

export function getPendingEnvironmentAttachPreparation(
  db: object,
  environmentId: string,
): Promise<void> | undefined {
  return pendingAttachPrepByDb.get(db)?.get(environmentId);
}
