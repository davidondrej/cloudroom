// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installSteppedAnimationClock } from "./stepped-animations";

interface FakeAnimation {
  animationName?: string;
  playState: AnimationPlayState;
  currentTime: number;
  effect: {
    target: Element;
    pseudoElement: string;
    getTiming: () => { iterations: number; duration: number; delay: number };
  };
  pause: ReturnType<typeof vi.fn>;
  play: ReturnType<typeof vi.fn>;
}

function makeFakeAnimation(
  target: Element,
  options: {
    animationName?: string;
    iterations?: number;
    duration?: number;
    delay?: number;
    playState?: AnimationPlayState;
    currentTime?: number;
    pseudoElement?: string;
  } = {},
): FakeAnimation {
  const anim: FakeAnimation = {
    animationName: options.animationName,
    playState: options.playState ?? "running",
    currentTime: options.currentTime ?? 0,
    effect: {
      target,
      pseudoElement: options.pseudoElement ?? "",
      getTiming: () => ({
        iterations: options.iterations ?? Infinity,
        duration: options.duration ?? 1000,
        delay: options.delay ?? 0,
      }),
    },
    pause: vi.fn(() => {
      anim.playState = "paused";
    }),
    play: vi.fn(() => {
      anim.playState = "running";
    }),
  };
  return anim;
}

