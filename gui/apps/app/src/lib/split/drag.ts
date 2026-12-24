import type { SplitSide } from "@/lib/split/layout";

export const SPLIT_PANE_DATA_ATTR = "data-split-pane-id";

const HORIZONTAL_EDGE = 0.28;
const VERTICAL_EDGE = 0.3;
const OVERLAY_INSET_PX = 5;
const GHOST_OFFSET = { x: 12, y: 8 };
const CLICK_SWALLOW_MS = 300;

const GHOST_STYLE = {
  position: "fixed",
  zIndex: "100",
  pointerEvents: "none",
  left: "-9999px",
  top: "-9999px",
  maxWidth: "260px",
  padding: "6px 12px",
  borderRadius: "10px",
  fontSize: "12.5px",
  whiteSpace: "nowrap",
  overflow: "hidden",
  textOverflow: "ellipsis",
  background: "var(--popover)",
  color: "var(--popover-foreground)",
  border: "1px solid var(--border)",
  boxShadow: "0 6px 20px color-mix(in oklab, var(--ink) 22%, transparent)",
};
const OVERLAY_STYLE = {
  position: "fixed",
  zIndex: "90",
  display: "none",
  pointerEvents: "none",
  borderRadius: "12px",
  background: "color-mix(in oklab, var(--primary) 12%, transparent)",
  border: "2px solid color-mix(in oklab, var(--primary) 55%, transparent)",
  transition:
    "left 0.09s ease-out, top 0.09s ease-out, width 0.09s ease-out, height 0.09s ease-out",
};
const LABEL_STYLE = {
  position: "absolute",
  inset: "0",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  fontSize: "12px",
  fontWeight: "600",
  color: "var(--primary)",
};

type SplitZone = SplitSide | "center";

interface ZoneDecision {
  label: string;
  zone: SplitZone;
}

interface Rect {
  height: number;
  left: number;
  top: number;
  width: number;
}

export interface SplitDropTarget {
  paneId: string;
  zone: SplitZone;
}

/** The pane that counts when no marked pane is under the pointer. */
export interface SplitDragFallbackTarget {
  container: HTMLElement | null;
  paneId: string;
}

interface SplitDragConfig {
  /** Sends Escape so the sidebar's own drag stops. */
  cancelSidebarReorderOnEngage?: boolean;
  decide: (paneId: string, zone: SplitZone) => ZoneDecision | null;
  fadeSourceOnEngage?: boolean;
  fallback?: SplitDragFallbackTarget;
  ghostLabel: string;
  onDrop: (target: SplitDropTarget) => void;
  /** Runs only for drags that engaged. */
  onEnd?: (result: { dropped: boolean }) => void;
  onEngage?: () => void;
  renderGhost?: boolean;
  shouldEngage: (clientX: number, clientY: number) => boolean;
  sourceEl?: HTMLElement | null;
  /** Panes outside this element are no targets. */
  targetBoundary?: HTMLElement;
}

/** Left and right win in the corners. */
function pickZone(
  { height, left, top, width }: Rect,
  clientX: number,
  clientY: number,
): SplitZone {
  const x = width > 0 ? (clientX - left) / width : 0.5;
  const y = height > 0 ? (clientY - top) / height : 0.5;
  if (x < HORIZONTAL_EDGE) return "left";
  if (x > 1 - HORIZONTAL_EDGE) return "right";
  if (y < VERTICAL_EDGE) return "top";
  return y > 1 - VERTICAL_EDGE ? "bottom" : "center";
}

/** The part of the pane that lights up for a zone. */
function zoneBox(rect: Rect, zone: SplitZone): Rect {
  const middleX = rect.left + rect.width / 2;
  const middleY = rect.top + rect.height / 2;
  const left = zone === "right" ? middleX : rect.left + OVERLAY_INSET_PX;
  const top = zone === "bottom" ? middleY : rect.top + OVERLAY_INSET_PX;
  const right =
    zone === "left" ? middleX : rect.left + rect.width - OVERLAY_INSET_PX;
  const bottom =
    zone === "top" ? middleY : rect.top + rect.height - OVERLAY_INSET_PX;
  return { left, top, width: right - left, height: bottom - top };
}

export function decideThreadDrop({
  atMaxPanes,
  threadAlreadyOpen,
  zone,
}: {
  atMaxPanes: boolean;
  threadAlreadyOpen: boolean;
  zone: SplitZone;
}): ZoneDecision {
  if (threadAlreadyOpen) {
    return { zone: "center", label: "Already open — focus pane" };
  }
  return atMaxPanes || zone === "center"
    ? { zone: "center", label: "Replace this chat" }
    : { zone, label: `Split ${zone}` };
}

export function decidePaneDrop({
  isSelf,
  zone,
}: {
  isSelf: boolean;
  zone: SplitZone;
}): ZoneDecision | null {
  if (isSelf) return null;
  return { zone, label: zone === "center" ? "Swap chats" : `Move ${zone}` };
}

