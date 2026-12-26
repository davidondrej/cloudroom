import { useContext, useLayoutEffect, useMemo, useRef } from "react";
import { useAtomValue, useStore } from "jotai";
import {
  getProjectComposeRoutePath,
  getRootComposeRoutePath,
  getSettingsProjectRoutePath,
  getThreadListIndicatorLabel,
  getThreadRoutePath,
  isThreadRead,
  resolveThreadListIndicator,
  threadListIndicatorStateForThread,
} from "@cloudroom/client-core";
import {
  PERSONAL_PROJECT_ID,
  type Host,
  type ThreadListEntry,
  type ThreadPullRequest,
} from "@cloudroom/domain";
import type {
  PluginSidebarPullRequest,
  PluginSidebarThread,
  PluginSidebarThreadActions,
  PluginSidebarThreadPullRequestState,
  PluginSidebarThreadSplit,
  PluginSidebarThreadsState,
} from "@cloudroom/plugin-sdk";
import { useIsCompactViewport } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import { PluginContext } from "@/components/plugin/plugin-context";
import { getThreadConversationCollapsedAtom } from "@/components/right-panel/store/panel-prefs";
import { usePaneContentSplitIndicator } from "@/components/sidebar/paneContentSplitIndicator";
import { useThreadRowSplitDrag } from "@/components/sidebar/useThreadRowSplitDrag";
import { useThreadActions } from "@/components/thread/ThreadActionsProvider";
import { useRouteNavigate } from "@/components/ui/app-route-anchor";
import { listSidebarNavigationThreads } from "@/hooks/cache-owners/query-cache";
import { pendingArchiveIdsAtom } from "@/hooks/cache-owners/thread-archive-cache";
import { useUpdateThread } from "@/hooks/mutations/thread-state-mutations";
import {
  getEnvironmentPullRequestFromResponse,
  useEnvironmentPullRequest,
} from "@/hooks/queries/environment-git-queries";
import { useHosts } from "@/hooks/queries/host-queries";
import {
  useSidebarNavigation,
  useSidebarNavigationThreadSelection,
} from "@/hooks/queries/sidebar-navigation-query";
import {
  pluginComposeRouteState,
  useSetRootComposeProjectId,
} from "@/lib/composer/new-thread";
import { readCachedSidebarBootstrap } from "@/lib/settings/sidebar-cache";
import { openThreadInSplit } from "@/lib/split/open";
import { getThreadDisplayTitle } from "@/lib/threads/threads";

function toPluginThread(
  entry: ThreadListEntry,
  hostNamesById: ReadonlyMap<string, string>,
): PluginSidebarThread {
  const kind = resolveThreadListIndicator(
    threadListIndicatorStateForThread(entry, false),
  );
  // Newer than the indicators plugins know, so they get "none".
  const indicator =
    kind === "queued-waiting" ||
    kind === "queued-failed" ||
    kind === "waiting-on-subagents"
      ? "none"
      : kind;
  const { activity, environmentHostId: hostId } = entry;
  return {
    id: entry.id,
    projectId: entry.projectId,
    title: entry.title,
    titleFallback: entry.titleFallback,
    displayTitle: getThreadDisplayTitle(entry),
    href: getThreadRoutePath({
      projectId: entry.projectId,
      threadId: entry.id,
    }),
    parentThreadId: entry.parentThreadId,
    lifecycleOwnerThreadId: null,
    sourceThreadId: entry.sourceThreadId,
    sectionId: entry.sectionId,
    originKind: entry.originKind,
    originPluginId: entry.originPluginId,
    providerId: entry.providerId,
    status: entry.status,
    runtimeStatus: entry.runtime.displayStatus,
    queuedWork: entry.queuedWork,
    hasPendingInteraction: entry.hasPendingInteraction,
    activity: {
      workflows: activity.activeWorkflowCount,
      backgroundAgents: activity.activeBackgroundAgentCount,
      backgroundCommands: activity.activeBackgroundCommandCount,
      planMode: activity.activePlanModeCount,
      goals: activity.activeGoalCount,
    },
    indicator,
    indicatorLabel: getThreadListIndicatorLabel(indicator),
    isUnread: !isThreadRead(entry),
    isPinned: entry.pinnedAt !== null,
    pinnedAt: entry.pinnedAt,
    pinSortKey: entry.pinSortKey,
    isArchived: entry.archivedAt !== null,
    archivedAt: entry.archivedAt,
    isHidden: entry.visibility === "hidden",
    environment:
      entry.environmentId === null
        ? null
        : {
            id: entry.environmentId,
            name: entry.environmentName,
            branchName: entry.environmentBranchName,
            path: entry.environmentPath,
            isWorktree: entry.environmentIsWorktree,
            providerId: entry.environmentProviderId,
            workspaceDisplayKind: entry.environmentWorkspaceDisplayKind,
          },
    host:
      hostId === null
        ? null
        : { id: hostId, name: hostNamesById?.get(hostId) ?? hostId },
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    lastReadAt: entry.lastReadAt,
    latestAttentionAt: entry.latestAttentionAt,
  };
}

