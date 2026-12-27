import {
  getPluginConfigurationRoutePath,
  getPluginPanelRoutePath,
} from "@cloudroom/client-core";
import type { AppCommandId } from "@cloudroom/domain";
import { fuzzyMatchText } from "@cloudroom/fuzzy-match";
import type { PluginThreadPanelOpenHandler } from "@/components/plugin/plugin-thread-panel-navigation";
import type { PluginSettingsEntry } from "@/components/settings/plugin-settings-entries";
import {
  getSettingsSectionRoutePath,
  type SettingsSectionId,
} from "@/components/settings/settings-sections";
import type {
  PluginCommandPaletteActionSlot,
  PluginNavPanelSlot,
} from "@/lib/plugins/slots";
import type { AppShortcutPresentation } from "@/lib/settings/shortcuts";
import { withLocalStorage } from "@/lib/settings/storage";
import { APP_COMMAND_GROUPS } from "./commands";

export interface PaletteAction {
  group: string;
  id: string;
  run: () => void;
  shortcut: AppShortcutPresentation | null;
  title: string;
}

export interface RankedPaletteAction {
  action: PaletteAction;
  /** Characters of the title to highlight. */
  positions: readonly number[];
}

const RESULT_LIMIT = 50;
const RECENTS_KEY = "room.palette.recents";
const RECENTS_LIMIT = 8;

const PALETTE_COMMANDS = APP_COMMAND_GROUPS.flatMap(({ commands, label }) =>
  commands
    .filter((command) => command.paletteVisible)
    .map((command) => ({ ...command, group: label })),
);

export const PALETTE_COMMAND_IDS: readonly AppCommandId[] =
  PALETTE_COMMANDS.map(({ command }) => command);

export function buildAppCommandActions(args: {
  dispatch: (command: AppCommandId, target: EventTarget | null) => void;
  isCommandAvailable: (
    command: AppCommandId,
    target: EventTarget | null,
  ) => boolean;
  shortcuts: ReadonlyMap<AppCommandId, AppShortcutPresentation>;
  target: EventTarget | null;
}): PaletteAction[] {
  return PALETTE_COMMANDS.filter(({ command }) =>
    args.isCommandAvailable(command, args.target),
  ).map(({ command, group, label }) => ({
    group,
    id: `app:${command}`,
    run: () => args.dispatch(command, args.target),
    shortcut: args.shortcuts.get(command) ?? null,
    title: label,
  }));
}

/** A plugin that throws only gets a warning: it must never break the palette. */
export function buildPluginPaletteActions(args: {
  openThreadPanel: PluginThreadPanelOpenHandler | null;
  projectId: string | null;
  slots: readonly PluginCommandPaletteActionSlot[];
  threadId: string | null;
}): PaletteAction[] {
  const { openThreadPanel, projectId, threadId } = args;
  return args.slots.flatMap((slot) => {
    const { id, pluginId } = slot;
    const warn = (problem: string) =>
      console.warn(
        `[plugin:${pluginId}] commandPaletteAction "${id}" ${problem}`,
      );
    const warnFailed = (error: unknown, step = "") =>
      warn(
        `${step}failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    const context: Parameters<typeof slot.run>[0] = {
      threadId,
      projectId,
      openPanel: (options) => {
        if (openThreadPanel) return openThreadPanel({ ...options, pluginId });
        warn("openPanel declined: no thread side panel on this surface");
        return false;
      },
    };
    try {
      if (slot.isAvailable && !slot.isAvailable(context)) return [];
    } catch (error) {
      warnFailed(error, "isAvailable ");
      return [];
    }
    return {
      group: "Plugins",
      id: `plugin:${pluginId}/${id}`,
      run: () => {
        try {
          Promise.resolve(slot.run(context)).catch(warnFailed);
        } catch (error) {
          warnFailed(error);
        }
      },
      shortcut: null,
      title: slot.title,
    };
  });
}

export function buildPluginPagePaletteActions({
  navigate,
  panels,
}: {
  navigate: (path: string) => void;
  panels: readonly PluginNavPanelSlot[];
}): PaletteAction[] {
  return panels.map(({ id, path, pluginId, title }) => ({
    group: "Plugin pages",
    id: `plugin-page:${pluginId}/${id}`,
    run: () => navigate(getPluginPanelRoutePath({ path, pluginId })),
    shortcut: null,
    title,
  }));
}

export function buildSettingsPaletteActions({
  navigate,
  pluginEntries,
  sections,
}: {
  navigate: (path: string) => void;
  pluginEntries: readonly PluginSettingsEntry[];
  sections: readonly { id: SettingsSectionId; label: string }[];
}): PaletteAction[] {
  const open = (group: string, id: string, label: string, path: string) => ({
    group,
    id: `settings:${id}`,
    run: () => navigate(path),
    shortcut: null,
    title: `${label} settings`,
  });
  return [
    ...sections.map(({ id, label }) =>
      open("Settings", id, label, getSettingsSectionRoutePath(id)),
    ),
    ...pluginEntries.map(({ id: pluginId, label }) =>
      open(
        "Plugin settings",
        `plugin:${pluginId}`,
        label,
        getPluginConfigurationRoutePath({ pluginId }),
      ),
    ),
  ];
}

/** Matches each word in order from the start of the title, or nothing at all. */
function highlight(title: string, query: string): number[] {
  const letters = title.toLowerCase();
  const positions = new Set<number>();
  for (const word of query.toLowerCase().split(/\s+/)) {
    let at = -1;
    for (const letter of word) {
      at = letters.indexOf(letter, at + 1);
      if (at === -1) return [];
      positions.add(at);
    }
  }
  return [...positions].sort((left, right) => left - right);
}

export function rankPaletteActions({
  actions,
  query,
  recentIds,
}: {
  actions: readonly PaletteAction[];
  query: string;
  recentIds: readonly string[];
}): RankedPaletteAction[] {
  const text = query.trim();
  const recency = new Map(recentIds.map((id, place) => [id, place]));
  const buildOrder = new Map(actions.map(({ id }, place) => [id, place]));
  const rank = ({ id }: PaletteAction) =>
    recency.get(id) ?? recentIds.length + (buildOrder.get(id) ?? 0);
  return fuzzyMatchText({
    items: actions,
    query: text,
    getText: (action) => action.title,
    getAliases: (action) => [action.group],
    limit: actions.length,
  })
    .sort(
      (left, right) =>
        right.score - left.score || rank(left.item) - rank(right.item),
    )
    .slice(0, RESULT_LIMIT)
    .map(({ item }) => ({
      action: item,
      positions: highlight(item.title, text),
    }));
}

export function readPaletteRecents(): string[] {
  return withLocalStorage((storage) => {
    const stored: unknown = JSON.parse(storage.getItem(RECENTS_KEY) ?? "[]");
    return Array.isArray(stored)
      ? stored.filter((id) => typeof id === "string").slice(0, RECENTS_LIMIT)
      : [];
  }, []);
}

export function recordPaletteRecent(
  recents: readonly string[],
  actionId: string,
): string[] {
  const next = [actionId, ...recents.filter((id) => id !== actionId)].slice(
    0,
    RECENTS_LIMIT,
  );
  withLocalStorage(
    (storage) => storage.setItem(RECENTS_KEY, JSON.stringify(next)),
    undefined,
  );
  return next;
}
