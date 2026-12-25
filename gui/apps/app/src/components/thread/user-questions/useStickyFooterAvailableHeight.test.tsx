// @vitest-environment jsdom

import { act, cleanup, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BottomAnchorContext } from "@/components/ui/bottom-anchored-scroll-body";
import {
  SCROLL_FOOTER_ATTRIBUTE,
  useStickyFooterAvailableHeight,
} from "./useStickyFooterAvailableHeight";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function setHeight(element: HTMLElement, height: number) {
  Object.defineProperty(element, "offsetHeight", {
    configurable: true,
    value: height,
  });
  Object.defineProperty(element, "clientHeight", {
    configurable: true,
    value: height,
  });
}

function Probe({
  onHeight,
  testId = "form",
}: {
  onHeight: (height: number | null) => void;
  testId?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const height = useStickyFooterAvailableHeight(ref);
  onHeight(height);
  return <div ref={ref} data-testid={testId} />;
}

function stubResizeObserver(): Array<() => void> {
  const observers: Array<() => void> = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        observers.push(callback);
      }
      observe() {}
      disconnect() {}
    },
  );
  return observers;
}

function scrollBodyContext(scrollElement: HTMLElement) {
  return {
    getScrollElement: () => scrollElement,
    isAtBottom: true,
    scrollToBottom: () => {},
    scrollElementIntoView: () => {},
    scrollElementIntoViewClampedToMaxScroll: () => {},
    captureScrollAnchor: () => {},
  };
}

