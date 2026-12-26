import { useMemo, useSyncExternalStore } from "react";
import type { PluginComposerScope } from "@cloudroom/plugin-sdk";
import {
  resolveComposerActions,
  resolveComposerBanners,
  resolveComposerDraftObservers,
  resolveComposerEditorEffects,
  resolveComposerPlusMenuItems,
  resolveComposerPopups,
  resolveComposerSendMenuItems,
} from "@/lib/plugins/resolvers";
import {
  EMPTY_PLUGIN_SLOT_SNAPSHOT,
  getPluginSlotSnapshot,
  subscribePluginSlots,
  type PluginComposerCustomizationSlot,
} from "@/lib/plugins/slots";

type ScopeKind = PluginComposerScope["kind"];

/** What plugins add to one kind of composer. Null: this composer shows nothing of theirs. */
function createContributionHook<Contributions>(
  resolve: (
    slots: readonly PluginComposerCustomizationSlot[],
    scopeKind: ScopeKind,
  ) => Contributions,
) {
  const nothing = resolve([], "thread");
  return function useContributions(scopeKind: ScopeKind | null): Contributions {
    const slots = useSyncExternalStore(
      subscribePluginSlots,
      () => getPluginSlotSnapshot().composerCustomizations,
      () => EMPTY_PLUGIN_SLOT_SNAPSHOT.composerCustomizations,
    );
    return useMemo(
      () => (scopeKind === null ? nothing : resolve(slots, scopeKind)),
      [scopeKind, slots],
    );
  };
}

export const useResolvedComposerActions = createContributionHook(
  resolveComposerActions,
);
export const useResolvedComposerBanners = createContributionHook(
  resolveComposerBanners,
);
export const useResolvedComposerPlusMenuItems = createContributionHook(
  resolveComposerPlusMenuItems,
);
export const useResolvedComposerSendMenuItems = createContributionHook(
  resolveComposerSendMenuItems,
);
export const useResolvedComposerPopups = createContributionHook(
  resolveComposerPopups,
);
export const useResolvedComposerEditor = createContributionHook(
  (slots, scopeKind) => ({
    effects: resolveComposerEditorEffects(slots, scopeKind),
    observers: resolveComposerDraftObservers(slots, scopeKind),
  }),
);
