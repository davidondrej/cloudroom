/** Core `room-cli` commands. A plugin command with one of these names needs the long form. */
export const RESERVED_ROOM_CLI_COMMANDS: readonly string[] = [
  "browser",
  "cloud",
  "environment",
  "file",
  "guide",
  "help",
  "import",
  "machine",
  "manager",
  "marketplace",
  "plugin",
  "project",
  "provider",
  "report",
  "settings",
  "skill",
  "status",
  "terminal",
  "theme",
  "thread",
  "updates",
  "vm",
  "voice",
];

export function pluginCliCall(pluginId: string, command: string): string {
  const reserved = RESERVED_ROOM_CLI_COMMANDS.includes(command);
  return `room-cli ${reserved ? `plugin run ${pluginId}` : command}`;
}

export const PLUGIN_ICON_NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/u;
export const PLUGIN_ICON_NAME_MAX_LENGTH = 48;
export const PLUGIN_ICON_MAX_BYTES = 32 * 1024;
export const PLUGIN_ICONS_MAX_COUNT = 64;

export const PLUGIN_INTERACTION_MAX_TITLE_LENGTH = 160;
export const PLUGIN_INTERACTION_MAX_PAYLOAD_BYTES = 64 * 1024;
export const PLUGIN_INTERACTION_MAX_TIMEOUT_MS = 7 * 24 * 60 * 60 * 1000;

export function isPluginOwnedIconPath(path: string): boolean {
  return path.startsWith("./");
}

/** A plugin's own icon: "<pluginId>/<icon name>". */
export function parseNamespacedGlyph(glyph: string) {
  const [, pluginId, name] =
    /^([a-z0-9-]+)\/([a-z0-9][a-z0-9-]*)$/u.exec(glyph) ?? [];
  return pluginId && name ? { pluginId, name } : null;
}

export function isNamespacedGlyph(glyph: string): boolean {
  return parseNamespacedGlyph(glyph) !== null;
}

const utf8 = new TextEncoder();

export function jsonByteLength(value: unknown): number {
  return utf8.encode(JSON.stringify(value)).length;
}
