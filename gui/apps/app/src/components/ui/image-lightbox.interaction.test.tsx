// @vitest-environment jsdom

import { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { ImageLightbox } from "./image-lightbox";

function Preview() {
  const [open, setOpen] = useState(false);
  const [index, setIndex] = useState(0);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open image
      </button>
      <ImageLightbox
        imageSrc={open ? `/image-${index}.png` : null}
        imageAlt={`Image ${index}`}
        title="Image preview"
        hasMultipleImages
        onPrevious={() => setIndex(0)}
        onNext={() => setIndex(1)}
        onClose={() => setOpen(false)}
      />
    </>
  );
}

afterEach(cleanup);

it("dismisses from the image, backdrop, or close control without hiding the app root", () => {
  const { container } = render(<Preview />);
  const trigger = screen.getByRole("button", { name: "Open image" });
  for (const target of ["image", "backdrop", "close"]) {
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "Image preview" });
    expect(dialog.parentElement).toBe(document.body);
    expect(container.closest('[inert], [aria-hidden="true"]')).toBeNull();
    fireEvent.click(
      target === "image"
        ? screen.getByRole("img", { name: "Image 0" })
        : target === "backdrop"
          ? dialog
          : screen.getByRole("button", { name: "Close image preview" }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  }
});

it("keeps navigation open and restores the trigger after keyboard dismissal", () => {
  render(<Preview />);
  const trigger = screen.getByRole("button", { name: "Open image" });
  trigger.focus();
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("button", { name: "Next image" }));
  expect(screen.getByRole("img", { name: "Image 1" })).toBeTruthy();
  fireEvent.keyDown(window, { key: "ArrowLeft" });
  expect(screen.getByRole("img", { name: "Image 0" })).toBeTruthy();
  fireEvent.keyDown(document, { key: "Tab" });
  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: "Previous image" }),
  );
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

it("zooms the image with Cmd/Ctrl +, −, 0 and leaves app zoom alone when it can't", () => {
  render(<Preview />);
  fireEvent.click(screen.getByRole("button", { name: "Open image" }));
  const image = screen.getByRole("img", { name: "Image 0" });
  const setImage = (complete: boolean, naturalWidth: number) => {
    Object.defineProperty(image, "complete", { configurable: true, value: complete });
    Object.defineProperty(image, "naturalWidth", { configurable: true, value: naturalWidth });
  };
  setImage(false, 0); // still loading
  expect(fireEvent.keyDown(window, { key: "=", metaKey: true })).toBe(true);
  setImage(true, 0); // failed to load
  expect(fireEvent.keyDown(window, { key: "=", metaKey: true })).toBe(true);
  expect(image.style.transform).toBe("");
  setImage(true, 1200);
  expect(fireEvent.keyDown(window, { key: "-", metaKey: true })).toBe(true);
  expect(fireEvent.keyDown(window, { key: "=", metaKey: true })).toBe(false);
  expect(image.style.transform).toContain("scale(1.5)");
  expect(fireEvent.keyDown(window, { key: "0", ctrlKey: true })).toBe(false);
  expect(image.style.transform).toBe("");
  expect(fireEvent.keyDown(window, { key: "0", ctrlKey: true })).toBe(true);
});
