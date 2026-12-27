import { asc, eq, inArray, ne, sql } from "drizzle-orm";
import type {
  DiscoveredWorkspaceProperties,
  EnvironmentChangeKind,
  EnvironmentLifecycleEvent,
  EnvironmentLifecycleNoopReason,
  EnvironmentProviderSelection,
  EnvironmentStatus,
} from "@cloudroom/domain";
import { evaluateEnvironmentLifecycleEvent } from "@cloudroom/domain";
import type { DbConnection, DbTransaction } from "../connection.js";
import type { DbNotifier } from "../notifier.js";
import { createEnvironmentId } from "../ids.js";
import { environments } from "../schema.js";
import { hostPathContains, hostPathEquals } from "./host-path-sql.js";
import {
  allOf,
  findManyRows,
  findOneRow,
  findProjectedMany,
  insertOneRow,
  updateManyRowsReturning,
  updateOneRow,
} from "./table-ops.js";

export {
  bindEnvironmentPath,
  claimEnvironmentPath,
  environmentHasLiveThreads,
  environmentHasRestorableThreads,
  environmentIsQuiet,
  findEnvironmentPathClaim,
  findEnvironmentSharingPath,
  getPreparingEnvironment,
  listProviderLifecycleEnvironments,
  listQuietOpenEnvironments,
  moveCheckoutEnvironments,
  releaseFinishedEnvironmentPreparationOwners,
  reserveEnvironment,
  updatePreparingEnvironment,
} from "./environment-provisioning.js";
export type { MoveCheckoutEnvironmentsArgs } from "./environment-provisioning.js";

type EnvironmentDb = DbConnection | DbTransaction;

export type EnvironmentRow = typeof environments.$inferSelect;

export interface CreateEnvironmentInput {
  name?: string | null;
  projectId: string;
  hostId: string;
  path?: string | null;
  isGitRepo?: boolean;
  branchName?: string | null;
  baseBranch?: string | null;
  defaultBranch?: string | null;
  mergeBaseBranch?: string | null;
  status?: EnvironmentStatus;
  providerOwnsPath: boolean;
  environmentProvider?: {
    environmentProviderId: string;
    pluginId?: string;
    instanceKey: string | null;
    selection: EnvironmentProviderSelection;
  } | null;
}

export interface FindForeignManagedEnvironmentAtHostPathArgs {
  hostId: string;
  path: string;
  projectId: string;
}

export interface ListEnvironmentsFilters {
  environmentProviderId?: string;
  hostId?: string;
  instanceKey?: string;
  limit?: number;
  offset?: number;
  path?: string;
  projectId?: string;
  statuses?: readonly EnvironmentStatus[];
}

export interface UpdateEnvironmentMetadataInput {
  mergeBaseBranch?: string | null;
  name?: string | null;
}

export interface RecordEnvironmentCurrentBranchInput {
  branchName: string | null;
  defaultBranch?: string | null;
}

export interface ListRetiredLoadedEnvironmentIdsOnHostArgs {
  environmentIds: readonly string[];
  hostId: string;
}

export interface RecordProvisionedEnvironmentWorkspaceInput
  extends DiscoveredWorkspaceProperties {
  baseBranch?: string | null;
  mergeBaseBranch?: string | null;
}

export type ApplyEnvironmentLifecycleEventNoopReason =
  | EnvironmentLifecycleNoopReason
  | "not-found"
  | "cas-conflict";

export type ApplyEnvironmentLifecycleEventOutcome =
  | {
      applied: true;
      changes: EnvironmentChangeKind[];
      environment: EnvironmentRow;
    }
  | {
      applied: false;
      detail: string;
      reason: ApplyEnvironmentLifecycleEventNoopReason;
    };

export interface ApplyEnvironmentLifecycleEventArgs {
  environmentId: string;
  event: EnvironmentLifecycleEvent;
}

interface EnvironmentMetadataPatch {
  baseBranch?: string | null;
  branchName?: string | null;
  defaultBranch?: string | null;
  isGitRepo?: boolean;
  isWorktree?: boolean;
  mergeBaseBranch?: string | null;
  name?: string | null;
  path?: string | null;
}

const TRACKED_METADATA_FIELDS = [
  "baseBranch",
  "path",
  "isGitRepo",
  "isWorktree",
  "branchName",
  "defaultBranch",
  "mergeBaseBranch",
  "name",
] as const satisfies readonly (keyof EnvironmentMetadataPatch)[];