/** Up and down stays a reorder. Sideways out of the sidebar becomes a split. */
export function shouldEngageSidebarSplitDrag({
  distance = 12,
  sidebarRightEdge,
  startX,
  startY,
  x,
  y,
}: {
  distance?: number;
  sidebarRightEdge: number;
  startX: number;
  startY: number;
  x: number;
  y: number;
}): boolean {
  const dx = Math.abs(x - startX);
  const dy = Math.abs(y - startY);
  return x > sidebarRightEdge && Math.hypot(dx, dy) > distance && dx > dy;
}

function appendBox(
  parent: HTMLElement,
  style: Partial<CSSStyleDeclaration>,
): HTMLElement {
  const box = document.createElement("div");
  Object.assign(box.style, style);
  parent.append(box);
  return box;
}

function findPaneAt(
  x: number,
  y: number,
  { fallback, targetBoundary }: SplitDragConfig,
): { paneId: string; rect: Rect } | null {
  const isAllowed = (element: Element) =>
    targetBoundary === undefined || targetBoundary.contains(element);
  for (const element of document.elementsFromPoint(x, y)) {
    if (!(element instanceof HTMLElement)) continue;
    const pane = element.closest(`[${SPLIT_PANE_DATA_ATTR}]`);
    if (!pane) continue;
    if (!isAllowed(pane)) break;
    const paneId = pane.getAttribute(SPLIT_PANE_DATA_ATTR) ?? "";
    return { paneId, rect: pane.getBoundingClientRect() };
  }
  if (!fallback?.container || !isAllowed(fallback.container)) return null;
  const rect = fallback.container.getBoundingClientRect();
  const isInside =
    x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
  return isInside ? { paneId: fallback.paneId, rect } : null;
}

/** The browser sends a click after the drag. It must not open what was dragged. */
function swallowNextClick(): void {
  const swallow = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    stop();
  };
  const stop = () => {
    window.removeEventListener("click", swallow, true);
    window.clearTimeout(timer);
  };
  const timer = window.setTimeout(stop, CLICK_SWALLOW_MS);
  window.addEventListener("click", swallow, true);
}

/** Call on pointerdown. Until `shouldEngage` says yes, the drag changes nothing. */
export function beginSplitDrag(config: SplitDragConfig): void {
  const { sourceEl } = config;
  const fadedEl = config.fadeSourceOnEngage === false ? null : sourceEl;
  let chrome: ReturnType<typeof engage> | null = null;
  let target: SplitDropTarget | null = null;

  function engage() {
    if (config.cancelSidebarReorderOnEngage) {
      document.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          code: "Escape",
          bubbles: true,
        }),
      );
    }
    let ghost: HTMLElement | null = null;
    if (config.renderGhost !== false) {
      ghost = appendBox(document.body, GHOST_STYLE);
      ghost.dataset.splitDragGhost = "";
      ghost.textContent = config.ghostLabel;
    }
    const overlay = appendBox(document.body, OVERLAY_STYLE);
    const label = appendBox(overlay, LABEL_STYLE);
    label.dataset.splitDragLabel = "";
    document.body.style.cursor = "grabbing";
    if (fadedEl) fadedEl.style.opacity = "0.45";
    config.onEngage?.();
    return { ghost, label, overlay };
  }

  function onMove(event: PointerEvent): void {
    const { clientX, clientY } = event;
    if (!chrome) {
      if (!config.shouldEngage(clientX, clientY)) return;
      chrome = engage();
    }
    event.preventDefault();
    const { ghost, label, overlay } = chrome;
    if (ghost) {
      ghost.style.left = `${clientX + GHOST_OFFSET.x}px`;
      ghost.style.top = `${clientY + GHOST_OFFSET.y}px`;
    }
    const pane = findPaneAt(clientX, clientY, config);
    const decision =
      pane && config.decide(pane.paneId, pickZone(pane.rect, clientX, clientY));
    if (!decision) {
      target = null;
      overlay.style.display = "none";
      return;
    }
    target = { paneId: pane.paneId, zone: decision.zone };
    const box = zoneBox(pane.rect, decision.zone);
    Object.assign(overlay.style, {
      display: "block",
      left: `${box.left}px`,
      top: `${box.top}px`,
      width: `${box.width}px`,
      height: `${box.height}px`,
    });
    label.textContent = decision.label;
  }

  function end(dropTarget: SplitDropTarget | null): void {
    window.removeEventListener("dragstart", blockNativeDrag);
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", onCancel);
    if (!chrome) return;
    chrome.ghost?.remove();
    chrome.overlay.remove();
    document.body.style.cursor = "";
    if (fadedEl) fadedEl.style.opacity = "";
    swallowNextClick();
    if (dropTarget) config.onDrop(dropTarget);
    config.onEnd?.({ dropped: dropTarget !== null });
  }

  const blockNativeDrag = (event: Event) => event.preventDefault();
  const onUp = () => end(target);
  const onCancel = () => end(null);
  window.addEventListener("dragstart", blockNativeDrag);
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
  window.addEventListener("pointercancel", onCancel);
}
