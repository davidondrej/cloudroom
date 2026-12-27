// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import * as React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PluginContext } from "@/components/plugin/plugin-context";
import { CompactViewportOverrideProvider } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import { OverlayTriggerHiddenContext } from "@cloudroom/shared-ui/overlay-trigger";
import {
  MobileTrigger,
  PersistentResponsiveDrawerShell,
  stripRadixContentProps,
  useCloseWhileTriggerHidden,
  useResponsiveRoot,
} from "@cloudroom/shared-ui/responsive-overlay";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectScrollDownButton,
  SelectScrollUpButton,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@cloudroom/shared-ui/select";
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@cloudroom/shared-ui/tabs";
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetOverlay,
  SheetTitle,
  SheetTrigger,
} from "../../../../../packages/shared-ui/src/components/ui/sheet";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function expectPluginPortalScope(element: Element | null, pluginId: string) {
  expect(element).not.toBeNull();
  expect(element!.getAttribute("data-room-portaled-overlay")).toBe("");
  expect(element!.getAttribute("data-room-plugin-root")).toBe("");
  expect(element!.getAttribute("data-room-plugin")).toBe(pluginId);
  expect(element!.getAttribute("data-bb-plugin-root")).toBe("");
  expect(element!.getAttribute("data-bb-plugin")).toBe(pluginId);
}

describe("forwardRef and displayName plugin API contract (ADR 0183)", () => {
  it("preserves React.ForwardRefExoticComponent on all 15 forwarded exports", () => {
    const forwardRefSymbol = Symbol.for("react.forward_ref");
    const forwarded: ReadonlyArray<React.ForwardRefExoticComponent<never>> = [
      MobileTrigger,
      SelectTrigger,
      SelectContent,
      SelectLabel,
      SelectItem,
      SelectSeparator,
      SelectScrollUpButton,
      SelectScrollDownButton,
      SheetOverlay,
      SheetContent,
      SheetTitle,
      SheetDescription,
      TabsList,
      TabsTrigger,
      TabsContent,
    ];
    for (const component of forwarded) {
      expect((component as unknown as { $$typeof: symbol }).$$typeof).toBe(
        forwardRefSymbol,
      );
      expect(typeof component.displayName).toBe("string");
      expect(component.displayName!.length).toBeGreaterThan(0);
    }
    expect(MobileTrigger.displayName).toBe("MobileTrigger");
    expect(SheetHeader.displayName).toBe("SheetHeader");
    expect(SheetFooter.displayName).toBe("SheetFooter");
  });
});

