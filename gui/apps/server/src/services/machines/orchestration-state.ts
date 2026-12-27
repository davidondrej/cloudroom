import { and, eq } from "drizzle-orm";
import { z } from "zod";
import {
  deleteProjectSource,
  getHost,
  hostDaemonSessions,
  listProjectSourcesByHost,
  updateHost,
} from "@cloudroom/db";
import { jsonValueSchema, type Host } from "@cloudroom/domain";
import type {
  PluginMachineProviderProgress,
  PluginMachineProviderResource,
} from "@cloudroom/plugin-sdk/machine-provider";
import { handleHostRemoved } from "../../internal/session-owner-side-effects.js";
import {
  getMachineProvider,
  invokeMachineProvider,
  type PluginMachineProviderRecord,
} from "../plugins/plugin-machine-provider-registry.js";
import type { ThreadProvisioningDeps } from "../threads/thread-provisioning-environment.js";

export type MachineOrchestrationDeps = ThreadProvisioningDeps;
export type MachineLifecycleDeps = Pick<
  MachineOrchestrationDeps,
  "db" | "hub" | "logger"
>;
export type MachineHostRow = NonNullable<ReturnType<typeof getHost>>;

export const MACHINE_CREATE_FAILURE_GRACE_MS = 30_000;
export const MACHINE_REMOVE_RETRY_DELAY_MS = 60_000;
export const OFFLINE_ENVIRONMENT_CLEANUP_MSG =
  "This machine is offline, so its environments can't be removed. Reconnect it, or forget it if it's gone for good.";

const RESOURCE_BYTE_LIMIT = 16_384;
const PROGRESS_STEP_LIMIT = 500;
const PROGRESS_LOG_WINDOW = 16_384;

function isBoundedProviderResource(
  candidate: unknown,
): candidate is PluginMachineProviderResource {
  return (
    candidate !== null &&
    Buffer.byteLength(JSON.stringify(candidate)) <= RESOURCE_BYTE_LIMIT
  );
}

export const machineResourceSchema = jsonValueSchema
  .refine(
    (val): val is PluginMachineProviderResource => val !== null,
    "Allocated machine resource must not be null",
  )
  .refine(isBoundedProviderResource, "Resource exceeds 16 KiB");

const failedStatusSchema = z
  .object({
    message: z.string().min(1),
    status: z.literal("failed"),
  })
  .strict();

export const machineCreateResultSchema = z.discriminatedUnion("status", [
  z
    .object({
      name: z.string().trim().min(1).max(200),
      resource: machineResourceSchema,
      status: z.literal("created"),
    })
    .strict(),
  failedStatusSchema,
]);

export const machineResourceResultSchema = z
  .object({ resource: machineResourceSchema })
  .strict();

export const machineRemoveResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("removed") }).strict(),
  failedStatusSchema,
]);

export const machineValidateDecisionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("accept") }).strict(),
  z
    .object({
      action: z.literal("refuse"),
      message: z.string().min(1).max(500),
    })
    .strict(),
]);

export interface TrackedMachineOp {
  controller: AbortController;
  done: Promise<void>;
}

export type MachineOpKind = "create" | "suspend" | "resume" | "remove";

export interface SweepPassContext {
  isReevaluation: boolean;
  retryFailed: boolean;
}

export type SweepPassRunner = (ctx: SweepPassContext) => Promise<void>;

interface DeferredVoid {
  promise: Promise<void>;
  reject: (reason: unknown) => void;
  resolve: () => void;
}

