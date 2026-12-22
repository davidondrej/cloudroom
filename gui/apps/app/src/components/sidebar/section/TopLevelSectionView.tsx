import {
  NO_COLLAPSED_CHILD_ACTIVITY,
  type CollapsedChildActivity,
} from "@cloudroom/client-core";
import { CHROME_SECTION_LABEL_CLASS } from "@cloudroom/shared-ui/chrome-style-tokens";
import { COARSE_POINTER_ROW_ACTION_SIZE_CLASS } from "@cloudroom/shared-ui/coarse-pointer-sizing";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { LIST_HOVER_TRANSITION } from "@cloudroom/shared-ui/motion";
import {
  useCallback,
  type CSSProperties,
  type MouseEvent,
  type MouseEventHandler,
  type ReactNode,
} from "react";
import {
  SidebarStickyGroup,
  SidebarStickyTier,
} from "@/components/ui/sidebar.js";
import {
  SIDEBAR_HOVER_ACTIONS_CLASS,
  SIDEBAR_HOVER_ACTIONS_FADE_CLASS,
  SIDEBAR_HOVER_ACTIONS_GAP_CLASS,
  SIDEBAR_HOVER_ACTIONS_MOBILE_ALWAYS_VALUE,
  SIDEBAR_HOVER_ACTIONS_ROW_CLASS,
} from "@/components/ui/sidebar-hover-actions.js";
import type { ConsumeDragClickSuppression } from "@/components/ui/use-drag-click-suppression";
import { usePluginThreadRowStatusForThreads } from "@/lib/plugin-thread-row-status";
import {
  useThreadGroupSplitIndicator,
  type MiniMapSlot,
  type ThreadSplitIndicatorTarget,
} from "../paneContentSplitIndicator";
import {
  SIDEBAR_CONTROL_STATE_CLASS,
  SIDEBAR_GROUP_TEXT_CLASS,
  SIDEBAR_STANDARD_ROW_PADDING_CLASS,
} from "../sidebarRowClasses";
import {
  encodeSidebarWindowedNavigationEntries,
  SIDEBAR_COLLAPSED_NAV_ATTRIBUTE,
  type SidebarWindowedNavigationEntry,
} from "../sidebarThreadShortcuts";
import type { SidebarSortableDragBindings } from "../sortableMotion";
import { SplitPaneMiniMap } from "../SplitPaneMiniMap";
import { CollapsedThreadStatusGlyph } from "../ThreadRow";

const NO_TARGETS: readonly ThreadSplitIndicatorTarget[] = [];

const SECTION_HEADER_BASE_CLASS = cn(
  SIDEBAR_HOVER_ACTIONS_ROW_CLASS,
  CHROME_SECTION_LABEL_CLASS,
  SIDEBAR_GROUP_TEXT_CLASS,
  SIDEBAR_STANDARD_ROW_PADDING_CLASS,
  "rounded-md pr-0 transition-colors",
);

const DRAG_GRIP_CLASS = cn(
  SIDEBAR_HOVER_ACTIONS_CLASS,
  "absolute right-full top-1/2 mr-0.5 inline-flex -translate-y-1/2 text-subtle-foreground pointer-coarse:hidden",
);

const TRAILING_BAR_CLASS = cn(
  "relative z-20 inline-flex h-7 shrink-0 items-center max-md:pointer-coarse:h-9",
  SIDEBAR_HOVER_ACTIONS_GAP_CLASS,
);

export interface SectionCollapseControl {
  isCollapsed: boolean;
  onToggleCollapsed: () => void;
}

export interface TopLevelSidebarSectionProps {
  label: string;
  children: ReactNode;
  childrenInset?: boolean;
  showChildrenWhenCollapsed?: boolean;
  sectionId?: string;
  status?: ReactNode;
  actions?: ReactNode;
  actionsAlwaysVisible?: boolean;
  actionsMobileAlways?: boolean;
  actionsOpen?: boolean;
  collapseControl?: SectionCollapseControl;
  collapsedActivity?: CollapsedChildActivity;
  collapsedThreads?: readonly ThreadSplitIndicatorTarget[];
  /** Threads Cmd+1–9 still reaches while this section is collapsed, in order. */
  collapsedNavigation?: readonly SidebarWindowedNavigationEntry[];
  dragBindings?: SidebarSortableDragBindings;
  sectionRef?: (element: HTMLDivElement | null) => void;
  sectionStyle?: CSSProperties;
  consumeClickSuppression?: ConsumeDragClickSuppression;
  isDropTargetActive?: boolean;
}

