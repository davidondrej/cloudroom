import * as Db from "@cloudroom/db";
import {
  CURATED_PLUGIN_MARKETPLACE_NAME,
  type InstalledPlugin,
  type PluginSourceSelection,
} from "@cloudroom/server-contract";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { BUNDLED_MARKETPLACE_NAME } from "../plugin-catalog/marketplace-manifest.js";
import type { TelemetryEvent } from "../system/telemetry.js";
import { isCloudroomLowMemoryMode } from "../system/low-memory-mode.js";
import { isRoomManagedWorkspacePath } from "../threads/workspace-paths.js";
import {
  BUNDLED_PLUGINS,
  RENAMED_BUILTIN_PLUGINS,
  RETIRED_BUNDLED_PLUGIN_NAMES,
  STREAMER_MODE_PLUGIN,
  builtinPluginSource,
  type BundledPluginRegistration,
} from "./builtin-registry.js";
import { resolveSelectedSubdirectory } from "./collection-manifest.js";
import { gitRefNameForRow, gitSelectorForRow } from "./git-source-intent.js";
import * as Sources from "./install-sources.js";
import type {
  InstallRegistrationIdentity,
  RegisterInstalledArgs,
} from "./managed-plugin-artifacts.js";
import { readPluginManifest, type PluginManifest } from "./manifest.js";
import { forgetMutableRoot, type PluginRuntime } from "./plugin-runtime.js";
import type { PluginServiceDeps } from "./plugin-service-internal.js";
import * as Resolver from "./update-resolver.js";

const EMPTY_PLUGIN_UPDATE_STATE = Object.freeze({
  lastCheckAt: null,
  availableCompatibleVersion: null,
  newestIncompatibleVersion: null,
  statusDetail: null,
});

const BUNDLED_NAMES_BY_ID = new Map(
  BUNDLED_PLUGINS.map((plugin) => [plugin.pluginId, plugin.name]),
);

const SOURCE_FINGERPRINT_FIELDS = [
  "source",
  "provenance",
  "catalogEntryId",
  "catalogMarketplaceName",
  "sourceKind",
  "sourcePath",
  "sourceBuiltinName",
  "sourceNpmPackage",
  "sourceNpmRegistry",
  "sourceNpmRequestedSpec",
  "sourceNpmSpecKind",
  "sourceGitUrl",
  "sourceGitSubdirectory",
  "sourceGitRequestedRef",
  "sourceGitRefKind",
  "sourceGitRange",
  "sourceGitTagPrefix",
  "sourceGitResolvedTag",
] as const satisfies readonly (keyof Db.InstalledPluginRow)[];

const ACTIVATION_COMPARE_FIELDS = [
  ...SOURCE_FINGERPRINT_FIELDS,
  "npmResolvedVersion",
  "npmIntegrity",
  "gitResolvedCommit",
  "activeArtifactId",
  "rootDir",
  "version",
  "enabled",
] as const satisfies readonly (keyof Db.InstalledPluginRow)[];

/** Telemetry names only plugins from Cloudroom's own catalogs; others stay private. */
export function isPublicPlugin(
  kind: Db.PluginProvenance["kind"],
  marketplace: string | undefined,
): boolean {
  return (
    kind === "builtin" ||
    (kind === "catalog" &&
      (marketplace === CURATED_PLUGIN_MARKETPLACE_NAME ||
        marketplace === BUNDLED_MARKETPLACE_NAME))
  );
}

export function pluginInstalledTelemetryEvent(
  pluginId: string,
  provenance: Db.PluginProvenance,
  sourceIntent: Db.PluginSourceIntent,
): Extract<TelemetryEvent, { name: "plugin_installed" }> {
  const marketplace =
    provenance.kind === "catalog" ? provenance.marketplace : undefined;
  const isPublic = isPublicPlugin(provenance.kind, marketplace);
  return {
    name: "plugin_installed",
    properties: {
      plugin_id: isPublic ? pluginId : null,
      provenance: provenance.kind,
      marketplace:
        isPublic && provenance.kind === "catalog"
          ? provenance.marketplace
          : null,
      source_kind: sourceIntent.kind,
    },
  };
}

