import { useCallback, useMemo, type ReactNode } from "react";
import { useAtom } from "jotai";
import type { ThreadSectionResponse } from "@cloudroom/server-contract";
import type { ThreadListEntry } from "@cloudroom/domain";
import {
  CHRONOLOGICAL_CONTAINER_ID,
  getCollapsedChildActivity,
  type ProjectThreadItem,
  type ProjectThreadNode,
} from "@cloudroom/client-core";
import type { ConnectionAwareQueryStatus } from "@/hooks/queries/connection-aware-query-state";
import { useSystemConfig } from "@/hooks/queries/system-queries";
import {
  renderBuiltInSidebarSection,
  type BuiltInSidebarSectionOptions,
  type BuiltInSidebarSectionOptionsById,
} from "../BuiltInSidebarSection";
import type { PinnedThreadTreeProps } from "../PinnedThreadTree";
import { ProjectThreadTree } from "../ProjectRow";
import { ReorderableSidebarSectionOrderList } from "../ReorderableSidebarSectionOrderList";
import type {
  collapsedProjectIdsAtom,
  CollapsibleSidebarSectionId,
  SidebarOrganizationMode,
  SidebarSectionId,
} from "../sidebarCollapsedAtoms";
import type { SidebarSectionComparator } from "../sidebarSectionSort";
import { useRenderedSectionThreadDnd } from "../useRenderedSectionThreadDnd";
import { useSectionThreadDnd } from "../useSectionThreadDnd";
import { useSidebarModeSectionOrder } from "../useSidebarModeSectionOrder";
import { resolveProjectThreadListState, toggleIdInList } from "./comparators";

const EMPTY_SECTIONS: readonly ThreadSectionResponse[] = [];

export type GroupedSidebarMode = "machine" | "harness";

export interface SidebarModeCommonProps {
  collapsedSectionIds: ReadonlySet<CollapsibleSidebarSectionId>;
  collapsedThreadIds: Set<string>;
  compareThreadsForSection: SidebarSectionComparator;
  effectivePinnedThreadIds: ReadonlySet<string>;
  onProjectSelect?: () => void;
  onReorderPinnedThread: NonNullable<
    PinnedThreadTreeProps["onReorderPinnedRoot"]
  >;
  onToggleCollapsed: (id: CollapsibleSidebarSectionId) => void;
  onToggleThreadCollapsed: (id: string) => void;
  pinnedReorderPending: boolean;
  pinnedRootNodes: readonly ProjectThreadNode[];
  pinnedSection: BuiltInSidebarSectionOptions;
  pinnedThreads: readonly ThreadListEntry[];
  selectedThreadId?: string;
  showPinnedSection: boolean;
  status: ConnectionAwareQueryStatus;
  threads: ThreadListEntry[];
  threadsSection: Omit<BuiltInSidebarSectionOptions, "content">;
}

export function useCollapsedKeySet(atom: typeof collapsedProjectIdsAtom): {
  collapsedKeys: ReadonlySet<string>;
  toggleKey: (id: string) => void;
} {
  const [ids, setIds] = useAtom(atom);
  const collapsedKeys = useMemo(() => new Set(ids), [ids]);
  const toggleKey = useCallback(
    (id: string) => setIds((prev) => toggleIdInList(prev, id)),
    [setIds],
  );
  return { collapsedKeys, toggleKey };
}

export interface EntityBoardRenderArgs {
  consumeClickSuppression: () => boolean;
  progressiveDisclosureEnabled: boolean;
  reorderDisabled: boolean;
  sectionId: SidebarSectionId;
}

export interface EntityBoardProps extends Omit<
  SidebarModeCommonProps,
  "effectivePinnedThreadIds"
> {
  draftThreadIds: ReadonlySet<string>;
  entityGroupItems: readonly Extract<ProjectThreadItem, { kind: "section" }>[];
  entitySectionIds: readonly SidebarSectionId[];
  hasThreadsSection: boolean;
  looseItems: readonly ProjectThreadItem[];
  looseProjectId?: string;
  looseThreads: ThreadListEntry[];
  mode: Exclude<SidebarOrganizationMode, "chronological">;
  projectMoves?: boolean;
  renderEntity: (args: EntityBoardRenderArgs) => ReactNode;
}

