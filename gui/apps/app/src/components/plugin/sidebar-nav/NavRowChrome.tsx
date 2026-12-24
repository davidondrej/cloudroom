import {
  Fragment,
  useRef,
  useState,
  type ComponentType,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEventHandler,
  type ReactNode,
} from "react";
import { useNavigate } from "react-router";
import { Button } from "@cloudroom/shared-ui/button";
import { COARSE_POINTER_ICON_SIZE_CLASS } from "@cloudroom/shared-ui/coarse-pointer-sizing";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@cloudroom/shared-ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@cloudroom/shared-ui/dropdown-menu";
import { useIsCompactViewport } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import { Icon, type IconName } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  usePaneContentSplitIndicator,
  type MiniMapSlot,
} from "@/components/sidebar/paneContentSplitIndicator";
import { PROJECT_LIST_ACTION_BUTTON_CLASS } from "@/components/sidebar/ProjectList";
import {
  SIDEBAR_CONTROL_STATE_CLASS,
  SIDEBAR_MORE_ACTION_TRIGGER_CLASS,
} from "@/components/sidebar/sidebarRowClasses";
import {
  useSidebarSortable,
  type SidebarSortableDragBindings,
} from "@/components/sidebar/sortableMotion";
import { SplitPaneMiniMap } from "@/components/sidebar/SplitPaneMiniMap";
import { usePaneContentSplitDrag } from "@/components/sidebar/usePaneContentSplitDrag";
import {
  SIDEBAR_HOVER_ACTIONS_CLASS,
  SIDEBAR_HOVER_ACTIONS_FADE_CLASS,
  SIDEBAR_HOVER_ACTIONS_MOBILE_ALWAYS_VALUE,
  SIDEBAR_HOVER_ACTIONS_ROW_CLASS,
} from "@/components/ui/sidebar-hover-actions";
import type { PluginNavPanelSlot } from "@/lib/plugins/slots";
import {
  getPluginConfigurationRoutePath,
  getPluginPanelRoutePath,
} from "@cloudroom/client-core";
import { PluginIcon } from "../PluginIcon";
import { PluginSlotMount } from "../PluginSlotMount";
import { getPluginNavPanelKey } from "../pluginNavSidebarOrder";
import { createPluginRemountKey } from "../plugin-runtime-helpers";
import {
  isPluginNavRow,
  MORE_MENU_TRIGGER_TEST_ID,
  type BuiltInSidebarNavEntry,
  type PluginSidebarNavRow,
  type SidebarNavActivationModifiers,
  type SidebarNavRow,
} from "./types";

type RowMenuVariant = "context" | "dropdown";

interface RowMenuActionSpec {
  id: string;
  icon: IconName;
  label: string;
  disabled?: boolean;
  dividerBefore?: boolean;
  onSelect: () => void;
}

function buildRowMenuSpecs({
  disablePending,
  onDisable,
  onHide,
  onOpenDetails,
  onOpenInSplit,
}: {
  disablePending: boolean;
  onDisable?: () => void;
  onHide: () => void;
  onOpenDetails: () => void;
  onOpenInSplit?: () => void;
}): RowMenuActionSpec[] {
  const specs: RowMenuActionSpec[] = [];
  if (onOpenInSplit) {
    specs.push({
      icon: "Columns2",
      id: "split",
      label: "Open in split",
      onSelect: onOpenInSplit,
    });
  }
  specs.push(
    {
      icon: "Info",
      id: "details",
      label: "View details",
      onSelect: onOpenDetails,
    },
    {
      icon: "EyeOff",
      id: "hide",
      label: "Hide from sidebar",
      onSelect: onHide,
    },
  );
  if (onDisable) {
    specs.push({
      disabled: disablePending,
      dividerBefore: true,
      icon: "Unavailable",
      id: "disable",
      label: "Disable",
      onSelect: onDisable,
    });
  }
  return specs;
}

function RowMenuList({
  variant,
  specs,
}: {
  variant: RowMenuVariant;
  specs: readonly RowMenuActionSpec[];
}) {
  const Item = variant === "context" ? ContextMenuItem : DropdownMenuItem;
  const Separator =
    variant === "context" ? ContextMenuSeparator : DropdownMenuSeparator;

  return (
    <>
      {specs.map((spec) => (
        <Fragment key={spec.id}>
          {spec.dividerBefore ? <Separator /> : null}
          <Item disabled={spec.disabled} onSelect={spec.onSelect}>
            <Icon aria-hidden="true" name={spec.icon} />
            {spec.label}
          </Item>
        </Fragment>
      ))}
    </>
  );
}

