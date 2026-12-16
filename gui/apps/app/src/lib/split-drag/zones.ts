import type { SplitSide } from "@/lib/split-layout";

export type SplitZone = SplitSide | "center";

export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface ZoneDecision {
  zone: SplitZone;
  label: string;
}

const HORIZONTAL_EDGE_RATIO = 0.28;
const VERTICAL_EDGE_RATIO = 0.3;
const OVERLAY_INSET_PX = 5;
const SIDEBAR_ENGAGE_MIN_DISTANCE_PX = 12;

export function pickZone(
  rect: Rect,
  clientX: number,
  clientY: number,
): SplitZone {
  const rx = rect.width > 0 ? (clientX - rect.left) / rect.width : 0.5;
  const ry = rect.height > 0 ? (clientY - rect.top) / rect.height : 0.5;
  if (rx < HORIZONTAL_EDGE_RATIO) return "left";
  if (rx > 1 - HORIZONTAL_EDGE_RATIO) return "right";
  if (ry < VERTICAL_EDGE_RATIO) return "top";
  if (ry > 1 - VERTICAL_EDGE_RATIO) return "bottom";
  return "center";
}

export function zoneBox(rect: Rect, zone: SplitZone): Rect {
  const m = OVERLAY_INSET_PX;
  const x0 = zone === "right" ? rect.left + rect.width / 2 : rect.left + m;
  const x1 =
    zone === "left" ? rect.left + rect.width / 2 : rect.left + rect.width - m;
  const y0 = zone === "bottom" ? rect.top + rect.height / 2 : rect.top + m;
  const y1 =
    zone === "top" ? rect.top + rect.height / 2 : rect.top + rect.height - m;
  return { left: x0, top: y0, width: x1 - x0, height: y1 - y0 };
}

export interface ThreadDropOptions {
  zone: SplitZone;
  threadAlreadyOpen: boolean;
  atMaxPanes: boolean;
}

export function decideThreadDrop({
  zone,
  threadAlreadyOpen,
  atMaxPanes,
}: ThreadDropOptions): ZoneDecision {
  if (threadAlreadyOpen) {
    return { zone: "center", label: "Already open — focus pane" };
  }
  if (atMaxPanes || zone === "center") {
    return { zone: "center", label: "Replace this chat" };
  }
  return { zone, label: `Split ${zone}` };
}

export interface PaneDropOptions {
  zone: SplitZone;
  isSelf: boolean;
}

export function decidePaneDrop({
  zone,
  isSelf,
}: PaneDropOptions): ZoneDecision | null {
  if (isSelf) return null;
  return zone === "center"
    ? { zone: "center", label: "Swap chats" }
    : { zone, label: `Move ${zone}` };
}

export interface SidebarSplitDragCheck {
  startX: number;
  startY: number;
  x: number;
  y: number;
  sidebarRightEdge: number;
  distance?: number;
}

export function shouldEngageSidebarSplitDrag({
  startX,
  startY,
  x,
  y,
  sidebarRightEdge,
  distance = SIDEBAR_ENGAGE_MIN_DISTANCE_PX,
}: SidebarSplitDragCheck): boolean {
  if (x <= sidebarRightEdge) return false;
  const dx = x - startX;
  const dy = y - startY;
  return Math.abs(dx) > Math.abs(dy) && Math.hypot(dx, dy) > distance;
}
