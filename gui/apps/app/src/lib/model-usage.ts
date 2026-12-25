import { atom } from "jotai";
import { atomWithStorage } from "jotai/utils";
import { createJsonLocalStorage } from "@/lib/settings/storage";

const REMEMBERED_PICKS = 30;
const MIN_PICKS_TO_MOVE_UP = 3;
/** How many of them the model picker lists on top. */
export const MAX_MOVED_UP = 3;

type ModelPicks = Record<string, string[]>;

/** The last models the user started a thread with by hand, per harness. Kept on this device only. */
export const modelPicksAtom = atomWithStorage<ModelPicks>(
  "room.promptbox.model-picks",
  {},
  createJsonLocalStorage<ModelPicks>(
    (value): value is ModelPicks =>
      typeof value === "object" &&
      value !== null &&
      Object.values(value).every(Array.isArray),
  ),
  { getOnInit: true },
);

export const recordModelPickAtom = atom(
  null,
  (get, set, providerId: string, model: string) => {
    const picks = get(modelPicksAtom);
    set(modelPicksAtom, {
      ...picks,
      [providerId]: [...(picks[providerId] ?? []), model].slice(-REMEMBERED_PICKS),
    });
  },
);

/** Models picked often lately: most used first, and a tie goes to the latest pick. */
export function mostUsedModels(picks: readonly string[] = []): string[] {
  const counts = new Map<string, number>();
  for (const model of [...picks].reverse()) counts.set(model, (counts.get(model) ?? 0) + 1);
  return [...counts]
    .filter(([, count]) => count >= MIN_PICKS_TO_MOVE_UP)
    .sort(([, a], [, b]) => b - a)
    .map(([model]) => model);
}