describe("responsive-overlay helpers and edge cases", () => {
  it("strips all 16 Radix content props while preserving DOM and custom props", () => {
    const cleaned = stripRadixContentProps({
      id: "panel",
      "data-testid": "keep",
      side: "bottom",
      sideOffset: 4,
      align: "start",
      alignOffset: 2,
      collisionPadding: 8,
      collisionBoundary: null,
      arrowPadding: 4,
      sticky: "partial",
      hideWhenDetached: true,
      avoidCollisions: false,
      onOpenAutoFocus: () => {},
      onCloseAutoFocus: () => {},
      onEscapeKeyDown: () => {},
      onPointerDownOutside: () => {},
      onFocusOutside: () => {},
      onInteractOutside: () => {},
    });
    expect(cleaned).toEqual({ id: "panel", "data-testid": "keep" });
  });

  it("handles MobileTrigger button mode, blur-before-open, defaultPrevented, and asChild without injecting type", () => {
    const onOpenChange = vi.fn();
    const buttonRef = React.createRef<HTMLButtonElement>();
    const { rerender } = render(
      <>
        <input aria-label="Editor" />
        <MobileTrigger
          ref={buttonRef}
          open={false}
          onOpenChange={onOpenChange}
          haspopup="menu"
        >
          Open menu
        </MobileTrigger>
      </>,
    );

    const editor = screen.getByRole("textbox", { name: "Editor" });
    const trigger = screen.getByRole("button", { name: "Open menu" });
    expect(buttonRef.current).toBe(trigger);
    expect(trigger.getAttribute("type")).toBe("button");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
    expect(trigger.getAttribute("data-state")).toBe("closed");
    expect(trigger.className).toContain("select-none");

    const mouseDown = new MouseEvent("mousedown", {
      bubbles: true,
      cancelable: true,
    });
    trigger.dispatchEvent(mouseDown);
    expect(mouseDown.defaultPrevented).toBe(true);

    editor.focus();
    fireEvent.click(trigger);
    expect(document.activeElement).not.toBe(editor);
    expect(onOpenChange).toHaveBeenCalledWith(true);

    onOpenChange.mockClear();
    rerender(
      <>
        <input aria-label="Editor" />
        <MobileTrigger
          open={false}
          onOpenChange={onOpenChange}
          haspopup="dialog"
          onClick={(event) => event.preventDefault()}
        >
          Blocked
        </MobileTrigger>
      </>,
    );
    const blocked = screen.getByRole("button", { name: "Blocked" });
    editor.focus();
    fireEvent.click(blocked);
    expect(document.activeElement).toBe(editor);
    expect(onOpenChange).not.toHaveBeenCalled();

    const childRef = React.createRef<HTMLButtonElement>();
    const childClick = vi.fn();
    rerender(
      <MobileTrigger
        asChild
        ref={childRef}
        open={true}
        onOpenChange={onOpenChange}
        haspopup="dialog"
      >
        <button type="submit" onClick={childClick}>
          Slotted
        </button>
      </MobileTrigger>,
    );
    const slotted = screen.getByRole("button", { name: "Slotted" });
    expect(childRef.current).toBe(slotted);
    expect(slotted.getAttribute("type")).toBe("submit");
    expect(slotted.getAttribute("data-state")).toBe("open");
    fireEvent.click(slotted);
    expect(childClick).toHaveBeenCalledOnce();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("closes once without looping in useCloseWhileTriggerHidden", () => {
    const onOpenChange = vi.fn();
    function Probe({ hidden }: { hidden: boolean }) {
      const ctx = useCloseWhileTriggerHidden({
        isCompactViewport: false,
        open: true,
        onOpenChange: (next) => onOpenChange(next),
      });
      return <output data-testid="probe">{String(ctx.open)}</output>;
    }

    const view = render(
      <OverlayTriggerHiddenContext.Provider value={false}>
        <Probe hidden={false} />
      </OverlayTriggerHiddenContext.Provider>,
    );
    expect(screen.getByTestId("probe").textContent).toBe("true");
    expect(onOpenChange).not.toHaveBeenCalled();

    view.rerender(
      <OverlayTriggerHiddenContext.Provider value={true}>
        <Probe hidden={true} />
      </OverlayTriggerHiddenContext.Provider>,
    );
    expect(screen.getByTestId("probe").textContent).toBe("false");
    expect(onOpenChange).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("manages uncontrolled state and blurs keyboard inputs on compact close in useResponsiveRoot", () => {
    function Probe() {
      const root = useResponsiveRoot(undefined, undefined, true);
      return (
        <>
          <input aria-label="Search" />
          <button
            type="button"
            onClick={() => root.onOpenChange(!root.open)}
            data-open={String(root.open)}
          >
            Toggle
          </button>
        </>
      );
    }

    render(
      <CompactViewportOverrideProvider isCompactViewport={true}>
        <Probe />
      </CompactViewportOverrideProvider>,
    );

    const input = screen.getByRole("textbox", { name: "Search" });
    const button = screen.getByRole("button", { name: "Toggle" });
    expect(button.getAttribute("data-open")).toBe("true");
    input.focus();
    fireEvent.click(button);
    expect(button.getAttribute("data-open")).toBe("false");
    expect(document.activeElement).not.toBe(input);
  });

  it("handles closeOnBackdropClick=false, drag cancel/velocity, fallback settled callback, and Tab edge cases", () => {
    vi.useFakeTimers();
    const onOpenChange = vi.fn();
    const onContentAnimationEnd = vi.fn();
    render(
      <PersistentResponsiveDrawerShell
        open={true}
        onOpenChange={onOpenChange}
        closeOnBackdropClick={false}
        motionDurationMs={100}
        onContentAnimationEnd={onContentAnimationEnd}
        srLabel="Sheet"
      >
        <div tabIndex={-1} data-testid="inner-container">
          Inner
        </div>
        <button type="button">First</button>
        <button type="button" aria-hidden="true">
          Hidden
        </button>
        <button type="button">Second</button>
      </PersistentResponsiveDrawerShell>,
    );

    const backdrop = document.querySelector<HTMLElement>(
      "[data-persistent-drawer-backdrop]",
    )!;
    const panel = document.querySelector<HTMLElement>(
      "[data-persistent-drawer-content]",
    )!;
    const handle = document.querySelector<HTMLElement>(
      "[data-persistent-drawer-handle]",
    )!;
    Object.defineProperty(panel, "clientHeight", {
      configurable: true,
      value: 400,
    });
    handle.setPointerCapture = vi.fn();

    fireEvent.click(backdrop);
    expect(onOpenChange).not.toHaveBeenCalled();

    // Settled fallback fires once after motionDurationMs + 50, then transitionEnd is deduped.
    act(() => vi.advanceTimersByTime(150));
    expect(onContentAnimationEnd).toHaveBeenCalledTimes(1);
    expect(onContentAnimationEnd).toHaveBeenCalledWith(true);
    fireEvent.transitionEnd(panel, { propertyName: "transform" });
    expect(onContentAnimationEnd).toHaveBeenCalledTimes(1);

    // Tab from a non-focusable tabIndex=-1 child inside panel focuses First; skips aria-hidden.
    const inner = screen.getByTestId("inner-container");
    inner.focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "First" }),
    );
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Second" }),
    );
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "First" }),
    );

    // Legacy [data-bb-portaled-overlay] child keeps Tab focus.
    const legacyOverlay = document.createElement("button");
    legacyOverlay.setAttribute("data-bb-portaled-overlay", "");
    document.body.appendChild(legacyOverlay);
    legacyOverlay.focus();
    try {
      fireEvent.keyDown(legacyOverlay, { key: "Tab" });
      expect(document.activeElement).toBe(legacyOverlay);
    } finally {
      legacyOverlay.remove();
    }

    // Cancelled drag snaps back without closing.
    fireEvent.pointerDown(handle, { button: 0, clientY: 100, pointerId: 1 });
    fireEvent.pointerMove(handle, { clientY: 260, pointerId: 1 });
    fireEvent.pointerCancel(handle, { clientY: 260, pointerId: 1 });
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(panel.style.transform).toBe("translate3d(0, 0px, 0)");

    // Fast downward flick closes even below distance threshold.
    let now = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    fireEvent.pointerDown(handle, { button: 0, clientY: 100, pointerId: 2 });
    now = 1_020;
    fireEvent.pointerMove(handle, { clientY: 140, pointerId: 2 }); // 2000 px/s
    fireEvent.pointerUp(handle, { clientY: 140, pointerId: 2 });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});

