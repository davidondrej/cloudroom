import type {
  ThreadListFilters,
  ThreadSearchFilters,
} from "@cloudroom/client-core";
import {
  DEFAULT_FILE_ONLY_PATH_LIST_OPTIONS,
  type PathListOptions,
} from "@/lib/path-list-options";
import {
  DEFAULT_THREAD_STORAGE_FILE_LIST_OPTIONS,
  type ThreadStorageFileListOptions,
} from "@/lib/thread-storage-files";

type OptionalId = string | null | undefined;

const tagPrefix =
  <T extends string>(tag: T) =>
  (): readonly [T] =>
    [tag] as const;

const tagKey =
  <T extends string, Id = string>(tag: T) =>
  (id: Id): readonly [T, Id] =>
    [tag, id] as const;

export const SIDEBAR_NAVIGATION_QUERY_KEY = "sidebarNavigation";
export const THREADS_QUERY_KEY = "threads";
export const THREAD_QUERY_KEY = "thread";
export const THREAD_TIMELINE_QUERY_KEY = "threadTimeline";
export const ARCHIVED_THREADS_LIST_KIND = "archivedList";

export interface ThreadListQueryFilters {
  archived: boolean;
  hasParent?: ThreadListFilters["hasParent"];
  limit?: number;
  originKind?: ThreadListFilters["originKind"];
  parentThreadId?: string;
  projectId?: string;
  sourceThreadId?: string;
}

interface ThreadSearchQueryFilters {
  hasParent?: ThreadSearchFilters["hasParent"];
  limitPerGroup: NonNullable<ThreadSearchFilters["limitPerGroup"]>;
  projectId?: ThreadSearchFilters["projectId"];
  query: ThreadSearchFilters["query"];
}

export type ArchivedThreadsKindFilter = "all" | "root" | "child";

export interface ArchivedThreadsListFilters {
  kind?: ArchivedThreadsKindFilter;
  projectId?: string;
}

export type TerminalQueryScope =
  | { kind: "thread"; threadId: string }
  | { kind: "environment"; environmentId: string }
  | { kind: "host_path"; cwd?: string; hostId: string };

export interface ThreadTimelineTurnSummaryDetailsQueryIdentity {
  sourceSeqEnd: number;
  sourceSeqStart: number;
  threadId: string;
  turnId: string;
}

export const sidebarNavigationQueryKey = tagPrefix(
  SIDEBAR_NAVIGATION_QUERY_KEY,
);
export type SidebarNavigationQueryKey = ReturnType<
  typeof sidebarNavigationQueryKey
>;

export const threadsQueryKey = tagPrefix(THREADS_QUERY_KEY);
export const threadListQueryKey = (filters: ThreadListQueryFilters) =>
  [THREADS_QUERY_KEY, filters] as const;

export const threadSearchQueryKey = (filters: ThreadSearchQueryFilters) =>
  ["threadSearch", filters] as const;
export const threadSearchQueryKeyPrefix = tagPrefix("threadSearch");

export const archivedThreadsListQueryKey = (
  filters: ArchivedThreadsListFilters,
) => [THREADS_QUERY_KEY, ARCHIVED_THREADS_LIST_KIND, filters] as const;

/** Nested under the archived list key so list invalidations refresh counts too. */
export const archivedThreadCountsQueryKey = (
  filters: ArchivedThreadsListFilters,
) => [...archivedThreadsListQueryKey(filters), "count"] as const;

export function disabledThreadListQueryKey(
  filters?: ThreadListQueryFilters,
): readonly ["threadsDisabled", ThreadListQueryFilters?] {
  return filters ? ["threadsDisabled", filters] : ["threadsDisabled"];
}

