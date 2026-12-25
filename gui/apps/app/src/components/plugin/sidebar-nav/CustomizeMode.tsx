import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from "react";
import { DndContext, type DragEndEvent } from "@dnd-kit/core";
import { Button } from "@cloudroom/shared-ui/button";
import { Checkbox } from "@cloudroom/shared-ui/checkbox";
import { CHROME_SECTION_LABEL_CLASS } from "@cloudroom/shared-ui/chrome-style-tokens";
import {
  COARSE_POINTER_COMPACT_ROW_HEIGHT_CLASS,
  COARSE_POINTER_ICON_SIZE_CLASS,
  COARSE_POINTER_ROW_ACTION_SIZE_CLASS,
} from "@cloudroom/shared-ui/coarse-pointer-sizing";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  useSidebarSortable,
  type SidebarSortableDragBindings,
} from "@/components/sidebar/sortableMotion";
import { useSidebarReorderDnd } from "@/components/sidebar/useSidebarReorderDnd";
import { SortableContext, verticalListSortingStrategy } from "@/lib/sortable";
import { PluginIcon } from "../PluginIcon";
import { getPluginNavPanelKey } from "../pluginNavSidebarOrder";
import {
  isPluginNavRow,
  type SidebarNavActivationModifiers,
  type SidebarNavRow,
} from "./types";

function DragHandleButton({
  bindings,
  rowKey,
  title,
}: {
  bindings: SidebarSortableDragBindings;
  rowKey: string;
  title: string;
}) {
  return (
    <button
      aria-label={`Reorder ${title}`}
      className={cn(
        "flex size-6 shrink-0 cursor-grab touch-none items-center justify-center rounded-sm text-subtle-foreground/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring active:cursor-grabbing",
        COARSE_POINTER_ROW_ACTION_SIZE_CLASS,
        "hover:text-sidebar-foreground focus-visible:text-sidebar-foreground",
      )}
      data-plugin-nav-customize-drag-handle={rowKey}
      onClick={(event) => event.stopPropagation()}
      ref={bindings.setActivatorNodeRef}
      type="button"
      {...bindings.attributes}
      {...bindings.listeners}
    >
      <Icon
        className={COARSE_POINTER_ICON_SIZE_CLASS}
        name="DragDropVertical"
      />
    </button>
  );
}

function RowVisibilityToggle({
  checked,
  onToggle,
  rowKey,
  title,
}: {
  checked: boolean;
  onToggle: (visible: boolean) => void;
  rowKey: string;
  title: string;
}) {
  const checkboxId = useId();
  return (
    <label
      className={cn(
        COARSE_POINTER_ROW_ACTION_SIZE_CLASS,
        "flex shrink-0 cursor-pointer items-center justify-center",
      )}
      htmlFor={checkboxId}
      onClick={(event) => event.stopPropagation()}
    >
      <Checkbox
        aria-label={`Show ${title} in sidebar`}
        checked={checked}
        data-plugin-nav-customize-checkbox={rowKey}
        id={checkboxId}
        onCheckedChange={(value) => onToggle(value === true)}
      />
    </label>
  );
}

function CustomizeHeader({
  buttonRef,
  onDone,
  variant,
}: {
  buttonRef: RefObject<HTMLButtonElement | null>;
  onDone: () => void;
  variant: "compact" | "card";
}) {
  if (variant === "compact") {
    return (
      <div className="flex shrink-0 items-center gap-1">
        <Button
          aria-label="Back to sidebar"
          className={cn(
            COARSE_POINTER_ROW_ACTION_SIZE_CLASS,
            "shrink-0 text-muted-foreground ring-sidebar-ring hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:ring-2",
          )}
          onClick={onDone}
          ref={buttonRef}
          size="icon"
          type="button"
          variant="ghost"
        >
          <Icon aria-hidden="true" name="ChevronLeft" />
        </Button>
        <div className={cn("min-w-0 flex-1 px-1", CHROME_SECTION_LABEL_CLASS)}>
          Customize sidebar
        </div>
      </div>
    );
  }

  return (
    <div className="flex items-center gap-1 pb-1">
      <div
        className={cn("min-w-0 flex-1 px-2 py-1", CHROME_SECTION_LABEL_CLASS)}
      >
        Customize sidebar
      </div>
      <Button
        className="h-6 shrink-0 px-2 text-xs text-sidebar-foreground ring-sidebar-ring hover:bg-sidebar-accent focus-visible:ring-2"
        onClick={onDone}
        ref={buttonRef}
        size="sm"
        type="button"
        variant="ghost"
      >
        Done
      </Button>
    </div>
  );
}

