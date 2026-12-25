import * as Db from "@cloudroom/db";
import { derivePluginId } from "@cloudroom/domain";
import {
  buildPluginApp,
  buildPluginHost,
  buildPluginServer,
} from "@cloudroom/plugin-build";
import type {
  InstalledPlugin,
  PluginSourceSelection,
} from "@cloudroom/server-contract";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, stat } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { errorMessage } from "../lib/error-log-fields.js";
import {
  MARKETPLACE_FETCH_TIMEOUT_MS,
  MARKETPLACE_PACKUMENT_MAX_BYTES,
  assertPublicMarketplaceUrl,
  boundedResponseJson,
  publicMarketplaceFetch,
} from "../plugin-catalog/marketplace-http.js";
import { validatePluginArtifactMeta } from "./app-bundle.js";
import { getPluginBuildToolchain } from "./build-toolchain.js";
import { resolveSelectedSubdirectory } from "./collection-manifest.js";
import { installGitDependencies } from "./git-plugin-dependencies.js";
import { gitSelectorRefName } from "./git-source-intent.js";
import * as Sources from "./install-sources.js";
import { readPluginManifest, type PluginManifest } from "./manifest.js";
import type { ActivateManagedUpdateArgs } from "./plugin-activation.js";
import type { PluginRegistration } from "./plugin-registration.js";
import type { PluginRuntime } from "./plugin-runtime.js";
import type { PluginServiceDeps } from "./plugin-service-internal.js";
import * as Resolver from "./update-resolver.js";

export interface InstallRegistrationIdentity {
  provenance: Db.PluginProvenance;
  sourceIntent: Db.PluginSourceIntent;
}

export interface RegisterInstalledArgs extends InstallRegistrationIdentity {
  rootDir: string;
  source: string;
  exactResolution: Db.PluginExactResolution;
  refuseEngineMismatch: boolean;
  validated: boolean;
  activeArtifactId?: string;
  preparedManifest?: PluginManifest;
  beforePersist?: () => Promise<void>;
}

export interface InstallContext {
  provenance: Db.PluginProvenance;
  expectedPluginId?: string;
  expectedGitCommit?: string;
  npmRegistry?: string;
  expectedNpmVersion?: string;
  expectedNpmIntegrity?: string;
}

interface ManagedPluginArtifactsContext {
  deps: PluginServiceDeps;
  runtime: PluginRuntime;
  registration: Pick<
    PluginRegistration,
    | "assertInstallRegistrationAvailable"
    | "refuseBuiltinShadow"
    | "registerInstalled"
  >;
  activateManagedUpdate: (args: ActivateManagedUpdateArgs) => Promise<void>;
}

interface ArtifactsRuntime extends ManagedPluginArtifactsContext {
  probeMemo: Map<string, Promise<Resolver.GitCandidateProbeResult>>;
}

type ParsedGitSource = Extract<
  ReturnType<typeof Sources.parsePluginSource>,
  { kind: "git" }
>;
type ParsedNpmSource = Extract<
  ReturnType<typeof Sources.parsePluginSource>,
  { kind: "npm" }
>;

type GitStageOutcome =
  | {
      outcome: "valid";
      manifest: PluginManifest;
      devMode: boolean;
      rootDir: string | null;
      artifactId: string | null;
    }
  | {
      outcome: "incompatible";
      manifest: PluginManifest;
      devMode: boolean;
      reasons: Resolver.CompatibilityProblem[];
    }
  | { outcome: "invalid"; detail: string };

const PROBE_CACHE_CAP = 256;
const FULL_SHA_RE = /^[0-9a-f]{40}$/u;
const DEFAULT_INSTALL_CONTEXT: InstallContext = {
  provenance: { kind: "direct" },
};

function formatNpmSource(
  intent: Resolver.NpmSourceIntentForResolution,
): string {
  return intent.specKind === "default"
    ? `npm:${intent.packageName}`
    : `npm:${intent.packageName}@${intent.requestedSpec}`;
}

function findGitArtifact(
  rt: ArtifactsRuntime,
  pluginId: string,
  path: string,
  commit: string,
): Db.PluginArtifactRow | undefined {
  return Db.getPluginArtifactByResolution(rt.deps.db, {
    sourceKind: "git",
    pluginId,
    path,
    commit,
  });
}

function findNpmArtifact(
  rt: ArtifactsRuntime,
  pluginId: string,
  path: string,
  candidate: Resolver.NpmResolvedCandidate,
): Db.PluginArtifactRow | undefined {
  return Db.getPluginArtifactByResolution(rt.deps.db, {
    sourceKind: "npm",
    pluginId,
    path,
    version: candidate.version,
    integrity: candidate.integrity,
  });
}

async function runNpmInstallIntoStaging(
  stagingPrefix: string,
  registry: string,
  packageName: string,
  version: string,
): Promise<void> {
  await Sources.runInstallCommand("npm", [
    "install",
    "--prefix",
    stagingPrefix,
    "--ignore-scripts",
    "--omit=optional",
    "--no-audit",
    "--no-fund",
    "--registry",
    registry,
    "--",
    `${packageName}@${version}`,
  ]);
}

async function checkoutGitCommit(
  url: string,
  destDir: string,
  commit: string,
  notFoundHint?: string,
): Promise<void> {
  const winFlags =
    process.platform === "win32" ? ["-c", "core.longpaths=true"] : [];
  await Sources.runInstallCommand(
    "git",
    [...winFlags, "clone", "--quiet", ...winFlags, url, destDir],
    { notFoundHint },
  );
  await Sources.runInstallCommand("git", [
    "-C",
    destDir,
    "checkout",
    "--quiet",
    "--detach",
    commit,
  ]);
}

async function extractLockfileIntegrity(
  prefix: string,
  packageName: string,
): Promise<string | null> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(join(prefix, "package-lock.json"), "utf8"));
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const lock = raw as Record<string, unknown>;
  const lookup = (bag: unknown, key: string): string | null => {
    if (typeof bag !== "object" || bag === null) return null;
    const entry = (bag as Record<string, unknown>)[key];
    return typeof entry === "object" &&
      entry !== null &&
      "integrity" in entry &&
      typeof entry.integrity === "string"
      ? entry.integrity
      : null;
  };
  return (
    lookup(lock.packages, `node_modules/${packageName}`) ??
    lookup(lock.dependencies, packageName)
  );
}

