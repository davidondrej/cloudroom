// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useHoverPopover } from "./use-hover-popover";

function stubMedia(matches: ReadonlySet<string>) {
  vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
    matches: matches.has(query),
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }));
}

function Probe({
  openDelayMs,
  closeDelayMs,
  hoverableContent,
}: {
  openDelayMs?: number;
  closeDelayMs?: number;
  hoverableContent?: boolean;
}) {
  const { open, triggerHoverProps, contentHoverProps, handleOpenChange } =
    useHoverPopover({ openDelayMs, closeDelayMs, hoverableContent });

  return (
    <div>
      <span data-testid="state">{open ? "open" : "closed"}</span>
      <span data-testid="autofocus-guards">
        {contentHoverProps.onOpenAutoFocus && contentHoverProps.onCloseAutoFocus
          ? "guarded"
          : "unguarded"}
      </span>
      <button type="button" data-testid="trigger" {...triggerHoverProps}>
        Trigger
      </button>
      <div
        data-testid="content"
        tabIndex={-1}
        onBlur={contentHoverProps.onBlur}
        onFocus={contentHoverProps.onFocus}
        onPointerEnter={contentHoverProps.onPointerEnter}
        onPointerLeave={contentHoverProps.onPointerLeave}
      >
        Content
      </div>
      <button
        type="button"
        data-testid="force-open"
        onClick={() => handleOpenChange(true)}
      >
        Force open
      </button>
      <button
        type="button"
        data-testid="force-close"
        onClick={() => handleOpenChange(false)}
      >
        Force close
      </button>
    </div>
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("useHoverPopover", () => {
  it("opens after openDelayMs, stays open across trigger-to-content handoff, and resets on force close", () => {
    vi.useFakeTimers();
    stubMedia(new Set());
    render(<Probe openDelayMs={200} closeDelayMs={100} />);

    const trigger = screen.getByTestId("trigger");
    const content = screen.getByTestId("content");
    expect(screen.getByTestId("autofocus-guards").textContent).toBe("guarded");

    fireEvent.pointerEnter(trigger);
    act(() => vi.advanceTimersByTime(199));
    expect(screen.getByTestId("state").textContent).toBe("closed");

    act(() => vi.advanceTimersByTime(1));
    expect(screen.getByTestId("state").textContent).toBe("open");

    // Pointer leaves trigger and enters content before closeDelayMs expires.
    fireEvent.pointerLeave(trigger);
    act(() => vi.advanceTimersByTime(50));
    fireEvent.pointerEnter(content);
    act(() => vi.advanceTimersByTime(200));
    expect(screen.getByTestId("state").textContent).toBe("open");

    // Explicit close wins even while pointer remains over content.
    fireEvent.click(screen.getByTestId("force-close"));
    expect(screen.getByTestId("state").textContent).toBe("closed");
    act(() => vi.advanceTimersByTime(300));
    expect(screen.getByTestId("state").textContent).toBe("closed");
  });

  it("ignores content pointer hover when hoverableContent is false while keeping auto-focus guards", () => {
    vi.useFakeTimers();
    stubMedia(new Set());
    render(
      <Probe openDelayMs={0} closeDelayMs={100} hoverableContent={false} />,
    );

    const trigger = screen.getByTestId("trigger");
    const content = screen.getByTestId("content");
    expect(screen.getByTestId("autofocus-guards").textContent).toBe("guarded");

    fireEvent.pointerEnter(trigger);
    expect(screen.getByTestId("state").textContent).toBe("open");

    fireEvent.pointerLeave(trigger);
    fireEvent.pointerEnter(content);
    act(() => vi.advanceTimersByTime(100));
    expect(screen.getByTestId("state").textContent).toBe("closed");
  });

  it("disables hover transitions and auto-focus guards when pointer is coarse", () => {
    vi.useFakeTimers();
    stubMedia(new Set(["(pointer: coarse)"]));
    render(<Probe openDelayMs={0} closeDelayMs={100} />);

    expect(screen.getByTestId("autofocus-guards").textContent).toBe(
      "unguarded",
    );

    const trigger = screen.getByTestId("trigger");
    fireEvent.pointerEnter(trigger);
    fireEvent.focus(trigger);
    act(() => vi.advanceTimersByTime(300));
    expect(screen.getByTestId("state").textContent).toBe("closed");

    // Controlled open/close still works on touch/mobile.
    fireEvent.click(screen.getByTestId("force-open"));
    expect(screen.getByTestId("state").textContent).toBe("open");
    act(() => vi.advanceTimersByTime(300));
    expect(screen.getByTestId("state").textContent).toBe("open");

    fireEvent.click(screen.getByTestId("force-close"));
    expect(screen.getByTestId("state").textContent).toBe("closed");
  });

  it("ignores redundant blur events during a pending open delay and closes if hover support returns while idle", () => {
    vi.useFakeTimers();
    const mediaMatches = new Set<string>();
    const listeners = new Map<string, Set<() => void>>();
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
      get matches() {
        return mediaMatches.has(query);
      },
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: (
        _event: string,
        listener: EventListenerOrEventListenerObject,
      ) => {
        if (typeof listener !== "function") return;
        const set = listeners.get(query) ?? new Set();
        set.add(listener as () => void);
        listeners.set(query, set);
      },
      removeEventListener: (
        _event: string,
        listener: EventListenerOrEventListenerObject,
      ) => {
        if (typeof listener !== "function") return;
        listeners.get(query)?.delete(listener as () => void);
      },
      dispatchEvent: () => false,
    }));
    const setCoarse = (coarse: boolean) => {
      if (coarse) mediaMatches.add("(pointer: coarse)");
      else mediaMatches.delete("(pointer: coarse)");
      act(() => {
        for (const listener of listeners.get("(pointer: coarse)") ?? []) {
          listener();
        }
      });
    };

    render(<Probe openDelayMs={200} closeDelayMs={100} />);
    const trigger = screen.getByTestId("trigger");

    // Redundant blur while already unfocused does not restart the open delay.
    fireEvent.pointerEnter(trigger);
    act(() => vi.advanceTimersByTime(150));
    fireEvent.blur(trigger);
    act(() => vi.advanceTimersByTime(50));
    expect(screen.getByTestId("state").textContent).toBe("open");

    // Hover support turns off mid-close-delay, then returns: still closes after closeDelayMs.
    fireEvent.pointerLeave(trigger);
    act(() => vi.advanceTimersByTime(40));
    setCoarse(true);
    act(() => vi.advanceTimersByTime(200));
    expect(screen.getByTestId("state").textContent).toBe("open");

    setCoarse(false);
    act(() => vi.advanceTimersByTime(100));
    expect(screen.getByTestId("state").textContent).toBe("closed");
  });
});
