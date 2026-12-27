import {
  countMachineLiveThreads,
  getHost,
  getNonDestroyedHostByLaunchKey,
  listEnvironments,
  listProviderMachines,
  listThreadIdsWithHostOfflineQueueWaits,
  machineHasLiveThreadLaunch,
  machineHasLiveThreads,
  machineHasPendingThreads,
  markHostEnvironmentsDestroyed,
  updateHost,
} from "@cloudroom/db";
import { ApiError } from "../../errors.js";
import {
  requestEnvironmentRemoval,
  sweepProviderEnvironment,
} from "../environments/environment-engine.js";
import { withHostCleanup } from "../hosts/cleanup-context.js";
import { errorMessage } from "../lib/error-log-fields.js";
import {
  getMachineProvider,
  listMachineProviders,
} from "../plugins/plugin-machine-provider-registry.js";
import {
  registerMachineSweepHook,
  startMachineCreate,
} from "./orchestration-create.js";
import { resumeMachine, resumeRemovingMachine } from "./orchestration-power.js";
import {
  hostNeverConnected,
  isStaleLifecycleOpError,
  MACHINE_REMOVE_RETRY_DELAY_MS,
  machineOpsForDb,
  OFFLINE_ENVIRONMENT_CLEANUP_MSG,
  type MachineHostRow,
  type MachineOrchestrationDeps,
} from "./orchestration-state.js";
import { executeMachineTeardown } from "./orchestration-teardown.js";

const ACTIVE_ENVIRONMENT_STATUSES = [
  "creating",
  "provisioning",
  "ready",
  "error",
] as const;

function transitionHostToRemoving(
  deps: MachineOrchestrationDeps,
  row: MachineHostRow,
  nowMs: number,
): MachineHostRow {
  const keepOpId =
    row.phase === "creating" ||
    row.phase === "resuming" ||
    row.phase === "suspending" ||
    row.phase === "removing";
  const machineOperationId = keepOpId ? row.machineOperationId : null;
  const patch = {
    machineOperationId,
    phase: "removing" as const,
    removeRetryAt: nowMs,
    statusMessage: null,
    teardownStatus: null,
  };
  updateHost(deps.db, deps.hub, row.id, patch);
  deps.hub.notifyHost(row.id, ["host-disconnected"]);
  return { ...row, ...patch };
}

/**
 * Single owner of automatic ephemeral-machine retirement per sweep pass.
 * Reuses the preloaded host snapshot on the initial pass to avoid extra reads.
 */
function checkAndMarkAutoRetirement(
  deps: MachineOrchestrationDeps,
  hostId: string,
  snapshot?: MachineHostRow,
): { row: MachineHostRow | null; transitioned: boolean } {
  const row = snapshot ?? getHost(deps.db, hostId);
  const candidate =
    row !== null &&
    row.machineProviderId !== null &&
    row.destroyedAt === null &&
    row.type === "ephemeral" &&
    row.phase !== "creating" &&
    row.phase !== "removing";
  if (!candidate) {
    return { row, transitioned: false };
  }
  const hasReferences =
    machineHasPendingThreads(deps.db, hostId) ||
    machineHasLiveThreadLaunch(deps.db, hostId) ||
    machineHasLiveThreads(deps.db, hostId);
  if (hasReferences) {
    return { row, transitioned: false };
  }
  return {
    row: transitionHostToRemoving(deps, row, Date.now()),
    transitioned: true,
  };
}

class MachineSweepDriver {
  constructor(private readonly deps: MachineOrchestrationDeps) {}

  async runHostPass(
    hostId: string,
    opts: { retryFailed: boolean; snapshot?: MachineHostRow },
  ): Promise<void> {
    const { row } = checkAndMarkAutoRetirement(
      this.deps,
      hostId,
      opts.snapshot,
    );
    if (!row || !row.machineProviderId || row.phase === "destroyed") {
      return;
    }

    const providerRec = getMachineProvider(row.machineProviderId);
    if (!providerRec) {
      await this.handleMissingProvider(row);
      return;
    }

    if (row.phase === "creating") {
      await startMachineCreate(this.deps, providerRec, row).done;
      return;
    }
    if (row.phase === "resuming") {
      await resumeMachine(this.deps, hostId);
      return;
    }
    if (row.phase === "suspending") {
      await this.recoverOrJoinSuspend(row);
      return;
    }
    if (row.phase === "removing") {
      await this.advanceRemoval(row, opts.retryFailed);
      return;
    }
    if (
      row.suspendedAt !== null &&
      listThreadIdsWithHostOfflineQueueWaits(this.deps.db, row.id).length > 0
    ) {
      await resumeMachine(this.deps, row.id);
    }
  }