interface PluginRegistrationContext {
  deps: PluginServiceDeps;
  runtime: PluginRuntime;
  bundledPlugins: readonly BundledPluginRegistration[];
  validateInstallDir: (args: RegisterInstalledArgs) => Promise<PluginManifest>;
  syncCliSkill: () => Promise<void>;
  notifyPluginsChanged: () => void;
  list: () => InstalledPlugin[];
  runInstallHandlers: (id: string) => Promise<void>;
}

const emptyPluginUpdateState = () => EMPTY_PLUGIN_UPDATE_STATE;

function refuseBuiltinShadow(pluginId: string): void {
  const bundledName = BUNDLED_NAMES_BY_ID.get(pluginId);
  if (bundledName === undefined) return;
  throw new Error(
    `install refused: plugin id "${pluginId}" is reserved by the bundled plugin "${bundledName}"; install "builtin:${bundledName}" instead`,
  );
}

function catalogMarketplaceOf(row: Db.InstalledPluginRow): string {
  return row.catalogMarketplaceName ?? CURATED_PLUGIN_MARKETPLACE_NAME;
}

function rowMatchesInstallSource(
  row: Db.InstalledPluginRow,
  provenance: Db.PluginProvenance,
  intent: Db.PluginSourceIntent,
): boolean {
  if (row.provenance !== provenance.kind || row.sourceKind !== intent.kind) {
    return false;
  }
  if (
    provenance.kind === "catalog" &&
    (row.catalogEntryId !== provenance.entryId ||
      catalogMarketplaceOf(row) !== provenance.marketplace)
  ) {
    return false;
  }
  if (intent.kind === "path") return row.sourcePath === intent.canonicalPath;
  if (intent.kind === "builtin") return row.sourceBuiltinName === intent.name;
  if (intent.kind === "npm") {
    return (
      row.sourceNpmPackage === intent.packageName &&
      row.sourceNpmRegistry === intent.registry &&
      row.sourceNpmRequestedSpec === intent.requestedSpec &&
      row.sourceNpmSpecKind === intent.specKind
    );
  }
  const selector = gitSelectorForRow(row);
  if (
    row.sourceGitUrl !== intent.url ||
    row.sourceGitSubdirectory !== intent.subdirectory ||
    selector === null
  ) {
    return false;
  }
  return selector.kind === "ref"
    ? intent.selector.kind === "ref" &&
        selector.ref === intent.selector.ref &&
        selector.refKind === intent.selector.refKind
    : intent.selector.kind === "range" &&
        selector.range === intent.selector.range &&
        selector.tagPrefix === intent.selector.tagPrefix;
}

function registrationMatchesForActivation(
  current: Db.InstalledPluginRow,
  expected: Db.InstalledPluginRow,
): boolean {
  return ACTIVATION_COMPARE_FIELDS.every((f) => current[f] === expected[f]);
}

function sourceFingerprint(row: Db.InstalledPluginRow): string {
  const out: Record<string, unknown> = {};
  for (const field of SOURCE_FINGERPRINT_FIELDS) out[field] = row[field];
  return JSON.stringify(out);
}

function pathSourceMoveFrom(
  existing: Db.InstalledPluginRow | undefined,
  identity: InstallRegistrationIdentity,
): Db.InstalledPluginRow | undefined {
  return existing !== undefined &&
    existing.provenance === "direct" &&
    existing.sourceKind === "path" &&
    identity.provenance.kind === "direct" &&
    identity.sourceIntent.kind === "path" &&
    existing.sourcePath !== identity.sourceIntent.canonicalPath
    ? existing
    : undefined;
}

