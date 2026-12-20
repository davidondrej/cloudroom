import type { QueryClient, QueryKey } from "@tanstack/react-query";
import {
  shouldQueueFollowUpMessage,
  type AppCreateThreadRequest,
} from "@cloudroom/client-core";
import type {
  PromptHistoryEntry,
  ThreadListEntry,
  ThreadWithRuntime,
} from "@cloudroom/domain";
import type {
  PromptHistoryResponse,
  SendMessageResponse,
  ThreadResponse,
  ThreadSearchResponse,
  ThreadTimelineResponse,
  UpdateThreadRequest,
} from "@cloudroom/server-contract";
import { prependPromptHistoryEntry } from "@/lib/prompt-history";
import { randomId } from "@/lib/random-id";
import type { SendThreadMessageMutationRequest } from "../mutations/mutation-request-types";
import {
  projectPromptHistoryQueryKey,
  projectSourceBranchesQueryKeyPrefix,
  threadQueryKey,
  threadSearchQueryKeyPrefix,
  threadTimelineQueryKeyPrefix,
  threadsQueryKey,
} from "../queries/query-keys";
import {
  invalidateProjectPromptHistoryQueries,
  invalidateThreadAcceptedMessageQueriesWithoutRealtime,
  invalidateThreadListMembershipQueries,
  invalidateThreadQueueQueries,
  invalidateThreadQueuedMessageListQuery,
  markThreadAcceptedMessageQueriesStale,
  refetchThreadListsAfterComposerThreadCreate,
} from "./mutation-cache-effects";
import {
  applyToCachedThreadListsAndSidebarNavigation,
  insertOptimisticTimelineRow,
  optimisticallyInsertThread,
  removeOptimisticTimelineRow,
  updateCachedThread,
} from "./query-cache";
import {
  applyToCachedThreadLists,
  getCachedThreadLists,
  mapThreadListPages,
} from "./thread-list-cache-data";
import {
  applyOptimisticAcceptedTurnThreadState,
  buildOptimisticUserMessageRow,
  cancelThreadTurnQueries,
  insertOptimisticQueuedMessage,
  prependThreadPromptHistory,
  reconcileAuthoritativeQueuedMessage,
  removeOptimisticQueuedMessage,
  restoreOptimisticThreadSnapshotIfUnchanged,
  revertOptimisticTurnSubmission,
} from "./thread-runtime-cache-shared";

export type SendThreadMessageTransaction =
  | {
      kind: "accepted-turn";
      optimisticCreatedAt: number;
      optimisticRowId: string;
      optimisticThreadDataUpdateCount: number | null;
      previousThread: ThreadResponse | undefined;
    }
  | {
      kind: "queued-message";
      optimisticCreatedAt: number;
      optimisticQueuedMessageId: string;
      previousThreadStatus: ThreadWithRuntime["status"] | null;
    };

interface StopFieldSnapshot {
  optimisticUpdatedAt: number;
  previousDisplayStatus: ThreadWithRuntime["runtime"]["displayStatus"];
  previousStatus: ThreadWithRuntime["status"];
  previousUpdatedAt: number;
}

export interface StopThreadTransaction {
  detailRestore: StopFieldSnapshot | null;
  listRestores: readonly {
    queryKey: QueryKey;
    restore: StopFieldSnapshot;
  }[];
}

function makeDraftPromptHistoryEntry(
  createdAt: number,
  input: PromptHistoryEntry["input"],
): PromptHistoryEntry {
  return {
    createdAt,
    id: `optimistic-prompt-history:${randomId()}`,
    input,
  };
}

function hasPendingProviderOrCloudModelSwitch(
  queryClient: QueryClient,
  threadId: string,
  thread: ThreadWithRuntime | undefined,
): boolean {
  const pending = queryClient.getMutationCache().findAll({
    exact: true,
    mutationKey: ["thread-update", threadId],
    status: "pending",
  });
  return pending.some((mutation) => {
    const vars = mutation.state.variables as UpdateThreadRequest | undefined;
    if (!vars) {
      return false;
    }
    if (vars.resend === true) {
      return true;
    }
    if (
      vars.providerId !== undefined &&
      vars.providerId !== thread?.providerId
    ) {
      return true;
    }
    return (
      thread?.executionTarget === "cloud" &&
      typeof vars.model === "string" &&
      vars.idleSessionOnly !== true
    );
  });
}

