import {
  lazy,
  Suspense,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { Sidebar, useSidebar } from "@/components/ui/sidebar.js";

const LazyAppSidebar = lazy(() =>
  import("@/components/sidebar/AppSidebar").then((m) => ({
    default: m.AppSidebar,
  })),
);

const LazySettingsSidebar = lazy(() =>
  import("@/components/settings/SettingsSidebar").then((m) => ({
    default: m.SettingsSidebar,
  })),
);

export type AppLayoutSidebarMode = "app" | "settings";

interface AppLayoutSidebarProps {
  mode: AppLayoutSidebarMode;
  onResizeMouseDown: (event: ReactMouseEvent<HTMLDivElement>) => void;
  isResizing: boolean;
  appRoutePath: string;
  settingsRoutePath: string;
}

export function AppLayoutSidebar({
  mode,
  onResizeMouseDown,
  isResizing,
  appRoutePath,
  settingsRoutePath,
}: AppLayoutSidebarProps) {
  const { isCompactViewport, isMobileSidebarClosing } = useSidebar();
  const holdCurrentMode = isCompactViewport && isMobileSidebarClosing;
  const [lastVisibleMode, setLastVisibleMode] = useState(mode);
  if (!holdCurrentMode && lastVisibleMode !== mode) {
    setLastVisibleMode(mode);
  }
  const renderedMode = holdCurrentMode ? lastVisibleMode : mode;

  if (isCompactViewport) {
    return (
      <Sidebar>
        <Suspense fallback={null}>
          <LazyAppSidebar
            onResizeMouseDown={onResizeMouseDown}
            isResizing={isResizing}
            settingsRoutePath={settingsRoutePath}
            mobileHosted={{ hidden: renderedMode !== "app" }}
          />
        </Suspense>
        {renderedMode === "settings" ? (
          <Suspense fallback={null}>
            <LazySettingsSidebar
              onResizeMouseDown={onResizeMouseDown}
              isResizing={isResizing}
              appRoutePath={appRoutePath}
              mobileHosted
            />
          </Suspense>
        ) : null}
      </Sidebar>
    );
  }

  if (renderedMode === "settings") {
    return (
      <Suspense fallback={<Sidebar />}>
        <LazySettingsSidebar
          onResizeMouseDown={onResizeMouseDown}
          isResizing={isResizing}
          appRoutePath={appRoutePath}
        />
      </Suspense>
    );
  }

  return (
    <Suspense fallback={<Sidebar />}>
      <LazyAppSidebar
        onResizeMouseDown={onResizeMouseDown}
        isResizing={isResizing}
        settingsRoutePath={settingsRoutePath}
      />
    </Suspense>
  );
}
