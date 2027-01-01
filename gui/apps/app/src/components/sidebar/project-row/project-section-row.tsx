import {
  buildSidebarEntitySectionId,
  getCollapsedChildActivity,
  isSidebarProjectThread,
  NO_COLLAPSED_CHILD_ACTIVITY,
  type CollapsedChildActivity,
  type ProjectThreadItem,
  type ThreadComparator,
  getSettingsProjectRoutePath,
} from "@cloudroom/client-core";
import type { ThreadListEntry } from "@cloudroom/domain";
import type { ProjectResponse } from "@cloudroom/server-contract";
import {
  COARSE_POINTER_ICON_SIZE_CLASS,
  COARSE_POINTER_ROW_ACTION_SIZE_CLASS,
  COARSE_POINTER_ROW_HEIGHT_CLASS,
} from "@cloudroom/shared-ui/coarse-pointer-sizing";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { useAtomValue } from "jotai";
import {
  memo,
  useCallback,
  useMemo,
  useState,
  type CSSProperties,
} from "react";
import { Link } from "react-router";
import {
  ProjectActionsContextMenu,
  ProjectActionsMenuItems,
} from "@/components/project/ProjectActionsMenu";
import type { ConsumeDragClickSuppression } from "@/components/ui/use-drag-click-suppression";
import { usePromptDraftInputThreadIds } from "@/hooks/usePromptDraftStorage";
import { useChronologicalSectionThreadDnd } from "../SectionThreadDndContext";
import { ghostRowsAtom } from "../sidebarCollapsedAtoms";
import { SidebarHeaderControls } from "../SidebarHeaderControls";
import type { SidebarSortableDragBindings } from "../sortableMotion";
import { TopLevelSidebarSection } from "../TopLevelSidebarSection";
import {
  ProjectThreadTree,
  ProjectTreeEmptyNotice,
  type ProjectThreadListState,
} from "./project-thread-tree";

export interface ProjectRowProps {
  project: ProjectResponse;
  threadListState: ProjectThreadListState;
  rootItems?: readonly ProjectThreadItem[];
  progressiveDisclosureEnabled: boolean;
  selectedThreadId?: string;
  isCollapsed: boolean;
  compareThreads: ThreadComparator;
  collapsedThreadIds: Set<string>;
  isLocalPathInvalid: boolean;
  onProjectSelect?: () => void;
  onCreateProjectThread?: (projectId: string) => void;
  onToggleProjectCollapsed: (projectId: string) => void;
  onToggleThreadCollapsed: (threadId: string) => void;
  consumeProjectClickSuppression?: ConsumeDragClickSuppression;
  projectDragBindings?: SidebarSortableDragBindings;
  projectRowRef?: (element: HTMLDivElement | null) => void;
  projectRowStyle?: CSSProperties;
}

const NO_VISIBLE_THREADS: ThreadListEntry[] = [];

const SHALLOW_EQUAL_PROP_KEYS: ReadonlyArray<keyof ProjectRowProps> = [
  "project",
  "threadListState",
  "rootItems",
  "progressiveDisclosureEnabled",
  "isCollapsed",
  "compareThreads",
  "isLocalPathInvalid",
  "onProjectSelect",
  "onCreateProjectThread",
  "onToggleProjectCollapsed",
  "onToggleThreadCollapsed",
  "consumeProjectClickSuppression",
  "projectDragBindings",
  "projectRowRef",
  "projectRowStyle",
];

function useCollapsedProjectRollup(
  isCollapsed: boolean,
  threadListState: ProjectThreadListState,
): {
  threads: ThreadListEntry[];
  activity: CollapsedChildActivity;
} {
  const readyThreads =
    isCollapsed && threadListState.status === "ready"
      ? threadListState.threads
      : null;

  const visible = useMemo(
    () =>
      readyThreads
        ? readyThreads.filter(isSidebarProjectThread)
        : NO_VISIBLE_THREADS,
    [readyThreads],
  );

  const draftIds = usePromptDraftInputThreadIds(visible);
  const activity = useMemo(
    () =>
      readyThreads
        ? getCollapsedChildActivity(visible, draftIds)
        : NO_COLLAPSED_CHILD_ACTIVITY,
    [draftIds, readyThreads, visible],
  );

  return { threads: visible, activity };
}

