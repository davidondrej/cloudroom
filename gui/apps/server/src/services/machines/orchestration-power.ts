import { randomUUID } from "node:crypto";
import {
  getHost,
  listThreadIdsWithHostOfflineQueueWaits,
  machineHasProvisioningEnvironment,
  machineHasStartingThreadLaunch,
  updateHost,
} from "@cloudroom/db";
import { ApiError } from "../../errors.js";
import type { WorkSessionDeps } from "../../types.js";
import { errorMessage } from "../lib/error-log-fields.js";
import {
  getMachineProvider,
  invokeMachineProvider,
  type PluginMachineProviderRecord,
} from "../plugins/plugin-machine-provider-registry.js";
import { hasPendingProjectSourceSetupOnHost } from "../projects/project-source-setup.js";
import { requestQueuedMachineReadiness } from "../threads/queued-message-dispatch.js";
import { maintainMachine } from "./lifecycle.js";
import {
  buildLifecycleProgressReporter,
  machineOpsForDb,
  machineResourceResultSchema,
  machineResourceSchema,
  markStaleLifecycleOpError,
  ownsLifecycleOp,
  type MachineHostRow,
  type MachineLifecycleDeps,
  type MachineOrchestrationDeps,
} from "./orchestration-state.js";

const SHUTDOWN_WAIT_LIMIT_MS = 30_000;
const RESUME_RETRY_BACKOFF_MS = 10_000;
const RESUME_ELIGIBLE_PHASES: ReadonlySet<string> = new Set([
  "active",
  "resuming",
  "suspended",
  "suspending",
]);

type ResourceObj = NonNullable<MachineHostRow["resource"]>;
type PowerCallback = NonNullable<
  PluginMachineProviderRecord["provider"]["suspend"]
>;

const conflictErr = (code: string, msg: string): ApiError =>
  new ApiError(409, code, msg);

class MachinePowerController {
  constructor(private readonly deps: WorkSessionDeps) {}

  loadPowerCapableHost(hostId: string): MachineHostRow {
    const row = getHost(this.deps.db, hostId);
    if (!row || row.destroyedAt !== null) {
      throw new ApiError(404, "host_not_found", "Host not found");
    }
    if (!row.machineProviderId) {
      throw conflictErr(
        "machine_provider_unavailable",
        "This machine is not managed by a machine provider",
      );
    }
    const provider = getMachineProvider(row.machineProviderId)?.provider;
    if (!provider?.suspend || !provider.resume) {
      throw conflictErr(
        "machine_suspend_unsupported",
        `Machine provider "${row.machineProviderId}" does not support suspend and resume`,
      );
    }
    return row;
  }

  assertIdleForSuspend(hostId: string): void {
    const busy =
      hasPendingProjectSourceSetupOnHost(this.deps.db, hostId) ||
      machineHasProvisioningEnvironment(this.deps.db, hostId) ||
      machineHasStartingThreadLaunch(this.deps.db, hostId);
    if (busy) {
      throw conflictErr(
        "machine_busy",
        "Wait for thread provisioning to finish before suspending this machine.",
      );
    }
  }

  private async runProviderPowerOp(params: {
    allowed: MachineHostRow["phase"] | readonly MachineHostRow["phase"][];
    fn: PowerCallback;
    hostId: string;
    label: "machine resume" | "machine suspend";
    lostMsg: string;
    opId: string;
    providerRec: PluginMachineProviderRecord;
    resource: ResourceObj;
    signal: AbortSignal;
  }): Promise<ResourceObj> {
    const checkpoint = async (raw: unknown): Promise<void> => {
      const resource = machineResourceSchema.parse(raw);
      const current = getHost(this.deps.db, params.hostId);
      if (
        !ownsLifecycleOp(
          current,
          params.providerRec.provider.id,
          params.opId,
          params.allowed,
        )
      ) {
        throw new Error(params.lostMsg);
      }
      updateHost(this.deps.db, this.deps.hub, params.hostId, { resource });
    };

    const res = await invokeMachineProvider(
      params.providerRec,
      params.label,
      () =>
        params.fn({
          checkpoint,
          hostId: params.hostId,
          report: buildLifecycleProgressReporter(this.deps, params.hostId),
          resource: params.resource,
          signal: params.signal,
        }),
    );
    if (!res.ok) {
      throw new Error(res.error);
    }
    return machineResourceResultSchema.parse(res.value).resource;
  }

