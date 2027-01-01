export interface SelectionAnchorPoint { x: number; y: number }
export type SelectionAnchorSide = "top" | "bottom";
export interface SelectionAnchor { point: SelectionAnchorPoint; side: SelectionAnchorSide }

export interface MessageProseSelection {
  /** Trimmed text, plus any context, for Reply and other chat actions. */
  text: string;
  /** Exactly what the user selected, for Copy. Falls back to `text`. */
  copyText?: string;
  rect: DOMRect;
  anchorPoint?: SelectionAnchorPoint;
  anchorSide?: SelectionAnchorSide;
  /** Element whose scroll and layout ancestors move this selection. */
  anchorElement?: Element | null;
  /** Live viewport anchor rect, re-read on scroll, resize, or layout shifts. */
  getAnchorRect?: () => DOMRect | null;
  sourceSeqEnd?: number;
}

const DRAG_SLOP_PX = 4;
const MEDIA_SELECTOR = "audio, canvas, embed, iframe, img, object, video";
const elOf = (node: Node): Element | null => (node instanceof Element ? node : node.parentElement);

export function isSelectionWithinNode(
  container: Pick<Node, "contains"> | null,
  sel: { isCollapsed: boolean; anchorNode: Node | null; focusNode: Node | null; commonAncestorContainer: Node | null } | null,
): boolean {
  if (!container || !sel || sel.isCollapsed || !sel.anchorNode || !sel.focusNode) return false;
  return container.contains(sel.anchorNode) && container.contains(sel.focusNode) && (sel.commonAncestorContainer === null || container.contains(sel.commonAncestorContainer));
}

function edgeRect(range: Range, tail: boolean): DOMRect | null {
  const list = range.getClientRects();
  let partial: DOMRect | null = null;
  for (let i = tail ? list.length - 1 : 0; tail ? i >= 0 : i < list.length; i += tail ? -1 : 1) {
    const r = list.item(i);
    if (!r) continue;
    if (r.width > 0 && r.height > 0) return r;
    if (!partial && (r.width > 0 || r.height > 0)) partial = r;
  }
  if (partial) return partial;
  const b = range.getBoundingClientRect();
  return b.width > 0 || b.height > 0 ? b : null;
}

export const firstClientRect = (range: Range): DOMRect | null => edgeRect(range, false);
export const lastClientRect = (range: Range): DOMRect | null => edgeRect(range, true);

export function createLiveSelectionRectReader({
  anchor, anchorElement, anchorSide: sideOverride, range, rect,
}: {
  anchor?: SelectionAnchor | null;
  anchorElement: Element | null;
  anchorSide?: SelectionAnchorSide;
  range?: Range | null;
  rect: DOMRect;
}): () => DOMRect | null {
  const side = anchor?.side ?? sideOverride ?? "top";
  const hasPt = anchor != null;
  const [ox, oy, ow, oh] = hasPt ? [anchor.point.x, anchor.point.y, 0, 0] : [rect.left, rect.top, rect.width, rect.height];
  const cloned = range != null && typeof range.cloneRange === "function" ? range.cloneRange() : null;

  const sampleRange = (): DOMRect | null =>
    cloned && cloned.startContainer?.isConnected && cloned.endContainer?.isConnected
      ? (side === "bottom" ? lastClientRect(cloned) : firstClientRect(cloned))
      : null;

  const baseRange = sampleRange();
  const baseEl = anchorElement?.isConnected ? anchorElement.getBoundingClientRect() : null;

  return () => {
    if (anchorElement && !anchorElement.isConnected) return null;
    const liveRange = sampleRange();
    if (liveRange) {
      if (!hasPt) return liveRange;
      if (baseRange) return new DOMRect(ox + (liveRange.left - baseRange.left), oy + (liveRange.top - baseRange.top), 0, 0);
    }
    if (anchorElement && baseEl) {
      const liveEl = anchorElement.getBoundingClientRect();
      if ((baseEl.width > 0 || baseEl.height > 0) && liveEl.width === 0 && liveEl.height === 0) return null;
      return new DOMRect(ox + (liveEl.left - baseEl.left), oy + (liveEl.top - baseEl.top), ow, oh);
    }
    return new DOMRect(ox, oy, ow, oh);
  };
}

export const anchorPointFromMouseEvent = (e: Pick<MouseEvent, "clientX" | "clientY">): SelectionAnchorPoint | null =>
  Number.isFinite(e.clientX) && Number.isFinite(e.clientY) ? { x: e.clientX, y: e.clientY } : null;

export const usesLiveSelectionRange = (pointerType: string | undefined): boolean => Boolean(pointerType) && pointerType !== "mouse";

export function selectionAnchorFromPointerRelease(
  start: SelectionAnchorPoint | null,
  release: Pick<MouseEvent, "clientX" | "clientY"> & { pointerType?: string },
): SelectionAnchor | null {
  if (usesLiveSelectionRange(release.pointerType)) return null;
  const end = anchorPointFromMouseEvent(release);
  return end ? { point: end, side: start && end.y - start.y > DRAG_SLOP_PX ? "bottom" : "top" } : null;
}

function directionSide(sel: Selection): SelectionAnchorSide {
  const { anchorNode, anchorOffset, focusNode, focusOffset } = sel;
  if (!anchorNode || !focusNode) return "bottom";
  if (anchorNode === focusNode) return focusOffset < anchorOffset ? "top" : "bottom";
  return typeof anchorNode.compareDocumentPosition === "function" &&
    (anchorNode.compareDocumentPosition(focusNode) & Node.DOCUMENT_POSITION_PRECEDING) !== 0
    ? "top"
    : "bottom";
}