function shouldStageAsQueued(
  queryClient: QueryClient,
  request: SendThreadMessageMutationRequest,
  thread: ThreadWithRuntime | undefined,
): boolean {
  if (request.sendAt !== undefined && request.sendAt > Date.now()) {
    return true;
  }
  if (request.mode !== "queue-if-active") {
    return false;
  }
  const threadBusy =
    thread?.status === "active" ||
    thread?.status === "pending" ||
    (thread?.runtime?.displayStatus !== undefined &&
      shouldQueueFollowUpMessage(thread.runtime.displayStatus));
  return (
    threadBusy ||
    hasPendingProviderOrCloudModelSwitch(queryClient, request.id, thread)
  );
}

function dropOptimisticTimelineRowIfPresent(
  queryClient: QueryClient,
  threadId: string,
  rowId: string,
): boolean {
  const present = queryClient
    .getQueriesData<ThreadTimelineResponse>({
      queryKey: threadTimelineQueryKeyPrefix(threadId),
    })
    .some(([, page]) => page?.rows.some((entry) => entry.id === rowId));
  removeOptimisticTimelineRow(queryClient, threadId, rowId);
  return present;
}

function zeroThreadBannerActivity(
  row: ThreadListEntry,
  threadId: string,
  kind: "goal" | "plan",
): ThreadListEntry {
  if (row.id !== threadId) {
    return row;
  }
  return {
    ...row,
    activity: {
      ...row.activity,
      ...(kind === "plan"
        ? { activePlanModeCount: 0 }
        : { activeGoalCount: 0 }),
    },
  };
}

function clearThreadBanner(
  queryClient: QueryClient,
  threadId: string,
  kind: "goal" | "plan",
): void {
  for (const [key, page] of queryClient.getQueriesData<ThreadTimelineResponse>({
    queryKey: threadTimelineQueryKeyPrefix(threadId),
  })) {
    if (page) {
      queryClient.setQueryData<ThreadTimelineResponse>(key, {
        ...page,
        ...(kind === "plan" ? { activePromptMode: null } : { goal: null }),
      });
    }
  }
  applyToCachedThreadListsAndSidebarNavigation(queryClient, (rows) =>
    rows.map((row) => zeroThreadBannerActivity(row, threadId, kind)),
  );
  queryClient.setQueriesData<ThreadSearchResponse>(
    { queryKey: threadSearchQueryKeyPrefix() },
    (search) => {
      if (!search) {
        return search;
      }
      const patchHits = (group: ThreadSearchResponse["active"]) => ({
        ...group,
        results: group.results.map((hit) => ({
          ...hit,
          thread: zeroThreadBannerActivity(hit.thread, threadId, kind),
        })),
      });
      return {
        active: patchHits(search.active),
        archived: patchHits(search.archived),
      };
    },
  );
}

export const applyThreadPlanCancellationResult = (args: {
  queryClient: QueryClient;
  threadId: string;
}): void => clearThreadBanner(args.queryClient, args.threadId, "plan");

export const applyThreadGoalClearResult = (args: {
  queryClient: QueryClient;
  threadId: string;
}): void => clearThreadBanner(args.queryClient, args.threadId, "goal");

export async function beginCreateThreadTransaction(args: {
  queryClient: QueryClient;
}): Promise<void> {
  await args.queryClient.cancelQueries({ queryKey: threadsQueryKey() });
}

export function applyCreateThreadResult(args: {
  queryClient: QueryClient;
  request: AppCreateThreadRequest;
  thread: ThreadResponse;
}): void {
  const { queryClient, request, thread } = args;
  queryClient.setQueryData<ThreadResponse>(threadQueryKey(thread.id), thread);
  optimisticallyInsertThread(queryClient, thread);
  queryClient.setQueryData<PromptHistoryResponse>(
    projectPromptHistoryQueryKey(request.projectId),
    (entries) =>
      prependPromptHistoryEntry(
        entries,
        makeDraftPromptHistoryEntry(thread.createdAt, request.input),
      ),
  );
  invalidateProjectPromptHistoryQueries({
    projectId: request.projectId,
    queryClient,
  });
  if (
    request.environment.type === "host" &&
    request.environment.workspace.type === "unmanaged" &&
    request.environment.workspace.branch !== undefined
  ) {
    void queryClient.invalidateQueries({
      queryKey: projectSourceBranchesQueryKeyPrefix(request.projectId),
    });
  }
  refetchThreadListsAfterComposerThreadCreate({ queryClient });
}