function haltPropagation(event: { stopPropagation: () => void }): void {
  event.stopPropagation();
}

function SectionDisclosureToggle({
  label,
  control,
}: {
  label: string;
  control: SectionCollapseControl;
}) {
  const { isCollapsed, onToggleCollapsed } = control;
  const ariaLabel = `${isCollapsed ? "Expand" : "Collapse"} ${label} section`;

  return (
    <button
      type="button"
      aria-expanded={!isCollapsed}
      aria-label={ariaLabel}
      data-sidebar-hover-actions-mobile={
        SIDEBAR_HOVER_ACTIONS_MOBILE_ALWAYS_VALUE
      }
      className={cn(
        !isCollapsed && SIDEBAR_HOVER_ACTIONS_CLASS,
        "relative z-20 inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md outline-none ring-sidebar-ring focus-visible:ring-2",
        SIDEBAR_CONTROL_STATE_CLASS,
        LIST_HOVER_TRANSITION,
      )}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onToggleCollapsed();
      }}
      onPointerDown={haltPropagation}
      onKeyDown={haltPropagation}
    >
      <Icon
        name="ChevronRight"
        aria-hidden="true"
        className={cn(
          "size-3 transition-transform duration-150",
          !isCollapsed && "rotate-90",
        )}
      />
    </button>
  );
}

function SectionCollapsedStatus({
  label,
  hasActions,
  actionsOpen,
  miniMap,
  activity,
  pluginStatus,
}: {
  label: string;
  hasActions: boolean;
  actionsOpen: boolean;
  miniMap: MiniMapSlot[] | null;
  activity: CollapsedChildActivity | undefined;
  pluginStatus: ReturnType<typeof usePluginThreadRowStatusForThreads>;
}) {
  let glyph: ReactNode = null;
  if (miniMap) {
    glyph = (
      <SplitPaneMiniMap
        slots={miniMap}
        label={`${label} — contains a thread open in split`}
        isWorking={activity?.working || pluginStatus?.tone === "running"}
      />
    );
  } else if (activity || pluginStatus) {
    glyph = (
      <CollapsedThreadStatusGlyph
        activity={activity ?? NO_COLLAPSED_CHILD_ACTIVITY}
        pluginStatus={pluginStatus}
      />
    );
  }

  return (
    <span
      data-sidebar-collapsed-activity-edge=""
      data-sidebar-hover-actions-open={actionsOpen ? "true" : undefined}
      className={cn(
        "pointer-events-none absolute right-0 top-1/2 z-20 inline-flex -translate-y-1/2 items-center justify-center text-subtle-foreground max-md:static max-md:shrink-0 max-md:translate-y-0",
        COARSE_POINTER_ROW_ACTION_SIZE_CLASS,
        hasActions && SIDEBAR_HOVER_ACTIONS_FADE_CLASS,
      )}
    >
      {glyph}
    </span>
  );
}

function SectionTrailingBar(props: {
  label: string;
  collapsed: boolean;
  status: ReactNode;
  actions: ReactNode;
  actionsAlwaysVisible: boolean;
  actionsMobileAlways: boolean;
  actionsOpen: boolean;
  showRollup: boolean;
  miniMap: MiniMapSlot[] | null;
  collapsedActivity: CollapsedChildActivity | undefined;
  pluginStatus: ReturnType<typeof usePluginThreadRowStatusForThreads>;
}) {
  const stopOnInteractive =
    props.status || props.actions
      ? (event: MouseEvent<HTMLSpanElement>) => event.stopPropagation()
      : undefined;

  return (
    <span
      data-sidebar-trailing-controls=""
      className={TRAILING_BAR_CLASS}
      onClick={stopOnInteractive}
    >
      {props.status}
      {props.showRollup ? (
        <SectionCollapsedStatus
          label={props.label}
          hasActions={Boolean(props.actions)}
          actionsOpen={props.actionsOpen}
          miniMap={props.miniMap}
          activity={props.collapsedActivity}
          pluginStatus={props.pluginStatus}
        />
      ) : null}
      {props.actions ? (
        <span
          data-sidebar-hover-actions-open={
            props.actionsOpen ? "true" : undefined
          }
          data-sidebar-hover-actions-mobile={
            props.actionsMobileAlways
              ? SIDEBAR_HOVER_ACTIONS_MOBILE_ALWAYS_VALUE
              : undefined
          }
          className={cn(
            "inline-flex shrink-0 items-center",
            SIDEBAR_HOVER_ACTIONS_GAP_CLASS,
            !props.actionsAlwaysVisible && SIDEBAR_HOVER_ACTIONS_CLASS,
            props.collapsed && "max-md:pointer-coarse:hidden",
          )}
        >
          {props.actions}
        </span>
      ) : null}
    </span>
  );
}

