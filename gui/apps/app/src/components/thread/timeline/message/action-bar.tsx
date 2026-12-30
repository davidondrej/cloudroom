import { createContext, useCallback, useContext, useEffect, useRef, useState, type CSSProperties, type MouseEvent } from "react";
import { flushSync } from "react-dom";
import * as PopoverPrimitive from "@radix-ui/react-popover";
import type { PromptDraftAttachment } from "@cloudroom/client-core";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@cloudroom/shared-ui/dropdown-menu";
import { useIsCompactViewport } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import { usePointerCoarse } from "@cloudroom/shared-ui/hooks/use-pointer-coarse";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { preventOverlayTriggerSelection } from "@cloudroom/shared-ui/overlay-trigger";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@cloudroom/shared-ui/tooltip";
import { PluginActionIcon } from "@/components/plugin/PluginIcon";
import { CopyButton } from "@/components/ui/copy-button.js";
import { copyToClipboardWithToast } from "@/lib/composer/clipboard";
import { usePortalScopeProps } from "@/lib/shell/overlay-scope";
import type { ThreadTimelinePluginMessageAction } from "../model/timeline-contracts.js";

export const PROSE_COLUMN_INSET_CLASS = "px-2";

const DESKTOP_W = 20;
const TOUCH_W = 28;
const GAP = 8;
const OVERFLOW_GAP = 4;
const EXPAND_PAD = 16;
const TOUCH_TIME_FALLBACK = 112;
const BUBBLE_INSET = 13;
const PROSE_INSET = -4;
const PROSE_PAD_TOTAL = 16;
const PX_PER_REM = 16;

const BTN_CLS =
  "inline-flex size-5 cursor-pointer items-center justify-center text-muted-foreground hover:text-foreground disabled:pointer-events-none disabled:opacity-40 aria-disabled:cursor-default aria-disabled:text-muted-foreground/40 aria-disabled:hover:text-muted-foreground/40";
const REVEAL_CLS = "opacity-0 transition-opacity group-hover/message:opacity-100 group-focus-within/message:opacity-100";
const TOUCH_INLINE_CLS =
  "max-md:pointer-coarse:size-7 max-md:pointer-coarse:shrink-0 max-md:pointer-coarse:opacity-100 max-md:pointer-coarse:disabled:opacity-40 max-md:pointer-coarse:[&_[data-icon-root]]:size-4";
const TOUCH_MORE_CLS =
  "hidden size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:text-foreground data-[state=open]:bg-state-active data-[state=open]:text-foreground max-md:pointer-coarse:inline-flex max-md:pointer-coarse:[&_[data-icon-root]]:size-4";
const POPOVER_CLS =
  "z-50 flex max-h-[50dvh] w-max min-w-32 max-w-[min(15rem,calc(100vw-1.5rem))] flex-col gap-0.5 overflow-y-auto rounded-md border bg-popover p-0.5 text-popover-foreground shadow-md outline-none data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95";
const POPOVER_ITEM_CLS =
  "flex min-h-8 w-full cursor-pointer items-center gap-2 rounded px-2 py-1 text-left text-xs text-foreground select-none transition-colors hover:bg-surface-recessed focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring active:bg-state-active disabled:pointer-events-none disabled:opacity-40";
const MENU_W_CLS = "max-w-[min(16rem,calc(100vw-1rem))]";

type BuiltinIcon = "Copy" | "Edit" | "ArrowTurnDown" | "Fork" | "ArrowTurnBackward" | "AlertTriangle";

interface ActionItem {
  key?: string;
  icon: BuiltinIcon;
  plugin?: { pluginId: string | null; icon: string | null };
  label: string;
  onSelect: () => void;
  disabled?: boolean;
  blocked?: boolean;
  copyText?: string;
  copyImageUrl?: string;
  isCopy?: boolean;
}

export interface SharedMessageColumnWidth {
  width: number | undefined;
}

export const MessageColumnWidthContext = createContext<SharedMessageColumnWidth | null>(null);
export const MessageEditBlockedContext = createContext<string | null>(null);

const spanWidth = (count: number, w: number) => (count <= 0 ? 0 : count * w + (count - 1) * GAP);

