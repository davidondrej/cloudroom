import type { ThreadListEntry } from "@cloudroom/domain";
import {
  COARSE_POINTER_COMPACT_ROW_HEIGHT_CLASS,
  COARSE_POINTER_GLYPH_BOX_CLASS,
  COARSE_POINTER_ROW_ACTION_SIZE_CLASS,
} from "@cloudroom/shared-ui/coarse-pointer-sizing";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { AppCommandShortcutPill } from "@/components/commands/AppCommandShortcutHint";
import {
  ThreadActionsMenu,
  ThreadArchiveQuickAction,
} from "@/components/thread/ThreadActionsMenu";
import {
  SIDEBAR_HOVER_ACTIONS_CLASS,
  SIDEBAR_HOVER_ACTIONS_FADE_CLASS,
  SIDEBAR_HOVER_ACTIONS_MOBILE_ALWAYS_VALUE,
} from "@/components/ui/sidebar-hover-actions.js";
import type { usePluginThreadRowStatus } from "@/lib/plugins/row-status";
import type { MiniMapSlot } from "../paneContentSplitIndicator";
import {
  SIDEBAR_CONTROL_BUTTON_CLASS,
  SIDEBAR_NEEDS_YOU_CHIP_CLASS,
  SIDEBAR_ROW_GLYPH_SLOT_CLASS,
} from "../sidebarRowClasses";
import { SidebarRowControls } from "../SidebarRowControls";
import type { SidebarThreadShortcutPresentation } from "../sidebarThreadShortcuts";
import { SplitPaneMiniMap } from "../SplitPaneMiniMap";
import type { buildThreadRowIndicatorState } from "./row-interactions";
import {
  ThreadTrailingIndicator,
  type HardwareWaitingDescriptor,
} from "./status-glyphs";

export interface ThreadRowTrailingSlotProps {
  thread: ThreadListEntry;
  waiting: HardwareWaitingDescriptor | null;
  isFlagged: boolean;
  shortcut: SidebarThreadShortcutPresentation | undefined;
  anyMenuOpen: boolean;
  shouldRenderHoverControls: boolean;
  isMacOffReadOnly: boolean;
  canOpenInSplit: boolean;
  onOpenInSplit: () => void;
  onDropdownOpenChange: (open: boolean) => void;
  splitMiniMap: MiniMapSlot[] | null;
  splitAriaLabel: string;
  splitWorking: boolean;
  indicatorState: ReturnType<typeof buildThreadRowIndicatorState>["state"];
  hideIdleDraftLabel: boolean;
  computerUseActive: boolean;
  /** The thread that sent the latest turn's message. Its plugin may color the unread dot (the Director does). */
  lastSenderThreadId: string | null | undefined;
  pluginRowStatus: ReturnType<typeof usePluginThreadRowStatus>;
}

const ARCHIVE_BUTTON_CLASS = cn(
  SIDEBAR_CONTROL_BUTTON_CLASS,
  // A plugin wrapping Original can load its own inline-flex after our phone rules.
  "max-md:pointer-coarse:hidden!",
);
const MENU_TRIGGER_CLASS = cn(
  SIDEBAR_CONTROL_BUTTON_CLASS,
  "max-md:pointer-coarse:opacity-50 max-md:pointer-coarse:data-[state=open]:opacity-100",
);

function TrailingStatusBadge(props: {
  isFlagged: boolean;
  splitMiniMap: MiniMapSlot[] | null;
  splitAriaLabel: string;
  splitWorking: boolean;
  indicatorState: ThreadRowTrailingSlotProps["indicatorState"];
  hideIdleDraftLabel: boolean;
  computerUseActive: boolean;
  lastSenderThreadId: string | null | undefined;
  pluginRowStatus: ThreadRowTrailingSlotProps["pluginRowStatus"];
}) {
  if (props.isFlagged) return null;

  if (props.splitMiniMap) {
    return (
      <span
        data-sidebar-thread-trailing-indicator=""
        className={cn(
          SIDEBAR_ROW_GLYPH_SLOT_CLASS,
          COARSE_POINTER_GLYPH_BOX_CLASS,
        )}
      >
        <SplitPaneMiniMap
          slots={props.splitMiniMap}
          label={props.splitAriaLabel}
          isWorking={props.splitWorking}
        />
      </span>
    );
  }

  return (
    <ThreadTrailingIndicator
      {...props.indicatorState}
      hideIdleDraftLabel={props.hideIdleDraftLabel}
      isComputerUseActive={props.computerUseActive}
      lastSenderThreadId={props.lastSenderThreadId}
      pluginStatus={props.pluginRowStatus}
    />
  );
}

