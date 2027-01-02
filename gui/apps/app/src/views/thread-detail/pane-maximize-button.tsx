import { useRef, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Button } from "@cloudroom/shared-ui/button";
import { CHROME_SUBTLE_ICON_BUTTON_FOREGROUND_CLASS } from "@cloudroom/shared-ui/chrome-style-tokens";
import { DropdownMenuItem } from "@cloudroom/shared-ui/dropdown-menu";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { Popover, PopoverAnchor, PopoverContent } from "@cloudroom/shared-ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@cloudroom/shared-ui/tooltip";
import { useAppCommandShortcut } from "@/components/commands/AppCommandProvider";
import { HEADER_PANE_ACTION_ICON_BUTTON_CLASS } from "@/components/layout/AppPageHeader";
import { useHoverPopover } from "@/components/ui/hooks/use-hover-popover";
import { useBrowserDimmingOverlay } from "@/hooks/useBrowserDimmingModal";
import { getRoomDesktopInfo } from "@/lib/room-desktop";
import type { AppShortcutPresentation } from "@/lib/settings/shortcuts";
import type { SplitSide } from "@/lib/split/layout";
import { usePaneContext } from "./pane-context";

const MOVE_DIRECTIONS: ReadonlyArray<{ side: SplitSide; label: string; barClass: string }> = [
  { side: "left", label: "Move left", barClass: "inset-y-[3px] left-[3px] w-2.5" },
  { side: "right", label: "Move right", barClass: "inset-y-[3px] right-[3px] w-2.5" },
  { side: "top", label: "Move top", barClass: "inset-x-[3px] top-[3px] h-1.5" },
  { side: "bottom", label: "Move bottom", barClass: "inset-x-[3px] bottom-[3px] h-1.5" },
];

function PaneArrangementGlyph({ side, barClass }: { side: SplitSide; barClass: string }) {
  return (
    <span data-pane-arrangement-glyph={side} aria-hidden className="relative block h-5 w-8 rounded-[5px] border-2 border-current">
      <span className={cn("absolute rounded-[2px] bg-current", barClass)} />
    </span>
  );
}

export function resolvePaneArrangementLabel({ isDesktopApp, isFullScreen }: { isDesktopApp: boolean; isFullScreen: boolean }): string {
  if (isDesktopApp) return isFullScreen ? "Exit Full Screen" : "Full Screen";
  return isFullScreen ? "Restore split" : "Maximize pane";
}

export function PaneMaximizeButton() {
  const { isMaximized, onToggleMaximize, onMoveToSide } = usePaneContext();
  const shortcut = useAppCommandShortcut("pane.maximize.toggle");
  if (!onToggleMaximize) return null;
  return (
    <PaneArrangementButton
      isFullScreen={isMaximized}
      onMoveToSide={onMoveToSide}
      onToggleFullScreen={onToggleMaximize}
      shortcut={shortcut ?? undefined}
    />
  );
}

/** The button's choices as menu items, for an open file's menu. */
export function PaneArrangementMenuItems({
  label = resolvePaneArrangementLabel({ isDesktopApp: getRoomDesktopInfo() !== null, isFullScreen: false }),
  onMoveToSide,
  onToggleFullScreen,
}: {
  label?: string;
  onMoveToSide?: (side: SplitSide) => void;
  onToggleFullScreen: () => void;
}) {
  return (
    <>
      <DropdownMenuItem onSelect={onToggleFullScreen}>
        <Icon name="Maximize2" />
        {label}
      </DropdownMenuItem>
      {onMoveToSide && (
        <>
          <div className="px-2 pb-0.5 pt-1.5 text-2xs font-medium text-subtle-foreground">Move</div>
          <div className="grid grid-cols-4 gap-1" aria-label="Move pane" role="group">
            {MOVE_DIRECTIONS.map(({ side, label: moveLabel, barClass }) => (
              <Tooltip key={side}>
                <TooltipTrigger asChild>
                  <DropdownMenuItem aria-label={moveLabel} className="h-10 justify-center text-subtle-foreground" onSelect={() => onMoveToSide(side)}>
                    <PaneArrangementGlyph side={side} barClass={barClass} />
                  </DropdownMenuItem>
                </TooltipTrigger>
                <TooltipContent side="bottom">{moveLabel}</TooltipContent>
              </Tooltip>
            ))}
          </div>
        </>
      )}
    </>
  );
}

