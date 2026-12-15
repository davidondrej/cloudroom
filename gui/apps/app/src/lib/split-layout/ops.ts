import type {
  LayoutNode,
  PaneContent,
  PaneNode,
  SplitLayout,
  SplitNode,
  SplitPath,
  SplitSide,
} from "./types";

export const MAX_PANES = 8;

const MIN_PAIR_FRACTION = 0.15;
const MAX_PAIR_FRACTION = 0.85;
const SIZE_EPSILON = 1e-12;

export function clampSplitPairFraction(fraction: number): number {
  return Math.min(MAX_PAIR_FRACTION, Math.max(MIN_PAIR_FRACTION, fraction));
}

function uniformSizes(count: number): number[] {
  return count > 0 ? Array.from({ length: count }, () => 1 / count) : [];
}

function findFirstPane(
  node: LayoutNode,
  match: (pane: PaneNode) => boolean,
): PaneNode | null {
  if (node.type === "pane") return match(node) ? node : null;
  for (const child of node.children) {
    const found = findFirstPane(child, match);
    if (found !== null) return found;
  }
  return null;
}

function updatePanes(
  node: LayoutNode,
  transform: (pane: PaneNode) => LayoutNode,
): LayoutNode {
  if (node.type === "pane") return transform(node);
  let changed = false;
  const children = node.children.map((child) => {
    const next = updatePanes(child, transform);
    if (next !== child) changed = true;
    return next;
  });
  return changed ? { ...node, children } : node;
}

export function listPanes(root: LayoutNode): PaneNode[] {
  const out: PaneNode[] = [];
  const collect = (node: LayoutNode): void => {
    if (node.type === "pane") {
      out.push(node);
      return;
    }
    for (const child of node.children) collect(child);
  };
  collect(root);
  return out;
}

export function countPanes(root: LayoutNode): number {
  if (root.type === "pane") return 1;
  let total = 0;
  for (const child of root.children) total += countPanes(child);
  return total;
}

export function findPane(root: LayoutNode, paneId: string): PaneNode | null {
  return findFirstPane(root, (pane) => pane.paneId === paneId);
}

export function findPaneByThread(
  root: LayoutNode,
  threadId: string,
): PaneNode | null {
  return findFirstPane(
    root,
    (pane) =>
      pane.content.kind === "thread" && pane.content.threadId === threadId,
  );
}

export function findPaneByContent(
  root: LayoutNode,
  content: PaneContent,
): PaneNode | null {
  return findFirstPane(root, ({ content: candidate }) => {
    if (candidate.kind !== content.kind) return false;
    if (content.kind === "new-thread") return true;
    if (content.kind === "thread") {
      return (
        candidate.kind === "thread" && candidate.threadId === content.threadId
      );
    }
    return (
      candidate.kind === "plugin-panel" &&
      candidate.pluginId === content.pluginId &&
      candidate.panelPath === content.panelPath
    );
  });
}

function allocatePaneId(root: LayoutNode): string {
  const existing = new Set(listPanes(root).map((pane) => pane.paneId));
  let n = 1;
  while (existing.has(`pane-${n}`)) n += 1;
  return `pane-${n}`;
}

function insertRelativeToTarget(
  node: LayoutNode,
  targetPaneId: string,
  side: SplitSide,
  inserted: PaneNode,
): LayoutNode {
  const dir: SplitNode["dir"] =
    side === "left" || side === "right" ? "row" : "col";
  const before = side === "left" || side === "top";

  if (node.type === "pane") {
    if (node.paneId !== targetPaneId) return node;
    return {
      type: "split",
      dir,
      sizes: [0.5, 0.5],
      children: before ? [inserted, node] : [node, inserted],
    };
  }

  if (node.dir === dir) {
    const directIdx = node.children.findIndex(
      (child) => child.type === "pane" && child.paneId === targetPaneId,
    );
    if (directIdx !== -1) {
      const at = before ? directIdx : directIdx + 1;
      const children = [
        ...node.children.slice(0, at),
        inserted,
        ...node.children.slice(at),
      ];
      return { ...node, children, sizes: uniformSizes(children.length) };
    }
  }

  for (let i = 0; i < node.children.length; i += 1) {
    const child = node.children[i];
    if (child === undefined) continue;
    const updated = insertRelativeToTarget(child, targetPaneId, side, inserted);
    if (updated !== child) {
      const children = [...node.children];
      children[i] = updated;
      return { ...node, children };
    }
  }
  return node;
}

function extractPane(
  node: LayoutNode,
  paneId: string,
): { remaining: LayoutNode | null; extracted: PaneNode | null } {
  if (node.type === "pane") {
    return node.paneId === paneId
      ? { remaining: null, extracted: node }
      : { remaining: node, extracted: null };
  }
  for (let i = 0; i < node.children.length; i += 1) {
    const child = node.children[i];
    if (child === undefined) continue;
    const inner = extractPane(child, paneId);
    if (inner.extracted === null) continue;
    if (inner.remaining === null) {
      const survivors = node.children.filter((_c, idx) => idx !== i);
      if (survivors.length === 1) {
        return { remaining: survivors[0] ?? null, extracted: inner.extracted };
      }
      return {
        remaining: {
          ...node,
          children: survivors,
          sizes: uniformSizes(survivors.length),
        },
        extracted: inner.extracted,
      };
    }
    const children = [...node.children];
    children[i] = inner.remaining;
    return {
      remaining: { ...node, children },
      extracted: inner.extracted,
    };
  }
  return { remaining: node, extracted: null };
}

