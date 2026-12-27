import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  CLOUDROOM_COMMUNITY_PUBLISHER,
  PLUGIN_CATALOG_CATEGORIES as BUILTIN_DISCOVERY_CATEGORIES,
  rankPluginSearch,
  type PluginSearchTier,
} from "@cloudroom/domain";
import {
  deletePluginMarketplace,
  getPluginMarketplace,
  getPluginMarketplaceIcon,
  listInstalledPlugins,
  listInstalledPluginsFromMarketplace,
  listPluginMarketplaceIconMetadata,
  listPluginMarketplaces,
  recordPluginMarketplaceRefreshFailure,
  replacePluginMarketplaceIcons,
  setInstalledPluginDirectProvenance,
  upsertPluginMarketplace,
  type DbConnection,
  type PluginMarketplaceRow,
} from "@cloudroom/db";
import {
  CURATED_PLUGIN_MARKETPLACE_NAME,
  type InstalledPlugin,
  type PluginCatalogAuthor,
  type PluginCatalogCollection,
  type PluginCatalogInstallPlan,
  type PluginCatalogResolvedSource,
  type PluginCatalogSearchResult,
  type PluginCatalogStatus,
  type PluginMarketplace,
  type PluginMarketplaceRefreshResult,
} from "@cloudroom/server-contract";
import { brandingAssetHash } from "../plugins/app-bundle.js";
import {
  builtinPluginSource,
  listBundledPluginRegistrations,
  type BundledPluginRegistration,
} from "../plugins/builtin-registry.js";
import {
  readPluginManifest,
  type PluginManifest,
} from "../plugins/manifest.js";
import type { PluginService } from "../plugins/plugin-service.js";
import { evaluateCompatibility } from "../plugins/update-resolver.js";
import { fetchMarketplaceIcons } from "./marketplace-icons.js";
import {
  fetchMarketplaceStats,
  installCountsFromStatsJson,
} from "./marketplace-stats.js";
import {
  marketplaceErrorMessage,
  publicMarketplaceFetch,
  type MarketplaceFetch,
} from "./marketplace-http.js";
import {
  BUNDLED_MARKETPLACE_NAME,
  CLOUDROOM_MARKETPLACE_V2_URL,
  LEGACY_CLOUDROOM_MARKETPLACE_V2_URL,
  catalogEntryMetadata,
  entryIconName,
  entryIconTinted,
  entryMinPluginSdk,
  entryRepositoryUrl,
  entryOverview,
  entrySourceDisplay,
  curatedMarketplaceManifestUrls,
  isBundledMarketplaceEntry,
  marketplaceCollections,
  marketplaceEntryCollections,
  marketplaceRowIconBase,
  parseMarketplaceManifestJson,
  parseStoredMarketplaceManifest,
  resolvedEntrySource,
  type MarketplaceEntry,
  type MarketplaceManifest,
} from "./marketplace-manifest.js";
import {
  marketplaceSourceColumns,
  marketplaceSourceDisplay,
  marketplaceSourceFromRow,
  materializeMarketplace,
  parseMarketplaceSource,
} from "./marketplace-source.js";
import { BUNDLED_CURATED_MARKETPLACE } from "./curated-marketplace.js";
import { loadBundledMarketplace } from "./bundled-marketplace.js";
import {
  hostedPublisherLabel,
  marketplacePublisherLabel,
} from "./marketplace-publishers.js";
import { createKeyedLock } from "../lib/async-deduper.js";

const MARKETPLACE_REFRESH_INTERVAL_MS = 2 * 60 * 60 * 1_000;
const BUNDLED_ICON_CONTENT_TYPE = "image/svg+xml";
const ADD_LOCK_KEY = "\0add";

const CATEGORY_ORDER = new Map<string, number>(
  BUILTIN_DISCOVERY_CATEGORIES.map((category, index) => [
    category.displayName,
    index,
  ]),
);

interface PluginCatalogIcon {
  bytes: Buffer;
  contentType: string;
  hash: string;
}

export interface PluginCatalogEntrySelector {
  entryId: string;
  marketplace?: string;
}

interface PluginCatalogInstallInput extends PluginCatalogEntrySelector {
  confirmedSource?: PluginCatalogResolvedSource;
}

export interface PluginCatalogService {
  status(): PluginCatalogStatus;
  refreshMarketplaces(args?: {
    name?: string;
    attemptedAt?: number;
  }): Promise<PluginMarketplaceRefreshResult[]>;
  search(query: string): Promise<PluginCatalogSearchResult[]>;
  collections(): PluginCatalogCollection[];
  installPlan(
    selector: PluginCatalogEntrySelector,
  ): Promise<PluginCatalogInstallPlan>;
  install(input: PluginCatalogInstallInput): Promise<InstalledPlugin>;
  icon(
    marketplace: string,
    entryId: string,
  ): Promise<PluginCatalogIcon | undefined>;
  listMarketplaces(): PluginMarketplace[];
  addMarketplace(source: string): Promise<PluginMarketplace>;
  removeMarketplace(name: string): Promise<{ convertedPluginIds: string[] }>;
  startPeriodicRefresh(): void;
  stopPeriodicRefresh(): void;
}

type UpsertMarketplaceRow = Parameters<typeof upsertPluginMarketplace>[1];
type MarketplaceSource = ReturnType<typeof parseMarketplaceSource>;

type ResolvedCatalogEntry = {
  row: PluginMarketplaceRow;
  entry: MarketplaceEntry;
};

interface ReservedCollectionIndex {
  catalogsByMarketplace: ReadonlyMap<string, MarketplaceManifest>;
  collections: readonly PluginCatalogCollection[];
}

