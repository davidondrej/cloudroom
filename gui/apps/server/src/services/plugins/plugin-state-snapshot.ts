import * as Db from "@cloudroom/db";
import { CURATED_PLUGIN_MARKETPLACE_NAME } from "@cloudroom/server-contract";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

const kvEntrySchema = z.object({
  pluginId: z.string(),
  key: z.string(),
  value: z.string(),
  updatedAt: z.number().int(),
});

const scheduleEntrySchema = z.object({
  pluginId: z.string(),
  name: z.string(),
  cron: z.string(),
  nextRunAt: z.number().int(),
  lastRunAt: z.number().int().nullable(),
  lastStatus: z.enum(["running", "ok", "error"]).nullable(),
  lastError: z.string().nullable(),
  updatedAt: z.number().int(),
});

const hostStateBlobSchema = z.object({
  kv: z.array(kvEntrySchema),
  settings: z.array(kvEntrySchema),
  schedules: z.array(scheduleEntrySchema),
});

const baseRowShape = {
  id: z.string(),
  source: z.string(),
  sourceKind: z.enum(["path", "builtin", "npm", "git"]),
  sourcePath: z.string().nullable(),
  sourceBuiltinName: z.string().nullable(),
  sourceNpmPackage: z.string().nullable(),
  sourceNpmRegistry: z.string().nullable(),
  sourceNpmRequestedSpec: z.string().nullable(),
  sourceNpmSpecKind: z.enum(["default", "exact", "tag", "range"]).nullable(),
  sourceGitUrl: z.string().nullable(),
  sourceGitSubdirectory: z.string().nullable(),
  sourceGitRequestedRef: z.string().nullable(),
  sourceGitRefKind: z.enum(["branch", "tag", "commit"]).nullable(),
  sourceGitRange: z.string().nullable().default(null),
  sourceGitTagPrefix: z.string().nullable().default(null),
  sourceGitResolvedTag: z.string().nullable().default(null),
  npmResolvedVersion: z.string().nullable(),
  npmIntegrity: z.string().nullable(),
  gitResolvedCommit: z.string().nullable(),
  lastUpdateCheckAt: z.number().int().nullable(),
  availableCompatibleVersion: z.string().nullable(),
  newestIncompatibleVersion: z.string().nullable(),
  updateStatusDetail: z.string().nullable(),
  lastFailureVersion: z.string().nullable(),
  lastFailureAt: z.number().int().nullable(),
  lastFailureDetail: z.string().nullable(),
  activeArtifactId: z.string().nullable(),
  normalizationVersion: z.number().int(),
  rootDir: z.string(),
  version: z.string(),
  enabled: z.boolean(),
  removedAt: z.number().int().nullable(),
  installedAt: z.number().int(),
  updatedAt: z.number().int(),
  changedAt: z.number().int().nullable().default(null),
} as const;

const currentRowSchema = z
  .object({
    ...baseRowShape,
    provenance: z.enum(["builtin", "direct", "catalog"]),
    catalogEntryId: z.string().nullable(),
    catalogMarketplaceName: z.string().nullable().default(null),
  })
  .strict();

const legacyRowSchema = z
  .object({
    ...baseRowShape,
    provenance: z.enum(["builtin", "direct", "marketplace"]),
    marketplaceId: z.string().nullable(),
    marketplaceEntryId: z.string().nullable(),
  })
  .strict();

const RESTORABLE_STATUSES = new Set([
  "ready",
  "rollback-pending",
  "restoring",
  "restored",
]);

function pluginStorageDir(dataDir: string, pluginId: string): string {
  return join(dataDir, "plugins", pluginId);
}

async function pathPresent(targetPath: string): Promise<boolean> {
  try {
    await fs.stat(targetPath);
    return true;
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") {
      return false;
    }
    throw err;
  }
}

function loadSnapshotOrThrow(
  db: Db.DbConnection,
  snapshotId: string,
): Db.PluginStateSnapshotRow {
  const row = Db.getPluginStateSnapshot(db, snapshotId);
  if (!row) {
    throw new Error(`plugin state snapshot disappeared: ${snapshotId}`);
  }
  return row;
}

function flushSqliteWal(dbPath: string): void {
  const handle = new Database(dbPath);
  try {
    handle.pragma("wal_checkpoint(TRUNCATE)");
  } finally {
    handle.close();
  }
}