export function TopLevelSidebarSection({
  label,
  children,
  childrenInset = true,
  showChildrenWhenCollapsed = false,
  sectionId,
  status,
  actions,
  actionsAlwaysVisible = false,
  actionsMobileAlways = false,
  actionsOpen = false,
  collapseControl,
  collapsedActivity,
  collapsedThreads = NO_TARGETS,
  collapsedNavigation,
  dragBindings,
  sectionRef,
  sectionStyle,
  consumeClickSuppression,
  isDropTargetActive = false,
}: TopLevelSidebarSectionProps) {
  const collapsed = collapseControl?.isCollapsed === true;
  const splitIndicator = useThreadGroupSplitIndicator(
    collapsedThreads,
    collapsed,
  );
  const pluginStatus = usePluginThreadRowStatusForThreads(collapsedThreads);

  const canDrag = dragBindings !== undefined && !dragBindings.disabled;
  const showRollup =
    !status &&
    collapsed &&
    (splitIndicator.miniMap !== null ||
      collapsedActivity !== undefined ||
      pluginStatus !== null);

  const onClickCapture = useCallback<MouseEventHandler<HTMLDivElement>>(
    (event) => {
      if (consumeClickSuppression?.()) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    [consumeClickSuppression],
  );

  const extraAttrs =
    collapsed && collapsedNavigation && collapsedNavigation.length > 0
      ? {
          [SIDEBAR_COLLAPSED_NAV_ATTRIBUTE]:
            encodeSidebarWindowedNavigationEntries(collapsedNavigation),
        }
      : undefined;

  const shouldRenderTrailing = Boolean(status || actions || showRollup);
  const shouldRenderChildren =
    children != null && (!collapsed || showChildrenWhenCollapsed);

  return (
    <SidebarStickyGroup
      ref={sectionRef}
      style={sectionStyle}
      data-sidebar-section-id={sectionId}
      {...extraAttrs}
      className={cn(
        "group/sidebar-section min-w-0 rounded-md transition-colors",
        isDropTargetActive && "bg-sidebar-accent/60",
      )}
      onClickCapture={onClickCapture}
    >
      <SidebarStickyTier
        ref={dragBindings?.setActivatorNodeRef}
        tier="label"
        style={childrenInset ? undefined : { marginBottom: 0 }}
        className={cn(
          SECTION_HEADER_BASE_CLASS,
          canDrag && "select-none pointer-fine:cursor-grab",
        )}
        {...dragBindings?.attributes}
        {...(dragBindings?.listeners ?? {})}
      >
        <span className="relative z-10 flex min-w-0 flex-1 items-center gap-1 text-left">
          {canDrag ? (
            <span
              aria-hidden="true"
              data-sidebar-drag-grip=""
              className={DRAG_GRIP_CLASS}
            >
              <Icon name="DragDropVertical" className="size-3" />
            </span>
          ) : null}
          <span className="min-w-0 truncate" title={label}>
            {label}
          </span>
          {collapseControl ? (
            <SectionDisclosureToggle label={label} control={collapseControl} />
          ) : null}
        </span>

        {shouldRenderTrailing ? (
          <SectionTrailingBar
            label={label}
            collapsed={collapsed}
            status={status}
            actions={actions}
            actionsAlwaysVisible={actionsAlwaysVisible}
            actionsMobileAlways={actionsMobileAlways}
            actionsOpen={actionsOpen}
            showRollup={showRollup}
            miniMap={splitIndicator.miniMap}
            collapsedActivity={collapsedActivity}
            pluginStatus={pluginStatus}
          />
        ) : null}
      </SidebarStickyTier>

      {shouldRenderChildren ? (
        <div className={childrenInset ? "mt-1" : undefined}>{children}</div>
      ) : null}
    </SidebarStickyGroup>
  );
}