function saveMarketplace(
  db: Parameters<typeof upsertPluginMarketplace>[0],
  fields: Pick<
    UpsertMarketplaceRow,
    "name" | "sourceKind" | "manifestUrl" | "manifestJson"
  > &
    Partial<UpsertMarketplaceRow>,
): void {
  upsertPluginMarketplace(db, {
    name: fields.name,
    sourceKind: fields.sourceKind,
    manifestUrl: fields.manifestUrl,
    manifestJson: fields.manifestJson,
    sourceGitRef: fields.sourceGitRef ?? null,
    sourceGitCommit: fields.sourceGitCommit ?? null,
    statsJson: fields.statsJson ?? null,
    etag: fields.etag ?? null,
    lastModified: fields.lastModified ?? null,
    lastSuccessfulRefreshAt: fields.lastSuccessfulRefreshAt ?? null,
    lastAttemptedRefreshAt: fields.lastAttemptedRefreshAt ?? null,
    lastError: fields.lastError ?? null,
  });
}

function entryIconAssetUrl(
  marketplace: string,
  entryId: string,
  contentHash: string,
): string {
  return `/api/v1/plugin-catalog/icons/${encodeURIComponent(marketplace)}/${encodeURIComponent(entryId)}?h=${contentHash}`;
}

function entryMatchesSelector(
  entry: MarketplaceEntry,
  entryId: string,
): boolean {
  return (
    entry.id === entryId ||
    (isBundledMarketplaceEntry(entry) &&
      entry.source.bundled.plugin === entryId)
  );
}

