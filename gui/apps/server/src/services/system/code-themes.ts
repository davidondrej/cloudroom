import { readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import {
  CUSTOM_CODE_THEME_JSON_MAX_LENGTH,
  codeThemeNameSchema,
  formatRegisteredCodeThemeName,
  isCodeThemeFilePath,
  parseVscodeThemeJson,
  type DeclaredCodeTheme,
  type DeclaredCodeThemeSlot,
  type UiCodeThemeDeclaration,
} from "@cloudroom/domain";
import { isPathWithinDirectory } from "@cloudroom/process-utils";

const THEME_MANIFEST_FILE_NAME = "theme.json";
const CONVENTION_CODE_THEME_FILES = {
  dark: "pierre-dark.json",
  light: "pierre-light.json",
} as const;

type ThemeSide = "dark" | "light";

interface PluginThemeCodeThemePaths {
  dark?: string;
  light?: string;
}

function resolveWithinRoot(
  rootDir: string,
  entry: string,
  label: string,
): string {
  if (isAbsolute(entry)) {
    throw new Error(`${label} must be relative, got "${entry}"`);
  }
  const resolved = resolve(rootDir, entry);
  if (!isPathWithinDirectory(resolve(rootDir), resolved)) {
    throw new Error(`${label} escapes the theme directory: "${entry}"`);
  }
  return resolved;
}

function readBoundedJsonFile(filePath: string): unknown | null {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
  if (raw.length > CUSTOM_CODE_THEME_JSON_MAX_LENGTH) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function parseNamedCodeThemeSlot(
  value: string,
): DeclaredCodeThemeSlot | undefined {
  const name = codeThemeNameSchema.safeParse(value);
  return name.success ? { name: name.data } : undefined;
}

function readFileCodeThemeSlot(
  sourceId: string,
  side: ThemeSide,
  filePath: string,
): DeclaredCodeThemeSlot | undefined {
  const parsed = readBoundedJsonFile(filePath);
  const file = parsed === null ? null : parseVscodeThemeJson(parsed);
  return file === null
    ? undefined
    : { name: formatRegisteredCodeThemeName(sourceId, side), file };
}

function collectDeclaredCodeTheme(
  resolveSide: (side: ThemeSide) => DeclaredCodeThemeSlot | undefined,
): DeclaredCodeTheme | null {
  const declared: DeclaredCodeTheme = {};
  for (const side of ["dark", "light"] as const) {
    const slot = resolveSide(side);
    if (slot) declared[side] = slot;
  }
  return declared.dark || declared.light ? declared : null;
}

function readThemeManifestDeclaration(
  themeDir: string,
): UiCodeThemeDeclaration | null {
  const parsed = readBoundedJsonFile(join(themeDir, THEME_MANIFEST_FILE_NAME));
  if (parsed === null || typeof parsed !== "object") return null;
  const codeTheme = (parsed as { codeTheme?: unknown }).codeTheme;
  if (codeTheme === undefined) return {};
  if (codeTheme === null || typeof codeTheme !== "object") return null;
  const record = codeTheme as { dark?: unknown; light?: unknown };
  const declaration: UiCodeThemeDeclaration = {};
  if (typeof record.dark === "string") declaration.dark = record.dark;
  if (typeof record.light === "string") declaration.light = record.light;
  return declaration;
}

export function readCustomThemeCodeTheme(
  themeRoot: string,
  name: string,
): DeclaredCodeTheme | null {
  const themeDir = join(themeRoot, name);
  const manifest = readThemeManifestDeclaration(themeDir);
  return collectDeclaredCodeTheme((side) => {
    const ref = manifest?.[side] ?? CONVENTION_CODE_THEME_FILES[side];
    if (!isCodeThemeFilePath(ref)) return parseNamedCodeThemeSlot(ref);
    try {
      return readFileCodeThemeSlot(
        name,
        side,
        resolveWithinRoot(themeDir, ref, `codeTheme.${side}`),
      );
    } catch {
      return undefined;
    }
  });
}

export function readPluginThemeCodeTheme(
  sourceId: string,
  declaration: UiCodeThemeDeclaration | undefined,
  paths: PluginThemeCodeThemePaths,
): DeclaredCodeTheme | null {
  return collectDeclaredCodeTheme((side) => {
    const filePath = paths[side];
    if (filePath !== undefined) {
      return readFileCodeThemeSlot(sourceId, side, filePath);
    }
    const declaredValue = declaration?.[side];
    return declaredValue !== undefined && !isCodeThemeFilePath(declaredValue)
      ? parseNamedCodeThemeSlot(declaredValue)
      : undefined;
  });
}

export function resolvePluginCodeThemePath(
  rootDir: string,
  themeId: string,
  side: ThemeSide,
  value: string,
): string {
  return resolveWithinRoot(
    rootDir,
    value,
    `bb.themes.${themeId}.codeTheme.${side}`,
  );
}
