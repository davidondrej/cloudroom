import { useCallback, useState } from "react";
import { useQueryClient, type QueryObserverResult } from "@tanstack/react-query";
import {
  areTimelinePaginationCursorsEqual,
  buildLoadedTimelineState,
  mergeLoadedTimelineWithLatest,
  prependOlderTimelineRows,
  recoverLoadedTimelineAfterStaleCursor,
  resolveLoadedTimelineSurfaceKey,
  type LoadedTimelineState,
} from "@cloudroom/client-core";
import type { ThreadTimelineResponse, TimelineRow } from "@cloudroom/server-contract";
import { useConnectionAwareQueryState } from "@/hooks/queries/connection-aware-query-state";
import { isTransientReadError } from "@/hooks/queries/query-helpers";
import { threadTimelineQueryKey } from "@/hooks/queries/query-keys";
import { useThreadTimeline } from "@/hooks/queries/thread-queries";
import { RoomHttpError, sdk } from "@/lib/net/sdk";

type ObservedQueryProp = keyof QueryObserverResult<ThreadTimelineResponse>;

const POPULATED_PROPS: ObservedQueryProp[] = ["data", "error", "isLoading", "isLoadingError"];
export const TIMELINE_CONTROLLER_PROPS_WITHOUT_ROWS: ObservedQueryProp[] = [...POPULATED_PROPS, "isFetching"];

export interface TimelineControllerInput {
  enabled?: boolean;
  surfaceKey?: string;
  threadId: string;
}

export interface UseThreadTimelineControllerResult {
  activePromptMode: ThreadTimelineResponse["activePromptMode"];
  activeThinking: ThreadTimelineResponse["activeThinking"];
  activeTurnStartedAt?: ThreadTimelineResponse["activeTurnStartedAt"];
  activeWorkflows: ThreadTimelineResponse["activeWorkflows"];
  activeBackgroundCommands: ThreadTimelineResponse["activeBackgroundCommands"];
  contextBoundarySeq: ThreadTimelineResponse["contextBoundarySeq"];
  contextWindowUsage: ThreadTimelineResponse["contextWindowUsage"];
  goal: ThreadTimelineResponse["goal"];
  modelFallback: ThreadTimelineResponse["modelFallback"];
  hasOlderTimelineRows: boolean;
  isLoadingOlderTimelineRows: boolean;
  loadOlderTimelineRows: () => Promise<void>;
  pendingTodos: ThreadTimelineResponse["pendingTodos"];
  timelineError: Error | null;
  timelineLoading: boolean;
  timelineRows: TimelineRow[];
}

function emptyState(surfaceKey: string): LoadedTimelineState {
  return buildLoadedTimelineState({ latestWindowEndSequence: null, latestRows: [], olderCursor: null, surfaceKey });
}

function syncLoaded(
  current: LoadedTimelineState,
  latestTimeline: ThreadTimelineResponse | undefined,
  surfaceKey: string,
): LoadedTimelineState {
  if (!latestTimeline) return current.surfaceKey === surfaceKey ? current : emptyState(surfaceKey);
  return mergeLoadedTimelineWithLatest({ current, latestTimeline, surfaceKey });
}

async function loadPageWithBusyFlag(params: {
  threadId: string;
  surfaceKey: string;
  cursor: NonNullable<LoadedTimelineState["olderCursor"]>;
  latestTimeline: ThreadTimelineResponse | undefined;
  refetchLatest: () => Promise<{ data?: ThreadTimelineResponse }>;
  applyUpdate: (fn: (cur: LoadedTimelineState) => LoadedTimelineState) => void;
  setBusy: (busy: boolean) => void;
}): Promise<void> {
  const { threadId, surfaceKey, cursor, latestTimeline, refetchLatest, applyUpdate, setBusy } = params;
  setBusy(true);
  try {
    const page = await sdk.threads.timeline({
      beforeAnchorId: cursor.anchorId,
      beforeAnchorSeq: String(cursor.anchorSeq),
      threadId,
    });
    const olderRows = [...page.rows];
    applyUpdate((cur) =>
      cur.surfaceKey === surfaceKey && areTimelinePaginationCursorsEqual({ left: cur.olderCursor, right: cursor })
        ? { ...cur, olderCursor: page.timelinePage.olderCursor, rows: prependOlderTimelineRows({ loadedRows: cur.rows, olderRows }) }
        : cur,
    );
  } catch (err) {
    if (!(err instanceof RoomHttpError && err.status === 400 && err.code === "invalid_request")) throw err;
    const recovered = (await refetchLatest()).data ?? latestTimeline;
    applyUpdate((cur) => {
      if (cur.surfaceKey !== surfaceKey) return cur;
      return recovered
        ? recoverLoadedTimelineAfterStaleCursor({ current: cur, latestTimeline: recovered, surfaceKey })
        : { ...cur, olderCursor: null };
    });
  } finally {
    setBusy(false);
  }
}

