import { useState, type ComponentProps, type ReactNode } from "react";
import { COARSE_POINTER_HEADER_ICON_BUTTON_CLASS } from "@cloudroom/shared-ui/coarse-pointer-sizing";
import { useIsCompactViewport } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { Skeleton } from "@cloudroom/shared-ui/skeleton";
import { TopRowBrandMark } from "@/components/layout/BrandMark";
import { CompactHeaderVersionMark } from "@/components/layout/CloudroomVersionMark";
import { PluginHomepageSections } from "@/components/plugin/PluginHomepageSections";
import { usePluginComposerHost } from "@/components/plugin/plugin-composer-host";
import { LazyThreadSecondaryPanel } from "@/components/right-panel/shell/lazy-chunks";
import { getCompactPanelPresentation } from "@/components/right-panel/shell/panel-tokens";
import { SecondaryPanelLayout } from "@/components/right-panel/shell/responsive-panel-host";
import {
  CHROME_ROW_HEIGHT_CLASS,
  MACOS_APP_REGION_NO_DRAG_CLASS,
  MACOS_WINDOW_DRAG_CLASS,
  getRoomDesktopInfo,
  shouldUseMacosDesktopChrome,
} from "@/lib/room-desktop";
import { RootComposeCompactHome } from "./compose-compact-home";
import { useOptionalPaneContext } from "../thread-detail/PaneContext";

export const ROOT_COMPOSE_PINNED_PANEL_TOGGLE_POSITION_CLASS =
  "right-[calc(1rem+env(safe-area-inset-right))] top-[calc(0.625rem+env(safe-area-inset-top))] max-md:pointer-coarse:top-[calc(0.375rem+env(safe-area-inset-top))]";

type PanelConfig = Omit<
  ComponentProps<typeof LazyThreadSecondaryPanel>,
  "drawerFallback" | "isConversationCollapsed" | "onToggleConversationCollapse" | "renderAsDrawer" | "renderBrowserDeck" | "showNewTabButton"
> & {
  renderBrowserDeck?: (ctx: { activeBrowserTabId: string | null; canHandleBrowserCommands: boolean; canShowNativeBrowserView: boolean; onNativeFocus: () => void }) => ReactNode;
};

const DRAWER_SKELETON = (
  <div data-testid="drawer-panel-loading-skeleton" className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden p-4">
    <Skeleton className="h-8 w-40 rounded-md" />
    <Skeleton className="h-24 w-full rounded-md" />
    <Skeleton className="h-24 w-full rounded-md" />
  </div>
);

function MacosDragOverlay({ carveToggleCutout }: { carveToggleCutout: boolean }) {
  return (
    <div
      data-testid="root-compose-main-window-drag-strip"
      aria-hidden="true"
      className={cn("absolute inset-x-0 top-0 z-10 shrink-0", CHROME_ROW_HEIGHT_CLASS, MACOS_WINDOW_DRAG_CLASS)}
    >
      {carveToggleCutout ? (
        <div
          data-testid="root-compose-drag-strip-toggle-cutout"
          className={cn("absolute", ROOT_COMPOSE_PINNED_PANEL_TOGGLE_POSITION_CLASS, COARSE_POINTER_HEADER_ICON_BUTTON_CLASS, MACOS_APP_REGION_NO_DRAG_CLASS)}
        />
      ) : null}
    </div>
  );
}

export function RootComposeSecondaryContent(props: {
  footer?: ReactNode;
  children: ReactNode;
  compactScrollContent: ReactNode;
  contentClassName?: string;
  isSecondaryPanelOpen: boolean;
  onToggleSecondaryPanel: () => void;
  secondaryPanel: PanelConfig;
}) {
  const pane = useOptionalPaneContext();
  const host = usePluginComposerHost();
  const isCompact = useIsCompactViewport();
  const [desktopInfo] = useState(getRoomDesktopInfo);

  const macosChrome = shouldUseMacosDesktopChrome(desktopInfo);
  const { renderBrowserDeck, ...panelProps } = props.secondaryPanel;
  const fallbackKind = panelProps.fixedTabs[0]?.tab.kind ?? panelProps.tabs.find((t) => t.isHidden !== true)?.tab.kind;

  const mainSurface = (
    <div data-wallpaper="new-thread" className="relative flex h-full min-h-0 flex-1 flex-col overflow-hidden">
      {macosChrome && pane?.isTopRow !== false ? (
        <MacosDragOverlay carveToggleCutout={!props.isSecondaryPanelOpen && (pane?.secondaryPanelHost ?? null) === null} />
      ) : null}

      {isCompact && props.compactScrollContent !== null ? (
        <div className="@container/page flex min-h-0 flex-1 flex-col">
          <CompactHeaderVersionMark />
          <RootComposeCompactHome composer={props.children}>
            {props.compactScrollContent}
            <PluginHomepageSections />
          </RootComposeCompactHome>
        </div>
      ) : (
        <>
          {!isCompact && pane?.isBoundedPane !== true ? <TopRowBrandMark usesDesktopChrome={macosChrome} /> : null}
          <div className="@container/page min-h-0 flex-1 overflow-y-auto">
            <div className={cn("mx-auto flex w-full max-w-[760px] flex-col px-4 pb-4 pt-2", props.contentClassName)}>
              {props.children}
              {props.compactScrollContent}
              <PluginHomepageSections />
            </div>
          </div>
        </>
      )}

      {props.footer ? <div className="flex shrink-0 justify-center px-4 pb-3 pt-2 empty:hidden">{props.footer}</div> : null}
    </div>
  );

  return (
    <div className="-mx-4 -mb-4 -mt-4 flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-clip md:-mx-5 md:-mb-5 md:-mt-5">
      <SecondaryPanelLayout
        open={props.isSecondaryPanelOpen}
        onToggle={props.onToggleSecondaryPanel}
        onClose={panelProps.onClose}
        resetKey="new-thread"
        contentKey="new-thread"
        drawerLabel="Right panel"
        drawerFallback={DRAWER_SKELETON}
        mainPanelId="root-compose-main-panel"
        main={mainSurface}
        composerHost={host}
        compactPresentation={getCompactPanelPresentation(panelProps.activeTab?.kind, fallbackKind)}
        renderPanel={({ presentation, canShowNativeBrowserView, onToggleMainCollapse, resizablePanelId }) => (
          <LazyThreadSecondaryPanel
            {...panelProps}
            drawerFallback={DRAWER_SKELETON}
            renderAsDrawer={presentation === "drawer"}
            isConversationCollapsed={false}
            onToggleConversationCollapse={onToggleMainCollapse}
            showNewTabButton
            resizablePanelId={resizablePanelId}
            renderBrowserDeck={(activeBrowserTabId, paneCtx) =>
              renderBrowserDeck?.({
                activeBrowserTabId,
                canHandleBrowserCommands: canShowNativeBrowserView && paneCtx.isFocused,
                canShowNativeBrowserView,
                onNativeFocus: paneCtx.onFocusPane,
              })
            }
          />
        )}
      />
    </div>
  );
}
