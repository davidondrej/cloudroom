import { z } from "zod";

export const MAX_PANES = 8;
export const SPLIT_LAYOUT_STORAGE_KEY = "room.splitLayout";
const SCHEMA_VERSION = 1;

const MIN_PAIR_FRACTION = 0.15;
const SIZE_EPSILON = 1e-12;
const SIZE_SUM_TOLERANCE = 1e-9;

const idSchema = z.string().min(1);
const paneContentSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("thread"),
    projectId: idSchema,
    threadId: idSchema,
  }),
  z.strictObject({ kind: z.literal("new-thread") }),
  z.strictObject({
    kind: z.literal("plugin-panel"),
    pluginId: idSchema,
    panelPath: idSchema,
    subPath: z.string(),
  }),
]);
const paneSchema = z.strictObject({
  type: z.literal("pane"),
  paneId: idSchema,
  content: paneContentSchema,
});

export type PaneContent = z.infer<typeof paneContentSchema>;
export type PaneNode = z.infer<typeof paneSchema>;

interface SplitNode {
  type: "split";
  dir: "row" | "col";
  children: LayoutNode[];
  /** Shares of the split, one per child. They add up to 1. */
  sizes: number[];
}

export type LayoutNode = PaneNode | SplitNode;

export interface SplitLayout {
  focusedPaneId: string;
  root: LayoutNode;
}

/** Child indexes from the root down to a split. */
export type SplitPath = readonly number[];
export type SplitSide = "left" | "right" | "top" | "bottom";

export interface PaneRect {
  h: number;
  w: number;
  x: number;
  y: number;
}

// Every function here is pure and returns the same object when nothing changes.

const sum = (sizes: readonly number[]) => sizes.reduce((a, b) => a + b, 0);

function evenSplit(dir: SplitNode["dir"], children: LayoutNode[]): SplitNode {
  const sizes = children.map(() => 1 / children.length);
  return { type: "split", dir, children, sizes };
}

/** The sizes as shares of 1. Broken ones count as equal. */
function shares({ children, sizes }: SplitNode): number[] {
  const total = sum(sizes);
  const usable =
    sizes.length === children.length &&
    sizes.every((size) => size > 0) &&
    Number.isFinite(total);
  if (!usable) return children.map(() => 1 / children.length);
  // Dividing by almost 1 would nudge sizes nobody touched.
  const divisor = Math.abs(total - 1) < SIZE_EPSILON ? 1 : total;
  return sizes.map((size) => size / divisor);
}

/** All panes in reading order. */
export function listPanes(root: LayoutNode): PaneNode[] {
  return root.type === "pane" ? [root] : root.children.flatMap(listPanes);
}

export const countPanes = (root: LayoutNode): number => listPanes(root).length;

export function findPane(root: LayoutNode, paneId: string): PaneNode | null {
  return listPanes(root).find((pane) => pane.paneId === paneId) ?? null;
}

function showsSame(left: PaneContent, right: PaneContent): boolean {
  if (left.kind === "thread") {
    return right.kind === "thread" && left.threadId === right.threadId;
  }
  if (left.kind === "new-thread") return right.kind === "new-thread";
  return (
    right.kind === "plugin-panel" &&
    left.pluginId === right.pluginId &&
    left.panelPath === right.panelPath
  );
}

export function findPaneByContent(
  root: LayoutNode,
  content: PaneContent,
): PaneNode | null {
  return (
    listPanes(root).find((pane) => showsSame(pane.content, content)) ?? null
  );
}

export const findPaneByThread = (root: LayoutNode, threadId: string) =>
  findPaneByContent(root, { kind: "thread", projectId: "", threadId });

export function computePaneRects(root: LayoutNode): Map<string, PaneRect> {
  const rects = new Map<string, PaneRect>();
  const place = (node: LayoutNode, rect: PaneRect): void => {
    if (node.type === "pane") {
      rects.set(node.paneId, rect);
      return;
    }
    const sizes = shares(node);
    let start = 0;
    node.children.forEach((child, index) => {
      const share = sizes[index] ?? 0;
      place(
        child,
        node.dir === "row"
          ? { ...rect, x: rect.x + rect.w * start, w: rect.w * share }
          : { ...rect, y: rect.y + rect.h * start, h: rect.h * share },
      );
      start += share;
    });
  };
  place(root, { x: 0, y: 0, w: 1, h: 1 });
  return rects;
}

