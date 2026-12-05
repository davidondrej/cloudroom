import { getDefaultStore, useAtom } from "jotai";
import { atomWithStorage } from "jotai/utils";
import { createLocalStorageEnumStorage } from "@/lib/browser-storage";

export const ANIMATION_FRAME_RATE_OPTIONS = [
  { value: "native", label: "Native (60+ fps)" },
  { value: "balanced", label: "Balanced (20 fps)" },
  { value: "low", label: "Low CPU (12 fps)" },
] as const;

export type AnimationFrameRate =
  (typeof ANIMATION_FRAME_RATE_OPTIONS)[number]["value"];

const animationFrameRateAtom = atomWithStorage<AnimationFrameRate>(
  "cloudroom.animationFrameRate",
  "native",
  createLocalStorageEnumStorage<AnimationFrameRate>(
    (value): value is AnimationFrameRate =>
      ANIMATION_FRAME_RATE_OPTIONS.some((option) => option.value === value),
  ),
  { getOnInit: true },
);

export function getAnimationFrameRate(): AnimationFrameRate {
  return getDefaultStore().get(animationFrameRateAtom);
}

export function subscribeAnimationFrameRate(
  listener: () => void,
): () => void {
  return getDefaultStore().sub(animationFrameRateAtom, listener);
}

export function useAnimationFrameRate() {
  return useAtom(animationFrameRateAtom);
}
