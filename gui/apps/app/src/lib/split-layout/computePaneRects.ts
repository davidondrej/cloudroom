import type { LayoutNode } from "./types";

export interface PaneRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

function splitWeights(sizes: readonly number[], count: number): number[] {
  if (count <= 0) return [];
  if (
    sizes.length === count &&
    sizes.every((size) => Number.isFinite(size) && size > 0)
  ) {
    const total = sizes.reduce((acc, size) => acc + size, 0);
    if (Number.isFinite(total) && total > 0) {
      return sizes.map((size) => size / total);
    }
  }
  return Array.from({ length: count }, () => 1 / count);
}

function walkRects(
  node: LayoutNode,
  bounds: PaneRect,
  rects: Map<string, PaneRect>,
): void {
  if (node.type === "pane") {
    rects.set(node.paneId, bounds);
    return;
  }
  const weights = splitWeights(node.sizes, node.children.length);
  let cursor = 0;
  for (let i = 0; i < node.children.length; i += 1) {
    const child = node.children[i];
    const weight = weights[i];
    if (child === undefined || weight === undefined) continue;
    const childBounds: PaneRect =
      node.dir === "row"
        ? {
            x: bounds.x + bounds.w * cursor,
            y: bounds.y,
            w: bounds.w * weight,
            h: bounds.h,
          }
        : {
            x: bounds.x,
            y: bounds.y + bounds.h * cursor,
            w: bounds.w,
            h: bounds.h * weight,
          };
    walkRects(child, childBounds, rects);
    cursor += weight;
  }
}

export function computePaneRects(root: LayoutNode): Map<string, PaneRect> {
  const rects = new Map<string, PaneRect>();
  walkRects(root, { x: 0, y: 0, w: 1, h: 1 }, rects);
  return rects;
}
