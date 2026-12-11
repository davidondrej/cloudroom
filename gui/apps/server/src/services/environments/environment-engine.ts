import { existsSync, readFileSync } from "node:fs";
import { readdir, rm, rmdir } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { listProcessesWithCwdUnder } from "@cloudroom/process-utils";
import { withHostCleanup } from "../hosts/cleanup-context.js";
import { readPrimaryHostIdFromDataDir } from "../hosts/primary-host.js";
import { findHostDataDir } from "../lib/entity-lookup.js";
import { updateThread } from "@cloudroom/db";
import { assertEnvironmentPathAvailable } from "./path-admission.js";
import {
  markRemovalStarted,
  ownIgnoredDir,
  restoreWorktreeWork,
  saveWorktreeWork,
  savedBeforeRemoval,
  undoWorktreeSave,
} from "./worktree-work.js";
import { saveThreadProvisionContext } from "../threads/thread-startup-store.js";
import {
  refreshAttachedEnvironmentBranch,
  resolveProviderOperationContext,
  resolveRestoreOperationContext,
} from "../threads/thread-environment-placement.js";
import { withEnvironmentCleanupSlot } from "./cleanup-concurrency.js";
import { ensureHostSessionReadyForWork } from "../hosts/host-lifecycle.js";
import { foreignProviderOwnedPathRefusal } from "../threads/workspace-path-claims.js";
import {
  getHostPathFlavorForHost,
  invalidHostPathMessage,
} from "../lib/host-path.js";
import {
  runEnvironmentHook,
  ENVIRONMENT_HOOK_TIMEOUT_MS,
} from "./environment-hooks.js";
import { eq, and, inArray, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  releaseFinishedEnvironmentPreparationOwners,
  environmentHasLiveThreads,
  environmentHasRestorableThreads,
  environmentIsQuiet,
  environments,
  findEnvironmentSharingPath,
  getEnvironment,
  getThread,
  findProjectEnvironmentByHostPath,
  getPreparingEnvironment,
  claimEnvironmentPath,
  bindEnvironmentPath,
  listProviderLifecycleEnvironments,
  updatePreparingEnvironment,
  type DbConnection,
  type DbTransaction,
  type EnvironmentRow,
  events,
  type DbNotifier,
  type DbQueryConnection,
  threads,
} from "@cloudroom/db";
import {
  canonicalizeHostPath,
  isAbsoluteHostPath,
  jsonValueSchema,
  type Environment,
  type EnvironmentMachineSelection,
  type Host,
  type JsonValue,
  type Project,
  type PromptInput,
  type ProvisioningTranscriptEntry,
  type SystemThreadProvisioningStatus,
  type ThreadStatus,
  threadScope,
} from "@cloudroom/domain";
import { type ThreadResponse } from "@cloudroom/server-contract";
import {
  type PluginEnvironmentProviderCreateResult,
  type PluginEnvironmentProviderProgress,
} from "@cloudroom/plugin-sdk/environment-provider";
import {
  type ThreadProvisioningDeps,
  ensureWorkspaceReadyEventInTransaction,
} from "../threads/thread-provisioning-environment.js";
import { queueChildThreadTurnNotificationBestEffort } from "../threads/child-thread-notifications.js";
import { isParentNotifiableChildThread } from "../threads/thread-parent.js";
import {
  toEnvironmentResponse,
  worktreeRestores as restores,
} from "./environment-response.js";
import { DEFAULT_ENVIRONMENT_PROVIDER_ID } from "./environment-provider-ids.js";
import {
  getEnvironmentProvider,
  invokeEnvironmentProvider,
  listEnvironmentProviders,
  requestEnvironmentProvisioningRecheck,
  type PluginEnvironmentProviderRecord,
} from "../plugins/plugin-environment-provider-registry.js";
import {
  applyLoggedEnvironmentLifecycleEvent,
  applyLoggedEnvironmentLifecycleEventInTransaction,
} from "./lifecycle-outcome.js";
import { buildEnvironmentProvisionCommand } from "../threads/thread-create-helpers.js";
import { recordProvisionedEnvironmentWorkspace } from "@cloudroom/db/internal-environment-lifecycle";
import { noteWorkspaceCreated } from "../system/first-response-telemetry.js";
import { ApiError } from "../../errors.js";
import { type AppDeps } from "../../types.js";
import {
  appendThreadProvisioningEvent,
  appendSystemErrorEventInTransaction,
  appendThreadProvisioningEventInTransaction,
  buildCwdBranchEntries,
} from "../threads/thread-events.js";
import { type EnvironmentProvisionRequest } from "./environment-provision-request.js";
import {
  createLiveHostCommandExecution,
  expectedLiveHostCommandErrorLogFields,
  LIVE_DAEMON_COMMAND_TIMEOUT_MS,
  runLiveHostCommand,
} from "../hosts/live-command.js";
import { applyLoggedThreadLifecycleEventInTransaction } from "../threads/lifecycle-outcome.js";
import {
  clearThreadProvisionSchedule,
  getThreadProvisionContext,
} from "../threads/thread-startup-store.js";
import { advanceThreadProvisioning } from "../threads/thread-provisioning.js";
import {
  finalizeStoppedThreadInTransaction,
  requestThreadStopForCurrentState,
} from "../threads/thread-lifecycle.js";
import {
  emptyCommandResultSideEffects,
  type CommandResultPostCommitAction,
  type CommandResultSideEffectsDeps,
  type CommandResultReportForType,
  type CommandResultSideEffectsResult,
  type HostDaemonCommandExecutionRecord,
  type HostDaemonCommandForType,
} from "../../internal/command-result-side-effects.js";
import { errorMessage } from "../lib/error-log-fields.js";
import { perDbRegistry } from "../lib/per-db-registry.js";
import { isHostUnavailableApiError } from "../hosts/online-rpc.js";

type Deps = ThreadProvisioningDeps;

export interface ProviderOperationContext {
  thread: ThreadResponse;
  project: Project;
  host: Host;
  machine: EnvironmentMachineSelection;
  projectCheckout: { path: string; experimental_ownsPath: boolean } | null;
  gitRemote: string | null;
  inputs: JsonValue | null;
  suggestedBranchName: string;
  environment: Environment | null;
}

interface ActiveOperation {
  kind: "create" | "attach" | "remove";
  controller: AbortController;
  done: Promise<void>;
  cancellation: Promise<void> | null;
}

const resourceSchema = jsonValueSchema.refine(
  (value) => Buffer.byteLength(JSON.stringify(value)) <= 16_384,
  "Resource exceeds 16 KiB",
);
const createResultSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("created"),
    path: z.string().min(1),
    ownsPath: z.boolean().default(false),
    mergeBaseBranch: z.string().min(1).optional(),
    resource: resourceSchema.optional(),
  }),
  z.object({
    status: z.literal("failed"),
    message: z.string().min(1),
  }),
]);
const removeResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("removed") }),
  z.object({ status: z.literal("failed"), message: z.string().min(1) }),
]);
const environmentOperations = new WeakMap<
  object,
  Map<string, ActiveOperation>
>();

function writeEnvironment(
  deps: Pick<Deps, "db" | "hub">,
  environmentId: string,
  change: Partial<EnvironmentRow>,
): void {
  deps.db
    .update(environments)
    .set({ ...change, updatedAt: Date.now() })
    .where(eq(environments.id, environmentId))
    .run();
  deps.hub.notifyEnvironment(environmentId, ["metadata-changed"]);
}

function mutateProvisioning(
  deps: Deps,
  provisioning: EnvironmentRow,
  phases: EnvironmentRow["status"][],
  change: (row: EnvironmentRow) => void,
): boolean {
  const row = getEnvironment(deps.db, provisioning.id);
  if (
    row === null ||
    row.attempt !== provisioning.attempt ||
    row.ownerThreadId !== provisioning.ownerThreadId ||
    !phases.includes(row.status)
  )
    return false;
  const before = JSON.stringify(row);
  change(row);
  if (JSON.stringify(row) === before) return false;
  const updated = updatePreparingEnvironment(deps.db, row);
  if (updated) deps.hub.notifyEnvironment(row.id, ["metadata-changed"]);
  return updated;
}

function provisioningReporter(
  deps: Deps,
  provisioning: EnvironmentRow,
): PluginEnvironmentProviderProgress {
  const report = (
    change: (row: EnvironmentRow) => void,
    step: string | null,
  ) => {
    const before = getEnvironment(deps.db, provisioning.id);
    if (!mutateProvisioning(deps, provisioning, ["creating"], change)) return;
    const owner = provisioning.ownerThreadId;
    if (owner === null) return;
    const context = getThreadProvisionContext(deps.db, owner);
    if (context !== null)
      deps.db.transaction((tx) => {
        const row = getEnvironment(tx, provisioning.id);
        if (row === null) return;
        const entries: ProvisioningTranscriptEntry[] = [];
        const key = (text: string) => `provider-step-${row.attempt}-${text}`;
        if (step !== null) {
          if (before?.statusMessage)
            entries.push({
              type: "step",
              key: key(before.statusMessage),
              text: before.statusMessage,
              status: "completed",
            });
          entries.push({
            type: "step",
            key: key(step),
            text: step,
            status: "started",
          });
        }
        if (row.pendingLog !== "")
          entries.push({
            type: "output",
            key: `provider-output-${row.attempt}-${Date.now()}`,
            text: row.pendingLog,
          });
        if (entries.length > 0)
          appendThreadProvisioningEventInTransaction(tx, {
            threadId: owner,
            environmentId: row.id,
            provisioningId: context.state.provisioningId,
            status: "active",
            entries,
          });
        tx.update(environments)
          .set({ pendingLog: "" })
          .where(eq(environments.id, row.id))
          .run();
        deps.hub.notifyThread(owner, ["events-appended"], {
          eventTypes: ["system/thread-provisioning"],
        });
      });
    requestEnvironmentProvisioningRecheck(owner);
  };
  return {
    step: (text) =>
      report(
        (row) => {
          row.statusMessage = text.slice(0, 200);
        },
        text.slice(0, 200),
      ),
    log: (text) =>
      report((row) => {
        row.pendingLog = (row.pendingLog + text).slice(-16_384);
      }, null),
  };
}

function emptyReporter(): PluginEnvironmentProviderProgress {
  return { step: () => undefined, log: () => undefined };
}

