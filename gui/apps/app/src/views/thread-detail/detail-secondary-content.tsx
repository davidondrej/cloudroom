import { lazy, Suspense, useMemo, type ComponentProps, type ReactNode } from "react";
import { Skeleton } from "@cloudroom/shared-ui/skeleton";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { PluginComposerHostScopeProvider, usePluginComposerHost } from "@/components/plugin/plugin-composer-host";
import { LazyThreadSecondaryPanel } from "@/components/right-panel/shell/lazy-chunks";
import { getCompactPanelPresentation } from "@/components/right-panel/shell/panel-tokens";
import { SecondaryPanelLayout } from "@/components/right-panel/shell/responsive-panel-host";
import {
  hasAnyThreadMetadata,
  ThreadMetadataCard,
  ThreadMetadataContent,
  type ThreadMetadataContentProps,
} from "@/components/right-panel/tabs/thread-info";
import { DETAIL_GRID_CLASS } from "@/components/ui/detail-card.js";
import { useThreads } from "@/hooks/queries/thread-queries";
import { ThreadTimelinePane } from "./ThreadTimelinePane";

const SignedOutThread = lazy(() => import("@/components/SignedOutThread"));
const SKELETON_WIDTHS = ["w-40", "w-28", "w-36", "w-24"] as const;

function MetadataSkeleton() {
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <ThreadMetadataCard>
        {SKELETON_WIDTHS.map((width) => (
          <div key={width} className={cn(DETAIL_GRID_CLASS, "items-center py-0.5")}>
            <Skeleton className="h-3 w-14 rounded-sm" />
            <Skeleton className={cn("h-3 max-w-full rounded-sm", width)} />
          </div>
        ))}
      </ThreadMetadataCard>
    </div>
  );
}

type SecondaryPanelInput = Omit<
  ComponentProps<typeof LazyThreadSecondaryPanel>,
  | "metadataContent"
  | "renderAsDrawer"
  | "isConversationCollapsed"
  | "onToggleConversationCollapse"
  | "renderBrowserDeck"
  | "drawerFallback"
> & {
  renderBrowserDeck?: (args: {
    activeBrowserTabId?: string | null;
    canHandleBrowserCommands?: boolean;
    canShowNativeBrowserView: boolean;
    onNativeFocus?: () => void;
  }) => ReactNode;
};

export interface ThreadDetailSecondaryContentProps {
  footer: ReactNode;
  header: ReactNode;
  isMetadataLoading: boolean;
  isSecondaryPanelOpen: boolean;
  isConversationCollapsed: boolean;
  isBoundedPane: boolean;
  lock?: "website" | "user" | null;
  onToggleSecondaryPanel: () => void;
  onToggleConversationCollapse: () => void;
  renderHostedPanel: (panel: ReactNode) => ReactNode;
  metadata: ThreadMetadataContentProps;
  secondaryPanel: SecondaryPanelInput;
  timeline: Omit<ComponentProps<typeof ThreadTimelinePane>, "footer">;
}

export function ThreadDetailSecondaryContent(props: ThreadDetailSecondaryContentProps) {
  return (
    <PluginComposerHostScopeProvider>
      <SecondaryContentInner {...props} />
    </PluginComposerHostScopeProvider>
  );
}

function SecondaryContentInner({
  footer,
  header,
  isMetadataLoading,
  isSecondaryPanelOpen,
  isConversationCollapsed,
  isBoundedPane,
  lock,
  onToggleSecondaryPanel,
  onToggleConversationCollapse,
  renderHostedPanel,
  metadata,
  secondaryPanel,
  timeline,
}: ThreadDetailSecondaryContentProps) {
  const composerHost = usePluginComposerHost();
  const { renderBrowserDeck, ...panelProps } = secondaryPanel;
  const forksQuery = useThreads(
    { projectId: metadata.thread.projectId, sourceThreadId: metadata.thread.id, originKind: "fork", archived: false },
    { enabled: isSecondaryPanelOpen },
  );
  const hasForks = (forksQuery.data?.length ?? 0) > 0;

  const metadataContent = useMemo(() => {
    if (hasAnyThreadMetadata(metadata, hasForks)) {
      return (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <ThreadMetadataContent {...metadata} />
        </div>
      );
    }
    if (isMetadataLoading) return <MetadataSkeleton />;
    return <div className="px-4 pt-1 text-sm text-muted-foreground">No thread details available.</div>;
  }, [hasForks, isMetadataLoading, metadata]);

  const fallbackTabKind =
    panelProps.fixedTabs[0]?.tab.kind ?? panelProps.tabs.find((tab) => tab.isHidden !== true)?.tab.kind;

  return (
    <div className={cn("flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-clip", !isBoundedPane && "-mx-4 -mb-4 -mt-4 md:-mx-5 md:-mb-5 md:-mt-5")}>
      <SecondaryPanelLayout
        open={isSecondaryPanelOpen}
        onToggle={onToggleSecondaryPanel}
        onClose={panelProps.onClose}
        panelGroupKey="thread-detail"
        resetKey={timeline.threadId}
        contentKey={timeline.threadId}
        drawerLabel="Thread details"
        drawerFallback={<MetadataSkeleton />}
        mainPanelId="thread-detail-timeline-panel"
        mainHeader={header}
        main={
          <div className="relative flex h-full min-h-0 min-w-0 flex-1 flex-col">
            {lock ? (
              <Suspense fallback={null}>
                <SignedOutThread endedBy={lock} projectId={metadata.thread.projectId} />
              </Suspense>
            ) : (
              <ThreadTimelinePane {...timeline} footer={footer} />
            )}
            <div data-thread-body-overlay={timeline.threadId} className="contents" />
          </div>
        }
        collapse={{ active: isConversationCollapsed, onToggle: onToggleConversationCollapse }}
        composerHost={composerHost}
        compactPresentation={getCompactPanelPresentation(panelProps.activeTab?.kind, fallbackTabKind)}
        renderHostedPanel={renderHostedPanel}
        renderPanel={({ presentation, canShowNativeBrowserView, isMainCollapsed, onToggleMainCollapse, resizablePanelId }) => (
          <LazyThreadSecondaryPanel
            {...panelProps}
            drawerFallback={<MetadataSkeleton />}
            renderBrowserDeck={(activeBrowserTabId, pane) =>
              renderBrowserDeck?.({
                activeBrowserTabId,
                canHandleBrowserCommands: canShowNativeBrowserView && pane.isFocused,
                canShowNativeBrowserView,
                onNativeFocus: pane.onFocusPane,
              })
            }
            renderAsDrawer={presentation === "drawer"}
            isConversationCollapsed={presentation === "inline" && isMainCollapsed}
            onToggleConversationCollapse={onToggleMainCollapse}
            {...(presentation === "inline" ? { inlinePanelToggle: "button" as const } : {})}
            resizablePanelId={resizablePanelId}
            metadataContent={metadataContent}
          />
        )}
      />
    </div>
  );
}