function useEntityBoardDnd(props: EntityBoardProps) {
  const {
    collapsedThreadIds,
    compareThreadsForSection,
    draftThreadIds,
    entityGroupItems,
    entitySectionIds,
    hasThreadsSection,
    looseItems,
    mode,
    onReorderPinnedThread,
    onToggleThreadCollapsed,
    pinnedReorderPending,
    pinnedRootNodes,
    pinnedThreads,
    projectMoves = false,
    showPinnedSection,
    threads,
  } = props;

  const sectionOrder = useSidebarModeSectionOrder({
    mode,
    entitySectionIds,
    hasThreadsSection,
    showPinnedSection,
  });

  const allRootItems = useMemo<ProjectThreadItem[]>(
    () => [...looseItems, ...entityGroupItems],
    [entityGroupItems, looseItems],
  );

  const ensureExpanded = useCallback(
    (threadId: string) => {
      if (collapsedThreadIds.has(threadId)) {
        onToggleThreadCollapsed(threadId);
      }
    },
    [collapsedThreadIds, onToggleThreadCollapsed],
  );

  const sectionDnd = useSectionThreadDnd({
    containerId: CHRONOLOGICAL_CONTAINER_ID,
    enabled: true,
    rootItems: allRootItems,
    topLevelSectionOrder: sectionOrder.persistedOrder,
    onTopLevelSectionOrderChange: sectionOrder.onOrderChange,
    onExpandThread: ensureExpanded,
    groups: true,
    projectMoves,
    pinnedReorderPending,
    pinnedThreads,
    pinnedRootNodes,
    onReorderPinnedThread,
  });

  const renderedDnd = useRenderedSectionThreadDnd({
    compareThreadsForSection,
    draftThreadIds,
    groups: true,
    pinnedRootNodes,
    pinnedThreads,
    rootItems: allRootItems,
    sectionDnd,
    sections: EMPTY_SECTIONS,
    threads,
  });

  return { order: sectionOrder.order, threadDnd: renderedDnd };
}

export function EntityBoard(props: EntityBoardProps) {
  const progressiveDisclosureEnabled =
    useSystemConfig().data?.experiments.sidebarProgressiveDisclosure ?? false;
  const { order, threadDnd } = useEntityBoardDnd(props);

  const looseTree = (
    <ProjectThreadTree
      projectId={props.looseProjectId}
      dndParentKey={CHRONOLOGICAL_CONTAINER_ID}
      rootItems={props.looseItems}
      threadListState={resolveProjectThreadListState(
        props.status,
        props.looseThreads,
      )}
      progressiveDisclosureEnabled={progressiveDisclosureEnabled}
      selectedThreadId={props.selectedThreadId}
      collapsedThreadIds={props.collapsedThreadIds}
      compareThreads={props.compareThreadsForSection("threads")}
      onProjectSelect={props.onProjectSelect}
      onToggleThreadCollapsed={props.onToggleThreadCollapsed}
    />
  );

  const builtInSections: BuiltInSidebarSectionOptionsById = {
    pinned: props.pinnedSection,
    threads: {
      ...props.threadsSection,
      activity: getCollapsedChildActivity(
        props.looseThreads,
        props.draftThreadIds,
      ),
      collapsedThreads: props.looseThreads,
      content: looseTree,
    },
  };

  const reorderDisabled = order.length < 2;

  return (
    <ReorderableSidebarSectionOrderList order={order} threadDnd={threadDnd}>
      {(sectionId, consumeClickSuppression) => {
        const builtIn = renderBuiltInSidebarSection({
          sectionId,
          sections: builtInSections,
          disabled: reorderDisabled,
          collapsedSectionIds: props.collapsedSectionIds,
          onToggleCollapsed: props.onToggleCollapsed,
          consumeClickSuppression,
          showPinnedSection: props.showPinnedSection,
        });
        if (builtIn !== undefined) return builtIn;
        return props.renderEntity({
          consumeClickSuppression,
          progressiveDisclosureEnabled,
          reorderDisabled,
          sectionId,
        });
      }}
    </ReorderableSidebarSectionOrderList>
  );
}
