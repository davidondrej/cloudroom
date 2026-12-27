import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
} from "react";
import { flushSync } from "react-dom";
import * as PopoverPrimitive from "@radix-ui/react-popover";
import { CopyButton } from "../../ui/copy-button.js";
import { Icon } from "@cloudroom/shared-ui/icon";
import { useIsCompactViewport } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import { usePointerCoarse } from "@cloudroom/shared-ui/hooks/use-pointer-coarse";
import { preventOverlayTriggerSelection } from "@cloudroom/shared-ui/overlay-trigger";
import { copyToClipboardWithToast } from "@/lib/composer/clipboard";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@cloudroom/shared-ui/dropdown-menu";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@cloudroom/shared-ui/tooltip";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import type { PromptDraftAttachment } from "@cloudroom/client-core";
import { usePortalScopeProps } from "@/lib/shell/overlay-scope";
import { PluginActionIcon } from "@/components/plugin/PluginIcon";
import type { ThreadTimelinePluginMessageAction } from "./types.js";

interface MessageActionBarProps {
  messageText: string;
  alignment: "start" | "end";
  mobileActionDisplay: "inline" | "overflow";
  addToChatAttachments?: readonly PromptDraftAttachment[];
  copyImageUrl?: string;
  createdAt?: number;
  onAddToChat?: (
    text: string,
    attachments?: readonly PromptDraftAttachment[],
  ) => void;
  onEdit?: () => void;
  onFork?: () => void;
  onSendToMain?: () => void;
  /** Reports this AI reply to the Cloudroom team (#4747). */
  onReport?: () => void;
  disabled?: boolean;
  pluginActions?: readonly ThreadTimelinePluginMessageAction[];
}

interface MessageOverflowAction {
  icon:
    | "Copy"
    | "Edit"
    | "ArrowTurnDown"
    | "Fork"
    | "ArrowTurnBackward"
    | "AlertTriangle";
  plugin?: { pluginId: string | null; icon: string | null };
  key?: string;
  label: string;
  onSelect: () => void;
  disabled?: boolean;
  blocked?: boolean;
  copyText?: string;
  copyImageUrl?: string;
  kind?: "copy";
}

function MessageActionIcon({
  action,
  className,
  ariaHidden,
}: {
  action: MessageOverflowAction;
  className?: string;
  ariaHidden?: "true";
}) {
  return action.plugin ? (
    <PluginActionIcon
      pluginId={action.plugin.pluginId}
      icon={action.plugin.icon}
      className={className}
    />
  ) : (
    <Icon name={action.icon} className={className} aria-hidden={ariaHidden} />
  );
}

function useTransientFlag(): [boolean, (flag: boolean) => void] {
  const [flag, setFlag] = useState(false);
  useEffect(() => {
    if (!flag) return;
    const timeoutId = window.setTimeout(() => setFlag(false), 2000);
    return () => window.clearTimeout(timeoutId);
  }, [flag]);
  return [flag, setFlag];
}

const DESKTOP_ACTION_WIDTH_PX = 20;
const TOUCH_ACTION_WIDTH_PX = 28;
const ACTION_ROW_GAP_PX = 8;
const OVERFLOW_TRIGGER_GAP_PX = 4;
const OVERFLOW_TRIGGER_TIGHTEN_CLASS = "-ml-1";
const EXPANDED_ROW_COMFORT_PX = 16;
const TOUCH_TIME_FALLBACK_WIDTH_PX = 112;

function actionRowWidth(count: number, actionWidth: number): number {
  return count <= 0 ? 0 : count * actionWidth + (count - 1) * ACTION_ROW_GAP_PX;
}

interface MessageActionRowLayout {
  inlineCount: number;
  overflowCount: number;
}

