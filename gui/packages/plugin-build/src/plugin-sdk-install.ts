import { readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { isRecord } from "./plugin-manifest.js";

export const CLOUDROOM_PLUGIN_SDK_PACKAGE_NAME = "@cloudroom-dev/plugin-sdk";
export const PLUGIN_SDK_PACKAGE_NAME = "@cloudroom/plugin-sdk";
export const LEGACY_GET_BB_PLUGIN_SDK_PACKAGE_NAME = "@get-bb/plugin-sdk";
export const LEGACY_PLUGIN_SDK_PACKAGE_NAME = "@bb/plugin-sdk";

export function sdkPackageNameForSpecifier(specifier: string): string {
  for (const pkg of [
    CLOUDROOM_PLUGIN_SDK_PACKAGE_NAME,
    PLUGIN_SDK_PACKAGE_NAME,
    LEGACY_GET_BB_PLUGIN_SDK_PACKAGE_NAME,
    LEGACY_PLUGIN_SDK_PACKAGE_NAME,
  ]) {
    if (specifier === pkg || specifier.startsWith(`${pkg}/`)) return pkg;
  }
  return PLUGIN_SDK_PACKAGE_NAME;
}

export async function pathExists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

export async function installedPluginSdkDirectory(
  startDir: string,
  packageName = PLUGIN_SDK_PACKAGE_NAME,
): Promise<string | null> {
  let cursor = startDir;
  while (true) {
    const dir = join(cursor, "node_modules", packageName);
    if (await pathExists(join(dir, "package.json"))) return dir;
    const up = dirname(cursor);
    if (up === cursor) return null;
    cursor = up;
  }
}

export async function installedPluginSdkExportTarget(
  pkgDir: string,
  subpath: string,
): Promise<string | null> {
  let data: unknown;
  try {
    data = JSON.parse(await readFile(join(pkgDir, "package.json"), "utf8"));
  } catch {
    return null;
  }
  if (!isRecord(data) || !isRecord(data.exports)) return null;
  let node: unknown = data.exports[subpath];
  while (isRecord(node)) {
    node = node.import ?? node.node ?? node.default ?? node.require;
  }
  return typeof node === "string" ? node : null;
}

export async function describeUnresolvedSdkImport(opts: {
  specifier: string;
  resolveDir: string;
  need: string;
  esbuildErrors: readonly { text: string }[];
}): Promise<string> {
  const sdkPkg = sdkPackageNameForSpecifier(opts.specifier);
  const pkgDir = await installedPluginSdkDirectory(opts.resolveDir, sdkPkg);
  if (!pkgDir) {
    return `"${opts.specifier}" is not installed for this plugin (no node_modules/${sdkPkg}); ${opts.need} the SDK as a dependency`;
  }
  const subpath = `.${opts.specifier.slice(sdkPkg.length)}`;
  const target = await installedPluginSdkExportTarget(pkgDir, subpath);
  if (!target) {
    return `"${opts.specifier}" is not exported by the ${sdkPkg} installed at ${pkgDir}; ${opts.need} an SDK version that ships it`;
  }
  const absTarget = resolve(pkgDir, target);
  if (!(await pathExists(absTarget))) {
    return `"${opts.specifier}" is installed for this plugin but its dist is not built: run the SDK build (${absTarget} is missing); ${opts.need} the built SDK`;
  }
  return `"${opts.specifier}" could not be resolved from ${pkgDir}: ${opts.esbuildErrors.map((e) => e.text).join("; ")}`;
}
