import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { LIST_HOVER_TRANSITION } from "@cloudroom/shared-ui/motion";
import type { MouseEvent } from "react";
import {
  SIDEBAR_HOVER_ACTIONS_CLASS,
  SIDEBAR_HOVER_ACTIONS_MOBILE_ALWAYS_VALUE,
} from "@/components/ui/sidebar-hover-actions.js";
import { SIDEBAR_CONTROL_STATE_CLASS } from "./sidebarRowClasses";

interface ChildToggleChevronProps {
  isCollapsed: boolean;
  expandLabel: string;
  collapseLabel: string;
  onToggle: () => void;
  revealOnHover?: boolean;
  className?: string;
}

const CHEVRON_BUTTON_LAYOUT =
  "relative z-10 inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md outline-none ring-sidebar-foreground/70 focus-visible:ring-1";

export function SidebarChildToggleChevron(props: ChildToggleChevronProps) {
  const {
    isCollapsed,
    expandLabel,
    collapseLabel,
    onToggle,
    revealOnHover = false,
    className,
  } = props;

  const handlePress = (event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    onToggle();
  };

  return (
    <button
      type="button"
      aria-expanded={!isCollapsed}
      aria-label={isCollapsed ? expandLabel : collapseLabel}
      data-sidebar-hover-actions-mobile={
        revealOnHover ? SIDEBAR_HOVER_ACTIONS_MOBILE_ALWAYS_VALUE : undefined
      }
      onClick={handlePress}
      className={cn(
        revealOnHover ? SIDEBAR_HOVER_ACTIONS_CLASS : "pointer-events-auto",
        CHEVRON_BUTTON_LAYOUT,
        SIDEBAR_CONTROL_STATE_CLASS,
        LIST_HOVER_TRANSITION,
        className,
      )}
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
