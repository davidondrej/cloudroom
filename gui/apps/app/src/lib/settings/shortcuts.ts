import {
  APP_COMMAND_IDS,
  applyAppKeybindingOverrides,
  areAppShortcutsEqual,
  isAppKeybindingAvailableForClient,
  isMacKeyboardPlatform,
  isTalkKey,
  matchesAppShortcut,
  normalizeAppShortcutInputKey,
  QUESTION_SELECT_APP_COMMAND_IDS,
  type AppCommandContext,
  type AppDefaultKeybindings,
  type AppKeybinding,
  type AppKeybindingOverrides,
  type AppShortcut,
  type AppShortcutInput,
  type KeyboardCommandId,
} from "@cloudroom/domain";

export interface AppShortcutPresentation {
  ariaKeyshortcuts: string;
  label: string;
}

const MAX_KEY_LENGTH = 32;
const UNUSABLE_KEYS = new Set(
  "Alt Control Meta OS Shift Dead Unidentified".split(" "),
);
const QUESTION_COMMANDS = new Set<string>(QUESTION_SELECT_APP_COMMAND_IDS);
const COMMAND_RANK = new Map<string, number>(
  APP_COMMAND_IDS.map((command, rank) => [command, rank]),
);

// Control, Alt, Shift, Meta: the order modifiers are shown in.
const MAC_NAMES = ["⌃", "⌥", "⇧", "⌘"];
const PC_NAMES = ["Ctrl", "Alt", "Shift", "Meta"];
const ARIA_NAMES = ["Control", "Alt", "Shift", "Meta"];

export const browserPlatform = (): string =>
  typeof navigator === "undefined" ? "" : navigator.platform;

export const isEditableKeyboardTarget = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.matches("input, textarea, select") ||
    target.closest('[contenteditable]:not([contenteditable="false"])') !==
      null);

export const matchesAppCommandContext = (
  { when }: AppKeybinding,
  context: AppCommandContext,
): boolean =>
  when.all.every((key) => context[key]) &&
  !when.none.some((key) => context[key]);

/** Which of Control, Alt, Shift and Meta are really pressed, once `mod` is resolved for the platform. */
function pressedModifiers(shortcut: AppShortcut, platform: string) {
  const isMac = isMacKeyboardPlatform(platform);
  return [
    shortcut.control || (shortcut.mod && !isMac),
    shortcut.alt,
    shortcut.shift,
    shortcut.meta || (shortcut.mod && isMac),
  ] as const;
}

function joinShortcut(
  shortcut: AppShortcut,
  platform: string,
  names: readonly string[],
  separator: string,
): string {
  const { key } = shortcut;
  const pressed = pressedModifiers(shortcut, platform);
  if (key === "ControlMeta") return `${names[0]}${separator}Win`;
  if (isTalkKey(key)) {
    const side = ["ControlRight", "AltRight", "ShiftRight", "MetaRight"];
    return `Right ${names[side.indexOf(key)]}`;
  }
  return [
    ...names.filter((_, i) => pressed[i]),
    key.length === 1 ? key.toUpperCase() : key,
  ].join(separator);
}

export const formatAppShortcut = (shortcut: AppShortcut, platform: string) =>
  isMacKeyboardPlatform(platform)
    ? joinShortcut(shortcut, platform, MAC_NAMES, " ")
    : joinShortcut(shortcut, platform, PC_NAMES, " + ");

export const formatAppShortcutAria = (
  shortcut: AppShortcut,
  platform: string,
) => joinShortcut(shortcut, platform, ARIA_NAMES, "+");

export const presentAppShortcut = (
  shortcut: AppShortcut,
  platform: string,
): AppShortcutPresentation => ({
  ariaKeyshortcuts: formatAppShortcutAria(shortcut, platform),
  label: formatAppShortcut(shortcut, platform),
});

export function appShortcutFromInput(
  input: AppShortcutInput,
  platform: string,
): AppShortcut | null {
  const key = normalizeAppShortcutInputKey(input);
  if (UNUSABLE_KEYS.has(input.key) || !key || key.length > MAX_KEY_LENGTH) {
    return null;
  }
  const isMac = isMacKeyboardPlatform(platform);
  return {
    key: key.length === 1 ? key.toLowerCase() : key,
    mod: isMac ? input.metaKey : input.ctrlKey,
    meta: !isMac && input.metaKey,
    control: isMac && input.ctrlKey,
    alt: input.altKey,
    shift: input.shiftKey,
  };
}

/** The modifier keys that are down, if the talk bar can use them alone. Linux can't see those over other apps. */
export function talkKeyFromInput(
  { code, ctrlKey, metaKey, altKey, shiftKey }: AppShortcutInput,
  platform: string,
): string | null {
  const isWindows = /^Win/.test(platform);
  if (isWindows && ctrlKey && metaKey)
    return altKey || shiftKey ? null : "ControlMeta";
  return (isWindows || isMacKeyboardPlatform(platform)) && isTalkKey(code)
    ? code
    : null;
}

export const talkKeyShortcut = (key: string): AppShortcut => ({
  key,
  mod: false,
  meta: false,
  control: false,
  alt: false,
  shift: false,
});

