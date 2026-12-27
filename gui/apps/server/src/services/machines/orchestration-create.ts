import { randomUUID } from "node:crypto";
import { desc, eq } from "drizzle-orm";
import {
  createHostId,
  getHost,
  getNonDestroyedHostByLaunchKey,
  hosts,
  updateHost,
} from "@cloudroom/db";
import { jsonValueSchema, type Host, type JsonValue } from "@cloudroom/domain";
import { summarizeStandardIssues } from "@cloudroom/plugin-sdk/internal/host-policy";
import type { PluginMachineProviderCreateResult } from "@cloudroom/plugin-sdk/machine-provider";
import { ApiError } from "../../errors.js";
import { errorMessage } from "../lib/error-log-fields.js";
import {
  getMachineProvider,
  invokeMachineProvider,
  machineProviderDecisionTimeoutMs,
  type PluginMachineProviderRecord,
} from "../plugins/plugin-machine-provider-registry.js";
import { decideWithinBox } from "../threads/dispatch-hooks.js";
import {
  buildCreateProgressReporter,
  consumeCreatePendingLog,
  formatMachineHostResponse,
  MACHINE_CREATE_FAILURE_GRACE_MS,
  machineCreateResultSchema,
  machineOpsForDb,
  machineResourceSchema,
  machineValidateDecisionSchema,
  ownsCreateAttempt,
  removeProviderResource,
  type MachineHostRow,
  type MachineOrchestrationDeps,
  type TrackedMachineOp,
} from "./orchestration-state.js";
import { machineProviderUnavailableReason } from "./provider-availability.js";

export type MachineLaunchDecision =
  | { action: "ready"; host: Host; log: string }
  | { action: "reject"; log: string; message: string }
  | { action: "wait"; log: string; reason: string; sendAt: number };

type SweeperFn = (
  deps: MachineOrchestrationDeps,
  hostId: string,
) => Promise<void>;

let sweepCallback: SweeperFn | null = null;

export function registerMachineSweepHook(hook: SweeperFn): void {
  sweepCallback = hook;
}

function badRequest(msg: string): never {
  throw new ApiError(400, "invalid_request", msg);
}
function rejectedError(msg: string): never {
  throw new ApiError(409, "machine_provider_rejected", msg);
}
function providerFailed(msg: string): never {
  throw new ApiError(502, "machine_provider_failed", msg);
}

class MachineSelectionValidator {
  async parseInputs(
    providerRec: PluginMachineProviderRecord,
    raw: JsonValue | null,
  ): Promise<JsonValue | null> {
    const providerId = providerRec.provider.id;
    const schema = providerRec.provider.inputs;
    if (!schema) {
      if (raw !== null) {
        badRequest(
          `The "${providerId}" machine provider takes no inputs, but the request carried some`,
        );
      }
      return null;
    }

    const call = await invokeMachineProvider(
      providerRec,
      `"${providerId}" machine provider inputs`,
      async () => schema["~standard"].validate(raw ?? {}),
    );
    if (!call.ok) {
      providerFailed(
        `The "${providerId}" machine provider (plugin "${providerRec.pluginId}") failed to validate its inputs: ${call.error}`,
      );
    }
    if (call.value.issues !== undefined) {
      badRequest(
        `The "${providerId}" machine provider refused the inputs: ${summarizeStandardIssues(call.value.issues)}`,
      );
    }

    const checked = jsonValueSchema.safeParse(call.value.value);
    if (!checked.success) {
      providerFailed(
        `The "${providerId}" machine provider parsed its inputs into a value that is not JSON`,
      );
    }
    return checked.data;
  }

  async resolveSelection(args: {
    inputs: JsonValue | null;
    machineProviderId: string;
  }): Promise<{
    inputs: JsonValue | null;
    record: PluginMachineProviderRecord;
  }> {
    const providerRec = getMachineProvider(args.machineProviderId);
    if (!providerRec) {
      badRequest(`Unknown machine provider "${args.machineProviderId}"`);
    }

    const unavailable = await machineProviderUnavailableReason(providerRec);
    if (unavailable !== null) {
      rejectedError(unavailable);
    }

    const validatedInputs = await this.parseInputs(providerRec, args.inputs);
    const validateFn = providerRec.provider.validate;
    if (!validateFn) {
      return { inputs: validatedInputs, record: providerRec };
    }

    const providerId = providerRec.provider.id;
    const timeoutMs = machineProviderDecisionTimeoutMs();
    const result = await invokeMachineProvider(
      providerRec,
      `"${providerId}" machine provider validate`,
      () =>
        decideWithinBox(
          () =>
            Promise.resolve(
              validateFn.call(providerRec.provider, {
                inputs: validatedInputs,
              }),
            ),
          timeoutMs,
        ),
    );
    if (!result.ok) {
      providerFailed(
        `The "${providerId}" machine provider failed to validate the request: ${result.error}`,
      );
    }
    if (!result.value.ok) {
      providerFailed(
        `The "${providerId}" machine provider failed to validate the request: ${result.value.error}`,
      );
    }

    const decision = machineValidateDecisionSchema.safeParse(
      result.value.value,
    );
    if (!decision.success) {
      providerFailed(
        `The "${providerId}" machine provider returned an invalid validate decision`,
      );
    }
    if (decision.data.action === "refuse") {
      rejectedError(decision.data.message);
    }
    return { inputs: validatedInputs, record: providerRec };
  }
}

