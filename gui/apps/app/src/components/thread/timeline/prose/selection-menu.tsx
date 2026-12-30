import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent } from "react";
import { flushSync } from "react-dom";
import * as PopoverPrimitive from "@radix-ui/react-popover";
import { OverlayTriggerHiddenContext, preventOverlayTriggerSelection, usePopperHiddenWithActivity } from "@cloudroom/shared-ui/overlay-trigger";
import { PluginActionIcon } from "@/components/plugin/PluginIcon";
import { copyToClipboardWithToast } from "@/lib/composer/clipboard";
import { usePortalScopeProps } from "@/lib/shell/overlay-scope";
import { useOptionalPaneContext } from "@/views/thread-detail/PaneContext";
import type { ThreadTimelinePluginMessageAction } from "../model/timeline-contracts.js";
import type { MessageProseSelection } from "./selection-geometry.js";

const BTN_CLS =
  "inline-flex h-7 min-w-0 max-w-full cursor-pointer items-center justify-center gap-1.5 rounded-[5px] px-[9px] text-xs font-medium leading-none tracking-[-0.01em] text-foreground select-none transition-colors hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-muted-foreground max-sm:px-2 max-md:pointer-coarse:min-h-8";
const POPOVER_CLS =
  "z-50 flex w-max max-w-[var(--radix-popover-content-available-width)] flex-wrap items-center gap-px rounded-[9px] border border-foreground/15 bg-surface-recessed-solid p-[3px] shadow-[0_4px_12px_#0005,0_1px_3px_#0007] outline-none data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95";
const CLIP_RE = /(auto|scroll|overlay|hidden|clip)/u;
const SCROLL_RE = /(auto|scroll|overlay)/u;

interface MenuAction { key?: string; icon: string | null; pluginId?: string | null; label: string; run: (sel: MessageProseSelection) => void }

export interface TimelineSelectionMenuProps {
  selection: MessageProseSelection | null;
  onAddToChat?: (text: string) => void;
  onFork?: () => void;
  pluginActions?: readonly ThreadTimelinePluginMessageAction[];
  onDismiss: () => void;
}

function visibleBottomOf(container: Element, bounds: DOMRect, anchor: Element): number {
  const footer = container.querySelector<HTMLElement>(":scope > * > [data-scroll-footer]");
  if (!footer || footer.contains(anchor)) return bounds.bottom;
  const f = footer.getBoundingClientRect();
  return f.height > 0 && f.top > bounds.top && f.top < bounds.bottom ? f.top : bounds.bottom;
}

function collisionFor(anchor: Element | null) {
  if (!anchor || typeof window === "undefined") return { boundary: undefined, padding: 8 as const };
  for (let cur = anchor.parentElement; cur; cur = cur.parentElement) {
    if (!SCROLL_RE.test(window.getComputedStyle(cur).overflowY)) continue;
    const b = cur.getBoundingClientRect();
    if (b.width <= 0 || b.height <= 0) continue;
    const inset = Math.max(0, b.bottom - visibleBottomOf(cur, b, anchor));
    return { boundary: cur, padding: inset > 0 ? { top: 8, right: 8, bottom: 8 + inset, left: 8 } : 8 };
  }
  return { boundary: undefined, padding: 8 };
}

function isClipped(box: DOMRect, anchor: Element): boolean {
  const cx = box.left + box.width / 2;
  const cy = box.top + box.height / 2;
  if (window.innerWidth > 0 && window.innerHeight > 0 && (cx < 0 || cx > window.innerWidth || cy < 0 || cy > window.innerHeight)) return true;
  for (let cur = anchor.parentElement; cur; cur = cur.parentElement) {
    const cs = window.getComputedStyle(cur);
    const clipX = CLIP_RE.test(cs.overflowX);
    const clipY = CLIP_RE.test(cs.overflowY);
    if (!clipX && !clipY) continue;
    const b = cur.getBoundingClientRect();
    if (b.width <= 0 && b.height <= 0) continue;
    if (clipX && (cx < b.left || cx > b.right)) return true;
    if (clipY && (cy < b.top || cy > visibleBottomOf(cur, b, anchor))) return true;
  }
  return false;
}

function SelectionActionButton({ action, onDismiss, selection }: { action: MenuAction; onDismiss: () => void; selection: MessageProseSelection }) {
  const swallowClickRef = useRef(false);
  const invoke = () => flushSync(() => { action.run(selection); window.getSelection()?.removeAllRanges(); onDismiss(); });
  return (
    <button
      type="button" className={BTN_CLS}
      onMouseDown={(e: MouseEvent) => preventOverlayTriggerSelection(e)}
      onPointerDown={(e: PointerEvent<HTMLButtonElement>) => { if (e.pointerType !== "mouse") { e.preventDefault(); swallowClickRef.current = true; } }}
      onPointerUp={(e: PointerEvent<HTMLButtonElement>) => { if (e.pointerType !== "mouse" && swallowClickRef.current) invoke(); }}
      onPointerCancel={() => { swallowClickRef.current = false; }}
      onClick={() => { if (swallowClickRef.current) { swallowClickRef.current = false; return; } invoke(); }}
    >
      <PluginActionIcon pluginId={action.pluginId ?? null} icon={action.icon} className="size-[15px] shrink-0 text-subtle-foreground" />
      <span className="truncate">{action.label}</span>
    </button>
  );
}

