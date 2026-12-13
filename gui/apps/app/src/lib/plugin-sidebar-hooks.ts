import { useCallback, useContext, useMemo } from "react";
import { useStore } from "jotai";
import {
  PERSONAL_PROJECT_ID,
  type Host,
  type ThreadListEntry,
} from "@cloudroom/domain";
import { useIsCompactViewport } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import type {
  PluginSidebarProject,
  PluginSidebarPullRequest,
  PluginSidebarThread,
  PluginSidebarThreadActions,
  PluginSidebarThreadPullRequestState,
  PluginSidebarThreadsState,
} from "@cloudroom/plugin-sdk";
import { PluginContext } from "@/components/plugin/plugin-context";
import { getThreadConversationCollapsedAtom } from "@/components/right-panel/store/panel-prefs";
import { useThreadActions } from "@/components/thread/ThreadActionsProvider";
import {
  getEnvironmentPullRequestFromResponse,
  useEnvironmentPullRequest,
} from "@/hooks/queries/environment-queries";
import { useHosts } from "@/hooks/queries/host-queries";
import {
  getProjectComposeRoutePath,
  getSettingsProjectRoutePath,
} from "@/lib/route-paths";
import {
  useSidebarNavigation,
  useSidebarNavigationThreadSelection,
} from "@/hooks/queries/sidebar-navigation-query";
import { useUpdateThread } from "@/hooks/mutations/thread-state-mutations";
import { useRouteNavigate } from "@/components/ui/app-route-anchor";
import { toPluginSidebarThread } from "./plugin-sidebar-threads";
import {
  pluginComposeRouteState,
  useSetRootComposeProjectId,
} from "./root-compose-selection";
import { openThreadInSplit } from "./split-layout/openThreadInSplit";
import { getRootComposeRoutePath, getThreadRoutePath } from "./route-paths";

const EMPTY_THREADS: readonly PluginSidebarThread[] = [];
const EMPTY_PROJECTS: readonly PluginSidebarProject[] = [];
const EMPTY_ENTRIES: ReadonlyMap<string, ThreadListEntry> = new Map();
const EMPTY_HOST_NAMES: ReadonlyMap<string, string> = new Map();

const hostNamesByHosts = new WeakMap<
  readonly Host[],
  ReadonlyMap<string, string>
>();

function hostNamesFor(
  hosts: readonly Host[] | undefined,
): ReadonlyMap<string, string> {
  if (hosts === undefined) return EMPTY_HOST_NAMES;
  const cached = hostNamesByHosts.get(hosts);
  if (cached !== undefined) return cached;
  const names = new Map(hosts.map((host) => [host.id, host.name] as const));
  hostNamesByHosts.set(hosts, names);
  return names;
}

const pluginSidebarThreadByEntry = new WeakMap<
  ThreadListEntry,
  { hostNamesById: ReadonlyMap<string, string>; thread: PluginSidebarThread }
>();

function toPluginSidebarThreadCached(
  entry: ThreadListEntry,
  hostNamesById: ReadonlyMap<string, string>,
): PluginSidebarThread {
  const cached = pluginSidebarThreadByEntry.get(entry);
  if (cached !== undefined && cached.hostNamesById === hostNamesById) {
    return cached.thread;
  }
  const thread = toPluginSidebarThread(entry, hostNamesById);
  pluginSidebarThreadByEntry.set(entry, { hostNamesById, thread });
  return thread;
}

export function useSidebarThreads(): PluginSidebarThreadsState {
  const query = useSidebarNavigation();
  const data = query.data;
  const { data: hosts } = useHosts();
  const hostNamesById = hostNamesFor(hosts);

  return useMemo<PluginSidebarThreadsState>(() => {
    if (data === undefined) {
      return {
        status: query.isError ? "error" : "loading",
        threads: EMPTY_THREADS,
        projects: EMPTY_PROJECTS,
        experimental_archived: null,
        sections: [],
      };
    }
    const allProjects = [...data.projects, data.personalProject];
    return {
      status: "ready",
      threads: allProjects.flatMap((project) =>
        project.threads.map((thread) =>
          toPluginSidebarThreadCached(thread, hostNamesById),
        ),
      ),
      projects: allProjects.map((project) => ({
        id: project.id,
        name: project.name,
        isPersonal: project.id === PERSONAL_PROJECT_ID,
        href: getProjectComposeRoutePath(project.id),
        settingsHref: getSettingsProjectRoutePath(project.id),
      })),
      experimental_archived: null,
      sections: data.sections,
    };
  }, [data, hostNamesById, query.isError]);
}

const NO_THREAD_IDS: readonly string[] = [];
const threadIds = (threads: ThreadListEntry[]) =>
  threads.map((thread) => thread.id);

/** The same threads' IDs, from the cache only: no hosts read, no request. */
export function useSidebarThreadIds(): readonly string[] {
  return useSidebarNavigationThreadSelection(threadIds).data ?? NO_THREAD_IDS;
}

function useThreadEntryMap(): ReadonlyMap<string, ThreadListEntry> {
  const { data } = useSidebarNavigation();
  return useMemo(() => {
    if (data === undefined) return EMPTY_ENTRIES;
    const entries = new Map<string, ThreadListEntry>();
    for (const project of [...data.projects, data.personalProject]) {
      for (const thread of project.threads) entries.set(thread.id, thread);
    }
    return entries;
  }, [data]);
}

