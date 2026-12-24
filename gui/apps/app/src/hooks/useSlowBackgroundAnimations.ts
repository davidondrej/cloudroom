import { getDefaultStore, useAtom } from "jotai";
import { atomWithStorage } from "jotai/utils";
import { booleanLocalStorage } from "@/lib/settings/storage";

// Keep animations smooth when Cloudroom is unfocused by default (ADR 20261128-224732).
// Users on lower-powered devices can opt in to throttle unfocused animations.
const slowBackgroundAnimationsAtom = atomWithStorage(
  "cloudroom.slowBackgroundAnimations",
  false,
  booleanLocalStorage,
  { getOnInit: true },
);

export function getSlowBackgroundAnimations(): boolean {
  return getDefaultStore().get(slowBackgroundAnimationsAtom);
}

export function subscribeSlowBackgroundAnimations(
  listener: () => void,
): () => void {
  return getDefaultStore().sub(slowBackgroundAnimationsAtom, listener);
}

export function useSlowBackgroundAnimations() {
  return useAtom(slowBackgroundAnimationsAtom);
}
