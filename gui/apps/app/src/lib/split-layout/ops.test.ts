import { describe, expect, it } from "vitest";
import {
  MAX_PANES,
  countPanes,
  findPane,
  findPaneByThread,
  listPanes,
  movePane,
  removePane,
  replacePaneContent,
  resizeSplit,
  setFocus,
  splitPane,
  swapPanes,
} from "./ops";
import { deserializeSplitLayout, serializeSplitLayout } from "./persistence";
import type { PaneContent, PaneNode, SplitLayout } from "./types";

function threadContent(threadId: string, projectId = "project-1"): PaneContent {
  return { kind: "thread", projectId, threadId };
}

function pane(paneId: string, threadId = paneId): PaneNode {
  return { type: "pane", paneId, content: threadContent(threadId) };
}

function singlePaneLayout(): SplitLayout {
  return { root: pane("pane-1"), focusedPaneId: "pane-1" };
}

function layoutAtPaneCount(count: number): SplitLayout {
  let layout = singlePaneLayout();
  for (let index = 2; index <= count; index += 1) {
    layout = splitPane(
      layout,
      layout.focusedPaneId,
      "right",
      threadContent(`thread-${index}`),
    );
  }
  return layout;
}

function expectValidFocus(layout: SplitLayout): void {
  expect(findPane(layout.root, layout.focusedPaneId)).not.toBeNull();
}

function expectValidSizes(layout: SplitLayout): void {
  function visit(node: SplitLayout["root"]): void {
    if (node.type === "pane") {
      return;
    }
    expect(node.sizes).toHaveLength(node.children.length);
    const total = node.sizes.reduce((sum, size) => sum + size, 0);
    expect(Math.abs(total - 1)).toBeLessThanOrEqual(1e-9);
    for (const size of node.sizes) {
      expect(Number.isFinite(size)).toBe(true);
      expect(size).toBeGreaterThan(0);
    }
    node.children.forEach(visit);
  }
  visit(layout.root);
  expect(deserializeSplitLayout(serializeSplitLayout(layout))).toEqual(layout);
}

