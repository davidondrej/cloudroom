import * as Db from "@cloudroom/db";
import * as Domain from "@cloudroom/domain";
import {
  buildPluginApp,
  buildPluginHost,
  createPluginDevLoop,
} from "@cloudroom/plugin-build";
import type * as Sdk from "@cloudroom/plugin-sdk";
import * as HostPolicy from "@cloudroom/plugin-sdk/internal/host-policy";
import {
  deleteSecretFile,
  readOrCreateSecretFile,
} from "@cloudroom/secret-storage";
import {
  ROOT_PLUGIN_SOURCE_SELECTION,
  pluginUpdateCheckEntrySchema,
  type InstalledPlugin,
  type PluginCapabilitySummary,
  type PluginRpcDiscoveryQuery,
  type PluginSafeModeUpdateResponse,
  type PluginSourceSelection,
  type PluginUpdateCheckEntry,
  type PublishedPluginRpcMethod,
} from "@cloudroom/server-contract";
import type { Context } from "hono";
import { watch, type FSWatcher } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { ApiError } from "../../errors.js";
import { redactSecrets } from "../cloudroom/shares.js";
import { teleportBlocked } from "../cloudroom/store.js";
import { readPrimaryHostIdFromDataDir } from "../hosts/primary-host.js";
import * as Marketplace from "../plugin-catalog/marketplace-manifest.js";
import {
  marketplacePublisherLabel,
  pluginPublisherLabel,
} from "../plugin-catalog/marketplace-publishers.js";
import { invalidateCommandCatalog } from "../skills/skill-catalog.js";
import { readPluginThemeCodeTheme } from "../system/code-themes.js";
import {
  getLastThreadErrorMessage,
  getLastThreadOutput,
} from "../threads/thread-data.js";
import {
  buildTurnFailedEvent,
  describeFailedTurn,
  loadFailedTurn,
} from "../threads/turn-failed.js";
import type {
  PluginBrandingAssetSnapshot,
  PluginBrandingAssetVariant,
} from "./app-bundle.js";
import { getPluginBuildToolchain } from "./build-toolchain.js";
import {
  ALWAYS_ENABLED_PLUGIN_ERROR,
  listBundledPluginRegistrations,
  type BundledPluginRegistration,
} from "./builtin-registry.js";
import {
  npmInstallPrefix,
  parsePluginSource,
  recoverInterruptedGitPluginPromotion,
} from "./install-sources.js";
import {
  createManagedPluginArtifacts,
  type InstallContext,
  type RegisterInstalledArgs,
} from "./managed-plugin-artifacts.js";
import { readPluginManifest, type PluginManifest } from "./manifest.js";
import { createPluginActivation } from "./plugin-activation.js";
import type * as PluginApi from "./plugin-api.js";
import {
  syncPluginCommandsSkill,
  type PluginCliContribution,
} from "./plugin-commands-skill.js";
import type { PluginEnvironmentProviderBridge } from "./plugin-environment-provider-registry.js";
import {
  DEFAULT_PLUGIN_HOOK_TIMEOUT_MS,
  type PluginHookInvocation,
  type PluginHookProvider,
} from "./plugin-hook-registry.js";
import { readPluginLogTail } from "./plugin-log.js";
import type { PluginMachineProviderBridge } from "./plugin-machine-provider-registry.js";
import { createPluginRegistration } from "./plugin-registration.js";
import {
  createPluginRuntime,
  forgetMutableRoot,
  type PluginRuntime,
} from "./plugin-runtime.js";
import type { ServerAccessBridge } from "./plugin-server-access-registry.js";
import type * as Internal from "./plugin-service-internal.js";
import {
  PluginSettingsValidationError,
  buildPluginSettingsView,
  pluginSecretsDir,
  readPluginSettingsValues,
  writePluginSettingsUpdate,
  type PluginSettingsView,
} from "./plugin-settings.js";
import { cloudTurnsElsewhere } from "./plugin-thread-events.js";
import {
  nextCronRunAt,
  raceTimeout,
  settledWithin,
  TimeoutError,
} from "./plugin-time-box.js";
import { createPluginUpdates } from "./plugin-updates.js";
import { createPluginUsageTelemetry } from "./plugin-usage-telemetry.js";

export type {
  PluginAgentToolContribution,
  PluginMentionResolveResult,
  PluginServiceDeps,
  PluginThreadEventEmitter,
  PluginWireLookup,
} from "./plugin-service-internal.js";

export interface PluginSkillRootContribution {
  pluginId: string;
  rootPath: string;
}

export type PluginReloadOutcome =
  | { ok: true; plugins: InstalledPlugin[] }
  | { ok: false; error: string; plugins: InstalledPlugin[] };

export function dispatchPluginSourceWatchChange(
  handleChange: (relativePath: string) => void,
  filename: string | null,
): void {
  handleChange(filename === null || filename.length === 0 ? "." : filename);
}

