import { useCallback, useContext, useLayoutEffect, useRef } from "react";
import { flushSync } from "react-dom";
import { useLocation, useNavigate } from "react-router";
import { DIRECTOR_PLUGIN_ID } from "@cloudroom/domain";
import { QueryClientContext } from "@tanstack/react-query";
import { useStore } from "jotai";
import { setPluginEnabled } from "@/hooks/queries/plugin-settings-queries";
import { sidebarNavigationQueryKey } from "@/hooks/queries/query-keys";
import { isSettingsRoutePath } from "@/hooks/useAppSettingsRouteMemory";
import { getPluginPanelRoutePluginId } from "@/lib/links/routes";
import { getRootComposeRoutePath } from "@cloudroom/client-core";
import {
  findPane,
  listPanes,
  removePane,
  replacePaneContent,
  type SplitLayout,
} from "@/lib/split/layout";
import { maximizedPaneIdAtom, splitLayoutAtom } from "@/lib/split/state";
import { focusedPaneRoute } from "@/views/thread-detail/splitThreadNavigation";

function stripPluginPanesFromLayout(
  layout: SplitLayout | null,
  pluginId: string,
): SplitLayout | null {
  if (layout === null) return null;

  let updated: SplitLayout | null = layout;
  for (const pane of listPanes(layout.root)) {
    if (
      pane.content.kind !== "plugin-panel" ||
      pane.content.pluginId !== pluginId ||
      updated === null
    ) {
      continue;
    }
    const remainingPanes = listPanes(updated.root);
    updated =
      remainingPanes.length === 1
        ? replacePaneContent(updated, pane.paneId, {
            kind: "new-thread" as const,
          })
        : removePane(updated, pane.paneId);
  }
  return updated;
}

function shouldResetMaximizedPane(
  maximizedId: string | null,
  layout: SplitLayout | null,
): boolean {
  if (maximizedId === null) return false;
  if (layout === null) return true;
  if (listPanes(layout.root).length < 2) return true;
  return findPane(layout.root, maximizedId) === null;
}

export function useSetPluginEnabled() {
  const queryClient = useContext(QueryClientContext);
  const atomStore = useStore();
  const location = useLocation();
  const navigate = useNavigate();

  const latestPathnameRef = useRef(location.pathname);
  useLayoutEffect(() => {
    latestPathnameRef.current = location.pathname;
  }, [location.pathname]);

  return useCallback(
    async (
      pluginId: string,
      enabled: boolean,
      onNavigate?: () => void,
    ): Promise<void> => {
      await setPluginEnabled(fetch, pluginId, enabled);

      if (pluginId === DIRECTOR_PLUGIN_ID) {
        void queryClient?.invalidateQueries({
          queryKey: sidebarNavigationQueryKey(),
        });
      }
      if (enabled) {
        // Its onboarding points at the app's sidebar, which Settings hides (David, 2027-01-02).
        if (
          pluginId === DIRECTOR_PLUGIN_ID &&
          isSettingsRoutePath(latestPathnameRef.current)
        ) {
          const layout = atomStore.get(splitLayoutAtom);
          void navigate(
            (layout && focusedPaneRoute(layout)) ?? getRootComposeRoutePath(),
          );
        }
        return;
      }

      const previousLayout = atomStore.get(splitLayoutAtom);
      const nextLayout = stripPluginPanesFromLayout(previousLayout, pluginId);
      const layoutChanged = nextLayout !== previousLayout;
      const viewingDisabledPlugin =
        getPluginPanelRoutePluginId(latestPathnameRef.current) === pluginId;

      flushSync(() => {
        if (layoutChanged) {
          atomStore.set(splitLayoutAtom, nextLayout);
          const maximizedId = atomStore.get(maximizedPaneIdAtom);
          if (shouldResetMaximizedPane(maximizedId, nextLayout)) {
            atomStore.set(maximizedPaneIdAtom, null);
          }
        }
        if (viewingDisabledPlugin) {
          onNavigate?.();
          const destination =
            (nextLayout ? focusedPaneRoute(nextLayout) : null) ??
            getRootComposeRoutePath();
          void navigate(destination, { replace: true });
        }
      });
    },
    [atomStore, navigate, queryClient],
  );
}
