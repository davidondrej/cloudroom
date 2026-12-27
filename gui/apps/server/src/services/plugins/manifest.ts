import * as Domain from "@cloudroom/domain";
import * as semver from "@cloudroom/domain/semver";
import * as PluginBuild from "@cloudroom/plugin-build";
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { resolvePluginCodeThemePath } from "../system/code-themes.js";

export interface PluginManifest {
  id: string;
  packageName: string;
  version: string;
  name: string;
  description: string;
  branding: {
    icon?: string;
    compactIconPath?: string;
    logo?: { lightPath: string; darkPath?: string };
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
    codeTheme: Domain.UiCodeThemeDeclaration | null;
    codeThemePaths: { dark?: string; light?: string };
  }>;
  skillsRootPaths: string[];
  skillNames: string[];
  rootDir: string;
}

const IMAGE_ASSET_EXT_RE = /\.(svg|png|webp)$/i;

async function scanSkillNames(rootPaths: readonly string[]): Promise<string[]> {
  const discovered = new Set<string>();
  for (const dir of rootPaths) {
    for (const dirent of await readdir(dir, { withFileTypes: true }).catch(
      () => [],
    )) {
      if (!dirent.isDirectory()) continue;
      const info = await lstat(join(dir, dirent.name, "SKILL.md")).catch(
        () => null,
      );
      if (info?.isFile()) discovered.add(dirent.name);
    }
  }
  return [...discovered].sort();
}

function resolveImagePath(rootDir: string, rel: string, field: string): string {
  if (!IMAGE_ASSET_EXT_RE.test(rel)) {
    throw new Error(
      `manifest ${field} must point at a .svg, .png, or .webp file, got "${rel}"`,
    );
  }
  return PluginBuild.resolveManifestPath(rootDir, rel, field);
}

async function resolveBrandingManifest(
  rootDir: string,
  key: string,
  raw: {
    icon?: string;
    logo?: { light: string; dark?: string };
    experimental_icons?: Record<string, string>;
  },
): Promise<PluginManifest["branding"]> {
  const iconField = `${key}.branding.icon`;
  const compactIconPath =
    raw.icon !== undefined && Domain.isPluginOwnedIconPath(raw.icon)
      ? resolveImagePath(rootDir, raw.icon, iconField)
      : undefined;
  const logo = raw.logo
    ? {
        lightPath: resolveImagePath(
          rootDir,
          raw.logo.light,
          `${key}.branding.logo.light`,
        ),
        ...(raw.logo.dark !== undefined && {
          darkPath: resolveImagePath(
            rootDir,
            raw.logo.dark,
            `${key}.branding.logo.dark`,
          ),
        }),
      }
    : undefined;
  if (compactIconPath !== undefined) {
    const resolved = await PluginBuild.resolveManifestAssetFile(
      rootDir,
      compactIconPath,
      iconField,
    );
    PluginBuild.assertValidPluginCompactIconSvg(
      await readFile(resolved),
      iconField,
    );
  }
  if (logo !== undefined) {
    await PluginBuild.resolveManifestAssetFile(
      rootDir,
      logo.lightPath,
      `${key}.branding.logo.light`,
    );
    if (logo.darkPath !== undefined) {
      await PluginBuild.resolveManifestAssetFile(
        rootDir,
        logo.darkPath,
        `${key}.branding.logo.dark`,
      );
    }
  }
  const icons = new Map<string, string>();
  for (const [name, rel] of Object.entries(raw.experimental_icons ?? {})) {
    const label = `${key}.branding.experimental_icons["${name}"]`;
    const resolved = await PluginBuild.resolveManifestAssetFile(
      rootDir,
      PluginBuild.resolveManifestPath(rootDir, rel, label),
      label,
    );
    PluginBuild.assertValidPluginIconSvg(await readFile(resolved), label);
    icons.set(name, resolved);
  }
  return {
    ...(raw.icon !== undefined && { icon: raw.icon }),
    ...(compactIconPath !== undefined && { compactIconPath }),
    ...(logo !== undefined && { logo }),
    icons,
  };
}