async function queryNpmRegistry(
  probeDir: string,
  packageName: string,
): Promise<string> {
  const scope = packageName.startsWith("@")
    ? packageName.slice(0, packageName.indexOf("/"))
    : null;
  for (const key of scope ? [`${scope}:registry`, "registry"] : ["registry"]) {
    const value = await Sources.runInstallCommand("npm", [
      "config",
      "get",
      key,
      "--prefix",
      probeDir,
    ]);
    if (value.length > 0 && value !== "undefined" && value !== "null") {
      return value;
    }
  }
  throw new Error(`npm did not resolve a registry for ${packageName}`);
}

export function createListedRegistryNpmResolverRun(listedRegistry: string) {
  return Resolver.createNpmResolverRun({
    fetch: (input, init) => {
      assertPublicMarketplaceUrl(listedRegistry);
      return publicMarketplaceFetch(input, {
        ...init,
        redirect: "error",
        signal: AbortSignal.timeout(MARKETPLACE_FETCH_TIMEOUT_MS),
      });
    },
    readJson: (response) =>
      boundedResponseJson(
        response,
        MARKETPLACE_PACKUMENT_MAX_BYTES,
        "npm registry metadata",
      ),
  });
}

function npmRunForRegistry(listedRegistry: string | undefined) {
  if (listedRegistry === undefined) return Resolver.createNpmResolverRun();
  assertPublicMarketplaceUrl(listedRegistry);
  return createListedRegistryNpmResolverRun(listedRegistry);
}

function verifyExpectedPluginId(
  ctx: InstallContext,
  manifestId: string,
  source: string,
): void {
  if (
    ctx.expectedPluginId !== undefined &&
    ctx.expectedPluginId !== manifestId
  ) {
    throw new Error(
      `install refused: ${source} declares plugin id "${manifestId}" but the catalog entry expects "${ctx.expectedPluginId}"`,
    );
  }
}

async function validateManifestOnly(
  rt: ArtifactsRuntime,
  rootDir: string,
  refuseEngineMismatch: boolean,
): Promise<PluginManifest> {
  const manifest = await readPluginManifest(rootDir);
  if (refuseEngineMismatch) {
    const problem = rt.runtime.checkPluginSdkRange(manifest);
    if (problem) {
      throw new Error(`install refused: plugin "${manifest.id}" ${problem}`);
    }
  }
  return manifest;
}

async function verifyBundleMetadata(
  rootDir: string,
  manifest: PluginManifest,
  artifact: "server" | "app" | "host",
  required: boolean,
): Promise<void> {
  let raw: string;
  try {
    raw = await readFile(
      join(rootDir, "dist", `${artifact}.meta.json`),
      "utf8",
    );
  } catch {
    if (required) {
      throw new Error(
        `install refused: ${artifact} artifact for plugin "${manifest.id}" is missing dist/${artifact}.meta.json`,
      );
    }
    return;
  }
  const problem = validatePluginArtifactMeta({
    artifact,
    raw,
    pluginId: manifest.id,
    pluginVersion: manifest.version,
  });
  if (problem !== null) throw new Error(`install refused: ${problem}`);
}

async function buildBundleOrThrow(
  label: string,
  pluginId: string,
  run: () => Promise<unknown>,
): Promise<void> {
  try {
    await run();
  } catch (err) {
    throw new Error(
      `install failed: ${label} bundle build for "${pluginId}" failed: ${errorMessage(err)}`,
    );
  }
}

async function validateInstallDir(
  rt: ArtifactsRuntime,
  args: { rootDir: string; source: string; refuseEngineMismatch: boolean },
): Promise<PluginManifest> {
  const manifest = await validateManifestOnly(
    rt,
    args.rootDir,
    args.refuseEngineMismatch,
  );
  const kind = rt.runtime.sourceKind(args.source);
  if (kind === "git") await installGitDependencies(args.rootDir);
  if (manifest.appEntry !== undefined) {
    if (kind === "npm") {
      const hasAppJs = await stat(join(args.rootDir, "dist", "app.js"))
        .then(() => true)
        .catch(() => false);
      if (!hasAppJs) {
        throw new Error(
          `install refused: npm plugins with a frontend (bb.app) must publish a prebuilt bundle — "${manifest.id}" is missing dist/app.js + dist/app.meta.json`,
        );
      }
    } else if (
      !rt.runtime.isPackagedBuiltinEntry({
        kind,
        manifest,
        rootDir: args.rootDir,
        artifact: "app",
      })
    ) {
      const toolchain = await getPluginBuildToolchain(rt.deps);
      await buildBundleOrThrow("frontend", manifest.id, () =>
        buildPluginApp(args.rootDir, rt.deps.appVersion, toolchain),
      );
    }
  }
  if (kind === "git") {
    const toolchain = await getPluginBuildToolchain(rt.deps);
    await buildBundleOrThrow("server", manifest.id, () =>
      buildPluginServer(args.rootDir, rt.deps.appVersion, toolchain),
    );
    if (manifest.hostEntry !== undefined) {
      await buildBundleOrThrow("host", manifest.id, () =>
        buildPluginHost(args.rootDir, rt.deps.appVersion, toolchain),
      );
    }
  }
  if (kind === "git" || kind === "npm") {
    await verifyBundleMetadata(
      args.rootDir,
      manifest,
      "server",
      kind === "git",
    );
    if (manifest.appEntry !== undefined) {
      await verifyBundleMetadata(args.rootDir, manifest, "app", kind === "npm");
    }
    if (manifest.hostEntry !== undefined) {
      await verifyBundleMetadata(args.rootDir, manifest, "host", true);
    }
  }
  return manifest;
}

async function resolveRegistryUrl(
  rt: ArtifactsRuntime,
  listed: string | undefined,
  packageName: string,
): Promise<string> {
  const probeDir = join(rt.deps.dataDir, "plugins", "npm", ".registry");
  await mkdir(probeDir, { recursive: true });
  return listed ?? (await queryNpmRegistry(probeDir, packageName));
}