function assertInstallRegistrationAvailable(
  existing: Db.InstalledPluginRow | undefined,
  identity: InstallRegistrationIdentity,
  pluginId: string,
): void {
  if (existing === undefined) return;
  if (
    !rowMatchesInstallSource(
      existing,
      identity.provenance,
      identity.sourceIntent,
    ) &&
    pathSourceMoveFrom(existing, identity) === undefined
  ) {
    throw new Error(
      `plugin id "${pluginId}" is already installed from ${existing.source}; remove it first`,
    );
  }
  if (
    identity.provenance.kind === "catalog" ||
    identity.sourceIntent.kind === "npm" ||
    identity.sourceIntent.kind === "git"
  ) {
    throw new Error(
      `plugin "${pluginId}" is already installed; use \`room-cli plugin update ${pluginId}\` or remove it before reinstalling`,
    );
  }
}

function sameDirectory(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return a === b;
  }
}

function moveStartFailure(
  ctx: PluginRegistrationContext,
  pluginId: string,
): string | null {
  const runtime = ctx.runtime.store.getStatus(pluginId);
  if (runtime === undefined) return "plugin reported no status";
  if (
    runtime.status === "running" ||
    runtime.status === "disabled" ||
    runtime.status === "needs-configuration"
  ) {
    return null;
  }
  return runtime.detail ?? `plugin status is ${runtime.status}`;
}

function npmIntentForRow(
  ctx: PluginRegistrationContext,
  row: Db.InstalledPluginRow,
): Resolver.NpmSourceIntentForResolution {
  if (
    row.sourceKind !== "npm" ||
    row.sourceNpmPackage === null ||
    row.sourceNpmRegistry === null ||
    row.sourceNpmRequestedSpec === null
  ) {
    throw new Error(`plugin "${row.id}" has corrupt normalized npm state`);
  }
  let specKind = row.sourceNpmSpecKind;
  if (specKind === null) {
    const parsed = Sources.parsePluginSource(
      row.sourceNpmRequestedSpec.length === 0
        ? `npm:${row.sourceNpmPackage}`
        : `npm:${row.sourceNpmPackage}@${row.sourceNpmRequestedSpec}`,
    );
    if (parsed.kind !== "npm") {
      throw new Error(`plugin "${row.id}" has corrupt normalized npm state`);
    }
    specKind = parsed.specKind;
    if (
      !Db.setInstalledPluginSourceClassification(ctx.deps.db, row.id, {
        kind: "npm",
        specKind,
      })
    ) {
      throw new Error(`plugin "${row.id}" disappeared during normalization`);
    }
  }
  return {
    packageName: row.sourceNpmPackage,
    registry: row.sourceNpmRegistry,
    requestedSpec: row.sourceNpmRequestedSpec,
    specKind,
  };
}

function installedUpdateVersion(
  row: Db.InstalledPluginRow,
): Resolver.PluginResolvedUpdateVersion {
  if (row.sourceKind === "npm") {
    if (row.sourceNpmPackage === null || row.npmResolvedVersion === null) {
      throw new Error(`plugin "${row.id}" has corrupt normalized npm state`);
    }
    return {
      version: row.npmResolvedVersion,
      display: `${row.sourceNpmPackage}@${row.npmResolvedVersion}`,
    };
  }
  if (row.sourceKind === "git") {
    const ref = gitRefNameForRow(row);
    if (
      row.sourceGitUrl === null ||
      ref === null ||
      row.gitResolvedCommit === null
    ) {
      throw new Error(`plugin "${row.id}" has corrupt normalized git state`);
    }
    return Resolver.gitResolvedVersion({
      url: row.sourceGitUrl,
      ref,
      commit: row.gitResolvedCommit,
    });
  }
  return { version: row.version, display: row.source };
}

function provenanceForRow(row: Db.InstalledPluginRow): Db.PluginProvenance {
  if (row.provenance !== "catalog") return { kind: row.provenance };
  if (row.catalogEntryId === null) {
    throw new Error(`plugin "${row.id}" has corrupt catalog provenance`);
  }
  return {
    kind: "catalog",
    marketplace: catalogMarketplaceOf(row),
    entryId: row.catalogEntryId,
  };
}

