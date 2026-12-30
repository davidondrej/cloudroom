import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useSyncExternalStore,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { useNavigate } from "react-router";
import { getThreadRoutePath, type ThreadRoutePathArgs } from "@cloudroom/client-core";
import type { PluginComposerHost } from "@/components/plugin/plugin-composer-host";
import type { SplitSide } from "@/lib/split/layout";

export interface PaneSecondaryPanelViewModel {
  composerHost: PluginComposerHost | null;
  contentKey: string;
  isMainCollapsed: boolean;
  isOpen: boolean;
  panel: ReactNode;
  onToggle: () => void;
  transitionsReady: boolean;
}

export interface PaneSecondaryPanelRegistration {
  clear: () => void;
  publish: (model: PaneSecondaryPanelViewModel) => void;
}

export interface PaneContextValue {
  paneId: string;
  isFocused: boolean;
  isHidden?: boolean;
  isSplitPane: boolean;
  secondaryPanelHost: PaneSecondaryPanelRegistration | null;
  reservesWindowPanelToggle: boolean;
  onRequestClose: (() => void) | null;
  isMaximized: boolean;
  onToggleMaximize: (() => void) | null;
  onMoveToSide?: (side: SplitSide) => void;
  isBoundedPane: boolean;
  isTopRow: boolean;
  ownsWindowTopLeft: boolean;
  navigateInPane: (thread: ThreadRoutePathArgs) => void;
  beginPaneDrag?: (event: ReactPointerEvent, label: string) => void;
}

type Listener = () => void;

export interface PaneSecondaryPanelRegistry {
  clear: (paneId: string) => void;
  getSnapshot: (paneId: string) => PaneSecondaryPanelViewModel | null;
  publish: (paneId: string, model: PaneSecondaryPanelViewModel) => void;
  subscribe: (paneId: string, listener: Listener) => () => void;
}

export function createPaneSecondaryPanelRegistry(): PaneSecondaryPanelRegistry {
  const entries = new Map<string, { model: PaneSecondaryPanelViewModel | null; subs: Set<Listener> }>();
  const slotFor = (id: string) => {
    let slot = entries.get(id);
    if (!slot) {
      slot = { model: null, subs: new Set() };
      entries.set(id, slot);
    }
    return slot;
  };
  const emit = (id: string) => {
    const slot = entries.get(id);
    if (!slot) return;
    for (const fn of slot.subs) fn();
    if (slot.model === null && slot.subs.size === 0) entries.delete(id);
  };
  return {
    getSnapshot: (id) => entries.get(id)?.model ?? null,
    publish: (id, model) => {
      slotFor(id).model = model;
      emit(id);
    },
    clear: (id) => {
      const slot = entries.get(id);
      if (!slot || slot.model === null) return;
      slot.model = null;
      emit(id);
    },
    subscribe: (id, listener) => {
      const slot = slotFor(id);
      slot.subs.add(listener);
      return () => {
        slot.subs.delete(listener);
        if (slot.model === null && slot.subs.size === 0) entries.delete(id);
      };
    },
  };
}

export function usePaneSecondaryPanelModel(
  registry: PaneSecondaryPanelRegistry,
  paneId: string,
): PaneSecondaryPanelViewModel | null {
  const subscribe = useCallback((onChange: Listener) => registry.subscribe(paneId, onChange), [paneId, registry]);
  const read = useCallback(() => registry.getSnapshot(paneId), [paneId, registry]);
  return useSyncExternalStore(subscribe, read, read);
}

export function usePaneSecondaryPanelRegistration(
  registration: PaneSecondaryPanelRegistration | null,
  model: PaneSecondaryPanelViewModel,
): void {
  useLayoutEffect(() => {
    registration?.publish(model);
  }, [model, registration]);
  useLayoutEffect(() => registration?.clear, [registration]);
}

export const PaneContext = createContext<PaneContextValue | null>(null);

export function usePaneContext(): PaneContextValue {
  const ctx = useContext(PaneContext);
  if (!ctx) throw new Error("usePaneContext must be used within a <PaneContext>");
  return ctx;
}

export function useOptionalPaneContext(): PaneContextValue | null {
  return useContext(PaneContext);
}

export function DefaultPaneContextProvider({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const navigateInPane = useCallback((thread: ThreadRoutePathArgs) => navigate(getThreadRoutePath(thread)), [navigate]);
  const value = useMemo<PaneContextValue>(
    () => ({
      paneId: "main",
      isFocused: true,
      isHidden: false,
      isSplitPane: false,
      secondaryPanelHost: null,
      reservesWindowPanelToggle: false,
      onRequestClose: null,
      isMaximized: false,
      onToggleMaximize: null,
      isBoundedPane: false,
      isTopRow: true,
      ownsWindowTopLeft: true,
      navigateInPane,
    }),
    [navigateInPane],
  );
  return <PaneContext.Provider value={value}>{children}</PaneContext.Provider>;
}