export function computeMessageActionRowLayout({
  actionCount, availableWidth, actionWidth,
}: {
  actionCount: number;
  availableWidth: number | undefined;
  actionWidth: number;
}): { inlineCount: number; overflowCount: number } {
  if (actionCount <= 0) return { inlineCount: 0, overflowCount: 0 };
  if (availableWidth === undefined || spanWidth(actionCount, actionWidth) <= availableWidth) {
    return { inlineCount: actionCount, overflowCount: 0 };
  }
  const fit = Math.floor((availableWidth - actionWidth - OVERFLOW_GAP + GAP) / (actionWidth + GAP));
  const inlineCount = Math.max(0, Math.min(actionCount - 1, fit));
  return { inlineCount, overflowCount: actionCount - inlineCount };
}

export function useMeasuredWidth({
  enabled, resolveTarget,
}: {
  enabled: boolean;
  resolveTarget?: (node: HTMLElement) => Element | null;
}): { measureRef: (node: HTMLElement | null) => void; width: number | undefined } {
  const [width, setWidth] = useState<number | undefined>(undefined);
  const roRef = useRef<ResizeObserver | null>(null);
  const measureRef = useCallback(
    (node: HTMLElement | null) => {
      roRef.current?.disconnect();
      roRef.current = null;
      if (!enabled || !node || typeof ResizeObserver === "undefined") return;
      const target = resolveTarget ? resolveTarget(node) : node;
      if (!target) return;
      const ro = new ResizeObserver(([e]) => setWidth(Math.floor(e.contentBoxSize?.[0]?.inlineSize ?? e.contentRect.width)));
      ro.observe(target);
      roRef.current = ro;
    },
    [enabled, resolveTarget],
  );
  return { measureRef, width };
}

export const findMessageActionTooltipCollisionBoundary = (node: HTMLElement | null): HTMLElement | undefined =>
  node?.closest<HTMLElement>("[data-thread-window]") ?? undefined;

const findColumnAncestor = (node: HTMLElement) => node.closest("[data-message-column]");

let fmtCache: { tz: number; full: Intl.DateTimeFormat; today: Intl.DateTimeFormat; older: Intl.DateTimeFormat } | null = null;
function dateFmt(now: Date) {
  const tz = now.getTimezoneOffset();
  if (!fmtCache || fmtCache.tz !== tz) {
    fmtCache = {
      tz,
      full: new Intl.DateTimeFormat(undefined, { dateStyle: "full", timeStyle: "medium" }),
      today: new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }),
      older: new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }),
    };
  }
  return fmtCache;
}

function shortTime(d: Date): string {
  const now = new Date();
  const fmt = dateFmt(now);
  const isToday = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  return (isToday ? fmt.today : fmt.older).format(d);
}

const longTime = (d: Date) => dateFmt(new Date()).full.format(d);

function useFlashFlag(): [boolean, () => void] {
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (!on) return;
    const id = window.setTimeout(() => setOn(false), 2_000);
    return () => window.clearTimeout(id);
  }, [on]);
  return [on, useCallback(() => setOn(true), [])];
}

function ActionGlyph({ action, className, decorative }: { action: ActionItem; className?: string; decorative?: boolean }) {
  return action.plugin
    ? <PluginActionIcon pluginId={action.plugin.pluginId} icon={action.plugin.icon} className={className} />
    : <Icon name={action.icon} className={className} aria-hidden={decorative ? "true" : undefined} />;
}

// Touch has no hover, so the send time sits in whichever action row or menu
// is open. It never shrinks: actions move into the overflow instead.
function TouchTimestamp({ createdAt, className, measureRef }: {
  createdAt: number;
  className?: string;
  measureRef?: (node: HTMLElement | null) => void;
}) {
  const d = new Date(createdAt);
  return (
    <time ref={measureRef} dateTime={d.toISOString()} title={longTime(d)} className={cn("shrink-0 whitespace-nowrap text-xs tabular-nums text-muted-foreground/60", className)}>
      {shortTime(d)}
    </time>
  );
}

