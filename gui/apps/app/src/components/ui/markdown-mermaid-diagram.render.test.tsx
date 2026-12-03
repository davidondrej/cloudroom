// @vitest-environment jsdom

import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MermaidConfig } from "mermaid";
import { MarkdownMermaidDiagram } from "./markdown-mermaid-diagram";
import {
  buildMermaidRenderCacheKey,
  clearMermaidRenderCache,
  getMermaidRenderCacheSize,
  MERMAID_RENDER_CACHE_LIMIT,
  MERMAID_SOURCE_RENDER_DEBOUNCE_MS,
  readMermaidRenderCache,
  storeMermaidRenderCache,
} from "./markdown-mermaid-render-cache";

const mermaidInitialize = vi.hoisted(() =>
  vi.fn((_config: MermaidConfig) => undefined),
);
const mermaidRender = vi.hoisted(() =>
  vi.fn(async (_id: string, source: string) => ({
    svg: `<svg data-source="${source}"></svg>`,
    bindFunctions: undefined as ((element: Element) => void) | undefined,
  })),
);
vi.mock("./markdown-mermaid-loader.js", () => ({
  loadMermaid: async () => ({
    initialize: mermaidInitialize,
    render: mermaidRender,
  }),
}));

type ObserverCallback = (
  entries: { isIntersecting: boolean; target: Element }[],
) => void;
const observers: {
  callback: ObserverCallback;
  targets: Set<Element>;
  disconnected: boolean;
}[] = [];
class FakeIntersectionObserver {
  private readonly record: (typeof observers)[number];
  constructor(callback: ObserverCallback) {
    this.record = { callback, targets: new Set(), disconnected: false };
    observers.push(this.record);
  }
  observe(target: Element) {
    this.record.targets.add(target);
  }
  unobserve(target: Element) {
    this.record.targets.delete(target);
  }
  disconnect() {
    this.record.disconnected = true;
    this.record.targets.clear();
  }
  takeRecords() {
    return [];
  }
}

function enterViewport(target: Element) {
  for (const observer of observers) {
    if (observer.targets.has(target)) {
      observer.callback([{ isIntersecting: true, target }]);
    }
  }
}

function diagramContainer(container: HTMLElement): Element {
  const element = container.firstElementChild;
  if (element === null) {
    throw new Error("diagram container did not render");
  }
  return element;
}