export async function beginSendThreadMessageTransaction(args: {
  queryClient: QueryClient;
  request: SendThreadMessageMutationRequest;
}): Promise<SendThreadMessageTransaction> {
  const { queryClient, request } = args;
  await cancelThreadTurnQueries(queryClient, request.id);

  const priorThread = queryClient.getQueryData<ThreadResponse>(
    threadQueryKey(request.id),
  );
  if (shouldStageAsQueued(queryClient, request, priorThread)) {
    const queued = insertOptimisticQueuedMessage({ queryClient, request });
    return {
      ...queued,
      kind: "queued-message",
      previousThreadStatus: priorThread?.status ?? null,
    };
  }

  const createdAt = Date.now();
  applyOptimisticAcceptedTurnThreadState({
    createdAt,
    queryClient,
    threadId: request.id,
  });
  const row = buildOptimisticUserMessageRow({
    createdAt,
    input: request.input,
    mode: request.mode,
    threadId: request.id,
    threadStatus: priorThread?.status ?? null,
  });
  insertOptimisticTimelineRow(queryClient, request.id, row);

  return {
    kind: "accepted-turn",
    optimisticCreatedAt: createdAt,
    optimisticRowId: row.id,
    optimisticThreadDataUpdateCount:
      queryClient.getQueryState(threadQueryKey(request.id))?.dataUpdateCount ??
      null,
    previousThread: priorThread,
  };
}

export function rollbackSendThreadMessageTransaction(args: {
  queryClient: QueryClient;
  request: SendThreadMessageMutationRequest;
  transaction: SendThreadMessageTransaction | undefined;
}): void {
  const { queryClient, request, transaction } = args;
  if (!transaction) {
    return;
  }
  if (transaction.kind === "queued-message") {
    removeOptimisticQueuedMessage(
      queryClient,
      request.id,
      transaction.optimisticQueuedMessageId,
    );
    return;
  }
  revertOptimisticTurnSubmission({
    optimisticRowId: transaction.optimisticRowId,
    optimisticThreadDataUpdateCount:
      transaction.optimisticThreadDataUpdateCount,
    previousThread: transaction.previousThread,
    queryClient,
    threadId: request.id,
  });
  invalidateThreadListMembershipQueries({ queryClient, threadId: request.id });
}

function handleQueuedSendOutcome(args: {
  createdAt: number;
  queryClient: QueryClient;
  request: SendThreadMessageMutationRequest;
  result: Extract<SendMessageResponse, { delivery: "queued" }>;
  transaction: SendThreadMessageTransaction | undefined;
}): void {
  const { createdAt, queryClient, request, result, transaction } = args;
  const droppedDraftRow =
    transaction?.kind === "accepted-turn" &&
    dropOptimisticTimelineRowIfPresent(
      queryClient,
      request.id,
      transaction.optimisticRowId,
    );

  reconcileAuthoritativeQueuedMessage({
    insertWhenMissing:
      transaction === undefined ||
      transaction.kind === "queued-message" ||
      droppedDraftRow,
    optimisticQueuedMessageId:
      transaction?.kind === "queued-message"
        ? transaction.optimisticQueuedMessageId
        : null,
    queryClient,
    queuedMessage: result.queuedMessage,
    threadId: request.id,
  });

  if (transaction?.kind === "accepted-turn" && droppedDraftRow) {
    restoreOptimisticThreadSnapshotIfUnchanged({
      optimisticThreadDataUpdateCount:
        transaction.optimisticThreadDataUpdateCount,
      previousThread: transaction.previousThread,
      queryClient,
      threadId: request.id,
    });
    invalidateThreadListMembershipQueries({
      queryClient,
      threadId: request.id,
    });
  }

  prependThreadPromptHistory(
    queryClient,
    request.id,
    makeDraftPromptHistoryEntry(createdAt, request.input),
  );
  invalidateThreadQueueQueries({ queryClient, threadId: request.id });
}

export function applySendThreadMessageSuccess(args: {
  queryClient: QueryClient;
  realtimeConnected: boolean;
  request: SendThreadMessageMutationRequest;
  result: SendMessageResponse;
  transaction: SendThreadMessageTransaction | undefined;
}): void {
  const { queryClient, realtimeConnected, request, result, transaction } = args;
  const createdAt = transaction?.optimisticCreatedAt ?? Date.now();

  if (result.delivery === "queued") {
    handleQueuedSendOutcome({
      createdAt,
      queryClient,
      request,
      result,
      transaction,
    });
    return;
  }

  if (transaction?.kind === "queued-message") {
    const removedDraft = removeOptimisticQueuedMessage(
      queryClient,
      request.id,
      transaction.optimisticQueuedMessageId,
    );
    if (removedDraft) {
      applyOptimisticAcceptedTurnThreadState({
        createdAt,
        queryClient,
        threadId: request.id,
      });
      insertOptimisticTimelineRow(
        queryClient,
        request.id,
        buildOptimisticUserMessageRow({
          createdAt,
          input: request.input,
          mode: request.mode,
          threadId: request.id,
          threadStatus: transaction.previousThreadStatus,
        }),
      );
    }
    invalidateThreadQueuedMessageListQuery({
      queryClient,
      threadId: request.id,
    });
  }

  prependThreadPromptHistory(
    queryClient,
    request.id,
    makeDraftPromptHistoryEntry(createdAt, request.input),
  );
  if (realtimeConnected) {
    markThreadAcceptedMessageQueriesStale({
      queryClient,
      threadId: request.id,
    });
  } else {
    invalidateThreadAcceptedMessageQueriesWithoutRealtime({
      queryClient,
      threadId: request.id,
    });
  }
}