  private async handleMissingProvider(row: MachineHostRow): Promise<void> {
    // Without its provider, only a due removal runs, so an in-flight removal
    // or a creation failure's grace window keeps its status (#2930).
    if (row.phase !== "removing") {
      return;
    }
    const inflight = machineOpsForDb(this.deps.db).get("remove", row.id);
    if (inflight) {
      await inflight.done;
      return;
    }
    if (row.removeRetryAt !== null && row.removeRetryAt <= Date.now()) {
      await executeMachineTeardown(this.deps, row.id);
    }
  }

  private async recoverOrJoinSuspend(row: MachineHostRow): Promise<void> {
    const inflight = machineOpsForDb(this.deps.db).get("suspend", row.id);
    if (inflight) {
      await inflight.done;
      return;
    }
    const savedBeforeCrash = row.suspendedAt !== null;
    updateHost(this.deps.db, this.deps.hub, row.id, {
      statusMessage: savedBeforeCrash
        ? null
        : "Machine suspension was interrupted; recovery will use the last persisted provider resource.",
      suspendRetryAt: savedBeforeCrash ? null : Date.now(),
    });
    await resumeMachine(this.deps, row.id);
  }

  private async awaitActivePowerAndReload(
    row: MachineHostRow,
  ): Promise<MachineHostRow | null> {
    const ops = machineOpsForDb(this.deps.db);
    const active = [
      ops.get("suspend", row.id),
      ops.get("resume", row.id),
    ].filter((op) => op !== undefined);
    if (active.length === 0) {
      return row;
    }
    await Promise.all(active.map((op) => op.done.catch(() => undefined)));
    const reloaded = getHost(this.deps.db, row.id);
    if (
      !reloaded ||
      reloaded.destroyedAt !== null ||
      reloaded.phase !== "removing" ||
      reloaded.removeRetryAt === null ||
      reloaded.removeRetryAt > Date.now()
    ) {
      return null;
    }
    return reloaded;
  }

  private async drainPersistentHostEnvironments(
    row: MachineHostRow,
    retryFailed: boolean,
  ): Promise<MachineHostRow | null> {
    // A machine whose daemon never connected holds no environments to remove;
    // removeMachine retires their rows locally (#1065).
    if (row.type !== "persistent" || hostNeverConnected(this.deps, row)) {
      return row;
    }

    const activeEnvs = listEnvironments(this.deps.db, {
      hostId: row.id,
    }).filter(
      (env) => env.status !== "destroyed" || env.teardownStatus !== "removed",
    );
    if (activeEnvs.length === 0) {
      return row;
    }

    let current = row;
    const needsWake =
      current.suspendedAt !== null &&
      activeEnvs.some((env) => env.providerOwnsPath);
    if (needsWake) {
      await withHostCleanup(this.deps, current.id, () =>
        resumeRemovingMachine(this.deps, current.id),
      );
      const reloaded = getHost(this.deps.db, current.id);
      if (reloaded?.phase !== "removing") {
        return null;
      }
      current = reloaded;
    }

    const removalMode = retryFailed ? "retry" : true;
    for (const env of activeEnvs) {
      requestEnvironmentRemoval(this.deps, env.id, removalMode);
      await sweepProviderEnvironment(this.deps, env.id);
    }

    const remaining = listEnvironments(this.deps.db, {
      hostId: current.id,
      statuses: [...ACTIVE_ENVIRONMENT_STATUSES],
    });
    if (remaining.length === 0) {
      return current;
    }

    const failedEnv = remaining.find((env) => env.teardownStatus === "failed");
    const failureNote = !this.deps.hub.hasDaemonForHost(current.id)
      ? OFFLINE_ENVIRONMENT_CLEANUP_MSG
      : failedEnv
        ? (failedEnv.teardownMessage ?? "Environment cleanup failed.")
        : null;

    if (failureNote !== null) {
      updateHost(this.deps.db, this.deps.hub, current.id, {
        removeRetryAt: Date.now() + MACHINE_REMOVE_RETRY_DELAY_MS,
        statusMessage: failureNote,
        teardownAttempt: current.teardownAttempt + 1,
        teardownStatus: "failed",
      });
    } else if (current.teardownStatus === "failed") {
      updateHost(this.deps.db, this.deps.hub, current.id, {
        statusMessage: null,
        teardownStatus: null,
      });
    }
    return null;
  }