export function createEnvironment(
  db: EnvironmentDb,
  notifier: DbNotifier,
  input: CreateEnvironmentInput,
): EnvironmentRow {
  const now = Date.now();
  const prov = input.environmentProvider ?? null;
  const created = insertOneRow(db, environments, {
    id: createEnvironmentId(),
    name: input.name ?? null,
    projectId: input.projectId,
    hostId: input.hostId,
    path: input.path ?? null,
    isGitRepo: input.isGitRepo ?? false,
    branchName: input.branchName ?? null,
    baseBranch: input.baseBranch ?? null,
    defaultBranch: input.defaultBranch ?? null,
    mergeBaseBranch: input.mergeBaseBranch ?? null,
    environmentProviderId: prov?.environmentProviderId ?? null,
    environmentProviderPluginId: prov?.pluginId ?? null,
    environmentProviderSelection: prov?.selection ?? null,
    environmentProviderInstanceKey: prov?.instanceKey ?? null,
    providerOwnsPath: input.providerOwnsPath,
    status: input.status ?? "provisioning",
    createdAt: now,
    updatedAt: now,
  });

  notifier.notifyEnvironment(created.id, ["environment-created"]);
  return created;
}

export function getEnvironment(
  db: EnvironmentDb,
  id: string,
): EnvironmentRow | null {
  return findOneRow(db, environments, eq(environments.id, id));
}

export function findProjectEnvironmentByHostPath(
  db: DbConnection,
  projectId: string,
  hostId: string,
  path: string,
): EnvironmentRow | null {
  return findOneRow(
    db,
    environments,
    allOf(
      eq(environments.projectId, projectId),
      eq(environments.hostId, hostId),
      hostPathEquals(environments.path, path),
    ),
  );
}

export function findProviderEnvironmentContainingPath(
  db: DbConnection,
  path: string,
): EnvironmentRow | null {
  return findOneRow(
    db,
    environments,
    allOf(
      hostPathContains(environments.path, path),
      eq(environments.providerOwnsPath, true),
      ne(environments.status, "destroyed"),
    ),
  );
}

export function findForeignManagedEnvironmentAtHostPath(
  db: DbConnection,
  args: FindForeignManagedEnvironmentAtHostPathArgs,
): EnvironmentRow | null {
  return findOneRow(
    db,
    environments,
    allOf(
      eq(environments.hostId, args.hostId),
      hostPathContains(environments.path, args.path),
      eq(environments.providerOwnsPath, true),
      ne(environments.projectId, args.projectId),
      ne(environments.status, "destroyed"),
    ),
  );
}

export function listEnvironments(
  db: DbConnection,
  filters: ListEnvironmentsFilters = {},
): EnvironmentRow[] {
  return findManyRows(db, environments, {
    where: allOf(
      filters.projectId !== undefined
        ? eq(environments.projectId, filters.projectId)
        : undefined,
      filters.hostId !== undefined
        ? eq(environments.hostId, filters.hostId)
        : undefined,
      filters.environmentProviderId !== undefined
        ? eq(environments.environmentProviderId, filters.environmentProviderId)
        : undefined,
      filters.instanceKey !== undefined
        ? eq(environments.environmentProviderInstanceKey, filters.instanceKey)
        : undefined,
      filters.path !== undefined
        ? hostPathEquals(environments.path, filters.path)
        : undefined,
      filters.statuses !== undefined
        ? inArray(environments.status, [...filters.statuses])
        : undefined,
    ),
    orderBy: [asc(environments.createdAt), asc(environments.id)],
    limit: filters.limit,
    offset: filters.offset,
  });
}

export function markHostEnvironmentsDestroyed(
  db: EnvironmentDb,
  notifier: DbNotifier,
  hostId: string,
): EnvironmentRow[] {
  const rows = updateManyRowsReturning(
    db,
    environments,
    eq(environments.hostId, hostId),
    {
      path: null,
      resource: null,
      retireAt: null,
      status: "destroyed",
      teardownMessage: null,
      teardownStatus: "removed",
      updatedAt: Date.now(),
    },
  );

  for (const row of rows) {
    notifier.notifyEnvironment(row.id, ["metadata-changed", "status-changed"]);
  }
  return rows;
}

export function listRetiredLoadedEnvironmentIdsOnHost(
  db: EnvironmentDb,
  args: ListRetiredLoadedEnvironmentIdsOnHostArgs,
): string[] {
  const requested = [...new Set(args.environmentIds)];
  if (requested.length === 0) {
    return [];
  }

  const liveRows = findProjectedMany<{ id: string }>(
    db,
    environments,
    { id: environments.id },
    {
      where: allOf(
        inArray(environments.id, requested),
        eq(environments.hostId, args.hostId),
        ne(environments.status, "destroyed"),
      ),
    },
  );
  const liveIds = new Set(liveRows.map((row) => row.id));
  return requested.filter((id) => !liveIds.has(id));
}

