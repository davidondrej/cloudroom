import { useIsCompactViewport } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import { useStore } from "jotai";
import {
  useCallback,
  useMemo,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useNavigate } from "react-router";
import {
  getPluginPanelRoutePath,
  getRootComposeRoutePath,
  getThreadRoutePath,
} from "@/lib/route-paths";
import {
  beginSplitDrag,
  decideThreadDrop,
  shouldEngageSidebarSplitDrag,
  type SplitDragFallbackTarget,
} from "@/lib/split-drag";
import {
  countPanes,
  findPaneByContent,
  listPanes,
  MAX_PANES,
  replacePaneContent,
  setFocus,
  splitPane,
  type PaneContent,
  type SplitLayout,
} from "@/lib/split-layout";
import { splitLayoutAtom } from "@/lib/split-layout/atoms";
import { openPaneContentInSplit } from "@/lib/split-layout/openPaneContentInSplit";

const SIDEBAR_CONTAINER_SELECTOR = '[data-sidebar="sidebar"]';
const PRIMARY_MAIN_SELECTOR = "main";

interface PaneContentSplitOptions {
  content: PaneContent;
  enabled: boolean;
  label: string;
  onNavigate?: () => void;
}

interface BeginSidebarSplitDragOptions {
  event: ReactPointerEvent<HTMLElement>;
  store: ReturnType<typeof useStore>;
  navigate: (
    route: string,
    options?: { replace?: boolean },
  ) => void | Promise<void>;
  content: PaneContent;
  label: string;
  onNavigate?: () => void;
}

function buildContentRoute(content: PaneContent): string {
  switch (content.kind) {
    case "thread":
      return getThreadRoutePath(content);
    case "new-thread":
      return getRootComposeRoutePath();
    case "plugin-panel":
      return getPluginPanelRoutePath({
        pluginId: content.pluginId,
        path: content.panelPath,
        subPath: content.subPath,
      });
  }
}

function resolveSolePaneFallback(
  layout: SplitLayout | null,
): SplitDragFallbackTarget | null {
  if (!layout) return null;
  const leaves = listPanes(layout.root);
  if (leaves.length !== 1 || !leaves[0]) return null;
  return {
    paneId: leaves[0].paneId,
    container: document.querySelector<HTMLElement>(PRIMARY_MAIN_SELECTOR),
  };
}

export function beginSidebarPaneContentSplitDrag(
  options: BeginSidebarSplitDragOptions,
): void {
  const { event, store, navigate, content, label, onNavigate } = options;
  const triggerEl = event.currentTarget;
  const sidebarEl = triggerEl.closest(SIDEBAR_CONTAINER_SELECTOR);
  const rightBoundary = (sidebarEl ?? triggerEl).getBoundingClientRect().right;
  const originX = event.clientX;
  const originY = event.clientY;
  const fallback = resolveSolePaneFallback(store.get(splitLayoutAtom));

  beginSplitDrag({
    ghostLabel: label,
    sourceEl: triggerEl,
    fadeSourceOnEngage: false,
    renderGhost: false,
    ...(fallback ? { fallback } : {}),
    shouldEngage: (x, y) =>
      shouldEngageSidebarSplitDrag({
        startX: originX,
        startY: originY,
        x,
        y,
        sidebarRightEdge: rightBoundary,
      }),
    decide: (_paneId, zone) => {
      const current = store.get(splitLayoutAtom);
      if (!current) return null;
      return decideThreadDrop({
        zone,
        threadAlreadyOpen: findPaneByContent(current.root, content) !== null,
        atMaxPanes: countPanes(current.root) >= MAX_PANES,
      });
    },
    onDrop: (dropTarget) => {
      const current = store.get(splitLayoutAtom);
      if (!current) return;

      const existingPane = findPaneByContent(current.root, content);
      let updated: SplitLayout;
      if (existingPane) {
        updated = setFocus(current, existingPane.paneId);
      } else if (dropTarget.zone === "center") {
        updated = replacePaneContent(current, dropTarget.paneId, content);
      } else {
        updated = splitPane(
          current,
          dropTarget.paneId,
          dropTarget.zone,
          content,
        );
      }

      if (updated !== current) {
        store.set(splitLayoutAtom, updated);
      }
      onNavigate?.();
      void navigate(
        buildContentRoute(content),
        existingPane ? { replace: true } : undefined,
      );
    },
  });
}

export function usePaneContentSplitActions() {
  const store = useStore();
  const navigate = useNavigate();
  const isCompact = useIsCompactViewport();

  const openInSplit = useCallback(
    (options: PaneContentSplitOptions) => {
      options.onNavigate?.();
      openPaneContentInSplit({
        store,
        navigate,
        content: options.content,
        route: buildContentRoute(options.content),
        enabled: options.enabled && !isCompact,
      });
    },
    [isCompact, navigate, store],
  );

  const beginDrag = useCallback(
    (
      event: ReactPointerEvent<HTMLElement>,
      options: PaneContentSplitOptions,
    ) => {
      if (!options.enabled || isCompact || event.button !== 0) {
        return;
      }
      beginSidebarPaneContentSplitDrag({
        event,
        store,
        navigate,
        content: options.content,
        label: options.label,
        onNavigate: options.onNavigate,
      });
    },
    [isCompact, navigate, store],
  );

  return useMemo(
    () => ({ beginDrag, isCompact, openInSplit }),
    [beginDrag, isCompact, openInSplit],
  );
}

export function usePaneContentSplitDrag(options: PaneContentSplitOptions) {
  const actions = usePaneContentSplitActions();

  const openInSplit = useCallback(
    () => actions.openInSplit(options),
    [actions, options],
  );

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      actions.beginDrag(event, options);
    },
    [actions, options],
  );

  return {
    onPointerDown:
      options.enabled && !actions.isCompact ? handlePointerDown : undefined,
    openInSplit,
  };
}
