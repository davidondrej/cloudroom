/**
 * Steps infinite CSS animations on a shared low-frequency clock.
 *
 * Chromium's compositor wakes CVDisplayLink and submits frames at full display
 * refresh (60–120 Hz) for any running CSS `@keyframes` animation, even when
 * `animation-timing-function: steps(...)` produces identical output between
 * steps. Pausing infinite `CSSAnimation`s via Web Animations and advancing
 * `currentTime` only when an animation's actual visual step changes cuts both
 * GPU presents and main-thread style recalculations while leaving finite UI
 * transitions at native refresh rate.
 */

export type SteppedAnimationMode = "native" | "balanced" | "low";

interface CadenceProfile {
  focusedMinStepMs: number;
  focusedSlowSmoothStepMs: number;
  coalesceWindowMs: number;
}

const CADENCE_PROFILES: Record<Exclude<SteppedAnimationMode, "native">, CadenceProfile> = {
  balanced: {
    focusedMinStepMs: 50, // 20 fps ceiling when focused
    focusedSlowSmoothStepMs: 67, // ~15 fps for slow smooth pulses (>=1.5s)
    coalesceWindowMs: 16,
  },
  low: {
    focusedMinStepMs: 83, // ~12 fps ceiling when focused
    focusedSlowSmoothStepMs: 100, // 10 fps for slow smooth pulses (>=1.5s)
    coalesceWindowMs: 25,
  },
};

const BLURRED_MIN_STEP_MS = 250; // 4 fps ceiling when blurred (ADR 20261128-224732)
const SLOW_SMOOTH_DURATION_MS = 1500;

const CSS_PAUSE_ATTRIBUTES = [
  "inert",
  "aria-hidden",
  "data-offscreen",
  "data-paused",
  "data-window-blurred",
];

export interface SteppedAnimationClock {
  setMode(mode: SteppedAnimationMode): void;
  sync(): void;
  dispose(): void;
}

interface CssAnimationLike extends Animation {
  readonly animationName: string;
}

interface TrackedAnimation {
  animation: CssAnimationLike;
  target: Element;
  pseudo: string | null;
  originMs: number;
  durationMs: number;
  delayMs: number;
  stepsCount: number | null;
  cssPaused: boolean;
  lastStepBucket: number | null;
}

interface ComputedAnimInfo {
  names: string[];
  states: string[];
  timingFns: string[];
}

function isInfiniteCssAnimation(
  animation: Animation,
): animation is CssAnimationLike {
  if (
    !("animationName" in animation) ||
    typeof (animation as Partial<CssAnimationLike>).animationName !== "string" ||
    (animation as CssAnimationLike).animationName.length === 0
  ) {
    return false;
  }
  const effect = animation.effect;
  if (!effect || !("target" in effect)) return false;
  const target = (effect as KeyframeEffect).target;
  if (!target || !target.isConnected) return false;
  return effect.getTiming().iterations === Infinity;
}

function parseStepsCount(timingFn: string | undefined): number | null {
  if (!timingFn) return null;
  const trimmed = timingFn.trim();
  if (trimmed === "step-start" || trimmed === "step-end") return 1;
  const match = /^steps\(\s*(\d+)(?:\s*,[^)]*)?\s*\)$/i.exec(trimmed);
  if (!match) return null;
  const count = Number.parseInt(match[1] ?? "", 10);
  return Number.isFinite(count) && count > 0 ? count : null;
}

function splitCssList(value: string | undefined): string[] {
  if (!value) return [];
  const items: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === "(") depth++;
    else if (ch === ")" && depth > 0) depth--;
    else if (ch === "," && depth === 0) {
      items.push(value.slice(start, i).trim());
      start = i + 1;
    }
  }
  items.push(value.slice(start).trim());
  return items;
}

function readComputedAnimInfo(
  target: Element,
  pseudo: string | null,
  styleCache: Map<string, ComputedAnimInfo>,
  targetIds: WeakMap<Element, number>,
  nextTargetId: { value: number },
): ComputedAnimInfo {
  let id = targetIds.get(target);
  if (id === undefined) {
    id = ++nextTargetId.value;
    targetIds.set(target, id);
  }
  const cacheKey = `${id}:${pseudo ?? ""}`;
  let entry = styleCache.get(cacheKey);
  if (!entry) {
    const computed = getComputedStyle(target, pseudo);
    entry = {
      names: splitCssList(computed.animationName),
      states: splitCssList(computed.animationPlayState),
      timingFns: splitCssList(computed.animationTimingFunction),
    };
    styleCache.set(cacheKey, entry);
  }
  return entry;
}