async function matchesReusableArtifact(
  existing: Db.PluginArtifactRow | undefined,
  hashDir: string,
): Promise<Db.PluginArtifactRow | undefined> {
  if (
    !existing ||
    (existing.validationResult !== "valid" &&
      existing.validationResult !== "pending") ||
    existing.contentHash === null
  ) {
    return undefined;
  }
  return (await Sources.hashInstallDir(hashDir).catch(() => null)) ===
    existing.contentHash
    ? existing
    : undefined;
}

function markPendingArtifactValid(
  rt: ArtifactsRuntime,
  artifact: Db.PluginArtifactRow,
): void {
  if (
    artifact.validationResult === "pending" &&
    artifact.contentHash !== null
  ) {
    Db.setPluginArtifactValidation(rt.deps.db, artifact.id, {
      contentHash: artifact.contentHash,
      validationResult: "valid",
      validatedAt: Date.now(),
    });
  }
}

async function checkReusableArtifact(
  rt: ArtifactsRuntime,
  existing: Db.PluginArtifactRow | undefined,
  hashDir: string,
): Promise<Db.PluginArtifactRow | undefined> {
  const matched = await matchesReusableArtifact(existing, hashDir);
  if (matched) markPendingArtifactValid(rt, matched);
  return matched;
}

function finalizeArtifactValidation(
  rt: ArtifactsRuntime,
  artifactId: string,
  contentHash: string,
): void {
  if (
    !Db.setPluginArtifactValidation(rt.deps.db, artifactId, {
      contentHash,
      validationResult: "valid",
      validatedAt: Date.now(),
    })
  ) {
    throw new Error(`plugin artifact disappeared: ${artifactId}`);
  }
}

function upsertPendingGitArtifact(
  rt: ArtifactsRuntime,
  owned: Db.PluginArtifactRow | undefined,
  pluginId: string,
  commit: string,
  checkoutRoot: string,
  path: string,
  contentHash: string,
): Db.PluginArtifactRow {
  if (!owned) {
    return Db.createPluginArtifact(rt.deps.db, {
      id: randomUUID(),
      pluginId,
      sourceKind: "git",
      npmResolvedVersion: null,
      gitResolvedCommit: commit,
      gitCheckoutRoot: checkoutRoot,
      path,
      integrity: null,
      contentHash,
      validationResult: "pending",
      validatedAt: null,
    });
  }
  Db.setPluginArtifactGitCheckoutRoot(rt.deps.db, owned.id, checkoutRoot);
  Db.setPluginArtifactValidation(rt.deps.db, owned.id, {
    contentHash,
    validationResult: "pending",
    validatedAt: null,
  });
  return owned;
}

function upsertPendingNpmArtifact(
  rt: ArtifactsRuntime,
  owned: Db.PluginArtifactRow | undefined,
  pluginId: string,
  candidate: Resolver.NpmResolvedCandidate,
  path: string,
  contentHash: string,
  resetExisting: boolean,
): Db.PluginArtifactRow {
  if (!owned) {
    return Db.createPluginArtifact(rt.deps.db, {
      id: randomUUID(),
      pluginId,
      sourceKind: "npm",
      npmResolvedVersion: candidate.version,
      gitResolvedCommit: null,
      gitCheckoutRoot: null,
      path,
      integrity: candidate.integrity,
      contentHash,
      validationResult: "pending",
      validatedAt: null,
    });
  }
  if (resetExisting) {
    Db.setPluginArtifactValidation(rt.deps.db, owned.id, {
      contentHash,
      validationResult: "pending",
      validatedAt: null,
    });
  }
  return owned;
}

