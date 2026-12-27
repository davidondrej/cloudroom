import { randomBytes } from "node:crypto";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import { PLUGIN_SDK_PACKAGE_NAME } from "@cloudroom/domain";
import { compare as semverCompare, minVersion } from "@cloudroom/domain/semver";
import { PLUGIN_SHIMMED_TYPE_DEPENDENCIES } from "./generated/plugin-starter-files.generated.js";
import { loadPluginSdkDeclarations } from "./plugin-sdk-dts.js";

const SDK_MAP_PREFIXES = [
  PLUGIN_SDK_PACKAGE_NAME,
  "@cloudroom/plugin-sdk",
  "@get-bb/plugin-sdk",
  "@bb/plugin-sdk",
] as const;
const VENDORED_DTS_NAMES = [
  "room-plugin-sdk.d.ts",
  "room-plugin-sdk-app.d.ts",
  "bb-plugin-sdk.d.ts",
  "bb-plugin-sdk-app.d.ts",
] as const;
const LEGACY_IMPORT_RE =
  /(["'])@(?:cloudroom|get-bb|bb)\/plugin-sdk((?:\/[^"'\n]*)?)\1/g;
// SDK subpaths the server and host builds bundle from the plugin's own SDK
// install: all but the runtime-shimmed /app and the dev-only testing ones.
const BUNDLED_SDK_SUBPATH_RE =
  /(["'`])@(?:cloudroom-dev|cloudroom|get-bb|bb)\/plugin-sdk\/(?!app\1)(?![^"'`\n]*testing)[^"'`\n]+\1/;
const IGNORED_DIRS = new Set(["dist", "node_modules", ".git", "types"]);
const SOURCE_EXTS = [".ts", ".tsx"] as const;
const SCANNED_FILE_RE = /\.[cm]?[jt]sx?$/;
const MAX_WALK_DEPTH = 12;

export interface SyncedPluginTypeFile {
  path: string;
  outcome: "written" | "unchanged" | "stale";
}

export interface PluginSdkLayout {
  kind: "vendored" | "package";
  pin: string | null;
  packageName: string | null;
}

export interface ShimmedTypePinChange {
  name: string;
  from: string | null;
  to: string;
  movedFromDependencies: boolean;
}

type SdkField = "dependencies" | "devDependencies";

export interface PluginSdkPinChange {
  pin: { from: string | null; to: string } | null;
  sdkField: SdkField;
  movedFromDependencies: boolean;
  removedFromDevDependencies: string[];
  shimmedTypePins: ShimmedTypePinChange[];
}

export interface PluginPackageLayoutMigration {
  changed: boolean;
  pin: { from: string | null; to: string } | null;
  sdkField: SdkField;
  movedFromDependencies: boolean;
  removedFromDevDependencies: string[];
  enginesFloor: { from: string | null; to: string } | null;
  removedPathMaps: string[];
  removedIncludes: string[];
  deletedFiles: string[];
  removedTypesDir: boolean;
  rewrittenImports: Array<{ path: string; imports: number }>;
}

type JsonObj = Record<string, unknown>;
type ShimmedPolicy = "none" | "declared" | "all";

const asObj = (v: unknown): JsonObj =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as JsonObj)
    : {};

const matchesSdkKey = (key: string): boolean =>
  SDK_MAP_PREFIXES.some(
    (prefix) => key === prefix || key.startsWith(`${prefix}/`),
  );

async function exists(p: string): Promise<boolean> {
  try {
    await lstat(p);
    return true;
  } catch {
    return false;
  }
}

async function lstatNoSymlink(filePath: string, label: string) {
  let st: Awaited<ReturnType<typeof lstat>>;
  try {
    st = await lstat(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  if (st.isSymbolicLink())
    throw new Error(`refusing to write through the symbolic link ${label}`);
  return st;
}

async function assertContained(
  rootDir: string,
  targetDir: string,
  label: string,
  allowRoot: boolean,
) {
  const [realRoot, realTarget] = await Promise.all([
    realpath(rootDir),
    realpath(targetDir),
  ]);
  const rel = relative(realRoot, realTarget);
  if (
    (!allowRoot && rel.length === 0) ||
    rel.startsWith("..") ||
    isAbsolute(rel)
  ) {
    throw new Error(`${label} resolves outside the plugin (${realTarget})`);
  }
}

async function checkTypesDir(rootDir: string, typesDir: string): Promise<void> {
  const st = await lstatNoSymlink(typesDir, "types");
  if (!st) return;
  if (!st.isDirectory()) throw new Error("types exists but is not a directory");
  await assertContained(rootDir, typesDir, "types", false);
}

async function atomicWrite(
  filePath: string,
  label: string,
  content: string,
): Promise<void> {
  const tag = `${process.pid}-${randomBytes(6).toString("hex")}.room-tmp`;
  const tmp = `${filePath}.${tag}`;
  if (await exists(tmp))
    throw new Error(`refusing to overwrite the temporary file ${label}.${tag}`);
  await writeFile(tmp, content, { flag: "wx" });
  try {
    await rename(tmp, filePath);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

function formatJsonLike(original: string, value: JsonObj): string {
  const indent = /\n([ \t]+)"/.exec(original)?.[1] ?? 2;
  const serialized = JSON.stringify(value, null, indent);
  return original.endsWith("\n") ? `${serialized}\n` : serialized;
}

async function readJsonObj(filePath: string): Promise<JsonObj | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(filePath, "utf8"));
    return typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
      ? (parsed as JsonObj)
      : null;
  } catch {
    return null;
  }
}

function setDepSorted(deps: JsonObj, name: string, version: string): JsonObj {
  if (name in deps) return { ...deps, [name]: version };
  const keys = Object.keys(deps);
  const isSorted = keys.every((k, i) => i === 0 || keys[i - 1]! < k);
  if (!isSorted) return { ...deps, [name]: version };

  const out: JsonObj = {};
  let added = false;
  for (const k of keys) {
    if (!added && name < k) {
      out[name] = version;
      added = true;
    }
    out[k] = deps[k];
  }
  if (!added) out[name] = version;
  return out;
}

function readSdkPin(pkg: JsonObj): {
  packageName: string | null;
  inDeps: boolean;
  version: string | null;
} {
  const deps = asObj(pkg.dependencies);
  const pkgNames = [
    PLUGIN_SDK_PACKAGE_NAME,
    "@cloudroom/plugin-sdk",
    "@get-bb/plugin-sdk",
  ] as const;
  const inDeps = pkgNames.some((name) => typeof deps[name] === "string");
  for (const name of pkgNames) {
    for (const field of ["devDependencies", "dependencies"] as const) {
      const v = asObj(pkg[field])[name];
      if (typeof v === "string") return { packageName: name, inDeps, version: v };
    }
  }
  return { packageName: null, inDeps, version: null };
}

function rangeBelow(range: string | null, target: string): boolean {
  if (!range || !range.trim()) return true;
  try {
    const floor = minVersion(range);
    return floor !== null && semverCompare(floor, target) < 0;
  } catch {
    return false;
  }
}

function rewriteShimmedPins(
  pkg: JsonObj,
  policy: ShimmedPolicy,
): ShimmedTypePinChange[] {
  if (policy === "none") return [];
  const deps = { ...asObj(pkg.dependencies) };
  let devDeps = { ...asObj(pkg.devDependencies) };
  const changes: ShimmedTypePinChange[] = [];
  let touchedDeps = false;

  for (const [name, hostVer] of Object.entries(
    PLUGIN_SHIMMED_TYPE_DEPENDENCIES,
  )) {
    const depVal = deps[name];
    const devVal = devDeps[name];
    const inDeps = typeof depVal === "string";
    const current =
      typeof devVal === "string" ? devVal : inDeps ? depVal : null;
    if (current === null && policy === "declared") continue;
    if (current === hostVer && !inDeps) continue;

    changes.push({
      name,
      from: current,
      to: hostVer,
      movedFromDependencies: inDeps,
    });
    if (inDeps) {
      delete deps[name];
      touchedDeps = true;
    }
    devDeps = setDepSorted(devDeps, name, hostVer);
  }

  if (changes.length === 0) return [];
  if (touchedDeps) {
    if (Object.keys(deps).length === 0) delete pkg.dependencies;
    else pkg.dependencies = deps;
  }
  pkg.devDependencies = devDeps;
  return changes;
}

async function computeManifestEdit(
  rootDir: string,
  sdkVersion: string,
  opts: {
    pin?: string;
    legacyPin?: string;
    preserveLegacyPackage?: boolean;
    raiseFloor: boolean;
    shimmedPolicy: ShimmedPolicy;
  },
) {
  const pkgPath = join(rootDir, "package.json");
  await lstatNoSymlink(pkgPath, "package.json");
  let raw: string;
  try {
    raw = await readFile(pkgPath, "utf8");
  } catch {
    throw new Error("package.json could not be read");
  }

  let pkg: JsonObj;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      throw new Error("not an object");
    }
    pkg = parsed as JsonObj;
  } catch {
    throw new Error("package.json is not valid JSON");
  }

  const declared = readSdkPin(pkg);
  // A plugin that already lists the SDK in dependencies and bundles one of its
  // subpaths keeps it there: managed Git installs run `npm install --omit=dev`.
  const keepInDeps =
    declared.inDeps && (await importsBundledSdkSubpath(rootDir));
  const cur = keepInDeps
    ? readSdkPin({ dependencies: pkg.dependencies })
    : declared;
  const sdkField: SdkField = keepInDeps ? "dependencies" : "devDependencies";
  const otherField: SdkField = keepInDeps ? "devDependencies" : "dependencies";
  const keepLegacyBb =
    opts.preserveLegacyPackage === true &&
    cur.packageName === "@get-bb/plugin-sdk";
  const targetPkg = keepLegacyBb
    ? "@get-bb/plugin-sdk"
    : PLUGIN_SDK_PACKAGE_NAME;
  const nextVer =
    keepLegacyBb && opts.legacyPin !== undefined
      ? opts.legacyPin
      : (opts.pin ?? sdkVersion);
  const hasWrongSdkKey =
    cur.packageName !== null && cur.packageName !== targetPkg;
  const pin =
    cur.version === nextVer && !hasWrongSdkKey
      ? null
      : { from: cur.version, to: nextVer };
  const movedFromDependencies = cur.inDeps && !keepInDeps;
  // npm lets a devDependencies entry win over the dependencies one, so a kept
  // pin must be the only SDK entry or `--omit=dev` installs no SDK at all.
  const devDeps = asObj(pkg.devDependencies);
  const removedFromDevDependencies = keepInDeps
    ? [
        PLUGIN_SDK_PACKAGE_NAME,
        "@cloudroom/plugin-sdk",
        "@get-bb/plugin-sdk",
      ].filter((k) => k in devDeps)
    : [];

  if (
    pin !== null ||
    movedFromDependencies ||
    removedFromDevDependencies.length > 0
  ) {
    const other = { ...asObj(pkg[otherField]) };
    let otherTouched = false;
    for (const k of [
      PLUGIN_SDK_PACKAGE_NAME,
      "@cloudroom/plugin-sdk",
      "@get-bb/plugin-sdk",
    ]) {
      if (k in other) {
        delete other[k];
        otherTouched = true;
      }
    }
    if (otherTouched) {
      if (Object.keys(other).length === 0) delete pkg[otherField];
      else pkg[otherField] = other;
    }
    const target = { ...asObj(pkg[sdkField]) };
    for (const k of [
      PLUGIN_SDK_PACKAGE_NAME,
      "@cloudroom/plugin-sdk",
      "@get-bb/plugin-sdk",
    ]) {
      if (k !== targetPkg) delete target[k];
    }
    pkg[sdkField] = setDepSorted(target, targetPkg, nextVer);
  }

  const shimmedTypePins = rewriteShimmedPins(pkg, opts.shimmedPolicy);

  let enginesFloor: { from: string | null; to: string } | null = null;
  if (opts.raiseFloor) {
    const engines = asObj(pkg.engines);
    const current = engines.roomPluginSdk ?? engines.bbPluginSdk;
    const from = typeof current === "string" ? current : null;
    if (rangeBelow(from, sdkVersion)) {
      enginesFloor = { from, to: `>=${sdkVersion}` };
      const { bbPluginSdk: _legacy, ...restEngines } = engines;
      pkg.engines = { ...restEngines, roomPluginSdk: `>=${sdkVersion}` };
    }
  }

  const changed =
    pin !== null ||
    movedFromDependencies ||
    removedFromDevDependencies.length > 0 ||
    shimmedTypePins.length > 0 ||
    enginesFloor !== null;

  return {
    pin,
    sdkField,
    movedFromDependencies,
    removedFromDevDependencies,
    shimmedTypePins,
    enginesFloor,
    text: changed ? formatJsonLike(raw, pkg) : null,
  };
}

async function computeTsconfigEdit(rootDir: string, dropTypesInclude: boolean) {
  const empty = {
    removedPathMaps: [] as string[],
    removedIncludes: [] as string[],
    text: null as string | null,
  };
  const filePath = join(rootDir, "tsconfig.json");
  if ((await lstatNoSymlink(filePath, "tsconfig.json")) === null) return empty;

  const raw = await readFile(filePath, "utf8");
  let cfg: JsonObj;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      throw new Error();
    cfg = parsed as JsonObj;
  } catch {
    throw new Error(
      "tsconfig.json is not valid JSON — remove the @cloudroom/plugin-sdk paths entry by hand",
    );
  }

  const compiler = { ...asObj(cfg.compilerOptions) };
  const paths = asObj(compiler.paths);
  const removedPathMaps = Object.keys(paths).filter(matchesSdkKey);
  const inc = Array.isArray(cfg.include) ? cfg.include : null;
  const removedIncludes =
    inc && dropTypesInclude
      ? inc.filter(
          (e): e is string =>
            typeof e === "string" && (e === "types" || e.startsWith("types/")),
        )
      : [];

  if (removedPathMaps.length === 0 && removedIncludes.length === 0)
    return empty;

  if (removedPathMaps.length > 0) {
    const kept = Object.fromEntries(
      Object.entries(paths).filter(([k]) => !removedPathMaps.includes(k)),
    );
    if (Object.keys(kept).length === 0) delete compiler.paths;
    else compiler.paths = kept;
    cfg.compilerOptions = compiler;
  }
  if (removedIncludes.length > 0 && inc) {
    cfg.include = inc.filter(
      (e) => typeof e !== "string" || !removedIncludes.includes(e),
    );
  }

  return { removedPathMaps, removedIncludes, text: formatJsonLike(raw, cfg) };
}

function replaceLegacySpecifiers(src: string): { text: string; count: number } {
  let count = 0;
  const text = src.replace(LEGACY_IMPORT_RE, (_m, q: string, sub: string) => {
    count += 1;
    return `${q}${PLUGIN_SDK_PACKAGE_NAME}${sub}${q}`;
  });
  return { text, count };
}

async function walkSourceFiles(
  rootDir: string,
  visit: (rel: string, body: string) => void,
): Promise<void> {
  const walk = async (
    dir: string,
    relPrefix: string,
    depth: number,
  ): Promise<void> => {
    if (depth > MAX_WALK_DEPTH) return;
    const entries = await readdir(dir, { withFileTypes: true }).catch(
      () => null,
    );
    if (!entries) return;
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (!IGNORED_DIRS.has(ent.name) && !ent.name.startsWith(".")) {
          await walk(join(dir, ent.name), rel, depth + 1);
        }
        continue;
      }
      if (!ent.isFile() || !SCANNED_FILE_RE.test(ent.name)) continue;
      const body = await readFile(join(dir, ent.name), "utf8").catch(
        () => null,
      );
      if (body !== null) visit(rel, body);
    }
  };
  await walk(rootDir, "", 0);
}

async function scanLegacyImports(
  rootDir: string,
): Promise<Array<{ path: string; imports: number }>> {
  const hits: Array<{ path: string; imports: number }> = [];
  await walkSourceFiles(rootDir, (rel, body) => {
    if (!SOURCE_EXTS.some((ext) => rel.endsWith(ext))) return;
    const { count } = replaceLegacySpecifiers(body);
    if (count > 0) hits.push({ path: rel, imports: count });
  });
  return hits.sort((a, b) => (a.path < b.path ? -1 : 1));
}

async function importsBundledSdkSubpath(rootDir: string): Promise<boolean> {
  let found = false;
  await walkSourceFiles(rootDir, (_rel, body) => {
    found ||= BUNDLED_SDK_SUBPATH_RE.test(body);
  });
  return found;
}

export async function syncPluginTypes(args: {
  rootDir: string;
  app: boolean;
  check?: boolean;
}): Promise<SyncedPluginTypeFile[]> {
  const { rootDir, app, check = false } = args;
  const typesDir = join(rootDir, "types");
  const dts = await loadPluginSdkDeclarations();
  const targets = [
    { name: "room-plugin-sdk.d.ts", content: dts.root, optional: false },
    { name: "room-plugin-sdk-app.d.ts", content: dts.app, optional: !app },
  ];

  await checkTypesDir(rootDir, typesDir);
  const out: SyncedPluginTypeFile[] = [];
  for (const item of targets) {
    const rel = `types/${item.name}`;
    const full = join(typesDir, item.name);
    const st = await lstatNoSymlink(full, rel);
    if (st && !st.isFile()) throw new Error(`${rel} is not a regular file`);
    const cur = st ? await readFile(full, "utf8") : null;
    if (cur === null && item.optional) continue;
    if (cur === item.content) {
      out.push({ path: rel, outcome: "unchanged" });
    } else if (check) {
      out.push({ path: rel, outcome: "stale" });
    } else {
      await mkdir(typesDir, { recursive: true });
      await atomicWrite(full, rel, item.content);
      out.push({ path: rel, outcome: "written" });
    }
  }
  return out;
}

export async function resolvePluginSdkLayout(
  rootDir: string,
): Promise<PluginSdkLayout> {
  const pkg = await readJsonObj(join(rootDir, "package.json"));
  const declared = pkg
    ? readSdkPin(pkg)
    : { packageName: null, inDeps: false, version: null };

  const hasDts =
    (await exists(join(rootDir, "types", "room-plugin-sdk.d.ts"))) ||
    (await exists(join(rootDir, "types", "room-plugin-sdk-app.d.ts"))) ||
    (await exists(join(rootDir, "types", "bb-plugin-sdk.d.ts"))) ||
    (await exists(join(rootDir, "types", "bb-plugin-sdk-app.d.ts")));

  let hasPathMap = false;
  const tsconfigPath = join(rootDir, "tsconfig.json");
  const cfg = await readJsonObj(tsconfigPath);
  if (cfg) {
    const paths = asObj(asObj(cfg.compilerOptions).paths);
    hasPathMap = Object.keys(paths).some(matchesSdkKey);
  } else {
    const raw = await readFile(tsconfigPath, "utf8").catch(() => "");
    hasPathMap =
      raw.includes(`"${PLUGIN_SDK_PACKAGE_NAME}`) ||
      raw.includes('"@cloudroom/plugin-sdk') ||
      raw.includes('"@get-bb/plugin-sdk') ||
      raw.includes('"@bb/plugin-sdk');
  }

  return {
    kind: hasDts || hasPathMap ? "vendored" : "package",
    pin: declared.version,
    packageName: declared.packageName,
  };
}

export async function setPluginSdkPin(args: {
  rootDir: string;
  sdkVersion: string;
  legacySdkVersion?: string;
  app: boolean;
  dryRun?: boolean;
}): Promise<PluginSdkPinChange | null> {
  const plan = await computeManifestEdit(args.rootDir, args.sdkVersion, {
    legacyPin: args.legacySdkVersion,
    preserveLegacyPackage: args.legacySdkVersion !== undefined,
    raiseFloor: false,
    shimmedPolicy: args.app ? "all" : "declared",
  });
  if (plan.text === null) return null;
  if (!args.dryRun)
    await atomicWrite(
      join(args.rootDir, "package.json"),
      "package.json",
      plan.text,
    );
  return {
    pin: plan.pin,
    sdkField: plan.sdkField,
    movedFromDependencies: plan.movedFromDependencies,
    removedFromDevDependencies: plan.removedFromDevDependencies,
    shimmedTypePins: plan.shimmedTypePins,
  };
}

export async function migratePluginToPackageLayout(args: {
  rootDir: string;
  sdkVersion: string;
  npmVersion?: string;
  legacyNpmVersion?: string;
  dryRun?: boolean;
}): Promise<PluginPackageLayoutMigration> {
  const { rootDir, sdkVersion, npmVersion, dryRun = false } = args;
  const manifestEdit = await computeManifestEdit(rootDir, sdkVersion, {
    pin: npmVersion,
    raiseFloor: true,
    shimmedPolicy: "none",
  });

  const typesDir = join(rootDir, "types");
  await checkTypesDir(rootDir, typesDir);
  const deletedFiles: string[] = [];
  let removeTypesDir = false;
  if ((await lstatNoSymlink(typesDir, "types")) !== null) {
    for (const name of VENDORED_DTS_NAMES) {
      const st = await lstatNoSymlink(join(typesDir, name), `types/${name}`);
      if (!st) continue;
      if (!st.isFile()) throw new Error(`types/${name} is not a regular file`);
      deletedFiles.push(`types/${name}`);
    }
    const leftovers = (await readdir(typesDir)).filter(
      (n) => !deletedFiles.includes(`types/${n}`),
    );
    removeTypesDir = leftovers.length === 0;
  }

  const tsconfigEdit = await computeTsconfigEdit(rootDir, removeTypesDir);
  const rewrittenImports = await scanLegacyImports(rootDir);

  const result: PluginPackageLayoutMigration = {
    changed:
      manifestEdit.text !== null ||
      tsconfigEdit.text !== null ||
      deletedFiles.length > 0 ||
      removeTypesDir ||
      rewrittenImports.length > 0,
    pin: manifestEdit.pin,
    sdkField: manifestEdit.sdkField,
    movedFromDependencies: manifestEdit.movedFromDependencies,
    removedFromDevDependencies: manifestEdit.removedFromDevDependencies,
    enginesFloor: manifestEdit.enginesFloor,
    removedPathMaps: tsconfigEdit.removedPathMaps,
    removedIncludes: tsconfigEdit.removedIncludes,
    deletedFiles,
    removedTypesDir: removeTypesDir,
    rewrittenImports,
  };

  if (dryRun) return result;

  if (manifestEdit.text !== null) {
    await atomicWrite(
      join(rootDir, "package.json"),
      "package.json",
      manifestEdit.text,
    );
  }
  for (const rel of deletedFiles) {
    await checkTypesDir(rootDir, typesDir);
    const full = join(rootDir, rel);
    const st = await lstatNoSymlink(full, rel);
    if (!st) continue;
    if (!st.isFile()) throw new Error(`${rel} is not a regular file`);
    await rm(full, { force: true });
  }
  if (removeTypesDir) {
    await checkTypesDir(rootDir, typesDir);
    await rmdir(typesDir).catch(() => undefined);
    result.removedTypesDir = (await lstatNoSymlink(typesDir, "types")) === null;
  }

  const finalTsconfig =
    removeTypesDir && !result.removedTypesDir
      ? await computeTsconfigEdit(rootDir, false)
      : tsconfigEdit;
  result.removedIncludes = finalTsconfig.removedIncludes;
  if (finalTsconfig.text !== null) {
    await atomicWrite(
      join(rootDir, "tsconfig.json"),
      "tsconfig.json",
      finalTsconfig.text,
    );
  }

  for (const entry of rewrittenImports) {
    const full = join(rootDir, ...entry.path.split("/"));
    await assertContained(rootDir, dirname(full), entry.path, true);
    const st = await lstatNoSymlink(full, entry.path);
    if (!st || !st.isFile()) continue;
    const { text, count } = replaceLegacySpecifiers(
      await readFile(full, "utf8"),
    );
    if (count > 0) await atomicWrite(full, entry.path, text);
  }

  return result;
}
