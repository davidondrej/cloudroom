import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useAtom } from "jotai";
import { Button } from "@cloudroom/shared-ui/button";
import { EmptyStatePanel } from "@cloudroom/shared-ui/empty-state";
import { Icon } from "@cloudroom/shared-ui/icon";
import { Panel, PanelGroup, PanelResizeHandle, type ImperativePanelGroupHandle } from "@cloudroom/shared-ui/lib/resizable-panels";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { useAppCommandHandler, useAppCommandShortcut } from "@/components/commands/AppCommandProvider";
import { AppCommandShortcutHint } from "@/components/commands/AppCommandShortcutHint";
import { HEADER_ICON_BUTTON_CLASS } from "@/components/layout/AppPageHeader";
import { PluginComposerHostProvider } from "@/components/plugin/plugin-composer-host";
import { usePanelResizeSnap } from "@/components/right-panel/shell/panel-resize";
import {
  getPanelCollapseTransitionStyle,
  PANEL_COLLAPSE_TRANSITION_CLASS,
  PANEL_RESIZE_HANDLE_LAYER_CLASS,
  PANEL_RESIZE_HIT_TARGET_CLASS,
  RIGHT_PANEL_TOGGLE_ICON_NAME,
  SecondaryPanelHostLayoutContext,
  THREAD_SECONDARY_PANEL_MAX_SIZE_PERCENT,
  THREAD_SECONDARY_PANEL_MIN_SIZE_PERCENT,
  type SecondaryPanelHostLayout,
} from "@/components/right-panel/shell/panel-tokens";
import { secondaryPanelWidthPercentAtom } from "@/components/right-panel/store/panel-prefs";
import { MACOS_APP_REGION_NO_DRAG_CLASS } from "@/lib/room-desktop";
import { usePaneSecondaryPanelModel, type PaneSecondaryPanelRegistry } from "./pane-context";

const FULL_SIZE = 100;
const MAIN_MIN_SIZE = 30;