function sourceIntentForRow(
  ctx: PluginRegistrationContext,
  row: Db.InstalledPluginRow,
): Db.PluginSourceIntent {
  if (row.sourceKind === "path" && row.sourcePath !== null) {
    return { kind: "path", canonicalPath: row.sourcePath };
  }
  if (row.sourceKind === "builtin" && row.sourceBuiltinName !== null) {
    return { kind: "builtin", name: row.sourceBuiltinName };
  }
  if (row.sourceKind === "npm") {
    return { kind: "npm", ...npmIntentForRow(ctx, row) };
  }
  if (row.sourceKind === "git") {
    const selector = gitSelectorForRow(row);
    if (row.sourceGitUrl !== null && selector !== null) {
      return {
        kind: "git",
        url: row.sourceGitUrl,
        subdirectory: row.sourceGitSubdirectory,
        selector,
      };
    }
  }
  throw new Error(`plugin "${row.id}" has corrupt normalized source intent`);
}

function exactResolutionForRow(
  row: Db.InstalledPluginRow,
): Db.PluginExactResolution {
  if (row.sourceKind === "path" || row.sourceKind === "builtin") {
    return { kind: row.sourceKind };
  }
  if (
    row.sourceKind === "npm" &&
    row.npmResolvedVersion !== null &&
    row.npmIntegrity !== null
  ) {
    return {
      kind: "npm",
      version: row.npmResolvedVersion,
      integrity: row.npmIntegrity,
    };
  }
  if (row.sourceKind === "git" && row.gitResolvedCommit !== null) {
    return { kind: "git", commit: row.gitResolvedCommit };
  }
  throw new Error(`plugin "${row.id}" has corrupt exact resolution`);
}

function restoreRegistration(
  ctx: PluginRegistrationContext,
  row: Db.InstalledPluginRow,
): void {
  Db.upsertInstalledPlugin(ctx.deps.db, {
    id: row.id,
    source: row.source,
    provenance: provenanceForRow(row),
    sourceIntent: sourceIntentForRow(ctx, row),
    exactResolution: exactResolutionForRow(row),
    updateState: {
      lastCheckAt: row.lastUpdateCheckAt,
      availableCompatibleVersion: row.availableCompatibleVersion,
      newestIncompatibleVersion: row.newestIncompatibleVersion,
      statusDetail: row.updateStatusDetail,
    },
    activeArtifactId: row.activeArtifactId,
    rootDir: row.rootDir,
    version: row.version,
    enabled: row.enabled,
  });
}

function bundledPluginProvenance(
  plugin: BundledPluginRegistration,
  existing?: Db.InstalledPluginRow,
): Db.PluginProvenance {
  if (
    existing?.provenance === "catalog" &&
    (catalogMarketplaceOf(existing) === CURATED_PLUGIN_MARKETPLACE_NAME ||
      catalogMarketplaceOf(existing) === BUNDLED_MARKETPLACE_NAME)
  ) {
    return {
      kind: "catalog",
      marketplace: BUNDLED_MARKETPLACE_NAME,
      entryId: plugin.name,
    };
  }
  return plugin.autoInstall
    ? { kind: "builtin" }
    : {
        kind: "catalog",
        marketplace: BUNDLED_MARKETPLACE_NAME,
        entryId: plugin.name,
      };
}