export function TimelineSelectionMenu({ selection, onAddToChat, onFork, pluginActions = [], onDismiss }: TimelineSelectionMenuProps) {
  const portalScope = usePortalScopeProps();
  const menuRef = useRef<HTMLDivElement>(null);
  const popperRef = usePopperHiddenWithActivity<HTMLDivElement>(menuRef);
  const overlayHidden = useContext(OverlayTriggerHiddenContext);
  const paneHidden = useOptionalPaneContext()?.isHidden ?? false;
  const hiddenHost = overlayHidden || paneHidden;

  const [dismissedOnHideSel, setDismissedOnHideSel] = useState<MessageProseSelection | null>(null);
  if (hiddenHost && selection && dismissedOnHideSel !== selection) setDismissedOnHideSel(selection);
  const hiddenByHost = selection !== null && dismissedOnHideSel === selection;
  const activeSel = hiddenHost || hiddenByHost ? null : selection;
  const isOpen = activeSel !== null;

  const [clippedSel, setClippedSel] = useState<MessageProseSelection | null>(null);
  const clipped = activeSel !== null && clippedSel === activeSel;
  const dismissRef = useRef(onDismiss);
  useLayoutEffect(() => { dismissRef.current = onDismiss; });
  useEffect(() => { if (hiddenByHost) dismissRef.current(); }, [hiddenByHost]);

  const anchorEl = activeSel?.anchorElement ?? null;
  const virtualAnchor = useMemo(() => {
    let cached = !activeSel ? new DOMRect(0, 0, 0, 0) : activeSel.anchorPoint ? new DOMRect(activeSel.anchorPoint.x, activeSel.anchorPoint.y, 0, 0) : activeSel.rect;
    const getBoundingClientRect = () => {
      const live = activeSel?.getAnchorRect?.();
      if (live) { cached = live; return live; }
      return cached;
    };
    return anchorEl ? { getBoundingClientRect, contextElement: anchorEl } : { getBoundingClientRect };
  }, [activeSel, anchorEl]);
  const virtualAnchorRef = useMemo(() => ({ current: virtualAnchor }), [virtualAnchor]);

  const collision = useMemo(() => (activeSel ? collisionFor(activeSel.anchorElement ?? null) : { boundary: undefined, padding: 8 }), [activeSel]);

  useEffect(() => {
    if (!isOpen || typeof document === "undefined") return;
    const onDown = (e: globalThis.PointerEvent) => {
      const t = e.target;
      if (!(t instanceof Node) || menuRef.current?.contains(t) || (t instanceof Element && t.closest(".thread-scroll-thumb"))) return;
      dismissRef.current();
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen || typeof window === "undefined" || !anchorEl) return;
    const sync = () => {
      if (!anchorEl.isConnected) { dismissRef.current(); return; }
      const out = isClipped(virtualAnchor.getBoundingClientRect(), anchorEl);
      setClippedSel((cur) => (out ? activeSel : cur === activeSel ? null : cur));
    };
    sync();
    const scrollers: Element[] = [];
    for (let cur = anchorEl.parentElement; cur; cur = cur.parentElement) {
      const cs = window.getComputedStyle(cur);
      if (CLIP_RE.test(cs.overflowX) || CLIP_RE.test(cs.overflowY)) {
        scrollers.push(cur);
        cur.addEventListener("scroll", sync, { passive: true });
      }
    }
    window.addEventListener("scroll", sync, { passive: true });
    window.addEventListener("resize", sync);
    return () => {
      for (const s of scrollers) s.removeEventListener("scroll", sync);
      window.removeEventListener("scroll", sync);
      window.removeEventListener("resize", sync);
    };
  }, [activeSel, anchorEl, isOpen, virtualAnchor]);

  if (!activeSel) return null;

  const actions: MenuAction[] = [
    ...(onAddToChat ? [{ label: "Reply", icon: "ArrowTurnBackward", run: (s: MessageProseSelection) => onAddToChat(s.text) }] : []),
    ...(onFork ? [{ label: "Fork", icon: "Fork", run: onFork }] : []),
    ...pluginActions.map((a) => ({ key: a.key, icon: a.icon, pluginId: a.pluginId, label: a.label, run: () => a.onSelect() })),
  ];
  if (actions.length === 0) return null;

  return (
    <PopoverPrimitive.Root open onOpenChange={(next) => { if (!next) onDismiss(); }}>
      <PopoverPrimitive.Anchor virtualRef={virtualAnchorRef} />
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          ref={popperRef} {...portalScope} side={activeSel.anchorSide ?? "top"} align="center" sideOffset={6}
          collisionBoundary={collision.boundary} collisionPadding={collision.padding}
          aria-hidden={clipped || undefined} style={clipped ? { visibility: "hidden", pointerEvents: "none" } : undefined}
          className={POPOVER_CLS}
          onMouseDown={(e) => preventOverlayTriggerSelection(e)}
          onEscapeKeyDown={() => onDismiss()}
          onFocusOutside={(e) => e.preventDefault()}
          onPointerDownOutside={(e) => { if (e.target instanceof Element && e.target.closest(".thread-scroll-thumb")) e.preventDefault(); }}
          onOpenAutoFocus={(e) => e.preventDefault()} onCloseAutoFocus={(e) => e.preventDefault()}
        >
          {actions.map((a) => <SelectionActionButton key={a.key ?? a.label} action={a} onDismiss={onDismiss} selection={activeSel} />)}
          <div className="flex items-center">
            <span aria-hidden="true" className="mx-0.5 h-3.5 w-px bg-foreground/15" />
            <SelectionActionButton
              action={{ label: "Copy", icon: "Copy", run: (s) => void copyToClipboardWithToast(s.copyText ?? s.text, { chatMessage: true }) }}
              onDismiss={onDismiss} selection={activeSel}
            />
          </div>
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}