function pathTo(root: LayoutNode, paneId: string): number[] | null {
  if (root.type === "pane") return root.paneId === paneId ? [] : null;
  for (const [index, child] of root.children.entries()) {
    const path = pathTo(child, paneId);
    if (path) return [index, ...path];
  }
  return null;
}

/** Changes one node, or takes it out for null. A split left with one child goes too. */
function updateAt(
  node: LayoutNode,
  [index, ...rest]: SplitPath,
  change: (node: LayoutNode) => LayoutNode | null,
): LayoutNode | null {
  if (index === undefined) return change(node);
  const child = node.type === "split" ? node.children[index] : undefined;
  if (node.type === "pane" || !child) return node;
  const next = updateAt(child, rest, change);
  if (next === child) return node;
  const children = [...node.children];
  if (next) {
    children[index] = next;
    return { ...node, children };
  }
  children.splice(index, 1);
  const [only] = children;
  return only && children.length === 1 ? only : evenSplit(node.dir, children);
}

function insertBeside(
  root: LayoutNode,
  target: readonly number[],
  side: SplitSide,
  pane: PaneNode,
): LayoutNode {
  const dir = side === "left" || side === "right" ? "row" : "col";
  const isBefore = side === "left" || side === "top";
  let joinsSplit = false;
  const joined = updateAt(root, target.slice(0, -1), (parent) => {
    const index = target.at(-1);
    if (parent.type === "pane" || parent.dir !== dir || index === undefined) {
      return parent;
    }
    joinsSplit = true;
    const children = [...parent.children];
    children.splice(isBefore ? index : index + 1, 0, pane);
    return evenSplit(dir, children);
  });
  const result = joinsSplit
    ? joined
    : updateAt(root, target, (node) =>
        evenSplit(dir, isBefore ? [pane, node] : [node, pane]),
      );
  return result ?? root;
}

export function setFocus(layout: SplitLayout, paneId: string): SplitLayout {
  return paneId === layout.focusedPaneId || !findPane(layout.root, paneId)
    ? layout
    : { ...layout, focusedPaneId: paneId };
}

export function splitPane(
  layout: SplitLayout,
  targetPaneId: string,
  side: SplitSide,
  content: PaneContent,
): SplitLayout {
  const target = pathTo(layout.root, targetPaneId);
  if (!target || countPanes(layout.root) >= MAX_PANES) return layout;
  let number = 1;
  while (findPane(layout.root, `pane-${number}`)) number += 1;
  const paneId = `pane-${number}`;
  const pane: PaneNode = { type: "pane", paneId, content };
  return {
    root: insertBeside(layout.root, target, side, pane),
    focusedPaneId: paneId,
  };
}

export function removePane(layout: SplitLayout, paneId: string): SplitLayout {
  const panes = listPanes(layout.root);
  const path = pathTo(layout.root, paneId);
  if (!path || panes.length === 1) return layout;
  const root = updateAt(layout.root, path, () => null) ?? layout.root;
  if (layout.focusedPaneId !== paneId) return { ...layout, root };
  const at = panes.findIndex((pane) => pane.paneId === paneId);
  const next = panes[at + 1] ?? panes[at - 1];
  return { root, focusedPaneId: next?.paneId ?? paneId };
}

export function movePane(
  layout: SplitLayout,
  paneId: string,
  targetPaneId: string,
  side: SplitSide,
): SplitLayout {
  const pane = findPane(layout.root, paneId);
  if (!pane || paneId === targetPaneId) return layout;
  const { root } = removePane(layout, paneId);
  const target = pathTo(root, targetPaneId);
  return target
    ? { root: insertBeside(root, target, side, pane), focusedPaneId: paneId }
    : layout;
}

