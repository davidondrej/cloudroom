import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  type MouseEventHandler,
  type PointerEventHandler,
  type ReactNode,
} from "react";
import { Button } from "@cloudroom/shared-ui/button";
import { COARSE_POINTER_ROW_HEIGHT_CLASS } from "@cloudroom/shared-ui/coarse-pointer-sizing";
import { Icon, type IconName } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { LIST_HOVER_TRANSITION } from "@cloudroom/shared-ui/motion";
import { Skeleton } from "@cloudroom/shared-ui/skeleton";
import {
  useAppCommandRunner,
  useAppCommandShortcut,
} from "@/components/commands/AppCommandProvider";
import {
  SidebarGroupContent,
  SidebarStickyStack,
} from "@/components/ui/sidebar.js";
import { usePaneContentSplitIndicator } from "../paneContentSplitIndicator";
import {
  SIDEBAR_ROW_BASE_CLASS,
  SIDEBAR_ROW_INTERACTIVE_STATE_CLASS,
  SIDEBAR_STANDARD_ROW_PADDING_CLASS,
} from "../sidebarRowClasses";
import { SplitPaneMiniMap } from "../SplitPaneMiniMap";

export const PROJECT_LIST_ACTION_BUTTON_CLASS = cn(
  SIDEBAR_ROW_BASE_CLASS,
  LIST_HOVER_TRANSITION,
  SIDEBAR_STANDARD_ROW_PADDING_CLASS,
  SIDEBAR_ROW_INTERACTIVE_STATE_CLASS,
  COARSE_POINTER_ROW_HEIGHT_CLASS,
  "min-w-0 cursor-pointer justify-start overflow-hidden font-normal ring-sidebar-ring focus-visible:ring-2 disabled:cursor-default disabled:opacity-70 max-md:pointer-coarse:[&_[data-icon-root]]:size-5",
);

const NEW_THREAD_EMPHASIS_CLASS =
  "w-full bg-transparent pl-2 pr-1.5 font-semibold text-[color-mix(in_oklab,var(--sidebar-foreground)_75%,black)] hover:bg-sidebar-accent dark:text-[color-mix(in_oklab,var(--sidebar-foreground)_30%,white)]";

const SKELETON_BAR_WIDTHS = ["w-2/3", "w-1/2"] as const;

export function ProjectListNavigationLoadingState() {
  return (
    <div
      aria-label="Loading sidebar navigation"
      className="space-y-1.5 px-2 pt-1"
    >
      {SKELETON_BAR_WIDTHS.map((width) => (
        <div
          key={width}
          data-sidebar="navigation-loading-row"
          className="flex h-7 items-center gap-2 rounded-md"
        >
          <Skeleton className="size-4 shrink-0 rounded-md bg-sidebar-border/60" />
          <Skeleton
            className={cn("h-3 rounded-sm bg-sidebar-border/50", width)}
          />
        </div>
      ))}
    </div>
  );
}

function SidebarCommandActionButton({
  icon,
  label,
  shortcut,
  className,
  disabled,
  trailing,
  onPointerDown,
  onClick,
}: {
  icon: IconName;
  label: string;
  shortcut: ReturnType<typeof useAppCommandShortcut>;
  className?: string;
  disabled?: boolean;
  trailing?: ReactNode;
  onPointerDown?: PointerEventHandler<HTMLElement>;
  onClick: MouseEventHandler<HTMLButtonElement>;
}) {
  const ariaLabel = shortcut ? `${label} (${shortcut.label})` : label;

  return (
    <Button
      type="button"
      size="sm"
      variant="ghost"
      className={cn(PROJECT_LIST_ACTION_BUTTON_CLASS, className)}
      onPointerDown={onPointerDown}
      onClick={onClick}
      disabled={disabled}
      aria-label={ariaLabel}
      aria-keyshortcuts={shortcut?.ariaKeyshortcuts}
    >
      <Icon name={icon} />
      <span className="flex min-w-0 flex-1 items-center gap-1.5">
        <span className="min-w-0 flex-1 truncate text-left">{label}</span>
        {trailing}
        {shortcut ? (
          <kbd
            aria-hidden="true"
            className="shrink-0 whitespace-nowrap pr-1 font-sans text-xs font-normal tabular-nums text-sidebar-foreground/45 max-md:pointer-coarse:hidden"
          >
            {shortcut.label.replaceAll(" ", "")}
          </kbd>
        ) : null}
      </span>
    </Button>
  );
}

