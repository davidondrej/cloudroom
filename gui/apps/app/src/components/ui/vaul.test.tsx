// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import * as Vaul from "@cloudroom/shared-ui/lib/vaul";
import { installPluginRuntime } from "@/lib/plugin-frontend";

const origSetPointerCapture = HTMLElement.prototype.setPointerCapture;
const origGetComputedStyle = window.getComputedStyle;
const origGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;

beforeEach(() => {
  HTMLElement.prototype.setPointerCapture = vi.fn();
  HTMLElement.prototype.getBoundingClientRect = function () {
    if (this.hasAttribute("data-vaul-drawer")) {
      return {
        top: 200,
        left: 0,
        right: 320,
        bottom: 600,
        width: 320,
        height: 400,
        x: 0,
        y: 200,
        toJSON() {},
      };
    }
    return origGetBoundingClientRect.call(this);
  };
  window.getComputedStyle = ((el: Element) => {
    const base = origGetComputedStyle.call(window, el);
    return new Proxy(base, {
      get(target, prop) {
        if (prop === "transform") {
          const raw =
            (el as HTMLElement | null)?.style?.transform ||
            target.transform ||
            "";
          const t3d = raw.match(
            /translate3d\(\s*([-\d.]+)(?:px)?\s*,\s*([-\d.]+)(?:px)?\s*,\s*([-\d.]+)(?:px)?\s*\)/,
          );
          if (t3d) {
            return `matrix(1, 0, 0, 1, ${parseFloat(t3d[1]!)}, ${parseFloat(t3d[2]!)})`;
          }
          return raw || "none";
        }
        const v = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
  }) as typeof window.getComputedStyle;
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  HTMLElement.prototype.setPointerCapture = origSetPointerCapture;
  HTMLElement.prototype.getBoundingClientRect = origGetBoundingClientRect;
  window.getComputedStyle = origGetComputedStyle;
  document.body.innerHTML = "";
  document.body.style.cssText = "";
  document.documentElement.style.scrollBehavior = "";
});

describe("vaul local port", () => {
  it("exposes the full vaul 1.1.2 runtime surface and injects styles", () => {
    expect(Object.keys(Vaul).sort()).toEqual([
      "Content",
      "Drawer",
      "Handle",
      "NestedRoot",
      "Overlay",
      "Portal",
      "Root",
    ]);
    expect(Object.keys(Vaul.Drawer).sort()).toEqual([
      "Close",
      "Content",
      "Description",
      "Handle",
      "NestedRoot",
      "Overlay",
      "Portal",
      "Root",
      "Title",
      "Trigger",
    ]);
    expect(Vaul.Overlay.displayName).toBe("Drawer.Overlay");
    expect(Vaul.Content.displayName).toBe("Drawer.Content");
    expect(Vaul.Handle.displayName).toBe("Drawer.Handle");
    expect(Vaul.Drawer.Trigger).toBe(DialogPrimitive.Trigger);
    expect(Vaul.Drawer.Close).toBe(DialogPrimitive.Close);
    expect(Vaul.Drawer.Title).toBe(DialogPrimitive.Title);
    expect(Vaul.Drawer.Description).toBe(DialogPrimitive.Description);

    const styleText = Array.from(document.head.querySelectorAll("style"))
      .map((el) => el.textContent ?? "")
      .join("\n");
    expect(styleText).toContain("[data-vaul-drawer]");
    expect(styleText).toContain("@keyframes slideFromBottom");

    installPluginRuntime();
    expect(
      (globalThis as { __roomPluginRuntime?: { vaul?: unknown } })
        .__roomPluginRuntime?.vaul,
    ).toBe(Vaul);
  });

  it("opens, drags with reset/dampening, and closes past threshold or fast flick", () => {
    vi.useFakeTimers();
    const onOpenChange = vi.fn();
    const onClose = vi.fn();
    const onRelease = vi.fn();
    const onAnimationEnd = vi.fn();

    render(
      <div data-vaul-drawer-wrapper="">
        <Vaul.Drawer.Root
          defaultOpen
          shouldScaleBackground
          onOpenChange={onOpenChange}
          onClose={onClose}
          onRelease={onRelease}
          onAnimationEnd={onAnimationEnd}
        >
          <Vaul.Drawer.Portal>
            <Vaul.Drawer.Overlay />
            <Vaul.Drawer.Content>
              <Vaul.Drawer.Handle />
              <Vaul.Drawer.Title>Sheet</Vaul.Drawer.Title>
              <Vaul.Drawer.Description>Body</Vaul.Drawer.Description>
            </Vaul.Drawer.Content>
          </Vaul.Drawer.Portal>
        </Vaul.Drawer.Root>
      </div>,
    );

    act(() => {
      vi.advanceTimersByTime(600);
    });
    const drawer = document.querySelector("[data-vaul-drawer]") as HTMLElement;
    expect(drawer).not.toBeNull();
    expect(drawer.getAttribute("data-vaul-drawer-direction")).toBe("bottom");
    expect(document.body.style.background).toBe("black");

    // Slow short drag resets back to 0
    act(() => {
      fireEvent.pointerDown(drawer, {
        pointerId: 1,
        pointerType: "touch",
        clientX: 100,
        clientY: 200,
      });
    });
    act(() => {
      vi.advanceTimersByTime(400);
      fireEvent.pointerMove(drawer, {
        pointerId: 1,
        pointerType: "touch",
        clientX: 100,
        clientY: 230,
      });
    });
    expect(drawer.style.transform).toBe("translate3d(0, 30px, 0)");

    act(() => {
      vi.advanceTimersByTime(400);
      fireEvent.pointerUp(drawer, {
        pointerId: 1,
        pointerType: "touch",
        clientX: 100,
        clientY: 230,
      });
    });
    expect(drawer.style.transform).toBe("translate3d(0, 0, 0)");
    expect(onRelease).toHaveBeenLastCalledWith(expect.anything(), true);
    expect(onOpenChange).not.toHaveBeenCalled();

    // Past-threshold slow drag closes the drawer
    act(() => {
      fireEvent.pointerDown(drawer, {
        pointerId: 2,
        pointerType: "touch",
        clientX: 100,
        clientY: 200,
      });
    });
    act(() => {
      vi.advanceTimersByTime(500);
      fireEvent.pointerMove(drawer, {
        pointerId: 2,
        pointerType: "touch",
        clientX: 100,
        clientY: 360,
      });
    });
    act(() => {
      vi.advanceTimersByTime(500);
      fireEvent.pointerUp(drawer, {
        pointerId: 2,
        pointerType: "touch",
        clientX: 100,
        clientY: 360,
      });
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onRelease).toHaveBeenLastCalledWith(expect.anything(), false);
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(onAnimationEnd).toHaveBeenCalledWith(false);
  });

  it("cycles snap points from Handle click and respects dismissible and modal=false", () => {
    vi.useFakeTimers();
    const snaps: Array<string | number | null> = [];
    const onOpenChange = vi.fn();

    render(
      <Vaul.Drawer.Root
        defaultOpen
        modal={false}
        snapPoints={["150px", 0.5, 1]}
        fadeFromIndex={1}
        setActiveSnapPoint={(sp) => snaps.push(sp)}
        onOpenChange={onOpenChange}
      >
        <Vaul.Drawer.Portal>
          <Vaul.Drawer.Overlay />
          <Vaul.Drawer.Content>
            <Vaul.Drawer.Handle />
            <Vaul.Drawer.Title>Snaps</Vaul.Drawer.Title>
          </Vaul.Drawer.Content>
        </Vaul.Drawer.Portal>
      </Vaul.Drawer.Root>,
    );

    // Non-modal drawer suppresses overlay
    expect(document.querySelector("[data-vaul-overlay]")).toBeNull();
    const drawer = document.querySelector("[data-vaul-drawer]") as HTMLElement;
    expect(drawer.getAttribute("data-vaul-snap-points")).toBe("true");

    const handle = document.querySelector("[data-vaul-handle]") as HTMLElement;
    for (let i = 0; i < 3; i++) {
      act(() => {
        fireEvent.click(handle);
        vi.advanceTimersByTime(150);
      });
    }
    expect(snaps).toContain(0.5);
    expect(snaps).toContain(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("scales parent drawer when NestedRoot opens and restores on close", () => {
    vi.useFakeTimers();
    render(
      <Vaul.Drawer.Root defaultOpen>
        <Vaul.Drawer.Portal>
          <Vaul.Drawer.Overlay />
          <Vaul.Drawer.Content>
            <Vaul.Drawer.Title>Outer</Vaul.Drawer.Title>
            <Vaul.Drawer.NestedRoot>
              <Vaul.Drawer.Trigger type="button" data-testid="open-nested">
                Open Nested
              </Vaul.Drawer.Trigger>
              <Vaul.Drawer.Portal>
                <Vaul.Drawer.Overlay />
                <Vaul.Drawer.Content>
                  <Vaul.Drawer.Title>Inner</Vaul.Drawer.Title>
                  <Vaul.Drawer.Close type="button" data-testid="close-nested">
                    Close Nested
                  </Vaul.Drawer.Close>
                </Vaul.Drawer.Content>
              </Vaul.Drawer.Portal>
            </Vaul.Drawer.NestedRoot>
          </Vaul.Drawer.Content>
        </Vaul.Drawer.Portal>
      </Vaul.Drawer.Root>,
    );

    const outer = document.querySelector("[data-vaul-drawer]") as HTMLElement;
    expect(outer.style.transform).toBe("");

    act(() => {
      fireEvent.click(
        document.querySelector('[data-testid="open-nested"]') as HTMLElement,
      );
    });

    expect(document.querySelectorAll("[data-vaul-drawer]").length).toBe(2);
    expect(outer.style.transform).toContain("scale(");
    expect(outer.style.transform).toContain("-16px");

    act(() => {
      fireEvent.click(
        document.querySelector('[data-testid="close-nested"]') as HTMLElement,
      );
    });
    expect(outer.style.transform).toContain("scale(1)");
  });
});
