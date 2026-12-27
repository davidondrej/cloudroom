import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createPluginArtifactMeta } from "./plugin-artifact-meta.js";
import {
  isRecord,
  readPluginPackageJsonFile,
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

const SDK_ROOT_RE =
  /^@cloudroom-dev\/plugin-sdk$|^@cloudroom\/plugin-sdk$|^@get-bb\/plugin-sdk$|^@bb\/plugin-sdk$/;
const SDK_SUBPATH_RE =
  /^@cloudroom-dev\/plugin-sdk\/|^@cloudroom\/plugin-sdk\/|^@get-bb\/plugin-sdk\//;
const MARK_SUBPATH = "room-server-sdk-subpath";
const MARK_HOST_ZOD = "room-server-host-zod";

export const PLUGIN_SERVER_EXTERNALS: readonly string[] = [
  CLOUDROOM_PLUGIN_SDK_PACKAGE_NAME,
  PLUGIN_SDK_PACKAGE_NAME,
  LEGACY_GET_BB_PLUGIN_SDK_PACKAGE_NAME,
  LEGACY_PLUGIN_SDK_PACKAGE_NAME,
  "better-sqlite3",
];

export const HOST_ZOD_SPECIFIER = "cloudroom:zod";

export interface PluginServerBuildOptions {
  shareZodWith?: string;
}

async function loadServerEntry(rootDir: string) {
  const pkgPath = join(rootDir, "package.json");
  const raw = await readPluginPackageJsonFile(pkgPath);
  const section = isRecord(raw)
    ? isRecord(raw.room)
      ? raw.room
      : isRecord(raw.bb)
        ? raw.bb
        : null
    : null;
  if (section === null || section.server === undefined) {
    throw new Error(
      `no server entry: ${pkgPath} has no "room": { "server": "./server.ts" } field`,
    );
  }
  const manifest = await validatePluginBuildManifest(raw, rootDir, pkgPath);
  const entry = await resolveManifestEntryFile(
    rootDir,
    manifest.room.server,
    `${manifest.manifestKey}.server`,
  );
  return { entry, packageName: manifest.name, pluginVersion: manifest.version };
}

export async function buildPluginServer(
  rootDir: string,
  roomVersion: string,
  toolchain: PluginBuildToolchain,
  options: PluginServerBuildOptions = {},
): Promise<{ jsPath: string; mapPath: string; metaPath: string }> {
  const { entry, packageName, pluginVersion } = await loadServerEntry(rootDir);
  const distDir = join(rootDir, "dist");
  await mkdir(distDir, { recursive: true });

  const jsPath = join(distDir, "server.js");
  const mapPath = join(distDir, "server.js.map");
  const metaPath = join(distDir, "server.meta.json");
  const stage = await mkdtemp(join(distDir, ".stage-"));

  try {
    const stagedJs = join(stage, "server.js");
    const stagedMeta = join(stage, "server.meta.json");
    const esbuild = (await import(
      toolchain.esbuild
    )) as typeof import("esbuild");

    await esbuild.build({
      entryPoints: [entry],
      outfile: stagedJs,
      bundle: true,
      format: "esm",
      platform: "node",
      target: "node22",
      sourcemap: true,
      banner: { js: NODE_ESM_REQUIRE_BANNER },
      external: PLUGIN_SERVER_EXTERNALS.filter((s) => !SDK_ROOT_RE.test(s)),
      logLevel: "error",
      plugins: [
        {
          name: "cloudroom-plugin-server-resolve",
          setup(build) {
            build.onResolve({ filter: SDK_ROOT_RE }, (args) => ({
              path: args.path,
              external: true,
            }));

            if (options.shareZodWith !== undefined) {
              const hostRoot = options.shareZodWith;
              let hostZodPath: Promise<string> | undefined;
              build.onResolve({ filter: /^zod$/ }, async (args) => {
                if (
                  args.kind !== "import-statement" ||
                  args.pluginData === MARK_HOST_ZOD
                )
                  return;
                const lookup = (dir: string) =>
                  build.resolve(args.path, {
                    resolveDir: dir,
                    kind: args.kind,
                    pluginData: MARK_HOST_ZOD,
                  });
                hostZodPath ??= lookup(hostRoot).then((r) => r.path);
                const resolved = await lookup(args.resolveDir);
                return resolved.path && resolved.path === (await hostZodPath)
                  ? { path: HOST_ZOD_SPECIFIER, external: true }
                  : resolved;
              });
            }

            build.onResolve({ filter: SDK_SUBPATH_RE }, async (args) => {
              if (args.pluginData === MARK_SUBPATH) return;
              const resolved = await build.resolve(args.path, {
                resolveDir: args.resolveDir,
                kind: args.kind,
                importer: args.importer,
                pluginData: MARK_SUBPATH,
              });
              if (resolved.errors.length === 0 && resolved.path)
                return { path: resolved.path };
              return {
                errors: [
                  {
                    text: await describeUnresolvedSdkImport({
                      specifier: args.path,
                      resolveDir: args.resolveDir,
                      need: `a server entry's "${args.path}" import is bundled from the plugin's own SDK install (Cloudroom serves only the bare "${PLUGIN_SDK_PACKAGE_NAME}" at load time), so the plugin needs`,
                      esbuildErrors: resolved.errors,
                    }),
                  },
                ],
              };
            });
          },
        },
      ],
    });

    const meta = createPluginArtifactMeta({
      packageName,
      pluginVersion,
      roomVersion,
    });
    await writeFile(stagedMeta, `${JSON.stringify(meta, null, 2)}\n`);

    await renameIntoPlace(stagedJs, jsPath);
    await renameIntoPlace(join(stage, "server.js.map"), mapPath);
    await renameIntoPlace(stagedMeta, metaPath);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }

  return { jsPath, mapPath, metaPath };
}