  private async advanceRemoval(
    initialRow: MachineHostRow,
    retryFailed: boolean,
  ): Promise<void> {
    const ops = machineOpsForDb(this.deps.db);
    const activeRemove = ops.get("remove", initialRow.id);
    if (activeRemove) {
      await activeRemove.done;
      return;
    }

    const nowMs = Date.now();
    if (initialRow.removeRetryAt === null || initialRow.removeRetryAt > nowMs) {
      return;
    }

    const settled = await this.awaitActivePowerAndReload(initialRow);
    if (!settled) {
      return;
    }
    const drained = await this.drainPersistentHostEnvironments(
      settled,
      retryFailed,
    );
    if (
      !drained ||
      (drained.teardownStatus === "failed" &&
        drained.removeRetryAt !== null &&
        drained.removeRetryAt > nowMs)
    ) {
      return;
    }

    await executeMachineTeardown(this.deps, initialRow.id);
  }
}

export function requestMachineRemoval(
  deps: MachineOrchestrationDeps,
  hostId: string,
  explainBlockers = false,
): boolean {
  const row = getHost(deps.db, hostId);
  if (!row || row.destroyedAt !== null || !row.machineProviderId) {
    return false;
  }

  // Repeated removal on an already-removing host is idempotent: keep its
  // active removal operation ID intact so concurrent DELETEs never run two
  // provider removals, and always abort any in-flight creation immediately.
  if (row.phase === "removing") {
    machineOpsForDb(deps.db).abort("create", hostId);
    const nowMs = Date.now();
    if (
      row.teardownStatus === "failed" ||
      row.removeRetryAt === null ||
      row.removeRetryAt > nowMs
    ) {
      updateHost(deps.db, deps.hub, hostId, { removeRetryAt: nowMs });
    }
    return true;
  }

  if (row.phase !== "creating") {
    if (explainBlockers) {
      const liveCount = countMachineLiveThreads(deps.db, hostId);
      if (liveCount > 0) {
        const noun =
          liveCount === 1 ? "thread still uses" : "threads still use";
        throw new ApiError(
          409,
          "machine_has_live_threads",
          `${liveCount} ${noun} this machine. Archive or delete open threads and wait for running threads to stop, then try again.`,
        );
      }
    } else if (machineHasLiveThreads(deps.db, hostId)) {
      return false;
    }
  }

  transitionHostToRemoving(deps, row, Date.now());
  // Abort in-flight creation right away so an active background sweep awaiting
  // creation wakes immediately instead of blocking DELETE.
  machineOpsForDb(deps.db).abort("create", hostId);
  return true;
}

export function requestAutomaticMachineRemoval(
  deps: MachineOrchestrationDeps,
  hostId: string,
): boolean {
  return checkAndMarkAutoRetirement(deps, hostId).transitioned;
}

export async function removeCreatingMachine(
  deps: MachineOrchestrationDeps,
  launchKey: string,
): Promise<void> {
  const row = getNonDestroyedHostByLaunchKey(deps.db, launchKey);
  if (row?.phase !== "creating") {
    return;
  }
  requestMachineRemoval(deps, row.id);
  await sweepProviderMachine(deps, row.id);
}

export async function retryMachineCleanup(
  deps: MachineOrchestrationDeps,
  hostId: string,
): Promise<void> {
  const row = getHost(deps.db, hostId);
  if (!row || row.destroyedAt !== null) {
    throw new ApiError(404, "host_not_found", "Host not found");
  }
  if (
    !row.machineProviderId ||
    row.phase !== "removing" ||
    row.teardownStatus !== "failed"
  ) {
    throw new ApiError(
      409,
      "machine_cleanup_not_failed",
      "Cleanup can only be retried after machine teardown fails",
    );
  }
  updateHost(deps.db, deps.hub, hostId, { removeRetryAt: Date.now() });
  await sweepProviderMachine(deps, hostId, true);
}

