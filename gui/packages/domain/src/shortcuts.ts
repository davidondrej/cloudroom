import { z } from "zod";
import { flag, nonEmpty, text } from "./shapes.js";

/** "pane.focus.1", "pane.focus.2", … */
const numbered = <Prefix extends string, Digits extends readonly number[]>(
  prefix: Prefix,
  digits: Digits,
) =>
  digits.map((digit) => `${prefix}.${digit}`) as unknown as {
    readonly [Index in keyof Digits]: `${Prefix}.${Digits[Index]}`;
  };
const ONE_TO_EIGHT = [1, 2, 3, 4, 5, 6, 7, 8] as const;
const ONE_TO_NINE = [...ONE_TO_EIGHT, 9] as const;

export const THREAD_JUMP_APP_COMMAND_IDS = numbered("thread.jump", ONE_TO_NINE);
export const QUESTION_SELECT_APP_COMMAND_IDS = numbered(
  "question.select",
  ONE_TO_NINE,
);
export const PANE_FOCUS_APP_COMMAND_IDS = numbered("pane.focus", ONE_TO_EIGHT);
export const APP_COMMAND_IDS = [
  "palette.open",
  "thread.new",
  "thread.search",
  "thread.rename",
  "thread.pin",
  "thread.archive",
  "thread.previous",
  "thread.next",
  "thread.oldestInProject",
  "thread.lastPinned",
  ...THREAD_JUMP_APP_COMMAND_IDS,
  "pane.focus.previous",
  "pane.focus.next",
  ...PANE_FOCUS_APP_COMMAND_IDS,
  "pane.maximize.toggle",
  "pane.close",
  "window.new",
  "talkBar.open",
  "app.back",
  "history.back",
  "history.forward",
  "settings.open",
  "settings.openServers",
  "settings.checkForUpdates",
  "sidebar.toggle",
  "panel.newTab",
  "panel.reopenClosedTab",
  "panel.close",
  "panel.toggle",
  "file.quickOpen",
  "diff.toggle",
  "terminal.open",
  "composer.focus",
  "composer.hardQueue",
  "modelPicker.toggle",
  "modelPicker.cycleModel",
  "modelPicker.cycleModelBackward",
  "modelPicker.cycleProvider",
  "modelPicker.cycleProviderBackward",
  "modelPicker.cycleReasoning",
  "modelPicker.cycleReasoningBackward",
  "browser.focusLocation",
  "browser.reload",
  "browser.find",
  "workspace.openPreferred",
  "logs.openServerDaemon",
  "notifications.open",
  ...QUESTION_SELECT_APP_COMMAND_IDS,
] as const;

export const appCommandIdSchema = z.enum(APP_COMMAND_IDS);
export type AppCommandId = z.infer<typeof appCommandIdSchema>;

export const pluginCommandIdSchema = z
  .templateLiteral(["plugin:", text, "/", text])
  .refine(
    (id) =>
      id.length <= 256 &&
      /^plugin:[a-z0-9][a-z0-9-]*\/[A-Za-z0-9_-]+$/u.test(id),
    "Invalid plugin command ID",
  );

export function pluginCommandId(pluginId: string, commandId: string) {
  return pluginCommandIdSchema.parse(`plugin:${pluginId}/${commandId}`);
}

export const keyboardCommandIdSchema = z.union([
  appCommandIdSchema,
  pluginCommandIdSchema,
]);
export type KeyboardCommandId = z.infer<typeof keyboardCommandIdSchema>;

const contextKey = z.enum([
  "mainSurface",
  "modalOpen",
  "editableFocus",
  "terminalFocus",
  "browserFocus",
  "modelPickerOpen",
  "questionOpen",
  "promptAvailable",
  "splitActive",
  "webSurface",
  "macPlatform",
]);
export type AppCommandContextKey = z.infer<typeof contextKey>;
export type AppCommandContext = Record<AppCommandContextKey, boolean>;

/** `mod` is Meta on a Mac and Control elsewhere. */
export const appShortcutSchema = z.strictObject({
  key: nonEmpty.max(32),
  mod: flag,
  meta: flag,
  control: flag,
  alt: flag,
  shift: flag,
});
export type AppShortcut = z.infer<typeof appShortcutSchema>;

/** Modifier keys that open the talk bar on their own, by their `KeyboardEvent.code`. Windows only: `ControlMeta`, which
 *  is Ctrl and Win held together, or a double-tap of Ctrl. */
export const TALK_KEYS = [
  "ControlMeta",
  "MetaRight",
  "ControlRight",
  "AltRight",
  "ShiftRight",
] as const;
export const isTalkKey = (key: string): boolean =>
  (TALK_KEYS as readonly string[]).includes(key);

/** The fields of a browser's KeyboardEvent. */
export const appShortcutInputSchema = z.strictObject({
  altKey: flag,
  code: text.max(64),
  ctrlKey: flag,
  key: text.max(64),
  metaKey: flag,
  shiftKey: flag,
});
export type AppShortcutInput = z.infer<typeof appShortcutInputSchema>;