function TouchOverflowPopover({ actions, alignment, createdAt, triggerClassName }: {
  actions: readonly ActionItem[];
  alignment: "start" | "end";
  createdAt?: number;
  triggerClassName?: string;
}) {
  const [open, setOpen] = useState(false);
  const [copied, flashCopied] = useFlashFlag();
  const portalScope = usePortalScopeProps();
  return (
    <PopoverPrimitive.Root open={open} onOpenChange={setOpen}>
      <PopoverPrimitive.Trigger asChild>
        <button type="button" className={cn(TOUCH_MORE_CLS, triggerClassName)} aria-label="Message actions" data-no-sidebar-swipe="" onMouseDown={preventOverlayTriggerSelection}>
          <Icon name={copied ? "Check" : "MoreHorizontal"} className={cn("size-3", copied && "animate-in zoom-in-50 duration-150")} />
        </button>
      </PopoverPrimitive.Trigger>
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content {...portalScope} side="top" align={alignment} sideOffset={6} collisionPadding={8} className={POPOVER_CLS} onOpenAutoFocus={(e) => e.preventDefault()} onCloseAutoFocus={(e) => e.preventDefault()}>
          {createdAt !== undefined ? <TouchTimestamp createdAt={createdAt} className="px-2 py-1" /> : null}
          {actions.map((action) => (
            <button
              key={action.key ?? action.label} type="button" className={POPOVER_ITEM_CLS} disabled={action.disabled || action.blocked}
              onClick={() => {
                if (action.isCopy) {
                  void copyToClipboardWithToast(action.copyText ?? "", { chatMessage: true, successMessage: null, errorMessage: "Failed to copy" }).then((ok) => {
                    if (!ok) return;
                    flashCopied();
                    flushSync(() => setOpen(false));
                  });
                  return;
                }
                flushSync(() => setOpen(false));
                action.onSelect();
              }}
            >
              <ActionGlyph action={action} className="size-3.5 shrink-0" />
              {action.label}
            </button>
          ))}
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}

function TouchInlineButtons({ actions, onCopied }: { actions: readonly ActionItem[]; onCopied?: () => void }) {
  return actions.map((action) => {
    if (action.isCopy && onCopied) {
      return (
        <button
          key={action.key ?? action.label} type="button" aria-label={action.label}
          className={cn(BTN_CLS, REVEAL_CLS, TOUCH_INLINE_CLS)}
          onClick={() => {
            void copyToClipboardWithToast(action.copyText ?? "", { chatMessage: true, successMessage: null, errorMessage: "Failed to copy", imageUrl: action.copyImageUrl }).then((ok) => {
              if (ok) onCopied();
            });
          }}
        >
          <Icon name="Copy" className="size-3" />
        </button>
      );
    }
    if (action.isCopy) {
      return <CopyButton key={action.key ?? action.label} text={action.copyText ?? ""} imageUrl={action.copyImageUrl} label={action.label} className={cn(REVEAL_CLS, TOUCH_INLINE_CLS)} />;
    }
    return (
      <button key={action.key ?? action.label} type="button" className={cn(BTN_CLS, REVEAL_CLS, TOUCH_INLINE_CLS)} onClick={action.onSelect} disabled={action.disabled} aria-label={action.label}>
        <ActionGlyph action={action} className="size-3" />
      </button>
    );
  });
}

function OverflowMenuItems({ actions }: { actions: readonly ActionItem[] }) {
  return actions.map((action) => (
    <DropdownMenuItem key={action.key ?? action.label} disabled={action.disabled || action.blocked} onSelect={action.onSelect} textValue={action.label}>
      <ActionGlyph action={action} decorative />
      {action.label}
    </DropdownMenuItem>
  ));
}

export function MessageActionBar({
  messageText, alignment, mobileActionDisplay, addToChatAttachments = [], copyImageUrl, createdAt,
  onAddToChat, onEdit, onFork, onSendToMain, onReport, disabled, pluginActions = [],
}: {
  messageText: string;
  alignment: "start" | "end";
  mobileActionDisplay: "inline" | "overflow";
  addToChatAttachments?: readonly PromptDraftAttachment[];
  copyImageUrl?: string;
  createdAt?: number;
  onAddToChat?: (text: string, attachments?: readonly PromptDraftAttachment[]) => void;
  onEdit?: () => void;
  onFork?: () => void;
  onSendToMain?: () => void;
  /** Reports this AI reply to the Cloudroom team (#4747). */
  onReport?: () => void;
  disabled?: boolean;
  pluginActions?: readonly ThreadTimelinePluginMessageAction[];
}) {
  const compactViewport = useIsCompactViewport();
  const pointerCoarse = usePointerCoarse();
  const touchMode = compactViewport && pointerCoarse;
  const sharedCol = useContext(MessageColumnWidthContext);
  const editBlocked = useContext(MessageEditBlockedContext);

  const reuseSharedCol = !touchMode && alignment === "start" && sharedCol !== null;
  const { measureRef: slotWidthRef, width: measuredSlotW } = useMeasuredWidth({
    enabled: !(touchMode && mobileActionDisplay === "overflow") && !reuseSharedCol,
  });
  const { measureRef: timeWidthRef, width: measuredTimeW } = useMeasuredWidth({ enabled: touchMode && createdAt !== undefined });
  const { measureRef: ownColRef, width: ownColW } = useMeasuredWidth({ enabled: sharedCol === null, resolveTarget: findColumnAncestor });

  const colWidth = sharedCol === null ? ownColW : sharedCol.width === undefined ? undefined : sharedCol.width - (alignment === "start" ? PROSE_PAD_TOTAL : 0);
  const availWidth = reuseSharedCol ? colWidth : measuredSlotW;

  const [expandedTouch, setExpandedTouch] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [mobileMenuMounted, setMobileMenuMounted] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  if (touchMode && mobileMenuOpen) { setMobileMenuOpen(false); setMenuOpen(false); }

  const [boundary, setBoundary] = useState<HTMLElement | undefined>();
  const desktopHostRef = useRef<HTMLDivElement | null>(null);
  const expandedTouchRef = useRef<HTMLDivElement | null>(null);
  const [copiedInline, flashCopiedInline] = useFlashFlag();

  const attachSlot = useCallback((el: HTMLDivElement | null) => { slotWidthRef(el); ownColRef(el); }, [ownColRef, slotWidthRef]);
  const attachDesktop = useCallback((el: HTMLDivElement | null) => { desktopHostRef.current = el; attachSlot(el); }, [attachSlot]);
  const syncBoundary = useCallback(() => {
    if (boundary !== undefined) return;
    const hit = findMessageActionTooltipCollisionBoundary(desktopHostRef.current);
    if (hit) setBoundary(hit);
  }, [boundary]);

  useEffect(() => {
    if (!expandedTouch) return;
    const onDown = (e: PointerEvent) => {
      if (!(expandedTouchRef.current && e.target instanceof Node && expandedTouchRef.current.contains(e.target))) setExpandedTouch(false);
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [expandedTouch]);

  const includeContext = useCallback(() => {
    if (!onAddToChat) return;
    if (addToChatAttachments.length > 0) onAddToChat(messageText, addToChatAttachments);
    else onAddToChat(messageText);
  }, [addToChatAttachments, messageText, onAddToChat]);

  const hasCopy = messageText.length > 0 || copyImageUrl !== undefined;
  const actions: ActionItem[] = [
    ...(hasCopy ? [{
      icon: "Copy" as const, label: "Copy message", isCopy: true, copyText: messageText, copyImageUrl,
      onSelect: () => { void copyToClipboardWithToast(messageText, { chatMessage: true, errorMessage: "Failed to copy", imageUrl: copyImageUrl }); },
    }] : []),
    ...(onEdit ? [{ icon: "Edit" as const, label: editBlocked ?? "Edit message", onSelect: onEdit, blocked: editBlocked !== null }] : []),
    ...((hasCopy || addToChatAttachments.length > 0) && onAddToChat ? [{ icon: "ArrowTurnDown" as const, label: "Include context", onSelect: includeContext }] : []),
    ...(onSendToMain ? [{ icon: "ArrowTurnBackward" as const, label: "Send to main thread", onSelect: onSendToMain }] : []),
    ...(onFork ? [{ icon: "Fork" as const, label: "Fork into new thread", onSelect: onFork, disabled }] : []),
    ...pluginActions.map((a) => ({ key: a.key, icon: "Copy" as const, plugin: { pluginId: a.pluginId, icon: a.icon }, label: a.label, onSelect: a.onSelect })),
    ...(onReport ? [{ icon: "AlertTriangle" as const, label: "Report", onSelect: onReport }] : []),
  ];
  if (actions.length === 0) return null;

  const alignOffset = alignment === "end" ? "right-[13px] max-md:pointer-coarse:right-[11px]" : "left-0 -ml-1 max-md:pointer-coarse:-ml-1.5";
  const slotCls = cn("relative w-full", alignment === "end" && "pr-[13px] max-md:pointer-coarse:pr-[11px]");
  const rowCls = cn("absolute top-0 flex max-w-full items-center gap-2 overflow-hidden data-[menu-open]:[&_button]:opacity-100", alignOffset);

  if (touchMode) {
    const inlineCap = createdAt !== undefined && colWidth !== undefined ? Math.max(availWidth ?? 0, colWidth - EXPAND_PAD) : availWidth;
    // The inline row shows the time only if it still leaves room for ⋯.
    const timeReserve = createdAt === undefined ? 0 : (measuredTimeW ?? TOUCH_TIME_FALLBACK) + GAP;
    const showTimeInline = mobileActionDisplay === "inline" && createdAt !== undefined && (inlineCap === undefined || inlineCap - timeReserve >= TOUCH_W);
    const layout = mobileActionDisplay === "overflow"
      ? { inlineCount: 0, overflowCount: actions.length }
      : computeMessageActionRowLayout({
          actionCount: actions.length,
          availableWidth: !showTimeInline ? availWidth : inlineCap === undefined ? undefined : inlineCap - timeReserve,
          actionWidth: TOUCH_W,
        });
    // The hidden copy below measures the time before the first tap, so one tap on ⋯ always does the same thing.
    const canExpand = colWidth !== undefined && spanWidth(actions.length, TOUCH_W) + timeReserve <= colWidth - EXPAND_PAD;
    const timeNode = createdAt !== undefined ? <TouchTimestamp createdAt={createdAt} className={alignment === "end" ? "order-first" : undefined} measureRef={timeWidthRef} /> : null;

    if (expandedTouch && canExpand) {
      return (
        <div ref={attachSlot} className={cn(slotCls, "h-7")}>
          <div
            ref={expandedTouchRef}
            className={cn("absolute top-0 z-10 flex items-center gap-2", alignOffset)}
            onClick={(e: MouseEvent<HTMLDivElement>) => { if ((e.target as HTMLElement | null)?.closest("button")) setExpandedTouch(false); }}
          >
            <TouchInlineButtons actions={actions} onCopied={flashCopiedInline} />
            {timeNode}
          </div>
        </div>
      );
    }

    return (
      <div ref={attachSlot} className={cn(slotCls, "h-7")}>
        <div className={rowCls} style={showTimeInline ? { maxWidth: inlineCap } : undefined}>
          {layout.inlineCount > 0 ? <TouchInlineButtons actions={actions.slice(0, layout.inlineCount)} /> : null}
          {layout.overflowCount > 0 ? (
            canExpand ? (
              <button
                type="button" className={cn(TOUCH_MORE_CLS, layout.inlineCount > 0 && "-ml-1")}
                aria-label="Message actions" aria-expanded={false} data-no-sidebar-swipe="" onClick={() => setExpandedTouch(true)}
              >
                <Icon name={copiedInline ? "Check" : "MoreHorizontal"} className={cn("size-3", copiedInline && "animate-in zoom-in-50 duration-150")} />
              </button>
            ) : (
              <TouchOverflowPopover actions={actions.slice(layout.inlineCount)} alignment={alignment} createdAt={createdAt} triggerClassName={layout.inlineCount > 0 ? "-ml-1" : undefined} />
            )
          ) : null}
          {showTimeInline ? timeNode : createdAt !== undefined ? (
            <span ref={timeWidthRef} aria-hidden="true" data-touch-time-measure="" className="invisible absolute whitespace-nowrap text-xs tabular-nums">
              {shortTime(new Date(createdAt))}
            </span>
          ) : null}
        </div>
      </div>
    );
  }

  const layout = computeMessageActionRowLayout({ actionCount: actions.length, availableWidth: availWidth, actionWidth: DESKTOP_W });
  const directCls = mobileActionDisplay === "inline" ? TOUCH_INLINE_CLS : "max-md:pointer-coarse:hidden";
  const timeOffset =
    spanWidth(layout.inlineCount + (layout.overflowCount > 0 ? 1 : 0), DESKTOP_W) + GAP -
    (layout.inlineCount > 0 && layout.overflowCount > 0 ? OVERFLOW_GAP : 0);
  const timeStyle: CSSProperties =
    alignment === "end"
      ? { right: `calc(${BUBBLE_INSET}px + ${timeOffset / PX_PER_REM}rem)` }
      : { left: `${(PROSE_INSET + timeOffset) / PX_PER_REM}rem` };
  const openMobileMenu = () => { setMobileMenuMounted(true); setMobileMenuOpen(true); setMenuOpen(true); };

  return (
    <TooltipProvider delayDuration={300}>
      <div ref={attachDesktop} className={cn(slotCls, "h-5 max-md:pointer-coarse:h-7")} onPointerEnter={syncBoundary} onFocusCapture={syncBoundary}>
        <div className={rowCls} data-menu-open={menuOpen || undefined}>
          {actions.slice(0, layout.inlineCount).map((action) => (
            <Tooltip key={action.key ?? action.label}>
              <TooltipTrigger asChild>
                {action.isCopy ? (
                  <CopyButton text={action.copyText ?? ""} imageUrl={action.copyImageUrl} label={action.label} className={cn(REVEAL_CLS, directCls)} />
                ) : (
                  <button
                    type="button" className={cn(BTN_CLS, REVEAL_CLS, directCls)}
                    onClick={action.blocked ? undefined : action.onSelect} disabled={action.disabled}
                    aria-disabled={action.blocked || undefined} aria-label={action.label}
                  >
                    <ActionGlyph action={action} className="size-3" />
                  </button>
                )}
              </TooltipTrigger>
              <TooltipContent side="bottom" collisionBoundary={boundary}>{action.label}</TooltipContent>
            </Tooltip>
          ))}
          {layout.overflowCount > 0 ? (
            <DropdownMenu onOpenChange={setMenuOpen}>
              <DropdownMenuTrigger asChild>
                <button type="button" className={cn(BTN_CLS, REVEAL_CLS, directCls, layout.inlineCount > 0 && "-ml-1", "data-[state=open]:text-foreground data-[state=open]:opacity-100")} aria-label="More actions">
                  <Icon name="MoreHorizontal" className="size-3" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align={alignment} mobileTitle="Message actions" className={MENU_W_CLS}>
                <OverflowMenuItems actions={actions.slice(layout.inlineCount)} />
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
          {mobileActionDisplay === "overflow" ? (
            mobileMenuMounted ? (
              <DropdownMenu open={mobileMenuOpen} onOpenChange={(next) => { setMobileMenuOpen(next); setMenuOpen(next); }}>
                <DropdownMenuTrigger asChild>
                  <button type="button" className={TOUCH_MORE_CLS} aria-label="Message actions" data-no-sidebar-swipe="">
                    <Icon name="MoreHorizontal" className="size-3" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align={alignment} mobileTitle="Message actions" className={MENU_W_CLS}>
                  <OverflowMenuItems actions={actions} />
                </DropdownMenuContent>
              </DropdownMenu>
            ) : (
              <button
                type="button" className={TOUCH_MORE_CLS} aria-label="Message actions" aria-haspopup="menu" aria-expanded={false} data-no-sidebar-swipe=""
                onClick={openMobileMenu}
                onKeyDown={(e) => { if (e.key === "ArrowDown") { e.preventDefault(); openMobileMenu(); } }}
              >
                <Icon name="MoreHorizontal" className="size-3" />
              </button>
            )
          ) : null}
        </div>
        {createdAt !== undefined ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <time
                dateTime={new Date(createdAt).toISOString()}
                className={cn("absolute top-0 flex h-5 items-center whitespace-nowrap text-xs tabular-nums text-muted-foreground/45 hover:text-subtle-foreground", REVEAL_CLS)}
                style={timeStyle}
              >
                {shortTime(new Date(createdAt))}
              </time>
            </TooltipTrigger>
            <TooltipContent side="bottom" collisionBoundary={boundary}>{longTime(new Date(createdAt))}</TooltipContent>
          </Tooltip>
        ) : null}
      </div>
    </TooltipProvider>
  );
}
