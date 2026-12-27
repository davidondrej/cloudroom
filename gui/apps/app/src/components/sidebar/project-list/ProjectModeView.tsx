import { useMemo } from "react";
import { useAtomValue } from "jotai";
import type { ProjectResponse } from "@cloudroom/server-contract";
import {
  findLocalPathProjectSourceForHost,
  PERSONAL_PROJECT_ID,
  type ThreadListEntry,
} from "@cloudroom/domain";
import {
  buildProjectThreadGroups,
  buildSidebarEntitySectionId,
  createSidebarProjectIdResolver,
  isSidebarProjectThread,
  type ProjectThreadItem,
} from "@cloudroom/client-core";
import {
  isHostPathMissing,
  useHostPathExistence,
} from "@/hooks/queries/host-path-queries";
import { usePrimaryHost } from "@/hooks/queries/host-queries";
import {
  reuseSameItems,
  reuseSameListsByKey,
  useStableValue,
} from "@/hooks/useStableValue";
import {
  SortableProjectRow,
  type ProjectListRowModel,
} from "../ProjectListProjects";
import {
  collapsedProjectIdsAtom,
  ghostRowsAtom,
  type SidebarSectionId,
} from "../sidebarCollapsedAtoms";
import {
  buildGroupSectionItem,
  resolveProjectThreadListState,
} from "./comparators";
import {
  EntityBoard,
  useCollapsedKeySet,
  type SidebarModeCommonProps,
} from "./EntityBoard";

const EMPTY_THREADS: ThreadListEntry[] = [];

function useInvalidLocalProjectPaths(projects: readonly ProjectResponse[]) {
  const primaryHost = usePrimaryHost();
  const hostId = primaryHost?.status === "connected" ? primaryHost.id : null;

  const entries = useMemo(() => {
    if (!hostId) return [];
    return projects.flatMap((project) => {
      const localSource = findLocalPathProjectSourceForHost(
        project.sources,
        hostId,
      );
      return localSource
        ? [{ projectId: project.id, path: localSource.path }]
        : [];
    });
  }, [hostId, projects]);

  const pathByProjectId = useMemo(
    () => new Map(entries.map((e) => [e.projectId, e.path])),
    [entries],
  );
  const existence = useHostPathExistence(
    hostId,
    useMemo(() => entries.map((e) => e.path), [entries]),
  );

  return { pathByProjectId, existence };
}

function partitionThreadsByOwner(
  threads: readonly ThreadListEntry[],
  pinnedIds: ReadonlySet<string>,
) {
  const byOwner = new Map<string, ThreadListEntry[]>();
  const pinnedCounts = new Map<string, number>();
  const resolveOwner = createSidebarProjectIdResolver(
    new Map(threads.map((t) => [t.id, t])),
  );

  for (const thread of threads) {
    const owner = resolveOwner(thread);
    if (pinnedIds.has(thread.id)) {
      pinnedCounts.set(owner, (pinnedCounts.get(owner) ?? 0) + 1);
      continue;
    }
    const list = byOwner.get(owner);
    if (list) list.push(thread);
    else byOwner.set(owner, [thread]);
  }
  return { byOwner, pinnedCounts };
}

export interface ProjectModeSectionsProps extends SidebarModeCommonProps {
  draftThreadIds: ReadonlySet<string>;
  onCreateProjectThread: (projectId: string) => void;
  projects: readonly ProjectResponse[];
}

