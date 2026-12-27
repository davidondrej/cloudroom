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
import {
  ContextMenu,
  ContextMenuCheckboxItem,
  ContextMenuContent,
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuRadioGroup,
  ContextMenuRadioItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@cloudroom/shared-ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@cloudroom/shared-ui/dropdown-menu";
import { CompactViewportOverrideProvider } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import {
  OverlayCloseFocusContext,
  OverlayTriggerHiddenContext,
} from "@cloudroom/shared-ui/overlay-trigger";
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverTrigger,
} from "@cloudroom/shared-ui/popover";
import {
  Menubar,
  MenubarCheckboxItem,
  MenubarContent,
  MenubarGroup,
  MenubarItem,
  MenubarLabel,
  MenubarMenu,
  MenubarRadioGroup,
  MenubarRadioItem,
  MenubarSeparator,
  MenubarShortcut,
  MenubarSub,
  MenubarSubContent,
  MenubarSubTrigger,
  MenubarTrigger,
} from "../../../../../packages/shared-ui/src/components/ui/menubar";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function dispatchCancelableMouseDown(target: Element) {
  const event = new MouseEvent("mousedown", {
    bubbles: true,
    cancelable: true,
  });
  target.dispatchEvent(event);
  return event;
}

function expectPluginPortalScope(element: Element | null, pluginId: string) {
  expect(element).not.toBeNull();
  expect(element!.getAttribute("data-room-portaled-overlay")).toBe("");
  expect(element!.getAttribute("data-room-plugin-root")).toBe("");
  expect(element!.getAttribute("data-room-plugin")).toBe(pluginId);
  expect(element!.getAttribute("data-bb-plugin-root")).toBe("");
  expect(element!.getAttribute("data-bb-plugin")).toBe(pluginId);
}

describe("forwardRef plugin API contract (ADR 0183)", () => {
  it("preserves React.ForwardRefExoticComponent on all 31 forwarded components", () => {
    const forwardRefSymbol = Symbol.for("react.forward_ref");
    const forwarded: ReadonlyArray<React.ForwardRefExoticComponent<never>> = [
      PopoverTrigger,
      PopoverContent,
      PopoverAnchor,
      DropdownMenuTrigger,
      DropdownMenuContent,
      DropdownMenuItem,
      DropdownMenuCheckboxItem,
      DropdownMenuRadioItem,
      DropdownMenuLabel,
      DropdownMenuSeparator,
      DropdownMenuGroup,
      DropdownMenuSubTrigger,
      DropdownMenuSubContent,
      ContextMenuSubTrigger,
      ContextMenuSubContent,
      ContextMenuContent,
      ContextMenuItem,
      ContextMenuCheckboxItem,
      ContextMenuRadioItem,
      ContextMenuLabel,
      ContextMenuSeparator,
      Menubar,
      MenubarTrigger,
      MenubarSubTrigger,
      MenubarSubContent,
      MenubarContent,
      MenubarItem,
      MenubarCheckboxItem,
      MenubarRadioItem,
      MenubarLabel,
      MenubarSeparator,
    ];

    expect(forwarded).toHaveLength(31);
    for (const component of forwarded) {
      expect(component.$$typeof).toBe(forwardRefSymbol);
    }
  });
});