export async function createPluginStateSnapshotOnDisk(args: {
  db: Db.DbConnection;
  dataDir: string;
  pluginId: string;
  fromArtifactId: string | null;
  toArtifactId: string;
  now: number;
  retainedUntil: number;
  previousRegistration: Db.InstalledPluginRow;
}): Promise<Db.PluginStateSnapshotRow> {
  const id = randomUUID();
  const snapshotPath = join(
    args.dataDir,
    "plugins",
    "snapshots",
    args.pluginId,
    `${args.now}-${args.toArtifactId}-${id}`,
  );
  const pluginDir = pluginStorageDir(args.dataDir, args.pluginId);
  const srcDbPath = join(pluginDir, "data.db");
  const srcSecretsPath = join(pluginDir, "secrets");
  const [hasDb, hasSecrets] = await Promise.all([
    pathPresent(srcDbPath),
    pathPresent(srcSecretsPath),
  ]);
  const dstDbPath = join(snapshotPath, "data.db");
  const dstSecretsPath = join(snapshotPath, "secrets");
  const statePath = join(snapshotPath, "host-state.json");
  const registrationPath = join(snapshotPath, "previous-registration.json");
  const record = Db.createPluginStateSnapshot(args.db, {
    id,
    pluginId: args.pluginId,
    fromArtifactId: args.fromArtifactId,
    toArtifactId: args.toArtifactId,
    snapshotPath,
    databasePath: hasDb ? dstDbPath : null,
    statePath,
    secretsPath: hasSecrets ? dstSecretsPath : null,
    registrationPath,
    status: "pending",
    rollbackCandidateVersion: null,
    rollbackSourceFingerprint: null,
    rollbackRoomVersion: null,
    rollbackSdkVersion: null,
    rollbackDetail: null,
    createdAt: args.now,
    retainedUntil: args.retainedUntil,
    updatedAt: args.now,
  });
  try {
    await fs.mkdir(snapshotPath, { recursive: true });
    if (hasDb) {
      flushSqliteWal(srcDbPath);
      await fs.copyFile(srcDbPath, dstDbPath);
    }
    if (hasSecrets) {
      await fs.cp(srcSecretsPath, dstSecretsPath, { recursive: true });
    }
    const hostState = {
      kv: Db.listPluginKvRows(args.db, args.pluginId),
      settings: Db.listPluginSettingRows(args.db, args.pluginId),
      schedules: Db.listPluginSchedules(args.db, args.pluginId),
    };
    await fs.writeFile(statePath, JSON.stringify(hostState), { mode: 0o600 });
    await fs.writeFile(
      registrationPath,
      JSON.stringify(args.previousRegistration),
      { mode: 0o600 },
    );
    Db.setPluginStateSnapshotStatus(args.db, id, "ready", args.now);
    return { ...record, status: "ready" };
  } catch (err) {
    Db.setPluginStateSnapshotStatus(args.db, id, "failed", args.now);
    throw err;
  }
}

export async function restorePluginStateSnapshot(args: {
  db: Db.DbConnection;
  dataDir: string;
  snapshotId: string;
  now: number;
}): Promise<void> {
  const snap = loadSnapshotOrThrow(args.db, args.snapshotId);
  if (!RESTORABLE_STATUSES.has(snap.status)) {
    throw new Error(
      `plugin state snapshot ${snap.id} is not restorable (${snap.status})`,
    );
  }
  Db.setPluginStateSnapshotStatus(args.db, snap.id, "restoring", args.now);
  const pluginDir = pluginStorageDir(args.dataDir, snap.pluginId);
  await fs.mkdir(pluginDir, { recursive: true });
  const dbPath = join(pluginDir, "data.db");
  await fs.rm(`${dbPath}-wal`, { force: true });
  await fs.rm(`${dbPath}-shm`, { force: true });
  if (snap.databasePath === null) await fs.rm(dbPath, { force: true });
  else await fs.copyFile(snap.databasePath, dbPath);
  const secretsPath = join(pluginDir, "secrets");
  await fs.rm(secretsPath, { recursive: true, force: true });
  if (snap.secretsPath !== null) {
    await fs.cp(snap.secretsPath, secretsPath, { recursive: true });
  }
  await restorePluginHostStateSnapshot({ db: args.db, snapshotId: snap.id });
}

export async function readPluginSnapshotRegistration(args: {
  db: Db.DbConnection;
  snapshotId: string;
}): Promise<Db.InstalledPluginRow> {
  const snap = loadSnapshotOrThrow(args.db, args.snapshotId);
  if (snap.registrationPath === null) {
    throw new Error(
      `plugin state snapshot ${snap.id} predates restart-safe rollback metadata`,
    );
  }
  const decoded: unknown = JSON.parse(
    await fs.readFile(snap.registrationPath, "utf8"),
  );
  const current = currentRowSchema.safeParse(decoded);
  if (current.success) return current.data;
  const legacy = legacyRowSchema.parse(decoded);
  const { marketplaceId, marketplaceEntryId, ...rest } = legacy;
  const live = Db.getInstalledPlugin(args.db, legacy.id);
  const matchesCurated =
    legacy.provenance === "marketplace" &&
    marketplaceId === CURATED_PLUGIN_MARKETPLACE_NAME &&
    marketplaceEntryId !== null &&
    live?.provenance === "catalog" &&
    live.catalogEntryId === marketplaceEntryId;
  return matchesCurated
    ? {
        ...rest,
        provenance: "catalog",
        catalogEntryId: marketplaceEntryId,
        catalogMarketplaceName: CURATED_PLUGIN_MARKETPLACE_NAME,
      }
    : {
        ...rest,
        provenance: legacy.provenance === "builtin" ? "builtin" : "direct",
        catalogEntryId: null,
        catalogMarketplaceName: null,
      };
}

export async function restorePluginHostStateSnapshot(args: {
  db: Db.DbConnection;
  snapshotId: string;
}): Promise<void> {
  const snap = loadSnapshotOrThrow(args.db, args.snapshotId);
  const raw = await fs.readFile(snap.statePath, "utf8");
  const parsed = hostStateBlobSchema.parse(JSON.parse(raw));
  Db.replacePluginSnapshotState(args.db, snap.pluginId, parsed);
}