async function resolveThemeDeclarations(
  rootDir: string,
  key: string,
  rawThemes: ReadonlyArray<{
    id: string;
    name: string;
    description?: string;
    css: string;
    codeTheme?: Domain.UiCodeThemeDeclaration;
  }>,
): Promise<PluginManifest["themes"]> {
  const seen = new Set<string>();
  const resolved: PluginManifest["themes"] = [];
  for (const t of rawThemes) {
    if (seen.has(t.id)) {
      throw new Error(`manifest ${key}.themes contains duplicate id "${t.id}"`);
    }
    seen.add(t.id);
    if (!t.css.toLowerCase().endsWith(".css")) {
      throw new Error(
        `manifest ${key}.themes theme "${t.id}" must point at a .css file`,
      );
    }
    const codeTheme = t.codeTheme ?? null;
    const codeThemePaths: { dark?: string; light?: string } = {};
    for (const side of ["dark", "light"] as const) {
      const ref = codeTheme?.[side];
      if (ref !== undefined && Domain.isCodeThemeFilePath(ref)) {
        codeThemePaths[side] = resolvePluginCodeThemePath(
          rootDir,
          t.id,
          side,
          ref,
        );
      }
    }
    resolved.push({
      id: t.id,
      name: t.name,
      description: t.description ?? null,
      cssPath: PluginBuild.resolveManifestPath(
        rootDir,
        t.css,
        `${key}.themes.${t.id}.css`,
      ),
      codeTheme,
      codeThemePaths,
    });
  }
  const mustExist = async (filePath: string, msg: string) => {
    await stat(filePath).catch(() => {
      throw new Error(msg);
    });
  };
  for (const t of resolved) {
    await mustExist(
      t.cssPath,
      `manifest ${key}.themes theme "${t.id}" points at a missing file`,
    );
    for (const [side, filePath] of Object.entries(t.codeThemePaths)) {
      await mustExist(
        filePath,
        `manifest ${key}.themes theme "${t.id}" codeTheme.${side} points at a missing file`,
      );
    }
  }
  return resolved;
}

export async function readPluginManifest(
  rootDir: string,
): Promise<PluginManifest> {
  const raw = await PluginBuild.readPluginPackageJsonFile(
    join(rootDir, "package.json"),
  );
  const parsed = Domain.pluginPackageJsonSchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const loc = first?.path.join(".") ?? "";
    throw new Error(
      `invalid plugin package.json${loc ? ` (${loc})` : ""}: ${first?.message ?? "unknown error"}`,
    );
  }
  const {
    name: packageName,
    version,
    engines,
    room,
    manifestKey,
  } = parsed.data;
  const pluginSdkRange = engines?.roomPluginSdk ?? engines?.bbPluginSdk;
  if (
    pluginSdkRange !== undefined &&
    semver.validRange(pluginSdkRange) === null
  ) {
    const sdkKey =
      engines?.roomPluginSdk !== undefined
        ? "engines.roomPluginSdk"
        : "engines.bbPluginSdk";
    throw new Error(
      `invalid plugin package.json (${sdkKey}): must be a valid semver range`,
    );
  }
  const serverEntry = await PluginBuild.resolveManifestEntryFile(
    rootDir,
    room.server,
    `${manifestKey}.server`,
  );
  const hostEntry = room.host
    ? await PluginBuild.resolveManifestEntryFile(
        rootDir,
        room.host,
        `${manifestKey}.host`,
      )
    : undefined;
  const appEntry = room.app
    ? PluginBuild.resolveManifestPath(rootDir, room.app, `${manifestKey}.app`)
    : undefined;
  const skillsRootPaths = (room.skills ?? ["skills"]).map((entry) =>
    PluginBuild.resolveManifestPath(
      rootDir,
      entry.replace(/\/\*$/, ""),
      `${manifestKey}.skills`,
    ),
  );
  return {
    id: Domain.derivePluginId(packageName),
    packageName,
    version,
    name: room.name,
    description: room.description,
    branding: await resolveBrandingManifest(
      rootDir,
      manifestKey,
      room.branding,
    ),
    roomEngineRange: engines?.room ?? engines?.bb,
    pluginSdkRange,
    serverEntry,
    appEntry,
    hostEntry,
    themes: await resolveThemeDeclarations(
      rootDir,
      manifestKey,
      room.themes ?? [],
    ),
    skillsRootPaths,
    skillNames: await scanSkillNames(skillsRootPaths),
    rootDir,
  };
}