export interface ProjectListNewThreadActionProps {
  splitEnabled?: boolean;
  newThreadSplit?: {
    onPointerDown?: PointerEventHandler<HTMLElement>;
    openInSplit(): void;
  };
  onNewChat?: () => void;
}

export function ProjectListNewThreadAction({
  splitEnabled = false,
  newThreadSplit,
  onNewChat,
}: ProjectListNewThreadActionProps) {
  const shortcut = useAppCommandShortcut("thread.new");
  const { miniMap } = usePaneContentSplitIndicator(
    { kind: "new-thread" },
    splitEnabled,
  );

  return (
    <SidebarCommandActionButton
      icon="MessageSquarePlus"
      label="New thread"
      shortcut={shortcut}
      className={NEW_THREAD_EMPHASIS_CLASS}
      disabled={!onNewChat}
      onPointerDown={newThreadSplit?.onPointerDown}
      onClick={(event) => {
        if (event.metaKey || event.ctrlKey) {
          newThreadSplit?.openInSplit();
        } else {
          onNewChat?.();
        }
      }}
      trailing={
        miniMap ? (
          <SplitPaneMiniMap
            slots={miniMap}
            label="New thread — open in split"
          />
        ) : null
      }
    />
  );
}

export interface ProjectListSearchThreadsActionProps {
  onSearchThreads?: () => void;
}

export function ProjectListSearchThreadsAction({
  onSearchThreads,
}: ProjectListSearchThreadsActionProps) {
  const runner = useAppCommandRunner();
  const shortcut = useAppCommandShortcut("thread.search");

  return (
    <SidebarCommandActionButton
      icon="Search"
      label="Search threads"
      shortcut={shortcut}
      className="w-full pr-1.5"
      onClick={(event) => {
        onSearchThreads?.();
        runner.dispatch("thread.search", event.currentTarget);
      }}
    />
  );
}

// The sticky labels and rows pin below the plugin row, so they need its height.
function useMirrorTopSlotHeightVar() {
  const stackRef = useRef<HTMLDivElement>(null);
  const slotRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const stack = stackRef.current;
    const slot = slotRef.current;
    if (!stack || !slot) return;

    const update = () =>
      stack.style.setProperty(
        "--room-sidebar-sticky-top-slot-height",
        `${slot.offsetHeight}px`,
      );
    const ro = new ResizeObserver(update);
    ro.observe(slot);
    return () => ro.disconnect();
  }, []);

  return { stackRef, slotRef };
}

// True under a plugin's thread list: the sidebar draws the slot above it (PluginThreadListTopSlot),
// so the built-in list the plugin embeds, or falls back to, draws none.
export const TopSlotAboveContext = createContext(false);

/** The plugin row's slot above a plugin's thread list, which replaces ProjectListShell's (#4955). Outside the scroller, so it stays on top. */
export function PluginThreadListTopSlot({ hidden }: { hidden: boolean }) {
  return (
    <div
      data-sidebar-top-slot=""
      className={cn(
        "flow-root shrink-0 px-2 pt-2 empty:hidden",
        hidden && "hidden",
      )}
    />
  );
}

export function ProjectListShell({ children }: { children: ReactNode }) {
  const slotAbove = useContext(TopSlotAboveContext);
  const { stackRef, slotRef } = useMirrorTopSlotHeightVar();

  return (
    <SidebarStickyStack
      ref={stackRef}
      data-sidebar-sticky-density="compact-actions"
    >
      <SidebarGroupContent>
        {slotAbove ? null : (
          <div
            // A plugin's own row above Pinned (the Director draws into it). It stays on top while the list scrolls.
            ref={slotRef}
            data-sidebar-top-slot=""
            data-sidebar-sticky-tier="top-slot"
          />
        )}
        {children}
      </SidebarGroupContent>
    </SidebarStickyStack>
  );
}