  private async shutdownDaemonCleanly(
    hostId: string,
    restoreActiveOnTimeout: boolean,
  ): Promise<void> {
    const sessionId = this.deps.hub.getDaemonSessionIdForHost(hostId);
    if (sessionId === null) {
      return;
    }
    this.deps.hub.requestDaemonShutdown(sessionId);
    const closed = await this.deps.hub.waitForDaemonSessionClose(
      sessionId,
      SHUTDOWN_WAIT_LIMIT_MS,
    );
    if (closed && !this.deps.hub.hasDaemonForHost(hostId)) {
      return;
    }
    if (restoreActiveOnTimeout) {
      updateHost(this.deps.db, this.deps.hub, hostId, {
        machineOperationId: null,
        phase: "active",
      });
    }
    throw new Error(
      `Machine "${hostId}" daemon did not shut down cleanly within ${SHUTDOWN_WAIT_LIMIT_MS}ms; suspend was cancelled`,
    );
  }

  /**
   * Starts or joins suspension synchronously when no prior remove/resume op is
   * active, guaranteeing callers immediately see `phase: "suspending"` and the
   * registered maintenance operation.
   */
  suspend(
    orchDeps: MachineOrchestrationDeps,
    hostId: string,
    opts: { coordinateMaintenance: boolean; reconcile: boolean },
  ): Promise<void> {
    const ops = machineOpsForDb(this.deps.db);
    const activeRemove = ops.get("remove", hostId);
    if (activeRemove) {
      return activeRemove.done.catch(() => undefined);
    }

    const activeResume = ops.get("resume", hostId);
    if (activeResume) {
      return activeResume.done
        .catch(() => undefined)
        .then(() => this.suspend(orchDeps, hostId, opts));
    }

    const activeSuspend = ops.get("suspend", hostId);
    if (activeSuspend) {
      return opts.coordinateMaintenance
        ? Promise.reject(
            conflictErr(
              "machine_maintenance",
              "Machine already has a lifecycle operation or is waiting for retry.",
            ),
          )
        : activeSuspend.done;
    }

    const row = getHost(this.deps.db, hostId);
    if (!row || !row.machineProviderId) {
      return Promise.resolve();
    }
    const phaseAllowed = opts.reconcile
      ? row.phase === "suspended"
      : row.phase === "active" ||
        row.phase === "suspending" ||
        (row.phase === "removing" && row.suspendedAt === null);
    if (!phaseAllowed) {
      return Promise.resolve();
    }

    const providerRec = getMachineProvider(row.machineProviderId);
    const suspendFn = providerRec?.provider.suspend;
    if (!providerRec || !suspendFn) {
      return Promise.resolve();
    }
    if (row.resource === null) {
      return Promise.reject(
        new Error(`Machine "${hostId}" has no provider resource`),
      );
    }

    const opId = `${providerRec.pluginId}:${randomUUID()}`;
    const initialResource = row.resource;
    const initiallyRemoving = row.phase === "removing";

    const op = ops.runOrJoin("suspend", hostId, (signal) => {
      const persistSuspend = async (): Promise<void> => {
        const beforeSave = getHost(this.deps.db, hostId);
        if (!initiallyRemoving && beforeSave?.phase === "removing") {
          return;
        }
        const activePhase =
          initiallyRemoving || beforeSave?.phase === "removing"
            ? "removing"
            : "suspending";
        updateHost(this.deps.db, this.deps.hub, hostId, {
          machineOperationId: opId,
          phase: activePhase,
          teardownStatus: null,
          ...(opts.coordinateMaintenance ? {} : { statusMessage: null }),
        });

        await this.shutdownDaemonCleanly(hostId, !opts.coordinateMaintenance);
        updateHost(this.deps.db, this.deps.hub, hostId, {
          suspendedAt: Date.now(),
        });

        const nextResource = await this.runProviderPowerOp({
          allowed: ["suspending", "removing"],
          fn: suspendFn,
          hostId,
          label: "machine suspend",
          lostMsg: `Machine "${hostId}" is no longer active`,
          opId,
          providerRec,
          resource: initialResource,
          signal,
        });

        const latest = getHost(this.deps.db, hostId);
        const stillOwned = ownsLifecycleOp(
          latest,
          providerRec.provider.id,
          opId,
          ["suspending", "removing"],
        );
        if (!stillOwned) {
          return;
        }
        const targetPhase =
          initiallyRemoving || latest.phase === "removing"
            ? "removing"
            : "suspended";
        updateHost(this.deps.db, this.deps.hub, hostId, {
          phase: targetPhase,
          resource: nextResource,
          statusMessage: null,
          suspendedAt: Date.now(),
          teardownStatus: null,
        });
        this.deps.hub.notifyHost(hostId, ["host-disconnected"]);
      };

      return opts.coordinateMaintenance
        ? maintainMachine(orchDeps, hostId, opId, persistSuspend)
        : persistSuspend();
    });

    return op.done;
  }