describe("installSteppedAnimationClock", () => {
  let now = 1000;
  let fakeAnimations: FakeAnimation[] = [];
  let originalGetAnimations: Document["getAnimations"] | undefined;
  let originalGetComputedStyle: typeof window.getComputedStyle;
  let computedState = new Map<
    Element,
    { name: string; state: string; timingFn?: string }
  >();

  beforeEach(() => {
    vi.useFakeTimers();
    now = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    fakeAnimations = [];
    computedState = new Map();

    originalGetAnimations = document.getAnimations;
    document.getAnimations = vi.fn(
      () => fakeAnimations as unknown as Animation[],
    );

    originalGetComputedStyle = window.getComputedStyle;
    window.getComputedStyle = vi.fn((el: Element) => {
      const entry = computedState.get(el) ?? {
        name: "shine",
        state: "running",
        timingFn: "linear",
      };
      return {
        animationName: entry.name,
        animationPlayState: entry.state,
        animationTimingFunction: entry.timingFn ?? "linear",
      } as CSSStyleDeclaration;
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.documentElement.removeAttribute("data-window-blurred");
    document.body.innerHTML = "";
    if (originalGetAnimations) {
      document.getAnimations = originalGetAnimations;
    } else {
      Reflect.deleteProperty(document, "getAnimations");
    }
    window.getComputedStyle = originalGetComputedStyle;
  });

  it("adopts infinite CSS animations, pauses them, and avoids redundant getAnimations/getComputedStyle during steady ticks", () => {
    const el = document.createElement("span");
    document.body.appendChild(el);
    computedState.set(el, {
      name: "spin",
      state: "running",
      timingFn: "linear",
    });

    const infiniteAnim = makeFakeAnimation(el, {
      animationName: "spin",
      iterations: Infinity,
      duration: 1000,
      currentTime: 200,
    });
    const finiteAnim = makeFakeAnimation(el, {
      animationName: "enter",
      iterations: 1,
      duration: 200,
      currentTime: 50,
    });
    const transition = makeFakeAnimation(el, {
      iterations: Infinity,
      currentTime: 10,
    });
    fakeAnimations = [infiniteAnim, finiteAnim, transition];

    const clock = installSteppedAnimationClock(document, { mode: "balanced" });
    expect(infiniteAnim.pause).toHaveBeenCalledTimes(1);
    expect(infiniteAnim.currentTime).toBe(200);
    expect(finiteAnim.pause).not.toHaveBeenCalled();
    expect(transition.pause).not.toHaveBeenCalled();

    const getAnimsCallsAfterInit = vi.mocked(document.getAnimations).mock.calls
      .length;
    const getStyleCallsAfterInit = vi.mocked(window.getComputedStyle).mock.calls
      .length;

    now += 50;
    vi.advanceTimersByTime(50);
    expect(infiniteAnim.currentTime).toBe(250);
    expect(finiteAnim.currentTime).toBe(50);

    // Steady-state ticks must not call getAnimations() or getComputedStyle().
    expect(vi.mocked(document.getAnimations).mock.calls.length).toBe(
      getAnimsCallsAfterInit,
    );
    expect(vi.mocked(window.getComputedStyle).mock.calls.length).toBe(
      getStyleCallsAfterInit,
    );

    clock.dispose();
  });

  it("skips writes between CSS steps(N) boundaries and wakes directly at the next step", () => {
    const el = document.createElement("span");
    document.body.appendChild(el);
    computedState.set(el, {
      name: "shine",
      state: "running",
      timingFn: "steps(8, end)",
    });

    const anim = makeFakeAnimation(el, {
      animationName: "shine",
      iterations: Infinity,
      duration: 2400, // 300ms per step
      currentTime: 0,
    });
    fakeAnimations = [anim];

    const clock = installSteppedAnimationClock(document, { mode: "balanced" });
    expect(anim.currentTime).toBe(0);

    // At 125ms nothing should wake yet because the next step isn't until 300ms.
    now += 125;
    vi.advanceTimersByTime(125);
    expect(anim.currentTime).toBe(0);

    // At 300ms it advances to the next step boundary.
    now += 175;
    vi.advanceTimersByTime(175);
    expect(anim.currentTime).toBeGreaterThanOrEqual(300);

    clock.dispose();
  });

  it("slows to 4 fps when data-window-blurred is set and respects CSS pause without jumping", () => {
    const el = document.createElement("span");
    document.body.appendChild(el);
    computedState.set(el, {
      name: "spin",
      state: "running",
      timingFn: "linear",
    });

    const anim = makeFakeAnimation(el, {
      animationName: "spin",
      iterations: Infinity,
      duration: 1000,
      currentTime: 100,
    });
    fakeAnimations = [anim];

    const clock = installSteppedAnimationClock(document, { mode: "balanced" });
    expect(anim.currentTime).toBe(100);

    document.documentElement.setAttribute("data-window-blurred", "");
    clock.sync();

    // 125ms should not fire at 4 fps (250ms cadence).
    now += 125;
    vi.advanceTimersByTime(125);
    expect(anim.currentTime).toBe(100);

    now += 125;
    vi.advanceTimersByTime(125);
    expect(anim.currentTime).toBe(350);

    // Pause in CSS (e.g. [inert] or blurred decorative animation): clock freezes.
    computedState.set(el, {
      name: "spin",
      state: "paused",
      timingFn: "linear",
    });
    clock.sync();
    now += 250;
    vi.advanceTimersByTime(250);
    expect(anim.currentTime).toBe(350);

    // Unpause after 500ms: resumes from 350 without jumping forward.
    computedState.set(el, {
      name: "spin",
      state: "running",
      timingFn: "linear",
    });
    now += 500;
    clock.sync();
    expect(anim.currentTime).toBe(350);

    now += 250;
    vi.advanceTimersByTime(250);
    expect(anim.currentTime).toBe(600);

    clock.dispose();
  });

  it("stops the timer when idle and wakes up on animationstart", () => {
    const clock = installSteppedAnimationClock(document, { mode: "balanced" });
    expect(vi.getTimerCount()).toBe(0);

    const el = document.createElement("span");
    document.body.appendChild(el);
    computedState.set(el, {
      name: "working-grid-pulse",
      state: "running",
      timingFn: "steps(6, end)",
    });
    const anim = makeFakeAnimation(el, {
      animationName: "working-grid-pulse",
      iterations: Infinity,
      duration: 2400,
      currentTime: 0,
    });
    fakeAnimations = [anim];

    el.dispatchEvent(new Event("animationstart", { bubbles: true }));
    expect(vi.getTimerCount()).toBe(1);

    now += 67;
    vi.advanceTimersByTime(67);
    expect(anim.pause).toHaveBeenCalledTimes(1);

    // Unmount element: timer stops on next tick.
    el.remove();
    now += 400;
    vi.advanceTimersByTime(400);
    expect(vi.getTimerCount()).toBe(0);

    clock.dispose();
  });

  it("cancels any pending timer when sync() runs so parallel timer chains never leak", () => {
    const el = document.createElement("span");
    document.body.appendChild(el);
    computedState.set(el, {
      name: "spin",
      state: "running",
      timingFn: "linear",
    });
    const anim = makeFakeAnimation(el, {
      animationName: "spin",
      iterations: Infinity,
      duration: 1000,
      currentTime: 0,
    });
    fakeAnimations = [anim];

    const clock = installSteppedAnimationClock(document, { mode: "balanced" });
    expect(vi.getTimerCount()).toBe(1);

    clock.sync();
    clock.sync();
    clock.sync();
    expect(vi.getTimerCount()).toBe(1);

    clock.dispose();
  });

  it("does no work in native mode and switches live between native, balanced (20 fps), and low (12 fps)", () => {
    const el = document.createElement("span");
    document.body.appendChild(el);
    computedState.set(el, {
      name: "spin",
      state: "running",
      timingFn: "linear",
    });
    const anim = makeFakeAnimation(el, {
      animationName: "spin",
      iterations: Infinity,
      duration: 1000,
      currentTime: 0,
    });
    fakeAnimations = [anim];

    const clock = installSteppedAnimationClock(document);
    expect(document.getAnimations).not.toHaveBeenCalled();
    expect(anim.pause).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    clock.setMode("low");
    expect(anim.pause).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);

    now += 84;
    vi.advanceTimersByTime(84);
    expect(anim.currentTime).toBe(84);

    clock.setMode("native");
    expect(anim.play).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    clock.dispose();
  });
});