function runTrackedOperation(args: {
  kind: ActiveOperation["kind"];
  map: Map<string, ActiveOperation>;
  key: string;
  run: (signal: AbortSignal) => Promise<void>;
}): ActiveOperation {
  const existing = args.map.get(args.key);
  if (existing !== undefined) return existing;
  const controller = new AbortController();
  const operation: ActiveOperation = {
    kind: args.kind,
    controller,
    done: Promise.resolve(),
    cancellation: null,
  };
  operation.done = args.run(controller.signal).finally(async () => {
    await operation.cancellation;
    if (args.map.get(args.key) === operation) args.map.delete(args.key);
  });
  args.map.set(args.key, operation);
  return operation;
}

/** Registers a setup run started outside the engine, so the provisioning sweep doesn't mark its row abandoned (#1306).
 *  Null, without running, when a run for that row is already registered. */
export function trackEnvironmentAttach(
  deps: Pick<Deps, "db">,
  environmentId: string,
  run: () => Promise<unknown>,
): Promise<void> | null {
  const map = perDbRegistry(environmentOperations, deps.db);
  if (map.has(environmentId)) return null;
  return runTrackedOperation({
    kind: "attach",
    map,
    key: environmentId,
    run: async () => {
      await run();
    },
  }).done;
}

const REMOVE_RETRY_MS = 60_000;

const REMOTE_WORKTREE_GRACE_MS = 3 * 24 * 60 * 60_000;

/** Local worktrees are saved and parked at once. Other machines' worktrees can't be saved first, so they wait. */
function retireGraceMs(
  deps: Pick<Deps, "config">,
  provider: PluginEnvironmentProviderRecord["provider"],
  row: EnvironmentRow,
): number | null {
  if (provider.id !== DEFAULT_ENVIRONMENT_PROVIDER_ID.gitWorktree)
    return provider.policy.retireGraceMs;
  return isLocalWorktree(deps, row) ? 0 : REMOTE_WORKTREE_GRACE_MS;
}

/** Setup and teardown hooks run for a folder the provider owns, except a
 *  personal workspace: it has no repository to read committed hooks from. */
function runsLifecycleHooks(row: EnvironmentRow): boolean {
  return (
    row.providerOwnsPath &&
    row.environmentProviderId !==
      DEFAULT_ENVIRONMENT_PROVIDER_ID.personalWorkspace
  );
}

function worktreeNotesDir(
  deps: Pick<Deps, "config">,
  environmentId: string,
): string {
  return path.join(deps.config.dataDir, "worktree-notes", environmentId);
}

/**
 * A teardown script releases things outside the folder, like a database or a
 * container, and a rebuild can't bring those back. The daemon saves the
 * scripts in its data folder at the environment's first setup. Unreadable
 * counts as having one.
 */
