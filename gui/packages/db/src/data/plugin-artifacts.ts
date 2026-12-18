import { asc, desc, eq, isNull, or, sql } from "drizzle-orm";
import type { DbConnection } from "../connection.js";
import { installedPlugins, pluginArtifacts as artifacts } from "../schema.js";
import { likePrefixPattern } from "./sql-like.js";
import {
  allOf,
  deleteWhere,
  findManyRows,
  findOneRow,
  insertOneRow,
  updateManyRows,
} from "./table-ops.js";

export type PluginArtifactRow = typeof artifacts.$inferSelect;

interface ArtifactCommonInput {
  contentHash: string | null;
  id: string;
  path: string;
  pluginId: string;
  validatedAt: number | null;
  validationResult: "pending" | "valid";
}

export type CreatePluginArtifactInput = ArtifactCommonInput &
  (
    | {
        gitCheckoutRoot: null;
        gitResolvedCommit: null;
        integrity: string;
        npmResolvedVersion: string;
        sourceKind: "npm";
      }
    | {
        gitCheckoutRoot: string;
        gitResolvedCommit: string;
        integrity: string | null;
        npmResolvedVersion: null;
        sourceKind: "git";
      }
  );

const BY_CREATED = [asc(artifacts.createdAt), asc(artifacts.id)] as const;
const BY_PATH = [asc(artifacts.path), asc(artifacts.id)] as const;

function validateSourceFields(input: CreatePluginArtifactInput): void {
  const ok =
    input.sourceKind === "npm"
      ? Boolean(input.npmResolvedVersion) &&
        typeof input.integrity === "string" &&
        input.gitResolvedCommit === null &&
        input.gitCheckoutRoot === null
      : Boolean(input.gitResolvedCommit) &&
        Boolean(input.gitCheckoutRoot) &&
        input.npmResolvedVersion === null;
  if (!ok) {
    throw new Error(
      "plugin artifact resolution fields do not match its source kind",
    );
  }
}

function buildSubtreePattern(directory: string, separator: string): string {
  return likePrefixPattern(
    directory.endsWith(separator) ? directory : `${directory}${separator}`,
  );
}

export function createPluginArtifact(
  db: DbConnection,
  artifact: CreatePluginArtifactInput,
): PluginArtifactRow {
  validateSourceFields(artifact);
  const now = Date.now();
  return insertOneRow(db, artifacts, { ...artifact, createdAt: now, updatedAt: now });
}

export function getPluginArtifact(
  db: DbConnection,
  id: string,
): PluginArtifactRow | undefined {
  return findOneRow(db, artifacts, eq(artifacts.id, id)) ?? undefined;
}

export function listPluginArtifacts(
  db: DbConnection,
  pluginId: string,
): PluginArtifactRow[] {
  return findManyRows(db, artifacts, {
    where: eq(artifacts.pluginId, pluginId),
    orderBy: BY_CREATED,
  });
}

export function listPendingGitPluginArtifacts(
  db: DbConnection,
): PluginArtifactRow[] {
  return findManyRows(db, artifacts, {
    where: allOf(
      eq(artifacts.sourceKind, "git"),
      eq(artifacts.validationResult, "pending"),
    ),
    orderBy: BY_CREATED,
  });
}

export function listPluginArtifactsUnderPath(
  db: DbConnection,
  directory: string,
  separator: string,
): PluginArtifactRow[] {
  const pattern = buildSubtreePattern(directory, separator);
  return findManyRows(db, artifacts, {
    where: sql`${artifacts.path} LIKE ${pattern} ESCAPE '\\'`,
    orderBy: BY_PATH,
  });
}

export function listPluginArtifactsAtOrUnderPath(
  db: DbConnection,
  directory: string,
  separator: string,
): PluginArtifactRow[] {
  const pattern = buildSubtreePattern(directory, separator);
  return findManyRows(db, artifacts, {
    where: or(
      eq(artifacts.path, directory),
      sql`${artifacts.path} LIKE ${pattern} ESCAPE '\\'`,
    ),
    orderBy: BY_PATH,
  });
}

export function listPluginArtifactsInGitCheckout(
  db: DbConnection,
  checkoutRoot: string,
): PluginArtifactRow[] {
  return findManyRows(db, artifacts, {
    where: eq(artifacts.gitCheckoutRoot, checkoutRoot),
    orderBy: BY_PATH,
  });
}

export function listRecentPluginArtifacts(
  db: DbConnection,
  pluginId: string,
  limit: number,
): PluginArtifactRow[] {
  return findManyRows(db, artifacts, {
    where: allOf(
      eq(artifacts.pluginId, pluginId),
      eq(artifacts.validationResult, "valid"),
    ),
    orderBy: [desc(artifacts.updatedAt), desc(artifacts.id)],
    limit,
  });
}

export function getPluginArtifactByResolution(
  db: DbConnection,
  resolution:
    | {
        integrity: string;
        path: string;
        pluginId: string;
        sourceKind: "npm";
        version: string;
      }
    | { commit: string; path: string; pluginId: string; sourceKind: "git" },
): PluginArtifactRow | undefined {
  const filter = allOf(
    eq(artifacts.sourceKind, resolution.sourceKind),
    eq(artifacts.pluginId, resolution.pluginId),
    eq(artifacts.path, resolution.path),
    resolution.sourceKind === "npm"
      ? allOf(
          eq(artifacts.npmResolvedVersion, resolution.version),
          eq(artifacts.integrity, resolution.integrity),
        )
      : eq(artifacts.gitResolvedCommit, resolution.commit),
  );
  return findOneRow(db, artifacts, filter) ?? undefined;
}

export function setPluginArtifactValidation(
  db: DbConnection,
  id: string,
  validation:
    | {
        contentHash: string;
        validatedAt: null;
        validationResult: "pending";
      }
    | {
        contentHash: string;
        validatedAt: number;
        validationResult: "valid";
      },
): boolean {
  return (
    updateManyRows(db, artifacts, eq(artifacts.id, id), {
      ...validation,
      updatedAt: Date.now(),
    }) > 0
  );
}

export function setPluginArtifactGitCheckoutRoot(
  db: DbConnection,
  id: string,
  checkoutRoot: string,
): boolean {
  return (
    updateManyRows(
      db,
      artifacts,
      allOf(
        eq(artifacts.id, id),
        eq(artifacts.sourceKind, "git"),
        isNull(artifacts.gitCheckoutRoot),
      ),
      { gitCheckoutRoot: checkoutRoot, updatedAt: Date.now() },
    ) > 0
  );
}

export function deletePluginArtifact(db: DbConnection, id: string): boolean {
  return db.transaction((tx) => {
    updateManyRows(tx, installedPlugins, eq(installedPlugins.activeArtifactId, id), {
      activeArtifactId: null,
      updatedAt: Date.now(),
    });
    return deleteWhere(tx, artifacts, eq(artifacts.id, id)) > 0;
  });
}