function SortableCustomizeItem({
  checked,
  onActivate,
  onToggleVisible,
  reorderDisabled,
  row,
}: {
  checked: boolean;
  onActivate: (event: ReactMouseEvent<HTMLButtonElement>) => void;
  onToggleVisible: (visible: boolean) => void;
  reorderDisabled: boolean;
  row: SidebarNavRow;
}) {
  const rowKey = getPluginNavPanelKey(row);
  const sortable = useSidebarSortable({
    disabled: reorderDisabled,
    id: rowKey,
  });

  return (
    <div
      className={cn(
        "group flex min-h-7 items-center rounded-md px-1 text-xs",
        COARSE_POINTER_COMPACT_ROW_HEIGHT_CLASS,
        "text-sidebar-foreground hover:bg-sidebar-accent focus-within:bg-sidebar-accent",
      )}
      data-plugin-nav-customize-item={rowKey}
      ref={sortable.setNodeRef}
      role="listitem"
      style={sortable.style}
    >
      <DragHandleButton
        bindings={sortable.dragBindings}
        rowKey={rowKey}
        title={row.title}
      />
      <button
        className={cn(
          "flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-sm px-1 text-left outline-none disabled:cursor-default disabled:opacity-50",
          COARSE_POINTER_COMPACT_ROW_HEIGHT_CLASS,
        )}
        data-sidebar-navigation-customize-launch={rowKey}
        disabled={!isPluginNavRow(row) && row.disabled}
        onClick={onActivate}
        type="button"
      >
        <span className="flex size-4 shrink-0 items-center justify-center">
          {isPluginNavRow(row) ? (
            <PluginIcon icon={row.chrome.icon} pluginId={row.chrome.pluginId} />
          ) : (
            row.icon
          )}
        </span>
        <span className="min-w-0 flex-1 truncate">{row.title}</span>
      </button>
      <RowVisibilityToggle
        checked={checked}
        onToggle={onToggleVisible}
        rowKey={rowKey}
        title={row.title}
      />
    </div>
  );
}

export function SidebarNavCustomizePanel({
  variant,
  rows,
  visibleKeys,
  onActivate,
  onDone,
  onExit,
  onDragEnd,
  onVisibleChange,
}: {
  variant: "compact" | "card";
  rows: readonly SidebarNavRow[];
  visibleKeys: readonly string[];
  onActivate: (
    row: SidebarNavRow,
    modifiers: SidebarNavActivationModifiers,
  ) => void;
  onDone: () => void;
  onExit: () => void;
  onDragEnd: (activeKey: string, overKey: string) => void;
  onVisibleChange: (key: string, visible: boolean) => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const doneButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const focusTarget =
      variant === "compact"
        ? doneButtonRef.current
        : containerRef.current?.querySelector<HTMLElement>(
            "[data-sidebar-navigation-customize-launch]",
          );
    focusTarget?.focus();
  }, [variant]);

  const rowIds = useMemo(() => rows.map(getPluginNavPanelKey), [rows]);
  const visibleSet = useMemo(() => new Set(visibleKeys), [visibleKeys]);

  const handleDrop = useCallback(
    (event: DragEndEvent) => {
      const activeId = event.active.id;
      const overId = event.over?.id;
      if (typeof activeId === "string" && typeof overId === "string") {
        onDragEnd(activeId, overId);
      }
    },
    [onDragEnd],
  );

  const { dndContextProps, onClickCapture } = useSidebarReorderDnd({
    onDragEnd: handleDrop,
  });

  const handleCardKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (variant !== "card" || event.key !== "Escape") return;
    event.preventDefault();
    onDone();
  };

  const sortableList = (
    <div
      aria-label="Sidebar navigation"
      className="space-y-0.5"
      onClickCapture={onClickCapture}
      role="list"
    >
      <DndContext {...dndContextProps}>
        <SortableContext items={rowIds} strategy={verticalListSortingStrategy}>
          {rows.map((row) => {
            const key = getPluginNavPanelKey(row);
            return (
              <SortableCustomizeItem
                checked={visibleSet.has(key)}
                key={key}
                onActivate={(event) => {
                  onActivate(row, event);
                  onExit();
                }}
                onToggleVisible={(visible) => onVisibleChange(key, visible)}
                reorderDisabled={rows.length < 2}
                row={row}
              />
            );
          })}
        </SortableContext>
      </DndContext>
    </div>
  );

  return (
    <div
      className={
        variant === "compact"
          ? "flex min-h-0 flex-1 flex-col"
          : "rounded-lg border border-sidebar-border/40 bg-sidebar-accent/40 p-1"
      }
      data-testid="sidebar-navigation-customize-inline"
      onKeyDown={handleCardKeyDown}
      ref={containerRef}
    >
      <CustomizeHeader
        buttonRef={doneButtonRef}
        onDone={onDone}
        variant={variant}
      />
      {variant === "compact" ? (
        <div className="min-h-0 flex-1 overflow-y-auto pt-1">
          {sortableList}
        </div>
      ) : (
        sortableList
      )}
    </div>
  );
}