class MachineLaunchDriver {
  constructor(private readonly deps: MachineOrchestrationDeps) {}

  private triggerCleanup(hostId: string): void {
    const hook = sweepCallback;
    if (!hook) {
      return;
    }
    void hook(this.deps, hostId).catch((err: unknown) => {
      this.deps.logger.warn(
        { error: errorMessage(err), hostId },
        "Machine creation cleanup failed",
      );
    });
  }

  private markCreateFailed(hostId: string, statusMessage: string): void {
    updateHost(this.deps.db, this.deps.hub, hostId, {
      phase: "removing",
      removeRetryAt: Date.now() + MACHINE_CREATE_FAILURE_GRACE_MS,
      statusMessage,
      teardownStatus: "failed",
    });
  }

  private async invokeCreate(
    providerRec: PluginMachineProviderRecord,
    row: MachineHostRow,
    signal: AbortSignal,
  ): Promise<PluginMachineProviderCreateResult> {
    const checkpoint = async (candidate: unknown): Promise<void> => {
      const parsed = machineResourceSchema.parse(candidate);
      if (!ownsCreateAttempt(getHost(this.deps.db, row.id), row)) {
        throw new Error(
          "Machine creation attempt no longer owns this resource",
        );
      }
      updateHost(this.deps.db, this.deps.hub, row.id, { resource: parsed });
    };

    const call = await invokeMachineProvider(
      providerRec,
      "machine create",
      () =>
        providerRec.provider.create({
          attempt: row.attempt,
          checkpoint,
          inputs: row.inputs,
          key: row.launchKey!,
          report: buildCreateProgressReporter(this.deps, row),
          signal,
        }),
    );
    if (!call.ok) {
      throw new Error(call.error);
    }
    return machineCreateResultSchema.parse(call.value);
  }