async function recomputeAncestorHashes(
  rt: ArtifactsRuntime,
  checkoutRoot: string,
  changedRoot: string,
  changedArtifactId: string,
): Promise<void> {
  const all = Db.listPluginArtifactsAtOrUnderPath(
    rt.deps.db,
    checkoutRoot,
    sep,
  );
  for (const art of all) {
    if (art.id === changedArtifactId) continue;
    const rel = relative(art.path, changedRoot);
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`)) continue;
    const nextHash = await Sources.hashInstallDir(art.path);
    const ok = Db.setPluginArtifactValidation(
      rt.deps.db,
      art.id,
      art.validationResult === "pending"
        ? {
            contentHash: nextHash,
            validationResult: "pending",
            validatedAt: null,
          }
        : {
            contentHash: nextHash,
            validationResult: "valid",
            validatedAt: art.validatedAt ?? Date.now(),
          },
    );
    if (!ok) throw new Error(`plugin artifact disappeared: ${art.id}`);
  }
}

async function promoteAndFinalizeGitArtifact(
  rt: ArtifactsRuntime,
  args: {
    pluginId: string;
    artifactId: string;
    stagingDir: string;
    targetDir: string;
    targetRoot: string;
    subdirectory: string | null;
    contentHash: string;
  },
): Promise<void> {
  const preserveNestedRoots = Sources.nestedPluginRoots(
    args.targetRoot,
    Db.listPluginArtifactsUnderPath(rt.deps.db, args.targetRoot, sep).map(
      (art) => art.path,
    ),
  );
  const finalHash = await Sources.promoteGitPluginArtifact({
    stagingDir: args.stagingDir,
    targetDir: args.targetDir,
    subdirectory: args.subdirectory,
    contentHash: args.contentHash,
    preserveNestedRoots,
  });
  await recomputeAncestorHashes(
    rt,
    args.targetDir,
    args.targetRoot,
    args.artifactId,
  );
  await rt.deps.afterArtifactPromoted?.({
    pluginId: args.pluginId,
    artifactId: args.artifactId,
    path: args.targetRoot,
  });
  finalizeArtifactValidation(rt, args.artifactId, finalHash);
}

async function promoteAndFinalizeNpmArtifact(
  rt: ArtifactsRuntime,
  pluginId: string,
  artifactId: string,
  stagingPrefix: string,
  targetPrefix: string,
  targetRoot: string,
  contentHash: string,
): Promise<void> {
  await Sources.promoteImmutableDir({
    stagingDir: stagingPrefix,
    targetDir: targetPrefix,
    contentHash,
  });
  await rt.deps.afterArtifactPromoted?.({
    pluginId,
    artifactId,
    path: targetRoot,
  });
  finalizeArtifactValidation(rt, artifactId, contentHash);
}

async function probeGitTagCheckout(
  rt: ArtifactsRuntime,
  parsed: ParsedGitSource,
  source: string,
  selection: PluginSourceSelection,
  context: InstallContext,
  candidate: Resolver.GitSemverTag,
): Promise<Resolver.GitCandidateProbeResult> {
  const targetDir = Sources.gitArtifactCacheDir(
    rt.deps.dataDir,
    parsed.cachePath,
    candidate.commit,
  );
  const probeDir = `${targetDir}.install-probe-${randomUUID()}`;
  await mkdir(dirname(probeDir), { recursive: true });
  try {
    rt.deps.onArtifactMaterialize?.({ path: targetDir });
    await checkoutGitCommit(parsed.url, probeDir, candidate.commit);
    const subdir = await resolveSelectedSubdirectory({
      checkoutDir: probeDir,
      selection,
      sourceLabel: source,
    });
    const realRoot = await Sources.realPathInside(
      probeDir,
      Sources.pluginRootDir(probeDir, subdir),
      "git plugin subdirectory",
      subdir === null,
    );
    const manifest = await readPluginManifest(realRoot);
    verifyExpectedPluginId(context, manifest.id, source);
    const compat = Resolver.evaluateCompatibility({
      sdkRange: manifest.pluginSdkRange,
      appVersion: rt.deps.appVersion,
    });
    return compat.effective.length > 0
      ? {
          outcome: "incompatible",
          reasons: compat.effective,
          devMode: compat.devMode,
        }
      : { outcome: "compatible", devMode: compat.devMode };
  } catch (err) {
    return { outcome: "invalid", detail: errorMessage(err) };
  } finally {
    await rm(probeDir, { recursive: true, force: true });
  }
}

function probeGitTagMemoized(
  rt: ArtifactsRuntime,
  parsed: ParsedGitSource,
  source: string,
  selection: PluginSourceSelection,
  context: InstallContext,
  candidate: Resolver.GitSemverTag,
): Promise<Resolver.GitCandidateProbeResult> {
  const key = JSON.stringify([
    parsed.url,
    candidate.commit,
    selection,
    context.expectedPluginId ?? null,
  ]);
  const hit = rt.probeMemo.get(key);
  if (hit) return hit;
  const pending = probeGitTagCheckout(
    rt,
    parsed,
    source,
    selection,
    context,
    candidate,
  );
  rt.probeMemo.set(key, pending);
  if (rt.probeMemo.size > PROBE_CACHE_CAP) {
    const oldest = rt.probeMemo.keys().next();
    if (!oldest.done) rt.probeMemo.delete(oldest.value);
  }
  const evict = () => {
    if (rt.probeMemo.get(key) === pending) rt.probeMemo.delete(key);
  };
  void pending.then((outcome) => {
    if (outcome.outcome === "invalid") evict();
  }, evict);
  return pending;
}

async function resolveGitInstallSelector(
  rt: ArtifactsRuntime,
  parsed: ParsedGitSource,
  source: string,
  selection: PluginSourceSelection,
  ctx: InstallContext,
): Promise<{ selector: Db.PluginGitSelector; commit: string }> {
  const { selector } = parsed;
  if (selector.kind !== "range") {
    const literal = await Resolver.resolveGitRef({
      url: parsed.url,
      ref: selector.ref,
    });
    if (selector.kind === "ref") {
      if (literal.outcome === "unavailable") {
        throw new Error(`install failed: ${literal.detail}`);
      }
      return {
        selector: { kind: "ref", ref: selector.ref, refKind: literal.refKind },
        commit: literal.commit,
      };
    }
    if (literal.outcome === "resolved") {
      throw new Error(
        `install refused: "${selector.ref}" is both a semver range and a ${literal.refKind} of ${parsed.url}. ` +
          `Install \`git:${parsed.url}@ref:${selector.ref}\` for the ${literal.refKind}, or ` +
          `\`git:${parsed.url}@semver:${selector.range}\` to resolve the range over release tags`,
      );
    }
  }
  const tagPrefix = selector.kind === "range" ? selector.tagPrefix : "";
  const resolved = await Resolver.resolveGitRange({
    url: parsed.url,
    range: selector.range,
    tagPrefix,
    probeCandidate: (candidate) =>
      probeGitTagMemoized(rt, parsed, source, selection, ctx, candidate),
  });
  if (resolved.outcome === "unavailable") {
    throw new Error(`install failed: ${resolved.detail}`);
  }
  return {
    selector: {
      kind: "range",
      range: selector.range,
      tagPrefix,
      resolvedTag: resolved.tag,
    },
    commit: resolved.commit,
  };
}

async function tryReuseCachedGitInstall(
  rt: ArtifactsRuntime,
  targetDir: string,
  source: string,
  selection: PluginSourceSelection,
  resolvedCommit: string,
  context: InstallContext,
  identityFor: (subdir: string | null) => InstallRegistrationIdentity,
): Promise<InstalledPlugin | null> {
  const cachedSubdir = await resolveSelectedSubdirectory({
    checkoutDir: targetDir,
    selection,
    sourceLabel: source,
  }).catch(() => undefined);
  if (cachedSubdir === undefined) return null;
  const identity = identityFor(cachedSubdir);
  const targetRoot = Sources.pluginRootDir(targetDir, cachedSubdir);
  const realRoot = await Sources.realPathInside(
    targetDir,
    targetRoot,
    "git plugin subdirectory",
    cachedSubdir === null,
  ).catch(() => null);
  const manifest = realRoot
    ? await readPluginManifest(realRoot).catch(() => null)
    : null;
  if (!manifest) return null;
  verifyExpectedPluginId(context, manifest.id, source);
  rt.registration.assertInstallRegistrationAvailable(
    Db.getInstalledPlugin(rt.deps.db, manifest.id),
    identity,
    manifest.id,
  );
  const reusable = await checkReusableArtifact(
    rt,
    findGitArtifact(rt, manifest.id, targetRoot, resolvedCommit),
    targetRoot,
  );
  if (!reusable) return null;
  return rt.registration.registerInstalled({
    rootDir: targetRoot,
    source,
    ...identity,
    exactResolution: { kind: "git", commit: resolvedCommit },
    refuseEngineMismatch: true,
    validated: true,
    activeArtifactId: reusable.id,
  });
}