function InvalidPathLink({
  projectId,
  onSelect,
}: {
  projectId: string;
  onSelect?: () => void;
}) {
  return (
    <Link
      to={getSettingsProjectRoutePath(projectId)}
      aria-label="Project folder not found"
      onClick={(event) => {
        event.stopPropagation();
        onSelect?.();
      }}
      className={cn(
        "relative z-10 inline-flex shrink-0 items-center justify-center rounded-md text-destructive outline-none ring-sidebar-ring transition-colors hover:bg-destructive/10 hover:text-destructive focus-visible:ring-2",
        COARSE_POINTER_ROW_ACTION_SIZE_CLASS,
      )}
    >
      <Icon name="AlertTriangle" className={COARSE_POINTER_ICON_SIZE_CLASS} />
    </Link>
  );
}

/**
 * A project without threads. Its "New thread" button shows only while the mouse is in the project's area
 * (David, 2027-01-01, docs/scopes/sidebar.md). Open, it takes the place of "No threads", so nothing moves.
 * Collapsed, or under faded chats, room opens for it.
 */
function EmptyProject({
  isCollapsed,
  onNewThread,
  project,
  threadListState,
}: Pick<ProjectRowProps, "isCollapsed" | "project" | "threadListState"> & {
  onNewThread: () => void;
}) {
  const ghostRows = useAtomValue(ghostRowsAtom)?.rows(project.id) ?? null;
  const showNotice = !isCollapsed && ghostRows === null;

  return (
    <>
      {isCollapsed ? null : ghostRows}
      <div
        // Faded chats fill the free space, so they must not count room that only opens on hover (useFreeHeight).
        data-hover-room={showNotice ? undefined : ""}
        className={cn(
          !showNotice &&
            "grid grid-rows-[0fr] transition-[grid-template-rows] duration-200 ease-out group-hover/sidebar-section:grid-rows-[1fr] group-hover/sidebar-section:delay-100 has-focus-visible:grid-rows-[1fr] motion-reduce:duration-0",
          isCollapsed ? "-mt-1" : "[@media(hover:none)]:grid-rows-[1fr]",
        )}
      >
        <div className="relative min-h-0 overflow-hidden">
          <button
            type="button"
            aria-label={`New thread in ${project.name}`}
            onClick={onNewThread}
            className={cn(
              "peer flex w-full cursor-pointer items-center gap-1.5 rounded-md border border-dashed border-foreground/30 px-[7px] text-sm text-muted-foreground opacity-0 outline-none ring-sidebar-ring ring-inset transition-opacity duration-150 hover:border-solid hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:border-solid focus-visible:opacity-100 focus-visible:ring-2 group-hover/sidebar-section:opacity-100 group-hover/sidebar-section:delay-100 [@media(hover:none)]:opacity-100",
              COARSE_POINTER_ROW_HEIGHT_CLASS,
              isCollapsed ? "mt-1" : ghostRows && "mt-0.5",
            )}
          >
            <Icon
              name="MessageSquarePlus"
              className="size-3.5 shrink-0"
              aria-hidden
            />
            New thread
          </button>
          {showNotice ? (
            <div className="pointer-events-none absolute inset-0 flex items-center transition-opacity duration-150 peer-focus-visible:opacity-0 group-hover/sidebar-section:opacity-0 group-hover/sidebar-section:delay-100 [@media(hover:none)]:hidden">
              <ProjectTreeEmptyNotice state={threadListState} />
            </div>
          ) : null}
        </div>
      </div>
    </>
  );
}