  private async runAttempt(
    providerRec: PluginMachineProviderRecord,
    row: MachineHostRow,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      const outcome = await this.invokeCreate(providerRec, row, signal);
      const latest = getHost(this.deps.db, row.id);

      if (outcome.status === "failed") {
        if (signal.aborted && latest?.phase === "removing") {
          return;
        }
        if (ownsCreateAttempt(latest, row)) {
          this.markCreateFailed(row.id, outcome.message);
        }
        return;
      }

      if (!ownsCreateAttempt(latest, row)) {
        await removeProviderResource(this.deps, providerRec, {
          hostId: row.id,
          resource: outcome.resource,
          signal: new AbortController().signal,
        });
        return;
      }

      if (latest.phase === "removing") {
        updateHost(this.deps.db, this.deps.hub, row.id, {
          removeRetryAt: Date.now(),
          resource: outcome.resource,
        });
        return;
      }

      updateHost(this.deps.db, this.deps.hub, row.id, {
        inputs: null,
        machineOperationId: null,
        name: outcome.name,
        pendingLog: "",
        phase: "active",
        removeRetryAt: null,
        resource: outcome.resource,
        statusMessage: null,
        suspendedAt: null,
        teardownAttempt: 0,
        teardownStatus: null,
      });
      this.deps.hub.notifyHost(row.id, ["host-connected"]);
    } catch (err) {
      const latest = getHost(this.deps.db, row.id);
      if (signal.aborted && latest?.phase === "removing") {
        return;
      }
      if (ownsCreateAttempt(latest, row)) {
        const label = `The "${providerRec.provider.id}" machine provider (plugin "${providerRec.pluginId}") failed`;
        this.markCreateFailed(row.id, `${label}: ${errorMessage(err)}`);
      }
    }
  }

  launch(
    providerRec: PluginMachineProviderRecord,
    row: MachineHostRow,
  ): TrackedMachineOp {
    const op = machineOpsForDb(this.deps.db).runOrJoin(
      "create",
      row.id,
      (signal) => this.runAttempt(providerRec, row, signal),
    );
    // Catch both fulfillment and rejection so DB errors during failure
    // recording never escape as unhandled rejections. On rejection, leave
    // recovery to the periodic sweep instead of tight-looping cleanup.
    void op.done.then(
      () => this.triggerCleanup(row.id),
      (err: unknown) => {
        this.deps.logger.warn(
          { error: errorMessage(err), hostId: row.id },
          "Machine creation task failed",
        );
      },
    );
    return op;
  }

  private createHostRow(
    providerRec: PluginMachineProviderRecord,
    launchKey: string,
    lifetime: "standalone" | "thread",
    inputs: JsonValue | null,
    nowMs: number,
  ): MachineHostRow {
    const hostId = createHostId();
    const prior = this.deps.db
      .select({ attempt: hosts.attempt })
      .from(hosts)
      .where(eq(hosts.launchKey, launchKey))
      .orderBy(desc(hosts.attempt))
      .limit(1)
      .get();
    const suffix = hostId.replace(/[^a-z0-9]/giu, "").slice(-6);
    const title = providerRec.provider.displayName;
    const hostType =
      lifetime === "thread" && providerRec.provider.ephemeral
        ? "ephemeral"
        : "persistent";

    this.deps.db
      .insert(hosts)
      .values({
        attempt: (prior?.attempt ?? 0) + 1,
        createdAt: nowMs,
        id: hostId,
        inputs,
        launchKey,
        machineOperationId: `${providerRec.pluginId}:${randomUUID()}`,
        machineProviderId: providerRec.provider.id,
        name: `${title} ${suffix}`,
        pendingLog: "",
        phase: "creating",
        resource: null,
        statusMessage: `Creating ${title}…`,
        type: hostType,
        updatedAt: nowMs,
      })
      .run();

    this.deps.hub.notifyHost(hostId, ["host-connected"]);
    return getHost(this.deps.db, hostId)!;
  }

  ask(params: {
    inputs: JsonValue | null;
    key: string;
    lifetime: "standalone" | "thread";
    record: PluginMachineProviderRecord;
  }): MachineLaunchDecision {
    const nowMs = Date.now();
    const existing = getNonDestroyedHostByLaunchKey(this.deps.db, params.key);

    if (!existing) {
      const created = this.createHostRow(
        params.record,
        params.key,
        params.lifetime,
        params.inputs,
        nowMs,
      );
      this.launch(params.record, created);
      return {
        action: "wait",
        log: consumeCreatePendingLog(this.deps, created),
        reason: created.statusMessage ?? "Creating machine…",
        sendAt: nowMs + 1_000,
      };
    }

    const mismatch =
      existing.machineProviderId !== params.record.provider.id ||
      (existing.phase === "creating" &&
        JSON.stringify(existing.inputs) !== JSON.stringify(params.inputs));
    if (mismatch) {
      throw new ApiError(
        409,
        "machine_launch_key_conflict",
        `Machine launch key "${params.key}" is already in use`,
      );
    }

    const log = consumeCreatePendingLog(this.deps, existing);
    if (existing.phase === "removing") {
      if (
        existing.teardownAttempt === 0 &&
        existing.teardownStatus === "failed" &&
        existing.removeRetryAt !== null &&
        existing.removeRetryAt > nowMs
      ) {
        updateHost(this.deps.db, this.deps.hub, existing.id, {
          removeRetryAt: nowMs,
        });
        this.triggerCleanup(existing.id);
      }
      return {
        action: "reject",
        log,
        message: existing.statusMessage ?? "Machine creation was cancelled",
      };
    }

    if (existing.phase !== "creating") {
      return {
        action: "ready",
        host: formatMachineHostResponse(existing, this.deps),
        log,
      };
    }

    this.launch(params.record, existing);
    return {
      action: "wait",
      log,
      reason: existing.statusMessage ?? "Creating machine…",
      sendAt: nowMs + 1_000,
    };
  }
}

const selectionValidator = new MachineSelectionValidator();

export function startMachineCreate(
  deps: MachineOrchestrationDeps,
  providerRec: PluginMachineProviderRecord,
  row: MachineHostRow,
): TrackedMachineOp {
  return new MachineLaunchDriver(deps).launch(providerRec, row);
}

export function askMachineLaunch(
  deps: MachineOrchestrationDeps,
  args: {
    inputs: JsonValue | null;
    key: string;
    lifetime: "standalone" | "thread";
    record: PluginMachineProviderRecord;
  },
): MachineLaunchDecision {
  return new MachineLaunchDriver(deps).ask(args);
}

export function parseMachineProviderInputs(
  providerRec: PluginMachineProviderRecord,
  raw: JsonValue | null,
): Promise<JsonValue | null> {
  return selectionValidator.parseInputs(providerRec, raw);
}

export function prepareMachineProviderSelection(
  _deps: MachineOrchestrationDeps,
  args: { inputs: JsonValue | null; machineProviderId: string },
): Promise<{
  inputs: JsonValue | null;
  record: PluginMachineProviderRecord;
}> {
  return selectionValidator.resolveSelection(args);
}

export async function submitMachine(
  deps: MachineOrchestrationDeps,
  args: {
    inputs: JsonValue | null;
    key?: string;
    machineProviderId: string;
  },
): Promise<Host> {
  const launchKey = args.key ?? `machine-${randomUUID()}`;
  const { inputs, record } = await selectionValidator.resolveSelection(args);
  const verdict = askMachineLaunch(deps, {
    inputs,
    key: launchKey,
    lifetime: "standalone",
    record,
  });
  if (verdict.action === "reject") {
    rejectedError(verdict.message);
  }
  const row = getNonDestroyedHostByLaunchKey(deps.db, launchKey);
  if (!row) {
    rejectedError("Machine was removed");
  }
  return formatMachineHostResponse(row, deps);
}
