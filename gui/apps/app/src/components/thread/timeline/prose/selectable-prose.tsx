import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import {
  anchorPointFromMouseEvent, clipWhitespaceOnlyBoundarySpillForCopy, createLiveSelectionRectReader,
  firstClientRect, isSelectionWithinNode, lastClientRect, readSelectionWithinNode, resolveProseAnchorSide,
  selectionAnchorFromPointerRelease, usesLiveSelectionRange,
  type MessageProseSelection, type SelectionAnchor, type SelectionAnchorPoint, type SelectionAnchorSide,
} from "./selection-geometry.js";

export {
  anchorPointFromMouseEvent, createLiveSelectionRectReader, firstClientRect, isSelectionWithinNode,
  lastClientRect, resolveProseAnchorSide, selectionAnchorFromPointerRelease,
  type MessageProseSelection, type SelectionAnchor, type SelectionAnchorPoint, type SelectionAnchorSide,
};

export const MULTI_CLICK_SELECTION_REPORT_DELAY_MS = 180;

interface Fingerprint { text: string; anchorNode: Node | null; anchorOffset: number; focusNode: Node | null; focusOffset: number }
interface Entry {
  node: HTMLElement;
  onSelectRef: { readonly current: ((sel: MessageProseSelection | null) => void) | undefined };
  active: boolean;
  lastFp: Fingerprint | null;
  queuedAnchor: SelectionAnchor | null;
  recentReleaseAnchor: SelectionAnchor | null;
  multiClickTimer: number | null;
}

function captureFp(text: string): Fingerprint | null {
  const s = window.getSelection();
  return s ? { text, anchorNode: s.anchorNode, anchorOffset: s.anchorOffset, focusNode: s.focusNode, focusOffset: s.focusOffset } : null;
}

const sameFp = (a: Fingerprint | null, b: Fingerprint | null) =>
  a !== null && b !== null && a.text === b.text && a.anchorNode === b.anchorNode && a.anchorOffset === b.anchorOffset && a.focusNode === b.focusNode && a.focusOffset === b.focusOffset;

const isChromeTarget = (t: EventTarget | null) =>
  t instanceof Element && (t.closest(".thread-scroll-thumb") !== null || t.closest("[data-radix-popper-content-wrapper]") !== null);

class ProseSelectionHub {
  private entries = new Map<HTMLElement, Entry>();
  private raf: number | null = null;
  private down = false;
  private coarse = false;
  private activeEntry: Entry | null = null;
  private downPt: SelectionAnchorPoint | null = null;
  private releaseSide: SelectionAnchorSide | null = null;
  private releaseCoarse = false;
  private fromRelease = false;

  private findEntry(target: EventTarget | null): Entry | null {
    if (!(target instanceof Node)) return null;
    for (let el = target instanceof Element ? target : target.parentElement; el; el = el.parentElement) {
      const hit = this.entries.get(el as HTMLElement);
      if (hit) return hit;
    }
    return null;
  }

  private clearTimer(e: Entry) {
    if (e.multiClickTimer !== null) { window.clearTimeout(e.multiClickTimer); e.multiClickTimer = null; }
  }

  private resetPointer() {
    this.activeEntry = null; this.down = false; this.coarse = false; this.downPt = null;
    this.releaseSide = null; this.releaseCoarse = false; this.fromRelease = false;
  }

  private clearEntry(e: Entry) {
    e.queuedAnchor = null;
    if (!e.active) return;
    e.active = false;
    e.lastFp = null;
    e.onSelectRef.current?.(null);
  }

  private flush = () => {
    this.raf = null;
    const { releaseSide: side, releaseCoarse, coarse, fromRelease: released } = this;
    const preferTop = releaseCoarse || coarse;
    this.releaseSide = null; this.releaseCoarse = false; this.fromRelease = false;

    const sel = window.getSelection();
    const range = sel && sel.rangeCount > 0 ? sel.getRangeAt(0) : null;
    const canFilter = range !== null && typeof range.intersectsNode === "function";

    for (const e of this.entries.values()) {
      if (e.multiClickTimer !== null) continue;
      if (!range || (canFilter && !range.intersectsNode(e.node))) { this.clearEntry(e); continue; }
      const anchor = e.queuedAnchor;
      e.queuedAnchor = null;
      const next = readSelectionWithinNode(e.node, anchor?.side ?? side, preferTop);
      if (!next) { this.clearEntry(e); continue; }
      const fp = captureFp(next.copyText ?? next.text);
      if (!anchor && !released && e.active && sameFp(e.lastFp, fp)) continue;
      e.active = true;
      e.lastFp = fp;
      e.onSelectRef.current?.(next);
    }
  };

  private schedule() {
    if (this.raf === null && this.entries.size > 0) this.raf = window.requestAnimationFrame(this.flush);
  }

  private deferClick(e: Entry, anchor: SelectionAnchor | null) {
    this.clearTimer(e);
    e.multiClickTimer = window.setTimeout(() => {
      e.multiClickTimer = null;
      if (anchor) e.queuedAnchor = anchor;
      this.schedule();
    }, MULTI_CLICK_SELECTION_REPORT_DELAY_MS);
  }

