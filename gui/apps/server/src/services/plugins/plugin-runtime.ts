import * as Db from "@cloudroom/db";
import * as Domain from "@cloudroom/domain";
import { HOST_ARTIFACT_MAX_BYTES } from "@cloudroom/host-daemon-contract/protocol";
import {
  HOST_ZOD_SPECIFIER,
  buildPluginApp,
  buildPluginHost,
  isIgnoredPluginDevPath,
} from "@cloudroom/plugin-build";
import type * as Sdk from "@cloudroom/plugin-sdk";
import { experimental_aiServicesHostContract } from "@cloudroom/plugin-sdk/ai-services";
import {
  assertAiServiceRegistrable,
  providerWithoutBridgeMessage,
  type NormalizedPluginProviderDeclaration,
} from "@cloudroom/plugin-sdk/internal/host-policy";
import { createNodeRoomSdk, type RoomSdk } from "@cloudroom/sdk";
import type { PluginRuntimeStatus } from "@cloudroom/server-contract";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import {
  createReadStream,
  createWriteStream,
  existsSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { mkdir, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import { createRequire, registerHooks } from "node:module";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createKeyedLock } from "../lib/async-deduper.js";
import type { MachineEnrollmentService } from "../machines/machine-services.js";
import { buildPluginProviderRegistration } from "../providers/plugin-provider-registration.js";
import type { ProviderInstallRank } from "../providers/provider-registry.js";
import { runEventLoopWork } from "../system/event-loop-work.js";
import { toThreadResponseFromThread } from "../threads/thread-runtime-display.js";
import * as AppBundle from "./app-bundle.js";
import { getPluginBuildToolchain } from "./build-toolchain.js";
import { BUNDLED_PLUGINS } from "./builtin-registry.js";
import { parsePluginSource } from "./install-sources.js";
import { readPluginManifest, type PluginManifest } from "./manifest.js";
import {
  PluginContextStaleError,
  createPluginApi,
  isNeedsConfigurationError,
  type CreatePluginApiOptions,
  type PluginApiHandle,
  type PluginThreadEventName,
  type PluginThreadEventPayloads,
  type RoomPluginApi,
} from "./plugin-api.js";
import type { PluginEnvironmentProviderRecord } from "./plugin-environment-provider-registry.js";
import type { PluginHookRegistration } from "./plugin-hook-registry.js";
import { appendPluginLogLine } from "./plugin-log.js";
import type { PluginMachineProviderRecord } from "./plugin-machine-provider-registry.js";
import {
  createPluginRpcCallerRegistry,
  pluginSdkFetch,
} from "./plugin-rpc-caller.js";
import type {
  LoadedPlugin,
  PluginHostArtifactSnapshot,
  PluginServiceDeps,
  PluginWireLookup,
  ServiceRuntime,
} from "./plugin-service-internal.js";
import { readPluginSettingsValuesSync } from "./plugin-settings.js";
import {
  createPluginStateStore,
  type PluginDevBuildKind,
  type PluginStateStore,
} from "./plugin-state-store.js";
import {
  TimeoutError,
  nextCronRunAt,
  raceTimeout,
  settledWithin,
} from "./plugin-time-box.js";
import {
  isPluginSdkRangeSatisfied,
  pluginSdkRangeProblem,
} from "./sdk-compat.js";

type SafeModeRow = Pick<
  Db.InstalledPluginRow,
  "provenance" | "sourceKind" | "sourceBuiltinName"
>;
type SafeModeEnabledRow = SafeModeRow & Pick<Db.InstalledPluginRow, "enabled">;

interface CandidateApiInputs {
  row: Db.InstalledPluginRow;
  manifest: PluginManifest;
  hostArtifactCandidate: PluginHostArtifactSnapshot | null;
  hostArtifactProblem: string | null;
  brandingAssetCandidate: AppBundle.PluginBrandingAssetSet;
  settingsDescriptorsRef: { current: Sdk.PluginSettingDescriptors };
}

function requireDep<T>(value: T | undefined, message: string): T {
  if (value === undefined) throw new Error(message);
  return value;
}

const CLOUDROOM_PLUGIN_SDK_SPECIFIER = "@cloudroom-dev/plugin-sdk";
const PLUGIN_SDK_SPECIFIER = "@cloudroom/plugin-sdk";
const LEGACY_GET_BB_PLUGIN_SDK_SPECIFIER = "@get-bb/plugin-sdk";
const LEGACY_PLUGIN_SDK_SPECIFIER = "@bb/plugin-sdk";

const currentDir = dirname(fileURLToPath(import.meta.url));
const pluginSdkRuntimePath = join(currentDir, "plugin-sdk-runtime.js");
const hostZodRuntimePath = join(currentDir, "zod-runtime.js");
const hostRequire = createRequire(import.meta.url);
const hostSqliteDir = dirname(
  hostRequire.resolve("better-sqlite3/package.json"),
);
const hostSqliteUrl = pathToFileURL(hostRequire.resolve("better-sqlite3")).href;

const pluginSdkAlias = existsSync(pluginSdkRuntimePath)
  ? pluginSdkAliasFor(pluginSdkRuntimePath)
  : undefined;
const pluginSdkRuntimeUrl =
  pluginSdkAlias === undefined
    ? null
    : pathToFileURL(pluginSdkRuntimePath).href;
const hostZodRuntimeUrl = existsSync(hostZodRuntimePath)
  ? pathToFileURL(hostZodRuntimePath).href
  : null;

const PROVIDER_ICON_CONTENT_TYPES: Record<string, string> = {
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
};

const REGISTRATION_MUTATION_KEY = "plugin-registration-mutations";
const PREVIOUS_INSTANCE_KEPT = "the previous instance is still running";
const PLUGIN_SAFE_MODE_DETAIL = "safe mode is on";

const DEFAULT_LOAD_TIMEOUT_MS = 30_000;
const DEFAULT_SERVICE_STOP_TIMEOUT_MS = 5_000;
const DEFAULT_SERVICE_RESTART_BASE_MS = 1_000;
const SERVICE_RESTART_MAX_MS = 60_000;
const SERVICE_HEALTHY_RESET_MS = 5 * 60_000;
const LOAD_RETRY_ATTEMPTS = 5;
const HANDLER_FAILURE_LOG_INTERVAL_MS = 60_000;

interface MutableRoot {
  id: number;
  epoch: number;
}

const mutableRoots = new Map<string, MutableRoot>();
// A reload can have two instances of the same plugin alive at once.
const managedRoots = new Map<PluginApiHandle, string[]>();
const MUTABLE_ROOT_MARKER = /[?&](?:room|bb)PluginLoad=(\d+)\.(\d+)/;
let nextMutableRootId = 1;
let nextMutableRootEpoch = 1;
let mutableRootHooks: { deregister: () => void } | null = null;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isPluginSdkSpecifier(specifier: string): boolean {
  return (
    specifier === CLOUDROOM_PLUGIN_SDK_SPECIFIER ||
    specifier === PLUGIN_SDK_SPECIFIER ||
    specifier === LEGACY_GET_BB_PLUGIN_SDK_SPECIFIER ||
    specifier === LEGACY_PLUGIN_SDK_SPECIFIER
  );
}

export function pluginSdkAliasFor(runtimePath: string): Record<string, string> {
  return {
    [CLOUDROOM_PLUGIN_SDK_SPECIFIER]: runtimePath,
    [PLUGIN_SDK_SPECIFIER]: runtimePath,
    [LEGACY_GET_BB_PLUGIN_SDK_SPECIFIER]: runtimePath,
    [LEGACY_PLUGIN_SDK_SPECIFIER]: runtimePath,
  };
}

export function readPluginProviderIcon(
  rootDir: string,
  icon: string | undefined,
): { bytes: Uint8Array; contentType: string; hash: string } | null {
  if (icon === undefined || !Domain.isPluginOwnedIconPath(icon)) return null;
  const contentType = PROVIDER_ICON_CONTENT_TYPES[extname(icon).toLowerCase()];
  if (contentType === undefined) return null;
  const resolved = resolve(rootDir, icon);
  if (!resolved.startsWith(resolve(rootDir) + sep)) return null;
  try {
    const bytes = new Uint8Array(readFileSync(resolved));
    return { bytes, contentType, hash: AppBundle.brandingAssetHash(bytes) };
  } catch {
    return null;
  }
}

function mutableRootDir(rootDir: string): string {
  try {
    return realpathSync(rootDir);
  } catch {
    return rootDir;
  }
}

function mutableRootUrl(dir: string): string {
  return pathToFileURL(join(dir, "/")).href;
}

function managedRootUrls(row: Db.InstalledPluginRow): string[] {
  let root = row.rootDir;
  if (row.sourceKind === "npm") {
    // Each npm artifact has its own node_modules, including hoisted dependencies.
    const parent = dirname(root);
    const modules = basename(parent).startsWith("@") ? dirname(parent) : parent;
    if (basename(modules) === "node_modules") root = modules;
  }
  // jiti can keep symlinks in import.meta.url while Node resolves them.
  const canonical = mutableRootDir(root);
  return canonical === root
    ? [mutableRootUrl(root)]
    : [mutableRootUrl(root), mutableRootUrl(canonical)];
}

function findMutableRoot(url: string): MutableRoot | undefined {
  let match: MutableRoot | undefined;
  let longest = 0;
  for (const [rootUrl, root] of mutableRoots) {
    if (rootUrl.length <= longest || !url.startsWith(rootUrl)) continue;
    match = root;
    longest = rootUrl.length;
  }
  return match;
}

function ensureMutableRootHooks(): void {
  if (mutableRootHooks !== null) return;
  mutableRootHooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      // The bundle's createRequire bypasses jiti aliases.
      if (specifier === "better-sqlite3") {
        for (const roots of managedRoots.values()) {
          if (roots.some((root) => context.parentURL?.startsWith(root))) {
            return { url: hostSqliteUrl, shortCircuit: true };
          }
        }
      }
      if (specifier === HOST_ZOD_SPECIFIER) {
        return hostZodRuntimeUrl !== null
          ? { url: hostZodRuntimeUrl, shortCircuit: true }
          : nextResolve("zod", { ...context, parentURL: import.meta.url });
      }
      if (
        isPluginSdkSpecifier(specifier) &&
        findMutableRoot(context.parentURL ?? "") !== undefined
      ) {
        return pluginSdkRuntimeUrl !== null
          ? { url: pluginSdkRuntimeUrl, shortCircuit: true }
          : nextResolve(PLUGIN_SDK_SPECIFIER, {
              ...context,
              parentURL: import.meta.url,
            });
      }
      const resolved = nextResolve(specifier, context);
      if (mutableRoots.size === 0 || !resolved.url.startsWith("file:")) {
        return resolved;
      }
      const match = findMutableRoot(resolved.url);
      if (match === undefined) return resolved;
      const parent = MUTABLE_ROOT_MARKER.exec(context.parentURL ?? "");
      const epoch =
        parent !== null && Number(parent[1]) === match.id
          ? parent[2]
          : match.epoch;
      const sepChar = resolved.url.includes("?") ? "&" : "?";
      return {
        ...resolved,
        url: `${resolved.url}${sepChar}roomPluginLoad=${match.id}.${epoch}`,
        shortCircuit: true,
      };
    },
  });
}

