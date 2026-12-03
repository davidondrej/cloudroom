// @vitest-environment jsdom

import { act, cleanup, renderHook } from "@testing-library/react";
import type { DragStartEvent } from "@dnd-kit/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useDragClickSuppression } from "./use-drag-click-suppression";
import { useReorderDnd } from "./useReorderDnd";

const MOUSE_DRAG_START: DragStartEvent = {
  active: {
    id: "item-1",
    data: { current: undefined },
    rect: { current: { initial: null, translated: null } },
  },
  activatorEvent: new MouseEvent("mousedown"),
};

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("useDragClickSuppression", () => {
  it("suppresses the next document capture click, auto-expires after 350ms, and resets on re-begin", () => {
    vi.useFakeTimers();
    const { result, unmount } = renderHook(() => useDragClickSuppression());

    const downstream = vi.fn();
    document.addEventListener("click", downstream);

    try {
      act(() => result.current.beginDragClickSuppression());
      const suppressed = new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
      });
      document.body.dispatchEvent(suppressed);
      expect(suppressed.defaultPrevented).toBe(true);
      expect(downstream).not.toHaveBeenCalled();

      // Next click passes through once consumed.
      const normal = new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
      });
      document.body.dispatchEvent(normal);
      expect(normal.defaultPrevented).toBe(false);
      expect(downstream).toHaveBeenCalledTimes(1);

      // clearDragClickSuppressionSoon expires after 350ms, unless begin restarts it.
      act(() => result.current.beginDragClickSuppression());
      act(() => result.current.clearDragClickSuppressionSoon());
      act(() => vi.advanceTimersByTime(300));
      act(() => result.current.beginDragClickSuppression());
      act(() => vi.advanceTimersByTime(300));
      expect(result.current.consumeDragClickSuppression()).toBe(true);
      expect(result.current.consumeDragClickSuppression()).toBe(false);

      act(() => result.current.beginDragClickSuppression());
      act(() => result.current.clearDragClickSuppressionSoon());
      act(() => vi.advanceTimersByTime(350));
      expect(result.current.consumeDragClickSuppression()).toBe(false);
    } finally {
      document.removeEventListener("click", downstream);
      unmount();
    }
  });
});

describe("useReorderDnd", () => {
  it("restricts vertical axis transforms to x=0 and leaves free axis unrestricted", () => {
    const vertical = renderHook(() =>
      useReorderDnd({ onDragEnd: vi.fn(), axis: "vertical" }),
    );
    const modifier = vertical.result.current.dndContextProps.modifiers?.[0];
    expect(modifier).toBeDefined();
    expect(
      modifier?.({
        activatorEvent: null,
        active: null,
        activeNodeRect: null,
        draggingNodeRect: null,
        containerNodeRect: null,
        over: null,
        overlayNodeRect: null,
        scrollableAncestors: [],
        scrollableAncestorRects: [],
        transform: { x: 42, y: 18, scaleX: 1, scaleY: 1 },
        windowRect: null,
      }),
    ).toEqual({ x: 0, y: 18, scaleX: 1, scaleY: 1 });

    const free = renderHook(() =>
      useReorderDnd({ onDragEnd: vi.fn(), axis: "free" }),
    );
    const otherFree = renderHook(() =>
      useReorderDnd({ onDragEnd: vi.fn(), axis: "free" }),
    );
    expect(free.result.current.dndContextProps.modifiers).toEqual([]);
    expect(free.result.current.dndContextProps.modifiers).not.toBe(
      otherFree.result.current.dndContextProps.modifiers,
    );
  });

  it("registers no global drag-recovery listeners while idle and cleans up after drag", () => {
    const docAdd = vi.spyOn(document, "addEventListener");
    const winAdd = vi.spyOn(window, "addEventListener");
    const winRemove = vi.spyOn(window, "removeEventListener");

    const { result } = renderHook(() => useReorderDnd({ onDragEnd: vi.fn() }));
    expect(docAdd.mock.calls.filter(([type]) => type === "keydown")).toEqual(
      [],
    );
    expect(winAdd.mock.calls.filter(([type]) => type === "mouseup")).toEqual(
      [],
    );

    act(() => result.current.dndContextProps.onDragStart?.(MOUSE_DRAG_START));
    expect(
      docAdd.mock.calls.filter(([type]) => type === "keydown"),
    ).toHaveLength(1);
    expect(
      winAdd.mock.calls.filter(([type]) => type === "mouseup"),
    ).toHaveLength(1);

    act(() =>
      result.current.dndContextProps.onDragEnd?.({
        active: MOUSE_DRAG_START.active,
        over: null,
      } as never),
    );
    expect(
      winRemove.mock.calls.filter(([type]) => type === "mouseup"),
    ).toHaveLength(1);
  });

  it("keeps active drag recovery intact when onDragCancel changes identity mid-drag", () => {
    const firstCancel = vi.fn();
    const secondCancel = vi.fn();
    const { result, rerender } = renderHook(
      ({ onDragCancel }) => useReorderDnd({ onDragEnd: vi.fn(), onDragCancel }),
      { initialProps: { onDragCancel: firstCancel } },
    );

    act(() => result.current.dndContextProps.onDragStart?.(MOUSE_DRAG_START));
    rerender({ onDragCancel: secondCancel });

    act(() => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { code: "Escape", bubbles: true }),
      );
    });

    expect(firstCancel).not.toHaveBeenCalled();
    expect(secondCancel).toHaveBeenCalledTimes(1);
  });

  it("swallows a post-drag React click capture via onClickCapture", () => {
    const { result } = renderHook(() => useReorderDnd({ onDragEnd: vi.fn() }));
    act(() => result.current.dndContextProps.onDragStart?.(MOUSE_DRAG_START));

    const preventDefault = vi.fn();
    const stopPropagation = vi.fn();
    act(() => {
      result.current.onClickCapture({
        preventDefault,
        stopPropagation,
      } as never);
    });
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(stopPropagation).toHaveBeenCalledTimes(1);

    // Subsequent capture click is not suppressed.
    preventDefault.mockClear();
    stopPropagation.mockClear();
    act(() => {
      result.current.onClickCapture({
        preventDefault,
        stopPropagation,
      } as never);
    });
    expect(preventDefault).not.toHaveBeenCalled();
    expect(stopPropagation).not.toHaveBeenCalled();
  });
});
