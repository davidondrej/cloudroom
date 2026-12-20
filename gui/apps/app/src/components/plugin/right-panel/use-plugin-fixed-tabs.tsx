import { useCallback, useMemo } from "react";
import { jsonValueSchema } from "@cloudroom/domain";
import type { PluginFixedTabDeclaration } from "@cloudroom/plugin-sdk";
import { useAtomValue, useStore } from "jotai";
import type { SecondaryPanelFixedTab } from "@/components/right-panel/shell/panel-shell";
import {
  createPluginPageFixedPanelTab,
  type FixedPanelTabsState,
  type PluginPageFixedPanelTab,
} from "@/components/right-panel/store/tab-model";
import { activateSecondaryPanelTabInState } from "@/components/right-panel/store/tab-ops";
import {
  AppFixedTabTargetProvider,
  getPluginFixedTabOwnerId,
  openAppFixedTabFromDestinations,
  type AppFixedTabDestination,
  type AppFixedTabTargetState,
} from "@/lib/app-fixed-tab-navigation";
import type { PluginNavPanelSlot } from "@/lib/plugin-slots";
import { PluginIcon } from "../PluginIcon";
import { PluginSlotMount } from "../PluginSlotMount";
import { createPluginRemountKey } from "../plugin-runtime-helpers";
import { buildFixedTabTargetKey, fixedTabTargetAtomFamily } from "./state";

function PluginFixedTabBody({
  fixedTabOwnerId,
  isOpen,
  panelGeneration,
  panelId,
  panelStateId,
  pluginId,
  declaration,
  subPath,
}: {
  fixedTabOwnerId: string;
  isOpen: boolean;
  panelGeneration: number;
  panelId: string;
  panelStateId: string;
  pluginId: string;
  declaration: PluginFixedTabDeclaration;
  subPath: string;
}) {
  const atomStore = useStore();
  const targetAtom = fixedTabTargetAtomFamily(
    buildFixedTabTargetKey(panelStateId, declaration.id),
  );
  const snapshot = useAtomValue(targetAtom);

  const targetState = useMemo<AppFixedTabTargetState | null>(() => {
    if (snapshot === null) return null;
    const activeSequence = snapshot.sequence;
    return {
      ...snapshot,
      ownerId: fixedTabOwnerId,
      tabId: declaration.id,
      clear: () => {
        atomStore.set(targetAtom, (prev) =>
          prev?.sequence === activeSequence ? null : prev,
        );
      },
    };
  }, [atomStore, declaration.id, fixedTabOwnerId, snapshot, targetAtom]);

  if (!isOpen) return null;

  const TabComponent = declaration.component;
  return (
    <PluginSlotMount
      key={createPluginRemountKey(
        { pluginId, id: declaration.id, generation: panelGeneration },
        { suffix: [panelId] },
      )}
      pluginId={pluginId}
      slotKind="navPanelFixedTab"
      slotId={declaration.id}
      instanceId={panelId}
    >
      <AppFixedTabTargetProvider state={targetState}>
        <TabComponent subPath={subPath} />
      </AppFixedTabTargetProvider>
    </PluginSlotMount>
  );
}

function validateAndStoreTarget(args: {
  declaration: PluginFixedTabDeclaration;
  panelStateId: string;
  rawTarget: unknown;
  store: ReturnType<typeof useStore>;
}): boolean {
  const parsed = jsonValueSchema.safeParse(args.rawTarget);
  const validator = args.declaration.experimental_target;
  if (!parsed.success || validator === undefined) return false;

  try {
    if (!validator.validate(parsed.data)) return false;
  } catch {
    return false;
  }

  const targetAtom = fixedTabTargetAtomFamily(
    buildFixedTabTargetKey(args.panelStateId, args.declaration.id),
  );
  args.store.set(targetAtom, (prev) => ({
    sequence: (prev?.sequence ?? 0) + 1,
    target: parsed.data,
  }));
  return true;
}