function hasTeardownScript(deps: Pick<Deps, "db" | "hub">, row: EnvironmentRow) {
  const dataDir = findHostDataDir(deps, row.hostId);
  if (dataDir === null) return true;
  try {
    const saved: unknown = JSON.parse(
      readFileSync(
        path.join(dataDir, "environment-hooks", `${row.id}.json`),
        "utf8",
      ),
    );
    return (saved as { teardown?: unknown }).teardown != null;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

/**
 * Whether open threads still need this worktree's folder. They don't once
 * nobody used it since `quietSince`: then it can be parked, and the next
 * message rebuilds it. A process running in the folder counts as use, since
 * removal would stop it.
 */
async function worktreeInUse(
  deps: Pick<Deps, "db" | "hub">,
  row: EnvironmentRow,
  quietSince: number,
): Promise<boolean> {
  if (!environmentIsQuiet(deps.db, row.id, quietSince)) return true;
  if (hasTeardownScript(deps, row)) return true;
  if (row.path === null || !existsSync(row.path)) return false;
  return (await listProcessesWithCwdUnder({ directory: row.path })).length > 0;
}

/**
 * A thread starts, runs or stops a turn in the folder: removing it would cut
 * the turn off (#3623). A pending thread never ran, and an archived one stays
 * "starting" when archived during setup, so only open ones count as starting.
 * Processes left after a turn don't count: they would keep the park from ever
 * finishing.
 */
function turnRunsIn(deps: Pick<Deps, "db">, environmentId: string): boolean {
  return (
    deps.db
      .select({ id: threads.id })
      .from(threads)
      .where(
        and(
          eq(threads.environmentId, environmentId),
          isNull(threads.deletedAt),
          or(
            inArray(threads.status, ["active", "stopping"]),
            and(eq(threads.status, "starting"), isNull(threads.archivedAt)),
          ),
        ),
      )
      .get() !== undefined
  );
}

async function invokeCreate(
  record: PluginEnvironmentProviderRecord,
  context: Parameters<PluginEnvironmentProviderRecord["provider"]["create"]>[0],
): Promise<PluginEnvironmentProviderCreateResult> {
  const invocation = await invokeEnvironmentProvider(
    record,
    "environment create",
    () => record.provider.create(context),
  );
  if (!invocation.ok) throw new Error(invocation.error);
  if (invocation.value === null)
    throw new Error("The environment provider became unavailable.");
  return createResultSchema.parse(invocation.value);
}

async function runCreate(
  deps: Deps,
  record: PluginEnvironmentProviderRecord,
  provisioning: EnvironmentRow,
  context: ProviderOperationContext,
  outerSignal: AbortSignal,
): Promise<void> {
  const signal = outerSignal;
  const flavor = getHostPathFlavorForHost(deps, context.host.id);
  // Project checkout's cleanup never touches the folder, so a failed attach
  // must not keep other threads out of it until archive or retry (#1366).
  // Only a returned failure is final: a thrown one, like a dropped host
  // connection, may leave a branch switch running, so it keeps the claim.
  const releaseFailedClaim =
    record.provider.id === DEFAULT_ENVIRONMENT_PROVIDER_ID.projectCheckout;
  let changed = false;
  mutateProvisioning(deps, provisioning, ["creating"], (row) => {
    row.hostId = context.host.id;
  });
  try {
    const previous =
      context.environment === null
        ? null
        : getEnvironment(deps.db, context.environment.id);
    const reusedPath = provisioning.providerOwnsPath ? provisioning.path : null;
    const createStartedAt = Date.now();
    let result =
      reusedPath !== null
        ? {
            status: "created" as const,
            path: reusedPath,
            ownsPath: true,
            mergeBaseBranch: provisioning.mergeBaseBranch ?? undefined,
            resource: provisioning.resource ?? undefined,
          }
        : await invokeCreate(record, {
            thread: context.thread,
            project: context.project,
            host: context.host,
            projectCheckout: context.projectCheckout,
            gitRemote: context.gitRemote,
            inputs: context.inputs,
            suggestedBranchName: context.suggestedBranchName,
            pathKey:
              provisioning.environmentProviderInstanceKey ?? provisioning.id,
            attempt: provisioning.attempt,
            rebuild: previous !== null,
            experimental_claimPath: async (value) => {
              const path = z
                .string()
                .min(1)
                .refine((path) => isAbsoluteHostPath(path, flavor))
                .refine((path) => !path.includes("\0"))
                .parse(value);
              if (signal.aborted) return false;
              return claimEnvironmentPath(
                deps.db,
                provisioning,
                canonicalizeHostPath(path, flavor),
              );
            },
            previous:
              previous === null
                ? null
                : {
                    environment: toEnvironmentResponse(previous),
                    resource:
                      previous.teardownStatus === "removed"
                        ? null
                        : previous.resource,
                  },
            report: provisioningReporter(deps, provisioning),
            signal: signal,
          });
    if (reusedPath === null && result.status === "created")
      noteWorkspaceCreated(context.thread.id, Date.now() - createStartedAt);
    if (result.status === "created") {
      try {
        if (flavor === "windows" && !isAbsoluteHostPath(result.path, flavor))
          throw new Error(
            `The environment provider returned an invalid workspace path. ${invalidHostPathMessage(flavor)}`,
          );
        const producedPath = canonicalizeHostPath(result.path, flavor);
        const { dataDir } = await ensureHostSessionReadyForWork(deps, {
          hostId: context.host.id,
        });
        deps.db.transaction(
          () => {
            const refusal = foreignProviderOwnedPathRefusal(deps.db, {
              dataDir,
              hostId: context.host.id,
              path: producedPath,
              projectId: context.project.id,
            });
            if (refusal !== null) throw new Error(refusal);
            const claimed = claimEnvironmentPath(
              deps.db,
              provisioning,
              producedPath,
              true,
            );
            if (!claimed)
              throw new Error(
                "Workspace path is already claimed by another provisioning.",
              );
            const existing = findProjectEnvironmentByHostPath(
              deps.db,
              context.project.id,
              context.host.id,
              producedPath,
            );
            if (
              existing !== null &&
              existing.environmentProviderId !== null &&
              (existing.environmentProviderId !== record.provider.id ||
                existing.environmentProviderPluginId !== record.pluginId)
            ) {
              throw new Error(
                `Workspace ${producedPath} is owned by the "${existing.environmentProviderId}" environment provider (plugin "${existing.environmentProviderPluginId ?? "unknown"}").`,
              );
            }
            provisioning = bindEnvironmentPath(
              deps.db,
              provisioning,
              producedPath,
            );
          },
          { behavior: "immediate" },
        );
        result = { ...result, path: producedPath };
      } catch (error) {
        mutateProvisioning(
          deps,
          provisioning,
          ["creating", "ready", "error"],
          (row) => {
            row.teardownStatus = "removed";
            row.claimPath = null;
            row.path = null;
            row.resource = null;
          },
        );
        throw error;
      }
      const produced = result;
      mutateProvisioning(
        deps,
        provisioning,
        ["creating", "ready", "error"],
        (row) => {
          row.hostId = context.host.id;
          row.path = produced.path;
          row.providerOwnsPath = produced.ownsPath;
          row.mergeBaseBranch = produced.mergeBaseBranch ?? null;
          row.resource = produced.resource ?? null;
        },
      );
      signal.throwIfAborted();
    }
    changed = mutateProvisioning(
      deps,
      provisioning,
      ["creating", "ready"],
      (row) => {
        if (result.status === "created") {
          row.status = row.status === "ready" ? "ready" : "provisioning";
        } else {
          row.status = "error";
          row.statusMessage = result.message;
          if (releaseFailedClaim) row.claimPath = null;
        }
      },
    );
  } catch (error) {
    const current = getEnvironment(deps.db, provisioning.id);
    if (
      signal.aborted &&
      current?.attempt === provisioning.attempt &&
      current.teardownStatus === "running"
    )
      return;
    changed = mutateProvisioning(deps, provisioning, ["creating"], (row) => {
      row.status = "error";
      row.statusMessage = `The "${record.provider.id}" environment provider (plugin "${record.pluginId}") failed: ${errorMessage(error)}`;
    });
  } finally {
    if (
      changed ||
      getPreparingEnvironment(deps.db, context.thread.id)?.status === "ready"
    ) {
      const row = getPreparingEnvironment(deps.db, context.thread.id);
      const startup = getThreadProvisionContext(deps.db, context.thread.id);
      if (
        row !== null &&
        startup !== null &&
        (row.status === "ready" || row.status === "provisioning")
      ) {
        appendThreadProvisioningEvent(deps, {
          threadId: context.thread.id,
          environmentId: row.id,
          provisioningId: startup.state.provisioningId,
          status: "active",
          entries: [
            {
              type: "step",
              key: `provider-step-${row.attempt}-${row.statusMessage}`,
              text: row.statusMessage ?? "Creating environment",
              status: "completed",
            },
          ],
        });
        deps.hub.notifyThread(context.thread.id, ["events-appended"], {
          eventTypes: ["system/thread-provisioning"],
        });
      }
      requestEnvironmentProvisioningRecheck(context.thread.id);
    }
  }
}

/** An older daemon kept a runtime for a reused environment ID in its old folder (#2216). */
export const staleWorkspaceMessage = (path: string): string =>
  `Cloudroom on that computer still has this worktree's old folder open (${path}). Restart or update Cloudroom there, then try again.`;

export function markProviderEnvironmentAttached(
  db: DbConnection | DbTransaction,
  threadId: string,
  environmentId: string,
): void {
  const row = getPreparingEnvironment(db, threadId);
  if (row === null || (row.status !== "provisioning" && row.status !== "ready"))
    return;
  if (row.id !== environmentId)
    throw new Error("Provisioning must attach its reserved environment");
  db.update(environments)
    .set({
      ownerThreadId: null,
      claimPath: null,
      retireAt: null,
    })
    .where(eq(environments.id, row.id))
    .run();
}

export async function cancelProviderEnvironmentCreation(
  deps: Deps,
  threadId: string,
): Promise<void> {
  const row = getPreparingEnvironment(deps.db, threadId);
  if (row === null) return;
  // A reused checkout other threads still need: hand it back, as an attach would, and never remove it (#3496).
  if (
    row.teardownStatus === null &&
    (environmentHasLiveThreads(deps.db, row.id) ||
      environmentHasRestorableThreads(deps.db, row.id))
  ) {
    deps.db
      .update(environments)
      .set({ ownerThreadId: null, claimPath: null, retireAt: null })
      .where(
        and(
          eq(environments.id, row.id),
          eq(environments.ownerThreadId, threadId),
          eq(environments.attempt, row.attempt),
        ),
      )
      .run();
    return;
  }
  if (row.teardownStatus === "removed") {
    if (row.status !== "destroyed")
      writeEnvironment(deps, row.id, { status: "destroyed" });
    return;
  }
  if (row.teardownStatus === null) {
    updatePreparingEnvironment(deps.db, {
      ...row,
      teardownStatus: "running",
      retireAt: Date.now(),
    });
  }
  await sweepProviderEnvironment(deps, row.id);
  let current = getPreparingEnvironment(deps.db, threadId);
  if (current !== null && current.id !== row.id) {
    await sweepProviderEnvironment(deps, current.id);
    current = getPreparingEnvironment(deps.db, threadId);
  }
  if (current !== null && current.teardownStatus !== "removed")
    throw new Error(
      current.teardownMessage ?? "Environment cleanup could not complete",
    );
}

const WORK_RECHECK_MS = 60 * 60_000;

/**
 * A new removal time, which drops why an earlier removal kept the folder
 * (#3991). A parked row's message is its rebuild's error and stays, and so
 * does a removal's own.
 */
function retireAtChange(row: EnvironmentRow, retireAt: number | null) {
  return row.teardownStatus === null && row.parkedAt === null
    ? { retireAt, teardownMessage: null }
    : { retireAt };
}

const explicitRemovals = new Set<string>();
// A removal refused because another environment uses the folder waits for
// its recheck, even when asked again (#1284). Project deletion asks every 10 s.
const deferredRemovals = new Map<string, number>();

export function requestEnvironmentRemoval(
  deps: Deps,
  environmentId: string,
  explicit: boolean | "retry" = true,
): boolean {
  const row = getEnvironment(deps.db, environmentId);
  if (row === null || environmentHasLiveThreads(deps.db, environmentId))
    return false;
  if ((deferredRemovals.get(environmentId) ?? 0) > Date.now()) return true;
  deferredRemovals.delete(environmentId);
  if (explicit) explicitRemovals.add(environmentId);
  if (row.ownerThreadId !== null && row.teardownStatus === null) {
    const owner = getThread(deps.db, row.ownerThreadId);
    if (
      owner !== null &&
      owner.status === "starting" &&
      owner.archivedAt === null &&
      owner.deletedAt === null
    )
      return false;
    updatePreparingEnvironment(deps.db, {
      ...row,
      teardownStatus: "running",
      retireAt: Date.now(),
    });
  }
  if (row.status === "destroyed") return true;
  if (row.environmentProviderId === null) {
    return applyLoggedEnvironmentLifecycleEvent(deps, {
      environmentId,
      event: { type: "destroy.recorded" },
    }).applied;
  }
  if (explicit === "retry" && row.teardownStatus === "failed" && row.retireAt !== null && row.retireAt > Date.now()) {
    writeEnvironment(deps, environmentId, { retireAt: Date.now() });
  }
  if (row.teardownStatus === null) {
    deps.db
      .update(environments)
      .set({
        retireAt: Date.now(),
        teardownStatus: "running",
        // Drops a failed rebuild's saved error: the removal owns this field now.
        teardownMessage: null,
      })
      .where(eq(environments.id, environmentId))
      .run();
    deps.hub.notifyEnvironment(environmentId, ["metadata-changed"]);
  }
  return true;
}

/**
 * `quiet` parks a worktree whose threads are open: a time means only if nobody
 * used it since then, "finish" means its removal already began.
 */
async function runRemove(
  deps: Deps,
  environmentId: string,
  attempt: number,
  signal: AbortSignal,
  quiet?: number | "finish",
): Promise<void> {
  const row = getEnvironment(deps.db, environmentId);
  if (
    row === null ||
    row.environmentProviderId === null ||
    row.teardownStatus !== "running"
  )
    return;
  const record = getEnvironmentProvider(row.environmentProviderId);
  if (
    record === undefined ||
    record.pluginId !== row.environmentProviderPluginId
  )
    throw new Error(
      `Environment provider "${row.environmentProviderId}" is unavailable or belongs to another plugin`,
    );
  // Automatic local removals save the worktree's work to its branch after the
  // teardown hook, right before the folder is deleted. While an archived Local
  // thread can still come back, the environment is parked instead of
  // destroyed: the row stays and the folder is rebuilt on demand. Unarchive
  // waits for teardown to end and stays refused if it failed, unless only the
  // empty folder is left (`parkEmptiedWorktree`); the live-thread check is a
  // last guard. A quiet worktree is parked under its open threads.
  const local = isLocalWorktree(deps, row);
  const automatic =
    (quiet !== undefined || !explicitRemovals.has(environmentId)) && local;
  const park =
    automatic &&
    (quiet !== undefined ||
      environmentHasRestorableThreads(deps.db, environmentId));
  const notesDir = worktreeNotesDir(deps, environmentId);
  // Holds the saved HEAD while the folder is being removed, so a retry after
  // a cut-off removal doesn't commit the files it already deleted (#1068).
  const removing = `${notesDir}.removing`;
  const clearRemoving = () => rm(removing, { force: true }).catch(() => {});
  // A kept folder that waits for its recheck says why (#3991).
  const keep = (retireAt: number | null, reason: string) => {
    void clearRemoving();
    writeEnvironment(deps, environmentId, {
      status: "ready",
      teardownStatus: null,
      teardownMessage: retireAt === null ? null : reason,
      retireAt,
    });
  };
  // Last guards, before the hook and again before the folder goes (#1284):
  // never remove a folder a live thread or another environment still uses.
  const refused = async (beforeKeep?: () => Promise<void>) => {
    const live =
      quiet === undefined
        ? environmentHasLiveThreads(deps.db, environmentId)
        : quiet === "finish"
          ? turnRunsIn(deps, environmentId)
          : await worktreeInUse(deps, row, quiet);
    const other =
      live || !row.providerOwnsPath || row.path === null
        ? null
        : findEnvironmentSharingPath(deps.db, { ...row, path: row.path });
    const reason = live
      ? quiet === undefined
        ? "A live thread uses it"
        : "It is in use"
      : other && `Environment ${other.id} uses the same folder`;
    if (reason === null) return false;
    deps.logger.warn({ environmentId, reason }, "Environment removal refused");
    explicitRemovals.delete(environmentId);
    // Part of the folder may be gone, so it isn't handed back: the sweep
    // finishes the park once the turn ends (#3623).
    if (live && quiet === "finish") {
      writeEnvironment(deps, environmentId, {
        teardownStatus: "failed",
        teardownMessage: reason,
        retireAt: Date.now() + REMOVE_RETRY_MS,
      });
      return true;
    }
    const recheckAt = live ? null : Date.now() + WORK_RECHECK_MS;
    if (recheckAt !== null) deferredRemovals.set(environmentId, recheckAt);
    // Before `keep` hands the folder back, so nothing runs in it meanwhile.
    await beforeKeep?.().catch(() => undefined);
    keep(recheckAt, reason);
    return true;
  };
  await withHostCleanup(deps, row.hostId, async () => {
    try {
      if (await refused()) return;
      // A quiet park has no teardown script to run: `worktreeInUse` keeps those.
      if (
        quiet === undefined &&
        runsLifecycleHooks(row) &&
        row.hostId !== null &&
        row.path !== null
      ) {
        await runEnvironmentHook(deps, {
          id: `environment:${environmentId}:${row.environmentProviderInstanceKey}:teardown`,
          environmentId,
          hostId: row.hostId,
          path: row.path,
          kind: "teardown",
          report: {
            step: () => undefined,
            log: (text) =>
              deps.logger.warn(
                { environmentId, text },
                "Environment teardown hook",
              ),
          },
          signal,
        });
      }
      const resumed =
        automatic &&
        (await savedBeforeRemoval(row.path!, removing, notesDir));
      let saved: string | null = null;
      // A removal that a handle on the folder cut off (Windows) leaves it
      // empty: nothing is left to save, so it is removed below (#3333).
      const empty =
        automatic &&
        (await readdir(row.path!).then(
          (names) => names.length === 0,
          () => false,
        ));
      if (resumed) writeEnvironment(deps, environmentId, { branchName: resumed });
      else if (automatic && existsSync(row.path!) && !empty) {
        let kept = "Its work could not be saved automatically";
        const branchName = await saveWorktreeWork(
          row.path!,
          notesDir,
          `cloudroom/saved-${environmentId}`,
          (deletedFiles) => {
            kept = `Its changes delete ${deletedFiles} tracked files, too many to save automatically`;
            deps.logger.warn(
              { environmentId, folder: row.path, deletedFiles },
              "Worktree kept: its changes delete too many tracked files to save automatically",
            );
          },
          // A thread that can come back keeps its folder rather than lose its
          // own ignored files; a deleted thread's go with it (#3706).
          park
            ? (entry) => {
                kept =
                  "Its own ignored files are over 200 MB, too big to save automatically. Deleting the thread removes them";
                deps.logger.warn(
                  { environmentId, folder: row.path, entry },
                  "Worktree kept: its own ignored files are over 200 MB, too big to save automatically",
                );
              }
            : undefined,
          (error) => {
            if (error.reason !== null)
              kept = `Its work could not be saved automatically: ${error.reason}`;
            deps.logger.warn(
              {
                environmentId,
                folder: row.path,
                ...(error.code === null ? {} : { errorCode: error.code }),
                errorMessage: error.message,
              },
              "Worktree kept: could not save work automatically",
            );
          },
        );
        if (branchName === null) {
          // Open threads clear a recheck time, so a quiet park sets none.
          keep(quiet === undefined ? Date.now() + WORK_RECHECK_MS : null, kept);
          return;
        }
        saved = branchName;
        // Recorded before the folder goes. A retry after a cut-off removal
        // reuses it above; the mass-deletion check keeps other half-deleted folders.
        writeEnvironment(deps, environmentId, { branchName });
      }
      // The folder stays, so its work is uncommitted again, as it was.
      if (
        await refused(
          saved === null
            ? undefined
            : () => undoWorktreeSave(row.path!, notesDir, saved),
        )
      )
        return;
      if (automatic && existsSync(row.path!))
        await markRemovalStarted(row.path!, removing).catch(() => {});
      // Never recursive: a file written since is kept (ENOTEMPTY), and the
      // next retry saves it. A busy folder (EBUSY) is retried too. Once it is
      // gone, the provider's recursive removal is skipped, so a folder
      // recreated since is never deleted.
      if (empty)
        await rmdir(row.path!).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
      const invocation = empty
        ? ({ ok: true, value: { status: "removed" } } as const)
        : await invokeEnvironmentProvider(record, "environment remove", () =>
            record.provider.remove({
              environment:
                row.ownerThreadId !== null ? null : toEnvironmentResponse(row),
              hostId: row.hostId,
              path: row.path,
              pathKey: row.environmentProviderInstanceKey ?? row.id,
              resource: row.resource,
              attempt,
              report: emptyReporter(),
              signal,
            }),
          );
      if (!invocation.ok) throw new Error(invocation.error);
      if (invocation.value === null)
        throw new Error("The environment provider became unavailable.");
      const result = removeResultSchema.parse(invocation.value);
      if (result.status === "failed") {
        deps.logger.warn(
          { environmentId, reason: result.message },
          "Environment removal failed",
        );
        writeEnvironment(deps, environmentId, {
          teardownStatus: "failed",
          teardownMessage: result.message,
          retireAt: Date.now() + REMOVE_RETRY_MS,
        });
        return;
      }
      explicitRemovals.delete(environmentId);
      await clearRemoving();
      if (park) {
        writeEnvironment(deps, environmentId, {
          status: "ready",
          teardownStatus: null,
          teardownMessage: null,
          retireAt: null,
          parkedAt: Date.now(),
        });
        return;
      }
      writeEnvironment(deps, environmentId, {
        teardownStatus: "removed",
        teardownMessage: null,
        claimPath: null,
        resource: null,
        retireAt: null,
        parkedAt: null,
      });
      applyLoggedEnvironmentLifecycleEvent(deps, {
        environmentId,
        event: { type: "destroy.recorded" },
      });
      if (local)
        for (const dir of [notesDir, ownIgnoredDir(notesDir)])
          await rm(dir, { recursive: true, force: true }).catch(
            () => undefined,
          );
    } catch (error) {
      writeEnvironment(deps, environmentId, {
        teardownStatus: "failed",
        teardownMessage: errorMessage(error),
        retireAt: Date.now() + REMOVE_RETRY_MS,
      });
    }
  });
}

async function removeEnvironment(
  deps: Deps,
  environmentId: string,
): Promise<void> {
  const map = perDbRegistry(environmentOperations, deps.db);
  const active = map.get(environmentId);
  if (active !== undefined) {
    const row = getEnvironment(deps.db, environmentId);
    if (active.kind === "create" && row?.teardownStatus === "running")
      active.controller.abort();
    await active.done;
    if (active.kind === "remove") return;
  }
  const operation = runTrackedOperation({
    kind: "remove",
    map,
    key: environmentId,
    run: (signal) => {
      const row = getEnvironment(deps.db, environmentId);
      return row === null
        ? Promise.resolve()
        : withEnvironmentCleanupSlot(deps.db, row.hostId, () =>
            sweepProviderEnvironmentInSlot(deps, environmentId, signal),
          );
    },
  });
  await operation.done;
}

function isLocalWorktree(
  deps: Pick<Deps, "config">,
  row: EnvironmentRow,
): boolean {
  return (
    row.ownerThreadId === null &&
    row.status !== "destroyed" &&
    row.path !== null &&
    row.environmentProviderId === DEFAULT_ENVIRONMENT_PROVIDER_ID.gitWorktree &&
    row.hostId ===
      readPrimaryHostIdFromDataDir({ dataDir: deps.config.dataDir })
  );
}

/** A Local worktree whose threads were all deleted: none can bring it back. */
function threadsGone(
  deps: { config: Deps["config"]; db: DbConnection | DbTransaction },
  row: EnvironmentRow,
): boolean {
  return (
    isLocalWorktree(deps, row) &&
    deps.db
      .select({ id: threads.id })
      .from(threads)
      .where(eq(threads.environmentId, row.id))
      .get() === undefined
  );
}

async function sweepProviderEnvironmentInSlot(
  deps: Deps,
  environmentId: string,
  signal: AbortSignal,
): Promise<void> {
  let row = getEnvironment(deps.db, environmentId);
  if (
    row === null ||
    row.environmentProviderId === null ||
    row.teardownStatus === "removed"
  )
    return;
  const cancelled = row.ownerThreadId !== null && row.teardownStatus !== null;
  const shared = environmentHasLiveThreads(deps.db, environmentId);
  // A cancelled hold on a reused checkout that archived chats still use is handed back, never removed (#3496).
  if (
    cancelled &&
    (shared || environmentHasRestorableThreads(deps.db, environmentId))
  ) {
    writeEnvironment(deps, environmentId, {
      ownerThreadId: null,
      claimPath: null,
      retireAt: null,
      teardownStatus: null,
    });
    return;
  }
  if (!cancelled && row.ownerThreadId !== null) return;
  const record = getEnvironmentProvider(row.environmentProviderId);
  if (record === undefined) return;
  const now = Date.now();
  if (shared) {
    if (row.teardownStatus === null) {
      if (row.retireAt !== null)
        writeEnvironment(deps, environmentId, { retireAt: null });
      return;
    }
    // A quiet park that failed, or that a restart cut off. Its threads are
    // open, so nothing else retries it: finish it if the folder is already
    // partly gone (its work is saved), and leave an untouched folder alone.
    if (
      !isLocalWorktree(deps, row) ||
      row.path === null ||
      (row.retireAt !== null && row.retireAt > now)
    )
      return;
    const begun =
      existsSync(`${worktreeNotesDir(deps, environmentId)}.removing`) ||
      !existsSync(row.path);
    if (!begun) {
      await undoWorktreeSave(
        row.path,
        worktreeNotesDir(deps, environmentId),
        row.branchName,
      ).catch(() => undefined);
      writeEnvironment(deps, environmentId, {
        status: "ready",
        teardownStatus: null,
        teardownMessage: null,
        retireAt: null,
      });
      return;
    }
    const attempt = row.teardownAttempt + 1;
    writeEnvironment(deps, environmentId, {
      teardownStatus: "running",
      teardownAttempt: attempt,
      teardownMessage: null,
    });
    await runRemove(deps, environmentId, attempt, signal, "finish");
    return;
  }
  if (
    row.parkedAt !== null &&
    row.teardownStatus === null &&
    environmentHasRestorableThreads(deps.db, environmentId)
  )
    return;
  if (record.pluginId !== row.environmentProviderPluginId) {
    const teardownMessage =
      "The environment provider belongs to a different plugin or has no recorded owner. Automatic removal is blocked.";
    if (row.teardownMessage !== teardownMessage)
      writeEnvironment(deps, environmentId, {
        teardownStatus: "failed",
        teardownMessage,
      });
    return;
  }
  if (row.retireAt === null) {
    const grace = retireGraceMs(deps, record.provider, row);
    if (!cancelled && grace === null && row.status !== "destroyed") return;
    const retireAt =
      row.status === "destroyed" || cancelled ? now : now + (grace ?? 0);
    writeEnvironment(deps, environmentId, retireAtChange(row, retireAt));
    row = { ...row, retireAt };
  }
  const deleted = row.teardownStatus === null && threadsGone(deps, row);
  if (
    row.retireAt !== null &&
    row.retireAt > now &&
    !(deleted && row.retireAt > now + WORK_RECHECK_MS)
  )
    return;
  if (!requestEnvironmentRemoval(deps, environmentId, false)) return;
  // Setup runs inside `environment.attach`, never as a hook operation, so asking the daemon to cancel a setup hook
  // always got "unknown" and blocked cleanup forever (#2216). removeEnvironment waits for an attach the engine tracks;
  // a worktree move's own attach can still be running if its thread is archived or deleted during setup.
  row = getEnvironment(deps.db, environmentId);
  if (row === null || row.teardownStatus === "removed") return;
  if (
    row.teardownStatus === "failed" &&
    row.retireAt !== null &&
    row.retireAt > now
  )
    return;
  const attempt =
    row.teardownStatus === "running" && row.teardownAttempt > 0
      ? row.teardownAttempt
      : row.teardownAttempt + 1;
  writeEnvironment(deps, environmentId, {
    status: row.status === "destroyed" ? "destroyed" : "error",
    teardownStatus: "running",
    teardownAttempt: attempt,
    teardownMessage: null,
  });
  await runRemove(deps, environmentId, attempt, signal);
}

/**
 * Parks a Local worktree that open threads hold but nobody used since
 * `quietSince`: its work is saved and its folder removed, and the next message
 * to a thread rebuilds it. True when it parked; false when it is in use, can't
 * be saved, or its removal failed (the lifecycle sweep retries that).
 */
export async function parkQuietWorktree(
  deps: Deps,
  environmentId: string,
  quietSince: number,
): Promise<boolean> {
  const map = perDbRegistry(environmentOperations, deps.db);
  const hostId = getEnvironment(deps.db, environmentId)?.hostId;
  if (hostId === undefined || map.has(environmentId)) return false;
  await runTrackedOperation({
    kind: "remove",
    map,
    key: environmentId,
    run: (signal) =>
      withEnvironmentCleanupSlot(deps.db, hostId, async () => {
        const row = getEnvironment(deps.db, environmentId);
        if (
          row === null ||
          row.teardownStatus !== null ||
          row.parkedAt !== null ||
          row.updatedAt > quietSince ||
          !isLocalWorktree(deps, row)
        )
          return;
        const attempt = row.teardownAttempt + 1;
        writeEnvironment(deps, environmentId, {
          teardownStatus: "running",
          teardownAttempt: attempt,
          teardownMessage: null,
        });
        await runRemove(deps, environmentId, attempt, signal, quietSince);
      }),
  }).done;
  return getEnvironment(deps.db, environmentId)?.parkedAt != null;
}

export async function sweepProviderLifecycles(deps: Deps): Promise<void> {
  const pending: Promise<void>[] = [];
  const now = Date.now();
  for (const record of listEnvironmentProviders()) {
    for (const row of listProviderLifecycleEnvironments(
      deps.db,
      record.provider.id,
    )) {
      // Waiting for its time, like a kept worktree's hourly recheck, it costs
      // no reads until then. Unarchive, attach and delete move that time (#3706).
      if (
        row.teardownStatus === null &&
        row.retireAt !== null &&
        row.retireAt > now
      )
        continue;
      pending.push(
        sweepProviderEnvironment(deps, row.id).catch((error) => {
          deps.logger.warn(
            { environmentId: row.id, error: errorMessage(error) },
            "Environment removal will retry",
          );
        }),
      );
    }
  }
  await Promise.all(pending);
  releaseFinishedEnvironmentPreparationOwners(deps.db);
}

export function providerEnvironmentHasPendingWork(
  db: DbConnection | DbTransaction,
  threadId: string,
): boolean {
  const row = getPreparingEnvironment(db, threadId);
  if (row === null) return false;
  return row.teardownStatus !== "removed";
}

export function refreshProviderRetirement(
  deps: {
    config: Deps["config"];
    db: DbConnection | DbTransaction;
    hub: Pick<Deps["hub"], "notifyEnvironment">;
  },
  environmentId: string,
): void {
  const row = getEnvironment(deps.db, environmentId);
  if (
    row === null ||
    row.environmentProviderId === null ||
    row.teardownStatus !== null
  )
    return;
  const provider = getEnvironmentProvider(row.environmentProviderId);
  if (provider === undefined) return;
  const grace = provider.provider.policy.retireGraceMs;
  // The sweep times worktree removal, but one whose threads were all deleted
  // is due now: the sweep skips it until its time (#3706).
  const retireAt = environmentHasLiveThreads(deps.db, environmentId)
    ? null
    : provider.provider.id === DEFAULT_ENVIRONMENT_PROVIDER_ID.gitWorktree
      ? row.retireAt !== null &&
        row.retireAt > Date.now() &&
        threadsGone(deps, row)
        ? Date.now()
        : row.retireAt
      : grace === null
        ? null
        : (row.retireAt ?? Date.now() + grace);
  if (row.retireAt === retireAt) return;
  deps.db
    .update(environments)
    .set(retireAtChange(row, retireAt))
    .where(eq(environments.id, environmentId))
    .run();
  deps.hub.notifyEnvironment(environmentId, ["metadata-changed"]);
}

const TELEPORTED_WORKTREE_RETENTION_MS = 2 * 24 * 60 * 60_000;

export function shortenWorktreeRetirement(
  deps: {
    db: DbConnection | DbTransaction;
    hub: Pick<Deps["hub"], "notifyEnvironment">;
  },
  environmentId: string,
): void {
  const row = getEnvironment(deps.db, environmentId);
  if (
    row === null ||
    row.environmentProviderId !== DEFAULT_ENVIRONMENT_PROVIDER_ID.gitWorktree ||
    row.teardownStatus !== null ||
    environmentHasLiveThreads(deps.db, environmentId)
  )
    return;
  const retireAt = Date.now() + TELEPORTED_WORKTREE_RETENTION_MS;
  if (row.retireAt !== null && row.retireAt <= retireAt) return;
  deps.db
    .update(environments)
    .set(retireAtChange(row, retireAt))
    .where(eq(environments.id, environmentId))
    .run();
  deps.hub.notifyEnvironment(environmentId, ["metadata-changed"]);
}

// Worktrees rebuilt since their thread's last message. Lost on a restart, which only costs the note.
const rebuilt = new Set<string>();
const USE_STAMP_MS = 60 * 60_000;
const SETTLE_WAIT_MS = 30_000;

/** The note telling the agent its folder was rebuilt without what a tool installs or builds, or null. `worktreeRebuiltNoteSent` clears it. */
export function worktreeRebuiltNote(environmentId: string): PromptInput | null {
  if (!rebuilt.has(environmentId)) return null;
  return {
    type: "text",
    text: "[Worktree rebuilt]\nCloudroom removed this thread's worktree folder while it was unused, to free disk space, and has just rebuilt it at the same path. Committed and uncommitted work is back. Installed dependencies and build output (such as node_modules or a Rust target folder) are gone: reinstall or rebuild them before you rely on them.",
    mentions: [],
    visibility: "agent-only",
  };
}

export function worktreeRebuiltNoteSent(environmentId: string): void {
  rebuilt.delete(environmentId);
}

/**
 * Records a use of a Local worktree in its row's `updatedAt`, at most once an
 * hour: a worktree used since the cutoff is never quietly parked.
 */
function markWorktreeUsed(
  deps: Pick<Deps, "config" | "db" | "hub">,
  row: EnvironmentRow,
): void {
  if (row.updatedAt > Date.now() - USE_STAMP_MS || !isLocalWorktree(deps, row))
    return;
  writeEnvironment(deps, row.id, {});
}

/**
 * A quiet park of an open thread's worktree that failed or was cut off. The
 * lifecycle sweep (every 10 s) settles it: this makes it due now and waits.
 * True when it is still unsettled after `SETTLE_WAIT_MS`.
 */
async function quietParkUnsettled(
  deps: Pick<Deps, "config" | "db" | "hub">,
  environmentId: string,
): Promise<boolean> {
  const unsettled = () => {
    const row = getEnvironment(deps.db, environmentId);
    return (
      row !== null &&
      row.parkedAt === null &&
      row.teardownStatus !== null &&
      row.teardownStatus !== "removed" &&
      isLocalWorktree(deps, row) &&
      environmentHasLiveThreads(deps.db, environmentId)
    );
  };
  if (!unsettled()) return false;
  writeEnvironment(deps, environmentId, { retireAt: Date.now() });
  const deadline = Date.now() + SETTLE_WAIT_MS;
  while (unsettled() && Date.now() < deadline) await delay(250);
  return unsettled();
}

/**
 * Parks a Local worktree whose automatic removal failed with its folder
 * already empty: nothing is left to save. Windows can hold an empty folder
 * (EBUSY) for as long as Explorer or an indexer has it open, so its thread
 * comes back now and the rebuild checks out into the folder (#3483).
 * Takes the row the caller just read; true when it parked.
 */
export async function parkEmptiedWorktree(
  deps: Pick<Deps, "config" | "db" | "hub">,
  row: EnvironmentRow,
): Promise<boolean> {
  const environmentId = row.id;
  const failed = (row: EnvironmentRow | null): row is EnvironmentRow =>
    row?.teardownStatus === "failed" &&
    isLocalWorktree(deps, row) &&
    !explicitRemovals.has(environmentId);
  if (
    !failed(row) ||
    !(await readdir(row.path!).then(
      (names) => names.length === 0,
      () => false,
    ))
  )
    return false;
  // As a finished park does: the saved HEAD would make the next removal skip saving.
  await rm(`${worktreeNotesDir(deps, environmentId)}.removing`, {
    force: true,
  }).catch(() => {});
  // A retry may have started meanwhile.
  if (!failed(getEnvironment(deps.db, environmentId))) return false;
  writeEnvironment(deps, environmentId, {
    status: "ready",
    teardownStatus: null,
    teardownMessage: null,
    retireAt: null,
    parkedAt: Date.now(),
  });
  return true;
}

/** Rebuilds a parked worktree for this thread at its old path, on the branch that holds its saved work. Does nothing if it isn't parked. */
export async function restoreParkedWorktree(
  deps: Pick<Deps, "config" | "db" | "hub">,
  threadId: string,
  environmentId: string,
): Promise<void> {
  const used = getEnvironment(deps.db, environmentId);
  if (used !== null) markWorktreeUsed(deps, used);
  // A park under way would delete the folder under the caller's turn: let it
  // end, then rebuild what it parked.
  const active = perDbRegistry(environmentOperations, deps.db).get(
    environmentId,
  );
  if (active?.kind === "remove") await active.done.catch(() => undefined);
  if (await quietParkUnsettled(deps, environmentId))
    throw new ApiError(
      409,
      "environment_removing",
      "This thread's worktree is being parked to free disk space. Try again in a minute.",
    );
  const row = getEnvironment(deps.db, environmentId);
  if (row === null || row.parkedAt === null) return;
  const thread = getThread(deps.db, threadId);
  if (thread === null) return;
  const running = restores.get(row.id);
  if (running !== undefined) return running;
  const restore = rebuildParkedWorktree(deps, thread, row)
    .finally(() => restores.delete(row.id))
    .catch((error: unknown) => {
      // Ends in a period: callers add how to retry.
      const reason = errorMessage(error)
        .trimEnd()
        .replace(/(?<![.!?])$/u, ".");
      const message = `Cloudroom couldn't bring back this thread's worktree: ${reason}`;
      // Saved on the environment: it reports "parked" with this error (#2815).
      if (restoreOwnsMessage(deps, row.id))
        writeEnvironment(deps, row.id, { teardownMessage: message });
      throw new ApiError(409, "worktree_restore_failed", message);
    });
  restores.set(row.id, restore);
  // It reports "restoring" until the rebuild writes its result.
  deps.hub.notifyEnvironment(row.id, ["metadata-changed"]);
  return restore;
}

export const WORKTREE_CHECKOUT_MISSING = "worktree_checkout_missing";

/** What to tell the user when an open Local worktree's folder lost its `.git` (#2876): the agent would work in a folder Git can't read. The folder is left as it is. */
export function lostWorktreeCheckout(
  deps: Pick<Deps, "config">,
  row: EnvironmentRow,
): string | null {
  if (
    row.status !== "ready" ||
    row.teardownStatus !== null ||
    row.parkedAt !== null ||
    !isLocalWorktree(deps, row) ||
    existsSync(path.join(row.path!, ".git"))
  )
    return null;
  return `This thread's worktree at ${row.path} is no longer a Git checkout, so Cloudroom won't run the agent there. The folder was left as it is. ${
    row.branchName === null
      ? "Look for its work on the project's branches, then start a new thread."
      : `Its committed work is on branch ${row.branchName}: start a new thread on that branch to continue.`
  }`;
}

export function assertWorktreeCheckout(
  deps: Pick<Deps, "config">,
  row: EnvironmentRow,
): void {
  const lost = lostWorktreeCheckout(deps, row);
  if (lost !== null) throw new ApiError(409, WORKTREE_CHECKOUT_MISSING, lost);
}

async function rebuildParkedWorktree(
  deps: Pick<Deps, "config" | "db" | "hub">,
  thread: NonNullable<ReturnType<typeof getThread>>,
  row: EnvironmentRow,
): Promise<void> {
  const record =
    row.environmentProviderId === null
      ? undefined
      : getEnvironmentProvider(row.environmentProviderId);
  if (record === undefined || row.path === null)
    throw new Error("The worktree provider is unavailable.");
  if (row.teardownStatus !== null)
    throw new Error("It is being removed. Try again in a moment.");
  const context = await resolveRestoreOperationContext(
    deps,
    thread,
    row,
    record,
  );
  const result = await invokeCreate(record, {
    thread: context.thread,
    project: context.project,
    host: context.host,
    projectCheckout: context.projectCheckout,
    gitRemote: context.gitRemote,
    inputs: context.inputs,
    suggestedBranchName: context.suggestedBranchName,
    pathKey: row.environmentProviderInstanceKey ?? row.id,
    attempt: row.attempt,
    rebuild: true,
    experimental_claimPath: async () => true,
    previous: { environment: toEnvironmentResponse(row), resource: row.resource },
    report: emptyReporter(),
    signal: new AbortController().signal,
  });
  if (result.status === "failed") throw new Error(result.message);
  const flavor = getHostPathFlavorForHost(deps, row.hostId);
  if (canonicalizeHostPath(result.path, flavor) !== row.path)
    throw new Error(
      `The worktree came back at ${result.path} instead of ${row.path}.`,
    );
  await restoreWorktreeWork(row.path, worktreeNotesDir(deps, row.id));
  writeEnvironment(deps, row.id, {
    parkedAt: null,
    ...(restoreOwnsMessage(deps, row.id) ? { teardownMessage: null } : {}),
  });
  rebuilt.add(row.id);
}

/** True while no removal has started on this parked worktree, so a rebuild may save or clear its error in `teardownMessage`. */
function restoreOwnsMessage(
  deps: Pick<Deps, "db">,
  environmentId: string,
): boolean {
  const row = getEnvironment(deps.db, environmentId);
  return row?.parkedAt != null && row.teardownStatus === null;
}

type EnvironmentProvisionCommand =
  HostDaemonCommandForType<"environment.attach">;
type EnvironmentProvisionCommandResultReport =
  CommandResultReportForType<"environment.attach">;
type EnvironmentProvisionCancelCommand =
  HostDaemonCommandForType<"environment.attach.cancel">;
type EnvironmentProvisionCancelCommandResultReport =
  CommandResultReportForType<"environment.attach.cancel">;

interface EnvironmentProvisionReadDeps {
  db: DbQueryConnection;
}

interface EnvironmentProvisionWriteDeps extends EnvironmentProvisionReadDeps {
  db: DbConnection | DbTransaction;
  hub: DbNotifier;
}

interface EnvironmentProvisionTransactionDeps extends EnvironmentProvisionWriteDeps {
  config: AppDeps["config"];
  db: DbTransaction;
  logger: AppDeps["logger"];
  pendingInteractions: AppDeps["pendingInteractions"];
}

interface AdvanceEnvironmentProvisioningArgs {
  removal?: boolean;
  threadId?: string;
  creation?: {
    record: PluginEnvironmentProviderRecord;
    context?: ProviderOperationContext;
  };
  environmentId: string | null | undefined;
  request?: EnvironmentProvisionRequest | null;
}

interface SettleEnvironmentProvisionCommandResultArgs {
  command: EnvironmentProvisionCommand;
  deps: EnvironmentProvisionTransactionDeps;
  execution: HostDaemonCommandExecutionRecord;
  report: EnvironmentProvisionCommandResultReport;
}

interface SettleEnvironmentProvisionCancelCommandResultArgs {
  command: EnvironmentProvisionCancelCommand;
  deps: EnvironmentProvisionTransactionDeps;
  execution: HostDaemonCommandExecutionRecord;
  report: EnvironmentProvisionCancelCommandResultReport;
}

interface FailEnvironmentProvisioningDurablyArgs {
  environmentId: string;
  failureEntry: ProvisioningTranscriptEntry;
  failureReason: string;
  provisioningId: string;
  /** Collects each failed child's parent notice, sent after commit (#2217). */
  postCommitActions?: CommandResultPostCommitAction[];
}

interface StartTrackedEnvironmentProvisionCommandArgs {
  environment: EnvironmentRow;
  request: EnvironmentProvisionRequest;
}

interface SettleEnvironmentProvisionOutcomeArgs extends SettleEnvironmentProvisionCommandResultArgs {
  headSha: string | null;
  initiatorStreamed: boolean;
  mergeBaseBranch: string | null;
}

interface InterruptUnrecoverableEnvironmentProvisioningArgs {
  environmentId: string;
  reason: string;
}

interface InterruptEnvironmentProvisioningForHostArgs {
  hostId: string;
  reason: string;
}

interface LiveEnvironmentThread {
  environmentId: string | null;
  id: string;
  status: ThreadStatus;
}

interface StopRequestedEnvironmentProvisionThread {
  id: string;
  status: ThreadStatus;
}

interface AppendThreadProvisioningEventToEnvironmentThreadsArgs {
  entries: ProvisioningTranscriptEntry[];
  environmentId: string;
  fallbackProvisioningId: string;
  status: SystemThreadProvisioningStatus;
  threads?: LiveEnvironmentThread[];
}

function listLiveEnvironmentThreads(
  deps: EnvironmentProvisionReadDeps,
  environmentId: string,
): LiveEnvironmentThread[] {
  return deps.db
    .select({
      environmentId: threads.environmentId,
      id: threads.id,
      status: threads.status,
    })
    .from(threads)
    .where(
      and(eq(threads.environmentId, environmentId), isNull(threads.deletedAt)),
    )
    .all();
}

function listStopRequestedEnvironmentProvisionThreads(
  deps: EnvironmentProvisionReadDeps,
  environmentId: string,
): StopRequestedEnvironmentProvisionThread[] {
  return deps.db
    .select({
      id: threads.id,
      status: threads.status,
    })
    .from(threads)
    .where(
      and(
        eq(threads.environmentId, environmentId),
        eq(threads.status, "stopping"),
        isNull(threads.archivedAt),
        isNull(threads.deletedAt),
      ),
    )
    .all();
}

function resolveLiveThreadProvisioningId(
  deps: EnvironmentProvisionReadDeps,
  thread: LiveEnvironmentThread,
  fallbackProvisioningId: string,
): string {
  const context = getThreadProvisionContext(deps.db, thread.id);
  if (context?.state.environmentId === thread.environmentId) {
    return context.state.provisioningId;
  }
  return fallbackProvisioningId;
}

function appendThreadProvisioningEventToEnvironmentThreadsInTransaction(
  deps: EnvironmentProvisionTransactionDeps,
  args: AppendThreadProvisioningEventToEnvironmentThreadsArgs,
): void {
  const liveThreads =
    args.threads ?? listLiveEnvironmentThreads(deps, args.environmentId);

  for (const thread of liveThreads) {
    const provisioningId = resolveLiveThreadProvisioningId(
      deps,
      thread,
      args.fallbackProvisioningId,
    );
    appendThreadProvisioningEventInTransaction(deps.db, {
      entries: args.entries,
      environmentId: args.environmentId,
      provisioningId,
      status: args.status,
      threadId: thread.id,
    });
    deps.hub.notifyThread(thread.id, ["events-appended"], {
      eventTypes: ["system/thread-provisioning"],
    });
  }
}

function hasActiveThreadProvisioningContext(
  deps: EnvironmentProvisionReadDeps,
  thread: LiveEnvironmentThread,
): boolean {
  const context = getThreadProvisionContext(deps.db, thread.id);
  return context?.state.environmentId === thread.environmentId;
}

function shouldPreserveThreadProvisionCancellationOutcome(
  deps: EnvironmentProvisionReadDeps,
  args: { provisioningId: string; thread: LiveEnvironmentThread },
): boolean {
  if (args.thread.status === "stopping") return true;
  return (
    deps.db
      .select({ id: events.id })
      .from(events)
      .where(
        and(
          eq(events.threadId, args.thread.id),
          eq(events.type, "system/thread-provisioning"),
          sql`json_extract(${events.data}, '$.status') = 'cancelled'`,
          or(
            sql`json_extract(${events.data}, '$.provisioningId') = ${args.provisioningId}`,
            sql`${events.sequence} = (select max(last.sequence) from events last where last.thread_id = ${args.thread.id} and last.environment_id = ${args.thread.environmentId} and last.type = 'system/thread-provisioning')`,
          ),
        ),
      )
      .limit(1)
      .get() !== undefined
  );
}

function recordEnvironmentProvisioningFailureInTransaction(
  deps: EnvironmentProvisionTransactionDeps,
  args: FailEnvironmentProvisioningDurablyArgs,
): boolean {
  const environment = getEnvironment(deps.db, args.environmentId);
  if (!environment) {
    return false;
  }
  const liveThreads = listLiveEnvironmentThreads(deps, environment.id);
  const failureThreads = liveThreads.filter(
    (thread) =>
      !shouldPreserveThreadProvisionCancellationOutcome(deps, {
        provisioningId: args.provisioningId,
        thread,
      }),
  );
  if (failureThreads.length === 0 && liveThreads.length > 0) {
    if (environment.status === "destroyed") return false;
    const outcome = applyLoggedEnvironmentLifecycleEventInTransaction(deps, {
      environmentId: environment.id,
      event: { type: "provision.cancelled" },
    });
    if (outcome.applied)
      deps.hub.notifyEnvironment(environment.id, outcome.changes);
    return true;
  }

  const failureOutcome = applyLoggedEnvironmentLifecycleEventInTransaction(
    deps,
    {
      environmentId: environment.id,
      event: { type: "provision.failed" },
    },
  );
  if (failureOutcome.applied) {
    deps.hub.notifyEnvironment(environment.id, failureOutcome.changes);
  }

  appendThreadProvisioningEventToEnvironmentThreadsInTransaction(deps, {
    environmentId: environment.id,
    fallbackProvisioningId: args.provisioningId,
    status: "failed",
    threads: failureThreads,
    entries: [args.failureEntry],
  });

  for (const thread of failureThreads) {
    clearThreadProvisionSchedule(thread.id);
    appendSystemErrorEventInTransaction(deps, {
      threadId: thread.id,
      environmentId: environment.id,
      code: "thread_provisioning_failed",
      message: "Provisioning thread failed",
      detail: args.failureReason,
      scope: threadScope(),
    });
    const outcome = applyLoggedThreadLifecycleEventInTransaction(deps, {
      event: { type: "run.failed" },
      threadId: thread.id,
    });
    if (outcome.applied) {
      deps.hub.notifyThread(thread.id, ["status-changed"]);
    }
    // A child whose workspace setup failed never ends a turn, so tell its
    // parent here, as failThreadProvisioning does (#565, #2217).
    const child = outcome.applied ? getThread(deps.db, thread.id) : null;
    if (child && isParentNotifiableChildThread(child))
      args.postCommitActions?.push({
        run: (runDeps) =>
          queueChildThreadTurnNotificationBestEffort(runDeps, {
            childThread: child,
            failureReason: `Workspace setup failed: ${args.failureReason}`,
            parentThreadId: child.parentThreadId,
            turnStatus: "failed",
          }),
      });
  }

  return true;
}

export function settleEnvironmentProvisionCommandResult(
  args: SettleEnvironmentProvisionCommandResultArgs,
): CommandResultSideEffectsResult {
  // An older daemon answers a reused environment ID with its cached runtime's old, maybe deleted, folder: never
  // record that folder (#2216).
  const { report, command } = args;
  return settleEnvironmentProvisionOutcome({
    ...args,
    report:
      report.ok && report.result.path !== command.path
        ? {
            type: report.type,
            ok: false,
            completedAt: report.completedAt,
            executionId: report.executionId,
            errorCode: "workspace_type_mismatch",
            errorMessage: staleWorkspaceMessage(report.result.path),
          }
        : report,
    headSha: null,
    initiatorStreamed: true,
    mergeBaseBranch:
      getEnvironment(args.deps.db, args.command.environmentId)
        ?.mergeBaseBranch ?? null,
  });
}

function settleEnvironmentProvisionOutcome(
  args: SettleEnvironmentProvisionOutcomeArgs,
): CommandResultSideEffectsResult {
  const postCommitActions: CommandResultPostCommitAction[] = [];
  const initiator = args.command.initiator;
  if (!initiator && !args.report.ok) {
    const outcome = applyLoggedEnvironmentLifecycleEventInTransaction(
      args.deps,
      {
        environmentId: args.command.environmentId,
        event: { type: "provision.failed" },
      },
    );
    if (outcome.applied) {
      args.deps.hub.notifyEnvironment(
        args.command.environmentId,
        outcome.changes,
      );
    }
    return emptyCommandResultSideEffects();
  }

  const boundThreads = args.deps.db
    .select()
    .from(threads)
    .where(eq(threads.environmentId, args.command.environmentId))
    .all();

  if (args.report.ok) {
    recordProvisionedEnvironmentWorkspace(
      args.deps.db,
      args.deps.hub,
      args.command.environmentId,
      {
        path: args.report.result.path,
        isGitRepo: args.report.result.isGitRepo,
        isWorktree: args.report.result.isWorktree,
        branchName: args.report.result.branchName,
        defaultBranch: args.report.result.defaultBranch,
        ...(args.mergeBaseBranch === null
          ? {}
          : { baseBranch: null, mergeBaseBranch: args.mergeBaseBranch }),
      },
    );
    const provisionedOutcome =
      applyLoggedEnvironmentLifecycleEventInTransaction(args.deps, {
        environmentId: args.command.environmentId,
        event: { type: "provision.succeeded" },
      });
    if (provisionedOutcome.applied) {
      args.deps.hub.notifyEnvironment(
        args.command.environmentId,
        provisionedOutcome.changes,
      );
    }
    args.deps.hub.notifyEnvironment(args.command.environmentId, [
      "work-status-changed",
    ]);
    if (!initiator) {
      return emptyCommandResultSideEffects();
    }
    const environmentProvisioningId = initiator.provisioningId;

    const cwdBranchEntries = buildCwdBranchEntries({
      path: args.report.result.path,
      branchName: args.report.result.branchName,
      headSha: args.headSha,
    });

    for (const thread of boundThreads) {
      if (thread.deletedAt !== null) {
        finalizeStoppedThreadInTransaction(args.deps, {
          threadId: thread.id,
        });
        continue;
      }
      if (
        thread.archivedAt !== null ||
        shouldPreserveThreadProvisionCancellationOutcome(args.deps, {
          provisioningId: environmentProvisioningId,
          thread,
        })
      ) {
        continue;
      }

      const entries =
        thread.id === initiator.threadId && args.initiatorStreamed
          ? []
          : cwdBranchEntries;

      if (!hasActiveThreadProvisioningContext(args.deps, thread)) {
        appendThreadProvisioningEventInTransaction(args.deps.db, {
          threadId: thread.id,
          environmentId: args.command.environmentId,
          provisioningId: environmentProvisioningId,
          status: thread.status === "starting" ? "active" : "completed",
          entries,
        });
        args.deps.hub.notifyThread(thread.id, ["events-appended"], {
          eventTypes: ["system/thread-provisioning"],
        });
        continue;
      }

      ensureWorkspaceReadyEventInTransaction(args.deps, {
        threadId: thread.id,
        environmentId: args.command.environmentId,
        entries,
      });
      postCommitActions.push({
        run: (deps) => advanceThreadProvisioning(deps, { threadId: thread.id }),
      });
    }

    return { postCommitActions };
  }

  if (!initiator) {
    return emptyCommandResultSideEffects();
  }
  const environmentProvisioningId = initiator.provisioningId;
  recordEnvironmentProvisioningFailureInTransaction(args.deps, {
    environmentId: args.command.environmentId,
    failureReason: args.report.errorMessage,
    provisioningId: environmentProvisioningId,
    postCommitActions,
    failureEntry: {
      type: "step",
      key: "workspace-failed",
      text: "Workspace setup failed",
      status: "failed",
      startedAt: args.execution.createdAt,
      metadata: { durationMs: Date.now() - args.execution.createdAt },
    },
  });
  return { postCommitActions };
}

export function settleEnvironmentProvisionCancelCommandResult(
  args: SettleEnvironmentProvisionCancelCommandResultArgs,
): CommandResultSideEffectsResult {
  const stoppedThreads = listStopRequestedEnvironmentProvisionThreads(
    args.deps,
    args.command.environmentId,
  );
  if (!args.report.ok) {
    const environment = getEnvironment(
      args.deps.db,
      args.command.environmentId,
    );
    args.deps.logger.warn(
      {
        activeProvisionState:
          environment?.status === "provisioning" ? "provisioning" : null,
        executionId: args.execution.id,
        environmentId: args.command.environmentId,
        errorCode: args.report.errorCode,
        errorMessage: args.report.errorMessage,
        stoppedThreadCount: stoppedThreads.length,
        stoppedThreadIds: stoppedThreads.map((thread) => thread.id),
      },
      "Environment provision cancel command failed",
    );

    if (!environment || stoppedThreads.length === 0) {
      return emptyCommandResultSideEffects();
    }

    return {
      postCommitActions: [
        {
          run: (deps) => {
            for (const thread of stoppedThreads) {
              requestThreadStopForCurrentState(
                deps,
                {
                  environmentId: args.command.environmentId,
                  id: thread.id,
                  status: thread.status,
                },
                {
                  hostId: environment.hostId,
                  id: environment.id,
                },
              );
            }
          },
        },
      ],
    };
  }

  const postCommitActions: CommandResultPostCommitAction[] = [];
  const cancelledOutcome = applyLoggedEnvironmentLifecycleEventInTransaction(
    args.deps,
    {
      environmentId: args.command.environmentId,
      event: { type: "provision.cancelled" },
    },
  );
  if (cancelledOutcome.applied) {
    args.deps.hub.notifyEnvironment(
      args.command.environmentId,
      cancelledOutcome.changes,
    );
  }

  for (const thread of stoppedThreads) {
    finalizeStoppedThreadInTransaction(args.deps, {
      threadId: thread.id,
    });
  }

  return { postCommitActions };
}

function interruptUnrecoverableEnvironmentProvisioning(
  deps: Pick<
    CommandResultSideEffectsDeps,
    "config" | "db" | "hub" | "logger" | "pendingInteractions"
  >,
  args: InterruptUnrecoverableEnvironmentProvisioningArgs,
): void {
  const environment = getEnvironment(deps.db, args.environmentId);
  if (!environment || environment.status !== "provisioning") {
    return;
  }

  const now = Date.now();
  deps.db.transaction(
    (tx) => {
      recordEnvironmentProvisioningFailureInTransaction(
        {
          ...deps,
          db: tx,
        },
        {
          environmentId: environment.id,
          failureReason: args.reason,
          provisioningId: `env-${environment.id}-interrupted`,
          failureEntry: {
            type: "step",
            key: "workspace-failed",
            text: "Workspace setup interrupted",
            status: "failed",
            startedAt: now,
            metadata: { durationMs: 0 },
          },
        },
      );
    },
    { behavior: "immediate" },
  );
}

export function interruptEnvironmentProvisioningForHost(
  deps: Pick<
    CommandResultSideEffectsDeps,
    "config" | "db" | "hub" | "logger" | "pendingInteractions"
  >,
  args: InterruptEnvironmentProvisioningForHostArgs,
): void {
  const environmentIds = deps.db
    .select({ id: environments.id })
    .from(environments)
    .where(
      and(
        eq(environments.hostId, args.hostId),
        eq(environments.status, "provisioning"),
      ),
    )
    .all();
  for (const environment of environmentIds) {
    interruptUnrecoverableEnvironmentProvisioning(deps, {
      environmentId: environment.id,
      reason: args.reason,
    });
  }
}

export async function resumeEnvironmentProvisioningForHost(
  deps: CommandResultSideEffectsDeps,
  args: { hostId: string },
): Promise<void> {
  const environmentIds = deps.db
    .select({ id: environments.id })
    .from(environments)
    .where(
      and(
        eq(environments.hostId, args.hostId),
        eq(environments.status, "provisioning"),
      ),
    )
    .all();
  for (const environment of environmentIds) {
    await advanceEnvironmentProvisioning(deps, {
      environmentId: environment.id,
    });
  }
}

async function runEnvironmentProvisionCommand(
  deps: CommandResultSideEffectsDeps,
  args: StartTrackedEnvironmentProvisionCommandArgs,
): Promise<void> {
  const execution = createLiveHostCommandExecution(args.environment.hostId);
  await runLiveHostCommand(deps, {
    command: args.request.command,
    execution,
    hostId: args.environment.hostId,
    preserveOnHostUnavailable: true,
    timeoutMs: LIVE_DAEMON_COMMAND_TIMEOUT_MS,
  }).catch((error) => {
    if (error instanceof Error && isHostUnavailableApiError(error)) {
      deps.logger.info(
        {
          commandType: args.request.command.type,
          environmentId: args.environment.id,
          executionId: execution.id,
          hostId: args.environment.hostId,
        },
        "Environment provisioning waiting for host reconnect",
      );
      return;
    }
    const expectedErrorFields =
      error instanceof Error
        ? expectedLiveHostCommandErrorLogFields(error)
        : null;
    if (expectedErrorFields !== null) {
      deps.logger.debug(
        {
          commandType: args.request.command.type,
          environmentId: args.environment.id,
          ...expectedErrorFields,
          executionId: execution.id,
          hostId: args.environment.hostId,
          initiatorThreadId: args.request.command.initiator?.threadId ?? null,
          provisioningId:
            args.request.command.initiator?.provisioningId ?? null,
        },
        "Live environment provisioning cancelled",
      );
      return;
    }
    deps.logger.warn(
      {
        commandType: args.request.command.type,
        err: error,
        environmentId: args.environment.id,
        executionId: execution.id,
        hostId: args.environment.hostId,
      },
      "Live environment provision command failed",
    );
  });
}

function recoverEnvironmentProvisionRequest(
  deps: CommandResultSideEffectsDeps,
  environment: EnvironmentRow,
): EnvironmentProvisionRequest | null {
  if (environment.path === null) return null;
  const owners = deps.db
    .select({ id: threads.id })
    .from(threads)
    .where(
      and(
        eq(threads.environmentId, environment.id),
        eq(threads.status, "starting"),
        isNull(threads.archivedAt),
        isNull(threads.deletedAt),
      ),
    )
    .all();
  for (const owner of owners) {
    const context = getThreadProvisionContext(deps.db, owner.id);
    if (context?.state.environmentId !== environment.id) continue;
    return {
      command: buildEnvironmentProvisionCommand({
        environmentId: environment.id,
        hostId: environment.hostId,
        initiator: {
          threadId: owner.id,
          provisioningId: context.state.provisioningId,
        },
        path: environment.path,
        setupScriptTimeoutMs: runsLifecycleHooks(environment)
          ? ENVIRONMENT_HOOK_TIMEOUT_MS
          : null,
        hookBaseBranch: environment.mergeBaseBranch,
      }),
    };
  }
  return null;
}

export async function advanceEnvironmentProvisioning(
  deps: CommandResultSideEffectsDeps,
  args: AdvanceEnvironmentProvisioningArgs,
): Promise<void> {
  if (!args.environmentId) return;
  let environment = getEnvironment(deps.db, args.environmentId);
  if (environment === null) return;
  const map = perDbRegistry(environmentOperations, deps.db);
  if (
    args.threadId !== undefined &&
    environment.ownerThreadId !== null &&
    environment.ownerThreadId !== args.threadId
  )
    assertEnvironmentPathAvailable(deps, {
      ...environment,
      threadId: args.threadId,
    });
  if (
    args.removal ||
    (environment.teardownStatus !== null &&
      environment.teardownStatus !== "removed")
  ) {
    await removeEnvironment(deps, environment.id);
    return;
  }
  if (
    environment.status === "provisioning" &&
    listStopRequestedEnvironmentProvisionThreads(deps, environment.id).length >
      0 &&
    !listLiveEnvironmentThreads(deps, environment.id).some(
      (thread) => thread.status === "starting",
    )
  ) {
    const row = environment;
    const cancel = () =>
      runLiveHostCommand(deps, {
        command: { type: "environment.attach.cancel", environmentId: row.id },
        hostId: row.hostId,
        timeoutMs: LIVE_DAEMON_COMMAND_TIMEOUT_MS,
      })
        .then(() => {})
        .catch((error) =>
          deps.logger.warn(
            { environmentId: row.id, error },
            "Environment cancellation failed",
          ),
        );
    const active = map.get(row.id);
    if (active !== undefined) active.cancellation ??= cancel();
    else runTrackedOperation({ kind: "attach", map, key: row.id, run: cancel });
    return;
  }
  if (environment.status === "destroyed") return;
  if (environment.status === "creating" && map.has(environment.id)) return;
  if (environment.status === "creating") {
    const owner =
      environment.ownerThreadId === null
        ? null
        : getThread(deps.db, environment.ownerThreadId);
    const context =
      owner === null ? null : getThreadProvisionContext(deps.db, owner.id);
    const record =
      args.creation?.record ??
      (environment.environmentProviderId === null
        ? undefined
        : getEnvironmentProvider(environment.environmentProviderId));
    if (record === undefined) return;
    const row = environment;
    const operation = runTrackedOperation({
      kind: "create",
      map,
      key: row.id,
      run: async (signal) => {
        let creation: ProviderOperationContext | null;
        try {
          creation =
            args.creation?.context ??
            (owner !== null &&
            context?.request.environmentIntent.type === "provider"
              ? await resolveProviderOperationContext(
                  deps,
                  owner,
                  context.request.environmentIntent,
                  record,
                )
              : null);
        } catch (error) {
          mutateProvisioning(deps, row, ["creating"], (current) => {
            current.status = "error";
            current.statusMessage = errorMessage(error);
          });
          if (row.ownerThreadId !== null)
            requestEnvironmentProvisioningRecheck(row.ownerThreadId);
          return;
        }
        if (creation === null) return;
        await runCreate(deps, record, row, creation, signal);
      },
    });
    void operation.done
      .then(async () => {
        const current =
          row.ownerThreadId === null
            ? null
            : getPreparingEnvironment(deps.db, row.ownerThreadId);
        if (current !== null && current.status !== "creating")
          await advanceEnvironmentProvisioning(deps, {
            environmentId: current.id,
          });
      })
      .catch((error) =>
        deps.logger.warn(
          { environmentId: row.id, error },
          "Environment advancement failed",
        ),
      );
    return;
  }
  if (environment.status === "error") {
    if (
      environment.ownerThreadId !== null ||
      args.threadId === undefined ||
      getThread(deps.db, args.threadId)?.status !== "starting"
    )
      return;
    const outcome = applyLoggedEnvironmentLifecycleEvent(deps, {
      environmentId: environment.id,
      event: { type: "provision.requested" },
    });
    if (!outcome.applied) return;
    writeEnvironment(deps, environment.id, {
      attempt: environment.attempt + 1,
      statusMessage: "Retrying workspace setup",
    });
    environment = getEnvironment(deps.db, environment.id)!;
  }
  const threadId = environment.ownerThreadId ?? args.threadId;
  if (threadId !== undefined && threadId !== null) {
    const context = getThreadProvisionContext(deps.db, threadId);
    if (context === null) return;
    const target = environment;
    if (
      target.status === "ready" &&
      target.ownerThreadId !== null &&
      target.path !== null
    ) {
      await refreshAttachedEnvironmentBranch(deps, {
        environmentId: target.id,
        hostId: target.hostId,
        path: target.path,
      });
      // A second advance can attach this thread during the await and hand the
      // folder to the next sibling. This pass is then stale: stop rather than
      // read that sibling's claim as a conflict (feedback #498, #565, #636).
      if (getEnvironment(deps.db, target.id)?.ownerThreadId !== threadId)
        return;
    }
    assertEnvironmentPathAvailable(deps, { ...target, threadId });
    deps.db.transaction(
      (tx) => {
        if (
          getThreadProvisionContext(tx, threadId)?.state.provisioningId !==
          context.state.provisioningId
        )
          return;
        updateThread(tx, deps.hub, threadId, { environmentId: target.id });
        markProviderEnvironmentAttached(tx, threadId, target.id);
        context.request.environmentIntent = {
          type: "reuse",
          environmentId: target.id,
        };
        context.state.environmentId = target.id;
        saveThreadProvisionContext({
          replace: false,
          db: tx,
          threadId,
          context,
        });
      },
      { behavior: "immediate" },
    );
    environment = getEnvironment(deps.db, environment.id);
    if (environment === null || environment.ownerThreadId !== null) return;
  }
  if (environment.status === "ready") {
    if (threadId != null && args.threadId === undefined)
      void advanceThreadProvisioning(deps, { threadId });
    return;
  }
  if (
    environment.status !== "provisioning" ||
    map.has(environment.id) ||
    findHostDataDir(deps, environment.hostId) === null
  )
    return;
  const request =
    args.request ?? recoverEnvironmentProvisionRequest(deps, environment);
  if (request === null) {
    interruptUnrecoverableEnvironmentProvisioning(deps, {
      environmentId: environment.id,
      reason:
        "Environment setup did not finish. Retry provisioning to continue.",
    });
    return;
  }
  const row = environment;
  runTrackedOperation({
    kind: "attach",
    map,
    key: row.id,
    run: () =>
      runEnvironmentProvisionCommand(deps, { environment: row, request }),
  });
}

export async function sweepProviderEnvironment(
  deps: Deps,
  environmentId: string,
): Promise<void> {
  await advanceEnvironmentProvisioning(deps, { environmentId, removal: true });
}