const NO_HOSTS: readonly Host[] = [];
/** One object per list entry and machine list, shared by all plugins, so a memoized row redraws only for its own thread. */
const threadsByHosts = new WeakMap<
  readonly Host[],
  (entry: ThreadListEntry) => PluginSidebarThread
>();

function getThreadConverter(hosts: readonly Host[]) {
  let convert = threadsByHosts.get(hosts);
  if (convert === undefined) {
    const names = new Map(hosts.map(({ id, name }) => [id, name]));
    const known = new WeakMap<ThreadListEntry, PluginSidebarThread>();
    convert = (entry) => {
      const thread = known.get(entry) ?? toPluginThread(entry, names);
      known.set(entry, thread);
      return thread;
    };
    threadsByHosts.set(hosts, convert);
  }
  return convert;
}

export function useSidebarThreads(): PluginSidebarThreadsState {
  const { data, isError } = useSidebarNavigation();
  const { data: hosts = NO_HOSTS } = useHosts();
  return useMemo(() => {
    if (data === undefined) {
      return {
        status: isError ? "error" : "loading",
        threads: [],
        projects: [],
        experimental_archived: null,
        sections: [],
      };
    }
    const projects = [...data.projects, data.personalProject];
    return {
      status: "ready",
      threads: listSidebarNavigationThreads(data).map(
        getThreadConverter(hosts),
      ),
      projects: projects.map(({ id, name }) => ({
        id,
        name,
        isPersonal: id === PERSONAL_PROJECT_ID,
        href: getProjectComposeRoutePath(id),
        settingsHref: getSettingsProjectRoutePath(id),
      })),
      experimental_archived: null,
      sections: data.sections,
    };
  }, [data, hosts, isError]);
}

const NO_IDS: readonly string[] = [];
const getIds = (threads: readonly ThreadListEntry[]) =>
  threads.map(({ id }) => id);

/** From the same list as useSidebarThreads, until the first load from the saved one. */
function useThreadSelection<Selected>(
  select: (threads: readonly ThreadListEntry[]) => Selected,
): Selected | null {
  const { data } = useSidebarNavigationThreadSelection(select);
  if (data !== undefined) return data;
  const saved = readCachedSidebarBootstrap();
  return saved && select(listSidebarNavigationThreads(saved));
}

export function useSidebarThreadIds(): readonly string[] {
  const leaving = useAtomValue(pendingArchiveIdsAtom);
  const ids = useThreadSelection(getIds) ?? NO_IDS;
  return useMemo(() => ids.filter((id) => !leaving.has(id)), [ids, leaving]);
}

/** A row redraws only for its own thread. */
export function useSidebarThreadEntry(threadId: string): ThreadListEntry | null {
  const isLeaving = useAtomValue(pendingArchiveIdsAtom).has(threadId);
  const entry = useThreadSelection(
    (threads) => threads.find(({ id }) => id === threadId) ?? null,
  );
  return isLeaving ? null : entry;
}

export function useSidebarThreadActions(): PluginSidebarThreadActions {
  const pluginId = useContext(PluginContext);
  const store = useStore();
  const navigate = useRouteNavigate();
  const setComposeProjectId = useSetRootComposeProjectId();
  const { mutateAsync: updateThread } = useUpdateThread();
  const { data } = useSidebarNavigation();
  const app = useThreadActions();
  const isCompact = useIsCompactViewport();
  // Read when an action runs: a changed thread is no reason to hand out new actions.
  const latest = useRef({ data, app, isCompact });
  useLayoutEffect(() => {
    latest.current = { data, app, isCompact };
  }, [data, app, isCompact]);

  return useMemo(() => {
    const list = () => {
      const { data } = latest.current;
      return data ? listSidebarNavigationThreads(data) : [];
    };
    const find = (threadId: string) => list().find(({ id }) => id === threadId);
    const get = (threadId: string) => {
      const thread = find(threadId);
      if (thread === undefined) throw new Error(`Unknown thread: ${threadId}`);
      return thread;
    };
    return {
      open(threadId, options) {
        const thread = find(threadId);
        if (thread === undefined) return;
        const { projectId } = thread;
        store.set(getThreadConversationCollapsedAtom(threadId), false);
        if (options?.split) {
          const { isCompact } = latest.current;
          openThreadInSplit({
            store,
            navigate,
            projectId,
            threadId,
            isCompact,
          });
        } else {
          navigate(getThreadRoutePath({ projectId, threadId }));
        }
      },
      openNewThread(options = {}) {
        const { projectId, experimental_placement: placement } = options;
        if (projectId !== undefined) setComposeProjectId(projectId);
        const state = {
          ...(options.focusPrompt ? { focusPrompt: true } : {}),
          ...pluginComposeRouteState(pluginId, "openNewThread", {
            sectionId: placement ? placement.sectionId : options.sectionId,
            pinned: placement?.pinned,
            environmentId: options.environmentId,
            hostId: options.hostId,
          }),
        };
        navigate(
          getRootComposeRoutePath(),
          Object.keys(state).length > 0 ? { state } : undefined,
        );
      },
      async setPinned(threadId, pinned) {
        const thread = get(threadId);
        const isPinned = thread.pinnedAt !== null;
        if (isPinned !== pinned) latest.current.app.togglePin(thread);
      },
      async setRead(threadId, read) {
        const thread = get(threadId);
        if (isThreadRead(thread) !== read)
          latest.current.app.toggleRead(thread);
      },
      async rename(threadId, title) {
        await updateThread({ id: threadId, title });
      },
      archive(threadId) {
        latest.current.app.archiveThreadAndChildren(get(threadId));
      },
      async experimental_archiveEnvironmentThreads(environmentId) {
        const inside = list().filter(
          (thread) => thread.environmentId === environmentId,
        );
        const ids = new Set<string | null>(getIds(inside));
        for (const thread of inside) {
          // A parent takes its children along.
          if (ids.has(thread.parentThreadId)) continue;
          latest.current.app.archiveThreadAndChildren(thread);
        }
      },
      requestDelete(threadId) {
        latest.current.app.requestDelete(get(threadId));
      },
    };
  }, [pluginId, store, navigate, setComposeProjectId, updateThread]);
}

