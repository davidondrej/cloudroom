import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { createPluginArtifactMeta } from "./plugin-artifact-meta.js";
import {
  isRecord,
  resolveManifestEntryFile,
  validatePluginBuildManifest,
} from "./plugin-manifest.js";
import {
  CLOUDROOM_PLUGIN_SDK_PACKAGE_NAME,
  describeUnresolvedSdkImport,
  LEGACY_GET_BB_PLUGIN_SDK_PACKAGE_NAME,
  LEGACY_PLUGIN_SDK_PACKAGE_NAME,
  PLUGIN_SDK_PACKAGE_NAME,
} from "./plugin-sdk-install.js";
import { renameIntoPlace } from "./rename-into-place.js";
import {
  NODE_ESM_REQUIRE_BANNER,
  type PluginBuildToolchain,
} from "./toolchain.js";

const NS_HOST_ROOT = "room-host-sdk-runtime";
const NS_HOST_FALLBACK = "room-host-sdk-fallback";
const STAGE_PREFIX = ".host-stage-";
const STALE_STAGE_MS = 3_600_000;
const SDK_ROOT_SPECS = [
  CLOUDROOM_PLUGIN_SDK_PACKAGE_NAME,
  PLUGIN_SDK_PACKAGE_NAME,
  LEGACY_GET_BB_PLUGIN_SDK_PACKAGE_NAME,
  LEGACY_PLUGIN_SDK_PACKAGE_NAME,
] as const;
const HOST_FALLBACK_SPECS = [
  `${CLOUDROOM_PLUGIN_SDK_PACKAGE_NAME}/host`,
  `${PLUGIN_SDK_PACKAGE_NAME}/host`,
  `${LEGACY_GET_BB_PLUGIN_SDK_PACKAGE_NAME}/host`,
  `${LEGACY_PLUGIN_SDK_PACKAGE_NAME}/host`,
] as const;
const HOST_FALLBACK_EXPORTS = new Set(["experimental_defineHostEntry"]);

const HOST_ENTRY_HELPER = `
export function experimental_defineHostEntry(args) {
  return {
    experimental_apiVersion: 1,
    contract: args.contract,
    handlers: args.handlers,
    ...(args.experimental_signals === undefined ? {} : { experimental_signals: args.experimental_signals }),
    ...(args.dispose === undefined ? {} : { dispose: args.dispose }),
  };
}
`;

const ROOT_SDK_STUB = `
export const PLUGIN_CLI_OUTPUT_MAX_BYTES = 8 * 1024 * 1024;
export function defineRpcContract(contract) { return contract; }
${HOST_ENTRY_HELPER}`;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const isPrivateScope = (name: string | null | undefined): boolean => {
  if (name == null) return false;
  if (
    name === PLUGIN_SDK_PACKAGE_NAME ||
    name.startsWith(`${PLUGIN_SDK_PACKAGE_NAME}/`)
  ) {
    return false;
  }
  return name === "@cloudroom" || name.startsWith("@cloudroom/");
};
const privateScopeError = (spec: string) =>
  `host entries cannot import private Cloudroom workspace package "${spec}"; use @cloudroom/plugin-sdk, Node APIs, or a regular plugin dependency`;

type Tok = { kind: "id" | "punc" | "str"; val: string };

function lexSource(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    if (/\s/u.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i + 2);
      if (nl === -1) break;
      i = nl + 1;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end === -1 ? src.length : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let val = "";
      i += 1;
      while (i < src.length) {
        const c = src[i]!;
        if (c === "\\") {
          val += src[i + 1] ?? "";
          i += 2;
        } else if (c === ch) {
          i += 1;
          break;
        } else {
          val += c;
          i += 1;
        }
      }
      out.push({ kind: "str", val });
      continue;
    }
    if (ch === "`") {
      i += 1;
      while (i < src.length) {
        if (src[i] === "\\") i += 2;
        else if (src[i] === "`") {
          i += 1;
          break;
        } else i += 1;
      }
      continue;
    }
    if (/[A-Za-z0-9_$]/u.test(ch)) {
      const start = i;
      while (i < src.length && /[A-Za-z0-9_$]/u.test(src[i]!)) i += 1;
      out.push({ kind: "id", val: src.slice(start, i) });
      continue;
    }
    out.push({ kind: "punc", val: ch });
    i += 1;
  }
  return out;
}

function collectImportSpecifiers(src: string): string[] {
  const toks = lexSource(src);
  const specs: string[] = [];
  for (let i = 0; i < toks.length; i += 1) {
    const cur = toks[i]!;
    if (cur.kind !== "str") continue;
    const prev = toks[i - 1]?.val;
    const callee = prev === "(" ? toks[i - 2]?.val : undefined;
    if (
      prev === "from" ||
      prev === "import" ||
      callee === "import" ||
      callee === "require"
    ) {
      specs.push(cur.val);
    }
  }
  return specs;
}

