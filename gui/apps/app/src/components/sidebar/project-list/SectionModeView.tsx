import { useMemo } from "react";
import {
  buildSidebarEntitySectionId,
  type SidebarSectionDefinition,
} from "@cloudroom/client-core";
import {
  ThreadSectionMoveProvider,
  type ThreadSectionMoveDestination,
} from "@/components/thread/ThreadSectionMoveProvider";
import { ChronologicalSectionThreadSections } from "../ProjectRow";
import type { SidebarSectionId } from "../sidebarCollapsedAtoms";
import { useSidebarModeSectionOrder } from "../useSidebarModeSectionOrder";
import { resolveProjectThreadListState } from "./comparators";
import type { SidebarModeCommonProps } from "./EntityBoard";

export interface SectionModeSectionsProps extends SidebarModeCommonProps {
  sections: readonly SidebarSectionDefinition[];
  onCreateThreadInSection: (sectionId: string) => void;
  onRemoveSection: (section: SidebarSectionDefinition) => void;
  onRenameSection: (section: SidebarSectionDefinition) => void;
}

function buildMoveMenuDestinations(
  order: readonly SidebarSectionId[],
  sections: readonly SidebarSectionDefinition[],
  looseLabel: string,
): ThreadSectionMoveDestination[] {
  const destinationsByKey = new Map<
    SidebarSectionId,
    ThreadSectionMoveDestination
  >([["threads", { label: looseLabel, sectionId: null }]]);

  for (const section of sections) {
    destinationsByKey.set(buildSidebarEntitySectionId("section", section.id), {
      label: section.name,
      sectionId: section.id,
    });
  }

  return order
    .map((id) => destinationsByKey.get(id))
    .filter(
      (entry): entry is ThreadSectionMoveDestination => entry !== undefined,
    );
}

export function SectionModeSections(props: SectionModeSectionsProps) {
  const {
    effectivePinnedThreadIds,
    sections,
    showPinnedSection,
    status,
    threads,
    threadsSection,
  } = props;

  const looseThreads = useMemo(
    () => threads.filter((thread) => !effectivePinnedThreadIds.has(thread.id)),
    [effectivePinnedThreadIds, threads],
  );

  const entitySectionIds = useMemo(
    () => sections.map((s) => buildSidebarEntitySectionId("section", s.id)),
    [sections],
  );

  const { order, onOrderChange } = useSidebarModeSectionOrder({
    mode: "chronological",
    entitySectionIds,
    showPinnedSection,
  });

  const moveDestinations = useMemo(
    () => buildMoveMenuDestinations(order, sections, threadsSection.label),
    [order, sections, threadsSection.label],
  );

  const builtInSections = {
    pinned: props.pinnedSection,
    threads: threadsSection,
    collapsedSectionIds: props.collapsedSectionIds,
    onToggleCollapsed: props.onToggleCollapsed,
  };

  return (
    <ThreadSectionMoveProvider destinations={moveDestinations}>
      <ChronologicalSectionThreadSections
        threadListState={resolveProjectThreadListState(status, looseThreads)}
        compareThreadsForSection={props.compareThreadsForSection}
        sections={sections}
        selectedThreadId={props.selectedThreadId}
        collapsedThreadIds={props.collapsedThreadIds}
        onProjectSelect={props.onProjectSelect}
        onCreateThreadInSection={props.onCreateThreadInSection}
        onRenameSection={props.onRenameSection}
        onRemoveSection={props.onRemoveSection}
        onToggleThreadCollapsed={props.onToggleThreadCollapsed}
        topLevelSectionOrder={order}
        onTopLevelSectionOrderChange={onOrderChange}
        pinnedReorderPending={props.pinnedReorderPending}
        pinnedRootNodes={props.pinnedRootNodes}
        pinnedThreads={props.pinnedThreads}
        onReorderPinnedThread={props.onReorderPinnedThread}
        builtInSections={builtInSections}
      />
    </ThreadSectionMoveProvider>
  );
}
