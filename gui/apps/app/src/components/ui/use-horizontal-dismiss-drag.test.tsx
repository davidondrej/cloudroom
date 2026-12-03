// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useHorizontalDismissDrag } from "./use-horizontal-dismiss-drag";

function makeTouch(id: number, clientX: number, clientY: number): Touch {
  return { identifier: id, clientX, clientY } as Touch;
}

function makeTouchList(...touches: Touch[]): TouchList {
  const list = {
    length: touches.length,
    item: (index: number) => touches[index] ?? null,
  };
  touches.forEach((touch, index) => {
    Object.defineProperty(list, index, { value: touch });
  });
  return list as unknown as TouchList;
}

function dispatchTouch(
  target: Element | Window,
  type: "touchstart" | "touchmove" | "touchend" | "touchcancel",
  touch: Touch,
) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperties(event, {
    touches: {
      value:
        type === "touchend" || type === "touchcancel"
          ? makeTouchList()
          : makeTouchList(touch),
    },
    changedTouches: { value: makeTouchList(touch) },
  });
  fireEvent(target, event);
  return event;
}

function dispatchPointer(
  target: Element | Window,
  type: "pointerdown" | "pointermove" | "pointerup",
  clientX: number,
  clientY: number,
  pointerId = 1,
) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperties(event, {
    button: { value: 0 },
    clientX: { value: clientX },
    clientY: { value: clientY },
    pointerId: { value: pointerId },
    pointerType: { value: "touch" },
  });
  fireEvent(target, event);
  return event;
}

function Harness({
  direction = "left",
  dismissTiming = "settled",
  enabled = true,
  suppressClick = false,
  width = 300,
  onClear,
  onDismiss,
  onProgress,
}: {
  direction?: "left" | "right";
  dismissTiming?: "immediate" | "settled";
  enabled?: boolean;
  suppressClick?: boolean;
  width?: number;
  onClear: () => void;
  onDismiss: () => void;
  onProgress: (state: {
    progress: number;
    settling: boolean;
    width: number;
  }) => void;
}) {
  const { beginPointerDrag, beginTouchDrag } = useHorizontalDismissDrag({
    direction,
    dismissTiming,
    enabled,
    getWidth: () => width,
    onClear,
    onDismiss,
    onProgress,
    resetKey: "k",
    suppressClick,
  });

  return (
    <div
      data-testid="surface"
      onPointerDown={beginPointerDrag}
      onTouchStart={beginTouchDrag}
    >
      <div data-testid="scroller">Wide scrollable content</div>
    </div>
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("useHorizontalDismissDrag", () => {
  it("dismisses a fast fling inside the velocity window and snaps back a slow short drag", () => {
    vi.useFakeTimers();
    let now = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);

    const onClear = vi.fn();
    const onDismiss = vi.fn();
    const onProgress = vi.fn();
    render(
      <Harness
        direction="left"
        dismissTiming="settled"
        onClear={onClear}
        onDismiss={onDismiss}
        onProgress={onProgress}
      />,
    );
    const surface = screen.getByTestId("surface");

    // Slow short drag (progress ~0.83, velocity 50 px/s) snaps back to 1.
    dispatchTouch(surface, "touchstart", makeTouch(1, 200, 100));
    now += 1_000;
    dispatchTouch(window, "touchmove", makeTouch(1, 150, 100));
    dispatchTouch(window, "touchend", makeTouch(1, 150, 100));
    expect(onProgress).toHaveBeenLastCalledWith({
      progress: 1,
      settling: true,
      width: 300,
    });
    act(() => vi.advanceTimersByTime(220));
    expect(onDismiss).not.toHaveBeenCalled();

    // Fast fling (progress ~0.83, velocity 2500 px/s) dismisses on settle.
    dispatchTouch(surface, "touchstart", makeTouch(2, 200, 100));
    now += 20;
    dispatchTouch(window, "touchmove", makeTouch(2, 150, 100));
    dispatchTouch(window, "touchend", makeTouch(2, 150, 100));
    expect(onProgress).toHaveBeenLastCalledWith({
      progress: 0,
      settling: true,
      width: 300,
    });
    expect(onDismiss).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(220));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("aborts when the gesture starts inside a horizontal scroller or tracks vertical scrolling", () => {
    const onClear = vi.fn();
    const onDismiss = vi.fn();
    const onProgress = vi.fn();
    render(
      <Harness
        direction="left"
        dismissTiming="immediate"
        onClear={onClear}
        onDismiss={onDismiss}
        onProgress={onProgress}
      />,
    );
    const surface = screen.getByTestId("surface");
    const scroller = screen.getByTestId("scroller");
    scroller.style.overflowX = "auto";
    Object.defineProperty(scroller, "scrollWidth", { value: 600 });
    Object.defineProperty(scroller, "clientWidth", { value: 200 });

    dispatchTouch(scroller, "touchstart", makeTouch(1, 250, 100));
    dispatchTouch(window, "touchmove", makeTouch(1, 50, 100));
    dispatchTouch(window, "touchend", makeTouch(1, 50, 100));
    expect(onProgress).not.toHaveBeenCalled();
    expect(onDismiss).not.toHaveBeenCalled();

    // Vertical drag aborts before horizontal claim.
    dispatchTouch(surface, "touchstart", makeTouch(2, 250, 100));
    dispatchTouch(window, "touchmove", makeTouch(2, 245, 130));
    dispatchTouch(window, "touchmove", makeTouch(2, 50, 130));
    dispatchTouch(window, "touchend", makeTouch(2, 50, 130));
    expect(onProgress).not.toHaveBeenCalled();
  });

  it("upgrades an active pointer session to touch, snaps back on touchcancel, and suppresses trailing click", () => {
    vi.useFakeTimers();
    const onClear = vi.fn();
    const onDismiss = vi.fn();
    const onProgress = vi.fn();
    render(
      <Harness
        direction="left"
        dismissTiming="immediate"
        suppressClick
        onClear={onClear}
        onDismiss={onDismiss}
        onProgress={onProgress}
      />,
    );
    const surface = screen.getByTestId("surface");

    // Pointer session upgraded to touch, then cancelled mid-drag -> settles back to 1.
    dispatchPointer(surface, "pointerdown", 260, 100, 10);
    dispatchTouch(surface, "touchstart", makeTouch(11, 260, 100));
    dispatchTouch(window, "touchmove", makeTouch(11, 140, 100));
    dispatchTouch(window, "touchcancel", makeTouch(11, 140, 100));
    expect(onProgress).toHaveBeenLastCalledWith({
      progress: 1,
      settling: true,
      width: 300,
    });
    expect(onDismiss).not.toHaveBeenCalled();

    // Completed drag with suppressClick eats the trailing click on window.
    const onClick = vi.fn();
    surface.addEventListener("click", onClick);
    dispatchTouch(surface, "touchstart", makeTouch(12, 260, 100));
    dispatchTouch(window, "touchmove", makeTouch(12, 100, 100));
    dispatchTouch(window, "touchend", makeTouch(12, 100, 100));
    expect(onDismiss).toHaveBeenCalledTimes(1);

    fireEvent.click(surface);
    expect(onClick).not.toHaveBeenCalled();
    fireEvent.click(surface);
    expect(onClick).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(400));
  });
});
