import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import {
  isPluginOwnedIconPath,
  pluginPackageJsonSchema,
  type PluginPackageJson,
} from "@cloudroom/domain";
import { isPathWithinDirectory } from "@cloudroom/process-utils";
import {
  assertValidPluginCompactIconSvg,
  assertValidPluginIconSvg,
  assertValidPluginLogoSvg,
} from "./svg-asset.js";

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export async function readPluginPackageJsonFile(
  pkgPath: string,
): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(pkgPath, "utf8");
  } catch {
    throw new Error(`no readable package.json at ${pkgPath}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`package.json is not valid JSON at ${pkgPath}`);
  }
}

export function resolveManifestPath(
  rootDir: string,
  rel: string,
  field: string,
): string {
  if (isAbsolute(rel))
    throw new Error(`manifest ${field} must be relative, got "${rel}"`);
  const full = resolve(rootDir, rel);
  if (!isPathWithinDirectory(resolve(rootDir), full)) {
    throw new Error(`manifest ${field} escapes the plugin directory: "${rel}"`);
  }
  return full;
}

export async function resolveManifestEntryFile(
  rootDir: string,
  rel: string,
  field: string,
): Promise<string> {
  const full = resolveManifestPath(rootDir, rel, field);
  try {
    await stat(full);
  } catch {
    throw new Error(`manifest ${field} points at a missing file: ${rel}`);
  }
  return full;
}

export async function resolveManifestAssetFile(
  rootDir: string,
  assetPath: string,
  field: string,
): Promise<string> {
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(assetPath);
  } catch {
    throw new Error(`manifest ${field} points at a missing file`);
  }
  if (!info.isFile()) throw new Error(`manifest ${field} must point at a file`);

  const [realRoot, realFile] = await Promise.all([
    realpath(rootDir),
    realpath(assetPath),
  ]);
  if (!isPathWithinDirectory(realRoot, realFile)) {
    throw new Error(
      `manifest ${field} escapes the plugin directory through a symlink`,
    );
  }
  return realFile;
}

export async function validatePluginBuildManifest(
  raw: unknown,
  rootDir: string,
  pkgPath: string,
): Promise<PluginPackageJson> {
  const res = pluginPackageJsonSchema.safeParse(raw);
  if (!res.success) {
    const first = res.error.issues[0];
    const loc = first?.path.join(".") ?? "";
    throw new Error(
      `invalid plugin package.json${loc ? ` (${loc})` : ""} at ${pkgPath}: ${first?.message ?? "unknown error"}`,
    );
  }

  const { room, manifestKey } = res.data;
  const { branding } = room;
  const ownIcon =
    branding.icon && isPluginOwnedIconPath(branding.icon)
      ? branding.icon
      : undefined;

  const brandAssets: Array<[string, string | undefined]> = [
    [`${manifestKey}.branding.icon`, ownIcon],
    [`${manifestKey}.branding.logo.light`, branding.logo?.light],
    [`${manifestKey}.branding.logo.dark`, branding.logo?.dark],
  ];

  for (const [field, rel] of brandAssets) {
    if (!rel) continue;
    if (!/\.(svg|png|webp)$/i.test(rel)) {
      throw new Error(
        `manifest ${field} must point at a .svg, .png, or .webp file, got "${rel}"`,
      );
    }
    const realFile = await resolveManifestAssetFile(
      rootDir,
      resolveManifestPath(rootDir, rel, field),
      field,
    );
    if (field === `${manifestKey}.branding.icon`) {
      assertValidPluginCompactIconSvg(await readFile(realFile), field);
    } else if (/\.svg$/iu.test(rel)) {
      assertValidPluginLogoSvg(
        await readFile(realFile),
        `manifest ${field} (${JSON.stringify(rel)})`,
      );
    }
  }

  for (const [name, rel] of Object.entries(branding.experimental_icons ?? {})) {
    const field = `${manifestKey}.branding.experimental_icons["${name}"]`;
    const realFile = await resolveManifestAssetFile(
      rootDir,
      resolveManifestPath(rootDir, rel, field),
      field,
    );
    assertValidPluginIconSvg(await readFile(realFile), field);
  }

  return res.data;
}