export function computeMessageActionRowLayout({
  actionCount,
  availableWidth,
  actionWidth,
}: {
  actionCount: number;
  availableWidth: number | undefined;
  actionWidth: number;
}): MessageActionRowLayout {
  if (actionCount <= 0) {
    return { inlineCount: 0, overflowCount: 0 };
  }
  if (availableWidth === undefined) {
    return { inlineCount: actionCount, overflowCount: 0 };
  }
  if (actionRowWidth(actionCount, actionWidth) <= availableWidth) {
    return { inlineCount: actionCount, overflowCount: 0 };
  }
  const inlineCount = Math.max(
    0,
    Math.min(
      actionCount - 1,
      Math.floor(
        (availableWidth -
          actionWidth -
          OVERFLOW_TRIGGER_GAP_PX +
          ACTION_ROW_GAP_PX) /
          (actionWidth + ACTION_ROW_GAP_PX),
      ),
    ),
  );
  return { inlineCount, overflowCount: actionCount - inlineCount };
}

export function useMeasuredWidth({
  enabled,
  resolveTarget,
}: {
  enabled: boolean;
  resolveTarget?: (node: HTMLElement) => Element | null;
}): {
  measureRef: (node: HTMLElement | null) => void;
  width: number | undefined;
} {
  const [width, setWidth] = useState<number | undefined>(undefined);
  const observerRef = useRef<ResizeObserver | null>(null);
  const measureRef = useCallback(
    (node: HTMLElement | null) => {
      observerRef.current?.disconnect();
      observerRef.current = null;
      if (!enabled || node === null || typeof ResizeObserver === "undefined") {
        return;
      }
      const target = resolveTarget ? resolveTarget(node) : node;
      if (target === null) {
        return;
      }
      const observer = new ResizeObserver(([entry]) => {
        const inlineSize =
          entry.contentBoxSize?.[0]?.inlineSize ?? entry.contentRect.width;
        setWidth(Math.floor(inlineSize));
      });
      observer.observe(target);
      observerRef.current = observer;
    },
    [enabled, resolveTarget],
  );
  return { measureRef, width };
}

export interface SharedMessageColumnWidth {
  width: number | undefined;
}

export const MessageColumnWidthContext =
  createContext<SharedMessageColumnWidth | null>(null);

export const MessageEditBlockedContext = createContext<string | null>(null);

const resolveMessageColumn = (node: HTMLElement): Element | null =>
  node.closest("[data-message-column]");

interface MobileMessageOverflowPopoverProps {
  actions: readonly MessageOverflowAction[];
  alignment: MessageActionBarProps["alignment"];
  createdAt?: number;
  triggerClassName?: string;
}

function MobileMessageOverflowPopover({
  actions,
  alignment,
  createdAt,
  triggerClassName,
}: MobileMessageOverflowPopoverProps) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useTransientFlag();
  const portalScopeProps = usePortalScopeProps();
  const selectAction = useCallback((action: MessageOverflowAction) => {
    flushSync(() => setOpen(false));
    action.onSelect();
  }, []);

  return (
    <PopoverPrimitive.Root open={open} onOpenChange={setOpen}>
      <PopoverPrimitive.Trigger asChild>
        <button
          type="button"
          className={cn(MOBILE_OVERFLOW_TRIGGER_CLASS, triggerClassName)}
          aria-label="Message actions"
          data-no-sidebar-swipe=""
          onMouseDown={preventOverlayTriggerSelection}
        >
          <Icon
            name={copied ? "Check" : "MoreHorizontal"}
            className={cn(
              "size-3",
              copied && "animate-in zoom-in-50 duration-150",
            )}
          />
        </button>
      </PopoverPrimitive.Trigger>
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          {...portalScopeProps}
          side="top"
          align={alignment === "end" ? "end" : "start"}
          sideOffset={6}
          collisionPadding={8}
          className={MOBILE_OVERFLOW_CONTENT_CLASS}
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => event.preventDefault()}
        >
          {createdAt === undefined ? null : (
            <TouchMessageTime createdAt={createdAt} className="px-2 py-1" />
          )}
          {actions.map((action) => (
            <button
              key={action.key ?? action.label}
              type="button"
              className={MOBILE_OVERFLOW_ITEM_CLASS}
              disabled={action.disabled || action.blocked}
              onClick={() => {
                if (action.kind === "copy") {
                  void copyToClipboardWithToast(action.copyText ?? "", {
                    chatMessage: true,
                    successMessage: null,
                    errorMessage: "Failed to copy",
                  }).then((didCopy) => {
                    if (!didCopy) return;
                    setCopied(true);
                    flushSync(() => setOpen(false));
                  });
                  return;
                }
                selectAction(action);
              }}
            >
              <MessageActionIcon
                action={action}
                className="size-3.5 shrink-0"
              />
              {action.label}
            </button>
          ))}
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}

