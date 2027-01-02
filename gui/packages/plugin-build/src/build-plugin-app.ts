import { existsSync } from "node:fs";
import {
  glob,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { derivePluginId } from "@cloudroom/domain";
import type { Metafile, Plugin } from "esbuild";
import {
  PLUGIN_THEME_CSS,
  TW_ANIMATE_CSS,
} from "./generated/plugin-theme.generated.js";
import { RUNTIME_EXPORT_MANIFEST } from "./generated/runtime-export-manifest.generated.js";
import { createPluginArtifactMeta } from "./plugin-artifact-meta.js";
import {
  isRecord,
  readPluginPackageJsonFile,
  resolveManifestEntryFile,
  validatePluginBuildManifest,
} from "./plugin-manifest.js";
import { renameIntoPlace } from "./rename-into-place.js";
import {
  CLOUDROOM_PLUGIN_SDK_APP_SPECIFIER,
  LEGACY_GET_BB_PLUGIN_SDK_APP_SPECIFIER,
  LEGACY_PLUGIN_SDK_APP_SPECIFIER,
  LEGACY_SHIM_SPECIFIERS,
  PLUGIN_SDK_APP_SPECIFIER,
  RUNTIME_SLOT_BY_SPECIFIER,
  SHARED_UI_BROWSER_DIMMING_SPECIFIER,
  SHARED_UI_ICON_SPECIFIER,
} from "./runtime-shims.mjs";
import {
  pluginScopeRoots,
  scopePluginUtilities,
} from "./scope-plugin-utilities.js";
import type { PluginBuildToolchain } from "./toolchain.js";

export {
  RUNTIME_SLOT_BY_SPECIFIER,
  SHIMMED_TYPE_PACKAGES,
} from "./runtime-shims.mjs";

const SHIM_NS = "room-plugin-runtime-shim";
const SHARED_UI_IMPORTER_RE = /[\\/]shared-ui[\\/]src[\\/]/;
const RELATIVE_SHIMS: Readonly<Record<string, string>> = {
  "/shared-ui/src/components/ui/icon": SHARED_UI_ICON_SPECIFIER,
  "/shared-ui/src/hooks/useBrowserDimmingModal":
    SHARED_UI_BROWSER_DIMMING_SPECIFIER,
  "/shared-ui/src/lib/clsx": "clsx",
  "/shared-ui/src/lib/tailwind-merge": "tailwind-merge",
  "/shared-ui/src/lib/tooltip-primitive": "@radix-ui/react-tooltip",
};

const SHIM_SPEC_RE = new RegExp(
  `^(${[
    ...Object.keys(RUNTIME_SLOT_BY_SPECIFIER),
    ...Object.keys(LEGACY_SHIM_SPECIFIERS),
  ]
    .map((s) => s.replace(/[/@.-]/g, "\\$&"))
    .join("|")})$`,
);

let importCounter = 0;

export function sharedUiRelativeShim(
  importPath: string,
  importer: string,
): string | undefined {
  if (!SHARED_UI_IMPORTER_RE.test(importer)) return undefined;
  const normalized = resolve(dirname(importer), importPath)
    .replace(/\\/g, "/")
    .replace(/\.(?:tsx?|jsx?)$/, "");
  for (const [suffix, target] of Object.entries(RELATIVE_SHIMS)) {
    if (normalized.endsWith(suffix)) return target;
  }
  return undefined;
}

async function readFreshExports(moduleUrl: string): Promise<string[]> {
  const url = new URL(moduleUrl);
  url.searchParams.set("room-plugin-build", String(++importCounter));
  return Object.keys(await import(url.href)).sort();
}

async function resolveShimExports(
  rawSpec: string,
  sdkAppUrl: string | undefined,
): Promise<readonly string[]> {
  const spec =
    rawSpec === CLOUDROOM_PLUGIN_SDK_APP_SPECIFIER ||
    rawSpec === LEGACY_GET_BB_PLUGIN_SDK_APP_SPECIFIER ||
    rawSpec === LEGACY_PLUGIN_SDK_APP_SPECIFIER
      ? PLUGIN_SDK_APP_SPECIFIER
      : rawSpec;
  if (spec === PLUGIN_SDK_APP_SPECIFIER) {
    if (sdkAppUrl !== undefined) return readFreshExports(sdkAppUrl);
    let resolvedUrl: string | null = null;
    try {
      resolvedUrl = import.meta.resolve(PLUGIN_SDK_APP_SPECIFIER);
    } catch {
      // Outside the workspace, @cloudroom/plugin-sdk/app cannot be resolved; use static manifest.
    }
    if (resolvedUrl !== null) return readFreshExports(resolvedUrl);
  }
  const names = RUNTIME_EXPORT_MANIFEST[spec];
  if (!names) throw new Error(`no runtime export manifest entry for "${spec}"`);
  return names;
}

async function renderShimModule(
  specifier: string,
  slot: string,
  sdkAppUrl: string | undefined,
): Promise<string> {
  const names = await resolveShimExports(specifier, sdkAppUrl);
  const errMsg = JSON.stringify(
    `Cannot load "${specifier}": this bundle must be loaded by Cloudroom, which provides the shared plugin runtime (globalThis.__roomPluginRuntime).`,
  );
  return [
    "const runtime = globalThis.__roomPluginRuntime ?? globalThis.__bbPluginRuntime;",
    `if (runtime == null || runtime.${slot} == null) throw new Error(${errMsg});`,
    `const mod = runtime.${slot};`,
    'export default ("default" in mod ? mod.default : mod);',
    "export const {",
    ...names.map((n) => `  ${n},`),
    "} = mod;",
    "",
  ].join("\n");
}

export function runtimeShimPlugin(pluginSdkAppModuleUrl?: string): Plugin {
  return {
    name: "room-plugin-runtime-shims",
    setup(build) {
      build.onResolve({ filter: SHIM_SPEC_RE }, (args) => ({
        path: LEGACY_SHIM_SPECIFIERS[args.path] ?? args.path,
        namespace: SHIM_NS,
      }));
      build.onResolve(
        {
          filter:
            /(^|\/)(icon|useBrowserDimmingModal|clsx|tailwind-merge|tooltip-primitive)(\.[jt]sx?)?$/,
        },
        (args) => {
          if (args.namespace !== "file" || !args.path.startsWith("."))
            return undefined;
          const hit = sharedUiRelativeShim(args.path, args.importer);
          return hit ? { path: hit, namespace: SHIM_NS } : undefined;
        },
      );
      build.onLoad({ filter: /.*/, namespace: SHIM_NS }, async (args) => ({
        contents: await renderShimModule(
          args.path,
          RUNTIME_SLOT_BY_SPECIFIER[args.path] ?? args.path,
          pluginSdkAppModuleUrl,
        ),
        loader: "js",
      }));
    },
  };
}

interface ScanSource {
  base: string;
  pattern: string;
  negated: boolean;
}

async function readPkgObject(
  filePath: string,
): Promise<Record<string, unknown>> {
  const data = await readPluginPackageJsonFile(filePath);
  if (!isRecord(data))
    throw new Error(`package.json must contain an object at ${filePath}`);
  return data;
}

async function collectDepTailwindSources(
  rootDir: string,
): Promise<ScanSource[]> {
  const pkg = await readPkgObject(join(rootDir, "package.json"));
  const depNames = new Set<string>();
  for (const field of ["dependencies", "devDependencies"] as const) {
    const map = pkg[field];
    if (isRecord(map)) for (const k of Object.keys(map)) depNames.add(k);
  }

  const sources: ScanSource[] = [];
  for (const name of [...depNames].sort()) {
    const depPkgPath = join(rootDir, "node_modules", name, "package.json");
    if (
      !(await stat(depPkgPath).then(
        () => true,
        () => false,
      ))
    )
      continue;

    const depPkg = await readPkgObject(depPkgPath);
    const manifestKey = isRecord(depPkg.room) ? "room" : "bb";
    const section = depPkg[manifestKey];
    if (!isRecord(section) || section.pluginTailwindContent === undefined)
      continue;
    const patterns = section.pluginTailwindContent;
    if (
      !Array.isArray(patterns) ||
      !patterns.every((p) => typeof p === "string")
    ) {
      throw new Error(
        `${manifestKey}.pluginTailwindContent must be an array of strings in ${depPkgPath}`,
      );
    }
    if (patterns.length === 0) continue;

    const base = await realpath(dirname(depPkgPath));
    for (const raw of patterns) {
      const negated = raw.startsWith("!");
      sources.push({ base, pattern: negated ? raw.slice(1) : raw, negated });
    }
  }
  return sources;
}

async function compilePluginCss(
  rootDir: string,
  pluginId: string,
  toolchain: PluginBuildToolchain,
  depSources: ScanSource[],
  bundledFiles: ReadonlySet<string>,
): Promise<string> {
  const [{ compile }, { Scanner }] = await Promise.all([
    import(toolchain.tailwindNode) as Promise<
      typeof import("@tailwindcss/node")
    >,
    import(toolchain.tailwindOxide) as Promise<
      typeof import("@tailwindcss/oxide")
    >,
  ]);

  const sheet = [
    "@layer theme, utilities;",
    '@import "tailwindcss/theme.css" layer(theme);',
    TW_ANIMATE_CSS,
    PLUGIN_THEME_CSS,
    "@layer utilities {",
    "  @tailwind utilities;",
    "}",
    "",
  ].join("\n");

  const compiler = await compile(sheet, {
    base: rootDir,
    onDependency: () => {},
    customCssResolver: async (id) => {
      if (id !== "tailwindcss" && !id.startsWith("tailwindcss/"))
        return undefined;
      const sub =
        id === "tailwindcss" ? "index.css" : id.slice("tailwindcss/".length);
      const hit = join(toolchain.tailwindCssDir, sub);
      return existsSync(hit) ? hit : undefined;
    },
  });

  const ownScanner = new Scanner({
    sources: [
      { base: rootDir, pattern: "**/*", negated: false },
      { base: join(rootDir, "dist"), pattern: "**/*", negated: true },
      { base: join(rootDir, "node_modules"), pattern: "**/*", negated: true },
      {
        base: join(rootDir, ".bundled-runtime"),
        pattern: "**/*",
        negated: true,
      },
    ],
  });
  const tokens = new Set(ownScanner.scan());

  const usedFiles = new Set<string>();
  // A parent .gitignore can hide the entire plugin from Tailwind.
  if (ownScanner.files.length === 0) {
    const pattern = "**/*.{js,jsx,ts,tsx,mjs,cjs,mts,cts,html}";
    // Glob exclusions interpret brackets in the plugin path as wildcards.
    const skipped = new Set(["dist", "node_modules", ".bundled-runtime"]);
    for await (const entry of glob(pattern, {
      cwd: rootDir,
      withFileTypes: true,
      exclude: (entry) => skipped.has(entry.name),
    })) {
      if (entry.isFile()) usedFiles.add(join(entry.parentPath, entry.name));
    }
  }

  if (depSources.length > 0) {
    const depFiles = await Promise.all(
      new Scanner({ sources: depSources }).files.map((f) => realpath(f)),
    );
    for (const file of depFiles) {
      if (bundledFiles.has(file)) usedFiles.add(file);
    }
  }

  if (usedFiles.size > 0) {
    const payloads = await Promise.all(
      [...usedFiles].map(async (f) => ({
        content: await readFile(f, "utf8"),
        extension: extname(f).slice(1),
      })),
    );
    for (const tok of new Scanner({ sources: [] }).scanFiles(payloads))
      tokens.add(tok);
  }

  return scopePluginUtilities(
    compiler.build([...tokens]),
    pluginScopeRoots(pluginId),
  );
}

async function collectBundledInputs(
  meta: Metafile,
  cwd: string,
): Promise<Set<string>> {
  const out = new Set<string>();
  await Promise.all(
    Object.keys(meta.inputs).map(async (key) => {
      if (key.startsWith(`${SHIM_NS}:`) || key.startsWith("(")) return;
      out.add(await realpath(resolve(cwd, key)));
    }),
  );
  return out;
}

export async function buildPluginApp(
  rootDir: string,
  roomVersion: string,
  toolchain: PluginBuildToolchain,
  options: { minify: boolean } = { minify: true },
): Promise<{ jsPath: string; cssPath: string; metaPath: string }> {
  const pkgPath = join(rootDir, "package.json");
  const manifest = await validatePluginBuildManifest(
    await readPkgObject(pkgPath),
    rootDir,
    pkgPath,
  );
  if (!manifest.room.app) {
    throw new Error(
      `no frontend entry: ${pkgPath} has no "room": { "app": "./app.tsx" } field (only plugins with an app entry can be built)`,
    );
  }
  const appEntry = await resolveManifestEntryFile(
    rootDir,
    manifest.room.app,
    `${manifest.manifestKey}.app`,
  );
  const pluginId = derivePluginId(manifest.name);
  const depSources = await collectDepTailwindSources(rootDir);

  const distDir = join(rootDir, "dist");
  await mkdir(distDir, { recursive: true });
  const jsPath = join(distDir, "app.js");
  const cssPath = join(distDir, "app.css");
  const metaPath = join(distDir, "app.meta.json");
  const stage = await mkdtemp(join(distDir, ".stage-"));

  try {
    const stagedJs = join(stage, "app.js");
    const stagedCss = join(stage, "app.css");
    const stagedMeta = join(stage, "app.meta.json");

    const esbuild = (await import(
      toolchain.esbuild
    )) as typeof import("esbuild");
    const built = await esbuild.build({
      entryPoints: [appEntry],
      outfile: stagedJs,
      absWorkingDir: rootDir,
      bundle: true,
      metafile: depSources.length > 0,
      format: "esm",
      platform: "browser",
      target: "es2022",
      minify: options.minify,
      legalComments: "none",
      jsx: "automatic",
      jsxDev: false,
      define: {
        "process.env.NODE_ENV": '"production"',
        __ROOM_PLUGIN_ID__: JSON.stringify(pluginId),
        __BB_PLUGIN_ID__: JSON.stringify(pluginId),
      },
      logLevel: "error",
      plugins: [runtimeShimPlugin()],
    });

    const extraCss = await readFile(stagedCss, "utf8").catch((err) => {
      if (isRecord(err) && err.code === "ENOENT") return "";
      throw err;
    });

    let bundledFiles: ReadonlySet<string> = new Set();
    if (depSources.length > 0) {
      if (!built.metafile) {
        throw new Error(
          "esbuild did not return the metafile required for dependency Tailwind scanning",
        );
      }
      bundledFiles = await collectBundledInputs(built.metafile, rootDir);
    }

    const twCss = (
      await compilePluginCss(
        rootDir,
        pluginId,
        toolchain,
        depSources,
        bundledFiles,
      )
    ).trimEnd();
    const { optimize } = (await import(
      toolchain.tailwindNode
    )) as typeof import("@tailwindcss/node");
    const finalCss = optimize(`${twCss}\n${extraCss}`, {
      minify: options.minify,
    }).code;

    const meta = createPluginArtifactMeta({
      packageName: manifest.name,
      pluginVersion: manifest.version,
      roomVersion,
    });
    await Promise.all([
      writeFile(stagedCss, finalCss),
      writeFile(stagedMeta, `${JSON.stringify(meta, null, 2)}\n`),
    ]);

    await renameIntoPlace(stagedJs, jsPath);
    await renameIntoPlace(stagedCss, cssPath);
    await renameIntoPlace(stagedMeta, metaPath);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }

  return { jsPath, cssPath, metaPath };
}
