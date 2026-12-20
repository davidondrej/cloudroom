import { useCallback, useEffect, useMemo, useRef } from "react";
import {
  useQuery,
  useQueryClient,
  type NotifyOnChangeProps,
  type QueryClient,
  type UseQueryOptions,
} from "@tanstack/react-query";
import {
  prependOlderTimelineRows,
  type FilePreview,
} from "@cloudroom/client-core";
import {
  applyTimelineDelta,
  type ThreadConversationOutlineResponse,
  type ThreadStorageFileListResponse,
  type ThreadStorageLocationResponse,
  type ThreadStoragePathListResponse,
  type ThreadTimelineResponse,
  type TimelineTurnSummaryDetailsResponse,
} from "@cloudroom/server-contract";
import { COMPACT_VIEWPORT_QUERY } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import { getMediaQuerySnapshot } from "@cloudroom/shared-ui/hooks/use-media-query";
import { useThreadDetailRealtimeSubscription } from "@/hooks/useRealtimeSubscription";
import * as api from "@/lib/api";
import type { PathListOptions } from "@/lib/path-list-options";
import { sdk } from "@/lib/sdk";
import type { ThreadStorageFileListOptions } from "@/lib/thread-storage-files";
import {
  RECENT_THREAD_GC_TIME,
  useRememberRecentThread,
} from "../cache-owners/recent-thread-cache";
import {
  TRANSIENT_READ_RETRY_DELAY_MS,
  requireThreadId,
  shouldRetryTransientReadQuery,
} from "./query-helpers";
import {
  threadConversationOutlineQueryKey,
  threadHostFilePreviewQueryKey,
  threadStorageFilePreviewQueryKey,
  threadStorageFilesQueryKey,
  threadStorageLocationQueryKey,
  threadStoragePathsQueryKey,
  threadTimelineQueryKey,
  threadTimelineTurnSummaryDetailsQueryKey,
  type ThreadTimelineTurnSummaryDetailsQueryIdentity,
} from "./query-keys";
import { resolveThreadTimelinePlaceholder } from "./query-placeholders";
import {
  HEAVY_PAYLOAD_QUERY_POLICY,
  REALTIME_OWNED_MOUNT_BASELINE_QUERY_POLICY,
  RESUME_REFETCH_QUERY_POLICY,
} from "./query-policies";
import type { ThreadQueryCommonOptions } from "./thread-list-queries";

export const COMPACT_THREAD_TIMELINE_SEGMENT_LIMIT = 8;

export function useSubscribedThreadQuery<TQueryFnData, TData = TQueryFnData>(
  threadId: string,
  enabled: boolean,
  options: Omit<UseQueryOptions<TQueryFnData, Error, TData>, "enabled">,
) {
  const active = enabled && threadId.length > 0;
  useThreadDetailRealtimeSubscription(threadId, { enabled: active });
  return useQuery<TQueryFnData, Error, TData>({ ...options, enabled: active });
}

const HOVER_DELAY_MS = 60;
const PREFETCH_STALE_MS = 5_000;
const OUTLINE_STALE_MS = 60_000;

export interface ThreadTimelineHookOptions<
  TData,
> extends ThreadQueryCommonOptions {
  notifyOnChangeProps?: NotifyOnChangeProps;
  /** Narrow selection so streaming rows do not trigger unnecessary renders. */
  select?: (timeline: ThreadTimelineResponse) => TData;
}

function buildCompactSegmentParam():
  | { segmentLimit: string }
  | Record<string, never> {
  return getMediaQuerySnapshot(COMPACT_VIEWPORT_QUERY)
    ? { segmentLimit: String(COMPACT_THREAD_TIMELINE_SEGMENT_LIMIT) }
    : {};
}

export async function loadThreadTimelineWithDelta(args: {
  queryClient: QueryClient;
  signal: AbortSignal;
  threadId: string;
}): Promise<ThreadTimelineResponse> {
  const { queryClient, signal, threadId } = args;
  const cached = queryClient.getQueryData<ThreadTimelineResponse>(
    threadTimelineQueryKey(threadId),
  );
  const segmentParam = buildCompactSegmentParam();

  const initial = await sdk.threads.timeline({
    ...segmentParam,
    signal,
    threadId,
    ...(cached?.maxSeq !== undefined
      ? { afterSequence: String(cached.maxSeq) }
      : {}),
  });
  if (initial.delta === undefined) {
    return initial;
  }
  const mergedRows = cached
    ? applyTimelineDelta(cached.rows, initial.delta)
    : null;
  if (mergedRows !== null) {
    return { ...initial, delta: undefined, rows: mergedRows };
  }
  return sdk.threads.timeline({ ...segmentParam, signal, threadId });
}