function extractValueImports(src: string, targetSpec: string): string[] {
  const toks = lexSource(src);
  const names: string[] = [];
  for (let i = 0; i < toks.length; i += 1) {
    if (
      toks[i]?.kind !== "str" ||
      toks[i]?.val !== targetSpec ||
      toks[i - 1]?.val !== "from"
    ) {
      continue;
    }
    let start = i - 2;
    while (
      start >= 0 &&
      !(
        toks[start]?.kind === "id" &&
        (toks[start]?.val === "import" || toks[start]?.val === "export")
      )
    ) {
      start -= 1;
    }
    if (start < 0) continue;
    const clause = toks.slice(start + 1, i - 1);
    if (clause[0]?.kind === "id" && clause[0].val === "type") continue;

    let inBraces = 0;
    let group: Tok[] = [];
    let prevTop: Tok | undefined;
    const flush = () => {
      const first = group[0];
      if (first) {
        const isTypeItem =
          first.kind === "id" &&
          first.val === "type" &&
          group.length > 1 &&
          group[1]?.val !== "as";
        if (!isTypeItem) names.push(first.val);
      }
      group = [];
    };

    for (const tok of clause) {
      if (tok.kind === "punc" && tok.val === "{") {
        inBraces += 1;
      } else if (tok.kind === "punc" && tok.val === "}") {
        flush();
        inBraces -= 1;
      } else if (tok.kind === "punc" && tok.val === ",") {
        if (inBraces > 0) flush();
      } else if (inBraces > 0) {
        group.push(tok);
      } else {
        if (tok.kind === "punc" && tok.val === "*") names.push("*");
        else if (tok.kind === "id" && tok.val !== "as" && prevTop?.val !== "as")
          names.push("default");
        prevTop = tok;
      }
    }
  }
  return names;
}

const formatImportedList = (names: readonly string[]) =>
  [...new Set(names)]
    .map((n) =>
      n === "*"
        ? "the whole module"
        : n === "default"
          ? "the default export"
          : n,
    )
    .join(", ");

async function findOwnerPackage(
  filePath: string,
  cache: Map<string, string | null>,
): Promise<string | null> {
  let dir = dirname(filePath);
  const trail: string[] = [];
  while (true) {
    if (cache.has(dir)) {
      const hit = cache.get(dir) ?? null;
      for (const d of trail) cache.set(d, hit);
      return hit;
    }
    trail.push(dir);
    try {
      const pkg = JSON.parse(
        await readFile(join(dir, "package.json"), "utf8"),
      ) as unknown;
      const name =
        isRecord(pkg) && typeof pkg.name === "string" ? pkg.name : null;
      for (const d of trail) cache.set(d, name);
      return name;
    } catch {
      const parent = dirname(dir);
      if (parent === dir) {
        for (const d of trail) cache.set(d, null);
        return null;
      }
      dir = parent;
    }
  }
}

async function pruneStaleStages(distDir: string): Promise<void> {
  const cutoff = Date.now() - STALE_STAGE_MS;
  const entries = await readdir(distDir, { withFileTypes: true });
  await Promise.all(
    entries
      .filter((e) => e.isDirectory() && e.name.startsWith(STAGE_PREFIX))
      .map(async (e) => {
        const p = join(distDir, e.name);
        const info = await stat(p).catch(() => null);
        if (info && info.mtimeMs <= cutoff)
          await rm(p, { recursive: true, force: true });
      }),
  );
}

async function loadHostEntry(rootDir: string) {
  const pkgPath = join(rootDir, "package.json");
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(pkgPath, "utf8"));
  } catch {
    throw new Error(`no readable valid package.json at ${pkgPath}`);
  }
  const section = isRecord(raw)
    ? isRecord(raw.room)
      ? raw.room
      : isRecord(raw.bb)
        ? raw.bb
        : null
    : null;
  if (section === null || section.host === undefined) {
    throw new Error(
      `no host entry: ${pkgPath} has no "room": { "host": "./host.ts" } field`,
    );
  }
  const manifest = await validatePluginBuildManifest(raw, rootDir, pkgPath);
  if (!manifest.room.host) throw new Error(`no host entry in ${pkgPath}`);
  const entry = await resolveManifestEntryFile(
    rootDir,
    manifest.room.host,
    `${manifest.manifestKey}.host`,
  );
  return { entry, packageName: manifest.name, pluginVersion: manifest.version };
}

