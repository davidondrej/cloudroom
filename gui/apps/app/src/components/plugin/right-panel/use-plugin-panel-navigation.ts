import { useCallback, useEffect, useMemo } from "react";
import { useAppCommandHandler } from "@/components/commands/AppCommandProvider";
import type {
  BrowserFixedPanelTab,
  SecondaryFixedPanelTab,
} from "@/components/right-panel/store/tab-model";
import type { OpenSecondaryPanelTabRequest } from "@/components/right-panel/store/use-panel-tabs";
import type {
  AppFilePreviewIntent,
  AppFixedTabOpenIntent,
} from "@/lib/shell/navigation";
import { normalizeExperimentalFileOpenOptions } from "@cloudroom/plugin-sdk/internal/file-navigation-validation";
import { toFilePreviewLineRange } from "@/lib/links/plugin-files";
import {
  getDesktopBrowserApi,
  isDesktopBrowserAvailable,
} from "@/lib/room-desktop";
import { isRoutePath } from "@/lib/links/routes";

export function usePluginPanelNavigation({
  panelRegistered,
  isFocused,
  isOpen,
  activeTab,
  fileTabs,
  revealPanel,
  hidePanel,
  openFixedTab,
}: {
  panelRegistered: boolean;
  isFocused: boolean;
  isOpen: boolean;
  activeTab: SecondaryFixedPanelTab | null;
  fileTabs: {
    activeBrowserTab: BrowserFixedPanelTab | null;
    browserTabs: readonly BrowserFixedPanelTab[];
    openTab: (
      request: OpenSecondaryPanelTabRequest,
      options?: { viewer?: AppFilePreviewIntent["viewer"] },
    ) => SecondaryFixedPanelTab | null;
    reopenClosedTab: () => boolean;
  };
  revealPanel: () => void;
  hidePanel: () => void;
  openFixedTab: (intent: AppFixedTabOpenIntent) => boolean;
}) {
  const { activeBrowserTab, browserTabs, openTab, reopenClosedTab } = fileTabs;
  const openFilePreview = useCallback(
    (intent: AppFilePreviewIntent): boolean => {
      const normalized = normalizeExperimentalFileOpenOptions(intent);
      if (normalized === null || !panelRegistered) return false;

      const lineRange = toFilePreviewLineRange(normalized.location);
      const { target } = normalized;

      let request: OpenSecondaryPanelTabRequest;
      if (target.kind === "workspace") {
        request = {
          kind: "workspace-file-preview",
          environmentId: target.environmentId,
          tab: {
            lineRange,
            path: target.path,
            source: { kind: "working-tree" },
            statusLabel: null,
          },
        };
      } else if (target.kind === "host") {
        request = {
          kind: "host-file-preview",
          hostId: target.hostId,
          tab: { lineRange, path: target.path },
        };
      } else {
        request = {
          kind: "thread-storage-file-preview",
          threadId: target.threadId,
          tab: { lineRange, path: target.path },
        };
      }

      const opened = openTab(request, { viewer: intent.viewer });
      if (opened === null) return false;
      revealPanel();
      return true;
    },
    [openTab, panelRegistered, revealPanel],
  );

  const openBrowser = useCallback(
    (url = "") => {
      if (!isDesktopBrowserAvailable()) return;
      openTab({ kind: "browser", url });
      revealPanel();
    },
    [openTab, revealPanel],
  );

  const openNewTab = useCallback(() => {
    openTab({ kind: "new-tab" });
    revealPanel();
  }, [openTab, revealPanel]);

  const togglePanel = useCallback(() => {
    if (isOpen) {
      hidePanel();
      return;
    }
    if (activeTab === null) {
      openTab({ kind: "new-tab" });
    }
    revealPanel();
  }, [activeTab, hidePanel, isOpen, openTab, revealPanel]);

  const browserTabIdSet = useMemo(
    () => new Set(browserTabs.map((tab) => tab.id)),
    [browserTabs],
  );

  useEffect(() => {
    const desktopBrowser = getDesktopBrowserApi();
    if (desktopBrowser === null) return;

    if (desktopBrowser.onScopedOpenTab) {
      return desktopBrowser.onScopedOpenTab(({ tabId, url }) => {
        if (browserTabIdSet.has(tabId)) openBrowser(url);
      });
    }

    if (activeBrowserTab === null || !isFocused) return;
    return desktopBrowser.onOpenTab(({ url }) => {
      if (!isRoutePath({ path: url })) openBrowser(url);
    });
  }, [activeBrowserTab, browserTabIdSet, isFocused, openBrowser]);

  useAppCommandHandler("panel.toggle", () => {
    if (!isFocused || !panelRegistered) return false;
    togglePanel();
    return true;
  });

  useAppCommandHandler("panel.newTab", () => {
    if (!isFocused || !panelRegistered) return false;
    openNewTab();
    return true;
  });

  useAppCommandHandler("panel.reopenClosedTab", () => {
    if (!isFocused || !panelRegistered || !reopenClosedTab()) return false;
    revealPanel();
    return true;
  });

  const navigationCapabilities = useMemo(
    () => ({ openFilePreview, openFixedTab }),
    [openFilePreview, openFixedTab],
  );

  return {
    openBrowser,
    openNewTab,
    togglePanel,
    navigationCapabilities,
  };
}
