// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { RenameDialog, RenameDialogContent } from "./RenameDialog";

function RenameDialogHarness({
  open,
  pending = false,
  onRename = vi.fn(),
}: {
  open: boolean;
  pending?: boolean;
  onRename?: (name: string) => void;
}) {
  return (
    <>
      <textarea aria-label="Composer" />
      <RenameDialog open={open} onOpenChange={vi.fn()}>
        <RenameDialogContent
          entityLabel="thread"
          initialName="Current title"
          pending={pending}
          autoCapitalize="sentences"
          onRename={onRename}
        />
      </RenameDialog>
    </>
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("selects the input on open and restores focus after a programmatically opened rename dialog closes", async () => {
  const view = render(<RenameDialogHarness open={false} />);
  const composer = screen.getByRole("textbox", { name: "Composer" });
  composer.focus();

  view.rerender(<RenameDialogHarness open />);
  const input = (await screen.findByRole("textbox", {
    name: "Thread name",
  })) as HTMLInputElement;
  await waitFor(() => expect(document.activeElement).toBe(input));
  expect(input.selectionStart).toBe(0);
  expect(input.selectionEnd).toBe("Current title".length);

  view.rerender(<RenameDialogHarness open={false} />);
  await waitFor(() => expect(document.activeElement).toBe(composer));
});

it("does not focus the input when opening on a coarse pointer", async () => {
  vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
    matches: query === "(pointer: coarse)",
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }));

  const view = render(<RenameDialogHarness open={false} />);
  const composer = screen.getByRole("textbox", { name: "Composer" });
  composer.focus();

  view.rerender(<RenameDialogHarness open />);
  const input = await screen.findByRole("textbox", { name: "Thread name" });
  expect(document.activeElement).not.toBe(input);
});

it("validates blank names, clears errors on edit, trims on submit, and blocks while pending", () => {
  const onRename = vi.fn();
  const view = render(<RenameDialogHarness open onRename={onRename} />);
  const input = screen.getByRole("textbox", { name: "Thread name" });

  fireEvent.change(input, { target: { value: "   " } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(screen.getByText("Thread name cannot be empty.")).not.toBeNull();
  expect(onRename).not.toHaveBeenCalled();

  fireEvent.change(input, { target: { value: "  Renamed thread  " } });
  expect(screen.queryByText("Thread name cannot be empty.")).toBeNull();

  view.rerender(<RenameDialogHarness open pending onRename={onRename} />);
  fireEvent.submit(input.closest("form")!);
  expect(onRename).not.toHaveBeenCalled();

  view.rerender(<RenameDialogHarness open onRename={onRename} />);
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(onRename).toHaveBeenCalledWith("Renamed thread");
});

it("searches the emoji picker and puts the pick in front of the name", async () => {
  const onRename = vi.fn();
  render(<RenameDialogHarness open onRename={onRename} />);
  const input = (await screen.findByRole("textbox", {
    name: "Thread name",
  })) as HTMLInputElement;

  const trigger = screen.getByRole("button", { name: "Add emoji" });
  fireEvent.mouseDown(trigger);
  fireEvent.click(trigger);
  const search = await screen.findByRole("textbox", { name: "Search emoji" });
  expect(document.activeElement).toBe(input);
  fireEvent.keyDown(input, { key: "Tab" });
  expect(document.activeElement).toBe(search);
  fireEvent.change(search, { target: { value: "fire" } });
  fireEvent.click(await screen.findByRole("button", { name: "fire" }));

  const slot = await screen.findByRole("button", { name: "Change emoji" });
  expect(slot.textContent).toBe("🔥");
  expect(input.value).toBe("Current title");
  expect(screen.queryByRole("textbox", { name: "Search emoji" })).toBeNull();
  fireEvent.submit(input.form!);
  expect(onRename).toHaveBeenLastCalledWith("🔥 Current title");

  input.setSelectionRange(0, 0);
  fireEvent.keyDown(input, { key: "Backspace" });
  fireEvent.submit(input.form!);
  expect(onRename).toHaveBeenLastCalledWith("Current title");
});

it("focuses emoji search with the shortcut and returns to the original cursor", async () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  render(<RenameDialogHarness open />);
  const input = (await screen.findByRole("textbox", {
    name: "Thread name",
  })) as HTMLInputElement;
  input.focus();
  input.setSelectionRange("Current".length, "Current".length);

  fireEvent.keyDown(input, { key: "e", metaKey: true });
  const search = await screen.findByRole("textbox", { name: "Search emoji" });
  expect(document.activeElement).toBe(search);
  fireEvent.change(search, { target: { value: "rocket" } });
  fireEvent.click(await screen.findByRole("button", { name: "rocket" }));

  await screen.findByRole("button", { name: "Change emoji" });
  await waitFor(() => expect(document.activeElement).toBe(input));
  expect(input.value).toBe("Current title");
  expect(input.selectionStart).toBe("Current".length);
  expect(input.selectionEnd).toBe("Current".length);
});

it("moves to emoji search when the focused button opens the picker", async () => {
  render(<RenameDialogHarness open />);
  await screen.findByRole("textbox", { name: "Thread name" });
  const trigger = screen.getByRole("button", { name: "Add emoji" });
  trigger.focus();

  fireEvent.click(trigger);
  const search = await screen.findByRole("textbox", { name: "Search emoji" });
  await waitFor(() => expect(document.activeElement).toBe(search));
});