async function materializeAndRegisterGitInstall(
  rt: ArtifactsRuntime,
  args: {
    parsed: ParsedGitSource;
    source: string;
    selection: PluginSourceSelection;
    resolvedCommit: string;
    checkoutRef: string;
    targetDir: string;
    stagingDir: string;
    context: InstallContext;
    identityFor: (subdir: string | null) => InstallRegistrationIdentity;
  },
): Promise<InstalledPlugin> {
  rt.deps.onArtifactMaterialize?.({ path: args.targetDir });
  await checkoutGitCommit(
    args.parsed.url,
    args.stagingDir,
    args.resolvedCommit,
    '"git" was not found on PATH — git: plugin installs require git',
  );
  const subdir = await resolveSelectedSubdirectory({
    checkoutDir: args.stagingDir,
    selection: args.selection,
    sourceLabel: args.source,
  });
  const identity = args.identityFor(subdir);
  const targetRoot = Sources.pluginRootDir(args.targetDir, subdir);
  const stagedRealRoot = await Sources.realPathInside(
    args.stagingDir,
    Sources.pluginRootDir(args.stagingDir, subdir),
    "git plugin subdirectory",
    subdir === null,
  );
  const manifest = await readPluginManifest(stagedRealRoot);
  verifyExpectedPluginId(args.context, manifest.id, args.source);
  rt.registration.assertInstallRegistrationAvailable(
    Db.getInstalledPlugin(rt.deps.db, manifest.id),
    identity,
    manifest.id,
  );
  rt.registration.refuseBuiltinShadow(manifest.id);
  const checkedOutOid = await Sources.runInstallCommand("git", [
    "-C",
    args.stagingDir,
    "rev-parse",
    "HEAD",
  ]);
  if (!checkedOutOid.startsWith(args.resolvedCommit)) {
    throw new Error(
      `git resolved ${args.checkoutRef} to ${args.resolvedCommit}, but checked out ${checkedOutOid}`,
    );
  }
  await validateInstallDir(rt, {
    rootDir: stagedRealRoot,
    source: args.source,
    refuseEngineMismatch: true,
  });
  const contentHash = await Sources.hashInstallDir(stagedRealRoot);
  const artifact = upsertPendingGitArtifact(
    rt,
    findGitArtifact(rt, manifest.id, targetRoot, args.resolvedCommit),
    manifest.id,
    args.resolvedCommit,
    args.targetDir,
    targetRoot,
    contentHash,
  );
  return rt.registration.registerInstalled({
    rootDir: targetRoot,
    source: args.source,
    ...identity,
    exactResolution: { kind: "git", commit: args.resolvedCommit },
    refuseEngineMismatch: true,
    validated: true,
    activeArtifactId: artifact.id,
    preparedManifest: manifest,
    beforePersist: () =>
      promoteAndFinalizeGitArtifact(rt, {
        pluginId: manifest.id,
        artifactId: artifact.id,
        stagingDir: args.stagingDir,
        targetDir: args.targetDir,
        targetRoot,
        subdirectory: subdir,
        contentHash,
      }),
  });
}

async function installGitSource(
  rt: ArtifactsRuntime,
  parsed: ParsedGitSource,
  source: string,
  selection: PluginSourceSelection,
  ctx: InstallContext = DEFAULT_INSTALL_CONTEXT,
): Promise<InstalledPlugin> {
  const { selector, commit } = await resolveGitInstallSelector(
    rt,
    parsed,
    source,
    selection,
    ctx,
  );
  if (ctx.expectedGitCommit !== undefined && commit !== ctx.expectedGitCommit) {
    throw new Error(
      `install refused: the git source changed after confirmation; expected ${ctx.expectedGitCommit}, resolved ${commit}`,
    );
  }
  const identityFor = (
    subdirectory: string | null,
  ): InstallRegistrationIdentity => ({
    provenance: ctx.provenance,
    sourceIntent: { kind: "git", url: parsed.url, subdirectory, selector },
  });
  const targetDir = Sources.gitArtifactCacheDir(
    rt.deps.dataDir,
    parsed.cachePath,
    commit,
  );
  return rt.runtime.locks.withArtifact(targetDir, async () => {
    const stagingDir = `${targetDir}.staging`;
    await rm(stagingDir, { recursive: true, force: true });
    const reused = await tryReuseCachedGitInstall(
      rt,
      targetDir,
      source,
      selection,
      commit,
      ctx,
      identityFor,
    );
    if (reused) return reused;
    await mkdir(dirname(targetDir), { recursive: true });
    try {
      return await materializeAndRegisterGitInstall(rt, {
        parsed,
        source,
        selection,
        resolvedCommit: commit,
        checkoutRef: gitSelectorRefName(selector),
        targetDir,
        stagingDir,
        context: ctx,
        identityFor,
      });
    } catch (err) {
      await rm(stagingDir, { recursive: true, force: true });
      throw err;
    }
  });
}

async function selectConfirmedNpmCandidate(
  rt: ArtifactsRuntime,
  parsed: ParsedNpmSource,
  intent: Resolver.NpmSourceIntentForResolution,
  context: InstallContext,
): Promise<Resolver.NpmResolvedCandidate> {
  const pick = await Resolver.selectNpmCandidate({
    intent,
    appVersion: rt.deps.appVersion,
    run: npmRunForRegistry(context.npmRegistry),
  });
  if (pick.outcome === "unavailable") {
    throw new Error(`install failed: ${pick.detail}`);
  }
  if (pick.outcome === "incompatible") {
    throw new Error(
      `install refused: ${pick.newest.display} ${pick.reasons.map((p) => p.message).join("; ")}`,
    );
  }
  const { candidate } = pick;
  if (
    context.expectedNpmVersion !== undefined &&
    candidate.version !== context.expectedNpmVersion
  ) {
    throw new Error(
      `install refused: the npm source changed after confirmation; expected ${parsed.name}@${context.expectedNpmVersion}, resolved ${candidate.display}`,
    );
  }
  if (
    context.expectedNpmIntegrity !== undefined &&
    candidate.integrity !== context.expectedNpmIntegrity
  ) {
    throw new Error(
      `install refused: the npm integrity changed after confirmation; expected ${context.expectedNpmIntegrity}, resolved ${candidate.integrity}`,
    );
  }
  return candidate;
}