  async resume(hostId: string, preserveRemoving: boolean): Promise<void> {
    const row = getHost(this.deps.db, hostId);
    if (!row || !row.machineProviderId) {
      return;
    }
    const canResume =
      row.phase === "removing"
        ? preserveRemoving && row.suspendedAt !== null
        : row.phase === "suspended" ||
          row.phase === "suspending" ||
          row.phase === "resuming";
    if (!canResume) {
      return;
    }

    const providerRec = getMachineProvider(row.machineProviderId);
    const resumeFn = providerRec?.provider.resume;
    if (!providerRec || !resumeFn) {
      throw conflictErr(
        "machine_provider_unavailable",
        `Machine provider "${row.machineProviderId}" is not installed`,
      );
    }
    if (row.resource === null) {
      throw new Error(`Machine "${hostId}" has no provider resource`);
    }

    const opId = `${providerRec.pluginId}:${randomUUID()}`;
    const priorPhase = row.phase;
    const runningPhase = preserveRemoving ? "removing" : "resuming";
    const allowedResumePhases: readonly MachineHostRow["phase"][] =
      preserveRemoving ? ["removing"] : ["resuming", "removing"];
    const initialResource = row.resource;

    const op = machineOpsForDb(this.deps.db).runOrJoin(
      "resume",
      hostId,
      async (signal) => {
        updateHost(this.deps.db, this.deps.hub, hostId, {
          machineOperationId: opId,
          phase: runningPhase,
          statusMessage: "Resuming…",
          teardownStatus: null,
        });
        this.deps.hub.notifyHost(hostId, ["host-disconnected"]);

        try {
          const nextResource = await this.runProviderPowerOp({
            allowed: allowedResumePhases,
            fn: resumeFn,
            hostId,
            label: "machine resume",
            lostMsg: `Machine "${hostId}" resume no longer owns this resource`,
            opId,
            providerRec,
            resource: initialResource,
            signal,
          });

          const latest = getHost(this.deps.db, hostId);
          if (
            !ownsLifecycleOp(
              latest,
              providerRec.provider.id,
              opId,
              allowedResumePhases,
            )
          ) {
            return;
          }
          const keepRemoving = latest.phase === "removing";
          updateHost(this.deps.db, this.deps.hub, hostId, {
            phase: keepRemoving ? "removing" : "active",
            removeRetryAt: keepRemoving ? latest.removeRetryAt : null,
            resource: nextResource,
            statusMessage: null,
            suspendedAt: null,
            suspendRetryAt: null,
            ...(keepRemoving ? {} : { teardownAttempt: 0 }),
            teardownStatus: null,
          });
          this.deps.hub.notifyHost(hostId, ["host-connected"]);
        } catch (err) {
          const latest = getHost(this.deps.db, hostId);
          if (
            ownsLifecycleOp(
              latest,
              providerRec.provider.id,
              opId,
              allowedResumePhases,
            )
          ) {
            const stayRemoving =
              preserveRemoving || latest.phase === "removing";
            const phasePatch = stayRemoving
              ? {}
              : {
                  phase:
                    priorPhase === "suspending"
                      ? ("suspending" as const)
                      : ("suspended" as const),
                };
            updateHost(this.deps.db, this.deps.hub, hostId, {
              ...phasePatch,
              statusMessage: `Machine resume failed: ${errorMessage(err)}`,
              suspendRetryAt: Date.now() + RESUME_RETRY_BACKOFF_MS,
            });
            this.deps.hub.notifyHost(hostId, ["host-disconnected"]);
          } else {
            markStaleLifecycleOpError(err);
          }
          throw err;
        }
      },
    );

    await op.done;
  }
}