async function registerInstalled(
  ctx: PluginRegistrationContext,
  args: RegisterInstalledArgs,
): Promise<InstalledPlugin> {
  const { deps, runtime } = ctx;
  const initialManifest =
    args.preparedManifest ?? (await readPluginManifest(args.rootDir));
  const safeModeRefusal = runtime.safeModeActivationRefusal({
    pluginId: initialManifest.id,
    provenance: args.provenance.kind,
    builtinName:
      args.sourceIntent.kind === "builtin" ? args.sourceIntent.name : null,
    action: "install",
  });
  if (safeModeRefusal !== null) throw new Error(safeModeRefusal);
  assertInstallRegistrationAvailable(
    Db.getInstalledPlugin(deps.db, initialManifest.id),
    args,
    initialManifest.id,
  );
  if (
    args.provenance.kind !== "builtin" &&
    args.sourceIntent.kind !== "builtin"
  ) {
    refuseBuiltinShadow(initialManifest.id);
  }
  if (args.refuseEngineMismatch) {
    const engineProblem = runtime.checkPluginSdkRange(initialManifest);
    if (engineProblem !== undefined) {
      throw new Error(
        `install refused: plugin "${initialManifest.id}" ${engineProblem}`,
      );
    }
  }
  const manifest = args.validated
    ? initialManifest
    : await ctx.validateInstallDir(args);
  let isFreshInstall = false;
  await runtime.locks.withLifecycle(manifest.id, async () => {
    const existing = Db.getInstalledPlugin(deps.db, manifest.id);
    isFreshInstall = existing === undefined;
    assertInstallRegistrationAvailable(existing, args, manifest.id);
    const movedFrom = pathSourceMoveFrom(existing, args);
    await runtime.disposeOne(manifest.id);
    try {
      await args.beforePersist?.();
      Db.upsertInstalledPlugin(deps.db, {
        id: manifest.id,
        source: args.source,
        provenance: args.provenance,
        sourceIntent: args.sourceIntent,
        exactResolution: args.exactResolution,
        updateState: emptyPluginUpdateState(),
        activeArtifactId: args.activeArtifactId ?? null,
        rootDir: args.rootDir,
        version: manifest.version,
        enabled: movedFrom?.enabled ?? true,
      });
      Db.markInstalledPluginChanged(deps.db, manifest.id);
      await runtime.loadOne(manifest.id);
      if (movedFrom !== undefined) {
        const failure = moveStartFailure(ctx, manifest.id);
        if (failure !== null) {
          throw new Error(
            `plugin "${manifest.id}" failed to start from ${args.source}: ${failure}; the install at ${movedFrom.source} was kept`,
          );
        }
      }
    } catch (error) {
      if (movedFrom !== undefined) {
        await runtime.disposeOne(manifest.id);
        restoreRegistration(ctx, movedFrom);
      }
      await runtime.loadOne(manifest.id);
      throw error;
    }
    if (movedFrom !== undefined) {
      if (!sameDirectory(movedFrom.rootDir, args.rootDir)) {
        forgetMutableRoot(movedFrom.rootDir);
      }
      deps.logger.info(
        `plugin ${manifest.id} source moved from ${movedFrom.source} to ${args.source}; settings, secrets, and schedules were kept`,
      );
    }
  });
  await ctx.syncCliSkill();
  ctx.notifyPluginsChanged();
  if (isFreshInstall) await ctx.runInstallHandlers(manifest.id);
  const entry = ctx.list().find((plugin) => plugin.id === manifest.id);
  if (!entry) throw new Error(`plugin ${manifest.id} missing after install`);
  deps.telemetry.capture(
    pluginInstalledTelemetryEvent(
      manifest.id,
      args.provenance,
      args.sourceIntent,
    ),
  );
  return entry;
}

async function installPathSource(
  ctx: PluginRegistrationContext,
  path: string,
  selection: PluginSourceSelection,
): Promise<InstalledPlugin> {
  const checkoutDir = resolve(path);
  const subdirectory = await resolveSelectedSubdirectory({
    checkoutDir,
    selection,
    sourceLabel: checkoutDir,
  });
  const rootDir =
    subdirectory === null
      ? checkoutDir
      : await Sources.realPathInside(
          checkoutDir,
          Sources.pluginRootDir(checkoutDir, subdirectory),
          "plugin subdirectory",
        );
  if (
    isRoomManagedWorkspacePath({ dataDir: ctx.deps.dataDir, path: rootDir }) ||
    Db.findProviderEnvironmentContainingPath(ctx.deps.db, rootDir) !== null
  ) {
    ctx.deps.logger.warn(
      `plugin "${rootDir}" is installed from inside a Cloudroom-managed workspace; ` +
        "its source will be deleted when that environment is destroyed (e.g. when the owning thread is archived). " +
        "Reinstall from a stable path outside the managed workspace to avoid losing it.",
    );
  }
  return registerInstalled(ctx, {
    rootDir,
    source: `path:${rootDir}`,
    provenance: { kind: "direct" },
    sourceIntent: { kind: "path", canonicalPath: rootDir },
    exactResolution: { kind: "path" },
    refuseEngineMismatch: false,
    validated: false,
  });
}