export function createPluginCatalogService(deps: {
  db: DbConnection;
  appVersion: string;
  marketplaceUrl: string;
  dataDir: string;
  plugins: Pick<
    PluginService,
    | "installOfficialPlugin"
    | "installCatalogPlugin"
    | "resolveCatalogNpmSource"
    | "resolveCatalogGitSource"
  >;
  bundledPlugins?: readonly BundledPluginRegistration[];
  fetch?: MarketplaceFetch;
  notifyCatalogChanged?: () => void;
  warn?: (message: string) => void;
}): PluginCatalogService {
  const bundledPlugins =
    deps.bundledPlugins ?? listBundledPluginRegistrations();
  const bundledByName = new Map(
    bundledPlugins.map((plugin) => [plugin.name, plugin]),
  );
  const bundledIds = new Set(bundledPlugins.map((plugin) => plugin.pluginId));
  const curatedManifestUrls = curatedMarketplaceManifestUrls(
    deps.marketplaceUrl,
  );
  const fetchMarketplace = deps.fetch ?? publicMarketplaceFetch;
  const warnOption = deps.warn === undefined ? {} : { warn: deps.warn };
  const stagingDir = join(deps.dataDir, "marketplaces", "staging");
  let stagingReady: Promise<void> | null = null;

  function prepareMarketplaceStaging(): Promise<void> {
    if (stagingReady === null) {
      stagingReady = rm(stagingDir, { recursive: true, force: true })
        .then(() => mkdir(stagingDir, { recursive: true }))
        .then(() => undefined)
        .catch((error: unknown) => {
          stagingReady = null;
          throw error;
        });
    }
    return stagingReady;
  }

  seedBundledMarketplace(Date.now());
  seedCuratedMarketplace();
  let reservedCollections = buildReservedCollectionIndex();

  const withLock = createKeyedLock<string>();
  let cancelPeriodic: (() => void) | null = null;
  let periodicStopped = true;
  let periodicEpoch = 0;

  function seedBundledMarketplace(refreshedAt: number): void {
    const bundled = loadBundledMarketplace(bundledPlugins);
    saveMarketplace(deps.db, {
      name: BUNDLED_MARKETPLACE_NAME,
      sourceKind: "path",
      manifestUrl: bundled.directory,
      manifestJson: bundled.manifestJson,
      lastSuccessfulRefreshAt: refreshedAt,
      lastAttemptedRefreshAt: refreshedAt,
    });
  }

  function seedCuratedMarketplace(): void {
    const existing = getPluginMarketplace(
      deps.db,
      CURATED_PLUGIN_MARKETPLACE_NAME,
    );
    const isCurrentSource =
      existing?.sourceKind === "https" &&
      existing.manifestUrl === curatedManifestUrls.primary;
    const isMigratedSource =
      existing?.sourceKind === "https" &&
      ((curatedManifestUrls.fallback !== null &&
        existing.manifestUrl === curatedManifestUrls.fallback) ||
        (curatedManifestUrls.primary === CLOUDROOM_MARKETPLACE_V2_URL &&
          existing.manifestUrl === LEGACY_CLOUDROOM_MARKETPLACE_V2_URL));
    if (existing !== undefined && (isCurrentSource || isMigratedSource)) {
      try {
        parseMarketplaceManifestJson(
          existing.manifestJson,
          "stored marketplace catalog",
          deps.warn,
        );
        if (isMigratedSource) {
          saveMarketplace(deps.db, {
            name: CURATED_PLUGIN_MARKETPLACE_NAME,
            sourceKind: "https",
            manifestUrl: curatedManifestUrls.primary,
            manifestJson: existing.manifestJson,
            statsJson: existing.statsJson,
            lastSuccessfulRefreshAt: existing.lastSuccessfulRefreshAt,
            lastAttemptedRefreshAt: existing.lastAttemptedRefreshAt,
            lastError: existing.lastError,
          });
        }
        return;
      } catch (error) {
        deps.warn?.(
          `stored ${CURATED_PLUGIN_MARKETPLACE_NAME} catalog was rejected; using the bundled snapshot: ${marketplaceErrorMessage(error)}`,
        );
      }
    }
    saveMarketplace(deps.db, {
      name: CURATED_PLUGIN_MARKETPLACE_NAME,
      sourceKind: "https",
      manifestUrl: curatedManifestUrls.primary,
      manifestJson: JSON.stringify(BUNDLED_CURATED_MARKETPLACE),
      statsJson: existing?.statsJson ?? null,
      lastAttemptedRefreshAt: existing?.lastAttemptedRefreshAt ?? null,
    });
  }

  function requireRow(name: string): PluginMarketplaceRow {
    const row = getPluginMarketplace(deps.db, name);
    if (row === undefined) throw new Error(`unknown marketplace "${name}"`);
    return row;
  }

  function catalogOf(row: PluginMarketplaceRow): MarketplaceManifest | null {
    try {
      return parseStoredMarketplaceManifest(row, deps.warn);
    } catch (error) {
      deps.warn?.(marketplaceErrorMessage(error));
      return null;
    }
  }

  function findEntry(
    row: PluginMarketplaceRow,
    entryId: string,
  ): MarketplaceEntry | undefined {
    return catalogOf(row)?.plugins.find((candidate) =>
      entryMatchesSelector(candidate, entryId),
    );
  }

  function orderedMarketplaces(): PluginMarketplaceRow[] {
    return listPluginMarketplaces(deps.db).sort((left, right) => {
      const rankDifference =
        marketplaceRank(left.name) - marketplaceRank(right.name);
      return rankDifference || left.name.localeCompare(right.name);
    });
  }

  function marketplaceView(row: PluginMarketplaceRow): PluginMarketplace {
    const catalog = catalogOf(row);
    return {
      name: row.name,
      displayName: marketplacePublisherLabel({
        marketplaceName: row.name,
        displayName: catalog?.displayName ?? row.name,
      }),
      description: catalog?.description ?? null,
      official: isReservedMarketplace(row.name),
      sourceKind: row.sourceKind,
      source: marketplaceSourceDisplay(marketplaceSourceFromRow(row)),
      resolvedCommit: row.sourceGitCommit,
      entryCount: catalog?.plugins.length ?? 0,
      lastRefreshAt: row.lastSuccessfulRefreshAt,
      lastAttemptAt: row.lastAttemptedRefreshAt,
      lastError: row.lastError,
    };
  }

  function buildReservedCollectionIndex(
    overrides?: ReadonlyMap<string, MarketplaceManifest>,
  ): ReservedCollectionIndex {
    const catalogsByMarketplace = new Map<string, MarketplaceManifest>();
    const collections: PluginCatalogCollection[] = [];
    const marketplacesByExposedId = new Map<string, string>();
    for (const row of orderedMarketplaces()) {
      if (!isReservedMarketplace(row.name)) continue;
      const catalog = overrides?.get(row.name) ?? catalogOf(row);
      if (catalog === null) continue;
      catalogsByMarketplace.set(row.name, catalog);
      for (const collection of marketplaceCollections(catalog)) {
        const existingMarketplace = marketplacesByExposedId.get(collection.id);
        if (existingMarketplace !== undefined) {
          throw new Error(
            `duplicate reserved marketplace collection id "${collection.id}" in "${existingMarketplace}" and "${row.name}"`,
          );
        }
        marketplacesByExposedId.set(collection.id, row.name);
        collections.push(collection);
      }
    }
    return { catalogsByMarketplace, collections };
  }

  function compatibilityProblem(ranges: {
    sdkRange: string | undefined;
  }): string | null {
    const compatibility = evaluateCompatibility({
      sdkRange: ranges.sdkRange,
      appVersion: deps.appVersion,
    });
    return compatibility.effective.length === 0
      ? null
      : compatibility.effective.map((problem) => problem.message).join("; ");
  }

  function entryManifest(
    entry: BundledPluginRegistration,
  ): Promise<PluginManifest | null> {
    return readPluginManifest(entry.rootDir).catch((error: unknown) => {
      deps.warn?.(
        `official plugin ${entry.name} is unavailable: ${marketplaceErrorMessage(error)}`,
      );
      return null;
    });
  }

  async function requireBundledManifest(
    bundled: BundledPluginRegistration,
  ): Promise<{ manifest: PluginManifest; problem: string | null }> {
    const manifest = await entryManifest(bundled);
    if (manifest === null) {
      throw new Error(
        `official plugin "${bundled.name}" is unavailable in this build`,
      );
    }
    return {
      manifest,
      problem: compatibilityProblem({
        sdkRange: manifest.pluginSdkRange,
      }),
    };
  }

  async function bundledIcon(
    manifest: PluginManifest,
  ): Promise<{ bytes: Buffer; hash: string } | null> {
    const path = manifest.branding.compactIconPath;
    if (path === undefined) return null;
    try {
      const bytes = await readFile(path);
      return { bytes, hash: brandingAssetHash(bytes) };
    } catch (error: unknown) {
      deps.warn?.(
        `bundled plugin ${manifest.id} icon is unreadable: ${marketplaceErrorMessage(error)}`,
      );
      return null;
    }
  }

  function bundledRegistration(
    entry: MarketplaceEntry,
  ): BundledPluginRegistration | undefined {
    return isBundledMarketplaceEntry(entry)
      ? bundledByName.get(entry.source.bundled.plugin)
      : undefined;
  }

  function rejectBundledIdCollisions(catalog: MarketplaceManifest): {
    catalog: MarketplaceManifest;
    error: string | null;
  } {
    const colliding = catalog.plugins.filter((entry) =>
      bundledIds.has(entry.id),
    );
    if (colliding.length === 0) return { catalog, error: null };
    const ids = colliding.map((entry) => entry.id).join(", ");
    // Filtering preserves the manifest's V1/V2 entry variant without deep-cloning.
    const filteredCatalog = {
      ...catalog,
      plugins: catalog.plugins.filter((entry) => !bundledIds.has(entry.id)),
    } as MarketplaceManifest;
    return {
      catalog: filteredCatalog,
      error: `dropped ${colliding.length} catalog ${colliding.length === 1 ? "entry" : "entries"} whose id matches a bundled plugin: ${ids}`,
    };
  }

  async function materializeFromSource(
    source: MarketplaceSource,
    cached: Parameters<typeof materializeMarketplace>[0]["cached"],
    fallbackManifestUrl?: string,
  ) {
    if (source.kind === "git") await prepareMarketplaceStaging();
    return materializeMarketplace({
      source,
      cached,
      stagingDir,
      fetch: fetchMarketplace,
      ...warnOption,
      ...(fallbackManifestUrl === undefined ? {} : { fallbackManifestUrl }),
    });
  }

  function commitMarketplaceSnapshot(
    row: Pick<
      UpsertMarketplaceRow,
      "name" | "sourceKind" | "manifestUrl" | "manifestJson"
    > &
      Partial<UpsertMarketplaceRow>,
    icons: Parameters<typeof replacePluginMarketplaceIcons>[2],
  ): void {
    deps.db.transaction((tx) => {
      saveMarketplace(tx, row);
      replacePluginMarketplaceIcons(tx, row.name, icons);
    });
  }

  async function refreshedStatsJson(
    row: PluginMarketplaceRow,
  ): Promise<string | null> {
    if (
      row.name !== CURATED_PLUGIN_MARKETPLACE_NAME ||
      row.sourceKind !== "https"
    ) {
      return null;
    }
    try {
      const stats = await fetchMarketplaceStats({
        manifestUrl: curatedManifestUrls.fallback ?? row.manifestUrl,
        fetch: fetchMarketplace,
      });
      return stats === null ? null : JSON.stringify(stats);
    } catch (error) {
      deps.warn?.(
        `${row.name} install counts were not refreshed: ${marketplaceErrorMessage(error)}`,
      );
      return row.statsJson;
    }
  }

  async function performRefresh(
    row: PluginMarketplaceRow,
    attemptedAt: number,
  ): Promise<void> {
    if (row.name === BUNDLED_MARKETPLACE_NAME) {
      seedBundledMarketplace(attemptedAt);
      reservedCollections = buildReservedCollectionIndex();
      deps.notifyCatalogChanged?.();
      return;
    }
    const source = marketplaceSourceFromRow(row);
    const fallbackUrl =
      row.name === CURATED_PLUGIN_MARKETPLACE_NAME &&
      row.sourceKind === "https" &&
      curatedManifestUrls.fallback !== null
        ? curatedManifestUrls.fallback
        : undefined;
    const materialized = await materializeFromSource(
      source,
      {
        manifestJson: row.manifestJson,
        etag: row.etag,
        lastModified: row.lastModified,
      },
      fallbackUrl,
    );
    try {
      if (materialized.catalog.name !== row.name) {
        throw new Error(
          `invalid marketplace manifest: expected name "${row.name}", got ${JSON.stringify(materialized.catalog.name)}`,
        );
      }
      const { catalog, error: collisionError } = rejectBundledIdCollisions(
        materialized.catalog,
      );
      const nextReservedCollections = isReservedMarketplace(row.name)
        ? buildReservedCollectionIndex(new Map([[row.name, catalog]]))
        : null;
      if (collisionError !== null) {
        deps.warn?.(`marketplace ${row.name} refresh ${collisionError}`);
      }
      const icons = await fetchMarketplaceIcons({
        db: deps.db,
        marketplaceName: row.name,
        base: materialized.iconBase,
        entries: catalog.plugins,
        onlyMissing: materialized.unchanged,
        fetch: fetchMarketplace,
        ...warnOption,
      });
      const statsJson = await refreshedStatsJson(row);
      commitMarketplaceSnapshot(
        {
          name: row.name,
          ...marketplaceSourceColumns(source),
          sourceGitCommit: materialized.commit,
          manifestJson:
            collisionError === null
              ? materialized.manifestJson
              : JSON.stringify(catalog),
          statsJson,
          etag: materialized.etag,
          lastModified: materialized.lastModified,
          lastSuccessfulRefreshAt: attemptedAt,
          lastAttemptedRefreshAt: attemptedAt,
          lastError: collisionError,
        },
        icons,
      );
      if (nextReservedCollections !== null) {
        reservedCollections = nextReservedCollections;
      }
      deps.notifyCatalogChanged?.();
    } finally {
      await materialized.dispose();
    }
  }

  async function refreshOne(
    name: string,
    attemptedAt: number,
  ): Promise<PluginMarketplaceRefreshResult> {
    return withLock(name, async () => {
      const row = requireRow(name);
      try {
        await performRefresh(row, attemptedAt);
        return {
          name,
          ok: true,
          error: null,
          marketplace: marketplaceView(requireRow(name)),
        };
      } catch (error) {
        const message = marketplaceErrorMessage(error);
        recordPluginMarketplaceRefreshFailure(
          deps.db,
          name,
          attemptedAt,
          message,
        );
        return {
          name,
          ok: false,
          error: message,
          marketplace: marketplaceView(requireRow(name)),
        };
      }
    });
  }

  async function refreshMarketplaces(args?: {
    name?: string;
    attemptedAt?: number;
  }): Promise<PluginMarketplaceRefreshResult[]> {
    const attemptedAt = args?.attemptedAt ?? Date.now();
    if (args?.name !== undefined) {
      requireRow(args.name);
      return [await refreshOne(args.name, attemptedAt)];
    }
    const results: PluginMarketplaceRefreshResult[] = [];
    for (const row of orderedMarketplaces()) {
      results.push(await refreshOne(row.name, attemptedAt));
    }
    return results;
  }

  function scheduleNextPeriodicRefresh(epoch: number): void {
    if (periodicStopped || epoch !== periodicEpoch) return;
    cancelPeriodic?.();
    const lastAttempt = requireRow(
      CURATED_PLUGIN_MARKETPLACE_NAME,
    ).lastAttemptedRefreshAt;
    const delay =
      lastAttempt === null
        ? 0
        : Math.max(
            0,
            MARKETPLACE_REFRESH_INTERVAL_MS -
              Math.max(0, Date.now() - lastAttempt),
          );
    const timer = setTimeout(() => runPeriodicRefresh(epoch), delay);
    timer.unref();
    cancelPeriodic = () => clearTimeout(timer);
  }

  function runPeriodicRefresh(epoch: number): void {
    if (periodicStopped || epoch !== periodicEpoch) return;
    cancelPeriodic = null;
    void refreshMarketplaces()
      .then((results) => {
        for (const result of results) {
          if (result.ok) continue;
          deps.warn?.(
            `periodic ${result.name} catalog refresh failed: ${result.error ?? "unknown error"}`,
          );
        }
      })
      .catch((error: unknown) => {
        deps.warn?.(
          `periodic catalog refresh failed: ${marketplaceErrorMessage(error)}`,
        );
      })
      .finally(() => scheduleNextPeriodicRefresh(epoch));
  }

  function resolveEntry(
    selector: PluginCatalogEntrySelector,
  ): ResolvedCatalogEntry {
    const { entryId } = selector;
    if (selector.marketplace !== undefined) {
      const row = requireRow(selector.marketplace);
      const entry = findEntry(row, entryId);
      if (entry !== undefined) return { row, entry };
      throw new Error(
        `unknown marketplace entry "${entryId}@${selector.marketplace}"`,
      );
    }
    const matches = orderedMarketplaces().flatMap((row) => {
      const entry = findEntry(row, entryId);
      return entry === undefined ? [] : [{ row, entry }];
    });
    if (matches.length > 1) {
      const choices = matches
        .map((match) => `${entryId}@${match.row.name}`)
        .join(", ");
      throw new Error(
        `"${entryId}" is listed by several marketplaces; install one of: ${choices}`,
      );
    }
    const only = matches[0];
    if (only !== undefined) return only;
    throw new Error(`unknown plugin catalog entry "${entryId}"`);
  }

  // The install's own resolver, so the commit a person confirms is the one installed: a range lands on its newest
  // release that runs on this Cloudroom, not just its newest tag.
  async function resolveGitEntrySource(
    row: PluginMarketplaceRow,
    entry: MarketplaceEntry,
    git: Extract<MarketplaceEntry["source"], { git: unknown }>["git"],
  ): Promise<PluginCatalogResolvedSource> {
    const base = gitSourceView(git);
    const { source, selection } = resolvedEntrySource(entry);
    try {
      const resolved = await deps.plugins.resolveCatalogGitSource({
        marketplace: row.name,
        entryId: entry.id,
        pluginId: entry.id,
        source,
        selection,
      });
      return resolved.outcome === "resolved"
        ? {
            ...base,
            ...(resolved.tag === undefined
              ? {}
              : { resolvedTag: resolved.tag }),
            resolvedCommit: resolved.commit,
          }
        : { ...base, unresolvedReason: resolved.detail };
    } catch (error) {
      return { ...base, unresolvedReason: marketplaceErrorMessage(error) };
    }
  }

  async function resolveNpmEntrySource(
    npm: Extract<MarketplaceEntry["source"], { npm: unknown }>["npm"],
  ): Promise<PluginCatalogResolvedSource> {
    const base = npmSourceView(npm);
    try {
      const resolved = await deps.plugins.resolveCatalogNpmSource({
        packageName: npm.package,
        ...(npm.registry === undefined ? {} : { registry: npm.registry }),
        requestedSpec: npm.range ?? npm.tag ?? "",
        specKind:
          npm.range !== undefined
            ? "range"
            : npm.tag !== undefined
              ? "tag"
              : "default",
      });
      if (resolved.outcome === "unavailable") {
        return { ...base, unresolvedReason: resolved.detail };
      }
      return {
        ...base,
        resolvedVersion: resolved.version,
        ...(resolved.integrity.length === 0
          ? {}
          : { resolvedIntegrity: resolved.integrity }),
      };
    } catch (error) {
      return { ...base, unresolvedReason: marketplaceErrorMessage(error) };
    }
  }

  async function resolvedEntrySourceView(
    row: PluginMarketplaceRow,
    entry: MarketplaceEntry,
  ): Promise<PluginCatalogResolvedSource> {
    if ("bundled" in entry.source) {
      throw new Error("a bundled marketplace entry has no remote source");
    }
    if ("npm" in entry.source) return resolveNpmEntrySource(entry.source.npm);
    return resolveGitEntrySource(row, entry, entry.source.git);
  }

  type ConfirmedEntryBinding =
    | { kind: "git"; commit: string }
    | { kind: "npm"; version: string; integrity: string | undefined };

  async function installMarketplaceEntry(
    row: PluginMarketplaceRow,
    entry: MarketplaceEntry,
    binding: ConfirmedEntryBinding,
  ): Promise<InstalledPlugin> {
    if (isBundledMarketplaceEntry(entry)) {
      throw new Error("a bundled marketplace entry must install from disk");
    }
    const resolved = resolvedEntrySource(entry);
    return deps.plugins.installCatalogPlugin({
      marketplace: row.name,
      entryId: entry.id,
      pluginId: entry.id,
      source: resolved.source,
      selection: resolved.selection,
      ...(resolved.npmRegistry === undefined
        ? {}
        : { npmRegistry: resolved.npmRegistry }),
      ...(binding.kind === "git" ? { expectedGitCommit: binding.commit } : {}),
      ...(binding.kind === "npm"
        ? {
            expectedNpmVersion: binding.version,
            ...(binding.integrity === undefined
              ? {}
              : { expectedNpmIntegrity: binding.integrity }),
          }
        : {}),
    });
  }

  // Cloudroom reviews no marketplace listing, its own catalog included (crawled from GitHub with no review step), so
  // every listed install is bound to the exact commit or version a person confirmed.
  async function confirmedListedSource(args: {
    row: PluginMarketplaceRow;
    entry: MarketplaceEntry;
    confirmed: PluginCatalogResolvedSource | undefined;
  }): Promise<ConfirmedEntryBinding> {
    if (args.confirmed === undefined) {
      throw new Error(
        "install refused: confirm the listed source first; its install plan names the exact commit or version",
      );
    }
    const current = await resolvedEntrySourceView(args.row, args.entry);
    if (!isDeepStrictEqual(current, args.confirmed)) {
      throw new Error(
        "install refused: the marketplace source changed after confirmation; review it again",
      );
    }
    if (current.kind === "npm") {
      if (current.resolvedVersion === undefined) {
        throw new Error(
          `install refused: the npm source could not be resolved (${current.unresolvedReason ?? "no version"})`,
        );
      }
      return {
        kind: "npm",
        version: current.resolvedVersion,
        integrity: current.resolvedIntegrity,
      };
    }
    if (current.resolvedCommit === undefined) {
      throw new Error(
        `install refused: the git source could not be resolved (${current.unresolvedReason ?? "no commit"})`,
      );
    }
    return { kind: "git", commit: current.resolvedCommit };
  }

  return {
    status() {
      const marketplaceEntryCount = orderedMarketplaces().reduce(
        (total, row) => total + (catalogOf(row)?.plugins.length ?? 0),
        0,
      );
      const includedCatalogCount = bundledPlugins.filter(
        (plugin) => plugin.autoInstall && plugin.official !== false,
      ).length;
      return {
        pluginCount: marketplaceEntryCount,
        includedPluginCount: includedCatalogCount,
        optionalPluginCount: marketplaceEntryCount - includedCatalogCount,
      };
    },

    refreshMarketplaces,

    async icon(marketplace, entryId) {
      const row = getPluginMarketplaceIcon(deps.db, marketplace, entryId);
      if (row !== undefined) {
        return {
          bytes: row.bytes,
          contentType: row.contentType,
          hash: row.contentHash,
        };
      }
      if (marketplace !== BUNDLED_MARKETPLACE_NAME) return undefined;
      const entry = findEntry(requireRow(BUNDLED_MARKETPLACE_NAME), entryId);
      const bundled =
        entry === undefined ? undefined : bundledRegistration(entry);
      if (bundled === undefined) return undefined;
      const manifest = await entryManifest(bundled);
      const icon = manifest === null ? null : await bundledIcon(manifest);
      return icon === null
        ? undefined
        : {
            bytes: icon.bytes,
            contentType: BUNDLED_ICON_CONTENT_TYPE,
            hash: icon.hash,
          };
    },

    listMarketplaces() {
      return orderedMarketplaces().map(marketplaceView);
    },

    collections() {
      return [...reservedCollections.collections];
    },

    async addMarketplace(rawSource) {
      return withLock(ADD_LOCK_KEY, async () => {
        const source = parseMarketplaceSource(rawSource);
        const materialized = await materializeFromSource(source, null);
        try {
          const name = materialized.catalog.name;
          if (isReservedMarketplace(name)) {
            throw new Error(
              `marketplace name "${name}" is reserved for a marketplace that ships with Cloudroom`,
            );
          }
          if (getPluginMarketplace(deps.db, name) !== undefined) {
            throw new Error(`marketplace "${name}" is already added`);
          }
          const icons = await fetchMarketplaceIcons({
            db: deps.db,
            marketplaceName: name,
            base: materialized.iconBase,
            entries: materialized.catalog.plugins,
            onlyMissing: false,
            fetch: fetchMarketplace,
            ...warnOption,
          });
          const addedAt = Date.now();
          commitMarketplaceSnapshot(
            {
              name,
              ...marketplaceSourceColumns(source),
              sourceGitCommit: materialized.commit,
              manifestJson: materialized.manifestJson,
              etag: materialized.etag,
              lastModified: materialized.lastModified,
              lastSuccessfulRefreshAt: addedAt,
              lastAttemptedRefreshAt: addedAt,
            },
            icons,
          );
          deps.notifyCatalogChanged?.();
          return marketplaceView(requireRow(name));
        } finally {
          await materialized.dispose();
        }
      });
    },

    async removeMarketplace(name) {
      return withLock(name, async () => {
        if (isReservedMarketplace(name)) {
          throw new Error(`marketplace "${name}" cannot be removed`);
        }
        requireRow(name);
        const convertedPluginIds = deps.db.transaction((tx) => {
          const converted: string[] = [];
          for (const plugin of listInstalledPluginsFromMarketplace(tx, name)) {
            if (!setInstalledPluginDirectProvenance(tx, plugin.id)) {
              throw new Error(
                `plugin "${plugin.id}" disappeared during marketplace removal`,
              );
            }
            converted.push(plugin.id);
          }
          deletePluginMarketplace(tx, name);
          return converted;
        });
        deps.notifyCatalogChanged?.();
        return { convertedPluginIds };
      });
    },

    async search(rawQuery) {
      const query = rawQuery.trim();
      const collectionIndex = reservedCollections;
      const curatedRow = getPluginMarketplace(
        deps.db,
        CURATED_PLUGIN_MARKETPLACE_NAME,
      );
      const curatedInstalls = installCountsFromStatsJson(
        curatedRow?.statsJson ?? null,
        (message) => deps.warn?.(message),
      );
      const installedPluginIds = new Set<string>();
      const installedEntryIds = new Set<string>();
      for (const plugin of listInstalledPlugins(deps.db)) {
        installedPluginIds.add(plugin.id);
        if (
          plugin.catalogMarketplaceName !== null &&
          plugin.catalogEntryId !== null
        ) {
          installedEntryIds.add(
            catalogEntryKey(
              plugin.catalogMarketplaceName,
              plugin.catalogEntryId,
            ),
          );
        }
      }

      const catalogEntryPromises = orderedMarketplaces().flatMap(
        (row, marketplaceRankIndex) => {
          const reserved = isReservedMarketplace(row.name);
          const catalog = reserved
            ? (collectionIndex.catalogsByMarketplace.get(row.name) ?? null)
            : catalogOf(row);
          if (catalog === null) return [];
          const iconBase = marketplaceRowIconBase(row);
          const publisherLabel = marketplacePublisherLabel({
            marketplaceName: row.name,
            displayName: catalog.displayName,
          });
          const iconsByEntryId = new Map(
            listPluginMarketplaceIconMetadata(deps.db, row.name).map((icon) => [
              icon.entryId,
              icon,
            ]),
          );
          return catalog.plugins.map(async (entry) => {
            const bundled = bundledRegistration(entry);
            const manifest =
              bundled === undefined ? null : await entryManifest(bundled);
            if (bundled !== undefined && manifest === null) return null;

            const pluginId = bundled?.pluginId ?? entry.id;
            const entryId = bundled?.name ?? entry.id;
            let iconUrl: string | null = null;
            let iconTinted = false;
            if (bundled === undefined) {
              const icon = iconsByEntryId.get(entry.id);
              if (icon !== undefined) {
                iconUrl = entryIconAssetUrl(
                  row.name,
                  entry.id,
                  icon.contentHash,
                );
                iconTinted = entryIconTinted(icon.contentType);
              }
            } else if (manifest !== null) {
              const asset = await bundledIcon(manifest);
              if (asset !== null) {
                iconUrl = entryIconAssetUrl(row.name, entryId, asset.hash);
                iconTinted = true;
              }
            }

            const sdkRange =
              manifest?.pluginSdkRange ?? entryMinPluginSdk(entry);
            const compatibility =
              sdkRange === undefined
                ? null
                : compatibilityProblem({ sdkRange });
            const overview = entryOverview(entry, deps.warn);
            const tags = entry.tags ?? [];
            const result: PluginCatalogSearchResult = {
              entryId,
              pluginId,
              displayName: manifest?.name ?? entry.displayName,
              description: manifest?.description ?? entry.description,
              icon: manifest?.branding.icon ?? entryIconName(entry),
              iconUrl,
              iconTinted,
              ...catalogEntryMetadata({
                manifest: catalog,
                entry,
                base: iconBase,
              }),
              tags,
              ...(overview === undefined ? {} : { overview }),
              collections: reserved
                ? marketplaceEntryCollections(catalog, entry.id)
                : [],
              source: entrySourceDisplay(entry),
              repositoryUrl: entryRepositoryUrl(entry),
              marketplace: row.name,
              marketplaceDisplayName: hostedPublisherLabel(
                resolvedEntrySource(entry).npmRegistry,
                publisherLabel,
              ),
              publisherKey: row.name,
              publisherLabel: hostedPublisherLabel(
                resolvedEntrySource(entry).npmRegistry,
                publisherLabel,
              ),
              // Only plugins that ship inside Cloudroom count as reviewed, never a marketplace listing.
              official: bundled !== undefined,
              author: entryAuthor(entry),
              installed:
                installedEntryIds.has(catalogEntryKey(row.name, entryId)) ||
                installedPluginIds.has(pluginId),
              installs: reserved
                ? (curatedInstalls.get(pluginId) ?? null)
                : null,
              compatible: compatibility === null,
              incompatibleReason: compatibility,
            };
            return {
              pluginId,
              tags,
              marketplaceRank: marketplaceRankIndex,
              result,
            };
          });
        },
      );
      const catalogEntries = (await Promise.all(catalogEntryPromises)).filter(
        (entry) => entry !== null,
      );
      if (query.length > 0) {
        return rankPluginSearch(catalogEntries, query, ({ result, tags }) => ({
          title: result.displayName,
          pluginId: result.pluginId,
          entryId: result.entryId,
          description: result.description,
          tags,
          category: result.category,
          author: result.author?.name,
          publisherLabel: result.publisherLabel,
          tier: catalogResultTier(result),
          installs: result.installs,
        })).map(({ item }) => item.result);
      }
      return catalogEntries
        .sort((left, right) => {
          const marketplaceDifference =
            left.marketplaceRank - right.marketplaceRank;
          if (marketplaceDifference !== 0) return marketplaceDifference;
          const leftCategory = left.result.category ?? "";
          const rightCategory = right.result.category ?? "";
          const categoryDifference =
            (CATEGORY_ORDER.get(leftCategory) ?? CATEGORY_ORDER.size) -
            (CATEGORY_ORDER.get(rightCategory) ?? CATEGORY_ORDER.size);
          return (
            categoryDifference ||
            leftCategory.localeCompare(rightCategory) ||
            left.result.displayName.localeCompare(right.result.displayName)
          );
        })
        .map(({ result }) => result);
    },

    async installPlan(selector) {
      const resolved = resolveEntry(selector);
      const bundled = bundledRegistration(resolved.entry);
      if (bundled !== undefined) {
        const { manifest, problem } = await requireBundledManifest(bundled);
        return {
          kind: "bundled",
          entryId: bundled.name,
          pluginId: bundled.pluginId,
          displayName: manifest.name,
          source: builtinPluginSource(bundled.name),
          compatible: problem === null,
          incompatibleReason: problem,
        };
      }
      const { row, entry } = resolved;
      const sdkRange = entryMinPluginSdk(entry);
      const compatibility =
        sdkRange === undefined ? null : compatibilityProblem({ sdkRange });
      return {
        kind: "marketplace",
        entryId: entry.id,
        pluginId: entry.id,
        displayName: entry.displayName,
        marketplace: row.name,
        marketplaceDisplayName: hostedPublisherLabel(
          resolvedEntrySource(entry).npmRegistry,
          catalogOf(row)?.displayName ?? row.name,
        ),
        // Always false: only bundled plugins are reviewed. Clients send confirmedSource when it is false.
        official: false,
        author: entryAuthor(entry),
        source: resolvedEntrySource(entry).source,
        resolvedSource: await resolvedEntrySourceView(row, entry),
        compatible: compatibility === null,
        incompatibleReason: compatibility,
      };
    },

    async install(input) {
      const resolved = resolveEntry(input);
      return withLock(resolved.row.name, async () => {
        const current = resolveEntry({
          ...input,
          marketplace: resolved.row.name,
        });
        const bundled = bundledRegistration(current.entry);
        if (bundled !== undefined) {
          if (input.confirmedSource !== undefined) {
            throw new Error(
              "install refused: confirmedSource applies only to marketplace listings, not bundled plugins",
            );
          }
          const { problem } = await requireBundledManifest(bundled);
          if (problem !== null) throw new Error(`install refused: ${problem}`);
          return deps.plugins.installOfficialPlugin(bundled.name);
        }
        const binding = await confirmedListedSource({
          row: current.row,
          entry: current.entry,
          confirmed: input.confirmedSource,
        });
        return installMarketplaceEntry(current.row, current.entry, binding);
      });
    },

    startPeriodicRefresh() {
      if (!periodicStopped) return;
      periodicStopped = false;
      periodicEpoch += 1;
      runPeriodicRefresh(periodicEpoch);
    },

    stopPeriodicRefresh() {
      periodicStopped = true;
      periodicEpoch += 1;
      cancelPeriodic?.();
      cancelPeriodic = null;
    },
  };
}