export function useTimelineControllerImpl({
  enabled = true,
  surfaceKey: explicitSurfaceKey,
  threadId,
}: TimelineControllerInput): UseThreadTimelineControllerResult {
  const queryClient = useQueryClient();
  const notifyOnChangeProps = useCallback((): ObservedQueryProp[] => {
    const cached = queryClient.getQueryData<ThreadTimelineResponse>(threadTimelineQueryKey(threadId));
    return cached && cached.rows.length > 0 ? POPULATED_PROPS : TIMELINE_CONTROLLER_PROPS_WITHOUT_ROWS;
  }, [queryClient, threadId]);

  const query = useThreadTimeline(threadId, { enabled, notifyOnChangeProps, refetchOnMount: "always" });
  const latest = query.data;
  const surfaceKey = resolveLoadedTimelineSurfaceKey(explicitSurfaceKey ?? threadId, latest);

  const [tracker, setTracker] = useState<{ snapshot: ThreadTimelineResponse | undefined; state: LoadedTimelineState }>(() => ({
    snapshot: latest,
    state: syncLoaded(emptyState(surfaceKey), latest, surfaceKey),
  }));

  let loaded = tracker.state;
  if (tracker.snapshot !== latest || loaded.surfaceKey !== surfaceKey) {
    loaded = syncLoaded(tracker.state, latest, surfaceKey);
    setTracker({ snapshot: latest, state: loaded });
  }

  const patchLoaded = useCallback((fn: (cur: LoadedTimelineState) => LoadedTimelineState) => {
    setTracker((prev) => {
      const next = fn(prev.state);
      return next === prev.state ? prev : { ...prev, state: next };
    });
  }, []);

  const [busy, setBusy] = useState(false);
  const olderCursor = loaded.surfaceKey === surfaceKey ? loaded.olderCursor : null;
  const refetchLatest = query.refetch;

  const loadOlderTimelineRows = useCallback(async () => {
    if (!enabled || !olderCursor || !threadId || busy) return;
    await loadPageWithBusyFlag({
      threadId,
      surfaceKey,
      cursor: olderCursor,
      latestTimeline: latest,
      refetchLatest,
      applyUpdate: patchLoaded,
      setBusy,
    });
  }, [busy, enabled, latest, olderCursor, patchLoaded, refetchLatest, surfaceKey, threadId]);

  const timelineRows = loaded.surfaceKey === surfaceKey && loaded.rows.length > 0 ? loaded.rows : (latest?.rows ?? []);
  const conn = useConnectionAwareQueryState({
    hasResolvedData: latest !== undefined || timelineRows.length > 0,
    isFetching: query.isFetching,
    isLoadingError: query.isLoadingError,
    isRecoverableLoadingError: isTransientReadError(query.error),
  });
  const timelineLoading =
    query.isLoading ||
    (conn.status === "loading" && timelineRows.length === 0) ||
    (query.isFetching && timelineRows.length === 0);

  return {
    activePromptMode: latest?.activePromptMode ?? null,
    activeThinking: latest?.activeThinking ?? null,
    activeTurnStartedAt: latest?.activeTurnStartedAt,
    activeWorkflows: latest?.activeWorkflows ?? [],
    activeBackgroundCommands: latest?.activeBackgroundCommands ?? [],
    contextBoundarySeq: latest?.contextBoundarySeq ?? null,
    contextWindowUsage: latest?.contextWindowUsage,
    goal: latest?.goal ?? null,
    modelFallback: latest?.modelFallback ?? null,
    hasOlderTimelineRows: olderCursor !== null,
    isLoadingOlderTimelineRows: busy,
    loadOlderTimelineRows,
    pendingTodos: latest?.pendingTodos ?? null,
    timelineError: timelineLoading || conn.status !== "unavailable" ? null : query.error,
    timelineLoading,
    timelineRows,
  };
}