// A machine gone for good can't remove its environments, so forgetting retires
// them here only and finishes removal. Its files stay on it (#1937).
export async function forgetMachine(
  deps: MachineOrchestrationDeps,
  hostId: string,
): Promise<void> {
  const row = getHost(deps.db, hostId);
  if (!row || row.destroyedAt !== null) {
    throw new ApiError(404, "host_not_found", "Host not found");
  }
  const providerId = row.machineProviderId;
  const canForget =
    providerId !== null &&
    row.type === "persistent" &&
    row.phase === "removing" &&
    row.teardownStatus === "failed" &&
    !deps.hub.hasDaemonForHost(hostId);
  if (!canForget) {
    throw new ApiError(
      409,
      "machine_forget_refused",
      "Only an offline machine whose cleanup failed can be forgotten",
    );
  }
  // Forgetting still removes provider compute, so refuse before retiring
  // anything while the provider is off (#2930).
  if (!getMachineProvider(providerId)) {
    throw new ApiError(
      409,
      "machine_provider_unavailable",
      `The "${providerId}" machine provider is off. Turn its plugin back on, then forget this machine.`,
    );
  }

  markHostEnvironmentsDestroyed(deps.db, deps.hub, hostId);
  updateHost(deps.db, deps.hub, hostId, { removeRetryAt: Date.now() });
  await sweepProviderMachine(deps, hostId);
}

export function sweepProviderMachine(
  deps: MachineOrchestrationDeps,
  hostId: string,
  retryFailed = false,
): Promise<void> {
  const ops = machineOpsForDb(deps.db);
  // If explicit removal is already requested, unblock any in-flight creation
  // immediately before joining the per-host sweep lane.
  if (
    ops.has("create", hostId) &&
    getHost(deps.db, hostId)?.phase === "removing"
  ) {
    ops.abort("create", hostId);
  }
  const driver = new MachineSweepDriver(deps);
  return ops.scheduleSweep(hostId, {
    retryFailed,
    runPass: ({ retryFailed: retry }) =>
      driver.runHostPass(hostId, { retryFailed: retry }),
  });
}

registerMachineSweepHook((deps, hostId) => sweepProviderMachine(deps, hostId));

export async function sweepMachineLifecycles(
  deps: MachineOrchestrationDeps,
  options?: { background: true },
): Promise<void> {
  const ops = machineOpsForDb(deps.db);
  const driver = new MachineSweepDriver(deps);
  const waitList: Promise<void>[] = [];

  for (const providerRec of listMachineProviders()) {
    for (const machine of listProviderMachines(
      deps.db,
      providerRec.provider.id,
    )) {
      const task = ops.scheduleSweep(machine.id, {
        retryFailed: false,
        runPass: async ({ isReevaluation, retryFailed }) => {
          try {
            await driver.runHostPass(machine.id, {
              retryFailed,
              ...(isReevaluation ? {} : { snapshot: machine }),
            });
          } catch (err: unknown) {
            if (!isStaleLifecycleOpError(err)) {
              const latest = getHost(deps.db, machine.id);
              if (
                latest &&
                latest.destroyedAt === null &&
                latest.phase !== "active"
              ) {
                updateHost(deps.db, deps.hub, machine.id, {
                  statusMessage: errorMessage(err),
                  teardownAttempt: latest.teardownAttempt + 1,
                  teardownStatus: "failed",
                  ...(latest.phase === "removing"
                    ? {
                        removeRetryAt:
                          Date.now() + MACHINE_REMOVE_RETRY_DELAY_MS,
                      }
                    : {}),
                });
              }
            }
            deps.logger.warn(
              { error: errorMessage(err), hostId: machine.id },
              "Machine lifecycle sweep will retry",
            );
          }
        },
      });

      if (options?.background !== true) {
        waitList.push(task);
      }
    }
  }

  await Promise.all(waitList);
}