async function stageAndValidateNpmPackage(
  rt: ArtifactsRuntime,
  args: {
    stagingPrefix: string;
    targetRoot: string;
    registry: string;
    packageName: string;
    source: string;
    candidate: Resolver.NpmResolvedCandidate;
    integrityErrorPrefix: string;
    expectedManifestId?: string;
  },
): Promise<{ manifest: PluginManifest; contentHash: string }> {
  rt.deps.onArtifactMaterialize?.({ path: args.targetRoot });
  await runNpmInstallIntoStaging(
    args.stagingPrefix,
    args.registry,
    args.packageName,
    args.candidate.version,
  );
  const manifest = await validateInstallDir(rt, {
    rootDir: Sources.npmPackageRoot(args.stagingPrefix, args.packageName),
    source: args.source,
    refuseEngineMismatch: true,
  });
  if (
    args.expectedManifestId !== undefined &&
    manifest.id !== args.expectedManifestId
  ) {
    throw new Error(
      `update refused: candidate manifest id changed from "${args.expectedManifestId}" to "${manifest.id}"`,
    );
  }
  const installedIntegrity = await extractLockfileIntegrity(
    args.stagingPrefix,
    args.packageName,
  );
  if (
    args.candidate.integrity.length > 0 &&
    installedIntegrity !== null &&
    installedIntegrity !== args.candidate.integrity
  ) {
    throw new Error(
      `${args.integrityErrorPrefix}: integrity for ${args.candidate.display} did not match registry metadata`,
    );
  }
  return {
    manifest,
    contentHash: await Sources.hashInstallDir(args.stagingPrefix),
  };
}

async function materializeAndRegisterNpmInstall(
  rt: ArtifactsRuntime,
  args: {
    parsed: ParsedNpmSource;
    source: string;
    registry: string;
    identity: InstallRegistrationIdentity;
    candidate: Resolver.NpmResolvedCandidate;
    exactResolution: Db.PluginExactResolution;
    prefix: string;
    rootDir: string;
    stagingPrefix: string;
    existing: Db.PluginArtifactRow | undefined;
  },
): Promise<InstalledPlugin> {
  await mkdir(args.stagingPrefix, { recursive: true });
  try {
    const { manifest, contentHash } = await stageAndValidateNpmPackage(rt, {
      stagingPrefix: args.stagingPrefix,
      targetRoot: args.rootDir,
      registry: args.registry,
      packageName: args.parsed.name,
      source: args.source,
      candidate: args.candidate,
      integrityErrorPrefix: "install failed",
    });
    const owned =
      args.existing ??
      findNpmArtifact(rt, manifest.id, args.rootDir, args.candidate);
    const artifact = upsertPendingNpmArtifact(
      rt,
      owned,
      manifest.id,
      args.candidate,
      args.rootDir,
      contentHash,
      true,
    );
    return await rt.registration.registerInstalled({
      rootDir: args.rootDir,
      source: args.source,
      ...args.identity,
      exactResolution: args.exactResolution,
      refuseEngineMismatch: true,
      validated: true,
      activeArtifactId: artifact.id,
      preparedManifest: manifest,
      beforePersist: () =>
        promoteAndFinalizeNpmArtifact(
          rt,
          manifest.id,
          artifact.id,
          args.stagingPrefix,
          args.prefix,
          args.rootDir,
          contentHash,
        ),
    });
  } catch (err) {
    await rm(args.stagingPrefix, { recursive: true, force: true });
    throw err;
  }
}

async function installNpmSource(
  rt: ArtifactsRuntime,
  parsed: ParsedNpmSource,
  source: string,
  ctx: InstallContext = DEFAULT_INSTALL_CONTEXT,
): Promise<InstalledPlugin> {
  const registry = await resolveRegistryUrl(rt, ctx.npmRegistry, parsed.name);
  const intent: Resolver.NpmSourceIntentForResolution = {
    packageName: parsed.name,
    registry,
    requestedSpec: parsed.spec,
    specKind: parsed.specKind,
  };
  const identity: InstallRegistrationIdentity = {
    provenance: ctx.provenance,
    sourceIntent: { kind: "npm", ...intent },
  };
  const pluginId = derivePluginId(parsed.name);
  verifyExpectedPluginId(ctx, pluginId, source);
  rt.registration.assertInstallRegistrationAvailable(
    Db.getInstalledPlugin(rt.deps.db, pluginId),
    identity,
    pluginId,
  );
  const candidate = await selectConfirmedNpmCandidate(rt, parsed, intent, ctx);
  const prefix = Sources.npmArtifactCacheDir(
    rt.deps.dataDir,
    parsed.name,
    candidate.version,
  );
  const rootDir = Sources.npmPackageRoot(prefix, parsed.name);
  const exactResolution: Db.PluginExactResolution = {
    kind: "npm",
    version: candidate.version,
    integrity: candidate.integrity,
  };
  return rt.runtime.locks.withArtifact(prefix, async () => {
    const stagingPrefix = `${prefix}.staging`;
    await rm(stagingPrefix, { recursive: true, force: true });
    const cachedManifest = await readPluginManifest(rootDir).catch(() => null);
    const existing = cachedManifest
      ? findNpmArtifact(rt, cachedManifest.id, rootDir, candidate)
      : undefined;
    const reusable = await checkReusableArtifact(rt, existing, prefix);
    if (reusable) {
      return rt.registration.registerInstalled({
        rootDir,
        source,
        ...identity,
        exactResolution,
        refuseEngineMismatch: true,
        validated: true,
        activeArtifactId: reusable.id,
      });
    }
    return materializeAndRegisterNpmInstall(rt, {
      parsed,
      source,
      registry,
      identity,
      candidate,
      exactResolution,
      prefix,
      rootDir,
      stagingPrefix,
      existing,
    });
  });
}

async function activateGitUpdate(
  rt: ArtifactsRuntime,
  args: {
    row: Db.InstalledPluginRow;
    url: string;
    commit: string;
    targetRoot: string;
    manifest: PluginManifest;
    artifactId: string;
    activationSelector: Db.PluginGitSelector;
    beforePersist?: () => Promise<void>;
  },
): Promise<void> {
  await rt.activateManagedUpdate({
    row: args.row,
    rootDir: args.targetRoot,
    manifest: args.manifest,
    source: args.row.source,
    sourceIntent: {
      kind: "git",
      url: args.url,
      subdirectory: args.row.sourceGitSubdirectory,
      selector: args.activationSelector,
    },
    exactResolution: { kind: "git", commit: args.commit },
    artifactId: args.artifactId,
    ...(args.beforePersist !== undefined && {
      beforePersist: args.beforePersist,
    }),
  });
}