export function ProjectModeSections({
  compareThreadsForSection,
  draftThreadIds,
  effectivePinnedThreadIds,
  onCreateProjectThread,
  projects,
  status,
  threads,
  ...common
}: ProjectModeSectionsProps) {
  const { collapsedKeys: collapsedProjects, toggleKey: toggleProject } =
    useCollapsedKeySet(collapsedProjectIdsAtom);
  const { pathByProjectId, existence } = useInvalidLocalProjectPaths(projects);

  const buckets = useMemo(
    () => partitionThreadsByOwner(threads, effectivePinnedThreadIds),
    [effectivePinnedThreadIds, threads],
  );
  const stableByOwner = useStableValue<ReadonlyMap<string, ThreadListEntry[]>>(
    buckets.byOwner,
    reuseSameListsByKey,
  );

  const rowModels = useMemo<ProjectListRowModel[]>(
    () =>
      projects.map((project) => ({
        project,
        threadListState: resolveProjectThreadListState(
          status,
          stableByOwner.get(project.id),
          buckets.pinnedCounts.get(project.id),
        ),
        isLocalPathInvalid: isHostPathMissing(
          existence,
          pathByProjectId.get(project.id),
        ),
      })),
    [
      buckets.pinnedCounts,
      existence,
      pathByProjectId,
      projects,
      stableByOwner,
      status,
    ],
  );

  const sectionIndex = useMemo(() => {
    const ids: SidebarSectionId[] = [];
    const byId = new Map<SidebarSectionId, ProjectListRowModel>();
    for (const row of rowModels) {
      const id = buildSidebarEntitySectionId("project", row.project.id);
      ids.push(id);
      byId.set(id, row);
    }
    return { ids, byId };
  }, [rowModels]);

  const personalThreads = useMemo(
    () =>
      stableByOwner.get(PERSONAL_PROJECT_ID)?.filter(isSidebarProjectThread) ??
      EMPTY_THREADS,
    [stableByOwner],
  );
  const personalCompare = compareThreadsForSection("threads");
  const personalItems = useStableValue(
    useMemo(
      () =>
        buildProjectThreadGroups(
          personalThreads,
          personalCompare,
          draftThreadIds,
        ),
      [draftThreadIds, personalCompare, personalThreads],
    ),
    reuseSameItems,
  );

  const projectGroups = useMemo(
    () =>
      rowModels.map((row) => {
        const sectionId = buildSidebarEntitySectionId(
          "project",
          row.project.id,
        );
        const list =
          row.threadListState.status === "ready"
            ? row.threadListState.threads
            : EMPTY_THREADS;
        return buildGroupSectionItem(
          row.project.id,
          sectionId,
          row.project.name,
          list,
          compareThreadsForSection(sectionId),
          draftThreadIds,
        );
      }),
    [compareThreadsForSection, draftThreadIds, rowModels],
  );

  const itemsByProjectId = useStableValue<
    ReadonlyMap<string, ProjectThreadItem[]>
  >(
    useMemo(
      () =>
        new Map(
          projectGroups.map((entry) => [entry.group.id, entry.group.items]),
        ),
      [projectGroups],
    ),
    reuseSameListsByKey,
  );

  const unpinnedThreads = useMemo(
    () => threads.filter((t) => !effectivePinnedThreadIds.has(t.id)),
    [effectivePinnedThreadIds, threads],
  );
  const hasEmptyCanvas =
    useAtomValue(ghostRowsAtom) === null && rowModels.length === 0;

  return (
    <EntityBoard
      {...common}
      compareThreadsForSection={compareThreadsForSection}
      draftThreadIds={draftThreadIds}
      status={status}
      mode="project"
      threads={unpinnedThreads}
      entitySectionIds={sectionIndex.ids}
      entityGroupItems={projectGroups}
      hasThreadsSection={personalThreads.length > 0 || hasEmptyCanvas}
      looseProjectId={PERSONAL_PROJECT_ID}
      looseThreads={personalThreads}
      looseItems={personalItems}
      projectMoves
      renderEntity={({
        consumeClickSuppression,
        progressiveDisclosureEnabled,
        reorderDisabled,
        sectionId,
      }) => {
        const row = sectionIndex.byId.get(sectionId);
        if (!row) return null;
        return (
          <SortableProjectRow
            key={sectionId}
            sortableId={sectionId}
            project={row.project}
            rootItems={itemsByProjectId.get(row.project.id)}
            threadListState={row.threadListState}
            progressiveDisclosureEnabled={progressiveDisclosureEnabled}
            selectedThreadId={common.selectedThreadId}
            isCollapsed={collapsedProjects.has(row.project.id)}
            collapsedThreadIds={common.collapsedThreadIds}
            compareThreads={compareThreadsForSection(sectionId)}
            isLocalPathInvalid={row.isLocalPathInvalid}
            onProjectSelect={common.onProjectSelect}
            onCreateProjectThread={onCreateProjectThread}
            onToggleProjectCollapsed={toggleProject}
            onToggleThreadCollapsed={common.onToggleThreadCollapsed}
            reorderDisabled={reorderDisabled}
            consumeProjectClickSuppression={consumeClickSuppression}
          />
        );
      }}
    />
  );
}
