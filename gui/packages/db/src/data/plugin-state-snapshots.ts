import { asc, eq, gt, inArray, lte, notExists, notInArray, or } from "drizzle-orm";
import type { DbConnection } from "../connection.js";
import {
  installedPlugins,
  pluginArtifacts,
  pluginKv,
  pluginSchedules,
  pluginSettings,
  pluginStateSnapshots as snapshots,
} from "../schema.js";
import type { PluginScheduleRow } from "./plugin-schedules.js";
import type { PluginKvRow, PluginSettingRow } from "./plugin-storage.js";
import {
  allOf,
  deleteWhere,
  findManyRows,
  findOneRow,
  updateManyRows,
} from "./table-ops.js";

export type PluginStateSnapshotRow = typeof snapshots.$inferSelect;

const ROLLBACK_IN_PROGRESS: PluginStateSnapshotRow["status"][] = [
  "rollback-pending",
  "restoring",
];

const BY_CREATED_ORDER = [asc(snapshots.createdAt), asc(snapshots.id)] as const;

export function createPluginStateSnapshot(
  db: DbConnection,
  snapshot: PluginStateSnapshotRow,
): PluginStateSnapshotRow {
  db.insert(snapshots).values(snapshot).run();
  return snapshot;
}

export function getPluginStateSnapshot(
  db: DbConnection,
  id: string,
): PluginStateSnapshotRow | undefined {
  return findOneRow(db, snapshots, eq(snapshots.id, id)) ?? undefined;
}

export function listPluginStateSnapshots(
  db: DbConnection,
  pluginId?: string,
): PluginStateSnapshotRow[] {
  return findManyRows(db, snapshots, {
    where: pluginId === undefined ? undefined : eq(snapshots.pluginId, pluginId),
    orderBy: BY_CREATED_ORDER,
  });
}

export function listIncompletePluginRollbackSnapshots(
  db: DbConnection,
): PluginStateSnapshotRow[] {
  return findManyRows(db, snapshots, {
    where: inArray(snapshots.status, ROLLBACK_IN_PROGRESS),
    orderBy: BY_CREATED_ORDER,
  });
}

export function setPluginStateSnapshotRollbackPending(
  db: DbConnection,
  id: string,
  rollback: {
    candidateVersion: string;
    detail: string;
    roomVersion: string;
    sdkVersion: string;
    sourceFingerprint: string;
    updatedAt: number;
  },
): boolean {
  const {
    candidateVersion,
    detail,
    roomVersion,
    sdkVersion,
    sourceFingerprint,
    updatedAt,
  } = rollback;
  return (
    updateManyRows(
      db,
      snapshots,
      allOf(eq(snapshots.id, id), eq(snapshots.status, "ready")),
      {
        rollbackCandidateVersion: candidateVersion,
        rollbackDetail: detail,
        rollbackRoomVersion: roomVersion,
        rollbackSdkVersion: sdkVersion,
        rollbackSourceFingerprint: sourceFingerprint,
        status: "rollback-pending",
        updatedAt,
      },
    ) > 0
  );
}

export function setPluginStateSnapshotStatus(
  db: DbConnection,
  id: string,
  status: PluginStateSnapshotRow["status"],
  updatedAt: number,
): boolean {
  return updateManyRows(db, snapshots, eq(snapshots.id, id), { status, updatedAt }) > 0;
}

export function listExpiredPluginStateSnapshots(
  db: DbConnection,
  now: number,
): PluginStateSnapshotRow[] {
  return findManyRows(db, snapshots, {
    where: allOf(
      lte(snapshots.retainedUntil, now),
      notInArray(snapshots.status, ROLLBACK_IN_PROGRESS),
    ),
    orderBy: [asc(snapshots.retainedUntil)],
  });
}

export function deletePluginStateSnapshot(
  db: DbConnection,
  id: string,
): boolean {
  return deleteWhere(db, snapshots, eq(snapshots.id, id)) > 0;
}

export function replacePluginSnapshotState(
  db: DbConnection,
  pluginId: string,
  state: {
    kv: PluginKvRow[];
    schedules: PluginScheduleRow[];
    settings: PluginSettingRow[];
  },
): void {
  db.transaction((tx) => {
    deleteWhere(tx, pluginKv, eq(pluginKv.pluginId, pluginId));
    deleteWhere(tx, pluginSettings, eq(pluginSettings.pluginId, pluginId));
    deleteWhere(tx, pluginSchedules, eq(pluginSchedules.pluginId, pluginId));
    if (state.kv.length > 0) tx.insert(pluginKv).values(state.kv).run();
    if (state.settings.length > 0) tx.insert(pluginSettings).values(state.settings).run();
    if (state.schedules.length > 0) tx.insert(pluginSchedules).values(state.schedules).run();
  });
}

export function listGarbageCollectablePluginArtifacts(
  db: DbConnection,
  args: { cutoff: number; now: number },
): Array<typeof pluginArtifacts.$inferSelect> {
  const activeInstalledRef = db
    .select({ id: installedPlugins.id })
    .from(installedPlugins)
    .where(eq(installedPlugins.activeArtifactId, pluginArtifacts.id));

  const liveSnapshotRef = db
    .select({ id: snapshots.id })
    .from(snapshots)
    .where(
      allOf(
        or(
          gt(snapshots.retainedUntil, args.now),
          inArray(snapshots.status, ROLLBACK_IN_PROGRESS),
        ),
        or(
          eq(snapshots.fromArtifactId, pluginArtifacts.id),
          eq(snapshots.toArtifactId, pluginArtifacts.id),
        ),
      ),
    );

  return findManyRows(db, pluginArtifacts, {
    where: allOf(
      lte(pluginArtifacts.updatedAt, args.cutoff),
      notExists(activeInstalledRef),
      notExists(liveSnapshotRef),
    ),
  });
}
