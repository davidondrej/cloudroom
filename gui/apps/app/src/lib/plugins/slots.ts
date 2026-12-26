import { useSyncExternalStore } from "react";
import {
  adaptSidebarFooterAction,
  getCollectedSidebarFooterItems,
  type CollectedPluginAppRegistrations,
  type CollectedPluginCommandRegistration,
  type CollectedSidebarFooterItem,
} from "@cloudroom/plugin-sdk/internal/plugin-app-collector";
import { setAppIcons } from "@cloudroom/shared-ui/icon-registry";

type Collected = Omit<CollectedPluginAppRegistrations, "contentScripts">;
type Lists = {
  [K in keyof Collected]: readonly Collected[K][number][] | undefined;
};
/** The kinds plugins had from the start. Newer ones may be missing. */
type BaseKind =
  | "fileOpeners"
  | "homepageSections"
  | "messageDirectives"
  | "navPanels"
  | "settingsSections"
  | "sidebarFooterActions"
  | "threadPanelActions";
export type PluginRegistrationSet = {
  readonly [K in BaseKind]: readonly Collected[K][number][];
} & Partial<Omit<Lists, BaseKind>>;

type Slot<Registration> = Registration & {
  pluginId: string;
  generation: number;
};
type ReshapedKind =
  | "commandPaletteActions"
  | "experimentalSidebarFooterItems"
  | "sidebarFooterActions";
type Command<Target> = Extract<
  CollectedPluginCommandRegistration,
  { target: Target }
>;
export type PluginSlotSnapshot = {
  readonly [K in Exclude<keyof Collected, ReshapedKind>]: readonly Slot<
    Collected[K][number]
  >[];
} & {
  readonly commandPaletteActions: readonly Slot<Command<"app">>[];
  readonly composerCommands: readonly Slot<Command<"composer">>[];
  readonly sidebarFooterItems: readonly Slot<CollectedSidebarFooterItem>[];
};
type Kind = keyof PluginSlotSnapshot;
type SlotOf<K extends Kind> = PluginSlotSnapshot[K][number];
type Entries = Record<Kind, readonly Slot<object>[]>;

export type ExperimentalAppOverlaySlot = SlotOf<"appOverlays">;
export type ExperimentalSidebarNavigationSlot =
  SlotOf<"experimentalSidebarNavigations">;
export type PluginCodeFenceRendererSlot = SlotOf<"codeFenceRenderers">;
export type PluginCommandPaletteActionSlot = SlotOf<"commandPaletteActions">;
export type PluginComposerCommandSlot = SlotOf<"composerCommands">;
export type PluginComposerCustomizationSlot = SlotOf<"composerCustomizations">;
export type PluginDiffRendererSlot = SlotOf<"diffRenderers">;
export type PluginFileOpenerSlot = SlotOf<"fileOpeners">;
export type PluginHomepageSectionSlot = SlotOf<"homepageSections">;
export type PluginMachineProviderInputsSlot = SlotOf<"machineProviderInputs">;
export type PluginMessageActionSlot = SlotOf<"messageActions">;
export type PluginMessageDirectiveSlot = SlotOf<"messageDirectives">;
export type PluginNavPanelSlot = SlotOf<"navPanels">;
export type PluginNewThreadPanelActionSlot = SlotOf<"newThreadPanelActions">;
export type PluginPendingInteractionSlot = SlotOf<"pendingInteractions">;
export type PluginSettingsSectionSlot = SlotOf<"settingsSections">;
export type PluginSidebarFooterItemSlot = SlotOf<"sidebarFooterItems">;
export type PluginSourceCodeRendererSlot = SlotOf<"sourceCodeRenderers">;
export type PluginThreadActionSlot = SlotOf<"threadActions">;
export type PluginThreadListSlot = SlotOf<"threadLists">;
export type PluginThreadPanelActionSlot = SlotOf<"threadPanelActions">;
export type PluginTimelineRendererSlot = SlotOf<"timelineRenderers">;

export const EMPTY_PLUGIN_SLOT_SNAPSHOT: PluginSlotSnapshot = {
  homepageSections: [],
  settingsSections: [],
  appOverlays: [],
  navPanels: [],
  threadPanelActions: [],
  newThreadPanelActions: [],
  composerCustomizations: [],
  pendingInteractions: [],
  sidebarFooterItems: [],
  experimentalSidebarNavigations: [],
  threadLists: [],
  threadActions: [],
  threadHeaderActions: [],
  projectActions: [],
  browserToolbarActions: [],
  fileOpeners: [],
  sourceCodeRenderers: [],
  diffRenderers: [],
  codeFenceRenderers: [],
  messageDirectives: [],
  messageActions: [],
  commandPaletteActions: [],
  composerCommands: [],
  providerIcons: [],
  icons: [],
  timelineRenderers: [],
  environmentProviderInputs: [],
  machineProviderInputs: [],
};
const KINDS = Object.keys(EMPTY_PLUGIN_SLOT_SNAPSHOT) as Kind[];

const entriesByPlugin = new Map<string, Entries>();
const generations = new Map<string, number>();
const listeners = new Set<() => void>();
const openBatches = new Map<symbol, number>();
let snapshot = EMPTY_PLUGIN_SLOT_SNAPSHOT;
/** The lists have to be merged again before anybody reads them. */
let stale = false;
/** What the listeners heard of last. */
let announced = snapshot;
let holdTimer: ReturnType<typeof setTimeout> | undefined;
let warnedClashes = new WeakSet<object>();

