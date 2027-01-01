import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useLocation, useNavigate } from "react-router";
import { DndContext, type DragEndEvent } from "@dnd-kit/core";
import { useAtom } from "jotai";
import { Button } from "@cloudroom/shared-ui/button";
import { useIsCompactViewport } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import { Icon, type IconName } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { PROJECT_LIST_ACTION_BUTTON_CLASS } from "@/components/sidebar/ProjectList";
import { usePaneContentSplitActions } from "@/components/sidebar/usePaneContentSplitDrag";
import { useSidebarReorderDnd } from "@/components/sidebar/useSidebarReorderDnd";
import { appToast } from "@/components/ui/app-toast";
import { invalidatePluginList } from "@/hooks/cache-owners/plugin-cache-owner";
import type { InstalledPlugin } from "@cloudroom/server-contract";
import { useLoadedPlugins } from "@/hooks/queries/plugin-settings-queries";
import { appQueryClient } from "@/lib/net/app-query";
import { usePluginNavPanelChrome } from "@/lib/plugins/nav-panels";
import {
  AUTOMATIONS_PLUGIN_ID,
  getPluginPanelRoutePath,
} from "@cloudroom/client-core";
import { SITES_ROW, SITES_ROW_KEY, useSitesOffer } from "@/lib/sites-offer";
import { SortableContext, verticalListSortingStrategy } from "@/lib/sortable";
import { haveSameOrder, reorderStoredOrder } from "@/lib/settings/user-order";
import {
  pluginNavPanelOrderAtom,
  pluginNavVisiblePanelKeysAtom,
} from "./pluginNavSidebarAtoms";
import {
  arrangePluginNavPanelPreferences,
  DEFAULT_HIDDEN_SIDEBAR_NAVIGATION_KEYS,
  getPluginNavPanelKey,
  seedSkillsNavigationPreference,
  togglePluginNavPanelVisibility,
} from "./pluginNavSidebarOrder";
import { formatPluginError } from "./plugin-runtime-helpers";
import { SidebarNavCustomizePanel } from "./sidebar-nav/CustomizeMode";
import {
  BuiltInNavRow,
  SidebarMoreOverflowRow,
  SortablePluginNavRow,
} from "./sidebar-nav/NavRowChrome";
import {
  isPluginNavRow,
  MORE_MENU_TRIGGER_TEST_ID,
  SITES_PLACEHOLDER_ROW,
  type BuiltInSidebarNavEntry,
  type PluginSidebarNavRow,
  type SidebarNavActivationModifiers,
  type SidebarNavRow,
} from "./sidebar-nav/types";
import { useSetPluginEnabled } from "./useSetPluginEnabled";

export type {
  BuiltInSidebarNavEntry,
  SidebarNavActivationModifiers,
} from "./sidebar-nav/types";

type SitesOfferState = ReturnType<typeof useSitesOffer>;

interface PluginNavSidebarItemsProps {
  builtInEntries?: readonly BuiltInSidebarNavEntry[];
  compactCustomizeMode?: boolean;
  leadingOrderKeys?: readonly string[];
  onCompactCustomizeModeChange?: (isCustomizing: boolean) => void;
  onNavigate?: () => void;
  splitEnabled?: boolean;
}

export function PluginNavSidebarItems({
  builtInEntries,
  compactCustomizeMode,
  leadingOrderKeys: leadingOrderKeysProp,
  onCompactCustomizeModeChange,
  onNavigate,
  splitEnabled = false,
}: PluginNavSidebarItemsProps) {
  const offer = useSitesOffer();
  const loadedPlugins = useLoadedPlugins();
  const chromeEntries = usePluginNavPanelChrome();
  const sitesChromeEntry = chromeEntries.find(
    ({ chrome }) => chrome.pluginId === SITES_ROW.pluginId,
  );
  const showPendingSitesRow =
    offer.turningOn !== null && sitesChromeEntry === undefined;

  const allRows = useMemo<SidebarNavRow[]>(() => {
    const pluginRows: PluginSidebarNavRow[] = chromeEntries.map(
      ({ chrome, panel }) => {
        const isAutomations = chrome.pluginId === AUTOMATIONS_PLUGIN_ID;
        return {
          kind: "plugin",
          pluginId: isAutomations ? "__room__" : chrome.pluginId,
          id: isAutomations ? "automations" : chrome.id,
          title: chrome.title,
          chrome,
          panel,
        };
      },
    );
    return [
      ...(builtInEntries ?? []),
      ...pluginRows,
      ...(showPendingSitesRow ? [SITES_PLACEHOLDER_ROW] : []),
    ];
  }, [builtInEntries, chromeEntries, showPendingSitesRow]);

  const leadingKeys = useMemo(
    () =>
      leadingOrderKeysProp ?? (builtInEntries ?? []).map(getPluginNavPanelKey),
    [builtInEntries, leadingOrderKeysProp],
  );

  if (allRows.length === 0) return null;

  return (
    <SidebarNavListController
      rows={allRows}
      offer={offer}
      loadedPlugins={loadedPlugins}
      sitesOffered={
        offer.listed &&
        offer.turningOn === null &&
        sitesChromeEntry === undefined
      }
      sitesLoaded={sitesChromeEntry != null && sitesChromeEntry.panel !== null}
      leadingOrderKeys={leadingKeys}
      splitEnabled={splitEnabled}
      compactCustomizeMode={compactCustomizeMode}
      onCompactCustomizeModeChange={onCompactCustomizeModeChange}
      onNavigate={onNavigate}
    />
  );
}