function ProjectSectionRowImpl(props: ProjectRowProps) {
  const {
    project,
    threadListState,
    rootItems,
    progressiveDisclosureEnabled,
    selectedThreadId,
    isCollapsed,
    compareThreads,
    collapsedThreadIds,
    isLocalPathInvalid,
    onProjectSelect,
    onCreateProjectThread,
    onToggleProjectCollapsed,
    onToggleThreadCollapsed,
    consumeProjectClickSuppression,
    projectDragBindings,
    projectRowRef,
    projectRowStyle,
  } = props;

  const [openSources, setOpenSources] = useState({
    dropdown: false,
    context: false,
  });
  const sectionId = buildSidebarEntitySectionId("project", project.id);
  const dnd = useChronologicalSectionThreadDnd();
  const rollup = useCollapsedProjectRollup(isCollapsed, threadListState);

  const toggleCollapsed = useCallback(
    () => onToggleProjectCollapsed(project.id),
    [onToggleProjectCollapsed, project.id],
  );
  const startNewThread = useCallback(
    () => onCreateProjectThread?.(project.id),
    [onCreateProjectThread, project.id],
  );
  const setDropdownOpen = useCallback(
    (dropdown: boolean) => setOpenSources((prev) => ({ ...prev, dropdown })),
    [],
  );
  const setContextOpen = useCallback(
    (context: boolean) => setOpenSources((prev) => ({ ...prev, context })),
    [],
  );

  const isEmpty =
    !isLocalPathInvalid &&
    onCreateProjectThread !== undefined &&
    threadListState.status === "ready" &&
    !threadListState.pinnedCount &&
    (rootItems ?? threadListState.threads).length === 0;

  const headerControls =
    isLocalPathInvalid && isCollapsed ? undefined : (
      <SidebarHeaderControls
        label={project.name}
        sectionId={sectionId}
        showNewThread={!isLocalPathInvalid && !isEmpty}
        onNewThread={onCreateProjectThread ? startNewThread : undefined}
        onOpenChange={setDropdownOpen}
      >
        <ProjectActionsMenuItems project={project} surface="dropdown" />
      </SidebarHeaderControls>
    );

  return (
    <ProjectActionsContextMenu project={project} onOpenChange={setContextOpen}>
      <div
        data-sidebar-sticky-project-item=""
        data-sidebar-project-id={project.id}
      >
        <TopLevelSidebarSection
          label={project.name}
          status={
            isLocalPathInvalid ? (
              <InvalidPathLink
                projectId={project.id}
                onSelect={onProjectSelect}
              />
            ) : null
          }
          actions={headerControls}
          actionsAlwaysVisible={isLocalPathInvalid}
          actionsMobileAlways
          actionsOpen={openSources.dropdown || openSources.context}
          collapseControl={{ isCollapsed, onToggleCollapsed: toggleCollapsed }}
          collapsedActivity={rollup.activity}
          collapsedThreads={rollup.threads}
          consumeClickSuppression={consumeProjectClickSuppression}
          dragBindings={projectDragBindings}
          isDropTargetActive={dnd?.dragOverParentKey === sectionId}
          sectionRef={projectRowRef}
          sectionStyle={projectRowStyle}
          showChildrenWhenCollapsed={isEmpty && !dnd?.activeThread}
        >
          {isEmpty ? (
            <EmptyProject
              isCollapsed={isCollapsed}
              onNewThread={startNewThread}
              project={project}
              threadListState={threadListState}
            />
          ) : (
            <ProjectThreadTree
              projectId={project.id}
              dndParentKey={sectionId}
              rootItems={rootItems}
              threadListState={threadListState}
              progressiveDisclosureEnabled={progressiveDisclosureEnabled}
              selectedThreadId={selectedThreadId}
              collapsedThreadIds={collapsedThreadIds}
              compareThreads={compareThreads}
              onProjectSelect={onProjectSelect}
              onToggleThreadCollapsed={onToggleThreadCollapsed}
            />
          )}
        </TopLevelSidebarSection>
      </div>
    </ProjectActionsContextMenu>
  );
}

function hasAffectedParentCollapseDelta(
  threads: readonly ThreadListEntry[],
  before: Set<string>,
  after: Set<string>,
): boolean {
  if (before === after) return false;
  const localIds = new Set<string>();
  for (const thread of threads) localIds.add(thread.id);

  for (const thread of threads) {
    const parentId = thread.parentThreadId;
    if (
      parentId !== null &&
      localIds.has(parentId) &&
      before.has(parentId) !== after.has(parentId)
    ) {
      return true;
    }
  }
  return false;
}

function areProjectRowPropsEqual(
  prev: ProjectRowProps,
  next: ProjectRowProps,
): boolean {
  for (const key of SHALLOW_EQUAL_PROP_KEYS) {
    if (prev[key] !== next[key]) {
      return false;
    }
  }

  if (prev.threadListState.status !== "ready") {
    return prev.selectedThreadId === next.selectedThreadId;
  }

  const { threads } = prev.threadListState;
  if (prev.selectedThreadId !== next.selectedThreadId) {
    for (const thread of threads) {
      if (
        thread.id === prev.selectedThreadId ||
        thread.id === next.selectedThreadId
      ) {
        return false;
      }
    }
  }

  return !hasAffectedParentCollapseDelta(
    threads,
    prev.collapsedThreadIds,
    next.collapsedThreadIds,
  );
}

export const ProjectRow = memo(ProjectSectionRowImpl, areProjectRowPropsEqual);