/** A bare typing key would make that letter impossible to type. Questions may use one: they answer with 1-9. */
export const canAssignAppShortcut = (
  command: KeyboardCommandId,
  { key, mod, meta, control, alt }: AppShortcut,
): boolean =>
  (command === "talkBar.open" && isTalkKey(key)) ||
  mod ||
  meta ||
  control ||
  alt ||
  /^F(?:[1-9]|1\d|2[0-4])$/u.test(key) ||
  QUESTION_COMMANDS.has(command);

/** `mod` counts as the key it stands for, so Mod+K and Control+K conflict on Windows. */
function shortcutsConflict(
  left: AppShortcut,
  right: AppShortcut,
  platform: string,
): boolean {
  const [ctrlKey, altKey, shiftKey, metaKey] = pressedModifiers(left, platform);
  return matchesAppShortcut(
    { key: left.key, code: "", ctrlKey, altKey, shiftKey, metaKey },
    right,
    isMacKeyboardPlatform(platform),
  );
}

function clientDefault(
  defaults: AppDefaultKeybindings,
  command: KeyboardCommandId,
  isDesktop: boolean,
  platform: string,
) {
  const client = { isDesktop, isMac: isMacKeyboardPlatform(platform) };
  return defaults.findLast(
    (binding) =>
      binding.command === command &&
      isAppKeybindingAvailableForClient(binding, client),
  );
}

export const isAppCommandAvailableForClient = (
  defaults: AppDefaultKeybindings,
  command: KeyboardCommandId,
  isDesktop: boolean,
  platform: string,
): boolean =>
  clientDefault(defaults, command, isDesktop, platform) !== undefined;

export function getCommandShortcut(
  defaults: AppDefaultKeybindings,
  overrides: AppKeybindingOverrides,
  command: KeyboardCommandId,
  isDesktop: boolean,
  platform: string,
): AppShortcut | null {
  const binding = clientDefault(defaults, command, isDesktop, platform);
  if (!binding) return null;
  const override = overrides.find((entry) => entry.command === command);
  return (override ?? binding).shortcut;
}

export const resetCommandShortcutOverride = (
  overrides: AppKeybindingOverrides,
  command: KeyboardCommandId,
): AppKeybindingOverrides =>
  overrides.filter((entry) => entry.command !== command);

export function setCommandShortcutOverride(
  defaults: AppDefaultKeybindings,
  overrides: AppKeybindingOverrides,
  command: KeyboardCommandId,
  shortcut: AppShortcut | null,
  isDesktop: boolean,
  platform: string,
): AppKeybindingOverrides {
  const original = getCommandShortcut(
    defaults,
    [],
    command,
    isDesktop,
    platform,
  );
  const next = new Map(
    overrides.map((entry) => [entry.command, entry.shortcut]),
  );
  if (shortcut && original && areAppShortcutsEqual(shortcut, original)) {
    next.delete(command);
  } else {
    next.set(command, shortcut);
  }
  const rank = (id: KeyboardCommandId) => COMMAND_RANK.get(id) ?? Infinity;
  return [...next]
    .map(([id, value]) => ({ command: id, shortcut: value }))
    .sort((left, right) =>
      rank(left.command) === rank(right.command)
        ? left.command.localeCompare(right.command)
        : rank(left.command) - rank(right.command),
    );
}

export function getShortcutConflicts(
  defaults: AppDefaultKeybindings,
  overrides: AppKeybindingOverrides,
  command: KeyboardCommandId,
  isDesktop: boolean,
  platform: string,
): KeyboardCommandId[] {
  const shortcut = getCommandShortcut(
    defaults,
    overrides,
    command,
    isDesktop,
    platform,
  );
  if (!shortcut) return [];
  const others = new Set(defaults.map((binding) => binding.command));
  others.delete(command);
  return [...others].filter((other) => {
    const used = getCommandShortcut(
      defaults,
      overrides,
      other,
      isDesktop,
      platform,
    );
    return used !== null && shortcutsConflict(shortcut, used, platform);
  });
}

/**
 * A plugin's default never takes a shortcut that something else uses. When two plugins want the same one, neither
 * gets it, so the result doesn't depend on load order. A shortcut the user set always stays.
 */
export function resolvePluginCommandDefaults(
  defaults: AppDefaultKeybindings,
  overrides: AppKeybindingOverrides,
  isDesktop: boolean,
  platform: string,
): {
  defaults: AppDefaultKeybindings;
  conflicts: ReadonlyMap<KeyboardCommandId, readonly KeyboardCommandId[]>;
} {
  const client = { isDesktop, isMac: isMacKeyboardPlatform(platform) };
  // Who really holds which shortcut after the user's changes. A command can hold several.
  const held = applyAppKeybindingOverrides(defaults, overrides).filter(
    (binding) => isAppKeybindingAvailableForClient(binding, client),
  );
  const conflicts = new Map<KeyboardCommandId, readonly KeyboardCommandId[]>();
  const chosen = new Set(overrides.map((entry) => entry.command));
  const resolved = defaults.map((binding) => {
    const { command, shortcut } = binding;
    if (!shortcut || !command.startsWith("plugin:") || chosen.has(command)) {
      return binding;
    }
    const holders = held.filter(
      (other) =>
        other.command !== command &&
        shortcutsConflict(shortcut, other.shortcut, platform),
    );
    if (holders.length === 0) return binding;
    conflicts.set(command, [...new Set(holders.map((other) => other.command))]);
    return { ...binding, shortcut: null };
  });
  return { conflicts, defaults: resolved };
}