/** Warms a thread's timeline into the cache without rejecting on fetch errors. */
export async function prefetchThreadTimeline(
  queryClient: QueryClient,
  threadId: string,
  options?: { gcTime?: number; refresh?: boolean | "force" },
): Promise<void> {
  if (!threadId) {
    return;
  }
  const key = threadTimelineQueryKey(threadId);
  if (!options?.refresh && queryClient.getQueryData(key) !== undefined) {
    return;
  }
  await queryClient.prefetchQuery({
    queryFn: ({ signal }) =>
      loadThreadTimelineWithDelta({ queryClient, signal, threadId }),
    queryKey: key,
    staleTime: options?.refresh === "force" ? 0 : PREFETCH_STALE_MS,
    ...(options?.gcTime !== undefined ? { gcTime: options.gcTime } : {}),
  });
}

export function usePrefetchThreadOnHover(threadId: string) {
  const queryClient = useQueryClient();
  const timerRef = useRef<number | null>(null);

  const cancel = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => cancel, [cancel]);

  return useMemo(
    () => ({
      onPointerEnter: () => {
        cancel();
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          void prefetchThreadTimeline(queryClient, threadId);
        }, HOVER_DELAY_MS);
      },
      onPointerLeave: cancel,
    }),
    [cancel, queryClient, threadId],
  );
}

export function useThreadTimeline<TData = ThreadTimelineResponse>(
  id: string,
  options?: ThreadTimelineHookOptions<TData>,
) {
  const queryClient = useQueryClient();
  const active = (options?.enabled ?? true) && Boolean(id);
  useRememberRecentThread(id, active);

  return useSubscribedThreadQuery<ThreadTimelineResponse, TData>(id, active, {
    gcTime: RECENT_THREAD_GC_TIME,
    placeholderData: (prev, prevQuery) =>
      resolveThreadTimelinePlaceholder(prev, prevQuery?.queryKey, id),
    queryFn: ({ signal }) =>
      loadThreadTimelineWithDelta({
        queryClient,
        signal,
        threadId: requireThreadId(id, "useThreadTimeline"),
      }),
    queryKey: threadTimelineQueryKey(id),
    refetchOnMount: options?.refetchOnMount ?? true,
    retry: shouldRetryTransientReadQuery,
    retryDelay: TRANSIENT_READ_RETRY_DELAY_MS,
    ...(options?.notifyOnChangeProps !== undefined
      ? { notifyOnChangeProps: options.notifyOnChangeProps }
      : {}),
    ...(options?.select !== undefined ? { select: options.select } : {}),
    ...(options?.staleTime !== undefined
      ? { staleTime: options.staleTime }
      : {}),
  });
}

export function useThreadConversationOutline(
  id: string,
  options?: ThreadQueryCommonOptions,
) {
  return useSubscribedThreadQuery<ThreadConversationOutlineResponse>(
    id,
    options?.enabled ?? true,
    {
      queryFn: ({ signal }) =>
        sdk.threads.conversationOutline({
          signal,
          threadId: requireThreadId(id, "useThreadConversationOutline"),
        }),
      queryKey: threadConversationOutlineQueryKey(id),
      refetchOnMount: options?.refetchOnMount ?? true,
      ...(options?.staleTime !== undefined
        ? { staleTime: options.staleTime }
        : {}),
    },
  );
}

export function fetchThreadConversationOutline(
  queryClient: QueryClient,
  threadId: string,
  staleTime = OUTLINE_STALE_MS,
): Promise<ThreadConversationOutlineResponse> {
  return queryClient.fetchQuery<ThreadConversationOutlineResponse>({
    queryFn: () => sdk.threads.conversationOutline({ threadId }),
    queryKey: threadConversationOutlineQueryKey(threadId),
    staleTime,
  });
}

async function fetchFullTurnSummaryDetails(
  identity: ThreadTimelineTurnSummaryDetailsQueryIdentity,
  signal: AbortSignal,
): Promise<TimelineTurnSummaryDetailsResponse> {
  const baseParams = {
    signal,
    sourceSeqEnd: String(identity.sourceSeqEnd),
    sourceSeqStart: String(identity.sourceSeqStart),
    threadId: requireThreadId(
      identity.threadId,
      "useThreadTimelineTurnSummaryDetails",
    ),
    turnId: identity.turnId,
  };
  const head = await sdk.threads.timelineTurnSummaryDetails(baseParams);
  let rows = head.rows;
  let nextCursor = head.olderCursor;
  while (nextCursor) {
    const older = await sdk.threads.timelineTurnSummaryDetails({
      ...baseParams,
      beforeCursor: nextCursor,
    });
    rows = prependOlderTimelineRows({
      loadedRows: rows,
      olderRows: older.rows,
    });
    nextCursor = older.olderCursor;
  }
  return { ...head, olderCursor: null, rows };
}