function perKind(list: (kind: Kind) => readonly Slot<object>[]): Entries {
  const entries: Entries = { ...EMPTY_PLUGIN_SLOT_SNAPSHOT };
  for (const kind of KINDS) entries[kind] = list(kind);
  return entries;
}

/** Entries are made once per set, never per read: React compares them by identity. */
function toEntries(pluginId: string, set: PluginRegistrationSet): Entries {
  const lists: Partial<Record<Kind, readonly object[]>> = {
    ...set,
    commandPaletteActions: set.commandPaletteActions?.filter(
      (action) => action.target === "app",
    ),
    composerCommands: set.commandPaletteActions?.filter(
      (action) => action.target === "composer",
    ),
    sidebarFooterItems: getCollectedSidebarFooterItems(set) ?? [
      ...set.sidebarFooterActions.map(adaptSidebarFooterAction),
      ...(set.experimentalSidebarFooterItems ?? []).map((item) => ({
        ...item,
        source: "experimental_sidebarFooter",
      })),
    ],
    timelineRenderers: set.timelineRenderers?.filter(({ kind }) => {
      const own = kind === "tool" || kind.startsWith(`${pluginId}/`);
      if (!own) {
        console.warn(
          `plugin ${pluginId}: timeline renderer for "${kind}" ignored — a plugin renders only its own extension kinds ("${pluginId}/<name>") and "tool"`,
        );
      }
      return own;
    }),
  };
  const generation = (generations.get(pluginId) ?? 0) + 1;
  generations.set(pluginId, generation);
  return perKind((kind) =>
    (lists[kind] ?? []).map((item) => ({ ...item, pluginId, generation })),
  );
}

/** The first plugin by id wins. A loser is reported once per registration. */
function firstPerKey<Entry extends Slot<object>>(
  entries: readonly Entry[],
  keyOf: (entry: Entry) => string,
  describe: (loser: Entry, winner: Entry) => string,
): Entry[] {
  const winners = new Map<string, Entry>();
  for (const entry of entries) {
    const winner = winners.get(keyOf(entry));
    if (winner === undefined) {
      winners.set(keyOf(entry), entry);
    } else if (!warnedClashes.has(entry)) {
      warnedClashes.add(entry);
      console.warn(`plugin ${entry.pluginId}: ${describe(entry, winner)}`);
    }
  }
  return [...winners.values()];
}

function merge(): void {
  if (!stale) return;
  stale = false;
  const plugins = [...entriesByPlugin.keys()]
    .sort()
    .flatMap((id) => entriesByPlugin.get(id) ?? []);
  const merged = perKind((kind) =>
    plugins.flatMap((entries) => entries[kind]),
  ) as PluginSlotSnapshot;
  const next: Entries = {
    ...merged,
    providerIcons: firstPerKey(
      merged.providerIcons,
      (slot) => `${slot.providerKind}:${slot.providerId}`,
      (slot, winner) =>
        `provider icon for "${slot.providerId}" ignored — already registered by plugin ${winner.pluginId}`,
    ),
    icons: firstPerKey(
      merged.icons,
      (icon) => icon.name,
      (icon, winner) =>
        `icon "${icon.name}" ignored; already registered by plugin ${winner.pluginId}`,
    ),
  };
  let same = true;
  for (const kind of KINDS) {
    const before = snapshot[kind];
    const after = next[kind];
    if (
      before.length === after.length &&
      after.every((entry, index) => entry === before[index])
    ) {
      next[kind] = before;
    } else {
      same = false;
    }
  }
  if (!same) snapshot = next as PluginSlotSnapshot;
}

function refresh(): void {
  stale = true;
  if (openBatches.size === 0) announce();
  else holdTimer ??= setTimeout(announce, Math.min(...openBatches.values()));
}

function announce(): void {
  clearTimeout(holdTimer);
  holdTimer = undefined;
  merge();
  if (announced === snapshot) return;
  if (announced.icons !== snapshot.icons) {
    setAppIcons(
      new Map(
        snapshot.icons.map(({ component, generation, name, pluginId }) => [
          name,
          { component, key: `${pluginId}:${generation}:${name}` },
        ]),
      ),
    );
  }
  announced = snapshot;
  for (const listener of [...listeners]) listener();
}

/** Shows the changes of several plugins together, but never holds them longer than `maxHoldMs`. */
export function beginPluginSlotBatch({
  maxHoldMs,
}: {
  maxHoldMs: number;
}): () => void {
  const batch = Symbol("plugin-slot-batch");
  openBatches.set(batch, maxHoldMs);
  return () => {
    if (openBatches.delete(batch) && openBatches.size === 0) announce();
  };
}

export function setPluginSlotRegistrations(
  pluginId: string,
  registrations: PluginRegistrationSet,
): void {
  entriesByPlugin.set(pluginId, toEntries(pluginId, registrations));
  refresh();
}

export function removePluginSlotRegistrations(pluginId: string): void {
  if (entriesByPlugin.delete(pluginId)) refresh();
}

export function subscribePluginSlots(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getPluginSlotSnapshot(): PluginSlotSnapshot {
  merge();
  return snapshot;
}

export function usePluginSlots(): PluginSlotSnapshot {
  return useSyncExternalStore(
    subscribePluginSlots,
    getPluginSlotSnapshot,
    () => EMPTY_PLUGIN_SLOT_SNAPSHOT,
  );
}

export function getPluginHomepageSectionAnchor(
  pluginId: string,
  sectionId: string,
): string {
  return `plugin-homepage:${pluginId}:${sectionId}`;
}

export function resetPluginSlotStoreForTest(): void {
  entriesByPlugin.clear();
  openBatches.clear();
  warnedClashes = new WeakSet();
  generations.clear();
  refresh();
}
