import { eq, isNull, sql } from "drizzle-orm";
import {
  stripGitUrlCredentials,
  stripTextGitUrlCredentials,
} from "@cloudroom/domain";
import type { DbConnection, DbQueryConnection } from "../connection.js";
import { installedPlugins, pluginArtifacts, pluginSettings } from "../schema.js";
import {
  allOf,
  deleteWhere,
  findOneRow,
  findProjectedMany,
  findProjectedOne,
  rowExists,
  updateManyRows,
  upsertRow,
} from "./table-ops.js";

export { stripTextGitUrlCredentials };

export type PluginProvenance =
  | { kind: "builtin" }
  | { kind: "direct" }
  | { kind: "catalog"; marketplace: string; entryId: string };

export type PluginGitSelector =
  | { kind: "ref"; ref: string; refKind: "branch" | "tag" | "commit" }
  | {
      kind: "range";
      range: string;
      tagPrefix: string;
      resolvedTag: string;
    };

export type PluginSourceIntent =
  | { kind: "path"; canonicalPath: string }
  | { kind: "builtin"; name: string }
  | {
      kind: "npm";
      packageName: string;
      registry: string;
      requestedSpec: string;
      specKind: "default" | "exact" | "tag" | "range";
    }
  | {
      kind: "git";
      url: string;
      subdirectory: string | null;
      selector: PluginGitSelector;
    };

export type PluginExactResolution =
  | { kind: "path" | "builtin" }
  | { kind: "npm"; version: string; integrity: string }
  | { kind: "git"; commit: string };

export type LegacyPluginExactResolution =
  | { kind: "path" | "builtin" }
  | { kind: "npm"; version: string; integrity: string | null }
  | { kind: "git"; commit: string | null };

export interface PluginUpdateState {
  lastCheckAt: number | null;
  availableCompatibleVersion: string | null;
  newestIncompatibleVersion: string | null;
  statusDetail: string | null;
}

export type InstalledPluginRow = typeof installedPlugins.$inferSelect;

export interface UpsertInstalledPluginInput {
  id: string;
  source: string;
  provenance: PluginProvenance;
  sourceIntent: PluginSourceIntent;
  exactResolution: PluginExactResolution;
  updateState: PluginUpdateState;
  activeArtifactId: string | null;
  rootDir: string;
  version: string;
  enabled: boolean;
}

export interface LegacyInstalledPluginRegistration {
  id: string;
  source: string;
  rootDir: string;
  version: string;
  enabled: boolean;
}

type LegacyPluginGitSourceIntent = {
  kind: "git";
  url: string;
  subdirectory: string | null;
  selector: {
    kind: "ref";
    ref: string;
    refKind: "branch" | "tag" | "commit" | null;
  };
};

type LegacyPluginSourceIntent =
  | Exclude<PluginSourceIntent, { kind: "git" }>
  | LegacyPluginGitSourceIntent;

export type NormalizeLegacyInstalledPluginInput = Omit<
  UpsertInstalledPluginInput,
  "exactResolution" | "sourceIntent"
> & {
  sourceIntent: LegacyPluginSourceIntent;
  exactResolution: LegacyPluginExactResolution;
};

const EMPTY_SOURCE_COLUMNS = {
  sourcePath: null as string | null,
  sourceBuiltinName: null as string | null,
  sourceNpmPackage: null as string | null,
  sourceNpmRegistry: null as string | null,
  sourceNpmRequestedSpec: null as string | null,
  sourceNpmSpecKind: null as "default" | "exact" | "tag" | "range" | null,
  sourceGitUrl: null as string | null,
  sourceGitSubdirectory: null as string | null,
  sourceGitRequestedRef: null as string | null,
  sourceGitRefKind: null as "branch" | "tag" | "commit" | null,
  sourceGitRange: null as string | null,
  sourceGitTagPrefix: null as string | null,
  sourceGitResolvedTag: null as string | null,
};

