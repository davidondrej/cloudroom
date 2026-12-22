import { cn } from "@cloudroom/shared-ui/lib/utils";
import { useState, type MouseEvent as ReactMouseEvent } from "react";
import { useCloseMobileSidebar } from "@/components/ui/sidebar.js";
import { useDesktopWindowState } from "@/hooks/useDesktopWindowState";
import {
  CHROME_ROW_CLASS,
  getRoomDesktopInfo,
  MACOS_CHROME_CONTROL_NO_DRAG_CLASS,
  MACOS_WINDOW_DRAG_CLASS,
  shouldReserveMacosTrafficLights,
  shouldUseMacosDesktopChrome,
} from "@/lib/room-desktop";
import { SidebarHistoryNavigationControls } from "./SidebarHistoryNavigationControls";

const RESIZE_HANDLE_BASE_CLASSES = [
  "absolute -right-1.5 top-0 z-30 hidden h-full w-3 cursor-col-resize md:block",
  // Neutral gray, not the brand-tinted border. The mask fades the line out before the card's 14px corners.
  "before:absolute before:inset-y-0 before:left-1/2 before:w-px before:-translate-x-1/2 before:bg-transparent before:transition-colors hover:before:bg-sidebar-foreground/50",
  "before:[mask-image:linear-gradient(to_bottom,transparent_14px,black_72px,black_calc(100%-72px),transparent_calc(100%-14px))]",
].join(" ");

export function SidebarTopReserveRow(props: { testId: string }) {
  const dismissMobileDrawer = useCloseMobileSidebar();
  const [desktopMeta] = useState(getRoomDesktopInfo);
  const windowState = useDesktopWindowState();
  const hasMacChrome = shouldUseMacosDesktopChrome(desktopMeta);
  const hideHistoryInTopRow = shouldReserveMacosTrafficLights({
    desktopInfo: desktopMeta,
    windowState,
  });

  return (
    <div
      data-testid={props.testId}
      className={cn(
        CHROME_ROW_CLASS,
        "shrink-0 justify-end px-2",
        hasMacChrome && MACOS_WINDOW_DRAG_CLASS,
      )}
    >
      {!hideHistoryInTopRow && (
        <SidebarHistoryNavigationControls
          onNavigate={dismissMobileDrawer}
          // Phones go back with the system's swipe; the drawer has no room for browser arrows.
          className={cn(
            "max-md:hidden",
            hasMacChrome && MACOS_CHROME_CONTROL_NO_DRAG_CLASS,
          )}
        />
      )}
    </div>
  );
}

export function SidebarResizeHandle(props: {
  isResizing: boolean;
  onMouseDown: (event: ReactMouseEvent<HTMLDivElement>) => void;
  testId: string;
}) {
  return (
    <div
      data-testid={props.testId}
      className={cn(
        RESIZE_HANDLE_BASE_CLASSES,
        props.isResizing && "before:bg-sidebar-foreground/50",
      )}
      onMouseDown={props.onMouseDown}
    />
  );
}
