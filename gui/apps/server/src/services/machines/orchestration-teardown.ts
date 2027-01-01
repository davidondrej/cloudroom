import { randomUUID } from "node:crypto";
import {
  getHost,
  markHostEnvironmentsDestroyed,
  updateHost,
} from "@cloudroom/db";
import { errorMessage } from "../lib/error-log-fields.js";
import {
  getMachineProvider,
  invokeMachineProvider,
  type PluginMachineProviderRecord,
} from "../plugins/plugin-machine-provider-registry.js";
import { endTerminals } from "../terminals/terminals.js";
import {
  buildLifecycleProgressReporter,
  expireActiveMachineSessions,
  hostNeverConnected,
  MACHINE_REMOVE_RETRY_DELAY_MS,
  machineOpsForDb,
  machineRemoveResultSchema,
  markRemovalBlockedByMissingProvider,
  removeHostProjectSources,
  removeProviderResource,
  type MachineHostRow,
  type MachineOrchestrationDeps,
} from "./orchestration-state.js";
import { serverAccess } from "./server-access.js";

class MachineTeardownTask {
  constructor(
    private readonly deps: MachineOrchestrationDeps,
    private readonly hostId: string,
  ) {}

  private stillOwnsOp(opId: string): boolean {
    // The operation ID alone fences this removal: its plugin may be disabled
    // mid-way, and the row must still record progress or a retryable failure.
    const row = getHost(this.deps.db, this.hostId);
    return row?.phase === "removing" && row.machineOperationId === opId;
  }

  private async settleConflictingOps(): Promise<void> {
    const ops = machineOpsForDb(this.deps.db);
    const activeCreate = ops.get("create", this.hostId);
    if (activeCreate) {
      activeCreate.controller.abort();
      await activeCreate.done.catch(() => undefined);
    }

    const activePower = [
      ops.get("suspend", this.hostId),
      ops.get("resume", this.hostId),
    ].filter((op) => op !== undefined);
    if (activePower.length > 0) {
      await Promise.all(
        activePower.map((op) => op.done.catch(() => undefined)),
      );
    }
  }

  private async removeComputeOrReconcile(
    providerRec: PluginMachineProviderRecord,
    row: MachineHostRow,
    signal: AbortSignal,
  ): Promise<void> {
    if (row.resource !== null) {
      await removeProviderResource(this.deps, providerRec, {
        hostId: this.hostId,
        resource: row.resource,
        signal,
      });
      return;
    }

    const reply = await invokeMachineProvider(
      providerRec,
      "machine cleanup reconciliation",
      () =>
        providerRec.provider.reconcileCleanup({
          key: row.launchKey ?? this.hostId,
          report: buildLifecycleProgressReporter(this.deps, this.hostId),
          signal,
        }),
    );
    if (!reply.ok) {
      throw new Error(reply.error);
    }
    const outcome = machineRemoveResultSchema.parse(reply.value);
    if (outcome.status === "failed") {
      throw new Error(outcome.message);
    }
  }

  private async finalizeDestroyed(
    providerRec: PluginMachineProviderRecord,
    row: MachineHostRow,
    opId: string,
    destroyEnvs: boolean,
    savedFailureMsg: string | null,
  ): Promise<void> {
    await this.deps.machineAuth.revokeHostAuthKeys({ hostId: this.hostId });
    await serverAccess.release(this.deps, {
      hostId: this.hostId,
      key: row.launchKey ?? this.hostId,
      owner: providerRec.pluginId,
    });
    if (!this.stillOwnsOp(opId)) {
      return;
    }

    endTerminals(this.deps, { hostId: this.hostId }, "daemon-disconnect");
    expireActiveMachineSessions(this.deps, this.hostId);
    if (destroyEnvs) {
      markHostEnvironmentsDestroyed(this.deps.db, this.deps.hub, this.hostId);
    }
    removeHostProjectSources(this.deps, this.hostId);
    this.deps.lifecycleDedupers.providerModelCatalogs.forgetHost(
      this.deps,
      this.hostId,
    );

    updateHost(this.deps.db, this.deps.hub, this.hostId, {
      destroyedAt: Date.now(),
      inputs: null,
      machineOperationId: null,
      pendingLog: "",
      phase: "destroyed",
      removeRetryAt: null,
      resource: null,
      statusMessage: savedFailureMsg,
      suspendedAt: null,
      teardownStatus: "removed",
    });
    this.deps.hub.notifyHost(this.hostId, ["host-disconnected"]);
  }

  async run(): Promise<void> {
    const ops = machineOpsForDb(this.deps.db);
    const activeRemove = ops.get("remove", this.hostId);
    if (activeRemove) {
      await activeRemove.done;
      return;
    }

    await this.settleConflictingOps();

    const joined = ops.get("remove", this.hostId);
    if (joined) {
      await joined.done;
      return;
    }

    const row = getHost(this.deps.db, this.hostId);
    if (
      !row ||
      row.destroyedAt !== null ||
      !row.machineProviderId ||
      row.phase !== "removing"
    ) {
      return;
    }

    const providerRec = getMachineProvider(row.machineProviderId);
    if (!providerRec) {
      markRemovalBlockedByMissingProvider(this.deps, row);
      return;
    }

    const opId = `${providerRec.pluginId}:${randomUUID()}`;
    const savedCreateErr =
      row.teardownAttempt === 0 && row.teardownStatus === "failed"
        ? row.statusMessage
        : null;
    const destroyEnvs =
      row.type === "ephemeral" || hostNeverConnected(this.deps, row);

    updateHost(this.deps.db, this.deps.hub, this.hostId, {
      machineOperationId: opId,
      statusMessage: savedCreateErr,
      teardownAttempt: row.teardownAttempt + 1,
      teardownStatus: "running",
    });

    const op = ops.runOrJoin("remove", this.hostId, async (signal) => {
      try {
        const hadResource = row.resource !== null;
        await this.removeComputeOrReconcile(providerRec, row, signal);
        if (!this.stillOwnsOp(opId)) {
          return;
        }
        // Clear the provider resource right after compute removal so a later
        // access-release retry reconciles instead of removing compute twice.
        if (hadResource) {
          updateHost(this.deps.db, this.deps.hub, this.hostId, {
            resource: null,
          });
        }
        await this.finalizeDestroyed(
          providerRec,
          row,
          opId,
          destroyEnvs,
          savedCreateErr,
        );
      } catch (err) {
        if (!this.stillOwnsOp(opId)) {
          return;
        }
        updateHost(this.deps.db, this.deps.hub, this.hostId, {
          removeRetryAt: Date.now() + MACHINE_REMOVE_RETRY_DELAY_MS,
          statusMessage: errorMessage(err),
          teardownStatus: "failed",
        });
      }
    });
    await op.done;
  }
}

export function executeMachineTeardown(
  deps: MachineOrchestrationDeps,
  hostId: string,
): Promise<void> {
  return new MachineTeardownTask(deps, hostId).run();
}