async function reconcileBundled(ctx: PluginRegistrationContext): Promise<void> {
  const { deps, bundledPlugins } = ctx;
  for (const renamed of RENAMED_BUILTIN_PLUGINS) {
    Db.renameBuiltinPlugin(deps.db, renamed);
  }
  for (const row of Db.listInstalledPlugins(deps.db)) {
    const name = row.sourceKind === "builtin" ? row.sourceBuiltinName : null;
    if (
      name !== null &&
      RETIRED_BUNDLED_PLUGIN_NAMES.has(name) &&
      !bundledPlugins.some((bundled) => bundled.name === name)
    ) {
      Db.markInstalledPluginRemoved(deps.db, row.id);
      deps.logger.info(
        `plugin ${row.id} is no longer part of the app; removed`,
      );
    }
  }
  for (const bundled of bundledPlugins) {
    let manifest: PluginManifest;
    try {
      manifest = await readPluginManifest(bundled.rootDir);
    } catch (error) {
      deps.logger.warn(
        `bundled plugin ${bundled.name} is unavailable: ${error instanceof Error ? error.message : String(error)}`,
      );
      continue;
    }
    const existing = Db.getInstalledPluginRegistration(deps.db, manifest.id);
    const provenance = bundledPluginProvenance(bundled, existing);
    const removed =
      existing?.removedAt !== null && existing?.removedAt !== undefined;
    const restore =
      removed &&
      bundled.restoreOnWindows === true &&
      (deps.platform ?? process.platform) === "win32" &&
      existing?.sourceKind === "builtin" &&
      existing.sourceBuiltinName === bundled.name;
    if (removed && !restore) continue;
    // v206 and v207 installed Streamer mode for everyone. It stays only where it is on.
    if (
      bundled.name === STREAMER_MODE_PLUGIN &&
      existing?.provenance === "builtin" &&
      !Db.getAppSettings(deps.db).streamerMode
    ) {
      Db.deleteInstalledPlugin(deps.db, manifest.id);
      continue;
    }
    if (!bundled.autoInstall && existing === undefined) continue;
    const builtinIntent: Db.PluginSourceIntent = {
      kind: "builtin",
      name: bundled.name,
    };
    const sameBundled =
      existing?.sourceKind === "builtin" &&
      existing.sourceBuiltinName === bundled.name;
    if (
      existing !== undefined &&
      !sameBundled &&
      !rowMatchesInstallSource(existing, provenance, builtinIntent)
    ) {
      deps.logger.warn(
        `bundled plugin ${bundled.name} resolved to id "${manifest.id}", but that id is already installed from ${existing.source}; skipping bundled reconciliation`,
      );
      continue;
    }
    if (
      existing === undefined ||
      !rowMatchesInstallSource(existing, provenance, builtinIntent) ||
      existing.version !== manifest.version ||
      existing.rootDir !== bundled.rootDir ||
      (bundled.alwaysEnabled === true && !existing.enabled) ||
      restore
    ) {
      const defaultEnabled =
        bundled.name === "keep-awake" && isCloudroomLowMemoryMode()
          ? false
          : bundled.defaultEnabled;
      Db.upsertInstalledPlugin(deps.db, {
        id: manifest.id,
        source: builtinPluginSource(bundled.name),
        provenance,
        sourceIntent: builtinIntent,
        exactResolution: { kind: "builtin" },
        updateState: emptyPluginUpdateState(),
        activeArtifactId: null,
        rootDir: bundled.rootDir,
        version: manifest.version,
        enabled:
          bundled.alwaysEnabled === true ||
          (restore
            ? defaultEnabled
            : (existing?.enabled ?? defaultEnabled)),
      });
    }
  }
}

