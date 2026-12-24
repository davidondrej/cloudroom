import { getDefaultStore, useAtomValue } from "jotai";
import { atomWithStorage } from "jotai/utils";
import { z } from "zod";
import { createJsonLocalStorage } from "@/lib/settings/storage";

export const PLUGIN_COMPOSER_ACTION_USAGE_STORAGE_KEY =
  "room.pluginComposerActionUsage.v1";
const MAX_PLUGINS = 128;
const MAX_COUNT = 1_000_000_000;

type Usage = Readonly<Record<string, number>>;
const usageSchema = z.record(
  z.string().min(1),
  z.int().nonnegative().max(MAX_COUNT),
);
const store = getDefaultStore();
const storage = createJsonLocalStorage(
  (value): value is Usage => usageSchema.safeParse(value).success,
);
/** Follows the other tabs while something shows it. */
const usageAtom = atomWithStorage<Usage>(
  PLUGIN_COMPOSER_ACTION_USAGE_STORAGE_KEY,
  {},
  storage,
  { getOnInit: true },
);

export function recordPluginComposerActionUse(pluginId: string): void {
  store.set(usageAtom, (usage) => {
    const count = Math.min((usage[pluginId] ?? 0) + 1, MAX_COUNT);
    const next = { ...usage, [pluginId]: count };
    if (Object.keys(next).length <= MAX_PLUGINS) return next;
    return Object.fromEntries(
      Object.entries(next)
        .sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
        .slice(0, MAX_PLUGINS),
    );
  });
}

export function usePluginComposerActionUsage(): Usage {
  return useAtomValue(usageAtom, { store });
}

/** Reads the saved counts again, like a fresh page. */
export function resetPluginComposerActionUsageForTest(): void {
  store.set(
    usageAtom,
    storage.getItem(PLUGIN_COMPOSER_ACTION_USAGE_STORAGE_KEY, {}),
  );
}