function renderSidebarRowExtension(
  panel: PluginNavPanelSlot | null,
  slotKind: "navPanelSidebarAccessory" | "navPanelSidebarLabel",
  Component: ComponentType | undefined,
): ReactNode {
  if (panel === null || Component === undefined) return null;
  return (
    <PluginSlotMount
      crashFallback={<></>}
      key={createPluginRemountKey(panel)}
      pluginId={panel.pluginId}
      slotId={panel.id}
      slotKind={slotKind}
    >
      <Component />
    </PluginSlotMount>
  );
}

function RowHoverOptionsMenu({
  menuOpen,
  onMenuOpenChange,
  specs,
  title,
}: {
  menuOpen: boolean;
  onMenuOpenChange: (open: boolean) => void;
  specs: readonly RowMenuActionSpec[];
  title: string;
}) {
  return (
    <div
      className={cn(
        SIDEBAR_HOVER_ACTIONS_CLASS,
        "absolute inset-y-0 right-0 flex items-center",
      )}
      data-sidebar-hover-actions-mobile={
        SIDEBAR_HOVER_ACTIONS_MOBILE_ALWAYS_VALUE
      }
      data-sidebar-hover-actions-open={menuOpen ? "true" : undefined}
    >
      <DropdownMenu onOpenChange={onMenuOpenChange}>
        <DropdownMenuTrigger asChild>
          <Button
            aria-label={`${title} panel options`}
            className={cn(
              "rounded-md p-0",
              SIDEBAR_MORE_ACTION_TRIGGER_CLASS,
              SIDEBAR_CONTROL_STATE_CLASS,
            )}
            size="icon"
            type="button"
            variant="ghost"
          >
            <Icon
              className={COARSE_POINTER_ICON_SIZE_CLASS}
              name="MoreHorizontal"
            />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <RowMenuList specs={specs} variant="dropdown" />
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

function RowPrimaryButton({
  accessoryPresent,
  dragBindings,
  icon,
  isActive,
  label,
  loading,
  onPointerDown,
  onSelect,
  splitMiniMap,
  title,
}: {
  accessoryPresent: boolean;
  dragBindings?: SidebarSortableDragBindings;
  icon: ReactNode;
  isActive: boolean;
  label?: ReactNode;
  loading: boolean;
  onPointerDown?: PointerEventHandler<HTMLElement>;
  onSelect: (event: ReactMouseEvent<HTMLButtonElement>) => void;
  splitMiniMap: MiniMapSlot[] | null;
  title: string;
}) {
  const { onKeyDown: _skipKey, ...pointerDragListeners } =
    dragBindings?.listeners ?? {};

  return (
    <Button
      aria-busy={loading || undefined}
      aria-current={isActive ? "page" : undefined}
      className={cn(
        PROJECT_LIST_ACTION_BUTTON_CLASS,
        "w-full pr-7",
        accessoryPresent && "pr-18",
        isActive && "bg-sidebar-accent text-sidebar-foreground",
        loading &&
          "text-sidebar-foreground/55 dark:text-sidebar-foreground/55 [&_[data-icon-root]]:opacity-60",
      )}
      ref={dragBindings?.setActivatorNodeRef}
      size="sm"
      type="button"
      variant="ghost"
      {...dragBindings?.attributes}
      {...pointerDragListeners}
      onClick={onSelect}
      onPointerDown={onPointerDown}
    >
      {icon}
      <span className="flex min-w-0 flex-1 items-center gap-1.5 text-left">
        <span className="min-w-0 truncate">{title}</span>
        {label}
        {splitMiniMap ? (
          <SplitPaneMiniMap
            label={`${title} — open in split`}
            slots={splitMiniMap}
          />
        ) : null}
      </span>
    </Button>
  );
}

function PluginNavRowShell({
  rowKey,
  loading = false,
  title,
  icon,
  isActive,
  onSelect,
  onPointerDown,
  menuSpecs,
  splitMiniMap = null,
  accessory,
  label,
  dragBindings,
  rowRef,
  rowStyle,
}: {
  rowKey: string;
  loading?: boolean;
  title: string;
  icon: ReactNode;
  isActive: boolean;
  onSelect: (event: ReactMouseEvent<HTMLButtonElement>) => void;
  onPointerDown?: PointerEventHandler<HTMLElement>;
  menuSpecs: readonly RowMenuActionSpec[];
  splitMiniMap?: MiniMapSlot[] | null;
  accessory?: ReactNode;
  label?: ReactNode;
  dragBindings?: SidebarSortableDragBindings;
  rowRef?: (element: HTMLElement | null) => void;
  rowStyle?: CSSProperties;
}) {
  const [menuOpen, setMenuOpen] = useState(false);

  return (
    <ContextMenu onOpenChange={setMenuOpen}>
      <ContextMenuTrigger asChild>
        <div
          className={cn(
            SIDEBAR_HOVER_ACTIONS_ROW_CLASS,
            "relative",
            !loading &&
              "motion-safe:animate-in motion-safe:fade-in motion-safe:duration-200",
          )}
          data-sidebar-navigation-item={rowKey}
          ref={rowRef}
          style={rowStyle}
        >
          <RowPrimaryButton
            accessoryPresent={Boolean(accessory)}
            dragBindings={dragBindings}
            icon={icon}
            isActive={isActive}
            label={label}
            loading={loading}
            onPointerDown={onPointerDown}
            onSelect={onSelect}
            splitMiniMap={splitMiniMap}
            title={title}
          />
          {accessory ? (
            <span
              className={cn(
                SIDEBAR_HOVER_ACTIONS_FADE_CLASS,
                "pointer-events-none absolute right-1 top-1/2 block min-w-5 max-h-5 max-w-16 -translate-y-1/2 overflow-hidden text-xs text-ellipsis whitespace-nowrap text-center leading-5",
              )}
              data-plugin-nav-sidebar-accessory=""
              data-sidebar-hover-actions-open={menuOpen ? "true" : undefined}
            >
              {accessory}
            </span>
          ) : null}
          <RowHoverOptionsMenu
            menuOpen={menuOpen}
            onMenuOpenChange={setMenuOpen}
            specs={menuSpecs}
            title={title}
          />
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent aria-label={`${title} panel options`}>
        <RowMenuList specs={menuSpecs} variant="context" />
      </ContextMenuContent>
    </ContextMenu>
  );
}

export function BuiltInNavRow({
  row,
  onHide,
  onCustomize,
}: {
  row: BuiltInSidebarNavEntry;
  onHide: (key: string) => void;
  onCustomize: () => void;
}) {
  const key = getPluginNavPanelKey(row);
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div data-sidebar-navigation-item={key}>{row.content}</div>
      </ContextMenuTrigger>
      <ContextMenuContent aria-label={`${row.title} options`}>
        <ContextMenuItem onSelect={() => onHide(key)}>
          <Icon aria-hidden="true" name="EyeOff" />
          Hide from sidebar
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem onSelect={onCustomize}>
          <Icon aria-hidden="true" name="FilterHorizontal" />
          Customize sidebar
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

export function SidebarMoreOverflowRow({
  hiddenRows,
  onActivate,
  onCustomize,
}: {
  hiddenRows: readonly SidebarNavRow[];
  onActivate: (
    row: SidebarNavRow,
    modifiers: SidebarNavActivationModifiers,
  ) => void;
  onCustomize: () => void;
}) {
  const [open, setOpen] = useState(false);
  const modifiersRef = useRef<SidebarNavActivationModifiers>({
    ctrlKey: false,
    metaKey: false,
  });

  const consumeModifiers = (): SidebarNavActivationModifiers => {
    const captured = modifiersRef.current;
    modifiersRef.current = { ctrlKey: false, metaKey: false };
    return captured;
  };

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div data-testid="sidebar-navigation-more-row">
          <DropdownMenu onOpenChange={setOpen} open={open}>
            <DropdownMenuTrigger asChild>
              <Button
                aria-label="More sidebar navigation"
                className={cn(
                  PROJECT_LIST_ACTION_BUTTON_CLASS,
                  "w-full text-muted-foreground hover:text-sidebar-foreground focus-visible:text-sidebar-foreground data-[state=open]:text-sidebar-foreground",
                  open && "bg-sidebar-accent",
                )}
                data-testid={MORE_MENU_TRIGGER_TEST_ID}
                size="sm"
                type="button"
                variant="ghost"
              >
                <Icon aria-hidden="true" name="MoreHorizontal" />
                <span className="min-w-0 truncate text-left">More</span>
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="start"
              mobileTitle="More"
              side="right"
              sideOffset={8}
            >
              {hiddenRows.map((row) => {
                const key = getPluginNavPanelKey(row);
                return (
                  <DropdownMenuItem
                    data-sidebar-navigation-more-item={key}
                    disabled={!isPluginNavRow(row) && row.disabled}
                    key={key}
                    onClick={(event) => {
                      modifiersRef.current = {
                        ctrlKey: event.ctrlKey,
                        metaKey: event.metaKey,
                      };
                    }}
                    onSelect={() => onActivate(row, consumeModifiers())}
                  >
                    <span className="flex size-4 shrink-0 items-center justify-center">
                      {isPluginNavRow(row) ? (
                        <PluginIcon
                          icon={row.chrome.icon}
                          pluginId={row.chrome.pluginId}
                        />
                      ) : (
                        row.icon
                      )}
                    </span>
                    <span className="min-w-0 flex-1 truncate">{row.title}</span>
                  </DropdownMenuItem>
                );
              })}
              <DropdownMenuSeparator />
              <DropdownMenuItem
                data-testid="sidebar-navigation-customize-trigger"
                onSelect={onCustomize}
              >
                <Icon aria-hidden="true" name="FilterHorizontal" />
                Customize sidebar
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent aria-label="More sidebar navigation options">
        <ContextMenuItem onSelect={onCustomize}>
          <Icon aria-hidden="true" name="FilterHorizontal" />
          Customize sidebar
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

export interface PluginNavRowProps {
  row: PluginSidebarNavRow;
  pathname: string;
  onNavigate?: () => void;
  splitEnabled: boolean;
  disablePending: boolean;
  alwaysEnabledPluginIds: ReadonlySet<string>;
  onHide: (key: string) => void;
  onDisable: (row: PluginSidebarNavRow) => void;
  reorderDisabled: boolean;
}

export function SortablePluginNavRow({
  row,
  pathname,
  onNavigate,
  splitEnabled,
  disablePending,
  alwaysEnabledPluginIds,
  onHide,
  onDisable,
  reorderDisabled,
}: PluginNavRowProps) {
  const { chrome, panel } = row;
  const rowKey = getPluginNavPanelKey(row);
  const navigate = useNavigate();
  const compact = useIsCompactViewport();
  const sortable = useSidebarSortable({
    disabled: reorderDisabled,
    id: rowKey,
  });

  const routePath = getPluginPanelRoutePath({
    path: chrome.path,
    pluginId: chrome.pluginId,
  });
  const splitTarget = {
    kind: "plugin-panel",
    panelPath: chrome.path,
    pluginId: chrome.pluginId,
    subPath: "",
  } as const;

  const { onPointerDown, openInSplit } = usePaneContentSplitDrag({
    content: splitTarget,
    enabled: splitEnabled,
    label: chrome.title,
  });
  const splitIndicator = usePaneContentSplitIndicator(
    splitTarget,
    splitEnabled,
  );

  const menuSpecs = buildRowMenuSpecs({
    disablePending,
    onDisable: alwaysEnabledPluginIds.has(chrome.pluginId)
      ? undefined
      : () => onDisable(row),
    onHide: () => onHide(rowKey),
    onOpenDetails: () => {
      onNavigate?.();
      void navigate(
        getPluginConfigurationRoutePath({ pluginId: chrome.pluginId }),
      );
    },
    onOpenInSplit: splitEnabled && !compact ? openInSplit : undefined,
  });

  const accessoryNode = compact
    ? null
    : renderSidebarRowExtension(
        panel,
        "navPanelSidebarAccessory",
        panel?.experimental_sidebarAccessory,
      );
  const labelNode = renderSidebarRowExtension(
    panel,
    "navPanelSidebarLabel",
    panel?.experimental_sidebarLabel,
  );

  return (
    <PluginNavRowShell
      accessory={accessoryNode}
      dragBindings={sortable.dragBindings}
      icon={<PluginIcon icon={chrome.icon} pluginId={chrome.pluginId} />}
      isActive={pathname === routePath || pathname.startsWith(`${routePath}/`)}
      label={labelNode}
      loading={panel === null}
      menuSpecs={menuSpecs}
      onPointerDown={onPointerDown}
      onSelect={(event) => {
        onNavigate?.();
        if (event.metaKey || event.ctrlKey) {
          openInSplit();
          return;
        }
        void navigate(routePath);
      }}
      rowKey={rowKey}
      rowRef={sortable.setNodeRef}
      rowStyle={sortable.style}
      splitMiniMap={splitIndicator.miniMap}
      title={chrome.title}
    />
  );
}
