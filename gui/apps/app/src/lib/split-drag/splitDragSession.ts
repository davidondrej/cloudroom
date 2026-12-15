import {
  pickZone,
  zoneBox,
  type Rect,
  type SplitZone,
  type ZoneDecision,
} from "./zones";

export const SPLIT_PANE_DATA_ATTR = "data-split-pane-id";

const GHOST_OFFSET_X = 12;
const GHOST_OFFSET_Y = 8;
const CLICK_SWALLOW_WINDOW_MS = 300;
const FADED_SOURCE_OPACITY = "0.45";

const GHOST_STYLES: Partial<CSSStyleDeclaration> = {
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

const OVERLAY_STYLES: Partial<CSSStyleDeclaration> = {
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

const LABEL_STYLES: Partial<CSSStyleDeclaration> = {
  position: "absolute",
  inset: "0",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  fontSize: "12px",
  fontWeight: "600",
  color: "var(--primary)",
};

export interface SplitDropTarget {
  paneId: string;
  zone: SplitZone;
}

export interface SplitDragFallbackTarget {
  paneId: string;
  container: HTMLElement | null;
}

export interface SplitDragConfig {
  ghostLabel: string;
  sourceEl?: HTMLElement | null;
  decide: (paneId: string, zone: SplitZone) => ZoneDecision | null;
  onDrop: (target: SplitDropTarget) => void;
  shouldEngage: (clientX: number, clientY: number) => boolean;
  onEngage?: () => void;
  onEnd?: (result: { dropped: boolean }) => void;
  fallback?: SplitDragFallbackTarget;
  targetBoundary?: HTMLElement;
  cancelSidebarReorderOnEngage?: boolean;
  fadeSourceOnEngage?: boolean;
  renderGhost?: boolean;
}

interface HitPane {
  paneId: string;
  rect: DOMRect;
}

interface DragChrome {
  moveGhost: (x: number, y: number) => void;
  showOverlay: (box: Rect, label: string) => void;
  hideOverlay: () => void;
  destroy: () => void;
}

function insideBoundary(
  el: HTMLElement,
  boundary: HTMLElement | undefined,
): boolean {
  return boundary === undefined || boundary.contains(el);
}

function resolveHitPane(
  x: number,
  y: number,
  boundary: HTMLElement | undefined,
  fallback: SplitDragFallbackTarget | undefined,
): HitPane | null {
  const selector = `[${SPLIT_PANE_DATA_ATTR}]`;
  for (const hit of document.elementsFromPoint(x, y)) {
    if (!(hit instanceof HTMLElement)) continue;
    const paneEl = hit.closest<HTMLElement>(selector);
    if (paneEl === null) continue;
    const paneId = paneEl.getAttribute(SPLIT_PANE_DATA_ATTR);
    if (paneId !== null && insideBoundary(paneEl, boundary)) {
      return { paneId, rect: paneEl.getBoundingClientRect() };
    }
    break;
  }

  const container = fallback?.container ?? null;
  if (fallback && container !== null && insideBoundary(container, boundary)) {
    const rect = container.getBoundingClientRect();
    if (
      x >= rect.left &&
      x <= rect.right &&
      y >= rect.top &&
      y <= rect.bottom
    ) {
      return { paneId: fallback.paneId, rect };
    }
  }
  return null;
}

function createStyledDiv(styles: Partial<CSSStyleDeclaration>): HTMLDivElement {
  const el = document.createElement("div");
  Object.assign(el.style, styles);
  return el;
}

function mountDragChrome(ghostLabel: string, showGhost: boolean): DragChrome {
  const overlayEl = createStyledDiv(OVERLAY_STYLES);
  const labelEl = createStyledDiv(LABEL_STYLES);
  labelEl.dataset.splitDragLabel = "";
  overlayEl.append(labelEl);

  let ghostEl: HTMLElement | null = null;
  if (showGhost) {
    ghostEl = createStyledDiv(GHOST_STYLES);
    ghostEl.dataset.splitDragGhost = "";
    ghostEl.textContent = ghostLabel;
    document.body.append(ghostEl);
  }
  document.body.append(overlayEl);

  return {
    moveGhost(x, y) {
      if (ghostEl === null) return;
      ghostEl.style.left = `${x + GHOST_OFFSET_X}px`;
      ghostEl.style.top = `${y + GHOST_OFFSET_Y}px`;
    },
    showOverlay(box, label) {
      overlayEl.style.display = "block";
      overlayEl.style.left = `${box.left}px`;
      overlayEl.style.top = `${box.top}px`;
      overlayEl.style.width = `${box.width}px`;
      overlayEl.style.height = `${box.height}px`;
      labelEl.textContent = label;
    },
    hideOverlay() {
      overlayEl.style.display = "none";
    },
    destroy() {
      ghostEl?.remove();
      overlayEl.remove();
    },
  };
}

function suppressFollowingClick(): void {
  let timerId = 0;
  const intercept = (event: MouseEvent): void => {
    event.stopPropagation();
    event.preventDefault();
    window.clearTimeout(timerId);
    window.removeEventListener("click", intercept, true);
  };
  window.addEventListener("click", intercept, true);
  timerId = window.setTimeout(
    () => window.removeEventListener("click", intercept, true),
    CLICK_SWALLOW_WINDOW_MS,
  );
}

export function beginSplitDrag(config: SplitDragConfig): void {
  let active = true;
  let engaged = false;
  let currentTarget: SplitDropTarget | null = null;
  let chrome: DragChrome | null = null;

  const shouldFadeSource =
    config.sourceEl != null && config.fadeSourceOnEngage !== false;

  const blockNativeDrag = (event: DragEvent): void => {
    event.preventDefault();
  };

  const cleanup = (wasEngaged: boolean): void => {
    window.removeEventListener("dragstart", blockNativeDrag);
    window.removeEventListener("pointermove", onPointerMove);
    window.removeEventListener("pointerup", onPointerUp);
    window.removeEventListener("pointercancel", onPointerCancel);
    chrome?.destroy();
    chrome = null;
    if (wasEngaged) {
      document.body.style.cursor = "";
      if (shouldFadeSource && config.sourceEl) {
        config.sourceEl.style.opacity = "";
      }
    }
  };

  const startSession = (): void => {
    engaged = true;
    if (config.cancelSidebarReorderOnEngage) {
      document.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          code: "Escape",
          bubbles: true,
        }),
      );
    }
    chrome = mountDragChrome(config.ghostLabel, config.renderGhost !== false);
    document.body.style.cursor = "grabbing";
    if (shouldFadeSource && config.sourceEl) {
      config.sourceEl.style.opacity = FADED_SOURCE_OPACITY;
    }
    config.onEngage?.();
  };

  function onPointerMove(event: PointerEvent): void {
    if (!active) return;
    if (!engaged) {
      if (!config.shouldEngage(event.clientX, event.clientY)) return;
      startSession();
    }
    event.preventDefault();
    chrome?.moveGhost(event.clientX, event.clientY);

    const hit = resolveHitPane(
      event.clientX,
      event.clientY,
      config.targetBoundary,
      config.fallback,
    );
    const decision =
      hit === null
        ? null
        : config.decide(
            hit.paneId,
            pickZone(hit.rect, event.clientX, event.clientY),
          );
    if (hit === null || decision === null) {
      currentTarget = null;
      chrome?.hideOverlay();
      return;
    }
    currentTarget = { paneId: hit.paneId, zone: decision.zone };
    chrome?.showOverlay(zoneBox(hit.rect, decision.zone), decision.label);
  }

  const finish = (allowDrop: boolean): void => {
    if (!active) return;
    active = false;
    const wasEngaged = engaged;
    const dropTarget = allowDrop && wasEngaged ? currentTarget : null;
    cleanup(wasEngaged);
    if (wasEngaged) suppressFollowingClick();
    if (dropTarget !== null) config.onDrop(dropTarget);
    if (wasEngaged) config.onEnd?.({ dropped: dropTarget !== null });
  };

  function onPointerUp(): void {
    finish(true);
  }

  function onPointerCancel(): void {
    finish(false);
  }

  window.addEventListener("dragstart", blockNativeDrag);
  window.addEventListener("pointermove", onPointerMove);
  window.addEventListener("pointerup", onPointerUp);
  window.addEventListener("pointercancel", onPointerCancel);
}