function gitSourceView(
  git: Extract<MarketplaceEntry["source"], { git: unknown }>["git"],
): Extract<PluginCatalogResolvedSource, { kind: "git" }> {
  return {
    kind: "git",
    url: git.url,
    ...(git.subdir === undefined ? {} : { subdir: git.subdir }),
    ...("ref" in git
      ? { ref: git.ref }
      : {
          range: git.range,
          ...(git.tagPrefix === undefined ? {} : { tagPrefix: git.tagPrefix }),
        }),
  };
}

function npmSourceView(
  npm: Extract<MarketplaceEntry["source"], { npm: unknown }>["npm"],
): Extract<PluginCatalogResolvedSource, { kind: "npm" }> {
  return {
    kind: "npm",
    package: npm.package,
    ...(npm.range === undefined ? {} : { range: npm.range }),
    ...(npm.tag === undefined ? {} : { tag: npm.tag }),
    ...(npm.registry === undefined ? {} : { registry: npm.registry }),
  };
}

function catalogEntryKey(marketplace: string, entryId: string): string {
  return `${marketplace}\u0000${entryId}`;
}

function catalogResultTier(
  result: PluginCatalogSearchResult,
): PluginSearchTier {
  if (result.marketplace === BUNDLED_MARKETPLACE_NAME) return 0;
  if (result.publisherLabel === CLOUDROOM_COMMUNITY_PUBLISHER) return 1;
  return 2;
}

function isReservedMarketplace(name: string): boolean {
  return (
    name === BUNDLED_MARKETPLACE_NAME ||
    name === CURATED_PLUGIN_MARKETPLACE_NAME
  );
}

function marketplaceRank(name: string): number {
  if (name === BUNDLED_MARKETPLACE_NAME) return 0;
  if (name === CURATED_PLUGIN_MARKETPLACE_NAME) return 1;
  return 2;
}

function entryAuthor(entry: MarketplaceEntry): PluginCatalogAuthor {
  const url =
    entry.author.url ??
    (entry.author.github === undefined
      ? null
      : `https://github.com/${entry.author.github}`);
  return {
    name: entry.author.name,
    github: entry.author.github ?? null,
    url,
  };
}