export function buildPluginFixedViewTabs(
  panel: PluginNavPanelSlot | null,
  panelPath: string,
  pluginId: string,
): readonly PluginPageFixedPanelTab[] {
  const pageId = panel?.id ?? panelPath;
  return (panel?.fixedTabs ?? []).map((declaration) =>
    createPluginPageFixedPanelTab({
      fixedTabId: declaration.id,
      pageId,
      pluginId,
    }),
  );
}

export function usePluginFixedTabs({
  pluginId,
  panelPath,
  panel,
  fixedViewTabs,
  panelStateId,
  subPath,
  isOpen,
  updatePanelState,
  revealPanel,
}: {
  pluginId: string;
  panelPath: string;
  panel: PluginNavPanelSlot | null;
  fixedViewTabs: readonly PluginPageFixedPanelTab[];
  panelStateId: string;
  subPath: string;
  isOpen: boolean;
  updatePanelState: (
    updater: (state: FixedPanelTabsState) => FixedPanelTabsState,
  ) => void;
  revealPanel: () => void;
}) {
  const atomStore = useStore();
  const pageId = panel?.id ?? panelPath;
  const fixedTabOwnerId = getPluginFixedTabOwnerId(pluginId, pageId);

  const fixedTabById = useMemo(
    () => new Map(fixedViewTabs.map((tab) => [tab.fixedTabId, tab])),
    [fixedViewTabs],
  );

  const destinations = useMemo<readonly AppFixedTabDestination[]>(() => {
    const declarations = panel?.fixedTabs ?? [];
    const list: AppFixedTabDestination[] = [];
    for (const declaration of declarations) {
      const viewTab = fixedTabById.get(declaration.id);
      if (!viewTab) continue;

      list.push({
        tab: { ownerId: fixedTabOwnerId, tabId: declaration.id },
        open: (rawTarget) => {
          if (rawTarget !== undefined) {
            const accepted = validateAndStoreTarget({
              declaration,
              panelStateId,
              rawTarget,
              store: atomStore,
            });
            if (!accepted) return false;
          }
          updatePanelState((state) =>
            activateSecondaryPanelTabInState(state, viewTab.id),
          );
          revealPanel();
          return true;
        },
      });
    }
    return list;
  }, [
    atomStore,
    fixedTabById,
    fixedTabOwnerId,
    panel?.fixedTabs,
    panelStateId,
    revealPanel,
    updatePanelState,
  ]);

  const openFixedTab = useCallback(
    (intent: Parameters<typeof openAppFixedTabFromDestinations>[1]) =>
      openAppFixedTabFromDestinations(destinations, intent),
    [destinations],
  );

  const fixedTabs = useMemo<readonly SecondaryPanelFixedTab[]>(() => {
    const declarations = panel?.fixedTabs ?? [];
    const entries: SecondaryPanelFixedTab[] = [];
    for (const declaration of declarations) {
      const viewTab = fixedTabById.get(declaration.id);
      if (!viewTab) continue;

      entries.push({
        ariaLabel: declaration.title,
        contentFillsRegion: declaration.layout === "flush",
        label: declaration.title,
        leadingVisual: (
          <PluginIcon
            pluginId={pluginId}
            icon={declaration.icon}
            className="size-3.5"
          />
        ),
        onSelect: () => {
          openFixedTab({
            surface: { kind: "current" },
            tab: { ownerId: fixedTabOwnerId, tabId: declaration.id },
          });
        },
        renderContent: () =>
          panel === null ? null : (
            <PluginFixedTabBody
              fixedTabOwnerId={fixedTabOwnerId}
              isOpen={isOpen}
              panelGeneration={panel.generation}
              panelId={panel.id}
              panelStateId={panelStateId}
              pluginId={pluginId}
              declaration={declaration}
              subPath={subPath}
            />
          ),
        tab: viewTab,
        title: declaration.title,
      });
    }
    return entries;
  }, [
    fixedTabById,
    fixedTabOwnerId,
    isOpen,
    openFixedTab,
    panel,
    panelStateId,
    pluginId,
    subPath,
  ]);

  return { fixedTabs, openFixedTab };
}
