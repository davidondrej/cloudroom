import { memo, useCallback, useMemo, useState } from "react";
import { useNavigate } from "react-router";
import { useAtom, useAtomValue } from "jotai";
import type {
  ProjectResponse,
  ThreadSectionResponse,
} from "@cloudroom/server-contract";
import { PERSONAL_PROJECT_ID, type ThreadListEntry } from "@cloudroom/domain";
import {
  buildPinnedSidebarState,
  getCollapsedChildActivity,
  isSidebarProjectThread,
  type ThreadComparator,
} from "@cloudroom/client-core";
import { useThreadTitleMentionResources } from "@/components/thread/ThreadTitleMentions";
import { useReorderPinnedThread } from "@/hooks/mutations/thread-state-mutations";
import { useConnectionAwareQueryState } from "@/hooks/queries/connection-aware-query-state";
import { stripProjectThreads } from "@/hooks/queries/project-queries";
import { isTransientReadError } from "@/hooks/queries/query-helpers";
import { useSidebarNavigation } from "@/hooks/queries/sidebar-navigation-query";
import { usePromptDraftInputThreadIds } from "@/hooks/usePromptDraftStorage";
import { useRouteState } from "@/hooks/useRouteState";
import { reuseEqualObjects, useStableValue } from "@/hooks/useStableValue";
import {
  useSetRootComposeIntent,
  useSetRootComposeProjectId,
} from "@/lib/root-compose-selection";
import { getRootComposeRoutePath } from "@/lib/route-paths";
import { useUiPreferencesReady } from "@/lib/ui-preferences/UiPreferencesSync";
import type { BuiltInSidebarSectionOptions } from "../BuiltInSidebarSection";
import {
  PinnedThreadTree,
  type PinnedThreadTreeProps,
} from "../PinnedThreadTree";
import {
  collapsedSidebarSectionIdsAtom,
  sidebarOrganizationModeAtom,
  type CollapsibleSidebarSectionId,
  type SidebarSectionId,
} from "../sidebarCollapsedAtoms";
import {
  SidebarHeaderActionsProvider,
  SidebarHeaderControls,
} from "../SidebarHeaderControls";
import {
  useSidebarSectionSort,
  type SidebarSectionComparator,
} from "../sidebarSectionSort";
import { useThreadCollapse } from "../useThreadCollapse";
import {
  ProjectListNavigationLoadingState,
  ProjectListShell,
} from "./action-buttons";
import {
  getSidebarThreadComparator,
  isCollapsibleSectionId,
  sanitizeCollapsedSectionIds,
  toggleIdInList,
} from "./comparators";
import {
  ActiveSidebarModeSections,
  GroupedModeSections,
  ProjectModeSections,
  SectionModeSections,
  type SidebarModeCommonProps,
} from "./mode-sections";
import {
  useNormalizeLegacyPreferences,
  useRevealRequestedProjectEffect,
  useRevealSelectedThreadEffect,
} from "./reveal-effects";
import { useSectionCrudDialogs } from "./SectionCrudDialogs";

const EMPTY_PROJECTS: readonly ProjectResponse[] = [];
const EMPTY_SECTIONS: readonly ThreadSectionResponse[] = [];

export interface ProjectListProps {
  onNewProject?: () => void;
  onProjectSelect?: () => void;
  isCreatingProject?: boolean;
}

function useSectionComparatorFactory() {
  const mentionResources = useThreadTitleMentionResources();
  const readSectionSort = useSidebarSectionSort();
  const cache = useMemo(
    () => new Map<string, ThreadComparator>(),
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- changing title mention resources invalidates cached alpha comparators
    [mentionResources],
  );

  const compareThreadsForSection = useCallback<SidebarSectionComparator>(
    (sectionId) => {
      const { sort, direction } = readSectionSort(sectionId);
      const effectiveSort = sort === "manual" ? "updated" : sort;
      const cacheKey = `${effectiveSort}:${direction}`;
      const hit = cache.get(cacheKey);
      if (hit) return hit;
      const built = getSidebarThreadComparator(
        effectiveSort,
        mentionResources,
        direction,
      );
      cache.set(cacheKey, built);
      return built;
    },
    [cache, mentionResources, readSectionSort],
  );

  return {
    compareThreadsForSection,
    isPinnedManualOrder: readSectionSort("pinned").sort === "manual",
  };
}

