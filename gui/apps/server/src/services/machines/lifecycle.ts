import { and, eq, inArray, isNull } from "drizzle-orm";
import {
  environmentHookOperations,
  environments,
  getHost,
  terminalSessions,
  threads,
  updateHost,
} from "@cloudroom/db";
import { threadScope } from "@cloudroom/domain";
import { ApiError } from "../../errors.js";
import type {
  LoggedPendingInteractionWorkSessionDeps,
  WorkSessionDeps,
} from "../../types.js";
import { cancelPendingEnvironmentHook } from "../environments/environment-hooks.js";
import { appendSystemErrorEvent } from "../threads/thread-events.js";
import { stopThreadForCurrentState } from "../threads/thread-lifecycle.js";

const SUSPEND_RETRY_COOLDOWN_MS = 10_000;
const HOST_DRAIN_DEADLINE_MS = 5 * 60_000;

const EXECUTION_PAUSED_PHASES: ReadonlySet<string> = new Set([
  "resuming",
  "suspended",
  "suspending",
]);

interface PauseCancellationFlag {
  aborted: boolean;
}

const activePauseFlagsByDb = new WeakMap<
  WorkSessionDeps["db"],
  Map<string, PauseCancellationFlag>
>();

function getPauseMap(
  db: WorkSessionDeps["db"],
): Map<string, PauseCancellationFlag> {
  let map = activePauseFlagsByDb.get(db);
  if (map === undefined) {
    map = new Map();
    activePauseFlagsByDb.set(db, map);
  }
  return map;
}

class HostMaintenanceRunner {
  constructor(
    private readonly deps: LoggedPendingInteractionWorkSessionDeps,
    private readonly hostId: string,
  ) {}

  private queryRunningThreads() {
    return this.deps.db
      .select({
        environmentId: threads.environmentId,
        id: threads.id,
        status: threads.status,
      })
      .from(threads)
      .innerJoin(environments, eq(threads.environmentId, environments.id))
      .where(
        and(
          eq(environments.hostId, this.hostId),
          inArray(threads.status, ["active", "stopping"]),
        ),
      )
      .all();
  }

  private async drainWorkloads(): Promise<void> {
    const pendingHooks = this.deps.db
      .select({ id: environmentHookOperations.id })
      .from(environmentHookOperations)
      .where(
        and(
          eq(environmentHookOperations.hostId, this.hostId),
          isNull(environmentHookOperations.finishedAt),
        ),
      )
      .all();
    await Promise.all(
      pendingHooks.map(({ id }) =>
        cancelPendingEnvironmentHook(this.deps, { hostId: this.hostId, id }),
      ),
    );

    const activeThreads = this.queryRunningThreads();
    await Promise.all(
      activeThreads.map((item) => {
        appendSystemErrorEvent(this.deps, {
          code: "machine_maintenance",
          environmentId: item.environmentId,
          message:
            "Machine preservation is interrupting this turn. Its result is not a successful completion. Continue with a new turn after the machine resumes.",
          scope: threadScope(),
          threadId: item.id,
        });
        const envRef = item.environmentId
          ? { hostId: this.hostId, id: item.environmentId }
          : null;
        return stopThreadForCurrentState(this.deps, item, envRef, {
          requireStopped: true,
        });
      }),
    );

    if (this.queryRunningThreads().length > 0) {
      throw new Error(
        "A turn did not stop; refusing to save or terminate live writers",
      );
    }

    const openTerminals = this.deps.db
      .select({ id: terminalSessions.id })
      .from(terminalSessions)
      .where(
        and(
          eq(terminalSessions.hostId, this.hostId),
          inArray(terminalSessions.status, [
            "disconnected",
            "running",
            "starting",
          ]),
        ),
      )
      .all();
    await Promise.all(
      openTerminals.map(({ id }) =>
        this.deps.terminalSessions.closeTerminal({
          payload: { mode: "force", reason: "user" },
          terminalId: id,
        }),
      ),
    );
  }

