import { expect, it } from "vitest";
import {
  deserializeSplitLayout,
  MAX_PANES,
  movePane,
  removePane,
  resizeSplit,
  serializeSplitLayout,
  setFocus,
  splitPane,
  type LayoutNode,
  type SplitLayout,
  type SplitSide,
} from "./layout";

const NEW = { kind: "new-thread" } as const;
const start: SplitLayout = {
  root: { type: "pane", paneId: "home", content: NEW },
  focusedPaneId: "home",
};

/** Splits panes in turn. New panes are called pane-1, pane-2 and so on. */
const build = (...steps: [target: string, side: SplitSide][]) =>
  steps.reduce((layout, [target, side]) => splitPane(layout, target, side, NEW), start);

/** The layout as short text: `row(home col(pane-1 pane-2)) > focused pane`. */
const draw = ({ root, focusedPaneId }: SplitLayout) => {
  const text = (node: LayoutNode): string =>
    node.type === "pane" ? node.paneId : `${node.dir}(${node.children.map(text).join(" ")})`;
  return `${text(root)} > ${focusedPaneId}`;
};
const sizes = ({ root }: SplitLayout) => (root.type === "split" ? root.sizes : []);

it("opens a new pane on the chosen side and focuses it", () => {
  expect(draw(build(["home", "right"]))).toBe("row(home pane-1) > pane-1");
  expect(draw(build(["home", "top"]))).toBe("col(pane-1 home) > pane-1");
  const joined = build(["home", "right"], ["home", "right"]);
  expect(draw(joined)).toBe("row(home pane-2 pane-1) > pane-2");
  expect(sizes(joined)).toEqual([1 / 3, 1 / 3, 1 / 3]);
  expect(draw(build(["home", "right"], ["pane-1", "bottom"]))).toBe(
    "row(home col(pane-1 pane-2)) > pane-2",
  );
});

it("opens no more panes than the limit", () => {
  const full = build(...Array.from({ length: MAX_PANES - 1 }, (): [string, SplitSide] => ["home", "right"]));
  expect(sizes(full)).toHaveLength(MAX_PANES);
  expect(splitPane(full, "home", "left", NEW)).toBe(full);
});

it("closes a pane, drops the empty split around it and focuses a neighbour", () => {
  const layout = build(["home", "right"], ["pane-1", "bottom"]);
  expect(draw(removePane(layout, "pane-2"))).toBe("row(home pane-1) > pane-1");
  expect(draw(removePane(setFocus(layout, "home"), "home"))).toBe("col(pane-1 pane-2) > pane-1");
  const middle = build(["home", "right"], ["home", "right"]);
  expect(draw(removePane(middle, "pane-2"))).toBe("row(home pane-1) > pane-1");
  expect(removePane(start, "home")).toBe(start);
});

it("moves a pane next to another one", () => {
  const layout = build(["home", "right"], ["pane-1", "right"]);
  expect(draw(movePane(layout, "home", "pane-2", "bottom"))).toBe("row(pane-1 col(pane-2 home)) > home");
  expect(draw(movePane(build(["home", "right"]), "home", "pane-1", "top"))).toBe("col(home pane-1) > home");
  expect(movePane(layout, "home", "home", "left")).toBe(layout);
});

it("resizes two neighbours only, and never squeezes one away", () => {
  const layout = build(["home", "right"], ["home", "right"]);
  const [first = 0, second = 0, third] = sizes(resizeSplit(layout, [], 0, 0));
  expect(first).toBeCloseTo(0.15 * (2 / 3));
  expect(first + second).toBeCloseTo(2 / 3);
  expect(third).toBe(1 / 3);
  expect(sizes(resizeSplit(build(["home", "right"]), [], 0, 5))[0]).toBeCloseTo(0.85);
});

it("restores a saved layout, and starts empty when it is broken", () => {
  const layout = build(["home", "right"], ["pane-1", "bottom"]);
  const saved = serializeSplitLayout(layout);
  const restored = deserializeSplitLayout(saved);
  expect(restored).toEqual(layout);
  // Saving it again must give the same text, or an unchanged layout looks changed.
  expect(restored && serializeSplitLayout(restored)).toBe(saved);
  const broken = {
    "no JSON": saved.slice(1),
    "other version": saved.replace('"version":1', '"version":2'),
    "two panes with one id": saved.replace('"paneId":"pane-1"', '"paneId":"home"'),
    "unknown focus": saved.replace('"focusedPaneId":"pane-2"', '"focusedPaneId":"gone"'),
    "wrong sizes": saved.replace("[0.5,0.5]", "[0.5,0.6]"),
  };
  for (const [problem, text] of Object.entries(broken)) {
    expect(text, problem).not.toBe(saved);
    expect(deserializeSplitLayout(text), problem).toBeNull();
  }
});