async function flushRenders() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
  observers.length = 0;
  mermaidInitialize.mockClear();
  mermaidRender.mockReset();
  mermaidRender.mockImplementation(async (_id: string, source: string) => ({
    svg: `<svg data-source="${source}"></svg>`,
    bindFunctions: undefined,
  }));
  clearMermaidRenderCache();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("MarkdownMermaidDiagram render gating", () => {
  it("does not render until the diagram nears the viewport and shares one observer across diagrams", async () => {
    const first = render(
      <MarkdownMermaidDiagram
        preferredTheme="light"
        source="graph TD; A-->B"
      />,
    );
    const second = render(
      <MarkdownMermaidDiagram
        preferredTheme="light"
        source="graph TD; C-->D"
      />,
    );
    await flushRenders();
    expect(mermaidRender).not.toHaveBeenCalled();
    expect(observers.filter((observer) => !observer.disconnected)).toHaveLength(
      1,
    );

    act(() => {
      enterViewport(diagramContainer(first.container));
    });
    await flushRenders();
    expect(mermaidRender).toHaveBeenCalledTimes(1);
    expect(mermaidRender.mock.calls[0]?.[1]).toBe("graph TD; A-->B");
    expect(
      first.container.querySelector('svg[data-source="graph TD; A-->B"]'),
    ).not.toBeNull();
    expect(second.container.querySelector("svg[data-source]")).toBeNull();
  });

  it("debounces streaming source updates and keeps the previous diagram on screen meanwhile", async () => {
    const view = render(
      <MarkdownMermaidDiagram preferredTheme="light" source="graph TD; A" />,
    );
    act(() => {
      enterViewport(diagramContainer(view.container));
    });
    await flushRenders();
    expect(mermaidRender).toHaveBeenCalledTimes(1);

    view.rerender(
      <MarkdownMermaidDiagram preferredTheme="light" source="graph TD; A-->" />,
    );
    await flushRenders();
    await act(async () => {
      vi.advanceTimersByTime(MERMAID_SOURCE_RENDER_DEBOUNCE_MS - 50);
    });
    view.rerender(
      <MarkdownMermaidDiagram
        preferredTheme="light"
        source="graph TD; A-->B"
      />,
    );
    await flushRenders();
    await act(async () => {
      vi.advanceTimersByTime(MERMAID_SOURCE_RENDER_DEBOUNCE_MS - 50);
    });
    expect(mermaidRender).toHaveBeenCalledTimes(1);
    expect(
      view.container.querySelector('svg[data-source="graph TD; A"]'),
    ).not.toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(50);
    });
    await flushRenders();
    expect(mermaidRender).toHaveBeenCalledTimes(2);
    expect(mermaidRender.mock.calls[1]?.[1]).toBe("graph TD; A-->B");
    expect(
      view.container.querySelector('svg[data-source="graph TD; A-->B"]'),
    ).not.toBeNull();
  });

  it("serves a remounted diagram from the render cache without calling mermaid again", async () => {
    const view = render(
      <MarkdownMermaidDiagram preferredTheme="dark" source="graph TD; X-->Y" />,
    );
    act(() => {
      enterViewport(diagramContainer(view.container));
    });
    await flushRenders();
    expect(mermaidRender).toHaveBeenCalledTimes(1);
    view.unmount();

    const remounted = render(
      <MarkdownMermaidDiagram preferredTheme="dark" source="graph TD; X-->Y" />,
    );
    expect(
      remounted.container.querySelector('svg[data-source="graph TD; X-->Y"]'),
    ).not.toBeNull();
    await flushRenders();
    expect(mermaidRender).toHaveBeenCalledTimes(1);

    remounted.rerender(
      <MarkdownMermaidDiagram
        preferredTheme="light"
        source="graph TD; X-->Y"
      />,
    );
    await flushRenders();
    expect(mermaidRender).toHaveBeenCalledTimes(2);
  });

  it("retains a cache-hit diagram after subsequent global cache eviction", async () => {
    const view = render(
      <MarkdownMermaidDiagram preferredTheme="dark" source="graph TD; A-->B" />,
    );
    act(() => {
      enterViewport(diagramContainer(view.container));
    });
    await flushRenders();

    view.rerender(
      <MarkdownMermaidDiagram
        preferredTheme="light"
        source="graph TD; A-->B"
      />,
    );
    await flushRenders();

    // Switch back to the cached dark diagram, then wipe the global cache.
    view.rerender(
      <MarkdownMermaidDiagram preferredTheme="dark" source="graph TD; A-->B" />,
    );
    await flushRenders();
    clearMermaidRenderCache();

    view.rerender(
      <MarkdownMermaidDiagram preferredTheme="dark" source="graph TD; A-->B" />,
    );
    expect(
      view.container.querySelector('svg[data-source="graph TD; A-->B"]'),
    ).not.toBeNull();
    expect(view.queryByText("Rendering diagram...")).toBeNull();
  });

  it("passes all mermaid theme variables, cleans up the color probe, toggles source, and falls back on render errors", async () => {
    const bindFunctions = vi.fn();
    mermaidRender.mockResolvedValueOnce({
      svg: '<svg data-source="ok"></svg>',
      bindFunctions,
    });
    const probeCountBefore = document.querySelectorAll("body > span").length;
    document.documentElement.style.setProperty("--secondary", "rgb(1, 2, 3)");
    document.documentElement.style.setProperty("--primary", "not-a-color");
    const view = render(
      <MarkdownMermaidDiagram preferredTheme="dark" source="graph TD; A-->B" />,
    );
    act(() => {
      enterViewport(diagramContainer(view.container));
    });
    await flushRenders();
    document.documentElement.style.removeProperty("--secondary");
    document.documentElement.style.removeProperty("--primary");

    const config = mermaidInitialize.mock.calls[0]?.[0];
    expect(config?.darkMode).toBe(true);
    expect(config?.theme).toBe("base");
    expect(Object.keys(config?.themeVariables ?? {})).toHaveLength(29);
    expect(config?.themeVariables?.primaryColor).toBe("rgb(1, 2, 3)");
    expect(config?.themeVariables?.lineColor).not.toBe("rgb(1, 2, 3)");
    expect(document.querySelectorAll("body > span").length).toBe(
      probeCountBefore,
    );
    expect(bindFunctions).toHaveBeenCalledTimes(1);

    const sourceButton = view.getByRole("button", {
      name: "Show Mermaid source",
    });
    fireEvent.click(sourceButton);
    expect(sourceButton.getAttribute("aria-pressed")).toBe("true");
    expect(
      view.container.querySelector("code.language-mermaid")?.textContent,
    ).toBe("graph TD; A-->B");

    fireEvent.click(sourceButton);
    expect(sourceButton.getAttribute("aria-pressed")).toBe("false");
    expect(bindFunctions).toHaveBeenCalledTimes(2);

    mermaidRender.mockRejectedValueOnce(new Error("syntax error"));
    view.rerender(
      <MarkdownMermaidDiagram preferredTheme="light" source="bad syntax" />,
    );
    await act(async () => {
      vi.advanceTimersByTime(MERMAID_SOURCE_RENDER_DEBOUNCE_MS);
    });
    await flushRenders();
    expect(
      view.container.querySelector("code.language-mermaid")?.textContent,
    ).toBe("bad syntax");
    expect(
      view.queryByRole("button", { name: "Show Mermaid source" }),
    ).toBeNull();
  });

  it("resets source mode after a theme round trip even when the first theme was evicted", async () => {
    const view = render(
      <MarkdownMermaidDiagram preferredTheme="dark" source="graph TD; R-->S" />,
    );
    act(() => {
      enterViewport(diagramContainer(view.container));
    });
    await flushRenders();

    fireEvent.click(view.getByRole("button", { name: "Show Mermaid source" }));
    expect(
      view.container.querySelector("code.language-mermaid"),
    ).not.toBeNull();

    view.rerender(
      <MarkdownMermaidDiagram
        preferredTheme="light"
        source="graph TD; R-->S"
      />,
    );
    await flushRenders();
    clearMermaidRenderCache();

    view.rerender(
      <MarkdownMermaidDiagram preferredTheme="dark" source="graph TD; R-->S" />,
    );
    await flushRenders();
    expect(view.container.querySelector("code.language-mermaid")).toBeNull();
    expect(
      view.container.querySelector('svg[data-source="graph TD; R-->S"]'),
    ).not.toBeNull();
    expect(
      view
        .getByRole("button", { name: "Show Mermaid source" })
        .getAttribute("aria-pressed"),
    ).toBe("false");
  });

  it("supports zoom, pan, wheel, gesture, pinch, and view reset in the expanded dialog", async () => {
    const bindFunctions = vi.fn();
    mermaidRender.mockResolvedValueOnce({
      svg: '<svg data-source="dialog"></svg>',
      bindFunctions,
    });
    const view = render(
      <MarkdownMermaidDiagram
        preferredTheme="light"
        source="graph TD; D-->E"
      />,
    );
    act(() => {
      enterViewport(diagramContainer(view.container));
    });
    await flushRenders();

    fireEvent.click(view.getByRole("button", { name: "Open Mermaid diagram" }));
    expect(bindFunctions).toHaveBeenCalledTimes(2);

    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog).not.toBeNull();
    const diagramEl = dialog.querySelector('[role="img"]') as HTMLElement;
    const initialDialogSvg = diagramEl.querySelector("svg");
    const viewportEl = diagramEl.parentElement?.parentElement as HTMLElement;
    viewportEl.getBoundingClientRect = () =>
      ({
        left: 0,
        top: 0,
        right: 400,
        bottom: 300,
        width: 400,
        height: 300,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
    viewportEl.setPointerCapture = vi.fn();
    viewportEl.hasPointerCapture = vi.fn(() => true);
    viewportEl.releasePointerCapture = vi.fn();

    fireEvent.click(
      dialog.querySelector('button[aria-label="Zoom in"]') as HTMLElement,
    );
    expect(diagramEl.style.transform).toBe("translate(0px, 0px) scale(1.25)");

    fireEvent.pointerDown(viewportEl, {
      isPrimary: true,
      pointerId: 1,
      pointerType: "mouse",
      button: 0,
      clientX: 100,
      clientY: 100,
    });
    fireEvent.pointerMove(viewportEl, {
      pointerId: 1,
      clientX: 130,
      clientY: 120,
    });
    fireEvent.pointerUp(viewportEl, { pointerId: 1 });
    expect(diagramEl.style.transform).toBe("translate(30px, 20px) scale(1.25)");
    expect(diagramEl.querySelector("svg")).toBe(initialDialogSvg);

    fireEvent.click(
      dialog.querySelector('button[aria-label="Reset view"]') as HTMLElement,
    );
    expect(diagramEl.style.transform).toBe("translate(0px, 0px) scale(1)");

    // Window capture wheel zooms around cursor and stops propagation.
    const wheelEvent = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      clientX: 200,
      clientY: 150,
      deltaMode: 0,
      deltaY: -100,
    });
    act(() => {
      viewportEl.dispatchEvent(wheelEvent);
    });
    expect(wheelEvent.defaultPrevented).toBe(true);
    expect(diagramEl.style.transform).toBe("translate(0px, 0px) scale(1.22)");

    // Safari gesturestart/gesturechange/gestureend zooms from current view.
    const gestureStart = new Event("gesturestart", { cancelable: true });
    Object.defineProperties(gestureStart, {
      clientX: { value: 200 },
      clientY: { value: 150 },
      scale: { value: 1 },
    });
    const gestureChange = new Event("gesturechange", { cancelable: true });
    Object.defineProperties(gestureChange, {
      clientX: { value: 200 },
      clientY: { value: 150 },
      scale: { value: 2 },
    });
    act(() => {
      window.dispatchEvent(gestureStart);
      window.dispatchEvent(gestureChange);
      window.dispatchEvent(new Event("gestureend"));
    });
    expect(diagramEl.style.transform).toBe("translate(0px, 0px) scale(2.44)");

    // Two-finger touch pinch scales and pans from reset state.
    fireEvent.click(
      dialog.querySelector('button[aria-label="Reset view"]') as HTMLElement,
    );
    const makeTouches = (points: { clientX: number; clientY: number }[]) =>
      Object.assign([...points], {
        item: (index: number) => points[index] ?? null,
      }) as unknown as TouchList;
    const touchStart = new Event("touchstart", { cancelable: true });
    Object.defineProperty(touchStart, "touches", {
      value: makeTouches([
        { clientX: 190, clientY: 170 },
        { clientX: 290, clientY: 170 },
      ]),
    });
    const touchMove = new Event("touchmove", { cancelable: true });
    Object.defineProperty(touchMove, "touches", {
      value: makeTouches([
        { clientX: 150, clientY: 185 },
        { clientX: 350, clientY: 185 },
      ]),
    });
    const touchEnd = new Event("touchend");
    Object.defineProperty(touchEnd, "touches", { value: makeTouches([]) });
    const concurrentGestureStart = new Event("gesturestart", {
      cancelable: true,
    });
    Object.defineProperties(concurrentGestureStart, {
      clientX: { value: 200 },
      clientY: { value: 150 },
      scale: { value: 1 },
    });
    const concurrentGestureChange = new Event("gesturechange", {
      cancelable: true,
    });
    Object.defineProperties(concurrentGestureChange, {
      clientX: { value: 200 },
      clientY: { value: 150 },
      scale: { value: 3 },
    });
    act(() => {
      viewportEl.dispatchEvent(touchStart);
      window.dispatchEvent(concurrentGestureStart);
      viewportEl.dispatchEvent(touchMove);
      window.dispatchEvent(concurrentGestureChange);
      viewportEl.dispatchEvent(touchEnd);
      window.dispatchEvent(new Event("gestureend"));
    });
    expect(concurrentGestureStart.defaultPrevented).toBe(true);
    expect(concurrentGestureChange.defaultPrevented).toBe(true);
    expect(diagramEl.style.transform).toBe("translate(-30px, -5px) scale(2)");

    // Close and reopen resets transform and detaches window listeners while closed.
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    const closedWheel = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      deltaY: -50,
    });
    window.dispatchEvent(closedWheel);
    expect(closedWheel.defaultPrevented).toBe(false);

    fireEvent.click(view.getByRole("button", { name: "Open Mermaid diagram" }));
    const reopenedDiagram = document.querySelector(
      '[role="dialog"] [role="img"]',
    ) as HTMLElement;
    expect(reopenedDiagram.style.transform).toBe(
      "translate(0px, 0px) scale(1)",
    );
  });
});

describe("mermaid render cache", () => {
  it("evicts the least recently used entry past the limit", () => {
    const diagram = { svg: "<svg></svg>", bindFunctions: undefined };
    const keyFor = (index: number) =>
      buildMermaidRenderCacheKey({
        appThemeEpoch: 0,
        preferredTheme: "light",
        source: `graph ${index}`,
      });
    for (let index = 0; index < MERMAID_RENDER_CACHE_LIMIT; index += 1) {
      storeMermaidRenderCache(keyFor(index), diagram);
    }
    expect(readMermaidRenderCache(keyFor(0))).toBe(diagram);
    storeMermaidRenderCache(keyFor(MERMAID_RENDER_CACHE_LIMIT), diagram);
    expect(getMermaidRenderCacheSize()).toBe(MERMAID_RENDER_CACHE_LIMIT);
    expect(readMermaidRenderCache(keyFor(0))).toBe(diagram);
    expect(readMermaidRenderCache(keyFor(1))).toBeNull();
  });
});