function fill(
  node: LayoutNode,
  paneId: string,
  content: PaneContent,
): LayoutNode {
  if (node.type === "pane") {
    return node.paneId === paneId ? { ...node, content } : node;
  }
  const children = node.children.map((child) => fill(child, paneId, content));
  return children.some((child, index) => child !== node.children[index])
    ? { ...node, children }
    : node;
}

export function replacePaneContent(
  layout: SplitLayout,
  paneId: string,
  content: PaneContent,
): SplitLayout {
  const pane = findPane(layout.root, paneId);
  const isSame = pane?.content === content && layout.focusedPaneId === paneId;
  if (!pane || isSame) return layout;
  return { root: fill(layout.root, paneId, content), focusedPaneId: paneId };
}

export function swapPanes(
  layout: SplitLayout,
  paneId: string,
  targetPaneId: string,
): SplitLayout {
  const pane = findPane(layout.root, paneId);
  const target = findPane(layout.root, targetPaneId);
  if (!pane || !target || paneId === targetPaneId) return layout;
  const half = fill(layout.root, paneId, target.content);
  const root = fill(half, targetPaneId, pane.content);
  return { root, focusedPaneId: targetPaneId };
}

export const clampSplitPairFraction = (fraction: number): number =>
  Math.min(1 - MIN_PAIR_FRACTION, Math.max(MIN_PAIR_FRACTION, fraction));

/** `fraction` is the first child's part of the pair at `childIndex`. */
export function resizeSplit(
  layout: SplitLayout,
  splitPath: SplitPath,
  childIndex: number,
  fraction: number,
): SplitLayout {
  const root = updateAt(layout.root, splitPath, (node) => {
    if (node.type === "pane" || Number.isNaN(fraction)) return node;
    const sizes = shares(node);
    const pair = (sizes[childIndex] ?? NaN) + (sizes[childIndex + 1] ?? NaN);
    if (Number.isNaN(pair)) return node;
    const size = pair * clampSplitPairFraction(fraction);
    sizes.splice(childIndex, 2, size, pair - size);
    const isSame = sizes.every((next, index) => {
      return Math.abs(next - (node.sizes[index] ?? NaN)) < SIZE_EPSILON;
    });
    return isSame ? node : { ...node, sizes };
  });
  return root && root !== layout.root ? { ...layout, root } : layout;
}

export function serializeSplitLayout(layout: SplitLayout): string {
  return JSON.stringify({ version: SCHEMA_VERSION, layout });
}

const splitSchema = z.strictObject({
  type: z.literal("split"),
  dir: z.enum(["row", "col"]),
  children: z.array(z.unknown()).min(2).max(MAX_PANES),
  sizes: z.array(z.number().positive()),
});
const storedLayoutSchema = z.strictObject({
  version: z.literal(SCHEMA_VERSION),
  layout: z.strictObject({ root: z.unknown(), focusedPaneId: idSchema }),
});

/** Throws on anything unexpected. The depth limit stops endless nesting. */
function parseNode(value: unknown, depth = 1): LayoutNode {
  const pane = paneSchema.safeParse(value);
  if (pane.success) return pane.data;
  const split = splitSchema.parse(value);
  const { sizes } = split;
  if (
    depth > MAX_PANES ||
    sizes.length !== split.children.length ||
    Math.abs(sum(sizes) - 1) > SIZE_SUM_TOLERANCE
  ) {
    throw new Error("Invalid split");
  }
  const children = split.children.map((child) => parseNode(child, depth + 1));
  return { ...split, children };
}

export function deserializeSplitLayout(
  storedValue: string | null,
): SplitLayout | null {
  if (storedValue === null) return null;
  try {
    const { layout } = storedLayoutSchema.parse(JSON.parse(storedValue));
    const root = parseNode(layout.root);
    const ids = listPanes(root).map((pane) => pane.paneId);
    const isValid =
      ids.length <= MAX_PANES &&
      new Set(ids).size === ids.length &&
      ids.includes(layout.focusedPaneId);
    return isValid ? { root, focusedPaneId: layout.focusedPaneId } : null;
  } catch {
    return null;
  }
}