describe("DropdownMenu rewrite", () => {
  it("blurs active text input on trigger mousedown, tracks last-hovered items, forwards refs with cleanup, and hides when trigger is hidden", () => {
    const triggerRef = React.createRef<HTMLButtonElement>();
    const itemRef = React.createRef<HTMLDivElement>();
    const separatorRef = React.createRef<HTMLHRElement>();
    const contentNodes: Array<HTMLDivElement | null> = [];
    const contentCleanup = vi.fn();
    const contentRef = (node: HTMLDivElement | null) => {
      contentNodes.push(node);
      return contentCleanup;
    };
    const onPointerEnter = vi.fn();
    const onKeyDown = vi.fn();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const renderMenu = (hidden: boolean, open: boolean) => (
      <OverlayTriggerHiddenContext value={hidden}>
        <input aria-label="Composer" />
        <DropdownMenu open={open}>
          <DropdownMenuTrigger ref={triggerRef}>Actions</DropdownMenuTrigger>
          <DropdownMenuContent ref={contentRef}>
            <DropdownMenuLabel inset>Section</DropdownMenuLabel>
            <DropdownMenuItem
              ref={itemRef}
              onPointerEnter={onPointerEnter}
              onKeyDown={onKeyDown}
            >
              Rename
              <DropdownMenuShortcut>R</DropdownMenuShortcut>
            </DropdownMenuItem>
            <DropdownMenuItem variant="destructive">Delete</DropdownMenuItem>
            <DropdownMenuSeparator ref={separatorRef} />
            <DropdownMenuCheckboxItem checked>Pinned</DropdownMenuCheckboxItem>
            <DropdownMenuRadioGroup value="a">
              <DropdownMenuRadioItem value="a">Alpha</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </OverlayTriggerHiddenContext>
    );

    const view = render(renderMenu(false, false));
    const input = screen.getByRole("textbox", { name: "Composer" });
    input.focus();
    expect(document.activeElement).toBe(input);

    const trigger = screen.getByRole("button", { name: "Actions" });
    expect(triggerRef.current).toBe(trigger);
    const md = dispatchCancelableMouseDown(trigger);
    expect(md.defaultPrevented).toBe(true);
    expect(document.activeElement).not.toBe(input);

    view.rerender(renderMenu(false, true));
    expect(contentNodes.at(-1)).toBeInstanceOf(HTMLDivElement);
    expect(itemRef.current).toBeInstanceOf(HTMLDivElement);
    expect(separatorRef.current).toBeInstanceOf(HTMLDivElement);
    expect(separatorRef.current?.getAttribute("role")).toBe("separator");

    const rename = screen.getByRole("menuitem", { name: /Rename/ });
    const remove = screen.getByRole("menuitem", { name: "Delete" });
    expect(remove.className).toContain("text-destructive");

    fireEvent.pointerEnter(rename);
    expect(onPointerEnter).toHaveBeenCalledTimes(1);
    expect(rename.hasAttribute("data-last-hovered")).toBe(true);

    fireEvent.keyDown(rename, { key: "ArrowDown" });
    expect(onKeyDown).toHaveBeenCalledTimes(1);
    expect(rename.hasAttribute("data-last-hovered")).toBe(false);

    view.rerender(renderMenu(true, true));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(contentCleanup).toHaveBeenCalledTimes(1);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("handles compact triggers, item selection/defaultPrevented, checkbox states, disabled items, and null radio items", () => {
    vi.useFakeTimers();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    for (const asChild of [false, true]) {
      const view = render(
        <CompactViewportOverrideProvider isCompactViewport>
          <DropdownMenu>
            {asChild ? (
              <DropdownMenuTrigger asChild>
                <button type="button">Compact menu</button>
              </DropdownMenuTrigger>
            ) : (
              <DropdownMenuTrigger>Compact menu</DropdownMenuTrigger>
            )}
            <DropdownMenuContent mobileTitle="Compact sheet">
              <DropdownMenuItem>Only action</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </CompactViewportOverrideProvider>,
      );

      const trigger = screen.getByRole("button", { name: "Compact menu" });
      expect(dispatchCancelableMouseDown(trigger).defaultPrevented).toBe(true);
      fireEvent.click(trigger);
      act(() => vi.advanceTimersByTime(120));
      expect(
        screen.getByRole("dialog", { name: "Compact sheet" }),
      ).toBeTruthy();
      view.unmount();
    }

    const onOpenChange = vi.fn();
    const onSelectPrevent = vi.fn((event: Event) => event.preventDefault());
    const onSelectClose = vi.fn();
    const onDisabledSelect = vi.fn();
    const onCheckedChange = vi.fn();
    const sepRef = React.createRef<HTMLHRElement>();

    render(
      <CompactViewportOverrideProvider isCompactViewport>
        <DropdownMenu open onOpenChange={onOpenChange}>
          <DropdownMenuContent mobileTitle="Compact options">
            <DropdownMenuGroup asChild={false} data-testid="grp">
              <DropdownMenuLabel inset>Group</DropdownMenuLabel>
              <DropdownMenuItem
                role="menuitemradio"
                aria-checked={true}
                onSelect={onSelectPrevent}
              >
                Keep open
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={onSelectClose}>
                Close after select
              </DropdownMenuItem>
              <DropdownMenuItem disabled onSelect={onDisabledSelect}>
                Disabled action
              </DropdownMenuItem>
              <DropdownMenuSeparator ref={sepRef} />
              <DropdownMenuCheckboxItem
                checked="indeterminate"
                onSelect={(event) => event.preventDefault()}
                onCheckedChange={onCheckedChange}
              >
                Partial
              </DropdownMenuCheckboxItem>
              <DropdownMenuRadioGroup value="x">
                <DropdownMenuRadioItem value="x">Hidden</DropdownMenuRadioItem>
              </DropdownMenuRadioGroup>
            </DropdownMenuGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </CompactViewportOverrideProvider>,
    );
    act(() => vi.advanceTimersByTime(120));

    expect(screen.getByTestId("grp").getAttribute("role")).toBe("group");
    expect(sepRef.current).toBeInstanceOf(HTMLHRElement);
    expect(screen.queryByText("Hidden")).toBeNull();

    const keepOpen = screen.getByRole("menuitemradio", { name: "Keep open" });
    expect(keepOpen.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(keepOpen);
    expect(onSelectPrevent).toHaveBeenCalledTimes(1);
    expect(onOpenChange).not.toHaveBeenCalled();

    const partial = screen.getByRole("menuitemcheckbox", { name: "Partial" });
    expect(partial.getAttribute("aria-checked")).toBe("mixed");
    fireEvent.click(partial);
    expect(onCheckedChange).toHaveBeenCalledWith(true);
    expect(onOpenChange).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("menuitem", { name: "Disabled action" }));
    expect(onDisabledSelect).not.toHaveBeenCalled();

    fireEvent.click(
      screen.getByRole("menuitem", { name: "Close after select" }),
    );
    expect(onSelectClose).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(errorSpy).not.toHaveBeenCalled();
  });
});

describe("ContextMenu rewrite", () => {
  it("opens scoped menu and submenu with last-hovered tracking, legacy data-bb-plugin attributes, indicators, and callback ref cleanup", () => {
    const contentNodes: Array<HTMLDivElement | null> = [];
    const contentCleanup = vi.fn();
    const contentRef = (node: HTMLDivElement | null) => {
      contentNodes.push(node);
      return contentCleanup;
    };
    const subContentRef = React.createRef<HTMLDivElement>();
    const itemRef = React.createRef<HTMLDivElement>();
    const onPointerEnter = vi.fn();

    const view = render(
      <PluginContext.Provider value="ctx-plugin">
        <ContextMenu>
          <ContextMenuTrigger>Right click target</ContextMenuTrigger>
          <ContextMenuContent ref={contentRef}>
            <ContextMenuGroup>
              <ContextMenuLabel inset>File</ContextMenuLabel>
              <ContextMenuItem
                ref={itemRef}
                inset
                onPointerEnter={onPointerEnter}
              >
                Open
                <ContextMenuShortcut>Enter</ContextMenuShortcut>
              </ContextMenuItem>
              <ContextMenuCheckboxItem checked>
                Watch changes
              </ContextMenuCheckboxItem>
              <ContextMenuSeparator />
              <ContextMenuRadioGroup value="two">
                <ContextMenuRadioItem value="one">One</ContextMenuRadioItem>
                <ContextMenuRadioItem value="two">Two</ContextMenuRadioItem>
              </ContextMenuRadioGroup>
              <ContextMenuSub open>
                <ContextMenuSubTrigger inset>More</ContextMenuSubTrigger>
                <ContextMenuSubContent ref={subContentRef}>
                  <ContextMenuItem>Sub action</ContextMenuItem>
                </ContextMenuSubContent>
              </ContextMenuSub>
            </ContextMenuGroup>
          </ContextMenuContent>
        </ContextMenu>
      </PluginContext.Provider>,
    );

    fireEvent.contextMenu(screen.getByText("Right click target"));

    const menu = contentNodes.at(-1);
    expect(menu?.getAttribute("role")).toBe("menu");
    expect(menu?.classList.contains("z-[70]")).toBe(true);
    expectPluginPortalScope(menu ?? null, "ctx-plugin");

    expectPluginPortalScope(subContentRef.current, "ctx-plugin");
    expect(subContentRef.current?.classList.contains("z-[70]")).toBe(true);
    expect(screen.getByRole("menuitem", { name: "Sub action" })).toBeTruthy();

    const openItem = screen.getByRole("menuitem", { name: /Open/ });
    expect(itemRef.current).toBe(openItem);
    expect(openItem.className).toContain("pl-8");

    fireEvent.pointerEnter(openItem);
    expect(onPointerEnter).toHaveBeenCalledTimes(1);
    expect(openItem.hasAttribute("data-last-hovered")).toBe(true);

    const checkbox = screen.getByRole("menuitemcheckbox", {
      name: "Watch changes",
    });
    expect(checkbox.getAttribute("aria-checked")).toBe("true");
    fireEvent.pointerEnter(checkbox);
    expect(openItem.hasAttribute("data-last-hovered")).toBe(false);
    expect(checkbox.hasAttribute("data-last-hovered")).toBe(true);

    expect(
      screen
        .getByRole("menuitemradio", { name: "Two" })
        .getAttribute("aria-checked"),
    ).toBe("true");

    view.unmount();
    expect(contentCleanup).toHaveBeenCalledTimes(1);
  });
});

describe("Menubar rewrite", () => {
  it("renders scoped menubar and open submenu with legacy data-bb-plugin attributes, callback ref cleanup, and MenubarShortcut.displayName", () => {
    const rootRef = React.createRef<HTMLDivElement>();
    const contentNodes: Array<HTMLDivElement | null> = [];
    const contentCleanup = vi.fn();
    const contentRef = (node: HTMLDivElement | null) => {
      contentNodes.push(node);
      return contentCleanup;
    };
    const subContentRef = React.createRef<HTMLDivElement>();

    const view = render(
      <PluginContext.Provider value="menubar-plugin">
        <Menubar ref={rootRef} defaultValue="file">
          <MenubarMenu value="file">
            <MenubarTrigger>File</MenubarTrigger>
            <MenubarContent ref={contentRef}>
              <MenubarGroup>
                <MenubarLabel inset>Workspace</MenubarLabel>
                <MenubarItem inset>
                  New
                  <MenubarShortcut>Cmd+N</MenubarShortcut>
                </MenubarItem>
                <MenubarCheckboxItem checked>Auto Save</MenubarCheckboxItem>
                <MenubarSeparator />
                <MenubarRadioGroup value="b">
                  <MenubarRadioItem value="a">Option A</MenubarRadioItem>
                  <MenubarRadioItem value="b">Option B</MenubarRadioItem>
                </MenubarRadioGroup>
                <MenubarSub open>
                  <MenubarSubTrigger inset>Share</MenubarSubTrigger>
                  <MenubarSubContent ref={subContentRef}>
                    <MenubarItem>Copy link</MenubarItem>
                  </MenubarSubContent>
                </MenubarSub>
              </MenubarGroup>
            </MenubarContent>
          </MenubarMenu>
        </Menubar>
      </PluginContext.Provider>,
    );

    expect(MenubarShortcut.displayName).toBe("MenubarShortcut");
    expect(rootRef.current?.getAttribute("role")).toBe("menubar");
    expectPluginPortalScope(contentNodes.at(-1) ?? null, "menubar-plugin");
    expectPluginPortalScope(subContentRef.current, "menubar-plugin");
    expect(screen.getByRole("menuitem", { name: "Copy link" })).toBeTruthy();
    expect(screen.getByText("Cmd+N")).toBeTruthy();
    expect(
      screen
        .getByRole("menuitemcheckbox", { name: "Auto Save" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    expect(
      screen
        .getByRole("menuitemradio", { name: "Option B" })
        .getAttribute("aria-checked"),
    ).toBe("true");

    view.unmount();
    expect(contentCleanup).toHaveBeenCalledTimes(1);
  });
});

describe("Popover rewrite", () => {
  it("prevents trigger mousedown default, resets nested OverlayCloseFocusContext, runs callback ref cleanup, and hides when trigger is hidden", () => {
    const outerFocus = vi.fn();
    const contentNodes: Array<HTMLDivElement | null> = [];
    const contentCleanup = vi.fn();
    const contentRef = (node: HTMLDivElement | null) => {
      contentNodes.push(node);
      return contentCleanup;
    };

    function NestedContextProbe() {
      const closeFocus = React.useContext(OverlayCloseFocusContext);
      return (
        <span data-has-close-focus={String(closeFocus !== null)}>
          Inside popover
        </span>
      );
    }

    const renderPopover = (hidden: boolean, open: boolean) => (
      <PluginContext.Provider value="popover-plugin">
        <OverlayTriggerHiddenContext value={hidden}>
          <OverlayCloseFocusContext value={outerFocus}>
            <Popover open={open}>
              <PopoverTrigger>Open popover</PopoverTrigger>
              <PopoverContent ref={contentRef}>
                <NestedContextProbe />
              </PopoverContent>
            </Popover>
          </OverlayCloseFocusContext>
        </OverlayTriggerHiddenContext>
      </PluginContext.Provider>
    );

    const view = render(renderPopover(false, false));
    const trigger = screen.getByRole("button", { name: "Open popover" });
    expect(dispatchCancelableMouseDown(trigger).defaultPrevented).toBe(true);

    view.rerender(renderPopover(false, true));
    expectPluginPortalScope(contentNodes.at(-1) ?? null, "popover-plugin");
    const probe = screen.getByText("Inside popover");
    expect(probe.getAttribute("data-has-close-focus")).toBe("false");

    view.rerender(renderPopover(true, true));
    expect(screen.queryByText("Inside popover")).toBeNull();
    expect(contentCleanup).toHaveBeenCalledTimes(1);
  });

  it("handles compact triggers, PopoverAnchor passthrough, and dismissOnOutsideInteraction={false}", () => {
    vi.useFakeTimers();
    const onOpenChange = vi.fn();

    render(
      <CompactViewportOverrideProvider isCompactViewport>
        <Popover open onOpenChange={onOpenChange}>
          <PopoverAnchor asChild>
            <button type="button">Anchor button</button>
          </PopoverAnchor>
          <PopoverContent
            mobileTitle="Anchored sheet"
            dismissOnOutsideInteraction={false}
          >
            <span>Sheet body</span>
          </PopoverContent>
        </Popover>
      </CompactViewportOverrideProvider>,
    );
    act(() => vi.advanceTimersByTime(120));

    expect(screen.getByRole("button", { name: "Anchor button" })).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "Anchored sheet" })).toBeTruthy();

    const backdrop = document.querySelector<HTMLElement>(
      "[data-persistent-drawer-backdrop]",
    );
    expect(backdrop).not.toBeNull();
    fireEvent.click(backdrop!);
    expect(onOpenChange).not.toHaveBeenCalled();

    for (const asChild of [false, true]) {
      const view = render(
        <CompactViewportOverrideProvider isCompactViewport>
          <Popover>
            {asChild ? (
              <PopoverTrigger asChild>
                <button type="button">Compact pop</button>
              </PopoverTrigger>
            ) : (
              <PopoverTrigger>Compact pop</PopoverTrigger>
            )}
            <PopoverContent mobileTitle="Pop sheet">
              <span>Pop body</span>
            </PopoverContent>
          </Popover>
        </CompactViewportOverrideProvider>,
      );
      const trigger = screen.getByRole("button", { name: "Compact pop" });
      expect(dispatchCancelableMouseDown(trigger).defaultPrevented).toBe(true);
      fireEvent.click(trigger);
      act(() => vi.advanceTimersByTime(120));
      expect(screen.getByRole("dialog", { name: "Pop sheet" })).toBeTruthy();
      view.unmount();
    }
  });
});