function resolveCssProps(
  animation: CssAnimationLike,
  info: ComputedAnimInfo,
): { cssPaused: boolean; stepsCount: number | null } {
  const idx = info.names.indexOf(animation.animationName);
  const state =
    idx >= 0 && info.states.length > 0
      ? info.states[idx % info.states.length]
      : info.states[0];
  const timingFn =
    idx >= 0 && info.timingFns.length > 0
      ? info.timingFns[idx % info.timingFns.length]
      : info.timingFns[0];
  return {
    cssPaused: state === "paused",
    stepsCount: parseStepsCount(timingFn),
  };
}

function readCurrentTimeMs(animation: Animation): number {
  const t = animation.currentTime;
  return typeof t === "number" && Number.isFinite(t) ? t : 0;
}

function readPositiveNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : fallback;
}

function readFiniteNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function installSteppedAnimationClock(
  doc: Document = document,
  options: { mode?: SteppedAnimationMode } = {},
): SteppedAnimationClock {
  if (typeof doc.getAnimations !== "function") {
    return { setMode() {}, sync() {}, dispose() {} };
  }

  const tracked = new Map<Animation, TrackedAnimation>();
  const targetIds = new WeakMap<Element, number>();
  const nextTargetId = { value: 0 };

  let mode: SteppedAnimationMode = options.mode ?? "native";
  let active = false;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let needsDiscovery = true;
  let needsCssRefresh = true;
  let disposed = false;

  const getCadence = (): CadenceProfile =>
    mode === "low" ? CADENCE_PROFILES.low : CADENCE_PROFILES.balanced;

  const getMinStepMs = (): number =>
    doc.documentElement.hasAttribute("data-window-blurred")
      ? BLURRED_MIN_STEP_MS
      : getCadence().focusedMinStepMs;

  const getEffectiveStepMs = (
    entry: TrackedAnimation,
    minStepMs: number,
  ): number => {
    const cadence = getCadence();
    if (entry.stepsCount !== null && entry.durationMs > 0) {
      return Math.max(minStepMs, entry.durationMs / entry.stepsCount);
    }
    if (
      minStepMs === cadence.focusedMinStepMs &&
      entry.durationMs >= SLOW_SMOOTH_DURATION_MS
    ) {
      return cadence.focusedSlowSmoothStepMs;
    }
    return minStepMs;
  };

  const stopTimer = (): void => {
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
  };

  const scheduleNext = (delayMs: number): void => {
    stopTimer();
    if (disposed || !active || doc.hidden) return;
    timerId = setTimeout(tick, Math.max(16, Math.round(delayMs)));
  };

  const tick = (): void => {
    stopTimer();
    if (disposed || !active || doc.hidden) return;

    const now = performance.now();
    const minStepMs = getMinStepMs();
    const styleCache = new Map<string, ComputedAnimInfo>();
    const toPause: Animation[] = [];
    const updates: Array<[TrackedAnimation, number, number]> = [];

    // Pass 1 (reads only): only call doc.getAnimations() / getComputedStyle()
    // when new animations mounted or pause-related attributes changed.
    if (needsDiscovery) {
      needsDiscovery = false;
      const animations = doc.getAnimations();
      const liveSet = new Set(animations);
      for (const anim of tracked.keys()) {
        if (!liveSet.has(anim)) tracked.delete(anim);
      }

      for (const animation of animations) {
        if (tracked.has(animation)) continue;
        if (!isInfiniteCssAnimation(animation)) continue;
        if (animation.playState !== "running") continue;

        const effect = animation.effect as KeyframeEffect;
        const target = effect.target;
        if (!target) continue;
        const pseudo = effect.pseudoElement || null;
        const info = readComputedAnimInfo(
          target,
          pseudo,
          styleCache,
          targetIds,
          nextTargetId,
        );
        const { cssPaused, stepsCount } = resolveCssProps(animation, info);
        if (cssPaused) continue;

        const timing = effect.getTiming();
        const durationMs = readPositiveNumber(timing.duration, 1000);
        const delayMs = readFiniteNumber(timing.delay, 0);
        const currentMs = readCurrentTimeMs(animation);

        const entry: TrackedAnimation = {
          animation,
          target,
          pseudo,
          originMs: now - currentMs,
          durationMs,
          delayMs,
          stepsCount,
          cssPaused: false,
          lastStepBucket: null,
        };
        tracked.set(animation, entry);
        toPause.push(animation);
      }
    }

    const refreshCss = needsCssRefresh;
    needsCssRefresh = false;

    let nextWakeInMs = Number.POSITIVE_INFINITY;
    let hasActive = false;

    for (const [animation, entry] of tracked) {
      if (!entry.target.isConnected || animation.playState === "idle") {
        tracked.delete(animation);
        continue;
      }

      if (refreshCss) {
        const info = readComputedAnimInfo(
          entry.target,
          entry.pseudo,
          styleCache,
          targetIds,
          nextTargetId,
        );
        const { cssPaused, stepsCount } = resolveCssProps(
          entry.animation,
          info,
        );
        entry.stepsCount = stepsCount;
        if (cssPaused) {
          entry.cssPaused = true;
          continue;
        }
        if (entry.cssPaused) {
          entry.originMs = now - readCurrentTimeMs(animation);
          entry.cssPaused = false;
          entry.lastStepBucket = null;
        }
      } else if (entry.cssPaused) {
        continue;
      }

      hasActive = true;
      const stepMs = getEffectiveStepMs(entry, minStepMs);
      const localMs = now - entry.originMs;
      // Add a small coalesce lookahead so animations whose steps are due within
      // ~1–2 frames batch into a single compositor commit.
      const bucket = Math.floor(
        (localMs - entry.delayMs + getCadence().coalesceWindowMs) / stepMs,
      );

      if (entry.lastStepBucket === null || bucket !== entry.lastStepBucket) {
        // Land just past the step boundary so CSS `steps()` evaluates the new step.
        const targetLocalMs =
          entry.stepsCount !== null && entry.lastStepBucket !== null
            ? Math.max(localMs, entry.delayMs + bucket * stepMs + 0.5)
            : localMs;
        updates.push([entry, targetLocalMs, bucket]);
      }

      const nextBoundaryLocalMs = entry.delayMs + (bucket + 1) * stepMs;
      const dueInMs = Math.max(minStepMs, nextBoundaryLocalMs - localMs);
      if (dueInMs < nextWakeInMs) {
        nextWakeInMs = dueInMs;
      }
    }

    // Pass 2 (writes only): pause newly adopted animations and update only the
    // animations whose visual step actually changed.
    for (const animation of toPause) {
      animation.pause();
    }
    for (const [entry, targetLocalMs, bucket] of updates) {
      entry.lastStepBucket = bucket;
      entry.animation.currentTime = targetLocalMs;
    }

    if (hasActive && Number.isFinite(nextWakeInMs)) {
      scheduleNext(nextWakeInMs);
    } else {
      stopTimer();
    }
  };

  const handleAnimationStart = (): void => {
    if (disposed || !active || doc.hidden) return;
    needsDiscovery = true;
    if (timerId === null) {
      scheduleNext(getMinStepMs());
    }
  };

  const handleVisibilityChange = (): void => {
    if (disposed || !active) return;
    if (doc.hidden) {
      stopTimer();
    } else {
      needsDiscovery = true;
      needsCssRefresh = true;
      tick();
    }
  };

  let observer: MutationObserver | null = null;

  const activate = (): void => {
    if (active || disposed) return;
    active = true;
    if (typeof MutationObserver !== "undefined" && doc.documentElement) {
      observer = new MutationObserver(() => {
        if (disposed || !active) return;
        needsCssRefresh = true;
        if (!doc.hidden && (tracked.size > 0 || timerId !== null)) {
          tick();
        }
      });
      observer.observe(doc.documentElement, {
        subtree: true,
        attributes: true,
        attributeFilter: CSS_PAUSE_ATTRIBUTES,
      });
    }
    doc.addEventListener("animationstart", handleAnimationStart, true);
    doc.addEventListener("visibilitychange", handleVisibilityChange);
    needsDiscovery = true;
    needsCssRefresh = true;
    tick();
  };

  const deactivate = (): void => {
    if (!active) return;
    active = false;
    stopTimer();
    for (const [animation, entry] of tracked) {
      if (
        !entry.cssPaused &&
        entry.target.isConnected &&
        typeof animation.play === "function"
      ) {
        animation.play();
      }
    }
    tracked.clear();
    observer?.disconnect();
    observer = null;
    doc.removeEventListener("animationstart", handleAnimationStart, true);
    doc.removeEventListener("visibilitychange", handleVisibilityChange);
  };

  if (mode !== "native") {
    activate();
  }

  return {
    setMode(nextMode: SteppedAnimationMode) {
      if (disposed || nextMode === mode) return;
      mode = nextMode;
      if (mode === "native") {
        deactivate();
        return;
      }
      if (!active) {
        activate();
        return;
      }
      for (const entry of tracked.values()) {
        entry.lastStepBucket = null;
      }
      needsDiscovery = true;
      needsCssRefresh = true;
      tick();
    },
    sync() {
      if (disposed || !active) return;
      needsDiscovery = true;
      needsCssRefresh = true;
      tick();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      deactivate();
    },
  };
}
