import { rm } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import {
  deletePluginArtifact,
  deletePluginStateSnapshot,
  listExpiredPluginStateSnapshots,
  listGarbageCollectablePluginArtifacts,
  listPluginArtifactsInGitCheckout,
  listPluginArtifactsUnderPath,
  type DbConnection,
  type PluginArtifactRow,
} from "@cloudroom/db";
import { errorMessage } from "../lib/error-log-fields.js";

export function pluginArtifactStorageRoot(
  artifact: PluginArtifactRow,
): string | null {
  if (artifact.sourceKind === "npm") {
    const marker = `${sep}node_modules${sep}`;
    const pos = artifact.path.lastIndexOf(marker);
    return pos === -1 ? null : artifact.path.slice(0, pos);
  }
  if (artifact.sourceKind === "git" && artifact.gitCheckoutRoot !== null) {
    return artifact.path;
  }
  return null;
}

function isInsideManagedCache(dataDir: string, candidatePath: string): boolean {
  const managedRoot = resolve(dataDir, "plugins", "cache");
  return resolve(candidatePath).startsWith(`${managedRoot}${sep}`);
}

function isContainedOrEqual(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`));
}

function directoriesOverlap(pathA: string, pathB: string): boolean {
  return isContainedOrEqual(pathA, pathB) || isContainedOrEqual(pathB, pathA);
}

async function pruneExpiredSnapshots(
  db: DbConnection,
  now: number,
  warn: (message: string) => void,
): Promise<void> {
  for (const snap of listExpiredPluginStateSnapshots(db, now)) {
    try {
      await rm(snap.snapshotPath, { recursive: true, force: true });
      deletePluginStateSnapshot(db, snap.id);
    } catch (err) {
      warn(`plugin snapshot GC failed for ${snap.id}: ${errorMessage(err)}`);
    }
  }
}

export async function garbageCollectPluginArtifacts(args: {
  db: DbConnection;
  dataDir: string;
  now: number;
  retentionMs: number;
  warn: (message: string) => void;
}): Promise<void> {
  await pruneExpiredSnapshots(args.db, args.now, args.warn);

  const candidates = listGarbageCollectablePluginArtifacts(args.db, {
    now: args.now,
    cutoff: args.now - args.retentionMs,
  });
  const candidateIds = new Set(candidates.map((row) => row.id));

  for (const row of candidates) {
    const storageRoot = pluginArtifactStorageRoot(row);
    if (
      storageRoot === null ||
      !isInsideManagedCache(args.dataDir, storageRoot)
    ) {
      args.warn(
        `refusing to garbage collect unmanaged plugin path for ${row.id}`,
      );
      continue;
    }

    const checkoutRoot = row.sourceKind === "git" ? row.gitCheckoutRoot : null;
    const checkoutTenants =
      checkoutRoot === null
        ? null
        : listPluginArtifactsInGitCheckout(args.db, checkoutRoot);
    const nearbyTenants =
      checkoutTenants ??
      listPluginArtifactsUnderPath(args.db, storageRoot, sep);

    const hasRetainedOverlap = nearbyTenants.some(
      (tenant) =>
        tenant.id !== row.id &&
        !candidateIds.has(tenant.id) &&
        directoriesOverlap(storageRoot, tenant.path),
    );
    if (hasRetainedOverlap) continue;

    const checkoutSharedWithOther =
      checkoutTenants?.some((tenant) => tenant.id !== row.id) ?? false;

    try {
      await rm(storageRoot, { recursive: true, force: true });
      if (
        checkoutRoot !== null &&
        checkoutRoot !== storageRoot &&
        !checkoutSharedWithOther
      ) {
        await rm(checkoutRoot, { recursive: true, force: true });
      }
      deletePluginArtifact(args.db, row.id);
      await rm(dirname(storageRoot)).catch(() => undefined);
    } catch (err) {
      args.warn(
        `plugin artifact GC failed for ${row.id}: ${errorMessage(err)}`,
      );
    }
  }
}