async function tryReuseCachedGitUpdate(
  rt: ArtifactsRuntime,
  row: Db.InstalledPluginRow,
  url: string,
  commit: string,
  targetDir: string,
  targetRoot: string,
  existing: Db.PluginArtifactRow | undefined,
  activationSelector: Db.PluginGitSelector | undefined,
): Promise<GitStageOutcome | null> {
  const reusable = await matchesReusableArtifact(existing, targetRoot);
  if (!reusable) return null;
  const realRoot = await Sources.realPathInside(
    targetDir,
    targetRoot,
    "git plugin subdirectory",
    row.sourceGitSubdirectory === null,
  );
  const manifest = await readPluginManifest(realRoot);
  const compat = Resolver.evaluateCompatibility({
    sdkRange: manifest.pluginSdkRange,
    appVersion: rt.deps.appVersion,
  });
  if (activationSelector === undefined) {
    throw new Error(`plugin "${row.id}" update lacks git intent`);
  }
  markPendingArtifactValid(rt, reusable);
  await activateGitUpdate(rt, {
    row,
    url,
    commit,
    targetRoot,
    manifest,
    artifactId: reusable.id,
    activationSelector,
  });
  return {
    outcome: "valid",
    manifest,
    devMode: compat.devMode,
    rootDir: targetRoot,
    artifactId: reusable.id,
  };
}

async function promoteStagedGitUpdate(
  rt: ArtifactsRuntime,
  row: Db.InstalledPluginRow,
  url: string,
  commit: string,
  paths: {
    stagingDir: string;
    realPluginRoot: string;
    targetDir: string;
    targetRoot: string;
  },
  manifest: PluginManifest,
  existing: Db.PluginArtifactRow | undefined,
  activationSelector: Db.PluginGitSelector | undefined,
): Promise<string> {
  if (activationSelector === undefined) {
    throw new Error(`plugin "${row.id}" update lacks git intent`);
  }
  const contentHash = await Sources.hashInstallDir(paths.realPluginRoot);
  const artifact = upsertPendingGitArtifact(
    rt,
    existing,
    row.id,
    commit,
    paths.targetDir,
    paths.targetRoot,
    contentHash,
  );
  await activateGitUpdate(rt, {
    row,
    url,
    commit,
    targetRoot: paths.targetRoot,
    manifest,
    artifactId: artifact.id,
    activationSelector,
    beforePersist: () =>
      promoteAndFinalizeGitArtifact(rt, {
        pluginId: row.id,
        artifactId: artifact.id,
        stagingDir: paths.stagingDir,
        targetDir: paths.targetDir,
        targetRoot: paths.targetRoot,
        subdirectory: row.sourceGitSubdirectory,
        contentHash,
      }),
  });
  return artifact.id;
}

async function stageGitCandidate(
  rt: ArtifactsRuntime,
  args: {
    row: Db.InstalledPluginRow;
    commit: string;
    promote: boolean;
    activationSelector?: Db.PluginGitSelector;
    artifactLocked?: boolean;
  },
): Promise<GitStageOutcome> {
  if (args.row.sourceGitUrl === null) {
    throw new Error(`plugin "${args.row.id}" has corrupt normalized git state`);
  }
  const url = args.row.sourceGitUrl;
  const cacheSource = Sources.parsePluginSource(`git:${url}@${args.commit}`);
  if (cacheSource.kind !== "git") {
    throw new Error(`plugin "${args.row.id}" has corrupt git source`);
  }
  const targetDir = Sources.gitArtifactCacheDir(
    rt.deps.dataDir,
    cacheSource.cachePath,
    args.commit,
  );
  const targetRoot = Sources.pluginRootDir(
    targetDir,
    args.row.sourceGitSubdirectory,
  );
  if (args.promote && !args.artifactLocked) {
    return rt.runtime.locks.withArtifact(targetDir, () =>
      stageGitCandidate(rt, { ...args, artifactLocked: true }),
    );
  }
  const existing = findGitArtifact(rt, args.row.id, targetRoot, args.commit);
  if (args.promote) {
    const reused = await tryReuseCachedGitUpdate(
      rt,
      args.row,
      url,
      args.commit,
      targetDir,
      targetRoot,
      existing,
      args.activationSelector,
    );
    if (reused) return reused;
  }
  const stagingDir = args.promote
    ? `${targetDir}.staging`
    : `${targetDir}.update-staging-${randomUUID()}`;
  await rm(stagingDir, { recursive: true, force: true });
  await mkdir(dirname(stagingDir), { recursive: true });
  try {
    rt.deps.onArtifactMaterialize?.({ path: targetRoot });
    await checkoutGitCommit(
      url,
      stagingDir,
      args.commit,
      '"git" was not found on PATH — git plugin updates require git',
    );
    let realPluginRoot: string;
    let manifest: PluginManifest;
    try {
      realPluginRoot = await Sources.realPathInside(
        stagingDir,
        Sources.pluginRootDir(stagingDir, args.row.sourceGitSubdirectory),
        "git plugin subdirectory",
        args.row.sourceGitSubdirectory === null,
      );
      manifest = await readPluginManifest(realPluginRoot);
    } catch (err) {
      return { outcome: "invalid", detail: errorMessage(err) };
    }
    if (manifest.id !== args.row.id) {
      return {
        outcome: "invalid",
        detail: `candidate manifest id changed from "${args.row.id}" to "${manifest.id}"`,
      };
    }
    const compat = Resolver.evaluateCompatibility({
      sdkRange: manifest.pluginSdkRange,
      appVersion: rt.deps.appVersion,
    });
    if (compat.effective.length > 0) {
      return {
        outcome: "incompatible",
        manifest,
        devMode: compat.devMode,
        reasons: compat.effective,
      };
    }
    try {
      if (args.promote) {
        await validateInstallDir(rt, {
          rootDir: realPluginRoot,
          source: args.row.source,
          refuseEngineMismatch: true,
        });
      } else {
        await validateManifestOnly(rt, realPluginRoot, true);
      }
    } catch (err) {
      return { outcome: "invalid", detail: errorMessage(err) };
    }
    const artifactId = args.promote
      ? await promoteStagedGitUpdate(
          rt,
          args.row,
          url,
          args.commit,
          { stagingDir, realPluginRoot, targetDir, targetRoot },
          manifest,
          existing,
          args.activationSelector,
        )
      : null;
    return {
      outcome: "valid",
      manifest,
      devMode: compat.devMode,
      rootDir: args.promote ? targetRoot : null,
      artifactId,
    };
  } finally {
    await rm(stagingDir, { recursive: true, force: true });
  }
}

