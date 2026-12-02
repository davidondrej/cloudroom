import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  isPluginOwnedIconPath,
  pluginPackageJsonSchema,
} from "@cloudroom/domain";
import { buildPluginApp } from "./build-plugin-app.js";
import { buildPluginHost } from "./build-plugin-host.js";
import { buildPluginServer } from "./build-plugin-server.js";
import { pathExists } from "./plugin-sdk-install.js";
import type { PluginBuildToolchain } from "./toolchain.js";

const STAGE_EXCLUDES = new Set([
  "dist",
  "node_modules",
  ".turbo",
  ".bundled-runtime",
]);

const insideDir = (base: string, target: string) =>
  target === base || target.startsWith(base + path.sep);

async function parseManifest(dir: string) {
  return pluginPackageJsonSchema.parse(
    JSON.parse(await readFile(path.join(dir, "package.json"), "utf8")),
  );
}

export async function copyPluginRuntime(args: {
  sourceRoot: string;
  targetDir: string;
}): Promise<void> {
  const { sourceRoot, targetDir } = args;
  await rm(targetDir, { recursive: true, force: true });
  await mkdir(targetDir, { recursive: true });

  const {
    manifestKey: _manifestKey,
    bb: _legacyBb,
    ...rest
  } = await parseManifest(sourceRoot);
  const rewritten = {
    ...rest,
    room: {
      ...rest.room,
      server: "./dist/server.js",
      ...(rest.room.app === undefined ? {} : { app: "./dist/app.js" }),
      ...(rest.room.host === undefined ? {} : { host: "./dist/host.js" }),
    },
  };
  await writeFile(
    path.join(targetDir, "package.json"),
    `${JSON.stringify(rewritten, null, 2)}\n`,
  );

  for (const folder of ["dist", "skills"] as const) {
    const src = path.join(sourceRoot, folder);
    if (await pathExists(src))
      await cp(src, path.join(targetDir, folder), { recursive: true });
  }

  const { branding } = rest.room;
  const assets = [
    branding.icon && isPluginOwnedIconPath(branding.icon)
      ? branding.icon
      : undefined,
    branding.logo?.light,
    branding.logo?.dark,
    ...Object.values(branding.experimental_icons ?? {}),
  ];

  for (const rel of assets) {
    if (!rel) continue;
    const src = path.resolve(sourceRoot, rel);
    const dst = path.resolve(targetDir, rel);
    if (!insideDir(sourceRoot, src) || !insideDir(targetDir, dst)) {
      throw new Error(
        `manifest branding asset escapes plugin directory: ${rel}`,
      );
    }
    await mkdir(path.dirname(dst), { recursive: true });
    await cp(src, dst);
  }
}

export async function preparePluginRuntime(args: {
  sourceRoot: string;
  targetDir: string;
  roomVersion: string;
  toolchain: PluginBuildToolchain;
  shareZodWith?: string;
}): Promise<void> {
  const stage = await mkdtemp(
    path.join(path.dirname(args.sourceRoot), ".bundled-stage-"),
  );
  try {
    await cp(args.sourceRoot, stage, {
      recursive: true,
      filter: (p) =>
        !STAGE_EXCLUDES.has(
          path.relative(args.sourceRoot, p).split(path.sep)[0] ?? "",
        ),
    });

    const nodeModules = path.join(args.sourceRoot, "node_modules");
    if (await pathExists(nodeModules)) {
      await symlink(
        await realpath(nodeModules),
        path.join(stage, "node_modules"),
        "junction",
      );
    }

    const manifest = await parseManifest(stage);
    await buildPluginServer(stage, args.roomVersion, args.toolchain, {
      shareZodWith: args.shareZodWith,
    });
    if (manifest.room.app !== undefined) {
      await buildPluginApp(stage, args.roomVersion, args.toolchain);
    }
    if (manifest.room.host !== undefined) {
      await buildPluginHost(stage, args.roomVersion, args.toolchain);
    }

    const stageHook = path.join(stage, "scripts", "stage-assets.mjs");
    if (await pathExists(stageHook))
      await import(pathToFileURL(stageHook).href);

    await copyPluginRuntime({ sourceRoot: stage, targetDir: args.targetDir });
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