function ProjectListViewImpl({
  onNewProject,
  onProjectSelect,
  isCreatingProject = false,
}: ProjectListProps) {
  const navigate = useNavigate();
  const setComposeProjectId = useSetRootComposeProjectId();
  const setComposeIntent = useSetRootComposeIntent();
  const { threadId: selectedThreadId } = useRouteState();
  const uiPreferencesReady = useUiPreferencesReady();
  const organizationMode = useAtomValue(sidebarOrganizationModeAtom);

  const navQuery = useSidebarNavigation();
  const nav = navQuery.data;
  const sections = nav?.sections ?? EMPTY_SECTIONS;

  const projects = useStableValue<readonly ProjectResponse[] | undefined>(
    useMemo(() => nav?.projects.map(stripProjectThreads), [nav]),
    reuseEqualObjects,
  );

  const threads = useMemo<ThreadListEntry[]>(() => {
    if (!nav) return [];
    return [
      ...nav.projects.flatMap((p) => p.threads),
      ...nav.personalProject.threads,
    ];
  }, [nav]);

  const threadById = useMemo(
    () => new Map(threads.map((t) => [t.id, t])),
    [threads],
  );
  const draftThreadIds = usePromptDraftInputThreadIds(threads);

  const queryStatus = useConnectionAwareQueryState({
    hasResolvedData: projects !== undefined,
    isFetching: navQuery.isFetching,
    isLoadingError: navQuery.isLoadingError,
    isRecoverableLoadingError: isTransientReadError(navQuery.error),
  });

  // Take `mutate` out: the whole object is new on every render, and passing it on would redraw the Pinned list each time.
  const { isPending: isPinReorderPending, mutate: reorderPinnedThread } =
    useReorderPinnedThread();
  const sectionCrud = useSectionCrudDialogs();
  const { compareThreadsForSection, isPinnedManualOrder } =
    useSectionComparatorFactory();

  const handleReorderPinnedRoot = useCallback<
    NonNullable<PinnedThreadTreeProps["onReorderPinnedRoot"]>
  >(
    (request, callbacks) => {
      reorderPinnedThread(
        {
          id: request.itemId,
          previousThreadId: request.previousItemId,
          nextThreadId: request.nextItemId,
        },
        { onSettled: callbacks.onSettled },
      );
    },
    [reorderPinnedThread],
  );

  const launchCompose = useCallback(
    (projectId: string | null, sectionId?: string) => {
      if (projectId !== null) setComposeProjectId(projectId);
      onProjectSelect?.();
      setComposeIntent({ sectionId: sectionId ?? null });
      navigate(getRootComposeRoutePath());
    },
    [navigate, onProjectSelect, setComposeIntent, setComposeProjectId],
  );

  const createProjectThread = useCallback(
    (projectId: string) => launchCompose(projectId),
    [launchCompose],
  );
  const createPersonalThread = useCallback(
    (sectionId?: string) => launchCompose(PERSONAL_PROJECT_ID, sectionId),
    [launchCompose],
  );

  const { collapsedThreadIds, expandThreads, toggleThreadCollapsed } =
    useThreadCollapse(threads);
  const [rawCollapsedSections, setRawCollapsedSections] = useAtom(
    collapsedSidebarSectionIdsAtom,
  );
  const sanitizedSections = useMemo(
    () => sanitizeCollapsedSectionIds(rawCollapsedSections),
    [rawCollapsedSections],
  );
  const collapsedSectionIdSet = useMemo(
    () => new Set(sanitizedSections),
    [sanitizedSections],
  );

  useNormalizeLegacyPreferences(
    rawCollapsedSections,
    sanitizedSections,
    setRawCollapsedSections,
  );

  const [activeMenuId, setActiveMenuId] = useState<string | null>(null);
  const renderSectionDisplayOptions = (
    sectionId: SidebarSectionId,
    label: string,
  ) => {
    const key = `displayOptions:${sectionId}`;
    return (
      <SidebarHeaderControls
        label={label}
        sectionId={sectionId}
        onNewThread={
          sectionId === "pinned"
            ? () => launchCompose(null, "pinned")
            : () => createPersonalThread()
        }
        open={activeMenuId === key}
        onOpenChange={(open) =>
          setActiveMenuId((prev) => (open ? key : prev === key ? null : prev))
        }
      />
    );
  };
  const isSectionDisplayOptionsOpen = (sectionId: SidebarSectionId) =>
    activeMenuId === `displayOptions:${sectionId}`;

  const pinnedReorderLocked = isPinReorderPending || !isPinnedManualOrder;
  const pinnedState = useMemo(() => {
    const base = buildPinnedSidebarState({ draftThreadIds, threads });
    if (isPinnedManualOrder) return base;
    const compare = compareThreadsForSection("pinned");
    return {
      ...base,
      rootNodes: [...base.rootNodes].sort((a, b) =>
        compare(a.thread, b.thread),
      ),
    };
  }, [compareThreadsForSection, draftThreadIds, isPinnedManualOrder, threads]);

  const pinnedRoots = useMemo(
    () => pinnedState.rootNodes.map((n) => n.thread),
    [pinnedState.rootNodes],
  );

  useRevealSelectedThreadEffect({
    selectedThreadId,
    organizationMode,
    uiPreferencesReady,
    isPlaceholderNavigation: navQuery.isPlaceholderData,
    threadById,
    effectivePinnedThreadIds: pinnedState.effectivePinnedThreadIds,
    expandThreads,
  });

  useRevealRequestedProjectEffect({
    organizationMode,
    uiPreferencesReady,
    isPlaceholderNavigation: navQuery.isPlaceholderData,
  });

  const toggleSidebarSection = useCallback(
    (sectionId: CollapsibleSidebarSectionId) => {
      setRawCollapsedSections((prev) =>
        toggleIdInList(prev, sectionId).filter(isCollapsibleSectionId),
      );
    },
    [setRawCollapsedSections],
  );

  if (queryStatus.status === "loading" || !uiPreferencesReady) {
    return (
      <ProjectListShell>
        <ProjectListNavigationLoadingState />
      </ProjectListShell>
    );
  }

  const pinnedSectionThreads = threads.filter(
    (t) =>
      pinnedState.effectivePinnedThreadIds.has(t.id) &&
      isSidebarProjectThread(t),
  );

  const pinnedSection: BuiltInSidebarSectionOptions = {
    label: "Pinned",
    activity: getCollapsedChildActivity(pinnedSectionThreads, draftThreadIds),
    collapsedThreads: pinnedSectionThreads,
    collapsedNavigation: pinnedRoots.map((t) => ({
      threadId: t.id,
      projectId: t.projectId,
    })),
    actions: renderSectionDisplayOptions("pinned", "Pinned"),
    actionsOpen: isSectionDisplayOptionsOpen("pinned"),
    content: (
      <PinnedThreadTree
        rootNodes={pinnedState.rootNodes}
        selectedThreadId={
          selectedThreadId &&
          pinnedState.effectivePinnedThreadIds.has(selectedThreadId)
            ? selectedThreadId
            : undefined
        }
        collapsedThreadIds={collapsedThreadIds}
        onProjectSelect={onProjectSelect}
        onToggleThreadCollapsed={toggleThreadCollapsed}
        isPinnedReorderPending={pinnedReorderLocked}
        onReorderPinnedRoot={handleReorderPinnedRoot}
      />
    ),
  };

  const commonProps: SidebarModeCommonProps = {
    threads,
    effectivePinnedThreadIds: pinnedState.effectivePinnedThreadIds,
    status: queryStatus.status,
    showPinnedSection: pinnedState.rootNodes.length > 0,
    pinnedSection,
    pinnedReorderPending: pinnedReorderLocked,
    pinnedRootNodes: pinnedState.rootNodes,
    pinnedThreads: pinnedRoots,
    onReorderPinnedThread: handleReorderPinnedRoot,
    threadsSection: {
      label: "Threads",
      actions: renderSectionDisplayOptions("threads", "Threads"),
      actionsOpen: isSectionDisplayOptionsOpen("threads"),
    },
    selectedThreadId,
    collapsedSectionIds: collapsedSectionIdSet,
    collapsedThreadIds,
    compareThreadsForSection,
    onProjectSelect,
    onToggleCollapsed: toggleSidebarSection,
    onToggleThreadCollapsed: toggleThreadCollapsed,
  };

  return (
    <SidebarHeaderActionsProvider value={{ onNewProject, isCreatingProject }}>
      <ProjectListShell>
        <ActiveSidebarModeSections
          mode={organizationMode}
          renderGrouped={(groupedMode) => (
            <GroupedModeSections
              {...commonProps}
              key={groupedMode}
              mode={groupedMode}
              draftThreadIds={draftThreadIds}
              renderSectionDisplayOptions={renderSectionDisplayOptions}
              isSectionDisplayOptionsOpen={isSectionDisplayOptionsOpen}
            />
          )}
          renderChronological={() => (
            <SectionModeSections
              {...commonProps}
              sections={sections}
              onCreateThreadInSection={createPersonalThread}
              onRenameSection={sectionCrud.openRename}
              onRemoveSection={sectionCrud.openDelete}
            />
          )}
          renderProject={() => (
            <ProjectModeSections
              {...commonProps}
              projects={projects ?? EMPTY_PROJECTS}
              draftThreadIds={draftThreadIds}
              onCreateProjectThread={createProjectThread}
            />
          )}
        />
      </ProjectListShell>
      {sectionCrud.dialogs}
    </SidebarHeaderActionsProvider>
  );
}

export const ProjectList = memo(ProjectListViewImpl);
