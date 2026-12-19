import { useAtomValue } from "jotai";
import {
  createReplacementPreferenceAtom,
  resolvePreferredReplacement,
} from "@/lib/plugin-replacement-preference";
import type { ResolvedReplacement } from "@/lib/plugin-slot-resolvers";
import {
  usePluginSlots,
  type PluginDiffRendererSlot,
  type PluginSourceCodeRendererSlot,
} from "@/lib/plugin-slots";

// Persisted user preference keys; keep stable so device renderer selections survive updates.
const SOURCE_CODE_PREFERENCE_KEY = "room.appearance.sourceCodeRenderer";
const DIFF_PREFERENCE_KEY = "room.appearance.diffRenderer";

export const sourceCodeRendererProviderAtom = createReplacementPreferenceAtom(
  SOURCE_CODE_PREFERENCE_KEY,
);

export const diffRendererProviderAtom =
  createReplacementPreferenceAtom(DIFF_PREFERENCE_KEY);

export function useSourceCodeRendererReplacement(): ResolvedReplacement<PluginSourceCodeRendererSlot> {
  const slots = usePluginSlots().sourceCodeRenderers;
  const selected = useAtomValue(sourceCodeRendererProviderAtom);
  return resolvePreferredReplacement(slots, selected);
}

export function useDiffRendererReplacement(): ResolvedReplacement<PluginDiffRendererSlot> {
  const slots = usePluginSlots().diffRenderers;
  const selected = useAtomValue(diffRendererProviderAtom);
  return resolvePreferredReplacement(slots, selected);
}