export const appKeybindingSchema = z.strictObject({
  command: keyboardCommandIdSchema,
  desktopOnly: flag,
  shortcut: appShortcutSchema,
  when: z.strictObject({ all: z.array(contextKey), none: z.array(contextKey) }),
});
export type AppKeybinding = z.infer<typeof appKeybindingSchema>;

export const appKeybindingsSchema = z.array(appKeybindingSchema).max(256);
export type AppKeybindings = z.infer<typeof appKeybindingsSchema>;

export const appDefaultKeybindingsSchema = z
  .array(appKeybindingSchema.extend({ shortcut: appShortcutSchema.nullable() }))
  .max(256);
export type AppDefaultKeybindings = z.infer<typeof appDefaultKeybindingsSchema>;
export type AppDefaultKeybinding = AppDefaultKeybindings[number];

export const appKeybindingOverridesSchema = z
  .array(
    z.strictObject({
      command: keyboardCommandIdSchema,
      shortcut: appShortcutSchema.nullable(),
    }),
  )
  .max(1024)
  .superRefine((overrides, context) => {
    const commands = overrides.map(({ command }) => command);
    commands.forEach((command, index) => {
      if (commands.indexOf(command) === index) return;
      context.addIssue({
        code: "custom",
        path: [index, "command"],
        message: `Duplicate override for ${command}`,
      });
    });
  });
export type AppKeybindingOverrides = z.infer<
  typeof appKeybindingOverridesSchema
>;

// The US layout, position by position.
const SHIFTED_KEYS = '~!@#$%^&*()_+{}|:"<>?';
const BASE_KEYS = "`1234567890-=[]\\;',./";

export function normalizeAppShortcutInputKey(input: AppShortcutInput): string {
  const { altKey, code, key, shiftKey } = input;
  if (key === " " || key === "Spacebar") return "Space";
  // macOS types symbols while Alt is held, so read the physical key.
  if (altKey && !/^[a-z0-9]$/iu.test(key)) {
    const physicalKey = /^(?:Key([A-Z])|Digit([0-9]))$/u.exec(code);
    if (physicalKey) return (physicalKey[1] ?? physicalKey[2]!).toLowerCase();
  }
  const shiftedIndex = key.length === 1 ? SHIFTED_KEYS.indexOf(key) : -1;
  return shiftKey && shiftedIndex >= 0 ? BASE_KEYS.charAt(shiftedIndex) : key;
}

export function isMacKeyboardPlatform(platform: string): boolean {
  return /Mac|iPhone|iPad|iPod/.test(platform);
}

const isSameKey = (left: string, right: string) =>
  left.toLowerCase() === right.toLowerCase();

export function matchesAppShortcut(
  input: AppShortcutInput,
  shortcut: AppShortcut,
  useMetaForMod: boolean,
): boolean {
  const { mod, meta, control, alt, shift, key } = shortcut;
  return (
    input.metaKey === (meta || (mod && useMetaForMod)) &&
    input.ctrlKey === (control || (mod && !useMetaForMod)) &&
    input.altKey === alt &&
    input.shiftKey === shift &&
    isSameKey(normalizeAppShortcutInputKey(input), key)
  );
}

export function areAppShortcutsEqual(
  left: AppShortcut,
  right: AppShortcut,
): boolean {
  return (
    isSameKey(left.key, right.key) &&
    (["mod", "meta", "control", "alt", "shift"] as const).every(
      (modifier) => left[modifier] === right[modifier],
    )
  );
}

/** Judges only what never changes for a client: its surface and platform. */
export function isAppKeybindingAvailableForClient(
  { desktopOnly, when }: AppKeybinding | AppDefaultKeybinding,
  { isDesktop, isMac }: { isDesktop: boolean; isMac: boolean },
): boolean {
  if (desktopOnly && !isDesktop) return false;
  const client: Partial<AppCommandContext> = {
    webSurface: !isDesktop,
    macPlatform: isMac,
  };
  return (
    when.all.every((key) => client[key] !== false) &&
    when.none.every((key) => client[key] !== true)
  );
}

/** A user's override wins, also over another command's default shortcut. */
export function applyAppKeybindingOverrides(
  bindings: AppDefaultKeybindings,
  overrides: AppKeybindingOverrides,
): AppKeybindings {
  const isTaken = (wanted: AppShortcut) =>
    overrides.some(
      ({ shortcut }) => shortcut && areAppShortcutsEqual(shortcut, wanted),
    );
  return bindings.flatMap((binding) => {
    const own = overrides.find(({ command }) => command === binding.command);
    const { shortcut } = own ?? binding;
    const applies = shortcut && (own || !isTaken(shortcut));
    return applies ? { ...binding, shortcut } : [];
  });
}