/** Strip embedded credentials from git URLs and `git:user:token@host/repo@ref` specifiers. */
export function stripPluginGitUrlCredentials(value: string): string {
  return stripGitUrlCredentials(value).replace(/^git:[^/?#\\]*@/iu, "git:");
}

function redactRowCredentials(row: InstalledPluginRow): InstalledPluginRow {
  return {
    ...row,
    source: stripPluginGitUrlCredentials(row.source),
    sourceGitUrl: row.sourceGitUrl
      ? stripPluginGitUrlCredentials(row.sourceGitUrl)
      : row.sourceGitUrl,
    updateStatusDetail: row.updateStatusDetail
      ? stripTextGitUrlCredentials(row.updateStatusDetail)
      : row.updateStatusDetail,
    lastFailureDetail: row.lastFailureDetail
      ? stripTextGitUrlCredentials(row.lastFailureDetail)
      : row.lastFailureDetail,
  };
}

function resolveJoinedPluginRow(joined: {
  artifactPath: string | null;
  plugin: InstalledPluginRow;
}): InstalledPluginRow {
  const rootDir =
    joined.plugin.activeArtifactId !== null && joined.artifactPath !== null
      ? joined.artifactPath
      : joined.plugin.rootDir;
  return redactRowCredentials({ ...joined.plugin, rootDir });
}

function selectActivePluginsWithArtifacts(db: DbConnection) {
  return db
    .select({
      plugin: installedPlugins,
      artifactPath: pluginArtifacts.path,
    })
    .from(installedPlugins)
    .leftJoin(
      pluginArtifacts,
      eq(installedPlugins.activeArtifactId, pluginArtifacts.id),
    );
}

function encodeSourceIntentColumns(
  sourceIntent: PluginSourceIntent | LegacyPluginSourceIntent,
) {
  const base = { ...EMPTY_SOURCE_COLUMNS };
  if (sourceIntent.kind === "path") {
    base.sourcePath = sourceIntent.canonicalPath;
  } else if (sourceIntent.kind === "builtin") {
    base.sourceBuiltinName = sourceIntent.name;
  } else if (sourceIntent.kind === "npm") {
    base.sourceNpmPackage = sourceIntent.packageName;
    base.sourceNpmRegistry = sourceIntent.registry;
    base.sourceNpmRequestedSpec = sourceIntent.requestedSpec;
    base.sourceNpmSpecKind = sourceIntent.specKind;
  } else {
    base.sourceGitUrl = sourceIntent.url;
    base.sourceGitSubdirectory = sourceIntent.subdirectory;
    if (sourceIntent.selector.kind === "ref") {
      base.sourceGitRequestedRef = sourceIntent.selector.ref;
      base.sourceGitRefKind = sourceIntent.selector.refKind;
    } else {
      base.sourceGitRange = sourceIntent.selector.range;
      base.sourceGitTagPrefix = sourceIntent.selector.tagPrefix;
      base.sourceGitResolvedTag = sourceIntent.selector.resolvedTag;
    }
  }
  return base;
}

function toNormalizedPluginColumns(
  input: UpsertInstalledPluginInput | NormalizeLegacyInstalledPluginInput,
) {
  const { sourceIntent, exactResolution, provenance, updateState } = input;
  if (sourceIntent.kind !== exactResolution.kind) {
    throw new Error(
      `plugin source intent and exact resolution kinds differ for ${input.id}`,
    );
  }
  return {
    provenance: provenance.kind,
    catalogEntryId: provenance.kind === "catalog" ? provenance.entryId : null,
    catalogMarketplaceName:
      provenance.kind === "catalog" ? provenance.marketplace : null,
    sourceKind: sourceIntent.kind,
    ...encodeSourceIntentColumns(sourceIntent),
    npmResolvedVersion:
      exactResolution.kind === "npm" ? exactResolution.version : null,
    npmIntegrity:
      exactResolution.kind === "npm" ? exactResolution.integrity : null,
    gitResolvedCommit:
      exactResolution.kind === "git" ? exactResolution.commit : null,
    lastUpdateCheckAt: updateState.lastCheckAt,
    availableCompatibleVersion: updateState.availableCompatibleVersion,
    newestIncompatibleVersion: updateState.newestIncompatibleVersion,
    updateStatusDetail: updateState.statusDetail,
    lastFailureVersion: null,
    lastFailureAt: null,
    lastFailureDetail: null,
    activeArtifactId: input.activeArtifactId,
    normalizationVersion: 1,
  } as const;
}

export function listInstalledPlugins(db: DbConnection): InstalledPluginRow[] {
  return selectActivePluginsWithArtifacts(db)
    .where(isNull(installedPlugins.removedAt))
    .all()
    .map(resolveJoinedPluginRow);
}

export function getInstalledPlugin(
  db: DbConnection,
  id: string,
): InstalledPluginRow | undefined {
  const row = selectActivePluginsWithArtifacts(db)
    .where(allOf(eq(installedPlugins.id, id), isNull(installedPlugins.removedAt)))
    .get();
  return row ? resolveJoinedPluginRow(row) : undefined;
}

export function getInstalledPluginRegistration(
  db: DbConnection,
  id: string,
): InstalledPluginRow | undefined {
  const row = findOneRow(db, installedPlugins, eq(installedPlugins.id, id));
  return row ? redactRowCredentials(row) : undefined;
}

export function listUnnormalizedPluginRegistrations(
  db: DbConnection,
): LegacyInstalledPluginRegistration[] {
  return findProjectedMany<LegacyInstalledPluginRegistration>(
    db,
    installedPlugins,
    {
      id: installedPlugins.id,
      source: installedPlugins.source,
      rootDir: installedPlugins.rootDir,
      version: installedPlugins.version,
      enabled: installedPlugins.enabled,
    },
    { where: eq(installedPlugins.normalizationVersion, 0) },
  ).map((row) => ({
    ...row,
    source: stripPluginGitUrlCredentials(row.source),
  }));
}

export function normalizeInstalledPluginRegistration(
  db: DbConnection,
  plugin: NormalizeLegacyInstalledPluginInput,
): boolean {
  return (
    updateManyRows(
      db,
      installedPlugins,
      allOf(
        eq(installedPlugins.id, plugin.id),
        eq(installedPlugins.normalizationVersion, 0),
      ),
      toNormalizedPluginColumns(plugin),
    ) > 0
  );
}

export function upsertInstalledPlugin(
  db: DbConnection,
  plugin: UpsertInstalledPluginInput,
): InstalledPluginRow {
  const now = Date.now();
  const normalized = toNormalizedPluginColumns(plugin);
  const shared = {
    source: plugin.source,
    rootDir: plugin.rootDir,
    version: plugin.version,
    enabled: plugin.enabled,
    ...normalized,
    removedAt: null,
    updatedAt: now,
  };

  upsertRow(db, installedPlugins, {
    target: installedPlugins.id,
    values: {
      id: plugin.id,
      ...shared,
      installedAt: now,
      changedAt: now,
    },
    set: {
      ...shared,
      installedAt: sql`CASE WHEN ${installedPlugins.removedAt} IS NULL THEN ${installedPlugins.installedAt} ELSE ${now} END`,
    },
  });

  const stored = getInstalledPlugin(db, plugin.id);
  if (!stored) {
    throw new Error(`plugin row missing after upsert: ${plugin.id}`);
  }
  return stored;
}

export function listInstalledPluginsFromMarketplace(
  db: DbQueryConnection,
  marketplaceName: string,
): { id: string }[] {
  return findProjectedMany<{ id: string }>(
    db,
    installedPlugins,
    { id: installedPlugins.id },
    {
      where: allOf(
        eq(installedPlugins.provenance, "catalog"),
        eq(installedPlugins.catalogMarketplaceName, marketplaceName),
        isNull(installedPlugins.removedAt),
      ),
    },
  );
}

export function setInstalledPluginDirectProvenance(
  db: DbQueryConnection,
  id: string,
): boolean {
  return (
    updateManyRows(
      db,
      installedPlugins,
      allOf(eq(installedPlugins.id, id), isNull(installedPlugins.removedAt)),
      {
        provenance: "direct",
        catalogEntryId: null,
        catalogMarketplaceName: null,
        updatedAt: Date.now(),
      },
    ) > 0
  );
}

export function setInstalledPluginEnabled(
  db: DbConnection,
  id: string,
  enabled: boolean,
): boolean {
  const now = Date.now();
  return (
    updateManyRows(db, installedPlugins, eq(installedPlugins.id, id), {
      enabled,
      updatedAt: now,
      changedAt: now,
    }) > 0
  );
}

export function markInstalledPluginChanged(db: DbConnection, id: string): void {
  updateManyRows(db, installedPlugins, eq(installedPlugins.id, id), {
    changedAt: Date.now(),
  });
}

export function setInstalledPluginUpdateState(
  db: DbConnection,
  id: string,
  state: PluginUpdateState,
): boolean {
  return (
    updateManyRows(
      db,
      installedPlugins,
      allOf(eq(installedPlugins.id, id), isNull(installedPlugins.removedAt)),
      {
        lastUpdateCheckAt: state.lastCheckAt,
        availableCompatibleVersion: state.availableCompatibleVersion,
        newestIncompatibleVersion: state.newestIncompatibleVersion,
        updateStatusDetail: state.statusDetail,
        updatedAt: Date.now(),
      },
    ) > 0
  );
}

export function setInstalledPluginLastFailure(
  db: DbConnection,
  id: string,
  failure: { version: string; detail: string; at: number },
): boolean {
  return (
    updateManyRows(
      db,
      installedPlugins,
      allOf(eq(installedPlugins.id, id), isNull(installedPlugins.removedAt)),
      {
        lastFailureVersion: failure.version,
        lastFailureAt: failure.at,
        lastFailureDetail: failure.detail,
        updatedAt: failure.at,
      },
    ) > 0
  );
}

export function setInstalledPluginSourceClassification(
  db: DbConnection,
  id: string,
  classification:
    | { kind: "npm"; specKind: "default" | "exact" | "tag" | "range" }
    | { kind: "git"; refKind: "branch" | "tag" | "commit" },
): boolean {
  const fieldPatch =
    classification.kind === "npm"
      ? { sourceNpmSpecKind: classification.specKind }
      : { sourceGitRefKind: classification.refKind };
  return (
    updateManyRows(
      db,
      installedPlugins,
      allOf(
        eq(installedPlugins.id, id),
        eq(installedPlugins.sourceKind, classification.kind),
        isNull(installedPlugins.removedAt),
      ),
      { ...fieldPatch, updatedAt: Date.now() },
    ) > 0
  );
}

export function renameBuiltinPlugin(
  db: DbConnection,
  args: { from: string; to: string; settingKeys?: Record<string, string> },
): boolean {
  const { from, to } = args;
  return db.transaction((tx) => {
    const sourceRow = findProjectedOne<{ source: string }>(
      tx,
      installedPlugins,
      { source: installedPlugins.source },
      eq(installedPlugins.id, from),
    );
    if (sourceRow?.source !== `builtin:${from}`) {
      return false;
    }
    if (rowExists(tx, installedPlugins, eq(installedPlugins.id, to))) {
      return false;
    }

    updateManyRows(tx, installedPlugins, eq(installedPlugins.id, from), {
      id: to,
      source: `builtin:${to}`,
      sourceBuiltinName: to,
    });
    deleteWhere(tx, pluginSettings, eq(pluginSettings.pluginId, to));
    updateManyRows(tx, pluginSettings, eq(pluginSettings.pluginId, from), {
      pluginId: to,
    });

    for (const [oldKey, newKey] of Object.entries(args.settingKeys ?? {})) {
      updateManyRows(
        tx,
        pluginSettings,
        allOf(
          eq(pluginSettings.pluginId, to),
          eq(pluginSettings.key, oldKey),
        ),
        { key: newKey },
      );
    }
    return true;
  });
}

export function deleteInstalledPlugin(db: DbConnection, id: string): boolean {
  return deleteWhere(db, installedPlugins, eq(installedPlugins.id, id)) > 0;
}

export function markInstalledPluginRemoved(
  db: DbConnection,
  id: string,
): boolean {
  const now = Date.now();
  return (
    updateManyRows(db, installedPlugins, eq(installedPlugins.id, id), {
      enabled: false,
      removedAt: now,
      updatedAt: now,
    }) > 0
  );
}