async function applyNpmCandidate(
  rt: ArtifactsRuntime,
  args: {
    row: Db.InstalledPluginRow;
    selectionIntent: Resolver.NpmSourceIntentForResolution;
    candidate: Resolver.NpmResolvedCandidate;
  },
): Promise<void> {
  const targetPrefix = Sources.npmArtifactCacheDir(
    rt.deps.dataDir,
    args.selectionIntent.packageName,
    args.candidate.version,
  );
  const targetRoot = Sources.npmPackageRoot(
    targetPrefix,
    args.selectionIntent.packageName,
  );
  const activate = (
    manifest: PluginManifest,
    artifactId: string,
    beforePersist?: () => Promise<void>,
  ) =>
    rt.activateManagedUpdate({
      row: args.row,
      rootDir: targetRoot,
      manifest,
      source: formatNpmSource(args.selectionIntent),
      sourceIntent: { kind: "npm", ...args.selectionIntent },
      exactResolution: {
        kind: "npm",
        version: args.candidate.version,
        integrity: args.candidate.integrity,
      },
      artifactId,
      ...(beforePersist !== undefined && { beforePersist }),
    });
  return rt.runtime.locks.withArtifact(targetPrefix, async () => {
    const existing = findNpmArtifact(
      rt,
      args.row.id,
      targetRoot,
      args.candidate,
    );
    const reusable = await checkReusableArtifact(rt, existing, targetPrefix);
    if (reusable) {
      await activate(await readPluginManifest(targetRoot), reusable.id);
      return;
    }
    const stagingPrefix = `${targetPrefix}.staging`;
    await rm(stagingPrefix, { recursive: true, force: true });
    await mkdir(stagingPrefix, { recursive: true });
    try {
      const { manifest, contentHash } = await stageAndValidateNpmPackage(rt, {
        stagingPrefix,
        targetRoot,
        registry: args.selectionIntent.registry,
        packageName: args.selectionIntent.packageName,
        source: args.row.source,
        candidate: args.candidate,
        integrityErrorPrefix: "update refused",
        expectedManifestId: args.row.id,
      });
      const artifact = upsertPendingNpmArtifact(
        rt,
        existing,
        args.row.id,
        args.candidate,
        targetRoot,
        contentHash,
        false,
      );
      await activate(manifest, artifact.id, () =>
        promoteAndFinalizeNpmArtifact(
          rt,
          args.row.id,
          artifact.id,
          stagingPrefix,
          targetPrefix,
          targetRoot,
          contentHash,
        ),
      );
    } finally {
      await rm(stagingPrefix, { recursive: true, force: true });
    }
  });
}

export function createManagedPluginArtifacts(
  context: ManagedPluginArtifactsContext,
) {
  const rt: ArtifactsRuntime = { ...context, probeMemo: new Map() };
  return {
    validateInstallDir: (args: Parameters<typeof validateInstallDir>[1]) =>
      validateInstallDir(rt, args),
    installGitSource: (
      parsed: ParsedGitSource,
      source: string,
      selection: PluginSourceSelection,
      ctx?: InstallContext,
    ) => installGitSource(rt, parsed, source, selection, ctx),
    installNpmSource: (
      parsed: ParsedNpmSource,
      source: string,
      ctx?: InstallContext,
    ) => installNpmSource(rt, parsed, source, ctx),
    async resolveNpmCandidateForPlan(args: {
      packageName: string;
      registry?: string;
      requestedSpec: string;
      specKind: Resolver.NpmSpecKind;
    }): Promise<
      | { outcome: "resolved"; version: string; integrity: string }
      | { outcome: "unavailable"; detail: string }
    > {
      const registry = await resolveRegistryUrl(
        rt,
        args.registry,
        args.packageName,
      );
      const pick = await Resolver.selectNpmCandidate({
        intent: {
          packageName: args.packageName,
          registry,
          requestedSpec: args.requestedSpec,
          specKind: args.specKind,
        },
        appVersion: rt.deps.appVersion,
        run: npmRunForRegistry(args.registry),
      });
      if (pick.outcome === "selected") {
        return {
          outcome: "resolved",
          version: pick.candidate.version,
          integrity: pick.candidate.integrity,
        };
      }
      return {
        outcome: "unavailable",
        detail:
          pick.outcome === "unavailable"
            ? pick.detail
            : `${pick.newest.display} ${pick.reasons.map((p) => p.message).join("; ")}`,
      };
    },
    async resolveGitCandidateForPlan(args: {
      source: string;
      selection: PluginSourceSelection;
      context: InstallContext;
    }): Promise<
      | { outcome: "resolved"; commit: string; tag?: string }
      | { outcome: "unavailable"; detail: string }
    > {
      try {
        const parsed = Sources.parsePluginSource(args.source);
        if (parsed.kind !== "git") {
          throw new Error(`${args.source} is not a git source`);
        }
        const { selector, commit } = await resolveGitInstallSelector(
          rt,
          parsed,
          args.source,
          args.selection,
          args.context,
        );
        if (!FULL_SHA_RE.test(commit)) {
          return {
            outcome: "unavailable",
            detail: `the listing names the abbreviated commit "${commit}"; a listing must name a full 40-character commit`,
          };
        }
        return {
          outcome: "resolved",
          commit,
          ...(selector.kind === "range" && { tag: selector.resolvedTag }),
        };
      } catch (err) {
        return { outcome: "unavailable", detail: errorMessage(err) };
      }
    },
    stageGitCandidate: (args: {
      row: Db.InstalledPluginRow;
      commit: string;
      promote: boolean;
      activationSelector?: Db.PluginGitSelector;
    }) => stageGitCandidate(rt, args),
    applyNpmCandidate: (args: Parameters<typeof applyNpmCandidate>[1]) =>
      applyNpmCandidate(rt, args),
  };
}
