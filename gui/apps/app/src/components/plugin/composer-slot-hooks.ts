import { useMemo, useSyncExternalStore } from "react";
import type { PluginComposerScope } from "@cloudroom/plugin-sdk";
import {
  resolveComposerActions,
  resolveComposerBanners,
  resolveComposerDraftObservers,
  resolveComposerEditorEffects,
  resolveComposerPlusMenuItems,
} from "@/lib/plugin-slot-resolvers";
import {
  EMPTY_PLUGIN_SLOT_SNAPSHOT,
  getPluginSlotSnapshot,
  subscribePluginSlots,
  type PluginComposerCustomizationSlot,
} from "@/lib/plugin-slots";

type ScopeKindOrNull = PluginComposerScope["kind"] | null;

const EMPTY_ARRAY: never[] = [];
const EMPTY_EDITOR_STATE = { effects: [], observers: [] };

function readComposerCustomizations(): readonly PluginComposerCustomizationSlot[] {
  return getPluginSlotSnapshot().composerCustomizations;
}

function readServerComposerCustomizations(): readonly PluginComposerCustomizationSlot[] {
  return EMPTY_PLUGIN_SLOT_SNAPSHOT.composerCustomizations;
}

function useComposerCustomizations() {
  return useSyncExternalStore(
    subscribePluginSlots,
    readComposerCustomizations,
    readServerComposerCustomizations,
  );
}

export function useResolvedComposerActions(scopeKind: ScopeKindOrNull) {
  const slots = useComposerCustomizations();
  return useMemo(
    () =>
      scopeKind === null
        ? EMPTY_ARRAY
        : resolveComposerActions(slots, scopeKind),
    [scopeKind, slots],
  );
}

export function useResolvedComposerBanners(scopeKind: ScopeKindOrNull) {
  const slots = useComposerCustomizations();
  return useMemo(
    () =>
      scopeKind === null
        ? EMPTY_ARRAY
        : resolveComposerBanners(slots, scopeKind),
    [scopeKind, slots],
  );
}

export function useResolvedComposerPlusMenuItems(scopeKind: ScopeKindOrNull) {
  const slots = useComposerCustomizations();
  return useMemo(
    () =>
      scopeKind === null
        ? EMPTY_ARRAY
        : resolveComposerPlusMenuItems(slots, scopeKind),
    [scopeKind, slots],
  );
}

export function useResolvedComposerEditor(scopeKind: ScopeKindOrNull) {
  const slots = useComposerCustomizations();
  return useMemo(
    () =>
      scopeKind === null
        ? EMPTY_EDITOR_STATE
        : {
            effects: resolveComposerEditorEffects(slots, scopeKind),
            observers: resolveComposerDraftObservers(slots, scopeKind),
          },
    [scopeKind, slots],
  );
}
