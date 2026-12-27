import { Button } from "@cloudroom/shared-ui/button";
import { COARSE_POINTER_ICON_SIZE_CLASS } from "@cloudroom/shared-ui/coarse-pointer-sizing";
import { Icon, type IconName } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@cloudroom/shared-ui/tooltip";
import type { MouseEvent, PointerEvent, ReactNode } from "react";
import { SIDEBAR_HOVER_ACTIONS_GAP_CLASS } from "@/components/ui/sidebar-hover-actions";
import { SIDEBAR_CONTROL_BUTTON_CLASS } from "./sidebarRowClasses";

const CONTROL_TOOLTIP_DELAY_MS = 350;
const ROW_CONTROLS_CLASS = cn(
  "inline-flex shrink-0 items-center",
  SIDEBAR_HOVER_ACTIONS_GAP_CLASS,
);

function isolatePointerOrClick(event: MouseEvent | PointerEvent): void {
  event.stopPropagation();
}

export function SidebarRowControls({
  primaryAction,
  children,
}: {
  primaryAction: ReactNode;
  children: ReactNode;
}) {
  return (
    <span
      data-sidebar-row-controls=""
      className={ROW_CONTROLS_CLASS}
      onClick={isolatePointerOrClick}
      onPointerDown={isolatePointerOrClick}
    >
      {primaryAction}
      {children}
    </span>
  );
}

export function SidebarControlButton({
  label,
  icon,
  onClick,
  disabled = false,
}: {
  label: string;
  icon: IconName;
  onClick: () => void;
  disabled?: boolean;
}) {
  const onTriggerClick = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    // Drop focus ring when clicked with a pointer; retain focus for keyboard activation.
    if (event.detail !== 0) {
      event.currentTarget.blur();
    }
    onClick();
  };

  return (
    <Tooltip delayDuration={CONTROL_TOOLTIP_DELAY_MS} disableHoverableContent>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={label}
          disabled={disabled}
          className={SIDEBAR_CONTROL_BUTTON_CLASS}
          onClick={onTriggerClick}
        >
          <Icon name={icon} className={COARSE_POINTER_ICON_SIZE_CLASS} />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  );
}
