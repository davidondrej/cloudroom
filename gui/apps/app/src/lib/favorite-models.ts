import { useAtom } from "jotai";
import { useCallback } from "react";
import { createSyncedPreferenceAtom } from "@/lib/ui-preferences/synced-preference-atom";

const EMPTY: readonly string[] = [];

export const favoriteModelsAtom = createSyncedPreferenceAtom(
  "defaults.favoriteModels",
);

/** Starred models for one harness, synced per account. */
export function useFavoriteModels(providerId: string) {
  const [all, setAll] = useAtom(favoriteModelsAtom);
  const favorites = all[providerId] ?? EMPTY;
  const toggle = useCallback(
    (model: string) =>
      setAll((current) => {
        const list = current[providerId] ?? [];
        const next = list.includes(model)
          ? list.filter((id) => id !== model)
          : [...list, model];
        const { [providerId]: _removed, ...rest } = current;
        return next.length > 0 ? { ...rest, [providerId]: next } : rest;
      }),
    [providerId, setAll],
  );
  return { favorites, toggle };
}