describe("Select", () => {
  it("renders trigger, scoped popper/item-aligned content, group/label/separator, and selects values", () => {
    const onValueChange = vi.fn();
    const triggerRef = React.createRef<HTMLButtonElement>();
    const contentRef = React.createRef<HTMLDivElement>();
    const labelRef = React.createRef<HTMLDivElement>();
    const itemRef = React.createRef<HTMLDivElement>();
    const separatorRef = React.createRef<HTMLDivElement>();

    const { baseElement, rerender } = render(
      <PluginContext.Provider value="select-plugin">
        <Select open value="alpha" onValueChange={onValueChange}>
          <SelectTrigger ref={triggerRef} aria-label="Choose option">
            <SelectValue placeholder="Pick one" />
          </SelectTrigger>
          <SelectContent ref={contentRef} data-testid="select-content">
            <SelectGroup>
              <SelectLabel ref={labelRef}>Options</SelectLabel>
              <SelectItem ref={itemRef} value="alpha">
                Alpha
              </SelectItem>
              <SelectSeparator ref={separatorRef} data-testid="select-sep" />
              <SelectItem value="beta">Beta</SelectItem>
            </SelectGroup>
          </SelectContent>
        </Select>
      </PluginContext.Provider>,
    );

    expect(triggerRef.current).toBeInstanceOf(HTMLButtonElement);
    expect(contentRef.current).toBeInstanceOf(HTMLDivElement);
    expect(labelRef.current?.textContent).toBe("Options");
    expect(itemRef.current).toBeInstanceOf(HTMLDivElement);
    expect(separatorRef.current).toBe(screen.getByTestId("select-sep"));

    const content = screen.getByTestId("select-content");
    expectPluginPortalScope(content, "select-plugin");
    expect(content.className).toContain("data-[side=bottom]:translate-y-1");
    expect(baseElement.querySelector('[data-icon="Check"]')).not.toBeNull();

    rerender(
      <Select open value="alpha" onValueChange={onValueChange}>
        <SelectTrigger aria-label="Choose option">
          <SelectValue />
        </SelectTrigger>
        <SelectContent position="item-aligned" data-testid="select-content">
          <SelectItem value="alpha">Alpha</SelectItem>
        </SelectContent>
      </Select>,
    );
    expect(screen.getByTestId("select-content").className).not.toContain(
      "data-[side=bottom]:translate-y-1",
    );
  });
});