function evictCommonJsCache(canonicalDir: string): Map<string, NodeModule> {
  const prefix = join(canonicalDir, "/");
  const cache = createRequire(import.meta.url).cache;
  const evicted = new Map<string, NodeModule>();
  for (const filename of Object.keys(cache)) {
    if (!filename.startsWith(prefix)) continue;
    const entry = cache[filename];
    if (entry !== undefined) evicted.set(filename, entry);
    delete cache[filename];
  }
  return evicted;
}

function bumpMutableRootGeneration(rootDir: string): () => void {
  ensureMutableRootHooks();
  const canonicalDir = mutableRootDir(rootDir);
  const rootUrl = mutableRootUrl(canonicalDir);
  const previous = mutableRoots.get(rootUrl);
  mutableRoots.set(rootUrl, {
    id: previous?.id ?? nextMutableRootId++,
    epoch: nextMutableRootEpoch++,
  });
  const evicted = evictCommonJsCache(canonicalDir);
  return () => {
    if (previous === undefined) mutableRoots.delete(rootUrl);
    else mutableRoots.set(rootUrl, previous);
    const cache = createRequire(import.meta.url).cache;
    for (const [filename, entry] of evicted) {
      if (cache[filename] === undefined) cache[filename] = entry;
    }
  };
}

function releaseMutableRoots(rootUrls: Iterable<string>): void {
  for (const rootUrl of rootUrls) mutableRoots.delete(rootUrl);
  releaseUnusedHooks();
}

function releaseUnusedHooks(): void {
  if (mutableRoots.size || managedRoots.size || mutableRootHooks === null)
    return;
  mutableRootHooks.deregister();
  mutableRootHooks = null;
}

export function forgetMutableRoot(rootDir: string): void {
  releaseMutableRoots([mutableRootUrl(mutableRootDir(rootDir))]);
}

async function hashFile(
  path: string,
): Promise<{
  digest: string;
  byteLength: number;
}> {
  const hash = createHash("sha256");
  let byteLength = 0;
  for await (const chunk of createReadStream(path)) {
    byteLength += chunk.byteLength;
    hash.update(chunk);
  }
  return { digest: hash.digest("hex"), byteLength };
}

/**
 * Stages a packaged plugin's `host.js` under a digest-named file in `dataDir`
 * so app updates cannot swap the file mid-run (#3275) without pinning 17+ MB
 * of buffers in server RAM.
 */