  onClick(e: Entry, event: MouseEvent) {
    if (event.detail < 2) return;
    const anchor = selectionAnchorFromPointerRelease(null, event) ?? e.recentReleaseAnchor;
    if (event.detail === 2) { this.deferClick(e, anchor); return; }
    this.clearTimer(e);
    if (anchor) e.queuedAnchor = anchor;
    this.schedule();
  }

  onDblClick(e: Entry) { this.deferClick(e, e.recentReleaseAnchor); }

  private onSelectionChange = () => { if (!this.down || this.coarse) this.schedule(); };

  private onPointerDown = (ev: PointerEvent) => {
    if (this.raf !== null) { window.cancelAnimationFrame(this.raf); this.raf = null; }
    const keepFp = isChromeTarget(ev.target);
    for (const e of this.entries.values()) {
      this.clearTimer(e);
      e.queuedAnchor = null;
      if (!keepFp) e.lastFp = null;
    }
    this.activeEntry = this.findEntry(ev.target);
    this.downPt = anchorPointFromMouseEvent(ev);
    this.coarse = usesLiveSelectionRange(ev.pointerType);
    this.down = true;
    this.releaseSide = null; this.releaseCoarse = false; this.fromRelease = false;
  };

  private onPointerUp = (ev: PointerEvent | MouseEvent) => {
    const { downPt: start, activeEntry: entry, down: wasDown, coarse: wasCoarse } = this;
    this.activeEntry = null; this.down = false; this.coarse = false; this.downPt = null;
    if (wasDown) {
      const anchor = wasCoarse ? null : selectionAnchorFromPointerRelease(start, ev);
      this.releaseSide = anchor?.side ?? null;
      this.releaseCoarse = wasCoarse;
      this.fromRelease = true;
      const target = entry ?? this.findEntry(ev.target);
      if (target && anchor) { target.recentReleaseAnchor = anchor; target.queuedAnchor = anchor; }
    }
    this.schedule();
  };

  private onPointerCancel = () => { this.resetPointer(); this.schedule(); };
  private onBlur = () => { if (this.down) this.onPointerCancel(); };
  private onKeyUp = (ev: KeyboardEvent) => {
    if (ev.key === "Escape") { for (const e of this.entries.values()) e.lastFp = null; return; }
    this.schedule();
  };
  private onCopy = () => {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount !== 1) return;
    const range = sel.getRangeAt(0);
    if (typeof range.intersectsNode !== "function") return;
    for (const e of this.entries.values()) {
      if (range.intersectsNode(e.node) && clipWhitespaceOnlyBoundarySpillForCopy(e.node)) return;
    }
  };

  register(e: Entry) {
    if (this.entries.size === 0) {
      document.addEventListener("pointerdown", this.onPointerDown, { passive: true });
      document.addEventListener("pointerup", this.onPointerUp, { passive: true });
      document.addEventListener("pointercancel", this.onPointerCancel, { passive: true });
      document.addEventListener("mouseup", this.onPointerUp);
      document.addEventListener("selectionchange", this.onSelectionChange);
      document.addEventListener("keyup", this.onKeyUp);
      document.addEventListener("copy", this.onCopy);
      window.addEventListener("blur", this.onBlur);
    }
    this.entries.set(e.node, e);
  }

  unregister(e: Entry) {
    this.entries.delete(e.node);
    this.clearTimer(e);
    if (this.activeEntry === e) this.activeEntry = null;
    if (this.entries.size === 0) {
      document.removeEventListener("pointerdown", this.onPointerDown);
      document.removeEventListener("pointerup", this.onPointerUp);
      document.removeEventListener("pointercancel", this.onPointerCancel);
      document.removeEventListener("mouseup", this.onPointerUp);
      document.removeEventListener("selectionchange", this.onSelectionChange);
      document.removeEventListener("keyup", this.onKeyUp);
      document.removeEventListener("copy", this.onCopy);
      window.removeEventListener("blur", this.onBlur);
      if (this.raf !== null) { window.cancelAnimationFrame(this.raf); this.raf = null; }
      this.resetPointer();
    }
  }
}

const hub = new ProseSelectionHub();

export function SelectableMessageProse({ children, className, onSelect }: {
  children: ReactNode;
  className?: string;
  onSelect?: (selection: MessageProseSelection | null) => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const onSelectRef = useRef(onSelect);
  useLayoutEffect(() => { onSelectRef.current = onSelect; });

  useEffect(() => {
    const node = hostRef.current;
    if (typeof window === "undefined" || !node) return;
    const entry: Entry = { node, onSelectRef, active: false, lastFp: null, queuedAnchor: null, recentReleaseAnchor: null, multiClickTimer: null };
    const handleClick = (ev: MouseEvent) => hub.onClick(entry, ev);
    const handleDblClick = () => hub.onDblClick(entry);
    hub.register(entry);
    node.addEventListener("click", handleClick);
    node.addEventListener("dblclick", handleDblClick);
    return () => {
      node.removeEventListener("click", handleClick);
      node.removeEventListener("dblclick", handleDblClick);
      hub.unregister(entry);
    };
  }, []);

  return <div ref={hostRef} className={className} data-sidebar-swipe-selectable>{children}</div>;
}