const ACTION_BUTTON_CLASS =
  "inline-flex size-5 cursor-pointer items-center justify-center text-muted-foreground hover:text-foreground disabled:pointer-events-none disabled:opacity-40 aria-disabled:cursor-default aria-disabled:text-muted-foreground/40 aria-disabled:hover:text-muted-foreground/40";
const HOVER_REVEAL_CLASS =
  "opacity-0 transition-opacity group-hover/message:opacity-100 group-focus-within/message:opacity-100";
const MOBILE_INLINE_ACTION_CLASS =
  "max-md:pointer-coarse:size-7 max-md:pointer-coarse:shrink-0 max-md:pointer-coarse:opacity-100 max-md:pointer-coarse:disabled:opacity-40 max-md:pointer-coarse:[&_[data-icon-root]]:size-4";
const MOBILE_OVERFLOW_ACTION_CLASS = "max-md:pointer-coarse:hidden";
const MOBILE_OVERFLOW_TRIGGER_CLASS =
  "hidden size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:text-foreground data-[state=open]:bg-state-active data-[state=open]:text-foreground max-md:pointer-coarse:inline-flex max-md:pointer-coarse:[&_[data-icon-root]]:size-4";
const ACTION_TOOLTIP_SIDE = "bottom";
const MENU_CONTENT_WIDTH_CLASS = "max-w-[min(16rem,calc(100vw-1rem))]";
const MOBILE_OVERFLOW_CONTENT_CLASS =
  "z-50 flex max-h-[50dvh] w-max min-w-32 max-w-[min(15rem,calc(100vw-1.5rem))] flex-col gap-0.5 overflow-y-auto rounded-md border bg-popover p-0.5 text-popover-foreground shadow-md outline-none data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95";
const MOBILE_OVERFLOW_ITEM_CLASS =
  "flex min-h-8 w-full cursor-pointer items-center gap-2 rounded px-2 py-1 text-left text-xs text-foreground transition-colors hover:bg-surface-recessed focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring active:bg-state-active disabled:pointer-events-none disabled:opacity-40 select-none";

const ACTION_ROW_CLASS =
  "absolute top-0 flex max-w-full items-center gap-2 overflow-hidden data-[menu-open]:[&_button]:opacity-100";
const ACTION_ROW_EXPANDED_CLASS = "absolute top-0 z-10 flex items-center gap-2";

const BUBBLE_ALIGN_INSET_PX = 13;
const PROSE_ALIGN_INSET_PX = -4;
const OVERFLOW_TRIGGER_TIGHTEN_PX = 4;

interface MessageTimeFormatters {
  tzOffset: number;
  full: Intl.DateTimeFormat;
  today: Intl.DateTimeFormat;
  older: Intl.DateTimeFormat;
}

let cachedTimeFormatters: MessageTimeFormatters | null = null;

function getMessageTimeFormatters(now: Date): MessageTimeFormatters {
  const tzOffset = now.getTimezoneOffset();
  if (
    cachedTimeFormatters !== null &&
    cachedTimeFormatters.tzOffset === tzOffset
  ) {
    return cachedTimeFormatters;
  }
  cachedTimeFormatters = {
    tzOffset,
    full: new Intl.DateTimeFormat(undefined, {
      dateStyle: "full",
      timeStyle: "medium",
    }),
    today: new Intl.DateTimeFormat(undefined, {
      hour: "numeric",
      minute: "2-digit",
    }),
    older: new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }),
  };
  return cachedTimeFormatters;
}

function formatFullMessageTime(date: Date): string {
  return getMessageTimeFormatters(new Date()).full.format(date);
}