  private async runDrainWithDeadline(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.drainWorkloads(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new Error(
                  "Machine drain exceeded its deadline; old compute is retained",
                ),
              ),
            HOST_DRAIN_DEADLINE_MS,
          );
        }),
      ]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  private restoreOnFailure(
    fallbackPhase: NonNullable<ReturnType<typeof getHost>>["phase"],
    failure: unknown,
  ): void {
    const wasCancelled =
      failure instanceof ApiError &&
      failure.body.code === "machine_pause_cancelled";
    const latest = getHost(this.deps.db, this.hostId);
    const restoredPhase =
      latest?.phase === "removing"
        ? "removing"
        : latest?.suspendedAt != null
          ? "suspended"
          : fallbackPhase;

    const detail = failure instanceof Error ? failure.message : String(failure);
    updateHost(this.deps.db, this.deps.hub, this.hostId, {
      phase: restoredPhase,
      statusMessage: wasCancelled
        ? null
        : `Machine suspension failed: ${detail}`,
      suspendRetryAt: wasCancelled
        ? null
        : Date.now() + SUSPEND_RETRY_COOLDOWN_MS,
    });
    this.deps.hub.notifyHost(this.hostId, ["host-disconnected"]);
  }

  async execute(
    operationId: string,
    persist: () => Promise<void>,
  ): Promise<void> {
    const row = getHost(this.deps.db, this.hostId);
    if (row === null) {
      throw new ApiError(404, "host_not_found", "Host not found");
    }
    if (row.suspendRetryAt !== null && row.suspendRetryAt > Date.now()) {
      throw new ApiError(
        409,
        "machine_maintenance",
        "Machine already has a lifecycle operation or is waiting for retry.",
      );
    }

    const flag: PauseCancellationFlag = { aborted: false };
    const pauseMap = getPauseMap(this.deps.db);
    pauseMap.set(this.hostId, flag);
    const restorePhase = row.phase === "suspending" ? "active" : row.phase;

    updateHost(this.deps.db, this.deps.hub, this.hostId, {
      machineOperationId: operationId,
      phase: "suspending",
      statusMessage:
        "Preserving this machine. Active turns will be interrupted and open terminals closed before the filesystem is saved.",
      suspendRetryAt: null,
    });
    this.deps.hub.notifyHost(this.hostId, ["host-disconnected"]);

    const releaseFlag = () => {
      if (pauseMap.get(this.hostId) === flag) {
        pauseMap.delete(this.hostId);
      }
    };

    try {
      await this.runDrainWithDeadline();
      releaseFlag();

      if (flag.aborted) {
        throw new ApiError(
          409,
          "machine_pause_cancelled",
          "Pause cancelled because a follow-up was sent.",
        );
      }

      if (getHost(this.deps.db, this.hostId)?.phase === "removing") {
        return;
      }

      updateHost(this.deps.db, this.deps.hub, this.hostId, {
        statusMessage: "Saving the filesystem before terminating compute.",
      });
      this.deps.hub.notifyHost(this.hostId, ["host-disconnected"]);

      await persist();
      if (getHost(this.deps.db, this.hostId)?.phase !== "removing") {
        updateHost(this.deps.db, this.deps.hub, this.hostId, {
          statusMessage: null,
          suspendRetryAt: null,
        });
      }
    } catch (failure) {
      this.restoreOnFailure(restorePhase, failure);
      throw failure;
    } finally {
      releaseFlag();
    }
  }
}

export function assertMachineLifecycleAdmission(
  deps: Pick<WorkSessionDeps, "db" | "hub" | "logger">,
  hostId: string,
): void {
  const host = getHost(deps.db, hostId);
  if (host?.phase !== "suspending") {
    return;
  }
  throw new ApiError(
    409,
    "machine_maintenance",
    host.statusMessage ??
      "Machine is preserving its filesystem; dispatch will wait",
  );
}

export function cancelPreparingMachinePause(
  deps: Pick<WorkSessionDeps, "db">,
  hostId: string,
): void {
  const flag = activePauseFlagsByDb.get(deps.db)?.get(hostId);
  if (flag !== undefined) {
    flag.aborted = true;
  }
}

export function isMachineWaitingForExecution(
  deps: Pick<WorkSessionDeps, "db">,
  hostId: string,
): boolean {
  const host = getHost(deps.db, hostId);
  if (host === null) {
    return false;
  }
  return host.suspendedAt !== null || EXECUTION_PAUSED_PHASES.has(host.phase);
}

export function maintainMachine(
  deps: LoggedPendingInteractionWorkSessionDeps,
  hostId: string,
  operationId: string,
  save: () => Promise<void>,
): Promise<void> {
  return new HostMaintenanceRunner(deps, hostId).execute(operationId, save);
}