export async function buildPluginHost(
  rootDir: string,
  roomVersion: string,
  toolchain: PluginBuildToolchain,
): Promise<{
  jsPath: string;
  mapPath: string;
  metaPath: string;
  artifactDigest: string;
}> {
  const { entry, packageName, pluginVersion } = await loadHostEntry(rootDir);
  const distDir = join(rootDir, "dist");
  await mkdir(distDir, { recursive: true });
  await pruneStaleStages(distDir);

  const jsPath = join(distDir, "host.js");
  const mapPath = join(distDir, "host.js.map");
  const metaPath = join(distDir, "host.meta.json");
  const stage = await mkdtemp(join(distDir, STAGE_PREFIX));

  try {
    const stagedJs = join(stage, "host.js");
    const stagedMeta = join(stage, "host.meta.json");
    const esbuild = (await import(
      toolchain.esbuild
    )) as typeof import("esbuild");
    const ownerCache = new Map<string, string | null>();

    await esbuild.build({
      entryPoints: [entry],
      outfile: stagedJs,
      bundle: true,
      format: "esm",
      platform: "node",
      target: "node22",
      sourcemap: true,
      banner: { js: NODE_ESM_REQUIRE_BANNER },
      logLevel: "error",
      plugins: [
        {
          name: "cloudroom-host-sdk-stub",
          setup(build) {
            build.onResolve(
              {
                filter: new RegExp(
                  `^(?:${SDK_ROOT_SPECS.map(escapeRe).join("|")})$`,
                ),
              },
              (args) => ({
                path: args.path,
                namespace: NS_HOST_ROOT,
              }),
            );
            build.onLoad({ filter: /.*/, namespace: NS_HOST_ROOT }, () => ({
              contents: ROOT_SDK_STUB,
              loader: "js",
            }));

            build.onResolve(
              {
                filter: new RegExp(
                  `^(?:${HOST_FALLBACK_SPECS.map(escapeRe).join("|")})$`,
                ),
              },
              async (args) => {
                if (args.pluginData === NS_HOST_FALLBACK) return;
                const resolved = await build.resolve(args.path, {
                  resolveDir: args.resolveDir,
                  kind: args.kind,
                  importer: args.importer,
                  pluginData: NS_HOST_FALLBACK,
                });
                if (resolved.errors.length === 0 && resolved.path)
                  return { path: resolved.path };

                const src = /\.[cm]?[jt]sx?$/u.test(args.importer)
                  ? await readFile(args.importer, "utf8").catch(() => null)
                  : null;
                const extras = src
                  ? extractValueImports(src, args.path).filter(
                      (n) => !HOST_FALLBACK_EXPORTS.has(n),
                    )
                  : [];
                if (extras.length > 0) {
                  return {
                    errors: [
                      {
                        text: await describeUnresolvedSdkImport({
                          specifier: args.path,
                          resolveDir: args.resolveDir,
                          need: `a host entry that imports ${formatImportedList(extras)} needs`,
                          esbuildErrors: resolved.errors,
                        }),
                      },
                    ],
                  };
                }
                return { path: args.path, namespace: NS_HOST_FALLBACK };
              },
            );

            build.onLoad({ filter: /.*/, namespace: NS_HOST_FALLBACK }, () => ({
              contents: HOST_ENTRY_HELPER,
              loader: "js",
            }));
          },
        },
        {
          name: "cloudroom-block-private-workspace-imports",
          setup(build) {
            build.onResolve({ filter: /^@cloudroom(?:\/|$)/ }, (args) => {
              if (!isPrivateScope(args.path)) return undefined;
              return { errors: [{ text: privateScopeError(args.path) }] };
            });
            build.onLoad({ filter: /\.[cm]?[jt]sx?$/ }, async (args) => {
              const owner = await findOwnerPackage(args.path, ownerCache);
              if (isPrivateScope(owner))
                return { errors: [{ text: privateScopeError(owner!) }] };

              const source = await readFile(args.path, "utf8");
              for (const spec of collectImportSpecifiers(source)) {
                if (isPrivateScope(spec))
                  return { errors: [{ text: privateScopeError(spec) }] };
                if (!spec.startsWith(".") && !isAbsolute(spec)) continue;
                const resolved = await build.resolve(spec, {
                  importer: args.path,
                  kind: "import-statement",
                  resolveDir: dirname(args.path),
                });
                if (resolved.errors.length > 0 || !resolved.path) continue;
                const depOwner = await findOwnerPackage(
                  resolved.path,
                  ownerCache,
                );
                if (isPrivateScope(depOwner)) {
                  return { errors: [{ text: privateScopeError(depOwner!) }] };
                }
              }
              return undefined;
            });
          },
        },
      ],
    });

    const artifactDigest = createHash("sha256")
      .update(await readFile(stagedJs))
      .digest("hex");
    const meta = {
      ...createPluginArtifactMeta({
        packageName,
        pluginVersion,
        roomVersion,
      }),
      artifactDigest,
    };
    await writeFile(stagedMeta, `${JSON.stringify(meta, null, 2)}\n`);

    await renameIntoPlace(stagedJs, jsPath);
    await renameIntoPlace(join(stage, "host.js.map"), mapPath);
    await renameIntoPlace(stagedMeta, metaPath);
    return { jsPath, mapPath, metaPath, artifactDigest };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