export function SplitWorkspaceSecondaryPanelHost({
  children,
  focusedPaneId,
  isPaneMaximized,
  registry,
}: {
  children: ReactNode;
  focusedPaneId: string;
  isPaneMaximized: boolean;
  registry: PaneSecondaryPanelRegistry;
}) {
  const model = usePaneSecondaryPanelModel(registry, focusedPaneId);
  const groupRef = useRef<ImperativePanelGroupHandle | null>(null);
  const [widthPct, setWidthPct] = useAtom(secondaryPanelWidthPercentAtom);
  const shortcut = useAppCommandShortcut("panel.toggle");
  const [visibleOverride, setVisibleOverride] = useState<boolean | null>(null);
  const isOpen = visibleOverride ?? model?.isOpen ?? false;
  const lastModelRef = useRef<{ paneId: string; contentKey: string; isOpen: boolean } | null>(null);

  useLayoutEffect(() => {
    if (!model) {
      lastModelRef.current = null;
      return;
    }
    const prev = lastModelRef.current;
    lastModelRef.current = { paneId: focusedPaneId, contentKey: model.contentKey, isOpen: model.isOpen };
    if (visibleOverride === null) {
      setVisibleOverride(model.isOpen);
      return;
    }
    if (prev && prev.paneId === focusedPaneId && prev.contentKey === model.contentKey) {
      if (model.isOpen !== prev.isOpen) setVisibleOverride(model.isOpen);
      return;
    }
    if (model.isOpen !== visibleOverride) model.onToggle();
  }, [focusedPaneId, model, visibleOverride]);

  useEffect(() => {
    const group = groupRef.current;
    if (!group || group.getLayout().length !== 2) return;
    if (isPaneMaximized || !isOpen) group.setLayout([FULL_SIZE, 0]);
    else if (model?.isMainCollapsed) group.setLayout([0, FULL_SIZE]);
    else group.setLayout([FULL_SIZE - widthPct, widthPct]);
  }, [focusedPaneId, isOpen, isPaneMaximized, model?.isMainCollapsed, widthPct]);

  const togglePanel = useCallback(() => {
    if (model) model.onToggle();
    else setVisibleOverride((prev) => !(prev ?? false));
  }, [model]);

  useAppCommandHandler("panel.toggle", () => {
    if (model) return false;
    togglePanel();
    return true;
  });

  const lastSizeRef = useRef(0);
  const onPointerResize = useCallback((leadFraction: number) => {
    groupRef.current?.setLayout([leadFraction * 100, (1 - leadFraction) * 100]);
  }, []);
  const onDraggingChange = useCallback(
    (dragging: boolean) => {
      if (!dragging && lastSizeRef.current > 0) setWidthPct(lastSizeRef.current);
    },
    [setWidthPct],
  );
  const hitTargetRef = usePanelResizeSnap({ onResize: onPointerResize, onDragging: onDraggingChange });

  const showCornerToggle = !isPaneMaximized && !(isOpen && model !== null);
  const hostLayout = useMemo<SecondaryPanelHostLayout>(
    () => ({ isOpen, isSuppressed: isPaneMaximized, pinsCornerToggle: showCornerToggle && !isOpen }),
    [isOpen, isPaneMaximized, showCornerToggle],
  );
  const toggleLabel = isOpen ? "Hide right panel" : "Show right panel";
  const mainDefault = isPaneMaximized ? FULL_SIZE : model?.isMainCollapsed ? 0 : isOpen ? FULL_SIZE - widthPct : FULL_SIZE;

  return (
    <SecondaryPanelHostLayoutContext.Provider value={hostLayout}>
      <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden" style={getPanelCollapseTransitionStyle(model?.transitionsReady ?? true)}>
        <div
          data-testid="split-workspace-panel-toggle"
          className={cn("absolute right-4 top-2.5 z-40", !showCornerToggle && "hidden", MACOS_APP_REGION_NO_DRAG_CLASS)}
        >
          <AppCommandShortcutHint shortcut={shortcut} className="absolute right-0 top-full mt-1" />
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className={HEADER_ICON_BUTTON_CLASS}
            aria-label={shortcut ? `${toggleLabel} (${shortcut.label})` : toggleLabel}
            aria-keyshortcuts={shortcut?.ariaKeyshortcuts}
            aria-expanded={isOpen}
            onClick={togglePanel}
          >
            <Icon name={RIGHT_PANEL_TOGGLE_ICON_NAME} />
          </Button>
        </div>

        <PanelGroup ref={groupRef} data-split-resize-grid-root="" direction="horizontal" className="@container h-full min-w-0 flex-1" style={{ overflow: "clip" }}>
          <Panel
            id="split-workspace-main-panel"
            collapsible
            collapsedSize={0}
            defaultSize={mainDefault}
            minSize={MAIN_MIN_SIZE}
            order={1}
            className={cn("min-w-0 overflow-clip transition-[flex-grow,flex-basis]", PANEL_COLLAPSE_TRANSITION_CLASS)}
          >
            <div className="relative flex h-full min-h-0 min-w-0">{children}</div>
          </Panel>

          {model ? (
            <PluginComposerHostProvider key={focusedPaneId} value={model.composerHost}>
              {model.panel}
            </PluginComposerHostProvider>
          ) : (
            <>
              <PanelResizeHandle
                id="split-workspace-empty-secondary-panel-handle"
                disabled={!isOpen}
                data-panel-resize-snap-handle=""
                hitAreaMargins={{ coarse: 0, fine: 0 }}
                tabIndex={-1}
                aria-label="Resize right panel"
                className={cn(
                  "relative shrink-0 overflow-visible bg-border-seam transition-[width,opacity,background-color] hover:bg-foreground/40 data-[dragging=true]:bg-foreground/40",
                  PANEL_RESIZE_HANDLE_LAYER_CLASS,
                  PANEL_COLLAPSE_TRANSITION_CLASS,
                  isOpen ? "w-px cursor-col-resize opacity-100" : "pointer-events-none w-0 opacity-0",
                )}
              >
                <span aria-hidden ref={hitTargetRef} data-panel-resize-hit-target="" className={PANEL_RESIZE_HIT_TARGET_CLASS} />
              </PanelResizeHandle>
              <Panel
                id="split-workspace-empty-secondary-panel"
                collapsible
                collapsedSize={0}
                defaultSize={isOpen ? widthPct : 0}
                minSize={THREAD_SECONDARY_PANEL_MIN_SIZE_PERCENT}
                maxSize={THREAD_SECONDARY_PANEL_MAX_SIZE_PERCENT}
                onResize={(size) => {
                  if (size > 0) lastSizeRef.current = size;
                }}
                onCollapse={() => {
                  if (lastSizeRef.current > 0) setVisibleOverride(false);
                }}
                order={2}
                className={cn("min-w-0 overflow-clip transition-[flex-grow,flex-basis]", PANEL_COLLAPSE_TRANSITION_CLASS)}
              >
                <div data-testid="split-workspace-empty-panel-state" className="flex h-full min-h-0 flex-col overflow-hidden bg-background p-4 pt-12">
                  <EmptyStatePanel className="flex-1 rounded-lg">This pane has no right panel.</EmptyStatePanel>
                </div>
              </Panel>
            </>
          )}
        </PanelGroup>
      </div>
    </SecondaryPanelHostLayoutContext.Provider>
  );
}