function useNavPanelPreferences(
  rows: readonly SidebarNavRow[],
  leadingOrderKeys: readonly string[],
) {
  const [storedOrder, setStoredOrder] = useAtom(pluginNavPanelOrderAtom);
  const [storedVisibleKeys, setStoredVisibleKeys] = useAtom(
    pluginNavVisiblePanelKeysAtom,
  );

  const seeded = useMemo(
    () => seedSkillsNavigationPreference(storedOrder, storedVisibleKeys),
    [storedOrder, storedVisibleKeys],
  );

  const unseenLeading = useMemo(
    () => leadingOrderKeys.filter((key) => !seeded.order.includes(key)),
    [leadingOrderKeys, seeded.order],
  );

  const unseenVisible = useMemo(() => {
    const defaultHidden = new Set(DEFAULT_HIDDEN_SIDEBAR_NAVIGATION_KEYS);
    return rows
      .map(getPluginNavPanelKey)
      .filter((key) => !seeded.order.includes(key) && !defaultHidden.has(key));
  }, [rows, seeded.order]);

  const arranged = useMemo(
    () =>
      arrangePluginNavPanelPreferences({
        panels: rows,
        storedOrder:
          unseenLeading.length === 0
            ? seeded.order
            : [...unseenLeading, ...seeded.order],
        storedVisibleKeys:
          seeded.visibleKeys === null || unseenVisible.length === 0
            ? seeded.visibleKeys
            : [...unseenVisible, ...seeded.visibleKeys],
        defaultHiddenKeys: DEFAULT_HIDDEN_SIDEBAR_NAVIGATION_KEYS,
      }),
    [rows, seeded, unseenLeading, unseenVisible],
  );

  const persist = useCallback(
    (nextOrder: string[], nextVisible: string[] | null) => {
      if (!haveSameOrder(storedOrder, nextOrder)) {
        setStoredOrder(nextOrder);
      }
      const sameVisible =
        storedVisibleKeys === nextVisible ||
        (storedVisibleKeys !== null &&
          nextVisible !== null &&
          haveSameOrder(storedVisibleKeys, nextVisible));
      if (!sameVisible) {
        setStoredVisibleKeys(nextVisible);
      }
    },
    [setStoredOrder, setStoredVisibleKeys, storedOrder, storedVisibleKeys],
  );

  const setPanelVisibility = useCallback(
    (key: string, visible: boolean) => {
      persist(
        arranged.normalizedOrder,
        togglePluginNavPanelVisibility(
          arranged.normalizedVisibleKeys ?? arranged.visibleKeys,
          key,
          visible,
        ),
      );
    },
    [arranged, persist],
  );

  return { arranged, persist, setPanelVisibility };
}