export function resolveProseAnchorSide({ pointerSide, preferTopForCoarse, range, selection }: {
  pointerSide: SelectionAnchorSide | null;
  preferTopForCoarse: boolean;
  range: Range;
  selection: Selection;
}): SelectionAnchorSide | undefined {
  if (preferTopForCoarse) return undefined;
  if (pointerSide === "bottom") return "bottom";
  const first = firstClientRect(range);
  const last = lastClientRect(range);
  if (first && last && last.top > first.top + DRAG_SLOP_PX) return directionSide(selection);
  return pointerSide ?? directionSide(selection);
}

function spillsAcrossColumnOrMedia(host: HTMLElement, range: Range): boolean {
  if (typeof range.cloneContents !== "function") return false;
  const frag = range.cloneContents();
  if (frag.querySelector(MEDIA_SELECTOR)) return true;
  if (!(frag.textContent ?? "").trim()) return false;
  const ownCol = host.closest("[data-message-column]");
  const sCol = elOf(range.startContainer)?.closest("[data-message-column]") ?? null;
  const eCol = elOf(range.endContainer)?.closest("[data-message-column]") ?? null;
  return (sCol !== null && sCol !== ownCol) || (eCol !== null && eCol !== ownCol) || frag.querySelector("[data-message-column]") !== null;
}

function clipBoundarySpill(host: HTMLElement, range: Range, whitespaceOnly: boolean): Range | null {
  if (typeof range.intersectsNode !== "function" || typeof range.cloneRange !== "function" || !range.intersectsNode(host)) return null;
  try {
    const clipped = range.cloneRange();
    const forbidden = (out: Range) =>
      whitespaceOnly
        ? out.toString().trim().length > 0 || out.cloneContents().querySelector(MEDIA_SELECTOR) !== null
        : spillsAcrossColumnOrMedia(host, out);

    if (!host.contains(range.startContainer)) {
      const lead = range.cloneRange();
      lead.setEnd(host, 0);
      if (forbidden(lead)) return null;
      clipped.setStart(host, 0);
    }
    if (!host.contains(range.endContainer)) {
      const trail = range.cloneRange();
      trail.setStart(host, host.childNodes.length);
      if (forbidden(trail)) return null;
      clipped.setEnd(host, host.childNodes.length);
    }
    return clipped.toString().trim().length > 0 ? clipped : null;
  } catch {
    return null;
  }
}

function pack(anchorElement: Element | null, anchorSide: SelectionAnchorSide | undefined, range: Range, text: string, copyText?: string): MessageProseSelection | null {
  const rect = anchorSide === "bottom" ? lastClientRect(range) : firstClientRect(range);
  if (!text || !rect) return null;
  return {
    text, rect, anchorElement,
    getAnchorRect: createLiveSelectionRectReader({ anchorElement, anchorSide, range, rect }),
    ...(copyText !== undefined ? { copyText } : {}),
    ...(anchorSide !== undefined ? { anchorSide } : {}),
  };
}

export function readSelectionWithinNode(
  host: HTMLElement | null,
  pointerSide: SelectionAnchorSide | null,
  preferTopForCoarse: boolean,
): MessageProseSelection | null {
  if (!host || typeof window === "undefined") return null;
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  const commonEl = elOf(range.commonAncestorContainer);
  if (commonEl?.closest('[contenteditable]:not([contenteditable="false"])')) return null;

  if (isSelectionWithinNode(host, { isCollapsed: sel.isCollapsed, anchorNode: sel.anchorNode, focusNode: sel.focusNode, commonAncestorContainer: range.commonAncestorContainer })) {
    const raw = sel.toString();
    const side = resolveProseAnchorSide({ pointerSide, preferTopForCoarse, range, selection: sel });
    return pack(commonEl && host.contains(commonEl) ? commonEl : host, side, range, raw.trim(), raw);
  }
  const clipped = clipBoundarySpill(host, range, false);
  if (clipped) {
    const raw = clipped.toString();
    const side = resolveProseAnchorSide({ pointerSide, preferTopForCoarse, range: clipped, selection: sel });
    return pack(host, side, clipped, raw.trim(), raw);
  }
  const trimmed = sel.toString().trim();
  const norm = trimmed.replace(/\s+/gu, " ");
  if (typeof range.intersectsNode === "function" && range.intersectsNode(host) && norm.length > 0 && (host.textContent ?? "").replace(/\s+/gu, " ").trim().includes(norm)) {
    return pack(host, resolveProseAnchorSide({ pointerSide, preferTopForCoarse, range, selection: sel }), range, trimmed);
  }
  return null;
}

export function clipWhitespaceOnlyBoundarySpillForCopy(host: HTMLElement): boolean {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return false;
  const range = sel.getRangeAt(0);
  if (host.contains(range.startContainer) && host.contains(range.endContainer)) return false;
  const clipped = clipBoundarySpill(host, range, true);
  if (!clipped) return false;

  const { anchorNode, anchorOffset, focusNode, focusOffset } = sel;
  range.setStart(clipped.startContainer, clipped.startOffset);
  range.setEnd(clipped.endContainer, clipped.endOffset);
  const { startContainer: sc, startOffset: so, endContainer: ec, endOffset: eo } = range;

  window.setTimeout(() => {
    if (!anchorNode?.isConnected || !focusNode?.isConnected || sel.rangeCount === 0) return;
    const live = sel.getRangeAt(0);
    if (live.startContainer === sc && live.startOffset === so && live.endContainer === ec && live.endOffset === eo) {
      sel.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset);
    }
  }, 0);
  return true;
}
