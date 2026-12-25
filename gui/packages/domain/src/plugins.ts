import { z } from "zod";
import { uiCodeThemeDeclarationSchema } from "./code-colors.js";
import { type JsonObject, jsonObjectSchema } from "./json.js";
import {
  isNamespacedGlyph,
  isPluginOwnedIconPath,
  PLUGIN_ICON_NAME_MAX_LENGTH,
  PLUGIN_ICON_NAME_PATTERN,
  PLUGIN_ICONS_MAX_COUNT,
} from "./plugin-basics.js";
import { text } from "./shapes.js";

export const pluginIdSchema = text.regex(/^[a-z0-9][a-z0-9-]*$/u);

const trimmed = text.trim().min(1);

const iconName = text
  .max(
    PLUGIN_ICON_NAME_MAX_LENGTH,
    `icon names are at most ${PLUGIN_ICON_NAME_MAX_LENGTH} characters`,
  )
  .regex(
    PLUGIN_ICON_NAME_PATTERN,
    'icon names use lowercase letters, digits and "-", starting with a letter or digit',
  );

const iconPath = trimmed.refine(
  (path) => isPluginOwnedIconPath(path) && /\.svg$/i.test(path),
  `icon paths are plugin-relative .svg files starting with "./" (for example "./icons/receipt.svg")`,
);

function brandingIconProblem(icon: string): string | undefined {
  if (isNamespacedGlyph(icon)) {
    return `"${icon}" is a namespaced glyph ("<pluginId>/<name>"), which names a declared icon from a tool presentation or a provider declaration; branding.icon is the plugin's own mark, so name a host glyph ("Zap") or the SVG file itself ("./icons/logo.svg")`;
  }
  if (isPluginOwnedIconPath(icon) && !/\.svg$/i.test(icon)) {
    return `plugin-owned branding.icon paths must point at an .svg file (for example "./assets/icon.svg")`;
  }
}

const branding = z
  .strictObject({
    icon: trimmed.optional(),
    logo: z
      .strictObject({ light: trimmed, dark: trimmed.optional() })
      .optional(),
    experimental_icons: z
      .record(iconName, iconPath)
      .refine(
        (paths) => Object.keys(paths).length <= PLUGIN_ICONS_MAX_COUNT,
        `a plugin declares at most ${PLUGIN_ICONS_MAX_COUNT} icons`,
      )
      .optional(),
  })
  .superRefine(({ icon = "" }, context) => {
    const message = brandingIconProblem(icon);
    if (message) context.addIssue({ code: "custom", message, path: ["icon"] });
  })
  .refine(
    ({ icon, logo }) => icon !== undefined || logo !== undefined,
    "must declare at least branding.icon or branding.logo.light",
  );

const manifest = z.strictObject({
  name: trimmed,
  description: trimmed,
  branding,
  server: trimmed,
  app: trimmed.optional(),
  host: trimmed.optional(),
  skills: z.array(trimmed).optional(),
  themes: z
    .array(
      z.strictObject({
        id: text.regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/).max(64),
        name: trimmed,
        description: trimmed.optional(),
        css: trimmed,
        codeTheme: uiCodeThemeDeclarationSchema.optional(),
      }),
    )
    .optional(),
});

export const pluginPackageJsonSchema = z
  .looseObject({
    name: trimmed,
    version: trimmed,
    engines: z
      .object({
        room: trimmed.optional(),
        roomPluginSdk: trimmed.optional(),
        bb: trimmed.optional(),
        bbPluginSdk: trimmed.optional(),
      })
      .optional(),
    room: manifest.optional(),
    /** The old name of `room`. */
    bb: manifest.optional(),
  })
  .refine(({ room, bb }) => room ?? bb, { path: ["room"], message: "Required" })
  .transform((pkg) => {
    const manifestKey: "room" | "bb" = pkg.room ? "room" : "bb";
    return { ...pkg, room: pkg[manifestKey]!, manifestKey };
  });
export type PluginPackageJson = z.infer<typeof pluginPackageJsonSchema>;

/** "@acme/room-plugin-Foo_Bar" becomes "foo-bar". */
export function derivePluginId(npmName: string): string {
  const [, name = ""] = /(?:(?:room|bb)-plugin-)?([^/]*)$/.exec(npmName) ?? [];
  const dashed = name.toLowerCase().replace(/[^a-z0-9-]/g, "-");
  const id = /[a-z0-9](?:.*[a-z0-9])?/.exec(dashed)?.[0];
  if (id) return id;
  throw new Error(`cannot derive a plugin id from package name "${npmName}"`);
}

export const PLUGIN_METADATA_MAX_BYTES = 256 * 1024;

export function exceedsPluginMetadataLimit(json: string): boolean {
  return new TextEncoder().encode(json).length > PLUGIN_METADATA_MAX_BYTES;
}

export const pluginMetadataSchema = jsonObjectSchema.refine(
  (metadata) => !exceedsPluginMetadataLimit(JSON.stringify(metadata)),
  "pluginMetadata exceeds 256 KiB",
);

const isObject = (value: unknown): value is object =>
  typeof value === "object" && value !== null;

function assertPlainData(value: unknown, parents: readonly object[]): void {
  if (!isObject(value)) return;
  if (parents.includes(value)) {
    throw new Error("pluginMetadata contains a cycle");
  }
  const prototype = Array.isArray(value) ? Array.prototype : Object.prototype;
  if (Object.getPrototypeOf(value) !== prototype) {
    throw new Error("pluginMetadata must contain plain JSON data");
  }
  for (const child of Object.values(value)) {
    assertPlainData(child, [...parents, value]);
  }
}

const isRecord = (value: unknown): value is object =>
  isObject(value) && !Array.isArray(value);

/** For values that plugins hand us in code, where JSON is not a given. */
export function validatePluginMetadata(value: unknown): JsonObject {
  if (!isRecord(value)) {
    throw new Error("pluginMetadata must be a plain JSON object");
  }
  assertPlainData(value, []);
  return pluginMetadataSchema.parse(value);
}

export function parsePersistedPluginMetadata(
  json: string,
): JsonObject | undefined {
  try {
    const value: unknown = JSON.parse(json);
    if (isRecord(value)) return value as JsonObject;
  } catch {
    // Broken JSON counts as none.
  }
  return undefined;
}

export function deepFreezePluginMetadata(metadata: JsonObject): JsonObject {
  const freeze = (value: unknown) => {
    if (isObject(value)) Object.values(Object.freeze(value)).forEach(freeze);
  };
  freeze(metadata);
  return metadata;
}
