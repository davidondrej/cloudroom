// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BranchPicker } from "./BranchPicker";

afterEach(cleanup);

describe("BranchPicker search", () => {
  it("uses fuzzy matching and returns the results viewport to the top", () => {
    render(
      <BranchPicker
        value="main"
        options={[
          "main",
          "develop",
          "feature/one",
          "feature/two",
          "feature/three",
        ]}
        onChange={vi.fn()}
        modal={false}
      />,
    );

    fireEvent.click(screen.getByRole("combobox", { name: "Branch" }));
    const search = screen.getByPlaceholderText("Search branches");
    const scrollArea = search.parentElement?.parentElement?.nextElementSibling;
    expect(scrollArea).toBeInstanceOf(HTMLElement);
    if (!(scrollArea instanceof HTMLElement)) return;
    scrollArea.scrollTop = 120;

    fireEvent.change(search, { target: { value: "fth" } });

    expect(scrollArea.scrollTop).toBe(0);
    expect(screen.getByText("feature/three")).toBeTruthy();
    expect(screen.queryByText("feature/two")).toBeNull();
  });

  it("uses relevance order instead of pinning the selected match", () => {
    const selectedBranch = "super-feature/three-compatibility";
    const directBranch = "feature/three";
    render(
      <BranchPicker
        value={selectedBranch}
        options={[selectedBranch, directBranch]}
        onChange={vi.fn()}
        modal={false}
      />,
    );

    fireEvent.click(screen.getByRole("combobox", { name: "Branch" }));
    fireEvent.change(screen.getByPlaceholderText("Search branches"), {
      target: { value: "fth" },
    });

    const directResult = screen.getByText(directBranch);
    const selectedResult = screen.getAllByText(selectedBranch).at(-1);
    expect(selectedResult).toBeTruthy();
    if (!selectedResult) return;
    expect(
      directResult.compareDocumentPosition(selectedResult) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0);
  });

  it("keeps an empty result in the branches section", () => {
    render(
      <BranchPicker
        value={null}
        options={[]}
        onChange={vi.fn()}
        modal={false}
      />,
    );

    fireEvent.click(screen.getByRole("combobox", { name: "Branch" }));

    expect(screen.getByText("Branches")).toBeTruthy();
    expect(screen.getByText("No branches found.").className).toContain("py-3");
  });

  it("debounces search callbacks and resets on close and unmount", () => {
    vi.useFakeTimers();
    try {
      const onSearchQueryChange = vi.fn();
      const onChange = vi.fn();
      const { unmount } = render(
        <BranchPicker
          value="main"
          options={["main", "feature/alpha"]}
          onChange={onChange}
          onSearchQueryChange={onSearchQueryChange}
          modal={false}
        />,
      );

      expect(onSearchQueryChange).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("combobox", { name: "Branch" }));
      fireEvent.change(screen.getByPlaceholderText("Search branches"), {
        target: { value: "  Alpha " },
      });

      vi.advanceTimersByTime(119);
      expect(onSearchQueryChange).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1);
      expect(onSearchQueryChange).toHaveBeenCalledWith("alpha");

      fireEvent.keyDown(screen.getByPlaceholderText("Search branches"), {
        key: "Enter",
      });
      expect(onChange).toHaveBeenCalledWith("feature/alpha");
      expect(onSearchQueryChange).toHaveBeenLastCalledWith("");

      fireEvent.click(screen.getByRole("combobox", { name: "Branch" }));
      fireEvent.change(screen.getByPlaceholderText("Search branches"), {
        target: { value: "main" },
      });
      vi.advanceTimersByTime(120);
      expect(onSearchQueryChange).toHaveBeenLastCalledWith("main");

      unmount();
      expect(onSearchQueryChange).toHaveBeenLastCalledWith("");
    } finally {
      vi.useRealTimers();
    }
  });
});
