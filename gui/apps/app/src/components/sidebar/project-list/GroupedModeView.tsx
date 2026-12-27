import { useMemo, type ReactNode } from "react";
import {
  buildHarnessThreadGroups,
  buildMachineThreadGroups,
  buildProjectThreadGroups,
  buildSidebarEntitySectionId,
  getCollapsedChildActivity,
  isSidebarProjectThread,
} from "@cloudroom/client-core";
import { useHosts } from "@/hooks/queries/host-queries";
import { useSystemProviders } from "@/hooks/queries/system-queries";
import { SortableSidebarSection } from "../BuiltInSidebarSection";
import { ProjectThreadTree, type ProjectThreadListState } from "../ProjectRow";
import {
  sidebarCollapsedHarnessesAtom,
  sidebarCollapsedMachinesAtom,
  type SidebarSectionId,
} from "../sidebarCollapsedAtoms";
import { buildGroupSectionItem } from "./comparators";
import {
  EntityBoard,
  useCollapsedKeySet,
  type GroupedSidebarMode,
  type SidebarModeCommonProps,
} from "./EntityBoard";

const COLLAPSED_ATOM_FOR_MODE = {
  machine: sidebarCollapsedMachinesAtom,
  harness: sidebarCollapsedHarnessesAtom,
} satisfies Record<GroupedSidebarMode, typeof sidebarCollapsedMachinesAtom>;

export interface GroupedModeSectionsProps extends SidebarModeCommonProps {
  draftThreadIds: ReadonlySet<string>;
  renderSectionDisplayOptions: (
    sectionId: SidebarSectionId,
    label: string,
  ) => ReactNode;
  isSectionDisplayOptionsOpen: (sectionId: SidebarSectionId) => boolean;
  mode: GroupedSidebarMode;
}

export function GroupedModeSections({
  effectivePinnedThreadIds,
  isSectionDisplayOptionsOpen,
  mode,
  renderSectionDisplayOptions,
  threads,
  ...common
}: GroupedModeSectionsProps) {
  const { compareThreadsForSection, draftThreadIds } = common;
  const { data: hosts } = useHosts({ enabled: mode === "machine" });
  const { data: providers } = useSystemProviders({
    enabled: mode === "harness",
  });
  const { collapsedKeys, toggleKey } = useCollapsedKeySet(
    COLLAPSED_ATOM_FOR_MODE[mode],
  );

  const visibleThreads = useMemo(
    () =>
      threads.filter(
        (t) => !effectivePinnedThreadIds.has(t.id) && isSidebarProjectThread(t),
      ),
    [effectivePinnedThreadIds, threads],
  );

  const grouped = useMemo(() => {
    const raw =
      mode === "machine"
        ? buildMachineThreadGroups(visibleThreads, hosts ?? [])
        : buildHarnessThreadGroups(visibleThreads, providers ?? []);

    const ids: SidebarSectionId[] = [];
    const entriesById = new Map<
      SidebarSectionId,
      {
        key: string;
        label: string;
        activity: ReturnType<typeof getCollapsedChildActivity>;
        threadListState: Extract<ProjectThreadListState, { status: "ready" }>;
      }
    >();
    const groupItems = [];
    const itemsById = new Map<
      SidebarSectionId,
      ReturnType<typeof buildGroupSectionItem>["group"]["items"]
    >();

    for (const group of raw) {
      const sectionId = buildSidebarEntitySectionId(mode, group.key);
      ids.push(sectionId);
      const threadListState: Extract<
        ProjectThreadListState,
        { status: "ready" }
      > = {
        status: "ready",
        threads: group.threads,
      };
      entriesById.set(sectionId, {
        key: group.key,
        label: group.label,
        activity: getCollapsedChildActivity(group.threads, draftThreadIds),
        threadListState,
      });
      const built = buildGroupSectionItem(
        group.key,
        sectionId,
        group.label,
        group.threads,
        compareThreadsForSection(sectionId),
        draftThreadIds,
      );
      groupItems.push(built);
      itemsById.set(sectionId, built.group.items);
    }

    return { ids, entriesById, groupItems, itemsById };
  }, [
    compareThreadsForSection,
    draftThreadIds,
    hosts,
    mode,
    providers,
    visibleThreads,
  ]);

  const fallbackCompare = compareThreadsForSection("threads");
  const fallbackItems = useMemo(
    () =>
      grouped.ids.length === 0
        ? buildProjectThreadGroups(
            visibleThreads,
            fallbackCompare,
            draftThreadIds,
          )
        : [],
    [draftThreadIds, fallbackCompare, grouped.ids.length, visibleThreads],
  );

  return (
    <EntityBoard
      {...common}
      mode={mode}
      threads={visibleThreads}
      entitySectionIds={grouped.ids}
      entityGroupItems={grouped.groupItems}
      hasThreadsSection={grouped.ids.length === 0}
      looseThreads={visibleThreads}
      looseItems={fallbackItems}
      renderEntity={({
        consumeClickSuppression,
        progressiveDisclosureEnabled,
        reorderDisabled,
        sectionId,
      }) => {
        const entry = grouped.entriesById.get(sectionId);
        if (!entry) return null;
        return (
          <SortableSidebarSection
            key={sectionId}
            id={sectionId}
            label={entry.label}
            disabled={reorderDisabled}
            actions={renderSectionDisplayOptions(sectionId, entry.label)}
            actionsOpen={isSectionDisplayOptionsOpen(sectionId)}
            actionsMobileAlways
            collapsedActivity={entry.activity}
            collapsedThreads={entry.threadListState.threads}
            collapseControl={{
              isCollapsed: collapsedKeys.has(entry.key),
              onToggleCollapsed: () => toggleKey(entry.key),
            }}
            consumeClickSuppression={consumeClickSuppression}
          >
            <ProjectThreadTree
              dndParentKey={sectionId}
              rootItems={grouped.itemsById.get(sectionId)}
              threadListState={entry.threadListState}
              progressiveDisclosureEnabled={progressiveDisclosureEnabled}
              compareThreads={compareThreadsForSection(sectionId)}
              selectedThreadId={common.selectedThreadId}
              collapsedThreadIds={common.collapsedThreadIds}
              onProjectSelect={common.onProjectSelect}
              onToggleThreadCollapsed={common.onToggleThreadCollapsed}
            />
          </SortableSidebarSection>
        );
      }}
    />
  );
}
