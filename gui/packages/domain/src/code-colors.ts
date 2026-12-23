import { z } from "zod";
import { draculaLight, nordLight } from "./code-themes.js";
import { type JsonObject, jsonObjectSchema } from "./json.js";
import { nonEmpty, text } from "./shapes.js";

export const DEFAULT_CODE_THEME_DARK = "pierre-dark";
export const DEFAULT_CODE_THEME_LIGHT = "pierre-light";
export const CUSTOM_CODE_THEME_JSON_MAX_LENGTH = 256_000;

export const codeThemeNameSchema = nonEmpty
  .max(128)
  .regex(
    /^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/,
    "Code theme names may use letters, digits, '.', '_', ':', and '-' and cannot start with '.'",
  );

export const resolvedCodeThemeSchema = z.strictObject({
  dark: codeThemeNameSchema,
  light: codeThemeNameSchema,
  files: z.record(text, jsonObjectSchema),
});
export type ResolvedCodeTheme = z.infer<typeof resolvedCodeThemeSchema>;
export type CodeThemePair = Omit<ResolvedCodeTheme, "files">;

const declaredSide = nonEmpty.max(256).optional();
export const uiCodeThemeDeclarationSchema = z.strictObject({
  dark: declaredSide,
  light: declaredSide,
});
export type UiCodeThemeDeclaration = z.infer<
  typeof uiCodeThemeDeclarationSchema
>;

export const builtInPaletteCodeThemes = {
  default: { dark: DEFAULT_CODE_THEME_DARK, light: DEFAULT_CODE_THEME_LIGHT },
  nord: { dark: "nord", light: "bb:nord:light" },
  dracula: { dark: "dracula", light: "bb:dracula:light" },
  solarized: { dark: "solarized-dark", light: "solarized-light" },
  gruvbox: { dark: "gruvbox-dark-medium", light: "gruvbox-light-medium" },
  catppuccin: { dark: "catppuccin-mocha", light: "catppuccin-latte" },
} as const;
/** Palette themes that Shiki doesn't ship. */
const BUILT_IN_FILES = new Map([
  ["bb:nord:light", nordLight],
  ["bb:dracula:light", draculaLight],
]);

export const defaultResolvedCodeTheme: ResolvedCodeTheme = {
  ...builtInPaletteCodeThemes.default,
  files: {},
};

export interface DeclaredCodeThemeSlot {
  name: string;
  file?: JsonObject;
}
export type DeclaredCodeTheme = {
  [Side in keyof CodeThemePair]?: DeclaredCodeThemeSlot;
};

/** Tells a theme file's path from a theme's name. */
export function isCodeThemeFilePath(nameOrPath: string): boolean {
  return /\/|\.json$/i.test(nameOrPath);
}

export function formatRegisteredCodeThemeName(
  sourceId: string,
  side: keyof CodeThemePair,
): string {
  return `bb:${sourceId}:${side}`;
}

function isDeeperThan(levels: number, value: unknown): boolean {
  const children = typeof value === "object" ? Object.values(value ?? {}) : [];
  return (
    levels < 0 || children.some((child) => isDeeperThan(levels - 1, child))
  );
}

export function parseVscodeThemeJson(
  value: unknown,
): (JsonObject & { name: string }) | null {
  try {
    if (isDeeperThan(32, value)) return null;
    const theme = jsonObjectSchema.parse(value);
    const { name } = theme;
    return typeof name === "string" && name ? { ...theme, name } : null;
  } catch {
    return null;
  }
}

export function stampRegisteredThemeName(
  name: string,
  theme: JsonObject,
): JsonObject {
  return theme.name === name ? theme : { ...theme, name };
}

export function resolveCodeTheme(
  own: DeclaredCodeTheme | null,
  paletteId = "default",
): ResolvedCodeTheme {
  const palettes = new Map<string, CodeThemePair>(
    Object.entries(builtInPaletteCodeThemes),
  );
  const palette = palettes.get(paletteId) ?? builtInPaletteCodeThemes.default;
  const dark = own?.dark?.name ?? palette.dark;
  const light = own?.light?.name ?? palette.light;

  const files: Record<string, JsonObject> = {};
  const builtInFile = BUILT_IN_FILES.get(palette.light);
  if (builtInFile && [dark, light].includes(palette.light)) {
    files[palette.light] = builtInFile;
  }
  for (const slot of [own?.dark, own?.light]) {
    if (slot?.file) {
      files[slot.name] = stampRegisteredThemeName(slot.name, slot.file);
    }
  }
  return { dark, light, files };
}
