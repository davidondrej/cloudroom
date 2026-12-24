import {
  defaultResolvedCodeTheme,
  type CodeThemePair,
  type JsonObject,
  type ResolvedCodeTheme,
} from "@cloudroom/domain";
import type { registerCustomTheme } from "@pierre/diffs";
import { useSyncExternalStore } from "react";

let committed = defaultResolvedCodeTheme;
let active = committed;
let activePair: CodeThemePair = { dark: active.dark, light: active.light };
const listeners = new Set<() => void>();
const registeredNames = new Set<string>();

/** FNV-1a over the file's JSON. */
function fingerprint(file: JsonObject): string {
  let hash = 0x811c9dc5;
  for (const char of JSON.stringify(file)) {
    hash = Math.imul(hash ^ (char.codePointAt(0) ?? 0), 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/** The highlighter keeps the first theme registered under a name, so changed content needs a new name. */
function withFingerprints(theme: ResolvedCodeTheme): ResolvedCodeTheme {
  const files: ResolvedCodeTheme["files"] = {};
  const names = new Map<string, string>();
  for (const [name, file] of Object.entries(theme.files)) {
    const unique = `${name}:${fingerprint(file)}`;
    names.set(name, unique);
    files[unique] = { ...file, name: unique };
  }
  return {
    dark: names.get(theme.dark) ?? theme.dark,
    light: names.get(theme.light) ?? theme.light,
    files,
  };
}

function activate(theme: ResolvedCodeTheme): void {
  const { dark, light } = theme;
  const { dataset } = document.documentElement;
  if (dataset.bbCodeThemeDark !== dark) dataset.bbCodeThemeDark = dark;
  if (dataset.bbCodeThemeLight !== light) dataset.bbCodeThemeLight = light;
  if (dark === activePair.dark && light === activePair.light) return;
  active = theme;
  activePair = { dark, light };
  for (const listener of listeners) listener();
}

export function applyResolvedCodeTheme(resolved: ResolvedCodeTheme): void {
  committed = withFingerprints(resolved);
  activate(committed);
}

export const previewResolvedCodeTheme = (resolved: ResolvedCodeTheme): void =>
  activate(withFingerprints(resolved));

export const clearResolvedCodeThemePreview = (): void => activate(committed);

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export const useResolvedCodeTheme = (): ResolvedCodeTheme =>
  useSyncExternalStore(subscribe, () => active);

export const useResolvedCodeThemePair = (): { dark: string; light: string } =>
  useSyncExternalStore(subscribe, () => activePair);

/** Gives the highlighter the active theme's files. The caller passes the function, so this file stays light. */
export function registerResolvedCodeThemeFiles(
  register: typeof registerCustomTheme,
): void {
  for (const [name, file] of Object.entries(active.files)) {
    if (registeredNames.has(name)) continue;
    registeredNames.add(name);
    register(name, async () => ({ ...file, name }));
  }
}