function createDeferredVoid(): DeferredVoid {
  let resolve!: () => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

interface QueuedSweepRequest {
  deferred: DeferredVoid;
  retryFailed: boolean;
  runner: SweepPassRunner;
}

interface ActiveSweepLane {
  queued: QueuedSweepRequest | null;
}

/**
 * Per-DB coordinator for in-flight machine lifecycle operations and serialized
 * per-host sweep lanes.
 *
 * Each sweep lane separates the currently executing pass from a single coalesced
 * follow-up pass:
 * - A failure in pass 1 rejects pass 1's caller(s) without discarding pass 2.
 * - Deleting an empty lane occurs synchronously with checking `lane.queued`,
 *   eliminating the microtask race window where a late retry could be dropped.
 */
class HostOperationCoordinator {
  private readonly activeOps = new Map<string, TrackedMachineOp>();
  private readonly sweepLanes = new Map<string, ActiveSweepLane>();

  private opKey(kind: MachineOpKind, hostId: string): string {
    return `${kind}\0${hostId}`;
  }

  get(kind: MachineOpKind, hostId: string): TrackedMachineOp | undefined {
    return this.activeOps.get(this.opKey(kind, hostId));
  }

  has(kind: MachineOpKind, hostId: string): boolean {
    return this.activeOps.has(this.opKey(kind, hostId));
  }

  abort(kind: MachineOpKind, hostId: string): void {
    this.activeOps.get(this.opKey(kind, hostId))?.controller.abort();
  }

  runOrJoin(
    kind: MachineOpKind,
    hostId: string,
    executor: (signal: AbortSignal) => Promise<void>,
  ): TrackedMachineOp {
    const key = this.opKey(kind, hostId);
    const current = this.activeOps.get(key);
    if (current !== undefined) {
      return current;
    }

    const controller = new AbortController();
    const record: TrackedMachineOp = {
      controller,
      done: Promise.resolve(),
    };
    this.activeOps.set(key, record);

    let work: Promise<void>;
    try {
      work = executor(controller.signal);
    } catch (syncErr) {
      this.activeOps.delete(key);
      record.done = Promise.reject(syncErr);
      return record;
    }

    record.done = work.finally(() => {
      if (this.activeOps.get(key) === record) {
        this.activeOps.delete(key);
      }
    });
    return record;
  }

  scheduleSweep(
    hostId: string,
    options: { retryFailed?: boolean; runPass: SweepPassRunner },
  ): Promise<void> {
    const wantRetry = options.retryFailed === true;
    const existingLane = this.sweepLanes.get(hostId);

    if (existingLane !== undefined) {
      if (existingLane.queued === null) {
        existingLane.queued = {
          deferred: createDeferredVoid(),
          retryFailed: wantRetry,
          runner: options.runPass,
        };
      } else {
        if (wantRetry) {
          existingLane.queued.retryFailed = true;
        }
        // Keep the latest runner so an explicit follow-up sweep executes cleanly.
        existingLane.queued.runner = options.runPass;
      }
      return existingLane.queued.deferred.promise;
    }

    const lane: ActiveSweepLane = { queued: null };
    this.sweepLanes.set(hostId, lane);
    const firstDeferred = createDeferredVoid();

    void this.drainSweepLane(hostId, lane, {
      deferred: firstDeferred,
      isReevaluation: false,
      retryFailed: wantRetry,
      runner: options.runPass,
    });

    return firstDeferred.promise;
  }

  private async drainSweepLane(
    hostId: string,
    lane: ActiveSweepLane,
    initial: {
      deferred: DeferredVoid;
      isReevaluation: boolean;
      retryFailed: boolean;
      runner: SweepPassRunner;
    },
  ): Promise<void> {
    let step = initial;

    for (;;) {
      try {
        await step.runner({
          isReevaluation: step.isReevaluation,
          retryFailed: step.retryFailed,
        });
        step.deferred.resolve();
      } catch (err) {
        step.deferred.reject(err);
      }

      // Synchronous handoff: either promote the coalesced follow-up pass or
      // remove the lane before yielding, so no caller can join a dead lane.
      const pending = lane.queued;
      if (pending === null) {
        if (this.sweepLanes.get(hostId) === lane) {
          this.sweepLanes.delete(hostId);
        }
        return;
      }

      lane.queued = null;
      step = {
        deferred: pending.deferred,
        isReevaluation: true,
        retryFailed: pending.retryFailed,
        runner: pending.runner,
      };
    }
  }
}

const staleLifecycleErrors = new WeakSet<object>();

export function markStaleLifecycleOpError(caught: unknown): void {
  if (caught !== null && typeof caught === "object") {
    staleLifecycleErrors.add(caught);
  }
}

export function isStaleLifecycleOpError(caught: unknown): boolean {
  return (
    caught !== null &&
    typeof caught === "object" &&
    staleLifecycleErrors.has(caught)
  );
}

const coordinators = new WeakMap<object, HostOperationCoordinator>();

export function machineOpsForDb(db: object): HostOperationCoordinator {
  let coord = coordinators.get(db);
  if (coord === undefined) {
    coord = new HostOperationCoordinator();
    coordinators.set(db, coord);
  }
  return coord;
}

// A daemon session marks its host seen, so no lastSeenAt means it never connected.
export function hostNeverConnected(
  deps: Pick<MachineOrchestrationDeps, "hub">,
  row: MachineHostRow,
): boolean {
  return !deps.hub.hasDaemonForHost(row.id) && row.lastSeenAt === null;
}

// Removal can't finish without its machine provider. Name it so the user can
// turn it back on and retry, instead of a silent "Removing" (#2930).
export function markRemovalBlockedByMissingProvider(
  deps: MachineLifecycleDeps,
  row: MachineHostRow,
): void {
  if (row.phase !== "removing") {
    return;
  }
  const providerId = row.machineProviderId;
  updateHost(deps.db, deps.hub, row.id, {
    removeRetryAt: Date.now() + MACHINE_REMOVE_RETRY_DELAY_MS,
    statusMessage: `Removal is waiting for the "${providerId}" machine provider. Turn its plugin back on, then retry cleanup.`,
    teardownAttempt: row.teardownAttempt + 1,
    teardownStatus: "failed",
  });
}

export function ownsCreateAttempt(
  current: ReturnType<typeof getHost>,
  owner: MachineHostRow,
): current is MachineHostRow {
  if (current === null || current.destroyedAt !== null) {
    return false;
  }
  const sameAttempt =
    current.id === owner.id &&
    current.attempt === owner.attempt &&
    current.machineProviderId === owner.machineProviderId &&
    current.machineOperationId === owner.machineOperationId;
  return (
    sameAttempt &&
    (current.phase === "creating" || current.phase === "removing")
  );
}

export function ownsLifecycleOp(
  current: ReturnType<typeof getHost>,
  providerId: string,
  operationId: string,
  allowedPhases: MachineHostRow["phase"] | readonly MachineHostRow["phase"][],
): current is MachineHostRow {
  if (current === null || current.destroyedAt !== null) {
    return false;
  }
  if (
    current.machineProviderId !== providerId ||
    current.machineOperationId !== operationId
  ) {
    return false;
  }
  const pluginId = getMachineProvider(providerId)?.pluginId;
  if (pluginId === undefined || !operationId.startsWith(`${pluginId}:`)) {
    return false;
  }
  return typeof allowedPhases === "string"
    ? current.phase === allowedPhases
    : allowedPhases.includes(current.phase);
}

export function buildCreateProgressReporter(
  deps: MachineOrchestrationDeps,
  owner: MachineHostRow,
): PluginMachineProviderProgress {
  const loadCreatingRow = (): MachineHostRow | null => {
    const latest = getHost(deps.db, owner.id);
    return ownsCreateAttempt(latest, owner) && latest.phase === "creating"
      ? latest
      : null;
  };

  const commitProgress = (
    patch: Partial<Pick<MachineHostRow, "pendingLog" | "statusMessage">>,
  ): void => {
    updateHost(deps.db, deps.hub, owner.id, patch);
    deps.hub.notifyHost(owner.id, ["host-connected"]);
  };

  return {
    step(text) {
      if (loadCreatingRow() === null) {
        return;
      }
      commitProgress({ statusMessage: text.slice(0, PROGRESS_STEP_LIMIT) });
    },
    log(text) {
      const latest = loadCreatingRow();
      if (latest === null) {
        return;
      }
      const chunk = text.endsWith("\n") ? text : `${text}\n`;
      commitProgress({
        pendingLog: (latest.pendingLog + chunk).slice(-PROGRESS_LOG_WINDOW),
      });
    },
  };
}

export function buildLifecycleProgressReporter(
  deps: MachineLifecycleDeps,
  hostId: string,
): PluginMachineProviderProgress {
  const snapshot = getHost(deps.db, hostId);
  const expected =
    snapshot === null
      ? null
      : {
          opId: snapshot.machineOperationId,
          phase: snapshot.phase,
          providerId: snapshot.machineProviderId,
        };

  return {
    step(text) {
      if (expected === null) {
        return;
      }
      const latest = getHost(deps.db, hostId);
      const stillMatches =
        latest !== null &&
        latest.destroyedAt === null &&
        latest.machineOperationId === expected.opId &&
        latest.machineProviderId === expected.providerId &&
        latest.phase === expected.phase;
      if (!stillMatches) {
        return;
      }
      updateHost(deps.db, deps.hub, hostId, {
        statusMessage: text.slice(0, PROGRESS_STEP_LIMIT),
      });
      deps.hub.notifyHost(hostId, ["host-connected"]);
    },
    log(text) {
      deps.logger.info({ hostId }, text.slice(-PROGRESS_LOG_WINDOW));
    },
  };
}

export function consumeCreatePendingLog(
  deps: MachineOrchestrationDeps,
  row: MachineHostRow,
): string {
  if (row.pendingLog.length === 0) {
    return "";
  }
  updateHost(deps.db, deps.hub, row.id, { pendingLog: "" });
  return row.pendingLog;
}

export function formatMachineHostResponse(
  row: MachineHostRow,
  deps: Pick<MachineOrchestrationDeps, "hub">,
): Host {
  const teardown =
    row.teardownStatus === null
      ? null
      : { attempt: row.teardownAttempt, status: row.teardownStatus };

  return {
    createdAt: row.createdAt,
    id: row.id,
    lastRejectedProtocolVersion: row.lastRejectedProtocolVersion,
    lastSeenAt: row.lastSeenAt,
    lifecycle: {
      message: row.statusMessage,
      pendingLog: row.pendingLog,
      phase: row.phase,
      suspendedAt: row.suspendedAt,
      teardown,
    },
    machineProviderId: row.machineProviderId,
    maxPermissionMode: row.maxPermissionMode,
    name: row.name,
    platform: row.platform,
    status: deps.hub.hasDaemonForHost(row.id) ? "connected" : "disconnected",
    type: row.type,
    updatedAt: row.updatedAt,
  };
}

export function expireActiveMachineSessions(
  deps: MachineOrchestrationDeps,
  hostId: string,
): void {
  const sessions = deps.db
    .select({ id: hostDaemonSessions.id })
    .from(hostDaemonSessions)
    .where(
      and(
        eq(hostDaemonSessions.hostId, hostId),
        eq(hostDaemonSessions.status, "active"),
      ),
    )
    .all();

  for (const { id: sessionId } of sessions) {
    handleHostRemoved(deps, { hostId, sessionId });
  }
}

export function removeHostProjectSources(
  deps: MachineLifecycleDeps,
  hostId: string,
): void {
  const sources = listProjectSourcesByHost(deps.db, hostId);
  for (const entry of sources) {
    deleteProjectSource(deps.db, deps.hub, entry.id);
  }
}

export async function removeProviderResource(
  deps: MachineOrchestrationDeps,
  record: PluginMachineProviderRecord,
  args: {
    hostId: string;
    resource: PluginMachineProviderResource;
    signal: AbortSignal;
  },
): Promise<void> {
  const result = await invokeMachineProvider(record, "machine remove", () =>
    record.provider.remove({
      hostId: args.hostId,
      report: buildLifecycleProgressReporter(deps, args.hostId),
      resource: args.resource,
      signal: args.signal,
    }),
  );
  if (!result.ok) {
    throw new Error(result.error);
  }
  const decision = machineRemoveResultSchema.parse(result.value);
  if (decision.status === "failed") {
    throw new Error(decision.message);
  }
}