describe("useStickyFooterAvailableHeight", () => {
  it("returns null outside a bottom-anchored scroll body", () => {
    const onHeight = vi.fn();
    render(<Probe onHeight={onHeight} />);
    expect(onHeight).toHaveBeenLastCalledWith(null);
  });

  it("subtracts sibling footer content from the scroll port height", () => {
    const observers = stubResizeObserver();
    const scrollElement = document.createElement("div");
    setHeight(scrollElement, 600);
    const onHeight = vi.fn();
    const { container } = render(
      <BottomAnchorContext.Provider value={scrollBodyContext(scrollElement)}>
        <div {...{ [SCROLL_FOOTER_ATTRIBUTE]: "" }} data-testid="footer">
          <Probe onHeight={onHeight} />
        </div>
      </BottomAnchorContext.Provider>,
    );
    const footer = container.querySelector<HTMLElement>(
      `[${SCROLL_FOOTER_ATTRIBUTE}]`,
    );
    const form = container.querySelector<HTMLElement>("[data-testid=form]");
    if (!footer || !form) throw new Error("missing fixture");

    setHeight(footer, 500);
    setHeight(form, 300);
    act(() => {
      for (const observer of observers) observer();
    });
    expect(onHeight).toHaveBeenLastCalledWith(220);

    setHeight(scrollElement, 350);
    act(() => {
      for (const observer of observers) observer();
    });
    // The strip shrinks so the card keeps 120px.
    expect(onHeight).toHaveBeenLastCalledWith(120);

    setHeight(scrollElement, 240);
    act(() => {
      for (const observer of observers) observer();
    });
    // Too small for both: no strip, as before #3677.
    expect(onHeight).toHaveBeenLastCalledWith(40);
  });

  it("keeps a chat strip above the card, a third of a small window", () => {
    const observers = stubResizeObserver();
    const scrollElement = document.createElement("div");
    setHeight(scrollElement, 900);
    const onHeight = vi.fn();
    const { container } = render(
      <BottomAnchorContext.Provider value={scrollBodyContext(scrollElement)}>
        <div {...{ [SCROLL_FOOTER_ATTRIBUTE]: "" }}>
          <Probe onHeight={onHeight} />
        </div>
      </BottomAnchorContext.Provider>,
    );
    const footer = container.querySelector<HTMLElement>(
      `[${SCROLL_FOOTER_ATTRIBUTE}]`,
    );
    const form = container.querySelector<HTMLElement>("[data-testid=form]");
    if (!footer || !form) throw new Error("missing fixture");

    setHeight(footer, 400);
    setHeight(form, 300);
    act(() => {
      for (const observer of observers) observer();
    });
    // 900 - 100 composer - 180 strip
    expect(onHeight).toHaveBeenLastCalledWith(620);

    setHeight(scrollElement, 450);
    act(() => {
      for (const observer of observers) observer();
    });
    // 450 - 100 composer - 150 strip
    expect(onHeight).toHaveBeenLastCalledWith(200);
  });

  it("gives several cards their minimum before keeping a chat strip", () => {
    const observers = stubResizeObserver();
    const scrollElement = document.createElement("div");
    setHeight(scrollElement, 600);
    const onHeights = [vi.fn(), vi.fn(), vi.fn()];
    const { container } = render(
      <BottomAnchorContext.Provider value={scrollBodyContext(scrollElement)}>
        <div {...{ [SCROLL_FOOTER_ATTRIBUTE]: "" }}>
          {onHeights.map((onHeight, index) => (
            <Probe key={index} onHeight={onHeight} testId={`card-${index}`} />
          ))}
        </div>
      </BottomAnchorContext.Provider>,
    );
    const footer = container.querySelector<HTMLElement>(
      `[${SCROLL_FOOTER_ATTRIBUTE}]`,
    );
    const cards = [0, 1, 2].map((index) =>
      container.querySelector<HTMLElement>(`[data-testid=card-${index}]`),
    );
    if (!footer || cards.some((card) => !card)) {
      throw new Error("missing fixture");
    }
    for (const card of cards) setHeight(card!, 100);
    setHeight(footer, 500);
    const measure = () =>
      act(() => {
        for (const observer of observers) observer();
      });

    measure();
    // 600 - 200 composer - 40 strip, split 3 ways.
    for (const onHeight of onHeights) {
      expect(onHeight).toHaveBeenLastCalledWith(120);
    }

    setHeight(scrollElement, 500);
    measure();
    // No room for a strip: the cards share it all, as before #3677.
    for (const onHeight of onHeights) {
      expect(onHeight).toHaveBeenLastCalledWith(100);
    }
  });

  it("splits the budget between forms in the same footer without a feedback loop", () => {
    const observers = stubResizeObserver();
    const scrollElement = document.createElement("div");
    setHeight(scrollElement, 600);
    const onHeightA = vi.fn();
    const onHeightB = vi.fn();
    const { container } = render(
      <BottomAnchorContext.Provider value={scrollBodyContext(scrollElement)}>
        <div {...{ [SCROLL_FOOTER_ATTRIBUTE]: "" }}>
          <Probe onHeight={onHeightA} testId="a" />
          <Probe onHeight={onHeightB} testId="b" />
        </div>
      </BottomAnchorContext.Provider>,
    );
    const footer = container.querySelector<HTMLElement>(
      `[${SCROLL_FOOTER_ATTRIBUTE}]`,
    );
    const a = container.querySelector<HTMLElement>("[data-testid=a]");
    const b = container.querySelector<HTMLElement>("[data-testid=b]");
    if (!footer || !a || !b) throw new Error("missing fixture");

    setHeight(a, 500);
    setHeight(b, 500);
    setHeight(footer, 1100);
    act(() => {
      for (const observer of observers) observer();
    });
    expect(onHeightA).toHaveBeenLastCalledWith(160);
    expect(onHeightB).toHaveBeenLastCalledWith(160);

    setHeight(a, 160);
    setHeight(b, 160);
    setHeight(footer, 420);
    for (let pass = 0; pass < 3; pass += 1) {
      act(() => {
        for (const observer of observers) observer();
      });
      expect(onHeightA).toHaveBeenLastCalledWith(160);
      expect(onHeightB).toHaveBeenLastCalledWith(160);
    }
  });
});