async function backfillNormalizedPluginRegistrations(
  ctx: PluginRegistrationContext,
): Promise<void> {
  for (const row of Db.listUnnormalizedPluginRegistrations(ctx.deps.db)) {
    const parsed = Sources.parsePluginSource(row.source);
    let sourceIntent: Db.NormalizeLegacyInstalledPluginInput["sourceIntent"];
    let exactResolution: Db.LegacyPluginExactResolution;
    let provenance: Db.PluginProvenance = { kind: "direct" };
    if (parsed.kind === "path") {
      sourceIntent = { kind: "path", canonicalPath: resolve(parsed.path) };
      exactResolution = { kind: "path" };
    } else if (parsed.kind === "builtin") {
      provenance = { kind: "builtin" };
      sourceIntent = { kind: "builtin", name: parsed.name };
      exactResolution = { kind: "builtin" };
    } else if (parsed.kind === "npm") {
      sourceIntent = {
        kind: "npm",
        packageName: parsed.name,
        registry:
          process.env.npm_config_registry ?? "https://registry.npmjs.org",
        requestedSpec: parsed.spec,
        specKind: parsed.specKind,
      };
      exactResolution = {
        kind: "npm",
        version: parsed.specKind === "exact" ? parsed.spec : row.version,
        integrity: null,
      };
    } else {
      const ref =
        parsed.selector.kind === "range" ? parsed.spec : parsed.selector.ref;
      let refKind: Resolver.GitRefKind | null = Sources.isCommitSha(ref)
        ? "commit"
        : null;
      try {
        const remote = await Resolver.resolveGitRef({ url: parsed.url, ref });
        if (remote.outcome === "resolved") refKind = remote.refKind;
      } catch {}
      sourceIntent = {
        kind: "git",
        url: parsed.url,
        subdirectory: null,
        selector: { kind: "ref", ref, refKind },
      };
      let commit: string | null = Sources.isCommitSha(ref) ? ref : null;
      try {
        commit = await Sources.runInstallCommand("git", [
          "-C",
          row.rootDir,
          "rev-parse",
          "HEAD",
        ]);
      } catch {}
      exactResolution = { kind: "git", commit };
    }
    Db.normalizeInstalledPluginRegistration(ctx.deps.db, {
      ...row,
      provenance,
      sourceIntent,
      exactResolution,
      updateState: emptyPluginUpdateState(),
      activeArtifactId: null,
    });
  }
}

export function createPluginRegistration(ctx: PluginRegistrationContext) {
  return {
    assertInstallRegistrationAvailable,
    backfillNormalizedPluginRegistrations: () =>
      backfillNormalizedPluginRegistrations(ctx),
    emptyPluginUpdateState,
    installBuiltinSource(
      parsed: Extract<
        ReturnType<typeof Sources.parsePluginSource>,
        { kind: "builtin" }
      >,
    ): Promise<InstalledPlugin> {
      const bundled = ctx.bundledPlugins.find((p) => p.name === parsed.name);
      if (!bundled) throw new Error(`unknown builtin plugin "${parsed.name}"`);
      return registerInstalled(ctx, {
        rootDir: bundled.rootDir,
        source: builtinPluginSource(parsed.name),
        provenance: bundledPluginProvenance(bundled),
        sourceIntent: { kind: "builtin", name: parsed.name },
        exactResolution: { kind: "builtin" },
        refuseEngineMismatch: false,
        validated: false,
      });
    },
    installPathSource: (path: string, selection: PluginSourceSelection) =>
      installPathSource(ctx, path, selection),
    installedUpdateVersion,
    npmIntentForRow: (row: Db.InstalledPluginRow) => npmIntentForRow(ctx, row),
    provenanceForRow,
    reconcileBundled: () => reconcileBundled(ctx),
    registerInstalled: (args: RegisterInstalledArgs) =>
      registerInstalled(ctx, args),
    registrationMatchesForActivation,
    refuseBuiltinShadow,
    restoreRegistration: (row: Db.InstalledPluginRow) =>
      restoreRegistration(ctx, row),
    sourceFingerprint,
  };
}

export type PluginRegistration = ReturnType<typeof createPluginRegistration>;