function TrailingActionOverlay(props: {
  thread: ThreadListEntry;
  openAttr: "true" | undefined;
  visible: boolean;
  hiddenByFlag: boolean;
  hiddenByReadOnly: boolean;
  onOpenInSplit: (() => void) | undefined;
  onDropdownOpenChange: (open: boolean) => void;
}) {
  const overlayClass = cn(
    SIDEBAR_HOVER_ACTIONS_CLASS,
    "absolute inset-y-0 right-0 z-10 flex items-center justify-end",
    props.hiddenByFlag && "hidden max-md:pointer-coarse:flex",
    props.hiddenByReadOnly && "hidden max-md:pointer-coarse:hidden",
  );

  return (
    <div
      data-sidebar-hover-actions-open={props.openAttr}
      data-sidebar-hover-actions-mobile={
        SIDEBAR_HOVER_ACTIONS_MOBILE_ALWAYS_VALUE
      }
      className={overlayClass}
    >
      {props.visible ? (
        <SidebarRowControls
          primaryAction={
            <ThreadArchiveQuickAction
              thread={props.thread}
              className={ARCHIVE_BUTTON_CLASS}
            />
          }
        >
          <ThreadActionsMenu
            thread={props.thread}
            triggerClassName={MENU_TRIGGER_CLASS}
            onOpenInSplit={props.onOpenInSplit}
            onOpenChange={props.onDropdownOpenChange}
          />
        </SidebarRowControls>
      ) : null}
    </div>
  );
}

export function ThreadRowTrailingSlot(props: ThreadRowTrailingSlotProps) {
  const openAttr = props.anyMenuOpen ? ("true" as const) : undefined;
  // Opens the thread, where the card waits. Desktop rows hide the hover buttons, so the chip never moves.
  const flagChip =
    props.isFlagged && !props.shortcut ? (
      <span
        aria-hidden
        className={cn(
          "pointer-events-none -mr-6 max-md:pointer-coarse:mr-0",
          SIDEBAR_NEEDS_YOU_CHIP_CLASS,
          props.waiting?.textClass,
          props.waiting?.chipClass,
        )}
      >
        {props.waiting ? props.waiting.action : "Needs you"}
      </span>
    ) : null;

  return (
    <span className="flex shrink-0 items-center gap-0.5">
      {flagChip}
      {props.shortcut ? (
        <AppCommandShortcutPill shortcut={props.shortcut} />
      ) : (
        <span
          className={cn(
            "flex shrink-0 items-center justify-end max-md:pointer-coarse:pointer-events-none",
            COARSE_POINTER_COMPACT_ROW_HEIGHT_CLASS,
          )}
        >
          <span
            className={cn(
              "relative shrink-0",
              COARSE_POINTER_ROW_ACTION_SIZE_CLASS,
            )}
          >
            <span
              data-sidebar-hover-actions-open={openAttr}
              className={cn(
                SIDEBAR_HOVER_ACTIONS_FADE_CLASS,
                // Coarse phones: status sits left of the always-visible menu.
                "absolute inset-0 flex items-center justify-center max-md:pointer-coarse:-translate-x-full",
              )}
            >
              <TrailingStatusBadge
                isFlagged={props.isFlagged}
                splitMiniMap={props.splitMiniMap}
                splitAriaLabel={props.splitAriaLabel}
                splitWorking={props.splitWorking}
                indicatorState={props.indicatorState}
                hideIdleDraftLabel={props.hideIdleDraftLabel}
                computerUseActive={props.computerUseActive}
                lastSenderThreadId={props.lastSenderThreadId}
                pluginRowStatus={props.pluginRowStatus}
              />
            </span>
            <TrailingActionOverlay
              thread={props.thread}
              openAttr={openAttr}
              visible={props.shouldRenderHoverControls}
              hiddenByFlag={props.isFlagged}
              hiddenByReadOnly={props.isMacOffReadOnly}
              onOpenInSplit={
                props.canOpenInSplit ? props.onOpenInSplit : undefined
              }
              onDropdownOpenChange={props.onDropdownOpenChange}
            />
          </span>
        </span>
      )}
    </span>
  );
}