export const threadQueryKey = tagKey(THREAD_QUERY_KEY);
export const allThreadQueryKeyPrefix = tagPrefix(THREAD_QUERY_KEY);
export const threadTabsQueryKey = tagKey("threadTabs");
export const threadDetailBootstrapQueryKey = tagKey("threadDetailBootstrap");
export const allThreadDetailBootstrapQueryKeyPrefix = tagPrefix(
  "threadDetailBootstrap",
);
export const threadReasoningSaveKey = (threadId: string) => [
  "thread-reasoning",
  threadId,
];
export const threadDefaultExecutionOptionsQueryKey = tagKey(
  "threadDefaultExecutionOptions",
);
export const allThreadDefaultExecutionOptionsQueryKeyPrefix = tagPrefix(
  "threadDefaultExecutionOptions",
);
export const threadQueuedMessagesQueryKey = tagKey("threadQueuedMessages");
export const allThreadQueuedMessagesQueryKeyPrefix = tagPrefix(
  "threadQueuedMessages",
);
export const threadPromptHistoryQueryKey = tagKey("threadPromptHistory");
export const threadPromptHistoryQueryKeyPrefix = tagPrefix(
  "threadPromptHistory",
);
export const threadPendingInteractionsQueryKey = tagKey(
  "threadPendingInteractions",
);
export const allThreadPendingInteractionsQueryKeyPrefix = tagPrefix(
  "threadPendingInteractions",
);
export const terminalsQueryKey = (scope: TerminalQueryScope) =>
  ["terminals", scope] as const;
export const allTerminalsQueryKeyPrefix = tagPrefix("terminals");

// Storage & files
export const threadStorageFilesQueryKey = (
  threadId: string,
  options: ThreadStorageFileListOptions = DEFAULT_THREAD_STORAGE_FILE_LIST_OPTIONS,
) => ["threadStorageFiles", threadId, options] as const;
export const allThreadStorageFilesQueryKeyPrefix =
  tagPrefix("threadStorageFiles");
export const threadStorageFilesForThreadQueryKeyPrefix =
  tagKey("threadStorageFiles");

export const threadStorageLocationQueryKey = tagKey("threadStorageLocation");
export const allThreadStorageLocationsQueryKeyPrefix = tagPrefix(
  "threadStorageLocation",
);

export const threadStoragePathsQueryKey = (
  threadId: string,
  options: PathListOptions = DEFAULT_FILE_ONLY_PATH_LIST_OPTIONS,
) => ["threadStoragePaths", threadId, options] as const;
export const allThreadStoragePathsQueryKeyPrefix =
  tagPrefix("threadStoragePaths");
export const threadStoragePathsForThreadQueryKeyPrefix =
  tagKey("threadStoragePaths");

export const threadStorageFilePreviewQueryKey = (
  threadId: string,
  path: string | null,
) => ["threadStorageFilePreview", threadId, path] as const;
export const allThreadStorageFilePreviewQueryKeyPrefix = tagPrefix(
  "threadStorageFilePreview",
);
export const threadStorageFilePreviewQueryKeyPrefix = tagKey(
  "threadStorageFilePreview",
);

export const threadHostFilePreviewQueryKey = (
  threadId: string,
  environmentId: OptionalId,
  path: string | null,
) => ["threadHostFilePreview", threadId, environmentId, path] as const;
export const allThreadHostFilePreviewQueryKeyPrefix = tagPrefix(
  "threadHostFilePreview",
);

export const threadFileExistenceQueryKeyPrefix = tagKey("threadFileExistence");
export const threadFileExistenceQueryKey = (
  threadId: string | null,
  path: string | null,
) => ["threadFileExistence", threadId, path] as const;

// Timeline
export const threadTimelineQueryKey = tagKey(THREAD_TIMELINE_QUERY_KEY);
export const threadTimelineQueryKeyPrefix = tagKey(THREAD_TIMELINE_QUERY_KEY);
export const allThreadTimelineQueryKeyPrefix = tagPrefix(
  THREAD_TIMELINE_QUERY_KEY,
);
export const threadConversationOutlineQueryKey = tagKey(
  "threadConversationOutline",
);
export const threadConversationOutlineQueryKeyPrefix = tagKey(
  "threadConversationOutline",
);
export const allThreadConversationOutlineQueryKeyPrefix = tagPrefix(
  "threadConversationOutline",
);
export const threadTimelineTurnSummaryDetailsQueryKey = ({
  sourceSeqEnd,
  sourceSeqStart,
  threadId,
  turnId,
}: ThreadTimelineTurnSummaryDetailsQueryIdentity) =>
  [
    "threadTimelineTurnSummaryDetails",
    threadId,
    turnId,
    sourceSeqStart,
    sourceSeqEnd,
  ] as const;
export const threadTimelineTurnSummaryDetailsQueryKeyPrefix = tagKey(
  "threadTimelineTurnSummaryDetails",
);
export const allThreadTimelineTurnSummaryDetailsQueryKeyPrefix = tagPrefix(
  "threadTimelineTurnSummaryDetails",
);
