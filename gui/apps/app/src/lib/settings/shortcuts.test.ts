import type { AppDefaultKeybinding, AppShortcut, KeyboardCommandId } from "@cloudroom/domain";
import { expect, it } from "vitest";
import { getShortcutConflicts, resolvePluginCommandDefaults, setCommandShortcutOverride } from "./shortcuts";

const press = (key: string, held: Partial<AppShortcut> = { mod: true }): AppShortcut =>
  ({ key, mod: false, meta: false, control: false, alt: false, shift: false, ...held });
const bind = (command: KeyboardCommandId, shortcut: AppShortcut): AppDefaultKeybinding =>
  ({ command, shortcut, desktopOnly: false, when: { all: [], none: [] } });

const defaults = [bind("thread.new", press("n")), bind("sidebar.toggle", press("b"))];

it("treats Mod as Control on Windows and as Command on a Mac", () => {
  const overrides = [{ command: "sidebar.toggle" as const, shortcut: press("N", { control: true }) }];
  const conflicts = (platform: string) => getShortcutConflicts(defaults, overrides, "thread.new", true, platform);
  expect(conflicts("Win32")).toEqual(["sidebar.toggle"]);
  expect(conflicts("MacIntel")).toEqual([]);
});

it("saves a cleared shortcut, and forgets it when the default comes back", () => {
  const set = (shortcut: AppShortcut | null) =>
    setCommandShortcutOverride(defaults, [], "thread.new", shortcut, true, "MacIntel");
  expect(set(null)).toEqual([{ command: "thread.new", shortcut: null }]);
  expect(set(press("n"))).toEqual([]);
});

it("protects every default of a command that has several, and names who holds it", () => {
  const all = [bind("thread.search", press("f")), bind("thread.search", press("k")), bind("plugin:a/find", press("f"))];
  const { conflicts } = resolvePluginCommandDefaults(all, [], true, "MacIntel");
  expect([...conflicts]).toEqual([["plugin:a/find", ["thread.search"]]]);
});

it("gives a plugin no shortcut that the app or another plugin wants, until the user picks one", () => {
  const all = [...defaults, bind("plugin:a/new", press("n")), bind("plugin:b/x", press("j")), bind("plugin:c/x", press("j"))];
  const active = (overrides: { command: KeyboardCommandId; shortcut: AppShortcut | null }[]) =>
    resolvePluginCommandDefaults(all, overrides, true, "MacIntel")
      .defaults.filter((binding) => binding.shortcut).map((binding) => binding.command);
  expect(active([])).toEqual(["thread.new", "sidebar.toggle"]);
  expect(active([{ command: "plugin:c/x", shortcut: null }])).toContain("plugin:b/x");
});
