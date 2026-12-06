// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ThreadSectionRenameDialog } from "./ThreadSectionCreateDialog";

const DUPLICATE_NAME_MESSAGE = "Section name already exists";

function RenameDialogHarness({ onRename }: { onRename: () => void }) {
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  return (
    <ThreadSectionRenameDialog
      errorMessage={errorMessage}
      target={{ id: "sec_alpha", name: "Alpha" }}
      pending={false}
      onOpenChange={() => {}}
      onRename={() => {
        onRename();
        setErrorMessage(DUPLICATE_NAME_MESSAGE);
      }}
    />
  );
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("ThreadSectionRenameDialog", () => {
  it("shows the same server validation error after a second submit", () => {
    const onRename = vi.fn();
    render(<RenameDialogHarness onRename={onRename} />);

    fireEvent.click(screen.getByRole("button", { name: "Rename section" }));

    expect(onRename).toHaveBeenCalledTimes(1);
    expect(screen.getByText(DUPLICATE_NAME_MESSAGE)).not.toBeNull();

    fireEvent.change(screen.getByRole("textbox", { name: "Section name" }), {
      target: { value: "Beta" },
    });

    expect(screen.queryByText(DUPLICATE_NAME_MESSAGE)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Rename section" }));

    expect(onRename).toHaveBeenCalledTimes(2);
    expect(screen.getByText(DUPLICATE_NAME_MESSAGE)).not.toBeNull();
  });

  it("validates blank section names, clears the error on edit, and trims submitted names", () => {
    const onRename = vi.fn();
    render(
      <ThreadSectionRenameDialog
        target={{ id: "sec_alpha", name: "Alpha" }}
        pending={false}
        onOpenChange={() => {}}
        onRename={onRename}
      />,
    );

    const input = screen.getByRole("textbox", { name: "Section name" });
    fireEvent.change(input, { target: { value: "   " } });
    fireEvent.click(screen.getByRole("button", { name: "Rename section" }));

    expect(screen.getByText("Section name cannot be empty.")).not.toBeNull();
    expect(onRename).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: "  Beta  " } });
    expect(screen.queryByText("Section name cannot be empty.")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Rename section" }));
    expect(onRename).toHaveBeenCalledWith("sec_alpha", "Beta");
  });
});