function patchEnvironmentMetadata(
  db: EnvironmentDb,
  notifier: DbNotifier,
  id: string,
  changes: EnvironmentMetadataPatch,
): EnvironmentRow | null {
  const existing = getEnvironment(db, id);
  if (!existing) {
    return null;
  }

  const setValues: EnvironmentMetadataPatch = {};
  const changedKeys: (keyof EnvironmentMetadataPatch)[] = [];
  for (const field of TRACKED_METADATA_FIELDS) {
    if (field in changes) {
      (setValues as Record<string, unknown>)[field] = changes[field];
      changedKeys.push(field);
    }
  }

  const next = updateOneRow(db, environments, eq(environments.id, id), {
    ...setValues,
    updatedAt: Date.now(),
  });
  if (!next) {
    return null;
  }

  if (changedKeys.some((field) => next[field] !== existing[field])) {
    notifier.notifyEnvironment(id, ["metadata-changed"]);
  }
  return next;
}

export function updateEnvironmentMetadata(
  db: EnvironmentDb,
  notifier: DbNotifier,
  id: string,
  input: UpdateEnvironmentMetadataInput,
): EnvironmentRow | null {
  return patchEnvironmentMetadata(db, notifier, id, input);
}

export function recordEnvironmentCurrentBranch(
  db: EnvironmentDb,
  notifier: DbNotifier,
  id: string,
  input: RecordEnvironmentCurrentBranchInput,
): EnvironmentRow | null {
  return patchEnvironmentMetadata(db, notifier, id, {
    branchName: input.branchName,
    ...(input.defaultBranch !== undefined
      ? { defaultBranch: input.defaultBranch }
      : {}),
  });
}

export function recordProvisionedEnvironmentWorkspace(
  db: EnvironmentDb,
  notifier: DbNotifier,
  id: string,
  input: RecordProvisionedEnvironmentWorkspaceInput,
): EnvironmentRow | null {
  return patchEnvironmentMetadata(db, notifier, id, {
    path: input.path,
    isGitRepo: input.isGitRepo,
    isWorktree: input.isWorktree,
    branchName: input.branchName,
    defaultBranch: input.defaultBranch,
    ...(input.baseBranch !== undefined ? { baseBranch: input.baseBranch } : {}),
    ...(input.mergeBaseBranch !== undefined
      ? { mergeBaseBranch: input.mergeBaseBranch }
      : {}),
  });
}

export function applyEnvironmentLifecycleEventInTransaction(
  db: DbTransaction,
  args: ApplyEnvironmentLifecycleEventArgs,
): ApplyEnvironmentLifecycleEventOutcome {
  const env = getEnvironment(db, args.environmentId);
  if (!env) {
    return {
      applied: false,
      detail: `environment not found: ${args.environmentId}`,
      reason: "not-found",
    };
  }

  const decision = evaluateEnvironmentLifecycleEvent({
    environment: env,
    event: args.event,
  });
  if ("noop" in decision) {
    return {
      applied: false,
      detail: decision.detail,
      reason: decision.noop,
    };
  }

  const destroyGuards =
    args.event.type === "destroy.recorded"
      ? [
          sql`NOT EXISTS (
            SELECT 1 FROM threads t
            WHERE t.environment_id = ${environments.id}
              AND t.archived_at IS NULL
              AND t.deleted_at IS NULL
          )`,
          sql`NOT EXISTS (
            SELECT 1 FROM threads t
            WHERE t.environment_id = ${environments.id}
              AND t.status = 'stopping'
          )`,
        ]
      : [];

  const updated = updateOneRow(
    db,
    environments,
    allOf(
      eq(environments.id, args.environmentId),
      eq(environments.status, env.status),
      ...destroyGuards,
    ),
    {
      status: decision.to,
      updatedAt: Date.now(),
      ...(decision.to === "destroyed" ? { path: null } : {}),
    },
  );

  if (!updated) {
    return {
      applied: false,
      detail: `state changed while applying ${args.event.type} from status ${env.status}`,
      reason: "cas-conflict",
    };
  }

  return {
    applied: true,
    changes: ["status-changed"],
    environment: updated,
  };
}

export function applyEnvironmentLifecycleEvent(
  db: DbConnection,
  notifier: DbNotifier,
  args: ApplyEnvironmentLifecycleEventArgs,
): ApplyEnvironmentLifecycleEventOutcome {
  const outcome = db.transaction(
    (tx) => applyEnvironmentLifecycleEventInTransaction(tx, args),
    { behavior: "immediate" },
  );
  if (outcome.applied) {
    notifier.notifyEnvironment(args.environmentId, outcome.changes);
  }
  return outcome;
}