describe("split layout operations", () => {
  it("rebalances seven successive default-right opens into eight equal usable panes", () => {
    const eight = layoutAtPaneCount(MAX_PANES);

    expect(eight.root).toMatchObject({
      type: "split",
      dir: "row",
      children: Array.from({ length: MAX_PANES }, () => ({ type: "pane" })),
    });
    if (eight.root.type !== "split") {
      throw new Error("Expected a flat row split");
    }
    expect(eight.root.sizes).toHaveLength(MAX_PANES);
    for (const size of eight.root.sizes) {
      expect(size).toBeCloseTo(1 / MAX_PANES, 12);
    }
    expect(
      splitPane(eight, eight.focusedPaneId, "right", threadContent("thread-9")),
    ).toBe(eight);
  });

  it("inserts in reading order, focuses the new pane, and enforces the cap", () => {
    const two = splitPane(
      singlePaneLayout(),
      "pane-1",
      "left",
      threadContent("thread-2", "project-2"),
    );
    const three = splitPane(two, "pane-1", "bottom", threadContent("thread-3"));
    const four = splitPane(three, "pane-3", "right", threadContent("thread-4"));
    let eight = four;
    for (let index = 5; index <= MAX_PANES; index += 1) {
      eight = splitPane(
        eight,
        eight.focusedPaneId,
        index % 2 === 0 ? "right" : "bottom",
        threadContent(`thread-${index}`),
      );
    }
    const rejected = splitPane(
      eight,
      "pane-1",
      "top",
      threadContent("thread-9"),
    );

    expect(listPanes(two.root).map((item) => item.paneId)).toEqual([
      "pane-2",
      "pane-1",
    ]);
    expect(two.focusedPaneId).toBe("pane-2");
    expect(listPanes(eight.root).map((item) => item.paneId)).toEqual([
      "pane-2",
      "pane-1",
      "pane-3",
      "pane-4",
      "pane-5",
      "pane-6",
      "pane-7",
      "pane-8",
    ]);
    expect(countPanes(eight.root)).toBe(MAX_PANES);
    expect(eight.focusedPaneId).toBe("pane-8");
    expect(rejected).toBe(eight);
    expect(findPaneByThread(two.root, "thread-2")?.paneId).toBe("pane-2");
  });

  it("replaces and swaps content while applying the reference focus semantics", () => {
    const two = splitPane(
      singlePaneLayout(),
      "pane-1",
      "right",
      threadContent("thread-2"),
    );
    const replacement = threadContent("replacement", "project-2");
    const replaced = replacePaneContent(two, "pane-1", replacement);
    const swapped = swapPanes(replaced, "pane-1", "pane-2");

    expect(replaced.focusedPaneId).toBe("pane-1");
    expect(findPane(swapped.root, "pane-2")?.content).toBe(replacement);
    expect(findPane(swapped.root, "pane-1")?.content).toEqual(
      threadContent("thread-2"),
    );
    expect(swapped.focusedPaneId).toBe("pane-2");
  });

  it("removes panes, collapses single-child splits, and selects the nearest focus", () => {
    const two = splitPane(
      singlePaneLayout(),
      "pane-1",
      "right",
      threadContent("thread-2"),
    );
    const three = splitPane(two, "pane-2", "bottom", threadContent("thread-3"));
    const removedMiddle = removePane(three, "pane-2");
    const removedEnd = removePane(setFocus(removedMiddle, "pane-3"), "pane-3");

    expect(listPanes(removedMiddle.root).map((item) => item.paneId)).toEqual([
      "pane-1",
      "pane-3",
    ]);
    expect(removedMiddle.root).toMatchObject({
      type: "split",
      dir: "row",
      children: [{ type: "pane" }, { type: "pane" }],
    });
    expect(removedMiddle.focusedPaneId).toBe("pane-3");
    expect(removedEnd.root.type).toBe("pane");
    expect(removedEnd.focusedPaneId).toBe("pane-1");
    expect(removePane(removedEnd, "pane-1")).toBe(removedEnd);
    expectValidFocus(removedMiddle);
    expectValidFocus(removedEnd);
  });

  it("moves a pane at the cap without changing its ID or content identity", () => {
    const eight = layoutAtPaneCount(MAX_PANES);
    const before = findPane(eight.root, "pane-8");
    const moved = movePane(eight, "pane-8", "pane-7", "left");
    const after = findPane(moved.root, "pane-8");

    expect(countPanes(moved.root)).toBe(MAX_PANES);
    expect(after).toBe(before);
    expect(after?.content).toBe(before?.content);
    expect(moved.focusedPaneId).toBe("pane-8");
    expectValidFocus(moved);
    expect(movePane(moved, "pane-8", "pane-8", "right")).toBe(moved);
  });

  it("keeps focus, resizing, rearrangement, and closing usable at eight panes", () => {
    const eight = layoutAtPaneCount(MAX_PANES);
    const focused = setFocus(eight, "pane-5");
    const resized = resizeSplit(focused, [], 0, 0.7);
    const swapped = swapPanes(resized, "pane-5", "pane-6");
    const closed = removePane(swapped, "pane-6");

    expect(focused.focusedPaneId).toBe("pane-5");
    expect(resized).not.toBe(focused);
    expect(swapped.focusedPaneId).toBe("pane-6");
    expect(countPanes(closed.root)).toBe(MAX_PANES - 1);
    expect(findPane(closed.root, "pane-6")).toBeNull();
    expectValidFocus(closed);
    expectValidSizes(closed);
  });

  it("resizes adjacent pairs with clamped fractions and unit split totals", () => {
    const two = splitPane(
      singlePaneLayout(),
      "pane-1",
      "right",
      threadContent("thread-2"),
    );
    const low = resizeSplit(two, [], 0, -10);
    const high = resizeSplit(low, [], 0, 10);

    if (low.root.type === "split") {
      expect(low.root.sizes[0]).toBeCloseTo(0.15, 12);
      expect(low.root.sizes[1]).toBeCloseTo(0.85, 12);
    }
    if (high.root.type === "split") {
      expect(high.root.sizes[0]).toBeCloseTo(0.85, 12);
      expect(high.root.sizes[1]).toBeCloseTo(0.15, 12);
      expect(high.root.sizes.reduce((sum, size) => sum + size, 0)).toBe(1);
    }
    expect(resizeSplit(high, [], 1, 0.5)).toBe(high);
    expect(resizeSplit(high, [0], 0, 0.5)).toBe(high);
    expect(resizeSplit(high, [], 0, Number.NaN)).toBe(high);
    expectValidSizes(low);
    expectValidSizes(high);
  });

  it("resizes only the dragged pair in 3 flat panes without jumping or squeezing untouched panes", () => {
    const three = layoutAtPaneCount(3);
    const draggedMin = resizeSplit(three, [], 0, 0);
    if (draggedMin.root.type !== "split") {
      throw new Error("Expected a flat row split");
    }
    expect(draggedMin.root.sizes[0]).toBeCloseTo(0.1, 12);
    expect(draggedMin.root.sizes[1]).toBeCloseTo((2 / 3) * 0.85, 12);
    expect(draggedMin.root.sizes[2]).toBeCloseTo(1 / 3, 12);
    expectValidSizes(draggedMin);

    // Re-dropping the first divider at its minimum repeatedly leaves all panes unchanged.
    let repeated = draggedMin;
    for (let i = 0; i < 6; i += 1) {
      repeated = resizeSplit(repeated, [], 0, 0);
    }
    expect(repeated).toBe(draggedMin);

    // Dropping the second divider at its current fraction is a no-op and does not jump pane 0.
    const currentSecondFraction =
      draggedMin.root.sizes[1]! /
      (draggedMin.root.sizes[1]! + draggedMin.root.sizes[2]!);
    expect(resizeSplit(draggedMin, [], 1, currentSecondFraction)).toBe(
      draggedMin,
    );

    // Moving the second divider leaves pane 0 bit-for-bit untouched.
    const secondMoved = resizeSplit(draggedMin, [], 1, 0.5);
    if (secondMoved.root.type !== "split") {
      throw new Error("Expected a flat row split");
    }
    expect(secondMoved.root.sizes[0]).toBe(draggedMin.root.sizes[0]);
    expect(secondMoved.root.sizes[1]).toBeCloseTo(0.45, 12);
    expect(secondMoved.root.sizes[2]).toBeCloseTo(0.45, 12);
    expectValidSizes(secondMoved);
  });

  it.each([7, 8])(
    "preserves prior resizes and untouched panes across %i flat panes",
    (paneCount) => {
      const flat = layoutAtPaneCount(paneCount);
      const first = resizeSplit(flat, [], 0, 0.7);
      if (flat.root.type !== "split" || first.root.type !== "split") {
        throw new Error("Expected a flat row split");
      }
      for (let i = 2; i < paneCount; i += 1) {
        expect(first.root.sizes[i]).toBe(flat.root.sizes[i]);
      }
      expectValidSizes(first);

      const second = resizeSplit(first, [], paneCount - 2, 0.25);
      if (second.root.type !== "split") {
        throw new Error("Expected a flat row split");
      }
      // Earlier resize on divider 0 and all middle panes stay untouched.
      for (let i = 0; i < paneCount - 2; i += 1) {
        expect(second.root.sizes[i]).toBe(first.root.sizes[i]);
      }
      expectValidSizes(second);

      // Re-dropping at the current fraction changes nothing.
      const pairFraction =
        second.root.sizes[0]! / (second.root.sizes[0]! + second.root.sizes[1]!);
      expect(resizeSplit(second, [], 0, pairFraction)).toBe(second);
    },
  );

  it("rescales non-unit valid sizes and falls back to equal sizes only for invalid input", () => {
    const unnormalized: SplitLayout = {
      root: {
        type: "split",
        dir: "row",
        sizes: [2, 3, 5],
        children: [pane("pane-1"), pane("pane-2"), pane("pane-3")],
      },
      focusedPaneId: "pane-1",
    };
    const resized = resizeSplit(unnormalized, [], 0, 0.5);
    if (resized.root.type !== "split") {
      throw new Error("Expected split");
    }
    expect(resized.root.sizes[0]).toBeCloseTo(0.25, 12);
    expect(resized.root.sizes[1]).toBeCloseTo(0.25, 12);
    expect(resized.root.sizes[2]).toBeCloseTo(0.5, 12);
    expectValidSizes(resized);

    const invalid: SplitLayout = {
      root: {
        type: "split",
        dir: "row",
        sizes: [0, -1, Number.NaN],
        children: [pane("pane-1"), pane("pane-2"), pane("pane-3")],
      },
      focusedPaneId: "pane-1",
    };
    const repaired = resizeSplit(invalid, [], 1, 0.5);
    if (repaired.root.type !== "split") {
      throw new Error("Expected split");
    }
    expect(repaired.root.sizes[0]).toBeCloseTo(1 / 3, 12);
    expect(repaired.root.sizes[1]).toBeCloseTo(1 / 3, 12);
    expect(repaired.root.sizes[2]).toBeCloseTo(1 / 3, 12);
    expectValidSizes(repaired);
  });

  it("resizes a nested split path without altering outer split sizes", () => {
    const two = splitPane(
      singlePaneLayout(),
      "pane-1",
      "right",
      threadContent("thread-2"),
    );
    const nested = splitPane(
      two,
      "pane-2",
      "bottom",
      threadContent("thread-3"),
    );
    const outerResized = resizeSplit(nested, [], 0, 0.3);
    const innerResized = resizeSplit(outerResized, [1], 0, 0.75);

    if (
      outerResized.root.type !== "split" ||
      innerResized.root.type !== "split"
    ) {
      throw new Error("Expected outer row split");
    }
    expect(innerResized.root.sizes).toEqual(outerResized.root.sizes);
    const inner = innerResized.root.children[1];
    if (inner?.type !== "split") {
      throw new Error("Expected nested column split");
    }
    expect(inner.sizes[0]).toBeCloseTo(0.75, 12);
    expect(inner.sizes[1]).toBeCloseTo(0.25, 12);
    expect(resizeSplit(innerResized, [1], 0, 0.75)).toBe(innerResized);
    expectValidSizes(innerResized);
  });
});