function formatMessageTime(date: Date): string {
  const now = new Date();
  const formatters = getMessageTimeFormatters(now);
  const isToday =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  return (isToday ? formatters.today : formatters.older).format(date);
}

function FullMessageTime({ createdAt }: { createdAt: number }) {
  return <>{formatFullMessageTime(new Date(createdAt))}</>;
}

// Touch has no hover, so the send time sits in whichever action row or menu
// is open. It never shrinks: actions move into the overflow instead.
function TouchMessageTime({
  createdAt,
  className,
  measureRef,
}: {
  createdAt: number;
  className?: string;
  measureRef?: (node: HTMLElement | null) => void;
}) {
  const date = new Date(createdAt);
  return (
    <time
      ref={measureRef}
      dateTime={date.toISOString()}
      title={formatFullMessageTime(date)}
      className={cn(
        "shrink-0 whitespace-nowrap text-xs tabular-nums text-muted-foreground/60",
        className,
      )}
    >
      {formatMessageTime(date)}
    </time>
  );
}

function MessageTimestamp({
  createdAt,
  style,
  collisionBoundary,
}: {
  createdAt: number;
  style: CSSProperties;
  collisionBoundary: HTMLElement | undefined;
}) {
  const date = new Date(createdAt);
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <time
          dateTime={date.toISOString()}
          className={cn(
            "absolute top-0 flex h-5 items-center whitespace-nowrap text-xs tabular-nums text-muted-foreground/45 hover:text-subtle-foreground",
            HOVER_REVEAL_CLASS,
          )}
          style={style}
        >
          {formatMessageTime(date)}
        </time>
      </TooltipTrigger>
      <TooltipContent
        side={ACTION_TOOLTIP_SIDE}
        collisionBoundary={collisionBoundary}
      >
        <FullMessageTime createdAt={createdAt} />
      </TooltipContent>
    </Tooltip>
  );
}

const BUBBLE_ALIGN_INSET_CLASS = "pr-[13px] max-md:pointer-coarse:pr-[11px]";
const BUBBLE_ALIGN_OFFSET_CLASS =
  "right-[13px] max-md:pointer-coarse:right-[11px]";
const PROSE_ALIGN_INSET_CLASS = "-ml-1 max-md:pointer-coarse:-ml-1.5";
export const PROSE_COLUMN_INSET_CLASS = "px-2";
const PROSE_COLUMN_INSET_PX = 16;

export function findMessageActionTooltipCollisionBoundary(
  node: HTMLElement | null,
): HTMLElement | undefined {
  return node?.closest<HTMLElement>("[data-thread-window]") ?? undefined;
}

function DesktopMessageAction({
  action,
  className,
  collisionBoundary,
}: {
  action: MessageOverflowAction;
  className: string;
  collisionBoundary: HTMLElement | undefined;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {action.kind === "copy" ? (
          <CopyButton
            text={action.copyText ?? ""}
            imageUrl={action.copyImageUrl}
            label={action.label}
            className={className}
          />
        ) : (
          <button
            type="button"
            className={cn(ACTION_BUTTON_CLASS, className)}
            onClick={action.blocked ? undefined : action.onSelect}
            disabled={action.disabled}
            aria-disabled={action.blocked || undefined}
            aria-label={action.label}
          >
            <MessageActionIcon action={action} className="size-3" />
          </button>
        )}
      </TooltipTrigger>
      <TooltipContent
        side={ACTION_TOOLTIP_SIDE}
        collisionBoundary={collisionBoundary}
      >
        {action.label}
      </TooltipContent>
    </Tooltip>
  );
}

function MessageActionMenuItems({
  actions,
}: {
  actions: readonly MessageOverflowAction[];
}) {
  return actions.map((action) => (
    <DropdownMenuItem
      key={action.key ?? action.label}
      disabled={action.disabled || action.blocked}
      onSelect={action.onSelect}
      textValue={action.label}
    >
      <MessageActionIcon action={action} ariaHidden="true" />
      {action.label}
    </DropdownMenuItem>
  ));
}

