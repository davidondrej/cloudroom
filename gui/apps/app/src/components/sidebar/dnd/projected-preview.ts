import {
  buildSidebarEntitySectionId,
  CHRONOLOGICAL_CONTAINER_ID,
  type ProjectThreadItem,
  type ProjectThreadNode,
  type SidebarSectionDefinition,
  type SidebarSectionId,
} from "@cloudroom/client-core";
import type { ThreadListEntry } from "@cloudroom/domain";
import { useMemo } from "react";
import {
  resolveSidebarDropPreviewPlacement,
  type SidebarDropPreviewTarget,
} from "../sidebarDropPreviewPlacement";
import type { SidebarSectionComparator } from "../sidebarSectionSort";
import { PINNED_THREAD_PARENT_KEY, type SectionThreadDndState } from "./types";

export function isDraggingPinnedWithinPinnedSection(input: {
  activeThreadId: string | undefined;
  dragOverParentKey: string | null;
  pinnedThreads: readonly Pick<ThreadListEntry, "id">[];
}): boolean {
  if (input.dragOverParentKey !== PINNED_THREAD_PARENT_KEY) {
    return false;
  }
  const activeId = input.activeThreadId;
  if (!activeId) {
    return false;
  }
  for (const pinned of input.pinnedThreads) {
    if (pinned.id === activeId) return true;
  }
  return false;
}

function buildContainerOrGroupTarget(
  groups: boolean,
  parentKey: string,
  sectionId: string | null,
  items: readonly ProjectThreadItem[],
): SidebarDropPreviewTarget {
  return groups
    ? { kind: "group", parentKey, items }
    : { kind: "container", parentKey, sectionId };
}

export function deriveDropPreviewTarget(input: {
  dragOverParentKey: string | null;
  groups: boolean;
  nestTarget: SectionThreadDndState["nestTarget"];
  reorderTarget: SectionThreadDndState["reorderTarget"];
  rootItems: readonly ProjectThreadItem[];
}): SidebarDropPreviewTarget | null {
  if (input.nestTarget?.state === "valid") {
    return { kind: "nest", parentThreadId: input.nestTarget.threadId };
  }

  const destination = input.dragOverParentKey;
  if (!destination) {
    return null;
  }

  if (destination === PINNED_THREAD_PARENT_KEY) {
    return input.reorderTarget === null
      ? { kind: "pinned", parentKey: PINNED_THREAD_PARENT_KEY }
      : null;
  }

  if (destination === CHRONOLOGICAL_CONTAINER_ID) {
    const looseOnly = input.groups
      ? input.rootItems.filter((item) => item.kind !== "section")
      : input.rootItems;
    return buildContainerOrGroupTarget(
      input.groups,
      CHRONOLOGICAL_CONTAINER_ID,
      null,
      looseOnly,
    );
  }

  const sectionMatch = input.rootItems.find(
    (item): item is Extract<ProjectThreadItem, { kind: "section" }> =>
      item.kind === "section" && item.group.key === destination,
  );
  if (!sectionMatch) {
    return null;
  }

  return buildContainerOrGroupTarget(
    input.groups,
    sectionMatch.group.key,
    sectionMatch.group.id,
    sectionMatch.group.items,
  );
}

export interface RenderedSectionDndParams {
  compareThreadsForSection: SidebarSectionComparator;
  draftThreadIds: ReadonlySet<string>;
  groups?: boolean;
  pinnedRootNodes: readonly ProjectThreadNode[];
  pinnedThreads: readonly ThreadListEntry[];
  rootItems: readonly ProjectThreadItem[];
  sectionDnd: SectionThreadDndState | null;
  sections: readonly SidebarSectionDefinition[];
  threads: readonly ThreadListEntry[];
}

function computeDropPreview(
  activeThread: ThreadListEntry,
  params: RenderedSectionDndParams,
  dnd: SectionThreadDndState,
) {
  const target = deriveDropPreviewTarget({
    dragOverParentKey: dnd.dragOverParentKey,
    groups: params.groups === true,
    nestTarget: dnd.nestTarget,
    reorderTarget: dnd.reorderTarget,
    rootItems: params.rootItems,
  });
  if (!target) return null;

  const comparatorKey: SidebarSectionId =
    target.kind === "group" && target.parentKey !== CHRONOLOGICAL_CONTAINER_ID
      ? (target.parentKey as SidebarSectionId)
      : "threads";

  return resolveSidebarDropPreviewPlacement({
    activeThread,
    compareThreads: params.compareThreadsForSection(comparatorKey),
    compareSectionThreads: (sectionId) =>
      params.compareThreadsForSection(
        buildSidebarEntitySectionId("section", sectionId),
      ),
    draftThreadIds: params.draftThreadIds,
    pinnedRootNodes: params.pinnedRootNodes,
    sections: params.sections,
    target,
    threads: params.threads,
  });
}

export function useProjectedSectionThreadDnd(
  params: RenderedSectionDndParams,
): SectionThreadDndState | null {
  const {
    compareThreadsForSection,
    draftThreadIds,
    groups,
    pinnedRootNodes,
    pinnedThreads,
    rootItems,
    sectionDnd,
    sections,
    threads,
  } = params;

  return useMemo<SectionThreadDndState | null>(() => {
    if (!sectionDnd) return null;
    const active = sectionDnd.activeThread;

    if (
      isDraggingPinnedWithinPinnedSection({
        activeThreadId: active?.id,
        dragOverParentKey: sectionDnd.dragOverParentKey,
        pinnedThreads,
      })
    ) {
      return { ...sectionDnd, dragOverParentKey: null, dropPreview: null };
    }
    if (!active) return sectionDnd;

    const dropPreview = computeDropPreview(
      active,
      {
        compareThreadsForSection,
        draftThreadIds,
        groups,
        pinnedRootNodes,
        pinnedThreads,
        rootItems,
        sectionDnd,
        sections,
        threads,
      },
      sectionDnd,
    );
    return { ...sectionDnd, dropPreview };
  }, [
    compareThreadsForSection,
    draftThreadIds,
    groups,
    pinnedRootNodes,
    pinnedThreads,
    rootItems,
    sectionDnd,
    sections,
    threads,
  ]);
}