export function useThreadTimelineTurnSummaryDetails(
  identity: ThreadTimelineTurnSummaryDetailsQueryIdentity,
  options?: ThreadQueryCommonOptions,
) {
  return useQuery<TimelineTurnSummaryDetailsResponse>({
    ...HEAVY_PAYLOAD_QUERY_POLICY,
    enabled:
      (options?.enabled ?? true) &&
      Boolean(identity.threadId) &&
      Boolean(identity.turnId),
    meta: {
      errorMessage: "Failed to load turn summary details.",
      showErrorToast: false,
    },
    queryFn: ({ signal }) => fetchFullTurnSummaryDetails(identity, signal),
    queryKey: threadTimelineTurnSummaryDetailsQueryKey(identity),
    refetchOnMount: options?.refetchOnMount ?? true,
    staleTime: options?.staleTime ?? Number.POSITIVE_INFINITY,
  });
}

export function useThreadStorageFiles(
  id: string,
  listOptions: ThreadStorageFileListOptions,
  options?: ThreadQueryCommonOptions,
) {
  return useSubscribedThreadQuery<ThreadStorageFileListResponse>(
    id,
    options?.enabled ?? true,
    {
      ...REALTIME_OWNED_MOUNT_BASELINE_QUERY_POLICY,
      queryFn: ({ signal }) => {
        const query = listOptions.query?.trim() ?? "";
        return sdk.threads.storageFiles({
          limit: String(listOptions.limit),
          signal,
          threadId: requireThreadId(id, "useThreadStorageFiles"),
          ...(query ? { query } : {}),
        });
      },
      queryKey: threadStorageFilesQueryKey(id, listOptions),
    },
  );
}

export function useThreadStorageLocation(
  id: string,
  options?: ThreadQueryCommonOptions,
) {
  return useSubscribedThreadQuery<ThreadStorageLocationResponse>(
    id,
    options?.enabled ?? true,
    {
      ...REALTIME_OWNED_MOUNT_BASELINE_QUERY_POLICY,
      queryFn: ({ signal }) =>
        sdk.threads.storageLocation({
          signal,
          threadId: requireThreadId(id, "useThreadStorageLocation"),
        }),
      queryKey: threadStorageLocationQueryKey(id),
    },
  );
}

export function useThreadStoragePaths(
  id: string,
  listOptions: PathListOptions,
  options?: ThreadQueryCommonOptions,
) {
  return useSubscribedThreadQuery<ThreadStoragePathListResponse>(
    id,
    options?.enabled ?? true,
    {
      ...REALTIME_OWNED_MOUNT_BASELINE_QUERY_POLICY,
      placeholderData: (prev) => prev,
      queryFn: ({ signal }) => {
        const query = listOptions.query?.trim() ?? "";
        return sdk.threads.storagePaths({
          includeDirectories: listOptions.includeDirectories ? "true" : "false",
          includeFiles: listOptions.includeFiles ? "true" : "false",
          limit: String(listOptions.limit),
          signal,
          threadId: requireThreadId(id, "useThreadStoragePaths"),
          ...(query ? { query } : {}),
        });
      },
      queryKey: threadStoragePathsQueryKey(id, listOptions),
    },
  );
}

export function useThreadStorageFilePreview(
  id: string,
  path: string | null,
  options?: ThreadQueryCommonOptions,
) {
  return useSubscribedThreadQuery<FilePreview>(
    id,
    (options?.enabled ?? true) && Boolean(path),
    {
      ...REALTIME_OWNED_MOUNT_BASELINE_QUERY_POLICY,
      ...HEAVY_PAYLOAD_QUERY_POLICY,
      queryFn: ({ signal }) =>
        api.getThreadStorageFilePreview(
          requireThreadId(id, "useThreadStorageFilePreview"),
          path ?? "",
          signal,
        ),
      queryKey: threadStorageFilePreviewQueryKey(id, path),
    },
  );
}

export function useThreadHostFilePreview(
  id: string,
  environmentId: string | null | undefined,
  path: string | null,
  options?: ThreadQueryCommonOptions,
) {
  return useSubscribedThreadQuery<FilePreview>(
    id,
    (options?.enabled ?? true) && Boolean(path),
    {
      ...RESUME_REFETCH_QUERY_POLICY,
      ...HEAVY_PAYLOAD_QUERY_POLICY,
      queryFn: ({ signal }) =>
        api.getThreadHostFilePreview(
          requireThreadId(id, "useThreadHostFilePreview"),
          path ?? "",
          signal,
        ),
      queryKey: threadHostFilePreviewQueryKey(id, environmentId, path),
    },
  );
}