describe("Sheet", () => {
  it("renders default right side, side=null without side classes, left side, portal scope, refs, and close button", () => {
    const onOpenChange = vi.fn();
    const contentRef = React.createRef<HTMLDivElement>();
    const titleRef = React.createRef<HTMLHeadingElement>();
    const descRef = React.createRef<HTMLParagraphElement>();

    const { baseElement, rerender } = render(
      <PluginContext.Provider value="sheet-plugin">
        <Sheet open onOpenChange={onOpenChange}>
          <SheetTrigger>Open</SheetTrigger>
          <SheetContent ref={contentRef} data-testid="sheet">
            <SheetHeader>
              <SheetTitle ref={titleRef}>Panel Title</SheetTitle>
              <SheetDescription ref={descRef}>Panel Copy</SheetDescription>
            </SheetHeader>
            <SheetFooter>
              <SheetClose>Done</SheetClose>
            </SheetFooter>
          </SheetContent>
        </Sheet>
      </PluginContext.Provider>,
    );

    const dialog = screen.getByTestId("sheet");
    expect(contentRef.current).toBe(dialog);
    expect(titleRef.current?.textContent).toBe("Panel Title");
    expect(descRef.current?.textContent).toBe("Panel Copy");
    expect(dialog.className).toContain("right-0");
    expectPluginPortalScope(dialog, "sheet-plugin");
    expect(
      baseElement.querySelectorAll('[data-room-plugin="sheet-plugin"]').length,
    ).toBe(2);

    // Explicit side={null} matches cva: no side-specific positioning classes applied.
    rerender(
      <Sheet open onOpenChange={onOpenChange}>
        <SheetContent side={null} data-testid="sheet">
          <SheetTitle>Neutral Panel</SheetTitle>
        </SheetContent>
      </Sheet>,
    );
    const nullSide = screen.getByTestId("sheet");
    expect(nullSide.className).not.toContain("right-0");
    expect(nullSide.className).not.toContain("left-0");
    expect(nullSide.className).not.toContain("top-0");
    expect(nullSide.className).not.toContain("bottom-0");

    rerender(
      <Sheet open onOpenChange={onOpenChange}>
        <SheetContent side="left" data-testid="sheet">
          <SheetTitle>Left Panel</SheetTitle>
        </SheetContent>
      </Sheet>,
    );
    expect(screen.getByTestId("sheet").className).toContain("left-0");
    expect(screen.getByTestId("sheet").hasAttribute("data-room-plugin")).toBe(
      false,
    );

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});

describe("Tabs", () => {
  it("switches active tab panels, respects disabled triggers, and forwards refs", () => {
    const listRef = React.createRef<HTMLDivElement>();
    const triggerRef = React.createRef<HTMLButtonElement>();
    const contentRef = React.createRef<HTMLDivElement>();

    render(
      <Tabs defaultValue="one">
        <TabsList ref={listRef}>
          <TabsTrigger ref={triggerRef} value="one">
            First tab
          </TabsTrigger>
          <TabsTrigger value="two">Second tab</TabsTrigger>
          <TabsTrigger value="three" disabled>
            Disabled tab
          </TabsTrigger>
        </TabsList>
        <TabsContent ref={contentRef} value="one">
          Panel One
        </TabsContent>
        <TabsContent value="two">Panel Two</TabsContent>
      </Tabs>,
    );

    expect(listRef.current).toBe(screen.getByRole("tablist"));
    expect(triggerRef.current).toBe(
      screen.getByRole("tab", { name: "First tab" }),
    );
    expect(contentRef.current).toBe(screen.getByRole("tabpanel"));
    expect(screen.getByText("Panel One")).toBeTruthy();

    fireEvent.mouseDown(screen.getByRole("tab", { name: "Second tab" }));
    expect(
      screen
        .getByRole("tab", { name: "Second tab" })
        .getAttribute("data-state"),
    ).toBe("active");
    expect(screen.getByText("Panel Two")).toBeTruthy();

    const disabledTab = screen.getByRole("tab", { name: "Disabled tab" });
    fireEvent.mouseDown(disabledTab);
    expect(disabledTab.getAttribute("data-state")).toBe("inactive");
  });
});