export function splitPane(
  layout: SplitLayout,
  targetPaneId: string,
  side: SplitSide,
  content: PaneContent,
): SplitLayout {
  if (
    countPanes(layout.root) >= MAX_PANES ||
    findPane(layout.root, targetPaneId) === null
  ) {
    return layout;
  }
  const created: PaneNode = {
    type: "pane",
    paneId: allocatePaneId(layout.root),
    content,
  };
  return {
    root: insertRelativeToTarget(layout.root, targetPaneId, side, created),
    focusedPaneId: created.paneId,
  };
}

export function replacePaneContent(
  layout: SplitLayout,
  paneId: string,
  content: PaneContent,
): SplitLayout {
  const existing = findPane(layout.root, paneId);
  if (existing === null) return layout;
  if (existing.content === content && layout.focusedPaneId === paneId) {
    return layout;
  }
  return {
    root: updatePanes(layout.root, (pane) =>
      pane.paneId === paneId ? { ...pane, content } : pane,
    ),
    focusedPaneId: paneId,
  };
}

export function removePane(layout: SplitLayout, paneId: string): SplitLayout {
  const before = listPanes(layout.root);
  const removedAt = before.findIndex((pane) => pane.paneId === paneId);
  if (before.length <= 1 || removedAt === -1) return layout;

  const { remaining, extracted } = extractPane(layout.root, paneId);
  if (remaining === null || extracted === null) return layout;

  const after = listPanes(remaining);
  const focusedPaneId =
    layout.focusedPaneId === paneId
      ? (after[Math.min(removedAt, after.length - 1)]?.paneId ??
        layout.focusedPaneId)
      : layout.focusedPaneId;
  return { root: remaining, focusedPaneId };
}

export function movePane(
  layout: SplitLayout,
  paneId: string,
  targetPaneId: string,
  side: SplitSide,
): SplitLayout {
  if (
    paneId === targetPaneId ||
    findPane(layout.root, paneId) === null ||
    findPane(layout.root, targetPaneId) === null
  ) {
    return layout;
  }
  const { remaining, extracted } = extractPane(layout.root, paneId);
  if (remaining === null || extracted === null) return layout;
  return {
    root: insertRelativeToTarget(remaining, targetPaneId, side, extracted),
    focusedPaneId: paneId,
  };
}

export function swapPanes(
  layout: SplitLayout,
  paneId: string,
  targetPaneId: string,
): SplitLayout {
  if (paneId === targetPaneId) return layout;
  const first = findPane(layout.root, paneId);
  const second = findPane(layout.root, targetPaneId);
  if (first === null || second === null) return layout;
  return {
    root: updatePanes(layout.root, (pane) => {
      if (pane.paneId === paneId) return { ...pane, content: second.content };
      if (pane.paneId === targetPaneId) {
        return { ...pane, content: first.content };
      }
      return pane;
    }),
    focusedPaneId: targetPaneId,
  };
}

function resolveUnitSizes(
  sizes: readonly number[],
  childCount: number,
): number[] {
  if (
    sizes.length !== childCount ||
    sizes.some((size) => !Number.isFinite(size) || size <= 0)
  ) {
    return uniformSizes(childCount);
  }
  const total = sizes.reduce((sum, size) => sum + size, 0);
  if (!Number.isFinite(total) || total <= 0) {
    return uniformSizes(childCount);
  }
  return Math.abs(total - 1) <= SIZE_EPSILON
    ? [...sizes]
    : sizes.map((size) => size / total);
}

function rewriteSplitNode(
  node: LayoutNode,
  path: SplitPath,
  depth: number,
  mutate: (split: SplitNode) => SplitNode | null,
): LayoutNode | null {
  if (depth === path.length) {
    return node.type === "split" ? mutate(node) : null;
  }
  if (node.type !== "split") return null;
  const index = path[depth];
  if (
    index === undefined ||
    !Number.isInteger(index) ||
    index < 0 ||
    index >= node.children.length
  ) {
    return null;
  }
  const child = node.children[index];
  if (child === undefined) return null;
  const updated = rewriteSplitNode(child, path, depth + 1, mutate);
  if (updated === null) return null;
  const children = [...node.children];
  children[index] = updated;
  return { ...node, children };
}

export function resizeSplit(
  layout: SplitLayout,
  splitPath: SplitPath,
  childIndex: number,
  fraction: number,
): SplitLayout {
  if (!Number.isFinite(fraction)) return layout;
  const root = rewriteSplitNode(layout.root, splitPath, 0, (split) => {
    if (
      !Number.isInteger(childIndex) ||
      childIndex < 0 ||
      childIndex + 1 >= split.children.length
    ) {
      return null;
    }
    const base = resolveUnitSizes(split.sizes, split.children.length);
    const left = base[childIndex];
    const right = base[childIndex + 1];
    if (left === undefined || right === undefined) return null;

    const pairSum = left + right;
    const nextLeft = pairSum * clampSplitPairFraction(fraction);
    const nextRight = pairSum - nextLeft;
    if (!(nextLeft > 0) || !(nextRight > 0)) return null;

    const sizes = [...base];
    sizes[childIndex] = nextLeft;
    sizes[childIndex + 1] = nextRight;

    const unchanged =
      split.sizes.length === sizes.length &&
      sizes.every((value, i) => {
        const previous = split.sizes[i];
        return (
          previous !== undefined && Math.abs(value - previous) <= SIZE_EPSILON
        );
      });
    return unchanged ? null : { ...split, sizes };
  });
  return root === null ? layout : { ...layout, root };
}

export function setFocus(layout: SplitLayout, paneId: string): SplitLayout {
  if (
    layout.focusedPaneId === paneId ||
    findPane(layout.root, paneId) === null
  ) {
    return layout;
  }
  return { ...layout, focusedPaneId: paneId };
}