export function PaneArrangementButton({
  className,
  isFullScreen,
  onMoveToSide,
  onToggleFullScreen,
  shortcut,
}: {
  className?: string;
  isFullScreen: boolean;
  onMoveToSide?: (side: SplitSide) => void;
  onToggleFullScreen: () => void;
  shortcut?: AppShortcutPresentation;
}) {
  const hover = useHoverPopover({ openDelayMs: 400, closeDelayMs: 100 });
  const menuRef = useRef<HTMLDivElement>(null);
  const label = resolvePaneArrangementLabel({ isDesktopApp: getRoomDesktopInfo() !== null, isFullScreen });
  const accessibleLabel = shortcut ? `${label} (${shortcut.label})` : label;
  const menuOpen = !isFullScreen && hover.open;
  useBrowserDimmingOverlay(menuOpen);

  const onTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== "ArrowDown" || isFullScreen) return;
    event.preventDefault();
    hover.handleOpenChange(true);
    window.setTimeout(() => menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus(), 0);
  };

  const trigger = (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className={cn(HEADER_PANE_ACTION_ICON_BUTTON_CLASS, CHROME_SUBTLE_ICON_BUTTON_FOREGROUND_CLASS, className)}
      aria-label={accessibleLabel}
      aria-keyshortcuts={shortcut?.ariaKeyshortcuts}
      aria-pressed={isFullScreen}
      aria-haspopup={isFullScreen ? undefined : "menu"}
      aria-expanded={isFullScreen ? undefined : menuOpen}
      onKeyDown={onTriggerKeyDown}
      onClick={() => {
        hover.handleOpenChange(false);
        onToggleFullScreen();
      }}
      {...(isFullScreen ? {} : hover.triggerHoverProps)}
    >
      <Icon name={isFullScreen ? "Minimize2" : "Maximize2"} />
    </Button>
  );

  if (isFullScreen) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>{trigger}</TooltipTrigger>
        <TooltipContent side="bottom">
          <span>{label}</span>
          {shortcut ? ` (${shortcut.label})` : ""}
        </TooltipContent>
      </Tooltip>
    );
  }

  return (
    <Popover open={menuOpen} onOpenChange={hover.handleOpenChange}>
      <PopoverAnchor asChild>{trigger}</PopoverAnchor>
      <PopoverContent
        ref={menuRef}
        role="menu"
        aria-label="Pane arrangement"
        side="bottom"
        align="end"
        sideOffset={6}
        className="w-52 space-y-1 rounded-lg p-1.5"
        {...hover.contentHoverProps}
      >
        <button
          type="button"
          role="menuitem"
          className="flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs text-foreground outline-none transition-colors hover:bg-state-hover focus-visible:bg-state-hover [&>[data-icon-root]]:size-4 [&>[data-icon-root]]:shrink-0"
          onClick={() => {
            hover.handleOpenChange(false);
            onToggleFullScreen();
          }}
        >
          <Icon name="Maximize2" />
          <span className="flex-1">{label}</span>
          {shortcut && <span className="text-subtle-foreground">{shortcut.label}</span>}
        </button>
        {onMoveToSide && (
          <div className="border-t border-border-hairline pt-1.5">
            <div className="px-2 pb-0.5 text-2xs font-medium text-subtle-foreground">Move</div>
            <div className="grid grid-cols-4 gap-1" aria-label="Move pane">
              {MOVE_DIRECTIONS.map(({ side, label: moveLabel, barClass }) => (
                <Tooltip key={side}>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      role="menuitem"
                      aria-label={moveLabel}
                      className="flex h-11 cursor-pointer items-center justify-center rounded-md text-subtle-foreground outline-none transition-colors hover:bg-state-hover hover:text-foreground focus-visible:bg-state-hover focus-visible:text-foreground"
                      onClick={() => {
                        hover.handleOpenChange(false);
                        onMoveToSide(side);
                      }}
                    >
                      <PaneArrangementGlyph side={side} barClass={barClass} />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom">{moveLabel}</TooltipContent>
                </Tooltip>
              ))}
            </div>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
