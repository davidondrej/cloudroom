import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface DesktopPathContext {
  appPath: string;
  isPackaged: boolean;
  resourcesPath: string;
}

interface ResolveDesktopBridgePathArgs {
  paths: DesktopPathContext;
}

interface ResolveDesktopIconPathArgs {
  packagedIconFileName: string;
  paths: DesktopPathContext;
}

interface AssertPathExistsArgs {
  label: string;
  path: string;
}

export function resolveDesktopBridgePath(
  args: ResolveDesktopBridgePathArgs,
): string {
  if (args.paths.isPackaged) {
    if (args.paths.appPath.endsWith(".asar")) {
      return join(
        `${args.paths.appPath}.unpacked`,
        "dist",
        "launcher-bridge.mjs",
      );
    }

    return join(args.paths.resourcesPath, "app", "dist", "launcher-bridge.mjs");
  }

  return join(args.paths.appPath, "dist", "launcher-bridge.mjs");
}

export function resolveDesktopIconPath(
  args: ResolveDesktopIconPathArgs,
): string {
  return join(
    args.paths.appPath,
    "assets",
    args.paths.isPackaged ? args.packagedIconFileName : "icon-dev.png",
  );
}

/** Cloudroom Core's program: the bundled one, or the one built in this repo. Null without one. */
export function resolveCorePath({
  paths,
}: ResolveDesktopBridgePathArgs): string | null {
  const name = process.platform === "win32" ? "cloudroom.exe" : "cloudroom";
  const target = resolve(paths.appPath, "..", "..", "..", "core", "target");
  const candidates = paths.isPackaged
    ? [join(paths.resourcesPath, "app.asar.unpacked", "node_modules", "room-runtime", "server", "dist", "assets", "cloudroom-core", name)]
    : [join(target, "release", name), join(target, "debug", name)];
  return candidates.find((path) => existsSync(path)) ?? null;
}

export function assertPathExists(args: AssertPathExistsArgs): void {
  if (!existsSync(args.path)) {
    throw new Error(`Missing ${args.label}: ${args.path}`);
  }
}

interface ResolveDataDirFromEnvArgs {
  env: NodeJS.ProcessEnv;
  homeDir: string;
}

export function resolveDataDirFromEnv(args: ResolveDataDirFromEnvArgs): string {
  const rawDataDir = args.env.ROOM_DATA_DIR?.trim();
  if (rawDataDir === undefined || rawDataDir.length === 0) {
    return join(args.homeDir, ".gui-cloudroom");
  }
  if (rawDataDir === "~") {
    return args.homeDir;
  }
  if (rawDataDir.startsWith("~/")) {
    return resolve(args.homeDir, rawDataDir.slice(2));
  }
  return resolve(rawDataDir);
}

/** This app's own data folder. The local server's replies must carry the proof made with the key there. */
export function appDataDir(): string {
  return resolveDataDirFromEnv({ env: process.env, homeDir: homedir() });
}