function transitionToStopping<
  T extends Pick<ThreadListEntry, "runtime" | "status" | "updatedAt">,
>(record: T, requestedAt: number): { next: T; snapshot: StopFieldSnapshot } {
  const optimisticUpdatedAt = Math.max(record.updatedAt, requestedAt);
  return {
    next: {
      ...record,
      runtime: { ...record.runtime, displayStatus: "stopping" },
      status: "stopping",
      updatedAt: optimisticUpdatedAt,
    },
    snapshot: {
      optimisticUpdatedAt,
      previousDisplayStatus: record.runtime.displayStatus,
      previousStatus: record.status,
      previousUpdatedAt: record.updatedAt,
    },
  };
}

function restoreStoppingRecord<
  T extends Pick<ThreadListEntry, "runtime" | "status" | "updatedAt">,
>(record: T, snapshot: StopFieldSnapshot): T {
  const unchanged =
    record.status === "stopping" &&
    record.runtime.displayStatus === "stopping" &&
    record.updatedAt === snapshot.optimisticUpdatedAt;
  if (!unchanged) {
    return record;
  }
  return {
    ...record,
    runtime: {
      ...record.runtime,
      displayStatus: snapshot.previousDisplayStatus,
    },
    status: snapshot.previousStatus,
    updatedAt: snapshot.previousUpdatedAt,
  };
}

export async function beginStopThreadTransaction(args: {
  queryClient: QueryClient;
  requestedAt: number;
  threadId: string;
}): Promise<StopThreadTransaction> {
  const { queryClient, requestedAt, threadId } = args;
  await Promise.all([
    queryClient.cancelQueries({ queryKey: threadQueryKey(threadId) }),
    queryClient.cancelQueries({ queryKey: threadsQueryKey() }),
  ]);

  let detailRestore: StopFieldSnapshot | null = null;
  const detail = queryClient.getQueryData<ThreadResponse>(
    threadQueryKey(threadId),
  );
  if (detail) {
    const result = transitionToStopping(detail, requestedAt);
    detailRestore = result.snapshot;
    queryClient.setQueryData<ThreadResponse>(
      threadQueryKey(threadId),
      result.next,
    );
  }

  const listRestores: { queryKey: QueryKey; restore: StopFieldSnapshot }[] = [];
  for (const { data, queryKey } of getCachedThreadLists(queryClient, {
    queryKey: threadsQueryKey(),
  })) {
    let captured: StopFieldSnapshot | null = null;
    const updated = mapThreadListPages(data, (rows) => {
      let modified = false;
      const nextRows = rows.map((row) => {
        if (row.id !== threadId) {
          return row;
        }
        const applied = transitionToStopping(row, requestedAt);
        captured ??= applied.snapshot;
        modified = true;
        return applied.next;
      });
      return modified ? nextRows : rows;
    });
    if (updated !== data && captured !== null) {
      queryClient.setQueryData(queryKey, updated);
      listRestores.push({ queryKey, restore: captured });
    }
  }

  return { detailRestore, listRestores };
}

export function rollbackStopThreadTransaction(args: {
  queryClient: QueryClient;
  threadId: string;
  transaction: StopThreadTransaction | undefined;
}): void {
  const { queryClient, threadId, transaction } = args;
  if (!transaction) {
    return;
  }
  if (transaction.detailRestore) {
    const restore = transaction.detailRestore;
    updateCachedThread(queryClient, threadId, (thread) =>
      restoreStoppingRecord(thread, restore),
    );
  }
  for (const entry of transaction.listRestores) {
    applyToCachedThreadLists(queryClient, {
      exact: true,
      mapper: (rows) =>
        rows.map((row) =>
          row.id === threadId ? restoreStoppingRecord(row, entry.restore) : row,
        ),
      queryKey: entry.queryKey,
    });
  }
}

export const settleStopThreadTransaction = (args: {
  queryClient: QueryClient;
  threadId: string;
}): void => invalidateThreadListMembershipQueries(args);
