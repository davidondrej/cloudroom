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
import {
  Carousel,
  CarouselContent,
  CarouselItem,
  CarouselNext,
  CarouselPrevious,
  type CarouselApi,
} from "@cloudroom/shared-ui/carousel";
import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
} from "@cloudroom/shared-ui/command";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@cloudroom/shared-ui/dialog";
import { CompactViewportOverrideProvider } from "@cloudroom/shared-ui/hooks/use-compact-viewport";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("Dialog rewrite", () => {
  it("prevents mousedown default on desktop DialogTrigger, forwards refs, and opens/closes", () => {
    const contentRef =
      React.createRef<React.ComponentRef<typeof DialogContent>>();
    const titleRef = React.createRef<React.ComponentRef<typeof DialogTitle>>();
    const descRef =
      React.createRef<React.ComponentRef<typeof DialogDescription>>();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    render(
      <Dialog>
        <DialogTrigger>Open</DialogTrigger>
        <DialogContent ref={contentRef} data-testid="dlg">
          <DialogHeader>
            <DialogTitle ref={titleRef}>Heading</DialogTitle>
            <DialogDescription ref={descRef}>Details</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose>Done</DialogClose>
          </DialogFooter>
        </DialogContent>
      </Dialog>,
    );

    const trigger = screen.getByRole("button", { name: "Open" });
    const mouseDown = new MouseEvent("mousedown", {
      bubbles: true,
      cancelable: true,
    });
    expect(trigger.dispatchEvent(mouseDown)).toBe(false);
    expect(mouseDown.defaultPrevented).toBe(true);

    fireEvent.click(trigger);
    expect(screen.getByRole("dialog", { name: "Heading" })).toBeTruthy();
    expect(contentRef.current).toBeInstanceOf(HTMLDivElement);
    expect(titleRef.current?.tagName).toBe("H2");
    expect(descRef.current?.tagName).toBe("P");

    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("prevents mousedown default on compact DialogTrigger for both plain and asChild triggers", () => {
    vi.useFakeTimers();

    for (const asChild of [false, true]) {
      const view = render(
        <CompactViewportOverrideProvider isCompactViewport>
          <Dialog>
            {asChild ? (
              <DialogTrigger asChild>
                <button type="button">Compact trigger</button>
              </DialogTrigger>
            ) : (
              <DialogTrigger>Compact trigger</DialogTrigger>
            )}
            <DialogContent>
              <DialogTitle>Sheet title</DialogTitle>
            </DialogContent>
          </Dialog>
        </CompactViewportOverrideProvider>,
      );

      const trigger = screen.getByRole("button", { name: "Compact trigger" });
      const mouseDown = new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
      });
      expect(trigger.dispatchEvent(mouseDown)).toBe(false);
      expect(mouseDown.defaultPrevented).toBe(true);

      fireEvent.click(trigger);
      act(() => vi.advanceTimersByTime(120));
      expect(screen.getByRole("dialog", { name: "Sheet title" })).toBeTruthy();

      view.unmount();
    }
  });

  it("honors defaultOpen on desktop (fix)", () => {
    render(
      <Dialog defaultOpen>
        <DialogContent>
          <DialogTitle>Initially open</DialogTitle>
          <DialogDescription>Default open works.</DialogDescription>
        </DialogContent>
      </Dialog>,
    );

    expect(screen.getByRole("dialog", { name: "Initially open" })).toBeTruthy();
  });

  it("honors defaultOpen, sets DialogClose type='button', respects preventDefault, and resets title ID on compact", () => {
    vi.useFakeTimers();
    const onOpenChange = vi.fn();
    let preventClose = true;

    const view = render(
      <CompactViewportOverrideProvider isCompactViewport>
        <Dialog defaultOpen onOpenChange={onOpenChange}>
          <DialogContent>
            <DialogTitle id="custom-heading">Compact Title</DialogTitle>
            <DialogDescription>Compact Desc</DialogDescription>
            <DialogClose
              onClick={(event) => {
                if (preventClose) event.preventDefault();
              }}
            >
              Cancel
            </DialogClose>
          </DialogContent>
        </Dialog>
      </CompactViewportOverrideProvider>,
    );

    act(() => vi.advanceTimersByTime(120));

    const dialog = screen.getByRole("dialog", { name: "Compact Title" });
    expect(dialog.getAttribute("aria-labelledby")).toBe("custom-heading");

    const closeButton = screen.getByRole("button", { name: "Cancel" });
    expect(closeButton.getAttribute("type")).toBe("button");

    fireEvent.click(closeButton);
    expect(onOpenChange).not.toHaveBeenCalled();

    view.rerender(
      <CompactViewportOverrideProvider isCompactViewport>
        <Dialog defaultOpen onOpenChange={onOpenChange}>
          <DialogContent>
            <DialogTitle>Compact Title</DialogTitle>
            <DialogDescription>Compact Desc</DialogDescription>
            <DialogClose
              onClick={(event) => {
                if (preventClose) event.preventDefault();
              }}
            >
              Cancel
            </DialogClose>
          </DialogContent>
        </Dialog>
      </CompactViewportOverrideProvider>,
    );

    const heading = screen.getByText("Compact Title");
    expect(heading.id).not.toBe("custom-heading");
    expect(dialog.getAttribute("aria-labelledby")).toBe(heading.id);

    preventClose = false;
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});

describe("Carousel rewrite", () => {
  it("exposes api, composes onKeyDownCapture with Arrow keys, and unsubscribes select + reInit", () => {
    let capturedApi: CarouselApi;
    const onKeyDownCapture = vi.fn();
    const carouselRef = React.createRef<React.ComponentRef<typeof Carousel>>();
    const prevRef =
      React.createRef<React.ComponentRef<typeof CarouselPrevious>>();
    const nextRef = React.createRef<React.ComponentRef<typeof CarouselNext>>();

    const view = render(
      <Carousel
        ref={carouselRef}
        setApi={(api) => {
          capturedApi = api;
        }}
        onKeyDownCapture={onKeyDownCapture}
      >
        <CarouselContent>
          <CarouselItem>Slide 1</CarouselItem>
          <CarouselItem>Slide 2</CarouselItem>
        </CarouselContent>
        <CarouselPrevious ref={prevRef} />
        <CarouselNext ref={nextRef} />
      </Carousel>,
    );

    expect(capturedApi).toBeDefined();
    expect(capturedApi!.internalEngine().options.axis).toBe("x");
    expect(carouselRef.current).toBeInstanceOf(HTMLDivElement);
    expect(prevRef.current).toBeInstanceOf(HTMLButtonElement);
    expect(nextRef.current).toBeInstanceOf(HTMLButtonElement);

    const scrollPrevSpy = vi.spyOn(capturedApi!, "scrollPrev");
    const scrollNextSpy = vi.spyOn(capturedApi!, "scrollNext");
    const offSpy = vi.spyOn(capturedApi!, "off");

    fireEvent.keyDown(carouselRef.current!, { key: "ArrowRight" });
    expect(onKeyDownCapture).toHaveBeenCalledTimes(1);
    expect(scrollNextSpy).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(carouselRef.current!, { key: "ArrowLeft" });
    expect(scrollPrevSpy).toHaveBeenCalledTimes(1);

    view.unmount();
    const removedEvents = offSpy.mock.calls.map(([event]) => event);
    expect(removedEvents).toContain("select");
    expect(removedEvents).toContain("reInit");
  });

  it("applies vertical axis and vertical nav positioning", () => {
    let capturedApi: CarouselApi;
    render(
      <Carousel
        orientation="vertical"
        setApi={(api) => {
          capturedApi = api;
        }}
      >
        <CarouselContent>
          <CarouselItem>One</CarouselItem>
        </CarouselContent>
        <CarouselPrevious />
        <CarouselNext />
      </Carousel>,
    );

    expect(capturedApi!.internalEngine().options.axis).toBe("y");
    const prev = screen.getByRole("button", { name: "Previous slide" });
    const next = screen.getByRole("button", { name: "Next slide" });
    expect(prev.className).toContain("-top-12");
    expect(next.className).toContain("-bottom-12");
  });
});

describe("Command rewrite", () => {
  it("renders Command ghost suggestion, CommandDialog, and forwards refs cleanly", () => {
    const commandRef = React.createRef<React.ComponentRef<typeof Command>>();
    const inputRef = React.createRef<React.ComponentRef<typeof CommandInput>>();
    const itemRef = React.createRef<React.ComponentRef<typeof CommandItem>>();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    render(
      <CommandDialog open>
        <DialogTitle className="sr-only">Palette</DialogTitle>
        <DialogDescription className="sr-only">
          Command palette
        </DialogDescription>
        <Command ref={commandRef}>
          <CommandInput
            ref={inputRef}
            value="git "
            onValueChange={() => {}}
            ghost="status"
          />
          <CommandList>
            <CommandEmpty>Nothing</CommandEmpty>
            <CommandGroup heading="Actions">
              <CommandItem ref={itemRef}>
                git status
                <CommandShortcut>⌘K</CommandShortcut>
              </CommandItem>
            </CommandGroup>
            <CommandSeparator />
          </CommandList>
        </Command>
      </CommandDialog>,
    );

    expect(commandRef.current).toBeInstanceOf(HTMLDivElement);
    expect(inputRef.current).toBeInstanceOf(HTMLInputElement);
    expect(itemRef.current).toBeInstanceOf(HTMLDivElement);
    expect(screen.getByText("status").className).toContain("opacity-40");
    expect(screen.getByText("⌘K").tagName).toBe("SPAN");
    expect(errorSpy).not.toHaveBeenCalled();
  });
});