export function useSidebarThreadEntry(
  threadId: string,
): ThreadListEntry | null {
  return useThreadEntryMap().get(threadId) ?? null;
}

export function useSidebarThreadActions(): PluginSidebarThreadActions {
  const navigate = useRouteNavigate();
  const store = useStore();
  const isCompact = useIsCompactViewport();
  const setRootComposeProjectId = useSetRootComposeProjectId();
  const pluginId = useContext(PluginContext);
  const hostActions = useThreadActions();
  const entriesById = useThreadEntryMap();
  const { mutateAsync: updateThreadAsync } = useUpdateThread();

  const requireEntry = useCallback(
    (threadId: string): ThreadListEntry => {
      const entry = entriesById.get(threadId);
      if (entry === undefined) {
        throw new Error(`Unknown thread: ${threadId}`);
      }
      return entry;
    },
    [entriesById],
  );

  return useMemo<PluginSidebarThreadActions>(
    () => ({
      open(threadId, options) {
        const entry = entriesById.get(threadId);
        if (entry === undefined) return;
        const { projectId } = entry;
        const collapsedAtom = getThreadConversationCollapsedAtom(threadId);
        if (store.get(collapsedAtom)) {
          store.set(collapsedAtom, false);
        }
        if (options?.split) {
          openThreadInSplit({
            store,
            navigate,
            projectId,
            threadId,
            isCompact,
          });
          return;
        }
        navigate(getThreadRoutePath({ projectId, threadId }));
      },
      openNewThread(options) {
        const projectId = options?.projectId;
        if (projectId !== undefined) {
          setRootComposeProjectId(projectId);
        }
        const placement = options?.experimental_placement;
        const state = {
          ...(options?.focusPrompt ? { focusPrompt: true } : {}),
          ...pluginComposeRouteState(pluginId, "openNewThread", {
            sectionId:
              placement !== undefined
                ? placement.sectionId
                : options?.sectionId,
            pinned: placement?.pinned,
            environmentId: options?.environmentId,
            hostId: options?.hostId,
          }),
        };
        navigate(
          getRootComposeRoutePath(),
          Object.keys(state).length > 0 ? { state } : undefined,
        );
      },
      async setPinned(threadId, pinned) {
        const entry = requireEntry(threadId);
        if ((entry.pinnedAt !== null) === pinned) return;
        hostActions.togglePin(entry);
      },
      async setRead(threadId, read) {
        const entry = requireEntry(threadId);
        const isRead = (entry.lastReadAt ?? 0) >= entry.latestAttentionAt;
        if (isRead === read) return;
        hostActions.toggleRead(entry);
      },
      async rename(threadId, title) {
        await updateThreadAsync({ id: threadId, title });
      },
      archive(threadId) {
        hostActions.archiveThreadAndChildren(requireEntry(threadId));
      },
      async experimental_archiveEnvironmentThreads(environmentId) {
        for (const entry of entriesById.values()) {
          if (entry.environmentId !== environmentId || entry.archivedAt !== null)
            continue;
          const parent =
            entry.parentThreadId === null
              ? undefined
              : entriesById.get(entry.parentThreadId);
          if (parent?.environmentId === environmentId) continue;
          hostActions.archiveThreadAndChildren(entry);
        }
      },
      requestDelete(threadId) {
        hostActions.requestDelete(requireEntry(threadId));
      },
    }),
    [
      entriesById,
      hostActions,
      isCompact,
      navigate,
      pluginId,
      requireEntry,
      setRootComposeProjectId,
      store,
      updateThreadAsync,
    ],
  );
}

export function useSidebarThreadPullRequest(
  threadId: string,
): PluginSidebarThreadPullRequestState {
  const entry = useSidebarThreadEntry(threadId);
  const environmentId = entry?.environmentId ?? null;
  const query = useEnvironmentPullRequest(environmentId);
  const pullRequest = getEnvironmentPullRequestFromResponse(query.data);

  return useMemo<PluginSidebarThreadPullRequestState>(
    () => ({
      isLoading: environmentId !== null && query.isPending,
      pullRequest:
        pullRequest === null
          ? null
          : {
              number: pullRequest.number,
              title: pullRequest.title,
              url: pullRequest.url,
              state: pullRequest.state,
              attention: pullRequest.attention,
              ...pullRequestDetailsFromAttention(pullRequest.attention),
            },
    }),
    [environmentId, pullRequest, query.isPending],
  );
}

function pullRequestDetailsFromAttention(
  attention: PluginSidebarPullRequest["attention"],
): Pick<
  PluginSidebarPullRequest,
  | "experimental_autoMerge"
  | "experimental_inMergeQueue"
  | "experimental_checks"
  | "experimental_review"
  | "experimental_mergeability"
> {
  return {
    experimental_autoMerge: false,
    experimental_inMergeQueue: attention === "queued" ? true : null,
    experimental_checks: {
      state:
        attention === "checks_failed"
          ? "failing"
          : attention === "checks_pending"
            ? "pending"
            : "unknown",
    },
    experimental_review: {
      state:
        attention === "changes_requested" || attention === "review_requested"
          ? attention
          : "none",
    },
    experimental_mergeability: {
      state:
        attention === "conflicts" ||
        attention === "blocked" ||
        attention === "draft"
          ? attention
          : attention === "ready_to_merge"
            ? "mergeable"
            : "unknown",
    },
  };
}
