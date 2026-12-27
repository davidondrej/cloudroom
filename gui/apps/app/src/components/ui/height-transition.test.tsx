// @vitest-environment jsdom

import { act, cleanup, render } from "@testing-library/react";
import { Provider, createStore } from "jotai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AutoHeightContainer, HeightTransition } from "./height-transition";
import { layoutAnimationInFlightCountAtom } from "./layoutAnimationAtoms.js";

class ResizeObserverStub implements ResizeObserver {
  static instances: ResizeObserverStub[] = [];

  constructor(readonly callback: ResizeObserverCallback) {
    ResizeObserverStub.instances.push(this);
  }

  observe: ResizeObserver["observe"] = vi.fn();
  unobserve: ResizeObserver["unobserve"] = vi.fn();
  disconnect: ResizeObserver["disconnect"] = vi.fn();
}

afterEach(() => {
  ResizeObserverStub.instances.length = 0;
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("HeightTransition", () => {
  it("pauses descendant animations while preserving collapsed content state", () => {
    const view = render(
      <HeightTransition visible={false}>
        <span data-testid="animated-child">Working...</span>
      </HeightTransition>,
    );

    const child = view.getByTestId("animated-child");
    const wrapper = child.parentElement?.parentElement;
    expect(wrapper?.className).toContain(
      "[&_*]:![animation-play-state:paused]",
    );

    view.rerender(
      <HeightTransition visible>
        <span data-testid="animated-child">Working...</span>
      </HeightTransition>,
    );

    expect(view.getByTestId("animated-child")).toBe(child);
    expect(wrapper?.className).not.toContain(
      "[&_*]:![animation-play-state:paused]",
    );
  });

  it("snap-syncs its height after a mobile pageshow restore", () => {
    vi.stubGlobal("ResizeObserver", ResizeObserverStub);
    const offsetHeight = vi
      .spyOn(HTMLElement.prototype, "offsetHeight", "get")
      .mockReturnValue(40);
    const view = render(
      <HeightTransition visible>
        <span data-testid="restored-child">Restored content</span>
      </HeightTransition>,
    );
    const wrapper =
      view.getByTestId("restored-child").parentElement?.parentElement;

    expect(wrapper?.style.height).toBe("40px");
    offsetHeight.mockReturnValue(80);

    act(() => {
      window.dispatchEvent(new Event("pageshow"));
    });

    expect(wrapper?.style.height).toBe("80px");
    expect(wrapper?.style.transitionDuration).toBe("0s");
  });
});

function makeResizeEntry(
  target: Element,
  borderBoxBlockSize: number,
  contentRectHeight: number,
  width = 200,
): ResizeObserverEntry {
  return {
    target,
    contentRect: new DOMRect(0, 0, width, contentRectHeight),
    borderBoxSize: [{ blockSize: borderBoxBlockSize, inlineSize: width }],
    contentBoxSize: [{ blockSize: contentRectHeight, inlineSize: width }],
    devicePixelContentBoxSize: [
      { blockSize: borderBoxBlockSize, inlineSize: width },
    ],
  };
}

describe("AutoHeightContainer", () => {
  it("sizes the wrapper from the observed border box", () => {
    vi.stubGlobal("ResizeObserver", ResizeObserverStub);

    const view = render(
      <AutoHeightContainer>
        <span>Streaming response</span>
      </AutoHeightContainer>,
    );
    const inner = view.getByText("Streaming response").parentElement;
    const wrapper = inner?.parentElement;
    const observer = ResizeObserverStub.instances[0];
    if (!inner || !wrapper || !observer) {
      throw new Error("AutoHeightContainer did not render");
    }

    act(() => {
      observer.callback([makeResizeEntry(inner, 120, 112)], observer);
    });

    expect(wrapper.style.height).toBe("120px");
  });

  it("snap-syncs an authoritative layout revision", () => {
    vi.stubGlobal("ResizeObserver", ResizeObserverStub);

    const view = render(
      <AutoHeightContainer snapRevision="active">
        <span>Streaming response</span>
      </AutoHeightContainer>,
    );
    const inner = view.getByText("Streaming response").parentElement;
    const wrapper = inner?.parentElement;
    const observer = ResizeObserverStub.instances[0];
    expect(inner).not.toBeNull();
    expect(wrapper?.style.height).toBe("0px");
    expect(observer).toBeDefined();

    Object.defineProperty(inner, "offsetHeight", {
      configurable: true,
      value: 480,
    });
    view.rerender(
      <AutoHeightContainer snapRevision="completed-turn:1:2000">
        <span>Completed response</span>
      </AutoHeightContainer>,
    );

    expect(wrapper?.style.height).toBe("480px");
    expect(wrapper?.style.transitionDuration).toBe("0s");
    expect(ResizeObserverStub.instances).toEqual([observer]);
    expect(observer?.disconnect).not.toHaveBeenCalled();
  });

  it("uses intrinsic auto height during width resizes and restores px height once settled", () => {
    vi.useFakeTimers();
    vi.stubGlobal("ResizeObserver", ResizeObserverStub);
    const rafQueue: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    const view = render(
      <AutoHeightContainer>
        <span>Reflowing content</span>
      </AutoHeightContainer>,
    );
    const inner = view.getByText("Reflowing content").parentElement!;
    const wrapper = inner.parentElement!;
    const observer = ResizeObserverStub.instances[0]!;
    Object.defineProperty(inner, "offsetHeight", {
      configurable: true,
      value: 260,
    });

    // Establish initial width and let initial settle finish.
    act(() => {
      observer.callback([makeResizeEntry(inner, 100, 100, 300)], observer);
    });
    act(() => {
      vi.advanceTimersByTime(300);
      while (rafQueue.length) rafQueue.shift()!(0);
    });
    expect(wrapper.style.height).toBe("100px");
    expect(wrapper.style.transitionDuration).toBe("");

    // Width changes: switches to auto height and holds snap mode.
    act(() => {
      observer.callback([makeResizeEntry(inner, 260, 260, 240)], observer);
    });
    expect(wrapper.style.height).toBe("auto");
    expect(wrapper.style.transitionDuration).toBe("0s");

    // Settles after 120ms back to measured px, then restores duration on rAF.
    act(() => {
      vi.advanceTimersByTime(120);
    });
    expect(wrapper.style.height).toBe("260px");
    expect(wrapper.style.transitionDuration).toBe("0s");
    act(() => {
      while (rafQueue.length) rafQueue.shift()!(0);
    });
    expect(wrapper.style.transitionDuration).toBe("");
  });

  it("eases growth after settling, snaps on shrink, and snaps while a layout animation is in flight", () => {
    vi.useFakeTimers();
    vi.stubGlobal("ResizeObserver", ResizeObserverStub);
    const rafQueue: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    const store = createStore();
    const view = render(
      <Provider store={store}>
        <AutoHeightContainer>
          <span>Streaming response</span>
        </AutoHeightContainer>
      </Provider>,
    );
    const inner = view.getByText("Streaming response").parentElement!;
    const wrapper = inner.parentElement!;
    const observer = ResizeObserverStub.instances[0]!;

    act(() => {
      observer.callback([makeResizeEntry(inner, 100, 100, 300)], observer);
      vi.advanceTimersByTime(300);
      while (rafQueue.length) rafQueue.shift()!(0);
    });

    // Growth after settle eases (transitionDuration stays "").
    act(() => {
      observer.callback([makeResizeEntry(inner, 180, 180, 300)], observer);
    });
    expect(wrapper.style.height).toBe("180px");
    expect(wrapper.style.transitionDuration).toBe("");

    // Shrink snaps immediately and restores on next rAF.
    act(() => {
      observer.callback([makeResizeEntry(inner, 120, 120, 300)], observer);
    });
    expect(wrapper.style.height).toBe("120px");
    expect(wrapper.style.transitionDuration).toBe("0s");
    act(() => {
      while (rafQueue.length) rafQueue.shift()!(0);
    });
    expect(wrapper.style.transitionDuration).toBe("");

    // Growth while a disclosure animation is in flight snaps.
    store.set(layoutAnimationInFlightCountAtom, 1);
    act(() => {
      observer.callback([makeResizeEntry(inner, 220, 220, 300)], observer);
    });
    expect(wrapper.style.height).toBe("220px");
    expect(wrapper.style.transitionDuration).toBe("0s");
  });
});

function stubMediaQueries(matching: ReadonlySet<string>): void {
  vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
    matches: matching.has(query),
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }));
}

