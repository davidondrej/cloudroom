// @vitest-environment jsdom

import * as React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MenuHoverProvider,
  type MenuItemHoverProps,
  useMenuItemHover,
} from "@cloudroom/shared-ui/menu-item-hover";

function HoverItem({
  label,
  onRender,
  onPointerEnter,
  onKeyDown,
  captureHoverProps,
}: {
  label: string;
  onRender?: () => void;
  onPointerEnter?: () => void;
  onKeyDown?: (key: string) => void;
  captureHoverProps?: (props: MenuItemHoverProps) => void;
}) {
  onRender?.();
  const { hoverProps } = useMenuItemHover({
    onPointerEnter: onPointerEnter ? () => onPointerEnter() : undefined,
    onKeyDown: onKeyDown ? (e) => onKeyDown(e.key) : undefined,
  });
  captureHoverProps?.(hoverProps);
  return (
    <button type="button" {...hoverProps}>
      {label}
    </button>
  );
}

function Harness() {
  return (
    <MenuHoverProvider>
      <HoverItem label="A" />
      <HoverItem label="B" />
    </MenuHoverProvider>
  );
}

afterEach(cleanup);

describe("menu persistent last-hovered", () => {
  it("persists the highlight on the last pointer-hovered item and moves it", () => {
    render(<Harness />);
    const a = screen.getByText("A");
    const b = screen.getByText("B");

    expect(a.hasAttribute("data-last-hovered")).toBe(false);

    fireEvent.pointerEnter(a);
    expect(a.hasAttribute("data-last-hovered")).toBe(true);
    expect(b.hasAttribute("data-last-hovered")).toBe(false);

    fireEvent.pointerEnter(b);
    expect(a.hasAttribute("data-last-hovered")).toBe(false);
    expect(b.hasAttribute("data-last-hovered")).toBe(true);
  });

  it("hands the highlight back to keyboard navigation", () => {
    render(<Harness />);
    const a = screen.getByText("A");

    fireEvent.pointerEnter(a);
    expect(a.hasAttribute("data-last-hovered")).toBe(true);

    fireEvent.keyDown(a, { key: "ArrowDown" });
    expect(a.hasAttribute("data-last-hovered")).toBe(false);
  });

  it("only re-renders items whose hover state actually changes", () => {
    const rendersA = vi.fn();
    const rendersB = vi.fn();
    const rendersC = vi.fn();
    render(
      <MenuHoverProvider>
        <HoverItem label="A" onRender={rendersA} />
        <HoverItem label="B" onRender={rendersB} />
        <HoverItem label="C" onRender={rendersC} />
      </MenuHoverProvider>,
    );
    expect(rendersA).toHaveBeenCalledTimes(1);
    expect(rendersB).toHaveBeenCalledTimes(1);
    expect(rendersC).toHaveBeenCalledTimes(1);

    fireEvent.pointerEnter(screen.getByText("A"));
    expect(rendersA).toHaveBeenCalledTimes(2);
    expect(rendersB).toHaveBeenCalledTimes(1);
    expect(rendersC).toHaveBeenCalledTimes(1);

    fireEvent.pointerEnter(screen.getByText("B"));
    expect(rendersA).toHaveBeenCalledTimes(3);
    expect(rendersB).toHaveBeenCalledTimes(2);
    expect(rendersC).toHaveBeenCalledTimes(1);
  });

  it("keeps saved handler references stable, invokes latest callbacks, and degrades safely without a provider", () => {
    const firstEnter = vi.fn();
    const secondEnter = vi.fn();
    const firstKeyDown = vi.fn();
    const secondKeyDown = vi.fn();
    const captured: MenuItemHoverProps[] = [];
    const view = render(
      <HoverItem
        label="Solo"
        onPointerEnter={firstEnter}
        onKeyDown={firstKeyDown}
        captureHoverProps={(props) => captured.push(props)}
      />,
    );
    const saved = captured[0]!;
    const solo = screen.getByText("Solo");
    fireEvent.pointerEnter(solo);
    expect(firstEnter).toHaveBeenCalledTimes(1);
    expect(solo.hasAttribute("data-last-hovered")).toBe(false);

    view.rerender(
      <HoverItem
        label="Solo"
        onPointerEnter={secondEnter}
        onKeyDown={secondKeyDown}
        captureHoverProps={(props) => captured.push(props)}
      />,
    );
    expect(captured[1]!.onPointerEnter).toBe(saved.onPointerEnter);
    expect(captured[1]!.onKeyDown).toBe(saved.onKeyDown);

    saved.onPointerEnter({} as React.PointerEvent);
    saved.onKeyDown({ key: "Home" } as React.KeyboardEvent);
    expect(firstEnter).toHaveBeenCalledTimes(1);
    expect(secondEnter).toHaveBeenCalledTimes(1);
    expect(firstKeyDown).not.toHaveBeenCalled();
    expect(secondKeyDown).toHaveBeenCalledWith("Home");
  });
});