function SidebarNavListController({
  rows,
  offer,
  loadedPlugins,
  sitesOffered,
  sitesLoaded,
  leadingOrderKeys,
  splitEnabled,
  compactCustomizeMode,
  onCompactCustomizeModeChange,
  onNavigate,
}: {
  rows: readonly SidebarNavRow[];
  offer: SitesOfferState;
  loadedPlugins: InstalledPlugin[] | undefined;
  sitesOffered: boolean;
  sitesLoaded: boolean;
  leadingOrderKeys: readonly string[];
  splitEnabled: boolean;
  compactCustomizeMode?: boolean;
  onCompactCustomizeModeChange?: (isCustomizing: boolean) => void;
  onNavigate?: () => void;
}) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const setPluginEnabled = useSetPluginEnabled();
  const compact = useIsCompactViewport();
  const splitActions = usePaneContentSplitActions();

  const { arranged, persist, setPanelVisibility } = useNavPanelPreferences(
    rows,
    leadingOrderKeys,
  );
  const {
    ordered,
    normalizedOrder,
    normalizedVisibleKeys,
    visible,
    visibleKeys,
  } = arranged;

  const alwaysEnabledIds = useMemo(
    () =>
      new Set(
        (loadedPlugins ?? [])
          .filter((plugin) => plugin.alwaysEnabled)
          .map((plugin) => plugin.id),
      ),
    [loadedPlugins],
  );

  const [localCustomizeOpen, setLocalCustomizeOpen] = useState(false);
  const [disablePending, setDisablePending] = useState(false);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const shouldRestoreFocusRef = useRef(false);

  const isCustomizing =
    compact && compactCustomizeMode !== undefined
      ? compactCustomizeMode
      : localCustomizeOpen;

  const updateCustomizeOpen = useCallback(
    (nextOpen: boolean) => {
      if (!compact || compactCustomizeMode === undefined) {
        setLocalCustomizeOpen(nextOpen);
      }
      if (compact) {
        onCompactCustomizeModeChange?.(nextOpen);
      }
    },
    [compact, compactCustomizeMode, onCompactCustomizeModeChange],
  );

  const { check, setTurningOn, turningOn, turnOn } = offer;

  const openCustomize = useCallback(() => {
    check();
    updateCustomizeOpen(true);
  }, [check, updateCustomizeOpen]);

  useEffect(() => {
    if (turningOn === null || !sitesLoaded) return;
    setTurningOn(null);
    if (turningOn !== "page") return;
    onNavigate?.();
    void navigate(getPluginPanelRoutePath(SITES_ROW));
  }, [navigate, onNavigate, setTurningOn, sitesLoaded, turningOn]);

  useEffect(() => {
    if (isCustomizing || !shouldRestoreFocusRef.current) return;
    shouldRestoreFocusRef.current = false;
    wrapperRef.current
      ?.querySelector<HTMLElement>(
        `[data-testid="${MORE_MENU_TRIGGER_TEST_ID}"]`,
      )
      ?.focus();
  }, [isCustomizing]);

  const disablePluginRow = useCallback(
    async (row: PluginSidebarNavRow) => {
      setDisablePending(true);
      try {
        await setPluginEnabled(row.chrome.pluginId, false, onNavigate);
        appToast.success(`${row.title} disabled`);
      } catch (failure) {
        appToast.error(`Failed to disable ${row.title}`, {
          description: formatPluginError(failure),
        });
      } finally {
        await invalidatePluginList({ queryClient: appQueryClient });
        setDisablePending(false);
      }
    },
    [onNavigate, setPluginEnabled],
  );

  const hiddenRows = useMemo(() => {
    const shownKeys = new Set(visibleKeys);
    const list = ordered.filter(
      (row) => !shownKeys.has(getPluginNavPanelKey(row)),
    );
    return sitesOffered ? [...list, SITES_PLACEHOLDER_ROW] : list;
  }, [ordered, sitesOffered, visibleKeys]);

  const orderedKeys = useMemo(
    () => ordered.map(getPluginNavPanelKey),
    [ordered],
  );

  const handleInlineDragEnd = useCallback(
    (event: DragEndEvent) => {
      if (
        !event.over ||
        typeof event.active.id !== "string" ||
        typeof event.over.id !== "string"
      ) {
        return;
      }
      const reordered = reorderStoredOrder({
        activeId: event.active.id,
        overId: event.over.id,
        order: normalizedOrder,
        visibleIds: visibleKeys,
      });
      if (reordered) persist(reordered, normalizedVisibleKeys);
    },
    [normalizedOrder, normalizedVisibleKeys, persist, visibleKeys],
  );

  const { dndContextProps, onClickCapture } = useSidebarReorderDnd({
    onDragEnd: handleInlineDragEnd,
  });

  const handleCustomizeDrop = useCallback(
    (activeKey: string, overKey: string) => {
      const reordered = reorderStoredOrder({
        activeId: activeKey,
        overId: overKey,
        order: normalizedOrder,
        visibleIds: orderedKeys,
      });
      if (reordered) {
        persist(reordered, normalizedVisibleKeys ?? visibleKeys);
      }
    },
    [normalizedOrder, normalizedVisibleKeys, orderedKeys, persist, visibleKeys],
  );

  const activateRow = useCallback(
    (row: SidebarNavRow, modifiers: SidebarNavActivationModifiers) => {
      if (!isPluginNavRow(row)) {
        row.onActivate(modifiers);
        return;
      }
      if (row === SITES_PLACEHOLDER_ROW) {
        void turnOn("page");
        return;
      }
      if (modifiers.metaKey || modifiers.ctrlKey) {
        splitActions.openInSplit({
          content: {
            kind: "plugin-panel",
            pluginId: row.chrome.pluginId,
            panelPath: row.chrome.path,
            subPath: "",
          },
          enabled: splitEnabled,
          label: row.title,
          onNavigate,
        });
        return;
      }
      onNavigate?.();
      void navigate(
        getPluginPanelRoutePath({
          pluginId: row.chrome.pluginId,
          path: row.chrome.path,
        }),
      );
    },
    [navigate, onNavigate, splitActions, splitEnabled, turnOn],
  );

  if (isCustomizing) {
    return (
      <div
        ref={wrapperRef}
        className={cn(
          "px-2 py-2",
          compact ? "flex min-h-0 flex-1 flex-col" : "shrink-0",
        )}
        data-testid="plugin-nav-sidebar-items"
        data-sidebar-navigation-customize-mode="true"
      >
        <SidebarNavCustomizePanel
          variant={compact ? "compact" : "card"}
          rows={sitesOffered ? [...ordered, SITES_PLACEHOLDER_ROW] : ordered}
          visibleKeys={visibleKeys}
          onActivate={activateRow}
          onDone={() => {
            shouldRestoreFocusRef.current = true;
            updateCustomizeOpen(false);
          }}
          onExit={() => updateCustomizeOpen(false)}
          onDragEnd={handleCustomizeDrop}
          onVisibleChange={(key, nextVisible) => {
            if (sitesOffered && key === SITES_ROW_KEY) {
              void turnOn("row");
            } else {
              setPanelVisibility(key, nextVisible);
            }
          }}
        />
      </div>
    );
  }

  const reorderDisabled = ordered.length < 2;
  const hideRow = (key: string) => setPanelVisibility(key, false);

  return (
    <div
      ref={wrapperRef}
      className="relative shrink-0 space-y-0.5 px-2 py-2"
      data-testid="plugin-nav-sidebar-items"
      onClickCapture={onClickCapture}
    >
      <DndContext {...dndContextProps}>
        <SortableContext
          items={visibleKeys}
          strategy={verticalListSortingStrategy}
        >
          {visible.map((row) =>
            isPluginNavRow(row) ? (
              <SortablePluginNavRow
                key={getPluginNavPanelKey(row)}
                row={row}
                pathname={pathname}
                onNavigate={onNavigate}
                splitEnabled={splitEnabled}
                disablePending={disablePending}
                alwaysEnabledPluginIds={alwaysEnabledIds}
                onHide={hideRow}
                onDisable={(target) => void disablePluginRow(target)}
                reorderDisabled={reorderDisabled}
              />
            ) : (
              <BuiltInNavRow
                key={getPluginNavPanelKey(row)}
                row={row}
                onHide={hideRow}
                onCustomize={openCustomize}
              />
            ),
          )}
        </SortableContext>
      </DndContext>
      {hiddenRows.length > 0 ? (
        <SidebarMoreOverflowRow
          hiddenRows={hiddenRows}
          onActivate={activateRow}
          onCustomize={openCustomize}
        />
      ) : null}
    </div>
  );
}

export function ResourceNavSidebarItem({
  icon,
  title,
  badge,
  routePath,
  isRouteActive,
  onNavigate,
}: {
  icon: IconName;
  title: string;
  badge?: ReactNode;
  routePath: string;
  isRouteActive: (pathname: string) => boolean;
  onNavigate?: () => void;
}) {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const active = isRouteActive(pathname);

  return (
    <Button
      type="button"
      size="sm"
      variant="ghost"
      aria-current={active ? "page" : undefined}
      className={cn(
        PROJECT_LIST_ACTION_BUTTON_CLASS,
        "w-full",
        active && "bg-sidebar-accent text-sidebar-foreground",
      )}
      onClick={() => {
        onNavigate?.();
        void navigate(routePath);
      }}
    >
      <Icon name={icon} aria-hidden="true" />
      <span className="min-w-0 truncate text-left">{title}</span>
      {badge}
    </Button>
  );
}