interface BuiltinPluginSourceWatcher {
  close(): void;
  on(event: "close", listener: () => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
}

export function superviseBuiltinPluginSourceWatcher(args: {
  watcher: BuiltinPluginSourceWatcher;
  onClose: () => void;
  onError: (error: Error) => void;
}): void {
  args.watcher.on("close", args.onClose);
  args.watcher.on("error", (error) => {
    args.onError(error);
    args.watcher.close();
  });
}

const DEFAULT_INSTALL_HANDLER_TIMEOUT_MS = 30_000;
const DEFAULT_MENTION_SEARCH_TIMEOUT_MS = 2_000;
const DEFAULT_MENTION_RESOLVE_TIMEOUT_MS = 10_000;
const DEFAULT_PROVIDER_ENV_RESOLVE_TIMEOUT_MS = 5_000;
const STARTUP_PROVIDER_ENV_WAIT_MS = 30_000;
const DEFAULT_STABILIZATION_WINDOW_MS = 30_000;
const DEFAULT_ARTIFACT_RETENTION_MS = 7 * 24 * 60 * 60_000;
const SCHEDULE_SWEEP_BATCH_SIZE = 100;
const GENERIC_AGENT_TOOL_GLYPH = "Toolbox";
const HTTP_TOKEN_FILE = ".http-token";

type InstalledCatalogMetadata = Pick<
  InstalledPlugin,
  | "categoryId"
  | "category"
  | "screenshots"
  | "collections"
  | "publishedAt"
  | "updatedAt"
>;

interface ServiceContext {
  deps: Internal.PluginServiceDeps;
  bundledPlugins: readonly BundledPluginRegistration[];
  runtime: PluginRuntime;
  usage: ReturnType<typeof createPluginUsageTelemetry>;
  installHandlerTimeoutMs: number;
  mentionSearchTimeoutMs: number;
  mentionResolveTimeoutMs: number;
  providerEnvResolveTimeoutMs: number;
  builtinSourceWatchers: FSWatcher[];
  marketplaceManifestCache: Map<
    string,
    { manifestJson: string; manifest: Marketplace.MarketplaceManifest | null }
  >;
  lastNotifiedProviderRevision: number;
  heldTurnFailures: Map<string, string | null> | null;
  heldTurnFailuresSettled: Promise<void> | null;
  startupLoad: Promise<void> | null;
  startupDeadline: number;
  list: () => InstalledPlugin[];
  syncCliSkill: () => Promise<void>;
  notifyPluginsChanged: () => void;
}

class PluginRpcBoundaryError extends Error {
  constructor(readonly rpcError: Sdk.PluginRpcError) {
    super(rpcError.message);
    this.name = "PluginRpcBoundaryError";
  }
}

function throwRpcBoundaryError(error: Sdk.PluginRpcError): never {
  throw new PluginRpcBoundaryError(error);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function assetPayload(asset: PluginBrandingAssetSnapshot) {
  return {
    bytes: asset.bytes,
    contentType: asset.contentType,
    hash: asset.hash,
  };
}

export function compactPath(path: string): string {
  const home = homedir();
  return path === home
    ? "~"
    : path.startsWith(`${home}/`)
      ? `~/${path.slice(home.length + 1)}`
      : path;
}

function updateTrackingForRow(row: Db.InstalledPluginRow): string {
  return (row.sourceKind === "npm" && row.sourceNpmSpecKind !== "exact") ||
    (row.sourceKind === "git" &&
      (row.sourceGitRefKind === "branch" || row.sourceGitRange !== null))
    ? "tracks compatible"
    : "pinned";
}

function sourceDisplayForRow(row: Db.InstalledPluginRow): string {
  if (row.sourceKind === "path") {
    return `path · ${compactPath(row.sourcePath ?? row.rootDir)}`;
  }
  if (row.sourceKind === "builtin") return `builtin · ${row.id}`;
  if (row.sourceKind === "npm") {
    return `npm · ${row.sourceNpmPackage ?? row.id} · ${updateTrackingForRow(row)}`;
  }
  const range = row.sourceGitRange === null ? "" : ` · ${row.sourceGitRange}`;
  return `git · ${row.sourceGitUrl ?? row.source}${range} · ${updateTrackingForRow(row)}`;
}

function updateStateForRow(
  row: Db.InstalledPluginRow,
): InstalledPlugin["updateState"] {
  let persisted: PluginUpdateCheckEntry | undefined;
  if (row.updateStatusDetail !== null) {
    try {
      const parsed = pluginUpdateCheckEntrySchema.safeParse(
        JSON.parse(row.updateStatusDetail),
      );
      if (parsed.success && parsed.data.id === row.id) persisted = parsed.data;
    } catch {}
  }
  const failure =
    row.lastFailureVersion !== null &&
    row.lastFailureAt !== null &&
    row.lastFailureDetail !== null
      ? {
          version: row.lastFailureVersion,
          at: row.lastFailureAt,
          detail: row.lastFailureDetail,
        }
      : undefined;
  return {
    ...(persisted !== undefined && { outcome: persisted.outcome }),
    ...(persisted?.outcome === "unavailable" && { detail: persisted.detail }),
    ...(row.availableCompatibleVersion !== null && {
      availableVersion: row.availableCompatibleVersion,
    }),
    ...(row.newestIncompatibleVersion !== null && {
      blockedVersion: row.newestIncompatibleVersion,
    }),
    ...(persisted?.blocked !== undefined && {
      blockedReasons: persisted.blocked.reasons,
    }),
    ...(row.lastUpdateCheckAt !== null && {
      lastCheckAt: row.lastUpdateCheckAt,
    }),
    ...(failure !== undefined && { lastFailure: failure }),
  };
}

function capabilitySummary(
  manifest: PluginManifest | undefined,
  loadedPlugin: Internal.LoadedPlugin | undefined,
): PluginCapabilitySummary {
  const out: PluginCapabilitySummary = [];
  if (manifest !== undefined) {
    for (const skillName of manifest.skillNames) {
      out.push({
        kind: "skill",
        id: skillName,
        label: skillName,
        detail: "Skill this plugin adds to your agents",
      });
    }
    for (const theme of manifest.themes) {
      out.push({
        kind: "theme",
        id: theme.id,
        label: theme.name,
        detail: theme.description,
      });
    }
  }
  for (const tool of loadedPlugin?.handle.agentTools ?? []) {
    out.push({
      kind: "agent-tool",
      id: tool.name,
      label: tool.name,
      detail: tool.description,
    });
  }
  for (const provider of loadedPlugin?.handle.mentionProviders ?? []) {
    if (provider.triggers.length === 0) continue;
    out.push({
      kind: "thread-integration",
      id: `mention:${provider.id}`,
      label: provider.label,
      detail: `Mentions with ${provider.triggers.join(", ")}`,
    });
  }
  return out;
}

function matchesBundledRow(
  bundled: BundledPluginRegistration,
  row: Pick<Db.InstalledPluginRow, "id" | "sourceKind" | "sourceBuiltinName">,
): boolean {
  return (
    bundled.pluginId === row.id ||
    (row.sourceKind === "builtin" && bundled.name === row.sourceBuiltinName)
  );
}

function findBundledMatch(
  bundledPlugins: readonly BundledPluginRegistration[],
  row: Pick<Db.InstalledPluginRow, "id" | "sourceKind" | "sourceBuiltinName">,
): BundledPluginRegistration | undefined {
  return bundledPlugins.find((bundled) => matchesBundledRow(bundled, row));
}

function isAlwaysEnabledPlugin(
  bundledPlugins: readonly BundledPluginRegistration[],
  row: Pick<Db.InstalledPluginRow, "id" | "sourceKind" | "sourceBuiltinName">,
): boolean {
  return bundledPlugins.some(
    (bundled) =>
      bundled.alwaysEnabled === true && matchesBundledRow(bundled, row),
  );
}

function readCachedMarketplaceManifest(
  ctx: ServiceContext,
  marketplace: Db.PluginMarketplaceRow,
): Marketplace.MarketplaceManifest | null {
  const cached = ctx.marketplaceManifestCache.get(marketplace.name);
  if (cached?.manifestJson === marketplace.manifestJson) {
    return cached.manifest;
  }
  let manifest: Marketplace.MarketplaceManifest | null = null;
  try {
    manifest = Marketplace.parseStoredMarketplaceManifest(
      marketplace,
      (message) => ctx.deps.logger.warn(message),
    );
  } catch (error) {
    ctx.deps.logger.warn(
      `failed to read the stored "${marketplace.name}" marketplace catalog: ${errorMessage(error)}`,
    );
  }
  ctx.marketplaceManifestCache.set(marketplace.name, {
    manifestJson: marketplace.manifestJson,
    manifest,
  });
  return manifest;
}

function loadInstalledCatalogData(
  ctx: ServiceContext,
  rows: readonly Db.InstalledPluginRow[],
): {
  metadataByPluginId: ReadonlyMap<string, InstalledCatalogMetadata>;
  publisherLabels: ReadonlyMap<string, string>;
} {
  const rowsByMarketplace = new Map<string, Db.InstalledPluginRow[]>();
  const marketplacesInUse = new Set<string>();
  for (const row of rows) {
    if (row.catalogMarketplaceName === null) continue;
    marketplacesInUse.add(row.catalogMarketplaceName);
    if (row.catalogEntryId === null) continue;
    const list = rowsByMarketplace.get(row.catalogMarketplaceName) ?? [];
    list.push(row);
    rowsByMarketplace.set(row.catalogMarketplaceName, list);
  }
  const metadataByPluginId = new Map<string, InstalledCatalogMetadata>();
  const publisherLabels = new Map<string, string>();
  if (marketplacesInUse.size === 0) {
    ctx.marketplaceManifestCache.clear();
    return { metadataByPluginId, publisherLabels };
  }
  const marketplaceByName = new Map(
    Db.listPluginMarketplaces(ctx.deps.db).map((row) => [row.name, row]),
  );
  for (const name of ctx.marketplaceManifestCache.keys()) {
    if (!marketplaceByName.has(name)) ctx.marketplaceManifestCache.delete(name);
  }
  for (const marketplaceName of marketplacesInUse) {
    const marketplace = marketplaceByName.get(marketplaceName);
    if (marketplace === undefined) continue;
    const manifest = readCachedMarketplaceManifest(ctx, marketplace);
    publisherLabels.set(
      marketplaceName,
      marketplacePublisherLabel({
        marketplaceName,
        displayName: manifest?.displayName ?? marketplaceName,
      }),
    );
    if (manifest === null) continue;
    const entriesById = new Map<
      string,
      Marketplace.MarketplaceManifest["plugins"][number]
    >();
    for (const entry of manifest.plugins) {
      entriesById.set(entry.id, entry);
      if (Marketplace.isBundledMarketplaceEntry(entry)) {
        entriesById.set(entry.source.bundled.plugin, entry);
      }
    }
    for (const row of rowsByMarketplace.get(marketplaceName) ?? []) {
      const entry = entriesById.get(row.catalogEntryId ?? "");
      if (entry === undefined) continue;
      try {
        metadataByPluginId.set(row.id, {
          ...Marketplace.catalogEntryMetadata({
            manifest,
            entry,
            base: Marketplace.marketplaceRowIconBase(marketplace),
            warn: (message) => ctx.deps.logger.warn(message),
          }),
          collections: Marketplace.marketplaceEntryCollections(
            manifest,
            entry.id,
          ),
        });
      } catch (error) {
        ctx.deps.logger.warn(
          `failed to read catalog metadata for plugin "${row.id}" from marketplace "${marketplace.name}": ${errorMessage(error)}`,
        );
      }
    }
  }
  return { metadataByPluginId, publisherLabels };
}

function buildInstalledPluginList(ctx: ServiceContext): InstalledPlugin[] {
  const { store } = ctx.runtime;
  const scheduleRows = Db.listPluginSchedules(ctx.deps.db);
  const rows = Db.listInstalledPlugins(ctx.deps.db).sort((a, b) =>
    a.id.localeCompare(b.id),
  );
  const catalogData = loadInstalledCatalogData(ctx, rows);
  return rows.map((row) => {
    const slot = store.read(row.id);
    const runtime = store.getStatusForRow(row);
    const loadedPlugin = store.getLoaded(row.id);
    const cliRegistration = loadedPlugin?.handle.cli.registration;
    const manifest = loadedPlugin?.manifest ?? slot?.identity?.manifest;
    const brandingSet = store.getEffectiveBrandingAssets(row.id);
    const bundled = findBundledMatch(ctx.bundledPlugins, row);
    const catalogMetadata = catalogData.metadataByPluginId.get(row.id) ?? {
      screenshots: [],
      collections: [],
    };
    return {
      id: row.id,
      source: row.source,
      rootDir: row.rootDir,
      version: loadedPlugin?.manifest.version ?? row.version,
      provenance: row.provenance,
      ...(row.catalogEntryId !== null && {
        catalogEntryId: row.catalogEntryId,
      }),
      ...(row.catalogMarketplaceName !== null && {
        catalogMarketplaceName: row.catalogMarketplaceName,
      }),
      publisherLabel: pluginPublisherLabel({
        sourceKind: row.sourceKind,
        provenance: row.provenance,
        catalogMarketplaceName: row.catalogMarketplaceName,
        npmRegistry: row.sourceNpmRegistry,
        labels: catalogData.publisherLabels,
        officialBuiltin: bundled?.official !== false,
      }),
      isOrphanedBuiltin:
        row.sourceKind === "builtin" &&
        !ctx.bundledPlugins.some(
          (bundled) => bundled.name === row.sourceBuiltinName,
        ),
      sourceDisplay: sourceDisplayForRow(row),
      updateState: updateStateForRow(row),
      enabled: row.enabled,
      changedAt: row.changedAt ?? row.installedAt,
      alwaysEnabled: bundled?.alwaysEnabled === true,
      defaultEnabled: bundled?.defaultEnabled === true,
      // Its first start saves "look", like the trial's check in popups.ts.
      ...(row.id === Domain.DIRECTOR_PLUGIN_ID && {
        ranBefore:
          Db.getPluginKvValue(ctx.deps.db, row.id, "look") !== undefined,
      }),
      description: manifest?.description ?? null,
      name: manifest?.name ?? null,
      ...catalogMetadata,
      icon: manifest?.branding.icon ?? null,
      iconUrl: brandingSet?.compactIcon?.url ?? null,
      status: runtime.status,
      statusDetail: runtime.detail,
      handlerStats: slot?.handlerStats
        ? { ...slot.handlerStats }
        : { count: 0, totalMs: 0, maxMs: 0, errorCount: 0 },
      services: (loadedPlugin?.services ?? []).map((service) => ({
        name: service.record.name,
        state: service.state,
      })),
      schedules: scheduleRows
        .filter((schedule) => schedule.pluginId === row.id)
        .map((schedule) => ({
          name: schedule.name,
          cron: schedule.cron,
          nextRunAt: schedule.nextRunAt,
          lastRunAt: schedule.lastRunAt,
          lastStatus: schedule.lastStatus,
          lastError: schedule.lastError,
        })),
      cliCommand: cliRegistration
        ? { name: cliRegistration.name, summary: cliRegistration.summary }
        : null,
      capabilities: capabilitySummary(manifest, loadedPlugin),
      hasSettings:
        loadedPlugin !== undefined &&
        Object.keys(loadedPlugin.handle.settings.descriptors).length > 0,
      app: slot?.appBundle?.state ?? { hasApp: false, bundle: null },
      logoUrl: brandingSet?.logo?.url ?? null,
      logoDarkUrl: brandingSet?.logoDark?.url ?? null,
      providerIds:
        loadedPlugin?.handle
          .listProviderDeclarations()
          .map((declaration) => declaration.id) ?? [],
      icons: Object.fromEntries(
        [...(brandingSet?.icons ?? [])].map(([name, asset]) => [
          name,
          asset.url,
        ]),
      ),
    };
  });
}

function normalizeAgentToolResult(
  name: string,
  result: unknown,
): Domain.ToolCallResponse {
  if (typeof result === "string") {
    return {
      success: true,
      contentItems: [{ type: "inputText", text: result }],
    };
  }
  if (
    result !== null &&
    typeof result === "object" &&
    Array.isArray((result as { content?: unknown }).content)
  ) {
    const { content, isError } = result as {
      content: unknown[];
      isError?: unknown;
    };
    const contentItems = content.map((part, index) => {
      const typed = part as {
        type?: unknown;
        text?: unknown;
        data?: unknown;
        mimeType?: unknown;
      };
      if (typed?.type === "text" && typeof typed.text === "string") {
        return { type: "inputText" as const, text: typed.text };
      }
      if (
        typed?.type === "image" &&
        typeof typed.data === "string" &&
        typeof typed.mimeType === "string"
      ) {
        return {
          type: "inputImage" as const,
          imageUrl: `data:${typed.mimeType};base64,${typed.data}`,
        };
      }
      throw new Error(
        `content[${index}] must be { type: "text", text } or { type: "image", data, mimeType }`,
      );
    });
    return { success: isError !== true, contentItems };
  }
  throw new Error(
    `tool "${name}" execute() must return a string or { content: [...], isError? }`,
  );
}

function normalizeMentionSearchItems(
  providerId: string,
  result: unknown,
): Internal.PluginMentionSearchItem[] {
  if (!Array.isArray(result)) {
    throw new Error(
      `mention provider "${providerId}" search() must return an array of items`,
    );
  }
  return result.map((item, index) => {
    const typed = item as {
      id?: unknown;
      title?: unknown;
      subtitle?: unknown;
      icon?: unknown;
    } | null;
    if (
      typeof typed?.id !== "string" ||
      typed.id.length === 0 ||
      typeof typed.title !== "string" ||
      typed.title.trim().length === 0 ||
      (typed.subtitle !== undefined && typeof typed.subtitle !== "string") ||
      (typed.icon !== undefined && typeof typed.icon !== "string")
    ) {
      throw new Error(
        `mention provider "${providerId}" items[${index}] must be { id: string, title: string, subtitle?, icon? }`,
      );
    }
    return {
      itemId: `${providerId}:${typed.id}`,
      title: typed.title,
      subtitle:
        typeof typed.subtitle === "string" && typed.subtitle.trim().length > 0
          ? typed.subtitle
          : null,
      icon:
        typeof typed.icon === "string" && typed.icon.trim().length > 0
          ? typed.icon
          : null,
    };
  });
}

function normalizeMentionResolveResult(
  providerId: string,
  result: unknown,
): Extract<Internal.PluginMentionResolveResult, { ok: true }> {
  const record = result as {
    context?: unknown;
    experimental_images?: unknown;
  } | null;
  const context = record?.context;
  if (typeof context !== "string" || context.trim().length === 0) {
    throw new Error(
      `mention provider "${providerId}" resolve() must return { context: string }`,
    );
  }
  const rawImages = record?.experimental_images ?? [];
  if (!Array.isArray(rawImages) || rawImages.length > 50) {
    throw new Error(
      `mention provider "${providerId}" resolve() experimental_images must be an array with at most 50 items`,
    );
  }
  const images = rawImages.map((image, index) => {
    if (typeof image !== "object" || image === null) {
      throw new Error(
        `mention provider "${providerId}" resolve() experimental_images[${index}] must be an object`,
      );
    }
    const candidate = image as Record<string, unknown>;
    const type = candidate.type;
    const key = type === "image" ? "url" : "path";
    if (
      (type !== "image" && type !== "localImage") ||
      typeof candidate[key] !== "string" ||
      candidate[key].trim().length === 0 ||
      (candidate.context !== undefined && typeof candidate.context !== "string")
    ) {
      throw new Error(
        `mention provider "${providerId}" resolve() experimental_images[${index}] is invalid`,
      );
    }
    const imageContext =
      candidate.context !== undefined
        ? { context: candidate.context as string }
        : {};
    return type === "image"
      ? {
          type: "image" as const,
          url: candidate.url as string,
          ...imageContext,
        }
      : {
          type: "localImage" as const,
          path: candidate.path as string,
          ...imageContext,
        };
  });
  return { ok: true, context, images };
}

function resolveAgentToolPresentation(
  ctx: ServiceContext,
  pluginId: string,
  record: PluginApi.PluginAgentToolRecord,
): Domain.ThreadEventItemPresentation {
  const declared = record.presentation;
  const brandingIcon =
    ctx.runtime.store.getLoaded(pluginId)?.manifest.branding.icon;
  const glyph =
    declared?.icon?.glyph ??
    (brandingIcon !== undefined &&
    !Domain.isPluginOwnedIconPath(brandingIcon) &&
    !Domain.isNamespacedGlyph(brandingIcon)
      ? brandingIcon
      : GENERIC_AGENT_TOOL_GLYPH);
  return {
    label: declared?.label ?? {
      pending: `Running ${record.name}`,
      completed: `Ran ${record.name}`,
    },
    icon: { glyph },
    ...(declared?.suppress !== undefined && { suppress: declared.suppress }),
    ...(declared?.tint !== undefined && { tint: declared.tint }),
  };
}

function toToolContribution(
  ctx: ServiceContext,
  pluginId: string,
  record: PluginApi.PluginAgentToolRecord,
  inputSchema: unknown = record.inputSchema,
): Internal.PluginAgentToolContribution {
  return {
    pluginId,
    tool: {
      name: record.name,
      description: record.description,
      inputSchema,
      presentation: resolveAgentToolPresentation(ctx, pluginId, record),
    },
    instructions: record.instructions,
  };
}

function collectAgentTools(
  ctx: ServiceContext,
): Array<{ pluginId: string; record: PluginApi.PluginAgentToolRecord }> {
  const seen = new Set<string>(HostPolicy.RESERVED_AGENT_TOOL_NAMES);
  const out: Array<{
    pluginId: string;
    record: PluginApi.PluginAgentToolRecord;
  }> = [];
  for (const [id, plugin] of ctx.runtime.store
    .loadedEntries()
    .sort(([a], [b]) => a.localeCompare(b))) {
    for (const record of plugin.handle.agentTools) {
      if (seen.has(record.name)) continue;
      seen.add(record.name);
      out.push({ pluginId: id, record });
    }
  }
  return out;
}

function collectCliContributions(ctx: ServiceContext): PluginCliContribution[] {
  const out: PluginCliContribution[] = [];
  for (const [id, plugin] of ctx.runtime.store.loadedEntries()) {
    const registration = plugin.handle.cli.registration;
    if (!registration) continue;
    out.push({
      pluginId: id,
      name: registration.name,
      summary: registration.summary,
      commands: registration.commands.map((command) => ({ ...command })),
      rendersHelp: registration.rendersHelp,
    });
  }
  return out.sort((a, b) => a.pluginId.localeCompare(b.pluginId));
}

function buildThreadEvents(
  ctx: ServiceContext,
): Internal.PluginThreadEventEmitter {
  const { deps, runtime } = ctx;
  const emitSimple =
    (
      event:
        | "thread.created"
        | "thread.active"
        | "thread.archived"
        | "thread.unarchived"
        | "thread.deleted",
    ) =>
    (thread: Domain.Thread) => {
      void runtime.emitThreadEvent(event, () => ({
        thread: runtime.buildThreadDto(thread),
      }));
    };
  return {
    emitThreadEvents(threadId) {
      void runtime.emitThreadEvent("experimental_thread.events", () => {
        const thread = Db.getThread(deps.db, threadId);
        return thread === null
          ? null
          : {
              thread: runtime.buildThreadDto(thread),
              sequence: Db.getLatestThreadSequence(deps.db, { threadId }),
            };
      });
    },
    emitTerminalInput(terminal) {
      void runtime.emitThreadEvent("experimental_terminal.input", () => ({
        terminal,
      }));
    },
    emitProviderRateLimits(threadId, rateLimits, observedAtMs) {
      void runtime.emitThreadEvent("experimental_provider.rateLimits", () => ({
        threadId,
        rateLimits,
        observedAtMs,
      }));
    },
    emitThreadCreated: emitSimple("thread.created"),
    emitThreadActive: emitSimple("thread.active"),
    emitThreadIdle(thread) {
      void runtime.emitThreadEvent("thread.idle", () => ({
        thread: runtime.buildThreadDto(thread),
        lastAssistantText: getLastThreadOutput(deps.db, thread.id),
        ...(cloudTurnsElsewhere.has(thread.id) && { notify: false as const }),
      }));
    },
    emitThreadFailed(thread) {
      void runtime.emitThreadEvent("thread.failed", () => {
        const failure = describeFailedTurn(deps.db, thread.id);
        return {
          thread: runtime.buildThreadDto(thread),
          error:
            failure.message ?? getLastThreadErrorMessage(deps.db, thread.id),
          errorInfo: failure.errorInfo,
          ...(cloudTurnsElsewhere.has(thread.id) && { notify: false as const }),
        };
      });
    },
    emitThreadArchived: emitSimple("thread.archived"),
    emitThreadUnarchived: emitSimple("thread.unarchived"),
    emitThreadParentChanged(thread, previousParentThreadId) {
      void runtime.emitThreadEvent("experimental_thread.parentChanged", () => ({
        thread: runtime.buildThreadDto(thread),
        previousParentThreadId,
      }));
    },
    emitThreadDeleted: emitSimple("thread.deleted"),
    emitInteractionPending(thread, interaction) {
      void runtime.emitThreadEvent("interaction.pending", () => ({
        thread: runtime.buildThreadDto(thread),
        interaction,
      }));
    },
    emitMessageQueued: runtime.buildQueuedMessageEventEmitter("message.queued"),
    emitMessageDispatched:
      runtime.buildQueuedMessageEventEmitter("message.dispatched"),
    emitMessageCancelled:
      runtime.buildQueuedMessageEventEmitter("message.cancelled"),
    emitTurnFailed(threadId) {
      if (ctx.heldTurnFailures) {
        ctx.heldTurnFailures.set(
          threadId,
          loadFailedTurn(deps.db, threadId)?.request.requestId ?? null,
        );
      } else {
        void runtime.emitThreadEvent("turn.failed", () =>
          buildTurnFailedEvent(deps.db, threadId),
        );
      }
    },
    turnFailuresSettled: () => ctx.heldTurnFailuresSettled,
  };
}

function startBuiltinSourceWatchers(ctx: ServiceContext): void {
  const { deps, runtime } = ctx;
  const installedRows = Db.listInstalledPlugins(deps.db);
  for (const bundled of ctx.bundledPlugins) {
    const row = installedRows.find(
      (candidate) =>
        candidate.sourceKind === "builtin" &&
        candidate.sourceBuiltinName === bundled.name,
    );
    if (row === undefined) continue;
    const runBuild = async (
      kind: "frontend" | "host",
      build: (
        rootDir: string,
        appVersion: string,
        toolchain: Awaited<ReturnType<typeof getPluginBuildToolchain>>,
      ) => Promise<unknown>,
    ) => {
      try {
        await build(
          bundled.rootDir,
          deps.appVersion,
          await getPluginBuildToolchain(deps),
        );
        runtime.setDevBuildProblem(row.id, kind, null);
        ctx.notifyPluginsChanged();
      } catch (error) {
        runtime.setDevBuildProblem(row.id, kind, errorMessage(error));
        ctx.notifyPluginsChanged();
        throw error;
      }
    };
    const loop = createPluginDevLoop({
      pluginId: row.id,
      targets: async () => {
        const manifest = await readPluginManifest(bundled.rootDir);
        const hasApp = manifest.appEntry !== undefined;
        const hasHost = manifest.hostEntry !== undefined;
        if (!hasApp) runtime.setDevBuildProblem(row.id, "frontend", null);
        if (!hasHost) runtime.setDevBuildProblem(row.id, "host", null);
        return { hasApp, hasHost };
      },
      buildApp: () => runBuild("frontend", buildPluginApp),
      buildHost: () => runBuild("host", buildPluginHost),
      reloadPlugin: async () => {
        const problem = await runtime.locks.withLifecycle(row.id, async () => {
          if (!Db.getInstalledPlugin(deps.db, row.id)) return null;
          await runtime.disposeOne(row.id);
          return runtime.loadOne(row.id);
        });
        await ctx.syncCliSkill();
        ctx.notifyPluginsChanged();
        if (problem !== null) throw new Error(problem);
      },
      log: (message) => deps.logger.info(`plugin ${row.id}: ${message}`),
    });
    const watcher = watch(
      bundled.rootDir,
      { recursive: true },
      (_event, filename) =>
        dispatchPluginSourceWatchChange(loop.handleChange, filename),
    );
    superviseBuiltinPluginSourceWatcher({
      watcher,
      onClose: () => loop.dispose(),
      onError: (error) =>
        deps.logger.warn(
          `plugin ${row.id}: source watcher failed; hot reload is off until the server restarts: ${error.message}`,
        ),
    });
    ctx.builtinSourceWatchers.push(watcher);
  }
}

async function removePlugin(ctx: ServiceContext, id: string): Promise<boolean> {
  const { deps, runtime } = ctx;
  return runtime.locks.withOperation(
    runtime.locks.registrationKey,
    async () => {
      let removed = false;
      let removedRow: Db.InstalledPluginRow | undefined;
      await runtime.locks.withLifecycle(id, async () => {
        const row = Db.getInstalledPlugin(deps.db, id);
        await runtime.disposeOne(id);
        removedRow = row;
        removed = row
          ? row.sourceKind === "builtin"
            ? Db.markInstalledPluginRemoved(deps.db, id)
            : Db.deleteInstalledPlugin(deps.db, id)
          : false;
        runtime.store.forget(id);
      });
      if (removed && removedRow) {
        deps.onPluginUnregistered?.(id);
        forgetMutableRoot(removedRow.rootDir);
        Db.deletePluginSchedules(deps.db, id);
        Db.deleteAllPluginSettings(deps.db, id);
        await rm(pluginSecretsDir(deps.dataDir, id), {
          recursive: true,
          force: true,
        });
        deps.logger.info(
          `plugin ${id} removed from ${removedRow.source}; its settings, secrets, and schedules were deleted`,
        );
        const managedDir =
          removedRow.activeArtifactId === null &&
          removedRow.sourceKind === "git"
            ? removedRow.rootDir
            : removedRow.activeArtifactId === null &&
                removedRow.sourceKind === "npm" &&
                removedRow.sourceNpmPackage !== null &&
                removedRow.sourceNpmRequestedSpec !== null
              ? npmInstallPrefix(
                  deps.dataDir,
                  removedRow.sourceNpmPackage,
                  removedRow.sourceNpmRequestedSpec || "latest",
                )
              : undefined;
        if (managedDir !== undefined) {
          await rm(managedDir, { recursive: true, force: true });
        }
      }
      await ctx.syncCliSkill();
      ctx.notifyPluginsChanged();
      return removed;
    },
  );
}

async function setPluginEnabled(
  ctx: ServiceContext,
  id: string,
  enabled: boolean,
): Promise<InstalledPlugin | undefined> {
  const { deps, runtime } = ctx;
  return runtime.locks.withOperation(
    runtime.locks.registrationKey,
    async () => {
      const updated = await runtime.locks.withLifecycle(id, async () => {
        if (!enabled) {
          const existing = Db.getInstalledPlugin(deps.db, id);
          if (existing && isAlwaysEnabledPlugin(ctx.bundledPlugins, existing)) {
            throw new Error(ALWAYS_ENABLED_PLUGIN_ERROR);
          }
        }
        if (!Db.setInstalledPluginEnabled(deps.db, id, enabled)) return false;
        if (enabled) {
          await runtime.loadOne(id);
        } else {
          await runtime.disposeOne(id);
          if (!runtime.store.hasHungServices(id)) {
            runtime.store.setStatus(id, "disabled");
          }
        }
        return true;
      });
      if (!updated) return undefined;
      if (!enabled) deps.onPluginUnregistered?.(id);
      await ctx.syncCliSkill();
      ctx.notifyPluginsChanged();
      return ctx.list().find((plugin) => plugin.id === id);
    },
  );
}

async function updatePluginSafeMode(
  ctx: ServiceContext,
  enabled: boolean,
): Promise<PluginSafeModeUpdateResponse> {
  const { deps, runtime } = ctx;
  return runtime.locks.withOperation(
    runtime.locks.registrationKey,
    async () => {
      if (Db.getPluginSafeMode(deps.db) === enabled) {
        return { enabled, problems: [] };
      }
      Db.setPluginSafeMode(deps.db, enabled);
      const ids = Db.listInstalledPlugins(deps.db)
        .filter((row) => row.enabled && !runtime.isSafeModeExemptRow(row))
        .map((row) => row.id)
        .sort((a, b) => a.localeCompare(b));
      const problems: string[] = [];
      for (const pluginId of ids) {
        const problem = await runtime.locks.withLifecycle(pluginId, () =>
          runtime.loadOne(pluginId),
        );
        if (problem !== null) {
          problems.push(`plugin "${pluginId}" did not start: ${problem}`);
        }
        if (enabled) deps.onPluginUnregistered?.(pluginId);
      }
      await ctx.syncCliSkill();
      ctx.notifyPluginsChanged();
      return { enabled, problems };
    },
  );
}

async function reloadPlugins(
  ctx: ServiceContext,
  id?: string,
): Promise<PluginReloadOutcome> {
  const { deps, runtime } = ctx;
  const ids = Db.listInstalledPlugins(deps.db)
    .filter((row) => id === undefined || row.id === id)
    .map((row) => row.id)
    .sort((a, b) => a.localeCompare(b));
  const failures: string[] = [];
  for (const pluginId of ids) {
    const outcome = await runtime.locks.withLifecycle(pluginId, async () => {
      const current = Db.getInstalledPlugin(deps.db, pluginId);
      if (current === undefined) return { kind: "missing" as const };
      const problem = await runtime.loadOne(pluginId);
      if (problem !== null) return { kind: "failed" as const, problem };
      if (runtime.isSuppressedBySafeMode(current)) {
        return { kind: "safe-mode" as const };
      }
      return { kind: "ok" as const };
    });
    if (outcome.kind === "failed") {
      failures.push(`plugin "${pluginId}" reload failed: ${outcome.problem}`);
    } else if (outcome.kind === "safe-mode") {
      failures.push(
        `plugin "${pluginId}" was not reloaded: plugin safe mode is on`,
      );
    }
  }
  await ctx.syncCliSkill();
  ctx.notifyPluginsChanged();
  const plugins = ctx.list();
  return failures.length === 0
    ? { ok: true, plugins }
    : { ok: false, error: failures.join("; "), plugins };
}

async function updatePluginSettings(
  ctx: ServiceContext,
  id: string,
  values: Record<string, unknown>,
): Promise<PluginSettingsView | undefined> {
  const { deps, runtime } = ctx;
  const plugin = runtime.store.getLoaded(id);
  if (!plugin) return undefined;
  const storeArgs = {
    db: deps.db,
    dataDir: deps.dataDir,
    pluginId: id,
    descriptors: plugin.handle.settings.descriptors,
  };
  const errors = HostPolicy.validateSettingsUpdate(
    storeArgs.descriptors,
    values,
  );
  if (errors.length > 0) {
    throw new PluginSettingsValidationError(errors.join("; "));
  }
  const prev = await readPluginSettingsValues(storeArgs);
  await writePluginSettingsUpdate({ ...storeArgs, values });
  const next = await readPluginSettingsValues(storeArgs);
  if (JSON.stringify(next) !== JSON.stringify(prev)) {
    Db.markInstalledPluginChanged(deps.db, id);
    for (const listener of plugin.handle.settings.listeners) {
      try {
        listener(next, prev);
      } catch (error) {
        deps.logger.warn(
          `plugin ${id} settings onChange listener failed: ${errorMessage(error)}`,
        );
      }
    }
    deps.onSettingsChanged?.(id);
    ctx.notifyPluginsChanged();
    if (runtime.store.getStatus(id)?.status === "needs-configuration") {
      let reloaded = false;
      await runtime.locks.withLifecycle(id, async () => {
        if (!Db.getInstalledPlugin(deps.db, id)) return;
        await runtime.disposeOne(id);
        await runtime.loadOne(id);
        reloaded = true;
      });
      if (reloaded) ctx.notifyPluginsChanged();
    }
  }
  return buildPluginSettingsView(storeArgs);
}

async function runPluginCliCommand(
  ctx: ServiceContext,
  id: string,
  argv: string[],
  cliCtx: PluginApi.PluginCliContext,
): Promise<Sdk.PluginCliExecutionResult> {
  const fail = (stderr: string) =>
    HostPolicy.enforcePluginCliOutputLimit(
      { exitCode: 1, stdout: "", stderr },
      argv.includes("--json"),
    );
  const plugin = ctx.runtime.store.getLoaded(id);
  if (!plugin) {
    const row = Db.getInstalledPlugin(ctx.deps.db, id);
    if (!row) return fail(`unknown plugin "${id}"`);
    const { status, detail } = ctx.runtime.store.getStatusForRow(row);
    return fail(
      `plugin "${id}" is not running (status: ${status}${detail ? ` — ${detail}` : ""})`,
    );
  }
  const registration = plugin.handle.cli.registration;
  if (!registration) {
    return fail(`plugin "${id}" registers no CLI command`);
  }
  ctx.usage.record(id, "cli");
  const outcome = await ctx.runtime.invokeWrapped(
    id,
    `cli ${registration.name}`,
    async () => {
      const result = await registration.run(argv, cliCtx);
      if (typeof result?.exitCode !== "number") {
        throw new Error(
          "cli run() must return { exitCode: number, stdout?, stderr? }",
        );
      }
      return HostPolicy.enforcePluginCliOutputLimit(
        {
          exitCode: result.exitCode,
          stdout: typeof result.stdout === "string" ? result.stdout : "",
          stderr: typeof result.stderr === "string" ? result.stderr : "",
        },
        argv.includes("--json"),
      );
    },
  );
  return outcome.ok
    ? outcome.value
    : fail(`bb ${registration.name} failed: ${outcome.error}`);
}

async function resolveAgentConfiguration(
  ctx: ServiceContext,
  args: {
    context: Omit<PluginApi.PluginAgentConfigurationContext, "pluginMetadata">;
    skillIdsByPlugin: ReadonlyMap<string, readonly string[]>;
    pluginId?: string;
  },
): Promise<Internal.PluginResolvedAgentConfiguration> {
  const allTools = collectAgentTools(ctx);
  const tools: Internal.PluginAgentToolContribution[] = [];
  const selectedSkillIdsByPlugin = new Map<string, ReadonlySet<string>>();
  const dynamicInstructions: Array<{ pluginId: string; text: string }> = [];
  const plugins = ctx.runtime.store
    .loadedEntries()
    .filter(
      ([pluginId]) =>
        args.pluginId === undefined || pluginId === args.pluginId,
    )
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([pluginId, plugin]) => ({
      pluginId,
      provider: plugin.handle.agentConfigurationProvider,
    }));
  const configuringIds = plugins
    .filter(({ provider }) => provider !== null)
    .map(({ pluginId }) => pluginId);
  const metadataByPluginId = new Map<string, Domain.JsonObject>();
  for (const row of Db.listThreadPluginMetadataRows(
    ctx.deps.db,
    args.context.thread.id,
    configuringIds,
  )) {
    const metadata = Domain.parsePersistedPluginMetadata(row.metadataJson);
    if (metadata === undefined) {
      ctx.deps.logger.warn(
        `Ignoring corrupt plugin metadata for thread ${args.context.thread.id}, plugin ${row.pluginId}`,
      );
    }
    metadataByPluginId.set(row.pluginId, metadata ?? {});
  }
  for (const { pluginId, provider } of plugins) {
    const pluginTools = allTools.filter((entry) => entry.pluginId === pluginId);
    if (provider === null) {
      tools.push(
        ...pluginTools.map(({ record }) =>
          toToolContribution(ctx, pluginId, record),
        ),
      );
      continue;
    }
    const outcome = await ctx.runtime.invokeWrapped(
      pluginId,
      "agent configure",
      () =>
        HostPolicy.normalizePluginAgentConfiguration({
          knownSkillIds: new Set(args.skillIdsByPlugin.get(pluginId) ?? []),
          knownToolIds: new Set(pluginTools.map(({ record }) => record.name)),
          pluginId,
          value: provider({
            ...args.context,
            pluginMetadata: Domain.deepFreezePluginMetadata(
              metadataByPluginId.get(pluginId) ?? {},
            ),
          }),
        }),
    );
    if (!outcome.ok) {
      selectedSkillIdsByPlugin.set(pluginId, new Set());
      continue;
    }
    const selectedTools = new Set(outcome.value.toolIds);
    const overrides = outcome.value.toolParameterOverrides;
    tools.push(
      ...pluginTools
        .filter(({ record }) => selectedTools.has(record.name))
        .map(({ record }) =>
          toToolContribution(
            ctx,
            pluginId,
            record,
            overrides.get(record.name) ?? record.inputSchema,
          ),
        ),
    );
    selectedSkillIdsByPlugin.set(pluginId, new Set(outcome.value.skillIds));
    if (outcome.value.instructions !== null) {
      dynamicInstructions.push({
        pluginId,
        text: outcome.value.instructions,
      });
    }
  }
  return { tools, selectedSkillIdsByPlugin, dynamicInstructions };
}

async function resolveProviderEnv(
  ctx: ServiceContext,
  args: {
    providerId: string;
    context: Sdk.ExperimentalPluginProviderEnvContext;
    pluginId?: string;
  },
): Promise<Internal.PluginResolvedProviderEnv> {
  const { providerId, context, pluginId: onlyPluginId } = args;
  const threadId = context.threadId;
  if (threadId !== undefined) {
    const left = ctx.startupDeadline - performance.now();
    if (ctx.startupLoad && left > 0) await settledWithin(ctx.startupLoad, left);
    const notRunning = Db.listInstalledPlugins(ctx.deps.db)
      .filter((row) => row.enabled && !ctx.runtime.store.hasLoaded(row.id))
      .map((row) => row.id);
    if (notRunning.length > 0) {
      ctx.deps.logger.warn(
        { providerId, threadId, notRunning },
        "Turn env resolved while plugins are not running; their env is missing from this turn",
      );
    }
  }
  const entries: Internal.PluginResolvedProviderEnv["entries"] = [];
  const ownerByName = new Map<string, string>();
  for (const [pluginId, plugin] of ctx.runtime.store.loadedEntries()) {
    if (onlyPluginId !== undefined && pluginId !== onlyPluginId) continue;
    const resolve = plugin.handle.providerEnvResolvers.get(providerId);
    if (resolve === undefined) continue;
    // Only the bundled Accounts plugin knows whether an empty env would switch logins.
    type LoginCheck = (primaryHostId: string | null) => boolean;
    let needsLogin: LoginCheck | undefined;
    const request =
      pluginId === "accounts" && threadId !== undefined
        ? {
            ...context,
            onLoginCheck(check: LoginCheck) {
              needsLogin = check;
            },
          }
        : context;
    const outcome = await ctx.runtime.invokeWrapped(
      pluginId,
      `provider environment for ${providerId}`,
      async () =>
        raceTimeout(
          Promise.resolve(resolve(request)).then((value) =>
            HostPolicy.validatePluginProviderEnvEntries(value),
          ),
          ctx.providerEnvResolveTimeoutMs,
          `timed out after ${ctx.providerEnvResolveTimeoutMs}ms`,
        ),
    );
    if (!outcome.ok) {
      if (
        outcome.cause instanceof Error &&
        outcome.cause.name === "ProviderLoginError"
      ) {
        throw new ApiError(409, "provider_login_error", outcome.cause.message);
      }
      // Teleport reads instructions without starting a Local turn. Besides a timeout, a message joining a running
      // turn keeps the login that turn began on (#1300).
      const timedOut = outcome.cause instanceof TimeoutError;
      if (
        (timedOut && providerId === "acp-antigravity") ||
        (threadId !== undefined &&
          needsLogin?.(readPrimaryHostIdFromDataDir(ctx.deps)) &&
          !teleportBlocked(ctx.deps.db, threadId) &&
          (timedOut ||
            Db.getThread(ctx.deps.db, threadId)?.status !== "active"))
      ) {
        throw new ApiError(
          409,
          "provider_login_error",
          `${timedOut ? "Timed out preparing" : "Could not prepare"} the selected ${
            providerId === "acp-antigravity" ? "Antigravity " : ""
          }account. Try again or switch accounts.`,
        );
      }
      ctx.deps.logger.warn(
        { providerId, pluginId, threadId },
        "Plugin provider env dropped for this turn (error or timeout)",
      );
      continue;
    }
    for (const entry of outcome.value) {
      const winner = ownerByName.get(entry.name);
      if (winner !== undefined) {
        ctx.deps.logger.error(
          {
            providerId,
            name: entry.name,
            winnerPluginId: winner,
            loserPluginId: pluginId,
          },
          "Plugin provider environment conflict; later contribution dropped",
        );
        continue;
      }
      ownerByName.set(entry.name, pluginId);
      entries.push({ ...entry, source: { plugin: pluginId } });
    }
  }
  return { entries };
}

async function searchPluginMentions(
  ctx: ServiceContext,
  args: {
    trigger: PluginApi.PluginMentionTrigger;
    query: string;
    projectId: string | null;
    threadId: string | null;
  },
): Promise<Internal.PluginMentionSearchGroup[]> {
  const entries = ctx.runtime.store
    .loadedEntries()
    .sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return [];
  const tasks: Array<Promise<Internal.PluginMentionSearchGroup | null>> = [];
  for (const [id, plugin] of entries) {
    for (const record of [...plugin.handle.mentionProviders]) {
      if (!record.triggers.includes(args.trigger)) continue;
      tasks.push(
        (async () => {
          const outcome = await ctx.runtime.invokeWrapped(
            id,
            `mention search ${record.id}`,
            async () => {
              const pending = (async () => record.search(args))();
              pending.catch(() => {});
              const result = await raceTimeout(
                pending,
                ctx.mentionSearchTimeoutMs,
                `timed out after ${ctx.mentionSearchTimeoutMs}ms`,
              );
              return normalizeMentionSearchItems(record.id, result);
            },
          );
          if (!outcome.ok || outcome.value.length === 0) return null;
          return {
            pluginId: id,
            providerId: record.id,
            label: record.label,
            items: outcome.value,
          };
        })(),
      );
    }
  }
  return (await Promise.all(tasks)).filter(
    (group): group is Internal.PluginMentionSearchGroup => group !== null,
  );
}

async function resolvePluginMention(
  ctx: ServiceContext,
  args: { pluginId: string; itemId: string; threadId?: string },
): Promise<Internal.PluginMentionResolveResult> {
  const { pluginId, itemId } = args;
  const sep = itemId.indexOf(":");
  const providerId = sep > 0 ? itemId.slice(0, sep) : "";
  const providerItemId = sep > 0 ? itemId.slice(sep + 1) : "";
  if (providerId.length === 0 || providerItemId.length === 0) {
    return {
      ok: false,
      error: `malformed plugin mention item id ${JSON.stringify(itemId)}`,
    };
  }
  const fail = (status: string, detail: string) => ({
    ok: false as const,
    error: `plugin "${pluginId}" is not running (status: ${status}${detail})`,
  });
  const lookup = ctx.runtime.wireLookup(pluginId, (plugin) =>
    plugin.handle.mentionProviders.find((record) => record.id === providerId),
  );
  if (lookup.outcome === "unknown-plugin") {
    return { ok: false, error: `unknown plugin "${pluginId}"` };
  }
  if (lookup.outcome === "not-running") {
    return fail(lookup.status, lookup.detail ? ` — ${lookup.detail}` : "");
  }
  if (lookup.outcome === "not-found") {
    return {
      ok: false,
      error: `plugin "${pluginId}" has no mention provider "${providerId}"`,
    };
  }
  ctx.usage.record(pluginId, "mention");
  const outcome = await ctx.runtime.invokeWrapped(
    pluginId,
    `mention resolve ${providerId}`,
    async () => {
      const pending = (async () => lookup.value.resolve(providerItemId, { threadId: args.threadId ?? null }))();
      pending.catch(() => {});
      const result: unknown = await raceTimeout(
        pending,
        ctx.mentionResolveTimeoutMs,
        `timed out after ${ctx.mentionResolveTimeoutMs}ms`,
      );
      return normalizeMentionResolveResult(providerId, result);
    },
  );
  return outcome.ok ? outcome.value : { ok: false, error: outcome.error };
}

async function sweepDuePluginSchedules(
  ctx: ServiceContext,
  now: number,
): Promise<void> {
  if (ctx.runtime.store.loadedEntries().length === 0) return;
  const due = Db.listDuePluginSchedules(ctx.deps.db, {
    now,
    limit: SCHEDULE_SWEEP_BATCH_SIZE,
  });
  for (const row of due) {
    const schedule = ctx.runtime.store
      .getLoaded(row.pluginId)
      ?.handle.schedules.find((record) => record.name === row.name);
    if (!schedule) continue;
    let newNextRunAt: number;
    try {
      newNextRunAt = nextCronRunAt(schedule.cron, now);
    } catch (error) {
      ctx.deps.logger.warn(
        `[plugin:${row.pluginId}] schedule ${row.name} has an invalid cron: ${errorMessage(error)}`,
      );
      continue;
    }
    const claimed = Db.claimPluginScheduledRun(ctx.deps.db, {
      pluginId: row.pluginId,
      name: row.name,
      expectedNextRunAt: row.nextRunAt,
      newNextRunAt,
      now,
    });
    if (!claimed) continue;
    const outcome = await ctx.runtime.invokeWrapped(
      row.pluginId,
      `schedule ${row.name}`,
      () => schedule.fn(),
    );
    Db.recordPluginScheduleResult(ctx.deps.db, {
      pluginId: row.pluginId,
      name: row.name,
      status: outcome.ok ? "ok" : "error",
      error: outcome.ok ? null : outcome.error,
      now: Date.now(),
    });
  }
}

async function invokePluginWebSocketRoute(
  ctx: ServiceContext,
  id: string,
  route: PluginApi.PluginWebSocketRouteRecord,
  context: Sdk.ExperimentalPluginWebSocketContext,
): Promise<
  | { ok: true; handlers: Sdk.ExperimentalPluginWebSocketHandlers }
  | { ok: false; error: string }
> {
  const outcome = await ctx.runtime.invokeWrapped(
    id,
    `websocket ${route.path} connect`,
    () => {
      const handlers = route.handler(context);
      if (
        typeof handlers !== "object" ||
        handlers === null ||
        Array.isArray(handlers)
      ) {
        throw new Error("websocket route handler must return an object");
      }
      for (const name of [
        "onOpen",
        "onMessage",
        "onClose",
        "onError",
      ] as const) {
        const cb = handlers[name];
        if (cb !== undefined && typeof cb !== "function") {
          throw new Error(`websocket route handler ${name} must be a function`);
        }
      }
      return handlers;
    },
  );
  return outcome.ok
    ? { ok: true, handlers: outcome.value }
    : { ok: false, error: outcome.error };
}

async function invokePluginRpcHandler(
  ctx: ServiceContext,
  id: string,
  method: string,
  handler: PluginApi.PluginRpcHandler,
  input: unknown,
  caller: Sdk.ExperimentalPluginRpcCaller,
  options: { recordUse?: boolean } = {},
): Promise<
  | { ok: true; result: Domain.JsonValue }
  | { ok: false; error: Sdk.PluginRpcError }
> {
  if (options.recordUse !== false) ctx.usage.record(id, "ui");
  const outcome = await ctx.runtime.invokeWrapped(
    id,
    `rpc ${method}`,
    async () => {
      const parsedInput = await HostPolicy.validateRpcValue(
        handler.inputSchema,
        input,
        "input",
        throwRpcBoundaryError,
      );
      const result = await handler.handler(parsedInput, {
        experimental_caller: caller,
      });
      const parsedOutput = await HostPolicy.validateRpcValue(
        handler.outputSchema,
        result,
        "output",
        throwRpcBoundaryError,
      );
      return HostPolicy.normalizeRpcJsonResult(
        parsedOutput,
        throwRpcBoundaryError,
      );
    },
  );
  if (outcome.ok) return { ok: true, result: outcome.value };
  return {
    ok: false,
    error:
      outcome.cause instanceof PluginRpcBoundaryError
        ? outcome.cause.rpcError
        : { code: "handler_error", message: outcome.error },
  };
}

function buildWireSurface(ctx: ServiceContext) {
  const { deps, runtime, usage } = ctx;
  const { store } = runtime;
  return {
    getHttpRoute(id: string, method: string, path: string) {
      const upper = method.toUpperCase();
      return runtime.wireLookup(id, (plugin) =>
        plugin.handle.httpRoutes.find(
          (route) => route.method === upper && route.path === path,
        ),
      );
    },
    getWebSocketRoute: (id: string, path: string) =>
      runtime.wireLookup(id, (plugin) =>
        plugin.handle.websocketRoutes.find((route) => route.path === path),
      ),
    discoverRpc(query: PluginRpcDiscoveryQuery): PublishedPluginRpcMethod[] {
      return store
        .loadedEntries()
        .flatMap(([pluginId, plugin]) => {
          if (query.pluginId !== undefined && query.pluginId !== pluginId) {
            return [];
          }
          return [...plugin.handle.rpcHandlers.values()].flatMap(
            ({ publication }) =>
              publication === null ||
              (query.method !== undefined &&
                publication.method !== query.method)
                ? []
                : [
                    {
                      pluginId,
                      displayName: plugin.manifest.name,
                      ...publication,
                    },
                  ],
          );
        })
        .sort(
          (a, b) =>
            a.pluginId.localeCompare(b.pluginId) ||
            a.method.localeCompare(b.method),
        );
    },
    getRpcHandler: (id: string, method: string) =>
      runtime.wireLookup(id, (plugin) => plugin.handle.rpcHandlers.get(method)),
    resolveRpcCaller: runtime.resolveRpcCaller,
    async invokeHttpRoute(
      id: string,
      route: PluginApi.PluginHttpRouteRecord,
      context: Context,
    ): Promise<Response> {
      usage.record(id, "ui");
      const outcome = await runtime.invokeWrapped(
        id,
        `http ${route.method} ${route.path}`,
        async () =>
          HostPolicy.adoptHttpRouteResponse(await route.handler(context)),
      );
      if (outcome.ok) return outcome.value;
      return context.json(
        { ok: false, error: `plugin route failed: ${outcome.error}` },
        500,
      );
    },
    invokeWebSocketRoute: (
      id: string,
      route: PluginApi.PluginWebSocketRouteRecord,
      context: Sdk.ExperimentalPluginWebSocketContext,
    ) => invokePluginWebSocketRoute(ctx, id, route, context),
    async invokeWebSocketEvent(
      id: string,
      route: PluginApi.PluginWebSocketRouteRecord,
      event: "open" | "message" | "close" | "error",
      run: () => void | Promise<void>,
    ): Promise<void> {
      await runtime.invokeWrapped(id, `websocket ${route.path} ${event}`, run);
    },
    invokeRpcHandler: (
      id: string,
      method: string,
      handler: PluginApi.PluginRpcHandler,
      input: unknown,
      caller: Sdk.ExperimentalPluginRpcCaller,
      options?: { recordUse?: boolean },
    ) =>
      invokePluginRpcHandler(ctx, id, method, handler, input, caller, options),
    async httpToken(
      id: string,
      options?: { rotate?: boolean },
    ): Promise<string | undefined> {
      if (!Db.getInstalledPlugin(deps.db, id)) return undefined;
      const dir = pluginSecretsDir(deps.dataDir, id);
      if (options?.rotate) await deleteSecretFile(join(dir, HTTP_TOKEN_FILE));
      return readOrCreateSecretFile({
        bytes: 32,
        dataDir: dir,
        encoding: "hex",
        fileName: HTTP_TOKEN_FILE,
      });
    },
  };
}

function buildAgentAndScheduleSurface(ctx: ServiceContext) {
  const { deps, runtime, usage } = ctx;
  const { store } = runtime;
  return {
    listCliContributions: () => collectCliContributions(ctx),
    runCliCommand: (
      id: string,
      argv: string[],
      cliCtx: PluginApi.PluginCliContext,
    ) => runPluginCliCommand(ctx, id, argv, cliCtx),
    listSkillRootContributions: (): PluginSkillRootContribution[] =>
      store
        .loadedEntries()
        .sort(([a], [b]) => a.localeCompare(b))
        .flatMap(([pluginId, plugin]) =>
          plugin.manifest.skillsRootPaths.map((rootPath) => ({
            pluginId,
            rootPath,
          })),
        ),
    listAgentTools: () =>
      collectAgentTools(ctx).map(({ pluginId, record }) =>
        toToolContribution(ctx, pluginId, record),
      ),
    resolveAgentConfiguration: (
      args: Parameters<typeof resolveAgentConfiguration>[1],
    ) => resolveAgentConfiguration(ctx, args),
    resolveProviderEnv: (args: Parameters<typeof resolveProviderEnv>[1]) =>
      resolveProviderEnv(ctx, args),
    async resolveProviderEnvHealth({
      providerId,
      context,
    }: {
      providerId: string;
      context: Sdk.ExperimentalPluginProviderEnvHealthContext;
    }): Promise<Internal.PluginResolvedProviderEnvHealth | null> {
      for (const [pluginId, plugin] of store.loadedEntries()) {
        if (!plugin.handle.providerEnvResolvers.has(providerId)) continue;
        const resolve =
          plugin.handle.providerEnvHealthResolvers.get(providerId);
        if (resolve === undefined) continue;
        const outcome = await runtime.invokeWrapped(
          pluginId,
          `provider environment health for ${providerId}`,
          async () => {
            const value = await raceTimeout(
              Promise.resolve(resolve(context)),
              ctx.providerEnvResolveTimeoutMs,
              `timed out after ${ctx.providerEnvResolveTimeoutMs}ms`,
            );
            if (value === null) return null;
            if (value.label.trim().length === 0) {
              throw new Error("label must not be empty");
            }
            if (value.statusMessage.trim().length === 0) {
              throw new Error("statusMessage must not be empty");
            }
            return value;
          },
        );
        if (outcome.ok && outcome.value !== null) return outcome.value;
      }
      return null;
    },
    listInstructionContributions:
      (): Internal.PluginInstructionContribution[] =>
        store
          .loadedEntries()
          .sort(([a], [b]) => a.localeCompare(b))
          .flatMap(([pluginId, plugin]) =>
            plugin.handle.instructionProvider === null
              ? []
              : [{ pluginId, provider: plugin.handle.instructionProvider }],
          ),
    findAgentTool: (name: string) =>
      collectAgentTools(ctx).find((entry) => entry.record.name === name),
    async invokeAgentTool({
      pluginId,
      record,
      input,
      ctx: toolCtx,
    }: {
      pluginId: string;
      record: PluginApi.PluginAgentToolRecord;
      input: unknown;
      ctx: PluginApi.PluginAgentToolContext;
    }): Promise<Domain.ToolCallResponse> {
      const failText = (text: string): Domain.ToolCallResponse => ({
        success: false,
        contentItems: [{ type: "inputText", text }],
      });
      const parsed = record.parse(input);
      if (!parsed.ok) {
        return failText(
          `Invalid arguments for tool "${record.name}": ${parsed.error}`,
        );
      }
      usage.record(pluginId, "tool");
      const outcome = await runtime.invokeWrapped(
        pluginId,
        `tool ${record.name}`,
        async () =>
          normalizeAgentToolResult(
            record.name,
            await record.execute(parsed.value, toolCtx),
          ),
      );
      return outcome.ok
        ? outcome.value
        : failText(`Tool "${record.name}" failed: ${outcome.error}`);
    },
    listMentionProviderContributions:
      (): Internal.PluginMentionProviderContribution[] =>
        store
          .loadedEntries()
          .sort(([a], [b]) => a.localeCompare(b))
          .flatMap(([pluginId, plugin]) =>
            plugin.handle.mentionProviders.map((record) => ({
              pluginId,
              id: record.id,
              label: record.label,
              triggers: record.triggers,
            })),
          ),
    searchMentions: (args: Parameters<typeof searchPluginMentions>[1]) =>
      searchPluginMentions(ctx, args),
    resolveMention: (args: Parameters<typeof resolvePluginMention>[1]) =>
      resolvePluginMention(ctx, args),
    async readLogTail(id: string, tail: number): Promise<string[] | undefined> {
      if (!Db.getInstalledPlugin(deps.db, id)) return undefined;
      return readPluginLogTail(deps.dataDir, id, tail);
    },
    sweepDueSchedules: (now: number) => sweepDuePluginSchedules(ctx, now),
  };
}

function dispatchHostSignal(
  ctx: ServiceContext,
  args: {
    authenticatedHostId: string;
    pluginId: string;
    generation: string;
    signal: string;
    payload: Domain.JsonValue;
  },
): void {
  const { runtime } = ctx;
  const plugin = runtime.store.getLoaded(args.pluginId);
  const artifact = runtime.store.getHostArtifact(args.pluginId);
  if (!plugin || !artifact || artifact.generation !== args.generation) return;
  for (const subscription of plugin.handle.hostSignalHandlers) {
    if (subscription.signal !== args.signal) continue;
    void runtime.invokeWrapped(
      args.pluginId,
      `host signal ${args.signal}`,
      async () => {
        const result = await subscription.payloadSchema["~standard"].validate(
          args.payload,
        );
        if (result.issues !== undefined) {
          throw new Error(
            `host signal payload validation failed: ${result.issues.map((i) => i.message).join("; ")}`,
          );
        }
        await subscription.handler({
          hostId: args.authenticatedHostId,
          payload: result.value,
        });
      },
    );
  }
}

function buildThemesAndHostSurface(ctx: ServiceContext) {
  const { deps, runtime } = ctx;
  const { store } = runtime;
  const findLoadedTheme = (themeId: string) => {
    for (const [pluginId, plugin] of store.loadedEntries()) {
      const theme = plugin.manifest.themes.find(
        (entry) => Domain.formatPluginThemeId(pluginId, entry.id) === themeId,
      );
      if (theme) return theme;
    }
    return undefined;
  };
  return {
    listThemes: (): Domain.PluginThemeMeta[] =>
      store
        .loadedEntries()
        .sort(([a], [b]) => a.localeCompare(b))
        .flatMap(([pluginId, plugin]) =>
          plugin.manifest.themes.map((theme) => ({
            id: Domain.formatPluginThemeId(pluginId, theme.id),
            pluginId,
            name: theme.name,
            description: theme.description,
          })),
        ),
    async readThemeCss(themeId: string): Promise<string | null> {
      const theme = findLoadedTheme(themeId);
      if (!theme) return null;
      try {
        const css = await readFile(theme.cssPath, "utf8");
        return css.length <= Domain.CUSTOM_THEME_CSS_MAX_LENGTH ? css : null;
      } catch {
        return null;
      }
    },
    readThemeCodeTheme(themeId: string): Domain.DeclaredCodeTheme | null {
      const theme = findLoadedTheme(themeId);
      if (!theme) return null;
      return readPluginThemeCodeTheme(
        themeId,
        theme.codeTheme ?? undefined,
        theme.codeThemePaths,
      );
    },
    getApi: (id: string) => store.getLoaded(id)?.handle.api,
    isPluginLoaded: (id: string) => store.hasLoaded(id),
    getAppAsset(id: string, kind: "js" | "css") {
      if (!store.hasLoaded(id)) return undefined;
      const assets = store.read(id)?.appBundle?.assets;
      if (!assets) return undefined;
      const path = kind === "js" ? assets.jsPath : assets.cssPath;
      return path === null ? undefined : { path, hash: assets.hash };
    },
    getBrandingAsset(id: string, variant: PluginBrandingAssetVariant) {
      const set = store.getEffectiveBrandingAssets(id);
      const asset =
        variant === "icon"
          ? set?.compactIcon
          : variant === "logo-dark"
            ? set?.logoDark
            : set?.logo;
      return asset ? assetPayload(asset) : undefined;
    },
    getIconAsset(id: string, name: string) {
      const asset = store.getEffectiveBrandingAssets(id)?.icons.get(name);
      return asset ? assetPayload(asset) : undefined;
    },
    listHostArtifactGenerations: () =>
      store.listLoadedHostArtifactGenerations(),
    handleHostWorkerExit(args: {
      authenticatedHostId: string;
      pluginId: string;
      generation: string;
    }) {
      const plugin = store.getLoaded(args.pluginId);
      const artifact = store.getHostArtifact(args.pluginId);
      if (!plugin || !artifact || artifact.generation !== args.generation)
        return;
      for (const handler of [...plugin.handle.hostWorkerExitHandlers]) {
        void runtime.invokeWrapped(
          args.pluginId,
          "host worker exit",
          async () => handler({ hostId: args.authenticatedHostId }),
        );
      }
    },
    handleHostSignal: (args: Parameters<typeof dispatchHostSignal>[1]) =>
      dispatchHostSignal(ctx, args),
    async getSettings(id: string) {
      const plugin = store.getLoaded(id);
      if (!plugin) return undefined;
      return buildPluginSettingsView({
        db: deps.db,
        dataDir: deps.dataDir,
        pluginId: id,
        descriptors: plugin.handle.settings.descriptors,
      });
    },
    updateSettings: (id: string, values: Record<string, unknown>) =>
      updatePluginSettings(ctx, id, values),
  };
}

function buildInstallSurface(args: {
  ctx: ServiceContext;
  registration: ReturnType<typeof createPluginRegistration>;
  managedArtifacts: ReturnType<typeof createManagedPluginArtifacts>;
}) {
  const { ctx, registration, managedArtifacts } = args;
  const { locks } = ctx.runtime;
  return {
    install: (
      source: string,
      selection: PluginSourceSelection,
    ): Promise<InstalledPlugin> =>
      locks.withOperation(locks.registrationKey, async () => {
        const parsed = parsePluginSource(source);
        if (parsed.kind === "git") {
          return managedArtifacts.installGitSource(parsed, source, selection);
        }
        if (parsed.kind === "path") {
          return registration.installPathSource(parsed.path, selection);
        }
        if (selection.kind !== "root") {
          throw new Error(
            `install refused: ${selection.kind === "entry" ? "--plugin" : "--subdirectory"} applies to git: and path: sources only`,
          );
        }
        if (parsed.kind === "builtin") {
          return registration.installBuiltinSource(parsed);
        }
        registration.refuseBuiltinShadow(Domain.derivePluginId(parsed.name));
        return managedArtifacts.installNpmSource(parsed, source);
      }),
    installOfficialPlugin: (name: string): Promise<InstalledPlugin> =>
      locks.withOperation(locks.registrationKey, async () => {
        const bundled = ctx.bundledPlugins.find(
          (plugin) => plugin.name === name && !plugin.autoInstall,
        );
        if (bundled === undefined) {
          throw new Error(`unknown official plugin "${name}"`);
        }
        return registration.installBuiltinSource({ kind: "builtin", name });
      }),
    installCatalogPlugin: (entry: {
      marketplace: string;
      entryId: string;
      pluginId: string;
      source: string;
      selection: PluginSourceSelection;
      npmRegistry?: string;
      expectedGitCommit?: string;
      expectedNpmVersion?: string;
      expectedNpmIntegrity?: string;
    }): Promise<InstalledPlugin> =>
      locks.withOperation(locks.registrationKey, async () => {
        const parsed = parsePluginSource(entry.source);
        const installCtx: InstallContext = {
          provenance: {
            kind: "catalog",
            marketplace: entry.marketplace,
            entryId: entry.entryId,
          },
          expectedPluginId: entry.pluginId,
          ...(entry.npmRegistry !== undefined && {
            npmRegistry: entry.npmRegistry,
          }),
          ...(entry.expectedGitCommit !== undefined && {
            expectedGitCommit: entry.expectedGitCommit,
          }),
          ...(entry.expectedNpmVersion !== undefined && {
            expectedNpmVersion: entry.expectedNpmVersion,
          }),
          ...(entry.expectedNpmIntegrity !== undefined && {
            expectedNpmIntegrity: entry.expectedNpmIntegrity,
          }),
        };
        if (parsed.kind === "git") {
          return managedArtifacts.installGitSource(
            parsed,
            entry.source,
            entry.selection,
            installCtx,
          );
        }
        if (parsed.kind === "npm") {
          if (entry.selection.kind !== "root") {
            throw new Error(
              `catalog entry "${entry.entryId}" selects a subdirectory of an npm package`,
            );
          }
          registration.refuseBuiltinShadow(Domain.derivePluginId(parsed.name));
          return managedArtifacts.installNpmSource(
            parsed,
            entry.source,
            installCtx,
          );
        }
        throw new Error(
          `catalog entry "${entry.entryId}" has an unsupported source "${entry.source}"`,
        );
      }),
    resolveCatalogNpmSource: (
      planArgs: Parameters<
        typeof managedArtifacts.resolveNpmCandidateForPlan
      >[0],
    ) => managedArtifacts.resolveNpmCandidateForPlan(planArgs),
    resolveCatalogGitSource: (entry: {
      marketplace: string;
      entryId: string;
      pluginId: string;
      source: string;
      selection: PluginSourceSelection;
    }) =>
      managedArtifacts.resolveGitCandidateForPlan({
        source: entry.source,
        selection: entry.selection,
        context: {
          provenance: {
            kind: "catalog",
            marketplace: entry.marketplace,
            entryId: entry.entryId,
          },
          expectedPluginId: entry.pluginId,
        },
      }),
    installPath: (path: string): Promise<InstalledPlugin> =>
      locks.withOperation(locks.registrationKey, () =>
        registration.installPathSource(path, ROOT_PLUGIN_SOURCE_SELECTION),
      ),
  };
}

async function runInstallHandlers(
  ctx: ServiceContext,
  id: string,
): Promise<void> {
  const plugin = ctx.runtime.store.getLoaded(id);
  if (plugin === undefined) return;
  const handlers = [...plugin.handle.installHandlers];
  if (handlers.length === 0) return;
  const run = (async () => {
    for (const handler of handlers) {
      await ctx.runtime.invokeWrapped(id, "install handler", handler);
    }
  })();
  if (!(await settledWithin(run, ctx.installHandlerTimeoutMs))) {
    ctx.deps.logger.warn(
      `[plugin:${id}] install handlers were still running after ${ctx.installHandlerTimeoutMs / 1000}s; the install finished without waiting for them`,
    );
  }
}

async function startPluginService(args: {
  ctx: ServiceContext;
  registration: ReturnType<typeof createPluginRegistration>;
  activation: ReturnType<typeof createPluginActivation>;
}): Promise<void> {
  const { ctx, registration, activation } = args;
  const { deps, runtime } = ctx;
  ctx.heldTurnFailures = new Map();
  let settle = () => {};
  ctx.heldTurnFailuresSettled = new Promise((resolve) => (settle = resolve));
  let markLoaded = () => {};
  ctx.startupLoad = new Promise((resolve) => (markLoaded = resolve));
  ctx.startupDeadline = performance.now() + STARTUP_PROVIDER_ENV_WAIT_MS;
  try {
    await registration.backfillNormalizedPluginRegistrations();
    await runtime.locks.withOperation(
      runtime.locks.registrationKey,
      async () => {
        for (const artifact of Db.listPendingGitPluginArtifacts(deps.db)) {
          await runtime.locks.withArtifact(artifact.path, () =>
            recoverInterruptedGitPluginPromotion(artifact.path),
          );
        }
        await activation.recoverIncompletePluginRollbacks();
      },
    );
    await registration.reconcileBundled();
    await runtime.loadAll();
  } finally {
    ctx.startupLoad = null;
    markLoaded();
    const held = [...(ctx.heldTurnFailures ?? [])];
    ctx.heldTurnFailures = null;
    void Promise.all(
      held.map(([threadId, requestId]) =>
        runtime.emitThreadEvent("turn.failed", () => {
          if (Db.getThread(deps.db, threadId)?.status !== "error") return null;
          const event = buildTurnFailedEvent(deps.db, threadId);
          return event?.requestId === requestId ? event : null;
        }),
      ),
    ).then(() => {
      ctx.heldTurnFailuresSettled = null;
      settle();
    });
  }
  await runtime.locks.withOperation(
    runtime.locks.registrationKey,
    activation.runArtifactGc,
  );
  if (deps.watchBuiltinPluginSources) startBuiltinSourceWatchers(ctx);
  await ctx.syncCliSkill();
  ctx.notifyPluginsChanged();
  ctx.usage.start();
}

function buildServiceSubsystems(ctx: ServiceContext) {
  const {
    deps,
    bundledPlugins,
    runtime,
    list,
    syncCliSkill,
    notifyPluginsChanged,
  } = ctx;
  const now = deps.now ?? Date.now;
  const scheduleStabilizationWindow =
    deps.scheduleStabilizationWindow ??
    ((durationMs: number, onElapsed: () => void) => {
      const timer = setTimeout(onElapsed, durationMs);
      return () => clearTimeout(timer);
    });
  let validateInstallDir!: (
    args: RegisterInstalledArgs,
  ) => Promise<PluginManifest>;
  const registration = createPluginRegistration({
    deps,
    runtime,
    bundledPlugins,
    validateInstallDir: (args) => validateInstallDir(args),
    syncCliSkill,
    notifyPluginsChanged,
    list,
    runInstallHandlers: (id) => runInstallHandlers(ctx, id),
  });
  const activation = createPluginActivation({
    deps,
    runtime,
    registration,
    now,
    artifactRetentionMs:
      deps.artifactRetentionMs ?? DEFAULT_ARTIFACT_RETENTION_MS,
    stabilizationWindowMs:
      deps.stabilizationWindowMs ?? DEFAULT_STABILIZATION_WINDOW_MS,
    scheduleStabilizationWindow,
    syncCliSkill,
    notifyPluginsChanged,
  });
  const managedArtifacts = createManagedPluginArtifacts({
    deps,
    runtime,
    registration,
    activateManagedUpdate: activation.activateManagedUpdate,
  });
  validateInstallDir = managedArtifacts.validateInstallDir;
  const pluginUpdates = createPluginUpdates({
    deps,
    runtime,
    registration,
    notifyPluginsChanged,
    managedArtifacts,
    runArtifactGc: activation.runArtifactGc,
  });
  return { registration, activation, managedArtifacts, pluginUpdates };
}

export function createPluginService(deps: Internal.PluginServiceDeps) {
  const bundledPlugins =
    deps.bundledPlugins ?? listBundledPluginRegistrations();
  let ctx!: ServiceContext;
  const list = () => buildInstalledPluginList(ctx);
  const syncCliSkill = async () => {
    try {
      await syncPluginCommandsSkill(deps.dataDir, collectCliContributions(ctx));
    } catch (error) {
      deps.logger.warn(
        `failed to sync the plugin-commands skill: ${errorMessage(error)}`,
      );
    }
  };
  const notifyPluginsChanged = () => {
    invalidateCommandCatalog();
    const changes: Domain.SystemChangeKind[] = ["plugins-changed"];
    const rev = deps.providerRegistry?.getRegistrationRevision();
    if (rev !== undefined && rev !== ctx.lastNotifiedProviderRevision) {
      ctx.lastNotifiedProviderRevision = rev;
      changes.push("provider-registrations-changed");
    }
    deps.hub.notifySystem(changes);
  };
  const runtime = createPluginRuntime({
    deps,
    includedBuiltinNames: new Set(
      bundledPlugins.filter((p) => p.autoInstall).map((p) => p.name),
    ),
    machineEnrollments: deps.machineEnrollments ?? null,
    settingsChanged: notifyPluginsChanged,
    loadRetried: () => void syncCliSkill().then(notifyPluginsChanged),
  });
  ctx = {
    deps,
    bundledPlugins,
    runtime,
    usage: createPluginUsageTelemetry({ telemetry: deps.telemetry, list }),
    installHandlerTimeoutMs:
      deps.installHandlerTimeoutMs ?? DEFAULT_INSTALL_HANDLER_TIMEOUT_MS,
    mentionSearchTimeoutMs:
      deps.mentionSearchTimeoutMs ?? DEFAULT_MENTION_SEARCH_TIMEOUT_MS,
    mentionResolveTimeoutMs:
      deps.mentionResolveTimeoutMs ?? DEFAULT_MENTION_RESOLVE_TIMEOUT_MS,
    providerEnvResolveTimeoutMs:
      deps.providerEnvResolveTimeoutMs ??
      DEFAULT_PROVIDER_ENV_RESOLVE_TIMEOUT_MS,
    builtinSourceWatchers: [],
    marketplaceManifestCache: new Map(),
    lastNotifiedProviderRevision:
      deps.providerRegistry?.getRegistrationRevision() ?? 0,
    heldTurnFailures: null,
    heldTurnFailuresSettled: null,
    startupLoad: null,
    startupDeadline: 0,
    list,
    syncCliSkill,
    notifyPluginsChanged,
  };
  const { registration, activation, managedArtifacts, pluginUpdates } =
    buildServiceSubsystems(ctx);
  const invokeIsolated = async <T>(
    pluginId: string,
    label: string,
    run: () => Promise<T>,
  ): Promise<PluginHookInvocation<T>> => {
    const outcome = await runtime.invokeWrapped(pluginId, label, run);
    return outcome.ok
      ? { ok: true, value: outcome.value }
      : { ok: false, error: outcome.error };
  };
  return {
    isBuiltin: runtime.isBuiltinPluginId,
    events: buildThreadEvents(ctx),
    hooks: {
      listHooks: runtime.providers.listHooks,
      invokeHook: invokeIsolated,
      decisionTimeoutMs: DEFAULT_PLUGIN_HOOK_TIMEOUT_MS,
    } satisfies PluginHookProvider,
    environmentProviders: {
      listEnvironmentCompositions:
        runtime.providers.listEnvironmentCompositions,
      listEnvironmentProviders: runtime.providers.listEnvironmentProviders,
      getEnvironmentProvider: runtime.providers.getEnvironmentProvider,
      invokeProvider: invokeIsolated,
      decisionTimeoutMs: DEFAULT_PLUGIN_HOOK_TIMEOUT_MS,
    } satisfies PluginEnvironmentProviderBridge,
    machineProviders: {
      listMachineProviders: runtime.providers.listMachineProviders,
      getMachineProvider: runtime.providers.getMachineProvider,
      invokeProvider: invokeIsolated,
      decisionTimeoutMs: DEFAULT_PLUGIN_HOOK_TIMEOUT_MS,
    } satisfies PluginMachineProviderBridge,
    serverAccessProviders: {
      list: runtime.providers.listServerAccessProviders,
      invoke: async <T>(
        pluginId: string,
        run: () => Promise<T>,
      ): Promise<T> => {
        const outcome = await runtime.invokeWrapped(
          pluginId,
          "server access",
          run,
        );
        if (outcome.ok) return outcome.value;
        const reason = redactSecrets(outcome.error, []).trim().slice(0, 300);
        throw new Error(
          reason
            ? `Server access provider failed: ${reason}`
            : "Server access provider failed",
        );
      },
    } satisfies ServerAccessBridge,
    bindSdk: runtime.bindSdk,
    start: () => startPluginService({ ctx, registration, activation }),
    async stop() {
      ctx.usage.stop();
      for (const watcher of ctx.builtinSourceWatchers.splice(0)) {
        watcher.close();
      }
      await runtime.disposeAll();
      await syncCliSkill();
      notifyPluginsChanged();
    },
    handleUncaughtException: runtime.handleUncaughtException,
    list,
    ...buildInstallSurface({ ctx, registration, managedArtifacts }),
    ...pluginUpdates,
    remove: (id: string) => removePlugin(ctx, id),
    setEnabled: (id: string, enabled: boolean) =>
      setPluginEnabled(ctx, id, enabled),
    reload: (id?: string) => reloadPlugins(ctx, id),
    getSafeMode: () => Db.getPluginSafeMode(deps.db),
    setSafeMode: (enabled: boolean) => updatePluginSafeMode(ctx, enabled),
    ...buildThemesAndHostSurface(ctx),
    ...buildWireSurface(ctx),
    ...buildAgentAndScheduleSurface(ctx),
  };
}

export type PluginService = ReturnType<typeof createPluginService>;