function stubScrollAnchoringSupport(supported: boolean): void {
  vi.stubGlobal("CSS", {
    supports: (property: string, value: string) =>
      supported && property === "overflow-anchor" && value === "none",
  });
}

describe("AutoHeightContainer growth easing", () => {
  function renderWrapper(): HTMLElement {
    const view = render(
      <AutoHeightContainer>
        <span>Streaming response</span>
      </AutoHeightContainer>,
    );
    const wrapper =
      view.getByText("Streaming response").parentElement?.parentElement;
    if (!wrapper) {
      throw new Error("AutoHeightContainer wrapper was not rendered");
    }
    return wrapper;
  }

  it("eases growth on a fine pointer with scroll anchoring available", () => {
    vi.stubGlobal("ResizeObserver", ResizeObserverStub);
    stubMediaQueries(new Set());
    stubScrollAnchoringSupport(true);

    expect(renderWrapper().style.transition).toContain("height 180ms");
  });

  it("snaps growth on a coarse pointer", () => {
    vi.stubGlobal("ResizeObserver", ResizeObserverStub);
    stubMediaQueries(new Set(["(pointer: coarse)"]));
    stubScrollAnchoringSupport(true);

    expect(renderWrapper().style.transition).toContain("height 0ms");
  });

  it("snaps growth under reduced motion", () => {
    vi.stubGlobal("ResizeObserver", ResizeObserverStub);
    stubMediaQueries(new Set(["(prefers-reduced-motion: reduce)"]));
    stubScrollAnchoringSupport(true);

    expect(renderWrapper().style.transition).toContain("height 0ms");
  });

  it("snaps growth where the browser has no scroll anchoring", () => {
    vi.stubGlobal("ResizeObserver", ResizeObserverStub);
    stubMediaQueries(new Set());
    stubScrollAnchoringSupport(false);

    expect(renderWrapper().style.transition).toContain("height 0ms");
  });
});