export function requestMachineSuspension(
  deps: MachineOrchestrationDeps,
  hostId: string,
): Promise<void> {
  const ctl = new MachinePowerController(deps);
  const row = ctl.loadPowerCapableHost(hostId);
  if (row.phase !== "active" && row.phase !== "suspending") {
    throw conflictErr(
      "machine_not_active",
      "Only an active machine can be suspended",
    );
  }
  ctl.assertIdleForSuspend(hostId);
  return ctl
    .suspend(deps, hostId, { coordinateMaintenance: true, reconcile: false })
    .then(() => {
      if (listThreadIdsWithHostOfflineQueueWaits(deps.db, hostId).length > 0) {
        requestQueuedMachineReadiness(deps, hostId);
      }
    });
}

export function startMachineSuspension(
  deps: MachineOrchestrationDeps,
  hostId: string,
): void {
  void requestMachineSuspension(deps, hostId).catch((err: unknown) => {
    deps.logger.warn(
      { error: errorMessage(err), hostId },
      "Requested machine suspension will retry in the lifecycle sweep",
    );
  });
}

export function reconcileMachine(
  deps: MachineOrchestrationDeps,
  hostId: string,
): Promise<void> {
  const ctl = new MachinePowerController(deps);
  if (ctl.loadPowerCapableHost(hostId).phase !== "suspended") {
    return Promise.resolve();
  }
  const ops = machineOpsForDb(deps.db);
  if (
    ops.has("remove", hostId) ||
    ops.has("resume", hostId) ||
    ops.has("suspend", hostId)
  ) {
    return Promise.resolve();
  }
  ctl.assertIdleForSuspend(hostId);
  return ctl.suspend(deps, hostId, {
    coordinateMaintenance: true,
    reconcile: true,
  });
}

export function startMachineReconciliation(
  deps: MachineOrchestrationDeps,
  hostId: string,
): void {
  const ctl = new MachinePowerController(deps);
  if (ctl.loadPowerCapableHost(hostId).phase !== "suspended") {
    return;
  }
  ctl.assertIdleForSuspend(hostId);
  void reconcileMachine(deps, hostId).catch((err: unknown) => {
    deps.logger.warn(
      { error: errorMessage(err), hostId },
      "Requested machine reconciliation failed",
    );
  });
}

export function waitForMachineMaintenance(
  deps: MachineLifecycleDeps,
  hostId: string,
): Promise<void> {
  return (
    machineOpsForDb(deps.db).get("suspend", hostId)?.done ?? Promise.resolve()
  );
}

export function startMachineResume(
  deps: MachineOrchestrationDeps,
  hostId: string,
): void {
  const row = new MachinePowerController(deps).loadPowerCapableHost(hostId);
  if (!RESUME_ELIGIBLE_PHASES.has(row.phase)) {
    throw conflictErr(
      "machine_not_suspended",
      "Only an active or suspended machine can be resumed",
    );
  }
  void resumeMachine(deps, hostId).catch((err: unknown) => {
    deps.logger.warn(
      { error: errorMessage(err), hostId },
      "Requested machine resume will retry in the lifecycle sweep",
    );
  });
}

export function resumeMachine(
  deps: WorkSessionDeps,
  hostId: string,
): Promise<void> {
  const ops = machineOpsForDb(deps.db);
  const activeRemove = ops.get("remove", hostId);
  if (activeRemove) {
    return activeRemove.done.catch(() => undefined);
  }
  const activeSuspend = ops.get("suspend", hostId);
  if (activeSuspend) {
    return activeSuspend.done
      .catch(() => undefined)
      .then(() => new MachinePowerController(deps).resume(hostId, false));
  }
  return new MachinePowerController(deps).resume(hostId, false);
}

export function resumeRemovingMachine(
  deps: WorkSessionDeps,
  hostId: string,
): Promise<void> {
  return new MachinePowerController(deps).resume(hostId, true);
}
