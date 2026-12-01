import { lstat, readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import * as semver from "@cloudroom/domain/semver";
import {
  derivePluginId,
  isCodeThemeFilePath,
  isPluginOwnedIconPath,
  pluginPackageJsonSchema,
  type UiCodeThemeDeclaration,
} from "@cloudroom/domain";
import { resolvePluginCodeThemePath } from "../system/code-themes.js";
import {
  readPluginPackageJsonFile,
  resolveManifestAssetFile,
  resolveManifestEntryFile,
  resolveManifestPath,
  assertValidPluginCompactIconSvg,
  assertValidPluginIconSvg,
} from "@cloudroom/plugin-build";

export interface PluginManifest {
  id: string;
  packageName: string;
  version: string;
  name: string;
  description: string;
  branding: {
    icon?: string;
    compactIconPath?: string;
    logo?: {
      lightPath: string;
      darkPath?: string;
    };
    icons: ReadonlyMap<string, string>;
  };
  roomEngineRange: string | undefined;
  pluginSdkRange: string | undefined;
  serverEntry: string;
  appEntry: string | undefined;
  hostEntry: string | undefined;
  themes: Array<{
    id: string;
    name: string;
    description: string | null;
    cssPath: string;
    codeTheme: UiCodeThemeDeclaration | null;
    codeThemePaths: { dark?: string; light?: string };
  }>;
  skillsRootPaths: string[];
  skillNames: string[];
  rootDir: string;
}

async function readSkillNames(rootPaths: string[]): Promise<string[]> {
  const names = new Set<string>();
  for (const rootPath of rootPaths) {
    let entries;
    try {
      entries = await readdir(rootPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try {
        const skillFile = await lstat(join(rootPath, entry.name, "SKILL.md"));
        if (!skillFile.isFile()) continue;
      } catch {
        continue;
      }
      names.add(entry.name);
    }
  }
  return [...names].sort();
}

export async function readPluginManifest(
  rootDir: string,
): Promise<PluginManifest> {
  const packageJsonPath = join(rootDir, "package.json");
  const json = await readPluginPackageJsonFile(packageJsonPath);
  const parsed = pluginPackageJsonSchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path.join(".") ?? "";
    throw new Error(
      `invalid plugin package.json${path ? ` (${path})` : ""}: ${issue?.message ?? "unknown error"}`,
    );
  }
  const { name: packageName, version, engines, room, manifestKey } = parsed.data;
  const sdkRange = engines?.roomPluginSdk ?? engines?.bbPluginSdk;
  const sdkEngineKey =
    engines?.roomPluginSdk !== undefined ? "engines.roomPluginSdk" : "engines.bbPluginSdk";
  if (sdkRange !== undefined && semver.validRange(sdkRange) === null) {
    throw new Error(
      `invalid plugin package.json (${sdkEngineKey}): must be a valid semver range`,
    );
  }
  const serverEntry = await resolveManifestEntryFile(
    rootDir,
    room.server,
    `${manifestKey}.server`,
  );
  const hostEntry = room.host
    ? await resolveManifestEntryFile(rootDir, room.host, `${manifestKey}.host`)
    : undefined;
  const skillsRootPaths = (room.skills ?? ["skills"]).map((entry) =>
    resolveManifestPath(rootDir, entry.replace(/\/\*$/, ""), `${manifestKey}.skills`),
  );
  const resolveBrandingAsset = (entry: string, label: string): string => {
    if (!/\.(svg|png|webp)$/i.test(entry)) {
      throw new Error(
        `manifest ${label} must point at a .svg, .png, or .webp file, got "${entry}"`,
      );
    }
    return resolveManifestPath(rootDir, entry, label);
  };
  const brandingLogo =
    room.branding.logo === undefined
      ? undefined
      : {
          lightPath: resolveBrandingAsset(
            room.branding.logo.light,
            `${manifestKey}.branding.logo.light`,
          ),
          ...(room.branding.logo.dark === undefined
            ? {}
            : {
                darkPath: resolveBrandingAsset(
                  room.branding.logo.dark,
                  `${manifestKey}.branding.logo.dark`,
                ),
              }),
        };
  const brandingCompactIconPath =
    room.branding.icon !== undefined && isPluginOwnedIconPath(room.branding.icon)
      ? resolveBrandingAsset(room.branding.icon, `${manifestKey}.branding.icon`)
      : undefined;
  for (const [label, assetPath] of [
    [`${manifestKey}.branding.icon`, brandingCompactIconPath],
    [`${manifestKey}.branding.logo.light`, brandingLogo?.lightPath],
    [`${manifestKey}.branding.logo.dark`, brandingLogo?.darkPath],
  ] as const) {
    if (assetPath === undefined) continue;
    const realAsset = await resolveManifestAssetFile(rootDir, assetPath, label);
    if (label === `${manifestKey}.branding.icon`) {
      assertValidPluginCompactIconSvg(await readFile(realAsset), label);
    }
  }
  const brandingIcons = new Map<string, string>();
  for (const [name, entry] of Object.entries(
    room.branding.experimental_icons ?? {},
  )) {
    const label = `${manifestKey}.branding.experimental_icons["${name}"]`;
    const realAsset = await resolveManifestAssetFile(
      rootDir,
      resolveManifestPath(rootDir, entry, label),
      label,
    );
    assertValidPluginIconSvg(await readFile(realAsset), label);
    brandingIcons.set(name, realAsset);
  }
  const themeIds = new Set<string>();
  const themes = (room.themes ?? []).map((theme) => {
    if (themeIds.has(theme.id)) {
      throw new Error(`manifest ${manifestKey}.themes contains duplicate id "${theme.id}"`);
    }
    themeIds.add(theme.id);
    if (!theme.css.toLowerCase().endsWith(".css")) {
      throw new Error(
        `manifest ${manifestKey}.themes theme "${theme.id}" must point at a .css file`,
      );
    }
    const codeTheme = theme.codeTheme ?? null;
    const codeThemePaths: { dark?: string; light?: string } = {};
    if (codeTheme?.dark !== undefined && isCodeThemeFilePath(codeTheme.dark)) {
      codeThemePaths.dark = resolvePluginCodeThemePath(
        rootDir,
        theme.id,
        "dark",
        codeTheme.dark,
      );
    }
    if (
      codeTheme?.light !== undefined &&
      isCodeThemeFilePath(codeTheme.light)
    ) {
      codeThemePaths.light = resolvePluginCodeThemePath(
        rootDir,
        theme.id,
        "light",
        codeTheme.light,
      );
    }
    return {
      id: theme.id,
      name: theme.name,
      description: theme.description ?? null,
      cssPath: resolveManifestPath(rootDir, theme.css, `${manifestKey}.themes.${theme.id}.css`),
      codeTheme,
      codeThemePaths,
    };
  });
  for (const theme of themes) {
    try {
      await stat(theme.cssPath);
    } catch {
      throw new Error(
        `manifest ${manifestKey}.themes theme "${theme.id}" points at a missing file`,
      );
    }
    for (const [side, path] of Object.entries(theme.codeThemePaths)) {
      try {
        await stat(path);
      } catch {
        throw new Error(
          `manifest ${manifestKey}.themes theme "${theme.id}" codeTheme.${side} points at a missing file`,
        );
      }
    }
  }
  return {
    id: derivePluginId(packageName),
    packageName,
    version,
    name: room.name,
    description: room.description,
    branding: {
      ...(room.branding.icon === undefined ? {} : { icon: room.branding.icon }),
      ...(brandingCompactIconPath === undefined
        ? {}
        : { compactIconPath: brandingCompactIconPath }),
      ...(brandingLogo === undefined ? {} : { logo: brandingLogo }),
      icons: brandingIcons,
    },
    roomEngineRange: engines?.room ?? engines?.bb,
    pluginSdkRange: sdkRange,
    serverEntry,
    appEntry: room.app
      ? resolveManifestPath(rootDir, room.app, `${manifestKey}.app`)
      : undefined,
    hostEntry,
    themes,
    skillsRootPaths,
    skillNames: await readSkillNames(skillsRootPaths),
    rootDir,
  };
}
