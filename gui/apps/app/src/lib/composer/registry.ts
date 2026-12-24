// How other parts of the app reach a composer by its storage key: focus it, or paint its text.
import type { PluginComposerTextEffect } from "@cloudroom/plugin-sdk/app";
import { useSyncExternalStore } from "react";

type Listener = () => void;

function createKeyedListeners() {
  const listenersByKey = new Map<string, Set<Listener>>();
  return {
    subscribe(key: string | null, listener: Listener): () => void {
      if (key === null) return () => {};
      const listeners = listenersByKey.get(key) ?? new Set();
      listenersByKey.set(key, listeners.add(listener));
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && listenersByKey.get(key) === listeners) {
          listenersByKey.delete(key);
        }
      };
    },
    notify(key: string): void {
      for (const listener of [...(listenersByKey.get(key) ?? [])]) listener();
    },
  };
}

const focusRequests = createKeyedListeners();
export const subscribeComposerFocusRequests = focusRequests.subscribe;

export function requestComposerFocus(storageKey: string | null): void {
  if (storageKey !== null) focusRequests.notify(storageKey);
}

export interface ComposerTextEffectSource {
  pluginId: string;
  effect: PluginComposerTextEffect;
  order: number;
}

const effectChanges = createKeyedListeners();
const effectsByKey = new Map<string, Map<unknown, ComposerTextEffectSource>>();
/** Sorted copies. React needs the same array until something changes. */
const effectSnapshots = new Map<string, readonly ComposerTextEffectSource[]>();
const NO_EFFECTS: readonly ComposerTextEffectSource[] = [];
let nextEffectOrder = 0;

export const getComposerTextEffects = (
  storageKey: string | null,
): readonly ComposerTextEffectSource[] =>
  (storageKey !== null && effectSnapshots.get(storageKey)) || NO_EFFECTS;

/** One effect per owner; a plugin that needs several passes its own owners. Null removes it. */
export function setComposerTextEffect(
  storageKey: string | null,
  pluginId: string,
  effect: PluginComposerTextEffect | null,
  owner: string | object = pluginId,
  ownerOrder?: number,
): void {
  if (storageKey === null) return;
  const effects =
    effectsByKey.get(storageKey) ??
    new Map<unknown, ComposerTextEffectSource>();
  const current = effects.get(owner);
  if (effect === null) {
    if (!effects.delete(owner)) return;
  } else {
    if (current?.effect === effect && current.pluginId === pluginId) return;
    const order = current?.order ?? ownerOrder ?? nextEffectOrder++;
    effects.set(owner, { pluginId, effect, order });
  }
  if (effects.size > 0) {
    effectsByKey.set(storageKey, effects);
    const sorted = [...effects.values()].sort(
      (left, right) =>
        left.pluginId.localeCompare(right.pluginId) || left.order - right.order,
    );
    effectSnapshots.set(storageKey, sorted);
  } else {
    effectsByKey.delete(storageKey);
    effectSnapshots.delete(storageKey);
  }
  effectChanges.notify(storageKey);
}

export const useComposerTextEffects = (
  storageKey: string | null,
): readonly ComposerTextEffectSource[] =>
  useSyncExternalStore(
    (listener) => effectChanges.subscribe(storageKey, listener),
    () => getComposerTextEffects(storageKey),
  );