async function stageImmutableHostArtifact(args: {
  dataDir: string;
  sourcePath: string;
  expectedDigest: string;
  expectedByteLength: number;
}): Promise<string> {
  const dir = join(args.dataDir, "plugin-host-artifacts");
  const targetPath = join(dir, `${args.expectedDigest}.js`);
  const existing = await stat(targetPath).catch(() => null);
  if (existing?.isFile() && existing.size === args.expectedByteLength) {
    const verified = await hashFile(targetPath).catch(() => null);
    if (
      verified !== null &&
      verified.digest === args.expectedDigest &&
      verified.byteLength === args.expectedByteLength
    ) {
      return targetPath;
    }
  }
  await mkdir(dir, { recursive: true });
  const tempPath = join(dir, `${args.expectedDigest}.${randomUUID()}.tmp`);
  const hash = createHash("sha256");
  let byteLength = 0;
  try {
    // pipeline rejects on any read or write error (ENOSPC, EACCES) instead of an unhandled 'error' event.
    await pipeline(
      createReadStream(args.sourcePath),
      async function* (source: AsyncIterable<Buffer>) {
        for await (const chunk of source) {
          byteLength += chunk.byteLength;
          hash.update(chunk);
          yield chunk;
        }
      },
      createWriteStream(tempPath, { mode: 0o600 }),
    );
    const stagedDigest = hash.digest("hex");
    if (
      stagedDigest !== args.expectedDigest ||
      byteLength !== args.expectedByteLength
    ) {
      throw new Error("host artifact changed while staging");
    }
    await rename(tempPath, targetPath);
    return targetPath;
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

const HOST_ARTIFACT_PRUNE_MIN_AGE_MS = 10 * 60_000;

async function pruneStaleHostArtifacts(
  dataDir: string,
  registry: PluginServiceDeps["pluginHostArtifacts"],
): Promise<void> {
  if (!registry) return;
  const dir = join(dataDir, "plugin-host-artifacts");
  const activeNames = new Set<string>();
  for (const [, artifact] of registry.entries()) {
    activeNames.add(`${artifact.digest}.js`);
  }
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  // Skip fresh files: another plugin may be staging or registering one right now.
  const cutoffMs = Date.now() - HOST_ARTIFACT_PRUNE_MIN_AGE_MS;
  await Promise.all(
    entries
      .filter((entry) => entry.isFile() && !activeNames.has(entry.name))
      .map(async (entry) => {
        const path = join(dir, entry.name);
        const stats = await stat(path).catch(() => null);
        if (stats === null || stats.mtimeMs > cutoffMs) return;
        await rm(path, { force: true }).catch(() => undefined);
      }),
  );
}

function sourceKindOf(source: string): "path" | "git" | "npm" | "builtin" {
  try {
    return parsePluginSource(source).kind;
  } catch {
    return "path";
  }
}

function isPackagedArtifact(
  kind: ReturnType<typeof sourceKindOf>,
  manifest: PluginManifest,
  rootDir: string,
  artifact: "app" | "server" | "host",
): boolean {
  const entry =
    artifact === "app"
      ? manifest.appEntry
      : artifact === "host"
        ? manifest.hostEntry
        : manifest.serverEntry;
  return (
    kind === "builtin" && entry === resolve(rootDir, "dist", `${artifact}.js`)
  );
}

function isPackagedBuiltinEntry(args: {
  kind: ReturnType<typeof sourceKindOf>;
  manifest: PluginManifest;
  rootDir: string;
  artifact: "app" | "server" | "host";
}): boolean {
  return isPackagedArtifact(
    args.kind,
    args.manifest,
    args.rootDir,
    args.artifact,
  );
}

function checkPluginSdkRange(manifest: PluginManifest): string | undefined {
  if (!manifest.pluginSdkRange) return undefined;
  return isPluginSdkRangeSatisfied(manifest.pluginSdkRange)
    ? undefined
    : pluginSdkRangeProblem(manifest.pluginSdkRange);
}

function isPrebuiltServerSdkCompatible(
  meta: { sdkMajor: number; sdkVersion: string } | null,
): boolean {
  if (meta === null || meta.sdkMajor !== Domain.PLUGIN_SDK_MAJOR) return false;
  return Domain.PLUGIN_SDK_MAJOR === 0
    ? meta.sdkVersion === Domain.PLUGIN_SDK_VERSION
    : true;
}

function hungServicesDetail(hung: ReadonlySet<string>): string {
  return `service ${[...hung].join(", ")} did not stop`;
}

function discardCandidateHandle(handle: PluginApiHandle): void {
  if (managedRoots.delete(handle)) releaseUnusedHooks();
  for (const database of handle.databaseHandles.splice(0)) {
    try {
      database.close();
    } catch {}
  }
  handle.invalidate();
}

function providerInstallRank(row: Db.InstalledPluginRow): ProviderInstallRank {
  const name = row.sourceKind === "builtin" ? row.sourceBuiltinName : null;
  const idx =
    name === null
      ? -1
      : BUNDLED_PLUGINS.findIndex((plugin) => plugin.name === name);
  return {
    bundledIndex: idx === -1 ? null : idx,
    installedAt: row.installedAt,
  };
}

async function packagedBuiltinArtifactProblem(
  row: Db.InstalledPluginRow,
  manifest: PluginManifest,
): Promise<string | null> {
  const kind = sourceKindOf(row.source);
  if (!isPackagedArtifact(kind, manifest, row.rootDir, "server")) return null;
  for (const artifact of ["server", "app", "host"] as const) {
    if (
      artifact !== "server" &&
      !isPackagedArtifact(kind, manifest, row.rootDir, artifact)
    ) {
      continue;
    }
    let raw: string;
    try {
      raw = await readFile(
        join(row.rootDir, "dist", `${artifact}.meta.json`),
        "utf8",
      );
    } catch {
      return `${artifact} artifact for plugin "${manifest.id}" is missing dist/${artifact}.meta.json`;
    }
    const problem = AppBundle.validatePluginArtifactMeta({
      artifact,
      raw,
      pluginId: manifest.id,
      pluginVersion: manifest.version,
    });
    if (problem !== null) return problem;
  }
  return null;
}

async function isMutableAppBundleStale(rootDir: string): Promise<boolean> {
  let artifactMtimeMs: number;
  try {
    artifactMtimeMs = (await stat(join(rootDir, "dist", "app.js"))).mtimeMs;
  } catch {
    return true;
  }
  const pending = [""];
  while (pending.length > 0) {
    const relDir = pending.pop()!;
    const absDir = join(rootDir, relDir);
    let entries;
    try {
      if ((await stat(absDir)).mtimeMs > artifactMtimeMs) return true;
      entries = await readdir(absDir, { withFileTypes: true });
    } catch {
      return true;
    }
    for (const entry of entries) {
      const relPath = join(relDir, entry.name);
      if (isIgnoredPluginDevPath(relPath)) continue;
      try {
        if ((await stat(join(rootDir, relPath))).mtimeMs > artifactMtimeMs) {
          return true;
        }
      } catch {
        return true;
      }
      if (entry.isDirectory()) pending.push(relPath);
    }
  }
  return false;
}

interface ServiceInstance {
  id: string;
  service: ServiceRuntime;
  controller: AbortController;
  uncaughtError: { error: unknown } | undefined;
}

export interface SafeModeActivationRefusalArgs {
  pluginId: string;
  provenance: Db.InstalledPluginRow["provenance"];
  builtinName: string | null;
  action: "install" | "update";
}

interface PluginRuntimeContext {
  machineEnrollments: MachineEnrollmentService | null;
  deps: PluginServiceDeps;
  includedBuiltinNames: ReadonlySet<string>;
  settingsChanged?: () => void;
  loadRetried?: () => void;
}

interface RuntimeInternals {
  deps: PluginServiceDeps;
  store: PluginStateStore;
  machineEnrollments: MachineEnrollmentService | null;
  includedBuiltinNames: ReadonlySet<string>;
  settingsChanged: () => void;
  loadRetried: () => void;
  loadTimeoutMs: number;
  serviceStopTimeoutMs: number;
  serviceRestartBaseMs: number;
  rpcCallers: ReturnType<typeof createPluginRpcCallerRegistry>;
  withLifecycleLock: ReturnType<typeof createKeyedLock<string>>;
  withArtifactLock: ReturnType<typeof createKeyedLock<string>>;
  withPluginOperationLock: ReturnType<typeof createKeyedLock<string>>;
  ownedRootUrls: Set<string>;
  serviceContext: AsyncLocalStorage<ServiceInstance>;
  boundSdk: RoomSdk | undefined;
  boundLoopbackBaseUrl: string | undefined;
  boundCallerToken: string | undefined;
}

interface PreparedCandidate {
  manifest: PluginManifest;
  handle: PluginApiHandle;
  appBundleCandidate: {
    snapshot: AppBundle.PluginAppBundleSnapshot;
    problem: string | null;
  };
  hostArtifactCandidate: PluginHostArtifactSnapshot | null;
  brandingAssetCandidate: AppBundle.PluginBrandingAssetSet;
}

function isSafeModeExempt(
  ctx: RuntimeInternals,
  args: {
    provenance: Db.InstalledPluginRow["provenance"];
    builtinName: string | null;
  },
): boolean {
  return (
    args.provenance === "builtin" ||
    (args.builtinName !== null &&
      ctx.includedBuiltinNames.has(args.builtinName))
  );
}

function isSafeModeExemptRow(ctx: RuntimeInternals, row: SafeModeRow): boolean {
  return isSafeModeExempt(ctx, {
    provenance: row.provenance,
    builtinName: row.sourceKind === "builtin" ? row.sourceBuiltinName : null,
  });
}

function isSuppressedBySafeMode(
  ctx: RuntimeInternals,
  row: SafeModeEnabledRow,
): boolean {
  return (
    row.enabled &&
    !isSafeModeExemptRow(ctx, row) &&
    Db.getPluginSafeMode(ctx.deps.db)
  );
}

function reportNeedsConfiguration(
  ctx: RuntimeInternals,
  id: string,
  message: string,
): void {
  ctx.store.setNeedsConfiguration(id, message);
  ctx.store.setStatus(id, "needs-configuration", message);
}

function reportAgentToolProblem(
  ctx: RuntimeInternals,
  id: string,
  message: string,
): void {
  ctx.store.setAgentToolProblem(id, message);
  ctx.deps.logger.warn(`[plugin:${id}] ${message}`);
  if (ctx.store.getStatus(id)?.status === "running") {
    ctx.store.setStatus(id, "running", message);
  }
}

function findAgentToolOwner(
  ctx: RuntimeInternals,
  name: string,
  excludePluginId: string,
): string | undefined {
  for (const [otherId, plugin] of ctx.store.loadedEntries()) {
    if (otherId === excludePluginId) continue;
    if (plugin.handle.agentTools.some((tool) => tool.name === name)) {
      return otherId;
    }
  }
  return undefined;
}

function onServiceSettled(
  ctx: RuntimeInternals,
  id: string,
  service: ServiceRuntime,
  outcome: { crashed: false } | { crashed: true; error: unknown },
): void {
  service.current = null;
  service.controller = null;
  if (service.disposed) return;
  const { logger } = ctx.deps;
  const name = service.record.name;
  if (!outcome.crashed) {
    service.state = "stopped";
    logger.info(`[plugin:${id}] service ${name} stopped`);
    return;
  }
  if (isNeedsConfigurationError(outcome.error)) {
    service.state = "stopped";
    reportNeedsConfiguration(
      ctx,
      id,
      outcome.error.message || `service ${name} needs configuration`,
    );
    logger.info(
      `[plugin:${id}] service ${name} needs configuration; not restarting until reload`,
    );
    return;
  }
  const message = errorMessage(outcome.error);
  if (ctx.store.read(id)?.stabilizing === true) {
    service.state = "stopped";
    ctx.store.setStatus(id, "error", `service ${name} crashed: ${message}`);
    logger.warn(
      `[plugin:${id}] service ${name} crashed during activation: ${message}`,
    );
    return;
  }
  if (Date.now() - service.startedAt >= SERVICE_HEALTHY_RESET_MS) {
    service.consecutiveCrashes = 0;
  }
  const delayMs = Domain.calculateExponentialBackoffDelay({
    attempt: service.consecutiveCrashes + 1,
    baseDelayMs: ctx.serviceRestartBaseMs,
    maxDelayMs: SERVICE_RESTART_MAX_MS,
  });
  service.consecutiveCrashes += 1;
  service.state = "backoff";
  logger.warn(
    `[plugin:${id}] service ${name} crashed: ${message} — restarting in ${delayMs}ms`,
  );
  const timer = setTimeout(() => {
    service.restartTimer = null;
    if (!service.disposed) runService(ctx, id, service);
  }, delayMs);
  timer.unref?.();
  service.restartTimer = timer;
}

function runService(
  ctx: RuntimeInternals,
  id: string,
  service: ServiceRuntime,
): void {
  const controller = new AbortController();
  service.controller = controller;
  service.state = "running";
  service.startedAt = Date.now();
  const instance: ServiceInstance = {
    id,
    service,
    controller,
    uncaughtError: undefined,
  };
  const current = ctx.serviceContext.run(instance, async () => {
    await service.record.start(controller.signal);
  });
  service.current = current;
  current.then(
    () =>
      onServiceSettled(
        ctx,
        id,
        service,
        instance.uncaughtError === undefined
          ? { crashed: false }
          : { crashed: true, error: instance.uncaughtError.error },
      ),
    (error: unknown) =>
      onServiceSettled(ctx, id, service, {
        crashed: true,
        error: instance.uncaughtError?.error ?? error,
      }),
  );
}

function handleUncaughtException(
  ctx: RuntimeInternals,
  error: unknown,
): boolean {
  const instance = ctx.serviceContext.getStore();
  if (instance === undefined) {
    if (!(error instanceof PluginContextStaleError)) return false;
    if (ctx.store.markStaleCallbackLogged(error.pluginId)) {
      ctx.deps.logger.warn(
        `Contained a detached callback error, logged once per plugin: ${error.message}`,
      );
    }
    return true;
  }
  const { id, service, controller } = instance;
  const name = service.record.name;
  const message = errorMessage(error);
  if (service.controller !== controller || service.disposed) {
    ctx.deps.logger.warn(
      `[plugin:${id}] service ${name} raised an uncaught exception from a stopped run: ${message}`,
    );
    return true;
  }
  if (instance.uncaughtError !== undefined) return true;
  instance.uncaughtError = { error };
  ctx.deps.logger.warn(
    { err: error },
    `[plugin:${id}] service ${name} raised an uncaught exception outside start(): ${message} — aborting it`,
  );
  const current = service.current;
  controller.abort();
  if (current === null) return true;
  void settledWithin(current, ctx.serviceStopTimeoutMs).then((settled) => {
    if (settled || service.controller !== controller || service.disposed) {
      return;
    }
    ctx.store.setStatus(
      id,
      "degraded",
      `service ${name} did not stop after an uncaught exception`,
    );
    ctx.deps.logger.warn(
      `[plugin:${id}] service ${name} did not stop within ${ctx.serviceStopTimeoutMs}ms of its uncaught exception — plugin degraded until it does`,
    );
  });
  return true;
}

async function stopServices(
  ctx: RuntimeInternals,
  id: string,
  plugin: LoadedPlugin,
): Promise<void> {
  for (const service of plugin.services) {
    service.disposed = true;
    if (service.restartTimer !== null) {
      clearTimeout(service.restartTimer);
      service.restartTimer = null;
    }
    service.controller?.abort();
  }
  for (const service of plugin.services) {
    const current = service.current;
    const name = service.record.name;
    if (current !== null) {
      const stopped = await settledWithin(current, ctx.serviceStopTimeoutMs);
      if (!stopped) {
        ctx.store.addHungService(id, name);
        ctx.store.setStatus(id, "degraded", `service ${name} did not stop`);
        ctx.deps.logger.warn(
          `[plugin:${id}] service ${name} did not stop within ${ctx.serviceStopTimeoutMs}ms — plugin degraded until it does`,
        );
        const onSettled = () => {
          if (ctx.store.clearHungService(id, name)) {
            ctx.deps.logger.info(
              `[plugin:${id}] service ${name} eventually stopped — reload to recover`,
            );
          }
        };
        void current.then(onSettled, onSettled);
      }
    }
    service.state = "stopped";
  }
}

async function invokeWrapped<T>(
  ctx: RuntimeInternals,
  id: string,
  label: string,
  run: () => T | Promise<T>,
): Promise<
  { ok: true; value: T } | { ok: false; error: string; cause: unknown }
> {
  const startedAt = performance.now();
  let settle!: () => void;
  const marker = new Promise<void>((resolveMarker) => {
    settle = resolveMarker;
  });
  const untrack = ctx.store.trackInvocation(id, marker);
  let errored = false;
  try {
    return {
      ok: true,
      value: await runEventLoopWork(`plugin:${id} ${label}`, run),
    };
  } catch (error) {
    errored = true;
    const message = errorMessage(error);
    const failure = `${label} failed: ${message}`;
    ctx.deps.logger.warn(`[plugin:${id}] ${failure}`);
    if (
      ctx.store.shouldLogHandlerFailure(
        id,
        failure,
        performance.now(),
        HANDLER_FAILURE_LOG_INTERVAL_MS,
      )
    ) {
      appendPluginLogLine(ctx.deps.dataDir, id, "error", failure);
    }
    if (ctx.store.getStatus(id)?.status === "running") {
      ctx.store.setStatus(id, "running", failure);
    }
    return { ok: false, error: message, cause: error };
  } finally {
    ctx.store.recordHandlerCall(id, performance.now() - startedAt, errored);
    untrack();
    settle();
  }
}

async function drainInvocations(
  ctx: RuntimeInternals,
  id: string,
): Promise<void> {
  const pending = ctx.store.read(id)?.pendingInvocations;
  if (!pending || pending.size === 0) return;
  const drained = await settledWithin(
    Promise.all([...pending]),
    ctx.serviceStopTimeoutMs,
  );
  if (!drained) {
    ctx.deps.logger.warn(
      `plugin ${id}: ${pending.size} in-flight invocation(s) did not settle before dispose; proceeding`,
    );
  }
}

function emitThreadEvent<E extends PluginThreadEventName>(
  ctx: RuntimeInternals,
  event: E,
  buildPayload: () => PluginThreadEventPayloads[E] | null,
): Promise<void> {
  let hasListener = false;
  for (const [, plugin] of ctx.store.loadedEntries()) {
    if (plugin.handle.threadEventHandlers[event].length > 0) {
      hasListener = true;
      break;
    }
  }
  if (!hasListener) return Promise.resolve();
  return new Promise((resolvePromise) => {
    setImmediate(() => {
      let payload: PluginThreadEventPayloads[E] | null;
      try {
        payload = buildPayload();
      } catch (error) {
        ctx.deps.logger.warn(
          `failed to build ${event} plugin event payload: ${errorMessage(error)}`,
        );
        return resolvePromise();
      }
      if (payload === null) return resolvePromise();
      const delivered = payload;
      const handled: Promise<unknown>[] = [];
      for (const [id, plugin] of ctx.store.loadedEntries()) {
        for (const handler of [...plugin.handle.threadEventHandlers[event]]) {
          handled.push(
            invokeWrapped(ctx, id, `${event} handler`, () =>
              handler(delivered),
            ),
          );
        }
      }
      void Promise.all(handled).then(() => resolvePromise());
    });
  });
}

function resolveRegisteredProviderIcon(
  ctx: RuntimeInternals,
  pluginId: string,
  plugin: LoadedPlugin,
  icon: string | null,
): ReturnType<typeof readPluginProviderIcon> {
  const declared = icon === null ? null : Domain.parseNamespacedGlyph(icon);
  return declared !== null
    ? (ctx.store.read(pluginId)?.brandingAssets?.icons.get(declared.name) ??
        null)
    : readPluginProviderIcon(plugin.manifest.rootDir, icon ?? undefined);
}

function collectUniqueProviderRecords<
  P extends { id: string; icon: string | null },
>(
  ctx: RuntimeInternals,
  kindLabel: string,
  select: (plugin: LoadedPlugin) => Iterable<P>,
) {
  const records: Array<{
    pluginId: string;
    provider: P;
    icon?: NonNullable<ReturnType<typeof readPluginProviderIcon>>;
  }> = [];
  const seen = new Set<string>();
  for (const [pluginId, plugin] of ctx.store.loadedEntries()) {
    for (const provider of select(plugin)) {
      if (seen.has(provider.id)) {
        ctx.deps.logger.warn(
          `[plugin:${pluginId}] ${kindLabel} provider "${provider.id}" is already registered by another plugin; ignoring`,
        );
        continue;
      }
      seen.add(provider.id);
      const icon = resolveRegisteredProviderIcon(
        ctx,
        pluginId,
        plugin,
        provider.icon,
      );
      records.push({ pluginId, provider, ...(icon === null ? {} : { icon }) });
    }
  }
  return records;
}

function registerPluginProvider(
  ctx: RuntimeInternals,
  args: {
    available: boolean;
    declaration: NormalizedPluginProviderDeclaration;
    row: Db.InstalledPluginRow;
    settingsDescriptors: Sdk.PluginSettingDescriptors;
    brandingAssets: AppBundle.PluginBrandingAssetSet;
  },
): { dispose(): void } {
  const registry = requireDep(
    ctx.deps.providerRegistry,
    "the provider registry is unavailable in this host",
  );
  const declaredIcon =
    args.declaration.icon === undefined
      ? null
      : Domain.parseNamespacedGlyph(args.declaration.icon);
  let icon: { bytes: Uint8Array; contentType: string; hash: string } | null;
  if (declaredIcon !== null) {
    const asset =
      declaredIcon.pluginId === args.row.id
        ? args.brandingAssets.icons.get(declaredIcon.name)
        : undefined;
    if (asset === undefined) {
      throw new Error(
        `provider "${args.declaration.id}" icon "${args.declaration.icon}" is not an icon declared by plugin "${args.row.id}"`,
      );
    }
    icon = {
      bytes: asset.bytes,
      contentType: asset.contentType,
      hash: asset.hash,
    };
  } else {
    icon = readPluginProviderIcon(args.row.rootDir, args.declaration.icon);
  }
  return registry.register({
    ...buildPluginProviderRegistration({
      available: args.available,
      pluginId: args.row.id,
      declaration: args.declaration,
      iconHash: icon?.hash ?? null,
      readSettings: () =>
        readPluginSettingsValuesSync({
          db: ctx.deps.db,
          pluginId: args.row.id,
          descriptors: args.settingsDescriptors,
        }),
    }),
    ...(icon !== null && { icon }),
    pluginId: args.row.id,
    iconNames: new Set(args.brandingAssets.icons.keys()),
    installRank: providerInstallRank(args.row),
  });
}

function replaceUnavailableProviderRegistrations(
  ctx: RuntimeInternals,
  row: Db.InstalledPluginRow,
  declarations: readonly NormalizedPluginProviderDeclaration[],
  settingsDescriptors: Sdk.PluginSettingDescriptors,
  brandingAssets: AppBundle.PluginBrandingAssetSet,
): void {
  ctx.store.disposeUnavailableProviders(row.id);
  const registrations: Array<{ dispose(): void }> = [];
  try {
    for (const declaration of declarations) {
      registrations.push(
        registerPluginProvider(ctx, {
          available: false,
          declaration,
          row,
          settingsDescriptors,
          brandingAssets,
        }),
      );
    }
  } catch (error) {
    for (const registration of registrations) registration.dispose();
    throw error;
  }
  ctx.store.setUnavailableProviders(row.id, registrations);
}

async function resolveServerEntry(
  ctx: RuntimeInternals,
  row: Db.InstalledPluginRow,
  manifest: PluginManifest,
): Promise<string> {
  if (
    row.sourceKind === "path" ||
    (row.sourceKind === "builtin" &&
      !isPackagedArtifact(row.sourceKind, manifest, row.rootDir, "server"))
  ) {
    return manifest.serverEntry;
  }
  const distJsPath = join(row.rootDir, "dist", "server.js");
  try {
    await stat(distJsPath);
  } catch {
    return manifest.serverEntry;
  }
  let meta: { sdkMajor: number; sdkVersion: string } | null = null;
  try {
    meta = AppBundle.parsePluginAppBundleMeta(
      await readFile(join(row.rootDir, "dist", "server.meta.json"), "utf8"),
    );
  } catch {}
  if (!isPrebuiltServerSdkCompatible(meta)) {
    ctx.deps.logger.warn(
      `plugin ${row.id}: ignoring prebuilt dist/server.js (built with SDK ${meta?.sdkVersion ?? "unknown"}, running SDK is ${Domain.PLUGIN_SDK_VERSION}) — loading from source`,
    );
    return manifest.serverEntry;
  }
  return distJsPath;
}

async function loadAppBundleCandidate(
  ctx: RuntimeInternals,
  row: Db.InstalledPluginRow,
  manifest: PluginManifest,
): Promise<{
  snapshot: AppBundle.PluginAppBundleSnapshot;
  problem: string | null;
}> {
  if (manifest.appEntry === undefined) {
    return {
      snapshot: { state: { hasApp: false, bundle: null }, assets: null },
      problem: null,
    };
  }
  const kind = row.sourceKind;
  if (
    (kind === "path" || kind === "builtin") &&
    !isPackagedArtifact(kind, manifest, row.rootDir, "app")
  ) {
    const meta = await AppBundle.readPluginAppBundleMeta(row.rootDir);
    const sdkChanged = meta?.sdkVersion !== Domain.PLUGIN_SDK_VERSION;
    const sourceChanged =
      !sdkChanged && (await isMutableAppBundleStale(row.rootDir));
    if (sdkChanged || sourceChanged) {
      const reason = sdkChanged
        ? `built with SDK ${meta?.sdkVersion ?? "unknown"}, running SDK is ${Domain.PLUGIN_SDK_VERSION}`
        : "plugin source is newer than dist/app.js";
      ctx.deps.logger.info(
        `plugin ${row.id}: rebuilding frontend bundle (${reason})`,
      );
      try {
        await buildPluginApp(
          row.rootDir,
          ctx.deps.appVersion,
          await getPluginBuildToolchain(ctx.deps),
        );
        ctx.store.setDevBuildProblem(row.id, "frontend", null);
      } catch (error) {
        const message = errorMessage(error);
        ctx.deps.logger.warn(
          `plugin ${row.id}: frontend bundle rebuild failed: ${message}`,
        );
        return {
          snapshot: { state: { hasApp: true, bundle: null }, assets: null },
          problem: `frontend bundle rebuild failed: ${message}`,
        };
      }
    }
  }
  return {
    snapshot: await AppBundle.loadPluginAppBundle(row.id, row.rootDir),
    problem: null,
  };
}

async function loadHostArtifactCandidate(
  ctx: RuntimeInternals,
  row: Db.InstalledPluginRow,
  manifest: PluginManifest,
): Promise<PluginHostArtifactSnapshot | null> {
  if (manifest.hostEntry === undefined) return null;
  const kind = row.sourceKind;
  const packaged = isPackagedArtifact(kind, manifest, row.rootDir, "host");
  if ((kind === "path" || kind === "builtin") && !packaged) {
    await buildPluginHost(
      row.rootDir,
      ctx.deps.appVersion,
      await getPluginBuildToolchain(ctx.deps),
    );
    ctx.store.setDevBuildProblem(row.id, "host", null);
  }
  const jsPath = join(row.rootDir, "dist", "host.js");
  const metaPath = join(row.rootDir, "dist", "host.meta.json");
  const unreadable = (error: unknown): never => {
    throw new Error(
      `host artifact for plugin "${manifest.id}" is missing or unreadable: ${errorMessage(error)}`,
    );
  };
  const assertWithinLimit = (size: number) => {
    if (size > HOST_ARTIFACT_MAX_BYTES) {
      throw new Error(
        `host artifact for plugin "${manifest.id}" exceeds the ${HOST_ARTIFACT_MAX_BYTES} byte limit`,
      );
    }
  };
  assertWithinLimit((await stat(jsPath).catch(unreadable)).size);
  const [artifact, rawMeta] = await Promise.all([
    hashFile(jsPath),
    readFile(metaPath, "utf8"),
  ]).catch(unreadable);
  assertWithinLimit(artifact.byteLength);
  const metaProblem = AppBundle.validatePluginArtifactMeta({
    artifact: "host",
    raw: rawMeta,
    pluginId: manifest.id,
    pluginVersion: manifest.version,
  });
  if (metaProblem !== null) throw new Error(metaProblem);
  let declaredDigest: unknown;
  try {
    const parsed: unknown = JSON.parse(rawMeta);
    declaredDigest =
      typeof parsed === "object" && parsed !== null
        ? Reflect.get(parsed, "artifactDigest")
        : undefined;
  } catch {}
  if (declaredDigest !== artifact.digest) {
    throw new Error(
      `host artifact for plugin "${manifest.id}" has digest ${String(declaredDigest)}, expected ${artifact.digest}`,
    );
  }
  const artifactPath = packaged
    ? await stageImmutableHostArtifact({
        dataDir: ctx.deps.dataDir,
        sourcePath: jsPath,
        expectedDigest: artifact.digest,
        expectedByteLength: artifact.byteLength,
      }).catch(unreadable)
    : jsPath;
  return {
    path: artifactPath,
    byteLength: artifact.byteLength,
    digest: artifact.digest,
    generation: randomUUID(),
  };
}

async function populateIdentity(
  ctx: RuntimeInternals,
  row: Db.InstalledPluginRow,
): Promise<void> {
  try {
    const manifest = await readPluginManifest(row.rootDir);
    ctx.store.setIdentity(row.id, {
      manifest,
      brandingAssets: await AppBundle.loadPluginBrandingAssets(
        row.id,
        manifest,
      ),
    });
  } catch {
    ctx.store.setIdentity(row.id, null);
  }
}

function buildHostAndRegistryCallbacks(
  ctx: RuntimeInternals,
  args: CandidateApiInputs,
) {
  const { deps } = ctx;
  const { row, manifest, hostArtifactCandidate, hostArtifactProblem } = args;
  const sharedPorts = () =>
    requireDep(
      deps.sharedPorts,
      "host shared-port control plane is unavailable",
    );
  const hostCaller = () =>
    requireDep(deps.callPluginHost, "host plugin transport is unavailable");
  return {
    ensureSharedPortTunnel: (hostId: string) =>
      requireDep(
        deps.ensureSharedPortTunnel,
        "host shared-port control plane is unavailable",
      )(hostId),
    validateSharedPortDeclaration: (hostId: string, ports: readonly number[]) =>
      sharedPorts().validateSharedPortDeclaration(hostId, ports),
    declareSharedPorts: (hostId: string, ports: readonly number[]) =>
      sharedPorts().declareSharedPorts({ ownerId: row.id, hostId, ports }),
    replaceDeclaredSharedPorts: (
      declarations: readonly { hostId: string; ports: readonly number[] }[],
    ) => {
      if (declarations.length > 0) sharedPorts();
      deps.sharedPorts?.replaceDeclarationsForOwner(row.id, declarations);
    },
    callPluginHost: (
      callArgs: Parameters<CreatePluginApiOptions["callPluginHost"]>[0],
    ) => {
      const artifact = requireDep(
        hostArtifactCandidate ?? undefined,
        `plugin "${row.id}" does not declare a bb.host entry`,
      );
      return hostCaller()({ pluginId: row.id, ...callArgs, artifact });
    },
    registerAiService: (
      declaration: Parameters<CreatePluginApiOptions["registerAiService"]>[0],
      binding: Parameters<CreatePluginApiOptions["registerAiService"]>[1],
    ) => {
      const artifact = requireDep(
        binding.artifact ?? undefined,
        `AI service "${declaration.id}" cannot go live: its host artifact failed to build: ${binding.problem}`,
      );
      const callHost = hostCaller();
      const invoke = (
        method: keyof typeof experimental_aiServicesHostContract,
        input: unknown,
        options: { hostId: string; timeoutMs: number; signal?: AbortSignal },
      ) =>
        callHost({
          pluginId: row.id,
          contract: experimental_aiServicesHostContract,
          method,
          input,
          hostId: options.hostId,
          timeoutMs: options.timeoutMs,
          ...(options.signal !== undefined && { signal: options.signal }),
          artifact,
        });
      return deps.aiServices.register({
        ...declaration,
        pluginId: row.id,
        completeInference: async (input, options) =>
          experimental_aiServicesHostContract[
            "ai.inference.complete"
          ].output.parse(await invoke("ai.inference.complete", input, options)),
        transcribeVoice: async (input, options) =>
          experimental_aiServicesHostContract[
            "ai.voice.transcribe"
          ].output.parse(await invoke("ai.voice.transcribe", input, options)),
      });
    },
    registerProvider: (declaration: NormalizedPluginProviderDeclaration) =>
      registerPluginProvider(ctx, {
        available: true,
        declaration,
        row,
        settingsDescriptors: args.settingsDescriptorsRef.current,
        brandingAssets: args.brandingAssetCandidate,
      }),
    declaredIconNames: new Set(manifest.branding.icons.keys()),
    assertProviderRegistrable: (providerId: string) => {
      if (manifest.hostEntry === undefined) {
        throw new Error(providerWithoutBridgeMessage(providerId));
      }
    },
    isAiServiceIdTaken: (serviceId: string) => {
      const existing = deps.aiServices.get(serviceId);
      return existing !== null && existing.pluginId !== row.id;
    },
    assertAiServiceRegistrable: (serviceId: string) =>
      assertAiServiceRegistrable({
        id: serviceId,
        hostArtifact: hostArtifactCandidate,
        hostArtifactProblem,
      }),
    isProviderIdTaken: (providerId: string) => {
      const existing = requireDep(
        deps.providerRegistry,
        "the provider registry is unavailable in this host",
      ).get(providerId);
      return existing !== null && existing.pluginId !== row.id;
    },
  };
}

function buildPluginApiOptions(
  ctx: RuntimeInternals,
  args: CandidateApiInputs,
): CreatePluginApiOptions {
  const { deps, store } = ctx;
  const { row } = args;
  return {
    pluginId: row.id,
    logger: deps.logger,
    db: deps.db,
    dataDir: deps.dataDir,
    getSdk: () => ctx.boundSdk,
    getMachineEnrollments: () =>
      requireDep(
        ctx.machineEnrollments ?? undefined,
        "Machine enrollment is unavailable in this plugin host",
      ).forOwner(row.id),
    getAppUrl: deps.getAppUrl ?? (() => null),
    getLoopbackBaseUrl: () => ctx.boundLoopbackBaseUrl,
    getCallerToken: () => ctx.boundCallerToken,
    ...(row.id === "accounts" && { claudeSetupToken: deps.claudeSetupToken }),
    completeInference: deps.completeInference,
    rpcCaller: ctx.rpcCallers.issue(row.id),
    publishSignal: (channel, payload) => {
      deps.hub.notifyPluginSignal(row.id, channel, payload);
    },
    settingsChanged: () => {
      deps.onSettingsChanged?.(row.id);
      ctx.settingsChanged();
    },
    reportNeedsConfiguration: (message) =>
      reportNeedsConfiguration(ctx, row.id, message),
    ...(row.provenance === "builtin" && {
      captureTelemetry: (
        name: string,
        properties: Record<string, Sdk.PluginTelemetryValue>,
      ) => deps.telemetry.capturePlugin(row.id, name, properties),
    }),
    isAgentToolNameTaken: (name) => findAgentToolOwner(ctx, name, row.id),
    isEnvironmentProviderIdTaken: (id) =>
      store
        .loadedEntries()
        .find(
          ([pluginId, plugin]) =>
            pluginId !== row.id &&
            (plugin.handle.environmentProviders.has(id) ||
              plugin.handle.environmentCompositions.has(id)),
        )?.[0],
    isMachineProviderIdTaken: (id) =>
      store
        .loadedEntries()
        .find(
          ([pluginId, plugin]) =>
            pluginId !== row.id && plugin.handle.machineProviders.has(id),
        )?.[0],
    reportAgentToolProblem: (message) =>
      reportAgentToolProblem(ctx, row.id, message),
    requestQueueDrain: () => deps.requestQueueDrain?.(),
    requestInteraction: (interaction) => {
      const interactions = requireDep(
        deps.pendingInteractions,
        "Plugin interactions are unavailable in this host",
      );
      if (store.read(row.id)?.disposing === true) {
        throw new Error(`plugin "${row.id}" is disposing`);
      }
      return interactions.requestPluginInteraction({
        ...interaction,
        pluginId: row.id,
      });
    },
    ...buildHostAndRegistryCallbacks(ctx, args),
  };
}

function scheduleLoadRetry(ctx: RuntimeInternals, id: string): number | null {
  const attempt = (ctx.store.read(id)?.loadRetry?.attempt ?? 0) + 1;
  ctx.store.cancelLoadRetry(id);
  if (attempt > LOAD_RETRY_ATTEMPTS) return null;
  const delayMs = Domain.calculateExponentialBackoffDelay({
    attempt,
    baseDelayMs: ctx.serviceRestartBaseMs,
    maxDelayMs: SERVICE_RESTART_MAX_MS,
  });
  const timer = setTimeout(() => {
    void ctx
      .withLifecycleLock(id, async () => {
        if (
          Db.getInstalledPlugin(ctx.deps.db, id) !== undefined &&
          !ctx.store.hasLoaded(id)
        ) {
          await loadOne(ctx, id);
        }
      })
      .then(ctx.loadRetried, (error: unknown) =>
        ctx.deps.logger.warn(
          `plugin ${id} load retry failed: ${errorMessage(error)}`,
        ),
      );
  }, delayMs);
  timer.unref?.();
  ctx.store.setLoadRetry(id, attempt, timer);
  return delayMs;
}

function failBeforeFactory(
  ctx: RuntimeInternals,
  id: string,
  previous: LoadedPlugin | undefined,
  status: PluginRuntimeStatus,
  detail: string,
): string {
  if (previous !== undefined) {
    ctx.store.setStatus(id, "running", `reload failed: ${detail}`);
    ctx.deps.logger.warn(
      `plugin ${id} reload failed (kept previous instance): ${detail}`,
    );
    return `${detail} (${PREVIOUS_INSTANCE_KEPT})`;
  }
  ctx.store.setStatus(id, status, detail);
  ctx.deps.logger.warn(`plugin ${id} not loaded (${status}): ${detail}`);
  return detail;
}

async function checkLoadPreconditions(
  ctx: RuntimeInternals,
  id: string,
  row: Db.InstalledPluginRow | undefined,
): Promise<
  | { kind: "done"; error: string | null }
  | {
      kind: "ready";
      row: Db.InstalledPluginRow;
      manifest: PluginManifest;
      previous: LoadedPlugin | undefined;
    }
> {
  if (row === undefined) {
    await disposeOne(ctx, id);
    ctx.store.forget(id);
    return { kind: "done", error: null };
  }
  if (isSuppressedBySafeMode(ctx, row)) {
    await disposeOne(ctx, row.id);
    await populateIdentity(ctx, row);
    if (!ctx.store.hasHungServices(row.id)) {
      ctx.store.setStatus(row.id, "disabled", PLUGIN_SAFE_MODE_DETAIL);
    }
    return { kind: "done", error: null };
  }
  if (row.enabled && !ctx.store.hasLoaded(row.id)) {
    ctx.store.setStatus(row.id, "starting");
  }
  await populateIdentity(ctx, row);
  if (!row.enabled) {
    await disposeOne(ctx, row.id);
    if (!ctx.store.hasHungServices(row.id)) {
      ctx.store.setStatus(row.id, "disabled");
    }
    return { kind: "done", error: null };
  }
  const previous = ctx.store.getLoaded(row.id);
  const hung = ctx.store.read(row.id)?.hungServices;
  if (hung !== undefined && hung.size > 0) {
    const detail = hungServicesDetail(hung);
    ctx.store.setStatus(row.id, "degraded", detail);
    ctx.deps.logger.warn(`plugin ${row.id} not loaded (degraded): ${detail}`);
    return { kind: "done", error: detail };
  }
  const fail = (status: PluginRuntimeStatus, detail: string) => ({
    kind: "done" as const,
    error: failBeforeFactory(ctx, row.id, previous, status, detail),
  });
  try {
    await stat(row.rootDir);
  } catch {
    return fail(
      "missing",
      `plugin directory not found: ${row.rootDir} (reinstall)`,
    );
  }
  let manifest: PluginManifest;
  try {
    manifest = await readPluginManifest(row.rootDir);
  } catch (error) {
    return fail("error", errorMessage(error));
  }
  const engineProblem = checkPluginSdkRange(manifest);
  if (engineProblem) return fail("incompatible", engineProblem);
  const artifactProblem = await packagedBuiltinArtifactProblem(row, manifest);
  if (artifactProblem !== null) return fail("incompatible", artifactProblem);
  return { kind: "ready", row, manifest, previous };
}

async function runPluginServerFactory(
  ctx: RuntimeInternals,
  row: Db.InstalledPluginRow,
  manifest: PluginManifest,
  handle: PluginApiHandle,
  hasRollbackGeneration: boolean,
): Promise<void> {
  const entry = await resolveServerEntry(ctx, row, manifest);
  let alias = pluginSdkAlias;
  if (row.sourceKind === "git" || row.sourceKind === "npm") {
    ensureMutableRootHooks();
    managedRoots.set(handle, managedRootUrls(row));
    alias = { ...pluginSdkAlias, "better-sqlite3": hostSqliteDir };
  }
  const loadsNatively =
    hasRollbackGeneration &&
    isPackagedArtifact(
      sourceKindOf(row.source),
      manifest,
      row.rootDir,
      "server",
    );
  const mod = (await (loadsNatively
    ? import(pathToFileURL(entry).href)
    : (await import("jiti"))
        .createJiti(import.meta.url, {
          moduleCache: false,
          ...(alias !== undefined && { alias }),
        })
        .import(entry))) as { default?: unknown };
  if (typeof mod.default !== "function") {
    throw new Error(
      `server entry must default-export a factory (bb) => void, got ${typeof mod.default}`,
    );
  }
  await raceTimeout(
    Promise.resolve(
      (mod.default as (api: RoomPluginApi) => unknown)(handle.api),
    ),
    ctx.loadTimeoutMs,
    `load timed out after ${ctx.loadTimeoutMs}ms`,
  );
}

async function buildPluginCandidate(
  ctx: RuntimeInternals,
  row: Db.InstalledPluginRow,
  manifest: PluginManifest,
  previous: LoadedPlugin | undefined,
): Promise<
  | { kind: "failed"; error: string }
  | { kind: "ready"; candidate: PreparedCandidate }
> {
  const appBundleCandidate = await loadAppBundleCandidate(ctx, row, manifest);
  let hostArtifactCandidate: PluginHostArtifactSnapshot | null = null;
  let hostArtifactProblem: string | null = null;
  try {
    hostArtifactCandidate = await loadHostArtifactCandidate(ctx, row, manifest);
  } catch (error) {
    hostArtifactProblem = errorMessage(error);
    if (previous !== undefined) {
      return {
        kind: "failed",
        error: failBeforeFactory(
          ctx,
          row.id,
          previous,
          "error",
          hostArtifactProblem,
        ),
      };
    }
  }
  const brandingAssetCandidate = await AppBundle.loadPluginBrandingAssets(
    row.id,
    manifest,
  );
  const settingsDescriptorsRef: { current: Sdk.PluginSettingDescriptors } = {
    current: {},
  };
  const handle = createPluginApi(
    buildPluginApiOptions(ctx, {
      row,
      manifest,
      hostArtifactCandidate,
      hostArtifactProblem,
      brandingAssetCandidate,
      settingsDescriptorsRef,
    }),
  );
  settingsDescriptorsRef.current = handle.settings.descriptors;
  let rollbackGeneration: (() => void) | undefined;
  if (row.sourceKind === "path" || row.sourceKind === "builtin") {
    rollbackGeneration = bumpMutableRootGeneration(row.rootDir);
    ctx.ownedRootUrls.add(mutableRootUrl(mutableRootDir(row.rootDir)));
  }
  try {
    await runPluginServerFactory(
      ctx,
      row,
      manifest,
      handle,
      rollbackGeneration !== undefined,
    );
  } catch (error) {
    rollbackGeneration?.();
    discardCandidateHandle(handle);
    let message = errorMessage(error);
    if (/ERR_DLOPEN_FAILED|\.node/.test(message)) {
      message +=
        " (native dependencies are not supported in Cloudroom plugins)";
    }
    if (previous !== undefined) {
      ctx.store.setStatus(row.id, "running", `reload failed: ${message}`);
    } else {
      const retryMs =
        error instanceof TimeoutError ? scheduleLoadRetry(ctx, row.id) : null;
      ctx.store.setStatus(
        row.id,
        "error",
        retryMs === null
          ? message
          : `${message}; retrying in ${Math.ceil(retryMs / 1000)}s`,
      );
    }
    ctx.deps.logger.warn(
      `plugin ${row.id} failed to load: ${ctx.store.getStatus(row.id)?.detail}`,
    );
    return {
      kind: "failed",
      error:
        previous !== undefined
          ? `${message} (${PREVIOUS_INSTANCE_KEPT})`
          : message,
    };
  }
  if (hostArtifactProblem !== null) {
    rollbackGeneration?.();
    try {
      replaceUnavailableProviderRegistrations(
        ctx,
        row,
        handle.listProviderDeclarations(),
        handle.settings.descriptors,
        brandingAssetCandidate,
      );
    } catch (error) {
      hostArtifactProblem += `; failed to retain provider declaration: ${errorMessage(error)}`;
    }
    discardCandidateHandle(handle);
    ctx.store.setStatus(row.id, "error", hostArtifactProblem);
    ctx.deps.logger.warn(
      `plugin ${row.id} failed to load: ${hostArtifactProblem}`,
    );
    return { kind: "failed", error: hostArtifactProblem };
  }
  return {
    kind: "ready",
    candidate: {
      manifest,
      handle,
      appBundleCandidate,
      hostArtifactCandidate,
      brandingAssetCandidate,
    },
  };
}

async function commitPluginCandidate(
  ctx: RuntimeInternals,
  row: Db.InstalledPluginRow,
  candidate: PreparedCandidate,
  previous: LoadedPlugin | undefined,
): Promise<string | null> {
  const { manifest, handle, appBundleCandidate } = candidate;
  const plugin: LoadedPlugin = {
    manifest,
    handle,
    services: handle.backgroundServices.map((record) => ({
      record,
      state: "stopped" as const,
      controller: null,
      current: null,
      restartTimer: null,
      consecutiveCrashes: 0,
      startedAt: 0,
      disposed: false,
    })),
  };
  if (previous !== undefined) {
    await disposePluginInstance(ctx, row.id, previous);
    const hungAfterDispose = ctx.store.read(row.id)?.hungServices;
    if (hungAfterDispose !== undefined && hungAfterDispose.size > 0) {
      ctx.store.clearLoaded(row.id);
      ctx.store.clearHostArtifact(row.id);
      ctx.deps.sharedPorts?.clearDeclarationsForOwner(row.id);
      discardCandidateHandle(handle);
      return hungServicesDetail(hungAfterDispose);
    }
  }
  ctx.store.disposeUnavailableProviders(row.id);
  ctx.store.commitLoaded(row.id, {
    plugin,
    appBundle: appBundleCandidate.snapshot,
    hostArtifact: candidate.hostArtifactCandidate,
    brandingAssets: candidate.brandingAssetCandidate,
  });
  handle.activate();
  const now = Date.now();
  Db.prunePluginSchedules(
    ctx.deps.db,
    row.id,
    handle.schedules.map((schedule) => schedule.name),
  );
  for (const schedule of handle.schedules) {
    Db.upsertPluginSchedule(ctx.deps.db, {
      pluginId: row.id,
      name: schedule.name,
      cron: schedule.cron,
      nextRunAt: nextCronRunAt(schedule.cron, now),
    });
  }
  for (const service of plugin.services) runService(ctx, row.id, service);
  if (ctx.store.read(row.id)?.needsConfiguration === undefined) {
    const details = [
      ctx.store.read(row.id)?.agentToolProblem,
      appBundleCandidate.problem,
    ].filter((detail): detail is string => typeof detail === "string");
    ctx.store.setStatus(
      row.id,
      "running",
      details.length > 0 ? details.join("; ") : null,
    );
  }
  ctx.deps.logger.info(`plugin ${row.id}@${manifest.version} loaded`);
  return null;
}

async function loadOne(
  ctx: RuntimeInternals,
  id: string,
): Promise<string | null> {
  const row = Db.getInstalledPlugin(ctx.deps.db, id);
  const checked = await checkLoadPreconditions(ctx, id, row);
  if (checked.kind === "done") return checked.error;
  const built = await buildPluginCandidate(
    ctx,
    checked.row,
    checked.manifest,
    checked.previous,
  );
  if (built.kind === "failed") return built.error;
  return commitPluginCandidate(
    ctx,
    checked.row,
    built.candidate,
    checked.previous,
  );
}

async function disposePluginInstance(
  ctx: RuntimeInternals,
  id: string,
  plugin: LoadedPlugin,
): Promise<void> {
  ctx.store.setFlag(id, "disposing", true);
  try {
    plugin.handle.closeWebSockets();
    const hostArtifact = ctx.store.getHostArtifact(id);
    if (hostArtifact !== undefined && ctx.deps.disposePluginHost) {
      try {
        await ctx.deps.disposePluginHost({
          pluginId: id,
          generation: hostArtifact.generation,
        });
      } catch (error) {
        ctx.deps.logger.warn(
          `plugin ${id} host-worker cleanup failed: ${errorMessage(error)}`,
        );
      }
    }
    try {
      ctx.deps.pendingInteractions?.interruptPluginInteractions(id);
    } catch (error) {
      ctx.deps.logger.warn(
        `plugin ${id} interaction cleanup failed: ${errorMessage(error)}`,
      );
    }
    await stopServices(ctx, id, plugin);
    for (const hook of [...plugin.handle.disposeHooks].reverse()) {
      try {
        await hook();
      } catch (error) {
        ctx.deps.logger.warn(
          `plugin ${id} dispose hook failed: ${errorMessage(error)}`,
        );
      }
    }
    await drainInvocations(ctx, id);
    for (const database of plugin.handle.databaseHandles.splice(0)) {
      try {
        database.close();
      } catch (error) {
        ctx.deps.logger.warn(
          `plugin ${id} database close failed: ${errorMessage(error)}`,
        );
      }
    }
  } finally {
    if (managedRoots.delete(plugin.handle)) releaseUnusedHooks();
    plugin.handle.invalidate();
    ctx.store.setFlag(id, "disposing", false);
    ctx.store.clearHandlerFailureLog(id);
  }
}

async function disposeOne(ctx: RuntimeInternals, id: string): Promise<void> {
  ctx.store.cancelLoadRetry(id);
  ctx.store.disposeUnavailableProviders(id);
  const plugin = ctx.store.getLoaded(id);
  if (!plugin) return;
  ctx.store.clearLoaded(id);
  await disposePluginInstance(ctx, id, plugin);
  ctx.store.clearHostArtifact(id);
  ctx.deps.sharedPorts?.clearDeclarationsForOwner(id);
}

function buildRuntimeProviders(ctx: RuntimeInternals) {
  const { store } = ctx;
  const listEnvironmentProviders = (): PluginEnvironmentProviderRecord[] =>
    collectUniqueProviderRecords(ctx, "environment", (plugin) =>
      plugin.handle.environmentProviders.values(),
    );
  const listMachineProviders = (): PluginMachineProviderRecord[] =>
    collectUniqueProviderRecords(ctx, "machine", (plugin) =>
      plugin.handle.machineProviders.values(),
    );
  return {
    listHooks<K extends Sdk.PluginHookName>(
      hook: K,
    ): PluginHookRegistration<K>[] {
      const registrations: PluginHookRegistration<K>[] = [];
      for (const [id, plugin] of store.loadedEntries()) {
        const handler = plugin.handle.hooks[hook];
        if (handler !== null) registrations.push({ pluginId: id, handler });
      }
      return registrations;
    },
    listEnvironmentCompositions() {
      return store.loadedEntries().flatMap(([pluginId, plugin]) =>
        [...plugin.handle.environmentCompositions.values()].map(
          (composition) => {
            const icon = resolveRegisteredProviderIcon(
              ctx,
              pluginId,
              plugin,
              composition.icon,
            );
            return {
              pluginId,
              composition,
              ...(icon === null ? {} : { icon }),
            };
          },
        ),
      );
    },
    listEnvironmentProviders,
    getEnvironmentProvider: (id: string) =>
      listEnvironmentProviders().find((record) => record.provider.id === id),
    listMachineProviders,
    getMachineProvider: (id: string) =>
      listMachineProviders().find((record) => record.provider.id === id),
    listServerAccessProviders() {
      return store.loadedEntries().flatMap(([pluginId, plugin]) =>
        [...plugin.handle.serverAccessProviders.values()].map((provider) => ({
          pluginId,
          provider,
        })),
      );
    },
  };
}

export function createPluginRuntime(context: PluginRuntimeContext) {
  const store = createPluginStateStore(context.deps.pluginHostArtifacts);
  context.deps.pendingInteractions?.setPluginDirectory({
    isLoaded: (pluginId) => store.hasLoaded(pluginId),
  });
  const ctx: RuntimeInternals = {
    deps: context.deps,
    store,
    machineEnrollments: context.machineEnrollments,
    includedBuiltinNames: context.includedBuiltinNames,
    settingsChanged: context.settingsChanged ?? (() => {}),
    loadRetried: context.loadRetried ?? (() => {}),
    loadTimeoutMs: context.deps.loadTimeoutMs ?? DEFAULT_LOAD_TIMEOUT_MS,
    serviceStopTimeoutMs:
      context.deps.serviceStopTimeoutMs ?? DEFAULT_SERVICE_STOP_TIMEOUT_MS,
    serviceRestartBaseMs:
      context.deps.serviceRestartBaseMs ?? DEFAULT_SERVICE_RESTART_BASE_MS,
    rpcCallers: createPluginRpcCallerRegistry(),
    withLifecycleLock: createKeyedLock<string>(),
    withArtifactLock: createKeyedLock<string>(),
    withPluginOperationLock: createKeyedLock<string>(),
    ownedRootUrls: new Set<string>(),
    serviceContext: new AsyncLocalStorage<ServiceInstance>(),
    boundSdk: undefined,
    boundLoopbackBaseUrl: undefined,
    boundCallerToken: undefined,
  };
  return {
    store,
    statuses: store.statusesView,
    locks: {
      registrationKey: REGISTRATION_MUTATION_KEY,
      withLifecycle: ctx.withLifecycleLock,
      withArtifact: ctx.withArtifactLock,
      withOperation: ctx.withPluginOperationLock,
    },
    setStatus: (
      id: string,
      status: PluginRuntimeStatus,
      detail: string | null = null,
    ) => store.setStatus(id, status, detail),
    setDevBuildProblem: (
      id: string,
      kind: PluginDevBuildKind,
      message: string | null,
    ) => store.setDevBuildProblem(id, kind, message),
    bindSdk(args: { baseUrl: string; callerToken?: string }): void {
      ctx.boundSdk = createNodeRoomSdk({
        baseUrl: args.baseUrl,
        callerToken: args.callerToken,
        fetch: pluginSdkFetch,
      });
      ctx.boundLoopbackBaseUrl = args.baseUrl;
      ctx.boundCallerToken = args.callerToken;
    },
    resolveRpcCaller: ctx.rpcCallers.resolve,
    loadOne: (id: string) => loadOne(ctx, id),
    disposeOne: (id: string) => disposeOne(ctx, id),
    async loadAll(): Promise<void> {
      const ids = Db.listInstalledPlugins(ctx.deps.db)
        .filter((row) => !store.hasLoaded(row.id))
        .map((row) => row.id);
      const results = await Promise.allSettled(
        ids.map((id) => ctx.withLifecycleLock(id, () => loadOne(ctx, id))),
      );
      void pruneStaleHostArtifacts(
        ctx.deps.dataDir,
        ctx.deps.pluginHostArtifacts,
      );
      const failed = results.find((result) => result.status === "rejected");
      if (failed) throw failed.reason;
    },
    async disposeAll(): Promise<void> {
      store.cancelAllLoadRetries();
      for (const id of store.listDisposablePluginIds()) {
        await ctx.withLifecycleLock(id, () => disposeOne(ctx, id));
      }
      releaseMutableRoots(ctx.ownedRootUrls);
      ctx.ownedRootUrls.clear();
    },
    handleUncaughtException: (error: unknown) =>
      handleUncaughtException(ctx, error),
    invokeWrapped: <T>(id: string, label: string, run: () => T | Promise<T>) =>
      invokeWrapped(ctx, id, label, run),
    wireLookup<T>(
      id: string,
      find: (plugin: LoadedPlugin) => T | undefined,
    ): PluginWireLookup<T> {
      const plugin = store.getLoaded(id);
      if (!plugin) {
        const row = Db.getInstalledPlugin(ctx.deps.db, id);
        if (!row) return { outcome: "unknown-plugin" };
        return { outcome: "not-running", ...store.getStatusForRow(row) };
      }
      const value = find(plugin);
      return value === undefined
        ? { outcome: "not-found" }
        : { outcome: "found", value };
    },
    emitThreadEvent: <E extends PluginThreadEventName>(
      event: E,
      buildPayload: () => PluginThreadEventPayloads[E] | null,
    ) => emitThreadEvent(ctx, event, buildPayload),
    buildQueuedMessageEventEmitter:
      (event: Extract<PluginThreadEventName, `message.${string}`>) =>
      (entry: Domain.ThreadQueuedMessage) => {
        void emitThreadEvent(ctx, event, () => ({ entry }));
      },
    buildThreadDto: (thread: Domain.Thread) =>
      toThreadResponseFromThread(
        { db: ctx.deps.db, hub: ctx.deps.hub },
        { thread },
      ),
    checkPluginSdkRange,
    sourceKind: sourceKindOf,
    isPackagedBuiltinEntry,
    isBuiltinPluginId: (id: string) =>
      Db.getInstalledPlugin(ctx.deps.db, id)?.provenance === "builtin",
    isSafeModeExemptRow: (row: SafeModeRow) => isSafeModeExemptRow(ctx, row),
    isSuppressedBySafeMode: (row: SafeModeEnabledRow) =>
      isSuppressedBySafeMode(ctx, row),
    safeModeActivationRefusal(
      args: SafeModeActivationRefusalArgs,
    ): string | null {
      if (isSafeModeExempt(ctx, args) || !Db.getPluginSafeMode(ctx.deps.db)) {
        return null;
      }
      return `plugin safe mode is on; turn it off with \`room-cli plugin safe-mode off\` before you ${args.action} "${args.pluginId}"`;
    },
    providers: buildRuntimeProviders(ctx),
  };
}

export type PluginRuntime = ReturnType<typeof createPluginRuntime>;