/** Plugins get these details from the attention state, the only one of them our data had at first. */
const DETAILS_BY_ATTENTION: Partial<
  Record<ThreadPullRequest["attention"], Partial<PluginSidebarPullRequest>>
> = {
  checks_failed: { experimental_checks: { state: "failing" } },
  checks_pending: { experimental_checks: { state: "pending" } },
  changes_requested: { experimental_review: { state: "changes_requested" } },
  review_requested: { experimental_review: { state: "review_requested" } },
  conflicts: { experimental_mergeability: { state: "conflicts" } },
  blocked: { experimental_mergeability: { state: "blocked" } },
  draft: { experimental_mergeability: { state: "draft" } },
  ready_to_merge: { experimental_mergeability: { state: "mergeable" } },
};

function toPluginPullRequest({
  number,
  title,
  url,
  state,
  attention,
}: ThreadPullRequest): PluginSidebarPullRequest {
  return {
    number,
    title,
    url,
    state,
    attention,
    experimental_autoMerge: false,
    experimental_inMergeQueue: null,
    experimental_checks: { state: "unknown" },
    experimental_review: { state: "none" },
    experimental_mergeability: { state: "unknown" },
    ...DETAILS_BY_ATTENTION[attention],
  };
}

export function useSidebarThreadPullRequest(
  threadId: string,
): PluginSidebarThreadPullRequestState {
  const environmentId = useSidebarThreadEntry(threadId)?.environmentId ?? null;
  const { data, isLoading } = useEnvironmentPullRequest(environmentId);
  const ours = getEnvironmentPullRequestFromResponse(data);
  const pullRequest = useMemo(() => ours && toPluginPullRequest(ours), [ours]);
  return useMemo(() => ({ isLoading, pullRequest }), [isLoading, pullRequest]);
}

type MiniMap = ReturnType<typeof usePaneContentSplitIndicator>["miniMap"];

const toSplitLayout = (miniMap: MiniMap): PluginSidebarThreadSplit["layout"] =>
  miniMap && {
    panes: miniMap.map(({ paneId, rect: { x, y, w, h }, isMe, isFocused }) => ({
      paneId,
      rect: { x, y, width: w, height: h },
      isMe,
      isFocused,
    })),
  };

export function useSidebarThreadSplit(
  threadId: string,
): PluginSidebarThreadSplit {
  const entry = useSidebarThreadEntry(threadId);
  const projectId = entry?.projectId ?? "";
  const content = useMemo(
    () => ({ kind: "thread" as const, projectId, threadId }),
    [projectId, threadId],
  );
  const { miniMap } = usePaneContentSplitIndicator(content, entry !== null);
  const drag = useThreadRowSplitDrag({
    projectId,
    threadId,
    title: entry ? getThreadDisplayTitle(entry) : "",
  });
  // Compact screens have no splits, and an unknown thread has nothing to drag.
  const onPointerDown = entry ? drag.onPointerDown : undefined;
  const splitProps = useMemo(
    () => (onPointerDown ? { onPointerDown } : {}),
    [onPointerDown],
  );
  return useMemo(() => {
    const isAvailable = splitProps.onPointerDown !== undefined;
    const layout = isAvailable ? toSplitLayout(miniMap) : null;
    return { splitProps, isAvailable, layout };
  }, [splitProps, miniMap]);
}