export function MessageActionBar({
  messageText,
  alignment,
  mobileActionDisplay,
  addToChatAttachments = [],
  copyImageUrl,
  createdAt,
  onAddToChat,
  onEdit,
  onFork,
  onSendToMain,
  onReport,
  disabled,
  pluginActions = [],
}: MessageActionBarProps) {
  const isCompactViewport = useIsCompactViewport();
  const isPointerCoarse = usePointerCoarse();
  const hasCopy = messageText.length > 0 || copyImageUrl !== undefined;
  const hasAddToChat =
    (hasCopy || addToChatAttachments.length > 0) && onAddToChat !== undefined;
  const [collisionBoundary, setCollisionBoundary] = useState<
    HTMLElement | undefined
  >();
  const desktopSlotNodeRef = useRef<HTMLDivElement | null>(null);
  const useMobileOverflowPopover = isCompactViewport && isPointerCoarse;
  const sharedColumnWidth = useContext(MessageColumnWidthContext);
  const editBlockedReason = useContext(MessageEditBlockedContext);
  const reuseSharedWidthForSlot =
    !useMobileOverflowPopover &&
    alignment === "start" &&
    sharedColumnWidth !== null;
  const { measureRef, width: measuredSlotWidth } = useMeasuredWidth({
    enabled:
      !(useMobileOverflowPopover && mobileActionDisplay === "overflow") &&
      !reuseSharedWidthForSlot,
  });
  const { measureRef: measureTimeRef, width: measuredTimeWidth } =
    useMeasuredWidth({
      enabled: useMobileOverflowPopover && createdAt !== undefined,
    });
  const { measureRef: measureColumnRef, width: ownColumnWidth } =
    useMeasuredWidth({
      enabled: sharedColumnWidth === null,
      resolveTarget: resolveMessageColumn,
    });
  const columnWidth =
    sharedColumnWidth === null
      ? ownColumnWidth
      : sharedColumnWidth.width === undefined
        ? undefined
        : sharedColumnWidth.width -
          (alignment === "start" ? PROSE_COLUMN_INSET_PX : 0);
  const availableWidth = reuseSharedWidthForSlot
    ? columnWidth
    : measuredSlotWidth;
  const [expanded, setExpanded] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [mobileMenuMounted, setMobileMenuMounted] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  if (useMobileOverflowPopover && mobileMenuOpen) {
    setMobileMenuOpen(false);
    setMenuOpen(false);
  }
  const expandedRowRef = useRef<HTMLDivElement | null>(null);
  const slotRef = useCallback(
    (node: HTMLDivElement | null) => {
      measureRef(node);
      measureColumnRef(node);
    },
    [measureRef, measureColumnRef],
  );
  const desktopSlotRef = useCallback(
    (node: HTMLDivElement | null) => {
      desktopSlotNodeRef.current = node;
      slotRef(node);
    },
    [slotRef],
  );
  const syncCollisionBoundary = useCallback(() => {
    if (collisionBoundary !== undefined) return;
    const next = findMessageActionTooltipCollisionBoundary(
      desktopSlotNodeRef.current,
    );
    if (next !== undefined) setCollisionBoundary(next);
  }, [collisionBoundary]);
  useEffect(() => {
    if (!expanded) return;
    const handlePointerDown = (event: PointerEvent) => {
      const row = expandedRowRef.current;
      if (row && event.target instanceof Node && row.contains(event.target)) {
        return;
      }
      setExpanded(false);
    };
    document.addEventListener("pointerdown", handlePointerDown, true);
    return () =>
      document.removeEventListener("pointerdown", handlePointerDown, true);
  }, [expanded]);
  const handleExpandedRowClick = (event: MouseEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement | null)?.closest("button")) {
      setExpanded(false);
    }
  };
  const [copiedFromRow, setCopiedFromRow] = useTransientFlag();
  const mobileDirectActionClass =
    mobileActionDisplay === "inline"
      ? MOBILE_INLINE_ACTION_CLASS
      : MOBILE_OVERFLOW_ACTION_CLASS;
  const handleAddToChat = useCallback(() => {
    if (!onAddToChat) return;
    if (addToChatAttachments.length > 0) {
      onAddToChat(messageText, addToChatAttachments);
      return;
    }
    onAddToChat(messageText);
  }, [addToChatAttachments, messageText, onAddToChat]);
  const actions: MessageOverflowAction[] = [
    ...(hasCopy
      ? [
          {
            icon: "Copy" as const,
            label: "Copy message",
            onSelect: () => {
              void copyToClipboardWithToast(messageText, {
                chatMessage: true,
                errorMessage: "Failed to copy",
                imageUrl: copyImageUrl,
              });
            },
            copyText: messageText,
            copyImageUrl,
            kind: "copy" as const,
          },
        ]
      : []),
    ...(onEdit
      ? [
          {
            icon: "Edit" as const,
            label: editBlockedReason ?? "Edit message",
            onSelect: onEdit,
            blocked: editBlockedReason !== null,
          },
        ]
      : []),
    ...(hasAddToChat
      ? [
          {
            icon: "ArrowTurnDown" as const,
            label: "Include context",
            onSelect: handleAddToChat,
          },
        ]
      : []),
    ...(onSendToMain
      ? [
          {
            icon: "ArrowTurnBackward" as const,
            label: "Send to main thread",
            onSelect: onSendToMain,
          },
        ]
      : []),
    ...(onFork
      ? [
          {
            icon: "Fork" as const,
            label: "Fork into new thread",
            onSelect: onFork,
            disabled,
          },
        ]
      : []),
    ...pluginActions.map((action) => ({
      icon: "Copy" as const,
      plugin: { pluginId: action.pluginId, icon: action.icon },
      key: action.key,
      label: action.label,
      onSelect: action.onSelect,
    })),
    ...(onReport
      ? [
          {
            icon: "AlertTriangle" as const,
            label: "Report",
            onSelect: onReport,
          },
        ]
      : []),
  ];

  if (actions.length === 0) {
    return null;
  }

  const rowClass = cn(
    ACTION_ROW_CLASS,
    alignment === "end"
      ? BUBBLE_ALIGN_OFFSET_CLASS
      : cn("left-0", PROSE_ALIGN_INSET_CLASS),
  );
  const slotClass = cn(
    "relative w-full",
    alignment === "end" && BUBBLE_ALIGN_INSET_CLASS,
  );

  if (useMobileOverflowPopover) {
    const inlineRowWidth =
      createdAt !== undefined && columnWidth !== undefined
        ? Math.max(availableWidth ?? 0, columnWidth - EXPANDED_ROW_COMFORT_PX)
        : availableWidth;
    // The inline row shows the time only if it still leaves room for ⋯.
    const rowTimeReserve =
      createdAt === undefined
        ? 0
        : (measuredTimeWidth ?? TOUCH_TIME_FALLBACK_WIDTH_PX) +
          ACTION_ROW_GAP_PX;
    const showRowTime =
      mobileActionDisplay === "inline" &&
      createdAt !== undefined &&
      (inlineRowWidth === undefined ||
        inlineRowWidth - rowTimeReserve >= TOUCH_ACTION_WIDTH_PX);
    const layout =
      mobileActionDisplay === "overflow"
        ? { inlineCount: 0, overflowCount: actions.length }
        : computeMessageActionRowLayout({
            actionCount: actions.length,
            availableWidth: !showRowTime
              ? availableWidth
              : inlineRowWidth === undefined
                ? undefined
                : inlineRowWidth - rowTimeReserve,
            actionWidth: TOUCH_ACTION_WIDTH_PX,
          });
    // The hidden copy below measures the time before the first tap, so one
    // tap on ⋯ always does the same thing.
    const canExpandInline =
      columnWidth !== undefined &&
      actionRowWidth(actions.length, TOUCH_ACTION_WIDTH_PX) + rowTimeReserve <=
        columnWidth - EXPANDED_ROW_COMFORT_PX;
    const touchTime =
      createdAt === undefined ? null : (
        <TouchMessageTime
          createdAt={createdAt}
          className={alignment === "end" ? "order-first" : undefined}
          measureRef={measureTimeRef}
        />
      );
    if (expanded && canExpandInline) {
      return (
        <div ref={slotRef} className={cn(slotClass, "h-7")}>
          <div
            ref={expandedRowRef}
            className={cn(
              ACTION_ROW_EXPANDED_CLASS,
              alignment === "end"
                ? BUBBLE_ALIGN_OFFSET_CLASS
                : cn("left-0", PROSE_ALIGN_INSET_CLASS),
            )}
            onClick={handleExpandedRowClick}
          >
            <MobileInlineActions
              actions={actions}
              onCopied={() => setCopiedFromRow(true)}
            />
            {touchTime}
          </div>
        </div>
      );
    }
    return (
      <div ref={slotRef} className={cn(slotClass, "h-7")}>
        <div
          className={rowClass}
          style={showRowTime ? { maxWidth: inlineRowWidth } : undefined}
        >
          {layout.inlineCount > 0 ? (
            <MobileInlineActions
              actions={actions.slice(0, layout.inlineCount)}
            />
          ) : null}
          {layout.overflowCount > 0 ? (
            canExpandInline ? (
              <button
                type="button"
                className={cn(
                  MOBILE_OVERFLOW_TRIGGER_CLASS,
                  layout.inlineCount > 0 && OVERFLOW_TRIGGER_TIGHTEN_CLASS,
                )}
                aria-label="Message actions"
                aria-expanded={false}
                data-no-sidebar-swipe=""
                onClick={() => setExpanded(true)}
              >
                <Icon
                  name={copiedFromRow ? "Check" : "MoreHorizontal"}
                  className={cn(
                    "size-3",
                    copiedFromRow && "animate-in zoom-in-50 duration-150",
                  )}
                />
              </button>
            ) : (
              <MobileMessageOverflowPopover
                actions={actions.slice(layout.inlineCount)}
                alignment={alignment}
                createdAt={createdAt}
                triggerClassName={
                  layout.inlineCount > 0
                    ? OVERFLOW_TRIGGER_TIGHTEN_CLASS
                    : undefined
                }
              />
            )
          ) : null}
          {showRowTime ? (
            touchTime
          ) : createdAt === undefined ? null : (
            <span
              ref={measureTimeRef}
              aria-hidden="true"
              data-touch-time-measure=""
              className="invisible absolute whitespace-nowrap text-xs tabular-nums"
            >
              {formatMessageTime(new Date(createdAt))}
            </span>
          )}
        </div>
      </div>
    );
  }

  const layout = computeMessageActionRowLayout({
    actionCount: actions.length,
    availableWidth,
    actionWidth: DESKTOP_ACTION_WIDTH_PX,
  });
  const timestampOffset =
    actionRowWidth(
      layout.inlineCount + (layout.overflowCount > 0 ? 1 : 0),
      DESKTOP_ACTION_WIDTH_PX,
    ) +
    ACTION_ROW_GAP_PX -
    (layout.inlineCount > 0 && layout.overflowCount > 0
      ? OVERFLOW_TRIGGER_TIGHTEN_PX
      : 0);

  return (
    <TooltipProvider delayDuration={300}>
      <div
        ref={desktopSlotRef}
        className={cn(slotClass, "h-5 max-md:pointer-coarse:h-7")}
        onPointerEnter={syncCollisionBoundary}
        onFocusCapture={syncCollisionBoundary}
      >
        <div className={rowClass} data-menu-open={menuOpen || undefined}>
          {actions.slice(0, layout.inlineCount).map((action) => (
            <DesktopMessageAction
              key={action.key ?? action.label}
              action={action}
              className={cn(HOVER_REVEAL_CLASS, mobileDirectActionClass)}
              collisionBoundary={collisionBoundary}
            />
          ))}
          {layout.overflowCount > 0 ? (
            <DropdownMenu onOpenChange={setMenuOpen}>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className={cn(
                    ACTION_BUTTON_CLASS,
                    HOVER_REVEAL_CLASS,
                    mobileDirectActionClass,
                    layout.inlineCount > 0 && OVERFLOW_TRIGGER_TIGHTEN_CLASS,
                    "data-[state=open]:text-foreground data-[state=open]:opacity-100",
                  )}
                  aria-label="More actions"
                >
                  <Icon name="MoreHorizontal" className="size-3" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align={alignment === "end" ? "end" : "start"}
                mobileTitle="Message actions"
                className={MENU_CONTENT_WIDTH_CLASS}
              >
                <MessageActionMenuItems
                  actions={actions.slice(layout.inlineCount)}
                />
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
          {mobileActionDisplay === "overflow" ? (
            mobileMenuMounted ? (
              <DropdownMenu
                open={mobileMenuOpen}
                onOpenChange={(next) => {
                  setMobileMenuOpen(next);
                  setMenuOpen(next);
                }}
              >
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    className={MOBILE_OVERFLOW_TRIGGER_CLASS}
                    aria-label="Message actions"
                    data-no-sidebar-swipe=""
                  >
                    <Icon name="MoreHorizontal" className="size-3" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align={alignment === "end" ? "end" : "start"}
                  mobileTitle="Message actions"
                  className={MENU_CONTENT_WIDTH_CLASS}
                >
                  <MessageActionMenuItems actions={actions} />
                </DropdownMenuContent>
              </DropdownMenu>
            ) : (
              <button
                type="button"
                className={MOBILE_OVERFLOW_TRIGGER_CLASS}
                aria-label="Message actions"
                aria-haspopup="menu"
                aria-expanded={false}
                data-no-sidebar-swipe=""
                onClick={() => {
                  setMobileMenuMounted(true);
                  setMobileMenuOpen(true);
                  setMenuOpen(true);
                }}
                onKeyDown={(event) => {
                  if (event.key === "ArrowDown") {
                    event.preventDefault();
                    setMobileMenuMounted(true);
                    setMobileMenuOpen(true);
                    setMenuOpen(true);
                  }
                }}
              >
                <Icon name="MoreHorizontal" className="size-3" />
              </button>
            )
          ) : null}
        </div>
        {createdAt === undefined ? null : (
          <MessageTimestamp
            createdAt={createdAt}
            style={
              alignment === "end"
                ? { right: BUBBLE_ALIGN_INSET_PX + timestampOffset }
                : { left: PROSE_ALIGN_INSET_PX + timestampOffset }
            }
            collisionBoundary={collisionBoundary}
          />
        )}
      </div>
    </TooltipProvider>
  );
}

function MobileInlineActions({
  actions,
  onCopied,
}: {
  actions: readonly MessageOverflowAction[];
  onCopied?: () => void;
}) {
  return actions.map((action) =>
    action.kind === "copy" ? (
      onCopied ? (
        <button
          key={action.key ?? action.label}
          type="button"
          className={cn(
            ACTION_BUTTON_CLASS,
            HOVER_REVEAL_CLASS,
            MOBILE_INLINE_ACTION_CLASS,
          )}
          onClick={() => {
            void copyToClipboardWithToast(action.copyText ?? "", {
              chatMessage: true,
              successMessage: null,
              errorMessage: "Failed to copy",
              imageUrl: action.copyImageUrl,
            }).then((didCopy) => {
              if (didCopy) onCopied();
            });
          }}
          aria-label={action.label}
        >
          <Icon name="Copy" className="size-3" />
        </button>
      ) : (
        <CopyButton
          key={action.key ?? action.label}
          text={action.copyText ?? ""}
          imageUrl={action.copyImageUrl}
          label={action.label}
          className={cn(HOVER_REVEAL_CLASS, MOBILE_INLINE_ACTION_CLASS)}
        />
      )
    ) : (
      <button
        key={action.key ?? action.label}
        type="button"
        className={cn(
          ACTION_BUTTON_CLASS,
          HOVER_REVEAL_CLASS,
          MOBILE_INLINE_ACTION_CLASS,
        )}
        onClick={action.onSelect}
        disabled={action.disabled}
        aria-label={action.label}
      >
        <MessageActionIcon action={action} className="size-3" />
      </button>
    ),
  );
}
