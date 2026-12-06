// @vitest-environment jsdom
import * as React from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import * as PopoverPrimitive from "@radix-ui/react-popover";
import * as TooltipPrimitive from "@cloudroom/shared-ui/lib/tooltip-primitive";
import { afterEach, describe, expect, it, vi } from "vitest";

function rect(x: number, y: number, width: number, height: number): DOMRect {
  return {
    x,
    y,
    width,
    height,
    top: y,
    left: x,
    right: x + width,
    bottom: y + height,
    toJSON() {
      return this;
    },
  } as DOMRect;
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  document.body.style.pointerEvents = "";
});

describe("tooltip-primitive", () => {
  it("exposes exact Radix exports, displayNames, and scopeName", () => {
    expect(Object.keys(TooltipPrimitive).sort()).toEqual([
      "Arrow",
      "Content",
      "Portal",
      "Provider",
      "Root",
      "Tooltip",
      "TooltipArrow",
      "TooltipContent",
      "TooltipPortal",
      "TooltipProvider",
      "TooltipTrigger",
      "Trigger",
      "createTooltipScope",
    ]);
    expect(TooltipPrimitive.Provider.displayName).toBe("TooltipProvider");
    expect(TooltipPrimitive.Root.displayName).toBe("Tooltip");
    expect(TooltipPrimitive.Trigger.displayName).toBe("TooltipTrigger");
    expect(TooltipPrimitive.Portal.displayName).toBe("TooltipPortal");
    expect(TooltipPrimitive.Content.displayName).toBe("TooltipContent");
    expect(TooltipPrimitive.Arrow.displayName).toBe("TooltipArrow");
    expect(TooltipPrimitive.createTooltipScope.scopeName).toBe("Tooltip");
  });

  it("handles delayDuration, skipDelayDuration, single active tooltip, and touch ignore", () => {
    vi.useFakeTimers();
    const onOpenA = vi.fn();
    const onOpenB = vi.fn();
    render(
      <TooltipPrimitive.Provider delayDuration={200} skipDelayDuration={300}>
        <TooltipPrimitive.Root onOpenChange={onOpenA}>
          <TooltipPrimitive.Trigger>First</TooltipPrimitive.Trigger>
          <TooltipPrimitive.Portal>
            <TooltipPrimitive.Content data-testid="tip-a">
              Tip A
            </TooltipPrimitive.Content>
          </TooltipPrimitive.Portal>
        </TooltipPrimitive.Root>
        <TooltipPrimitive.Root onOpenChange={onOpenB}>
          <TooltipPrimitive.Trigger>Second</TooltipPrimitive.Trigger>
          <TooltipPrimitive.Portal>
            <TooltipPrimitive.Content data-testid="tip-b">
              Tip B
            </TooltipPrimitive.Content>
          </TooltipPrimitive.Portal>
        </TooltipPrimitive.Root>
      </TooltipPrimitive.Provider>,
    );

    const first = screen.getByRole("button", { name: "First" });
    const second = screen.getByRole("button", { name: "Second" });

    // Touch pointerMove must not open tooltip
    fireEvent.pointerMove(first, { pointerType: "touch" });
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(screen.queryByTestId("tip-a")).toBeNull();

    // Mouse hover opens after delayDuration with delayed-open state
    fireEvent.pointerMove(first, { pointerType: "mouse" });
    act(() => {
      vi.advanceTimersByTime(199);
    });
    expect(screen.queryByTestId("tip-a")).toBeNull();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.getByTestId("tip-a").getAttribute("data-state")).toBe(
      "delayed-open",
    );
    expect(first.getAttribute("data-state")).toBe("delayed-open");
    expect(onOpenA).toHaveBeenCalledWith(true);

    // Moving to second tooltip while skipDelayDuration is active opens instantly
    // and closes the first tooltip via the document tooltip.open broadcast.
    fireEvent.pointerMove(second, { pointerType: "mouse" });
    expect(screen.getByTestId("tip-b").getAttribute("data-state")).toBe(
      "instant-open",
    );
    expect(screen.queryByTestId("tip-a")).toBeNull();
    expect(onOpenA).toHaveBeenCalledWith(false);
    expect(onOpenB).toHaveBeenCalledWith(true);

    // After closing and waiting past skipDelayDuration, delay applies again
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("tip-b")).toBeNull();
    act(() => {
      vi.advanceTimersByTime(301);
    });
    fireEvent.pointerLeave(second, { pointerType: "mouse" });
    fireEvent.pointerMove(second, { pointerType: "mouse" });
    expect(screen.queryByTestId("tip-b")).toBeNull();
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(screen.getByTestId("tip-b").getAttribute("data-state")).toBe(
      "delayed-open",
    );
  });

  it("keeps tooltip open while pointer transits inside grace-area hull and closes outside", () => {
    render(
      <TooltipPrimitive.Provider delayDuration={0}>
        <TooltipPrimitive.Root defaultOpen>
          <TooltipPrimitive.Trigger
            ref={(el) => {
              if (el) el.getBoundingClientRect = () => rect(100, 100, 80, 30);
            }}
          >
            Trigger
          </TooltipPrimitive.Trigger>
          <TooltipPrimitive.Portal>
            <TooltipPrimitive.Content
              data-testid="tip"
              ref={(el) => {
                if (el) el.getBoundingClientRect = () => rect(90, 40, 100, 40);
              }}
            >
              Hoverable body
            </TooltipPrimitive.Content>
          </TooltipPrimitive.Portal>
        </TooltipPrimitive.Root>
      </TooltipPrimitive.Provider>,
    );

    const trigger = screen.getByRole("button", { name: "Trigger" });
    const content = screen.getByTestId("tip");

    // Exit trigger upward toward content
    fireEvent.pointerLeave(trigger, { clientX: 140, clientY: 100 });
    // Move through gap between trigger (y=100) and content (y=80) -> stays open
    fireEvent.pointerMove(document, { clientX: 140, clientY: 90 });
    expect(screen.getByTestId("tip")).toBeTruthy();

    // Enter content -> clears grace area, stays open
    fireEvent.pointerMove(content, { clientX: 140, clientY: 60 });
    expect(screen.getByTestId("tip")).toBeTruthy();

    // Exit content and move far away -> closes
    fireEvent.pointerLeave(content, { clientX: 140, clientY: 40 });
    fireEvent.pointerMove(document, { clientX: 500, clientY: 500 });
    expect(screen.queryByTestId("tip")).toBeNull();
  });

  it("supports disableHoverableContent, scroll dismissal, aria-label, asChild, and non-duplicated arrow", () => {
    render(
      <TooltipPrimitive.Provider delayDuration={0} disableHoverableContent>
        <div data-testid="scroller">
          <TooltipPrimitive.Root defaultOpen>
            <TooltipPrimitive.Trigger asChild>
              <button type="button">Slotted trigger</button>
            </TooltipPrimitive.Trigger>
            <TooltipPrimitive.Portal>
              <TooltipPrimitive.Content asChild aria-label="Accessible hint">
                <section data-testid="slotted-content">
                  Visible label
                  <TooltipPrimitive.Arrow data-testid="tip-arrow" />
                </section>
              </TooltipPrimitive.Content>
            </TooltipPrimitive.Portal>
          </TooltipPrimitive.Root>
        </div>
      </TooltipPrimitive.Provider>,
    );

    const content = screen.getByTestId("slotted-content");
    expect(content.tagName).toBe("SECTION");
    expect(screen.getByRole("tooltip").textContent).toBe("Accessible hint");
    // Arrow renders once in visible content and is excluded from VisuallyHidden role="tooltip"
    expect(screen.getAllByTestId("tip-arrow")).toHaveLength(1);
    expect(content.querySelectorAll('[role="tooltip"] svg')).toHaveLength(0);

    // Ancestor scroll closes tooltip
    fireEvent.scroll(screen.getByTestId("scroller"));
    expect(screen.queryByTestId("slotted-content")).toBeNull();
  });

  it("respects preventDefault on onEscapeKeyDown and onPointerDownOutside", () => {
    vi.useFakeTimers();
    let allowEscape = false;
    let allowOutside = false;
    const onEscape = vi.fn((ev: KeyboardEvent) => {
      if (!allowEscape) ev.preventDefault();
    });
    const onOutside = vi.fn((ev: Event) => {
      if (!allowOutside) ev.preventDefault();
    });

    render(
      <div>
        <button type="button">Outside</button>
        <TooltipPrimitive.Provider delayDuration={0}>
          <TooltipPrimitive.Root defaultOpen>
            <TooltipPrimitive.Trigger>Trigger</TooltipPrimitive.Trigger>
            <TooltipPrimitive.Portal>
              <TooltipPrimitive.Content
                data-testid="tip"
                onEscapeKeyDown={onEscape}
                onPointerDownOutside={onOutside}
              >
                Tip
              </TooltipPrimitive.Content>
            </TooltipPrimitive.Portal>
          </TooltipPrimitive.Root>
        </TooltipPrimitive.Provider>
      </div>,
    );

    act(() => {
      vi.advanceTimersByTime(10);
    });

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onEscape).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("tip")).toBeTruthy();

    fireEvent.pointerDown(screen.getByRole("button", { name: "Outside" }));
    expect(onOutside).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("tip")).toBeTruthy();

    allowOutside = true;
    fireEvent.pointerDown(screen.getByRole("button", { name: "Outside" }));
    expect(screen.queryByTestId("tip")).toBeNull();
  });

  it("isolates nested tooltip contexts via createTooltipScope", () => {
    const createOuterScope = TooltipPrimitive.createTooltipScope;
    const useOuterScope = createOuterScope();
    const useInnerScope = createOuterScope();

    function Nested() {
      const outer = useOuterScope(undefined);
      const inner = useInnerScope(undefined);
      return (
        <TooltipPrimitive.Provider {...outer} delayDuration={0}>
          <TooltipPrimitive.Root {...outer} defaultOpen>
            <TooltipPrimitive.Trigger {...outer}>
              Outer
            </TooltipPrimitive.Trigger>
            <TooltipPrimitive.Content {...outer} data-testid="outer-tip">
              <TooltipPrimitive.Provider {...inner} delayDuration={0}>
                <TooltipPrimitive.Root {...inner} defaultOpen={false}>
                  <TooltipPrimitive.Trigger {...inner}>
                    Inner
                  </TooltipPrimitive.Trigger>
                  <TooltipPrimitive.Content {...inner} data-testid="inner-tip">
                    Inner tip
                  </TooltipPrimitive.Content>
                </TooltipPrimitive.Root>
              </TooltipPrimitive.Provider>
            </TooltipPrimitive.Content>
          </TooltipPrimitive.Root>
        </TooltipPrimitive.Provider>
      );
    }

    render(<Nested />);
    expect(screen.getByTestId("outer-tip")).toBeTruthy();
    expect(screen.queryByTestId("inner-tip")).toBeNull();
  });

  describe("LIFO Escape and modal pointerEvents interop with external Radix layers", () => {
    it("closes only the tooltip on first Escape when open inside a modal @radix-ui/react-dialog, then closes dialog on second Escape", () => {
      const onDialogEscape = vi.fn();
      function Demo() {
        const [dialogOpen, setDialogOpen] = React.useState(true);
        const [tipOpen, setTipOpen] = React.useState(false);
        return (
          <TooltipPrimitive.Provider delayDuration={0}>
            <DialogPrimitive.Root
              open={dialogOpen}
              onOpenChange={setDialogOpen}
            >
              <DialogPrimitive.Portal>
                <DialogPrimitive.Content
                  data-testid="dialog"
                  onEscapeKeyDown={onDialogEscape}
                >
                  <DialogPrimitive.Title>Title</DialogPrimitive.Title>
                  <DialogPrimitive.Description>
                    Desc
                  </DialogPrimitive.Description>
                  <TooltipPrimitive.Root
                    open={tipOpen}
                    onOpenChange={setTipOpen}
                  >
                    <TooltipPrimitive.Trigger
                      onClick={() => setTipOpen(true)}
                      data-testid="tip-trigger"
                    >
                      Open tip
                    </TooltipPrimitive.Trigger>
                    <TooltipPrimitive.Portal>
                      <TooltipPrimitive.Content data-testid="tip">
                        Inside modal dialog
                      </TooltipPrimitive.Content>
                    </TooltipPrimitive.Portal>
                  </TooltipPrimitive.Root>
                </DialogPrimitive.Content>
              </DialogPrimitive.Portal>
            </DialogPrimitive.Root>
          </TooltipPrimitive.Provider>
        );
      }

      render(
        <React.StrictMode>
          <Demo />
        </React.StrictMode>,
      );

      expect(screen.getByTestId("dialog")).toBeTruthy();
      expect(document.body.style.pointerEvents).toBe("none");

      // Open tooltip via keyboard focus inside the modal dialog
      fireEvent.focus(screen.getByTestId("tip-trigger"));
      const tip = screen.getByTestId("tip");
      expect(tip).toBeTruthy();
      // Above the modal dialog -> tooltip content stays interactive
      expect(tip.style.pointerEvents).toBe("auto");

      // First Escape closes only the tooltip; dialog stays open and its onEscapeKeyDown does NOT fire
      fireEvent.keyDown(document, { key: "Escape" });
      expect(screen.queryByTestId("tip")).toBeNull();
      expect(screen.getByTestId("dialog")).toBeTruthy();
      expect(onDialogEscape).not.toHaveBeenCalled();

      // Second Escape closes the parent dialog
      fireEvent.keyDown(document, { key: "Escape" });
      expect(onDialogEscape).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId("dialog")).toBeNull();
    });

    it("keeps parent @radix-ui/react-popover open when tooltip prevents Escape", () => {
      const onPopoverEscape = vi.fn();
      function Demo() {
        const [popOpen, setPopOpen] = React.useState(true);
        const [tipOpen, setTipOpen] = React.useState(true);
        return (
          <TooltipPrimitive.Provider delayDuration={0}>
            <PopoverPrimitive.Root open={popOpen} onOpenChange={setPopOpen}>
              <PopoverPrimitive.Trigger>Open pop</PopoverPrimitive.Trigger>
              <PopoverPrimitive.Portal>
                <PopoverPrimitive.Content
                  data-testid="popover"
                  onEscapeKeyDown={onPopoverEscape}
                >
                  <TooltipPrimitive.Root
                    open={tipOpen}
                    onOpenChange={setTipOpen}
                  >
                    <TooltipPrimitive.Trigger>
                      Inside pop
                    </TooltipPrimitive.Trigger>
                    <TooltipPrimitive.Portal>
                      <TooltipPrimitive.Content
                        data-testid="tip"
                        onEscapeKeyDown={(ev) => ev.preventDefault()}
                      >
                        Blocked Escape
                      </TooltipPrimitive.Content>
                    </TooltipPrimitive.Portal>
                  </TooltipPrimitive.Root>
                </PopoverPrimitive.Content>
              </PopoverPrimitive.Portal>
            </PopoverPrimitive.Root>
          </TooltipPrimitive.Provider>
        );
      }

      render(<Demo />);
      expect(screen.getByTestId("popover")).toBeTruthy();
      expect(screen.getByTestId("tip")).toBeTruthy();

      fireEvent.keyDown(document, { key: "Escape" });
      expect(screen.getByTestId("tip")).toBeTruthy();
      expect(screen.getByTestId("popover")).toBeTruthy();
      expect(onPopoverEscape).not.toHaveBeenCalled();
    });

    it("disables tooltip pointerEvents and defers Escape when a modal @radix-ui/react-dialog opens above it", () => {
      function Demo() {
        const [tipOpen, setTipOpen] = React.useState(true);
        const [dialogOpen, setDialogOpen] = React.useState(false);
        return (
          <TooltipPrimitive.Provider delayDuration={0}>
            <button type="button" onClick={() => setDialogOpen(true)}>
              Open modal
            </button>
            <TooltipPrimitive.Root open={tipOpen} onOpenChange={setTipOpen}>
              <TooltipPrimitive.Trigger>Base tip</TooltipPrimitive.Trigger>
              <TooltipPrimitive.Portal>
                <TooltipPrimitive.Content data-testid="tip">
                  Under modal
                </TooltipPrimitive.Content>
              </TooltipPrimitive.Portal>
            </TooltipPrimitive.Root>
            <DialogPrimitive.Root
              open={dialogOpen}
              onOpenChange={setDialogOpen}
            >
              <DialogPrimitive.Portal>
                <DialogPrimitive.Content data-testid="dialog">
                  <DialogPrimitive.Title>Modal</DialogPrimitive.Title>
                  <DialogPrimitive.Description>
                    Above
                  </DialogPrimitive.Description>
                </DialogPrimitive.Content>
              </DialogPrimitive.Portal>
            </DialogPrimitive.Root>
          </TooltipPrimitive.Provider>
        );
      }

      render(<Demo />);
      expect(screen.getByTestId("tip")).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: "Open modal" }));
      expect(screen.getByTestId("dialog")).toBeTruthy();
      expect(screen.getByTestId("tip").style.pointerEvents).toBe("none");

      // First Escape closes the modal dialog above, NOT the tooltip beneath
      fireEvent.keyDown(document, { key: "Escape" });
      expect(screen.queryByTestId("dialog")).toBeNull();
      expect(screen.getByTestId("tip")).toBeTruthy();
      expect(screen.getByTestId("tip").style.pointerEvents).toBe("");

      // Next Escape closes the tooltip now that it is topmost again
      fireEvent.keyDown(document, { key: "Escape" });
      expect(screen.queryByTestId("tip")).toBeNull();
    });
  });
});
