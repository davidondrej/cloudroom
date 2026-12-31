import type { QueryClient } from "@tanstack/react-query";
import { resolveSidebarProjectId } from "@cloudroom/client-core";
import type { ReasoningLevel } from "@cloudroom/domain";
import type {
  ThreadResponse,
  UpdateThreadRequest,
} from "@cloudroom/server-contract";
import { getCachedSidebarNavigationThreads } from "../cache-owners/query-cache";
import { threadQueryKey, threadReasoningSaveKey } from "../queries/query-keys";
import type { SendThreadMessageMutationRequest } from "./mutation-request-types";
import { waitForThreadExecutionSave } from "./thread-state-mutations";

export interface SettledExecutionUpdate {
  model?: string;
  reasoningLevel?: ReasoningLevel;
  /** True when a waited-on switch omitted/cleared reasoningLevel so the server's reconciled effort should apply. */
  useServerReasoning?: boolean;
}

const threadSendQueues = new Map<string, Promise<unknown>>();
/** Submits and Stops in one order (a counter, not the clock, so neither can tie). */
let sendOrder = 0;
const threadStops = new Map<string, number>();

/** A Stop for `threadId`: its sends submitted before it that haven't started fail instead of going out after it.
 *  Only the phone web app's in-page server calls it (src/cloud/cloud-server.ts, Mac off), where a send can wait for
 *  its sandbox; nothing on desktop does. */
export function noteStop(threadId: string): void {
  threadStops.set(threadId, ++sendOrder);
}

export function resolveThreadSidebarProject(
  queryClient: QueryClient,
  threadId?: string,
): string | undefined {
  if (!threadId) {
    return undefined;
  }
  const detail = queryClient.getQueryData<ThreadResponse>(
    threadQueryKey(threadId),
  );
  if (detail?.parentThreadId === null) {
    return detail.projectId;
  }
  // A child can belong to a different project than its row in the sidebar.
  const rowsById = new Map(
    getCachedSidebarNavigationThreads(queryClient).map((entry) => [
      entry.id,
      entry,
    ]),
  );
  const anchor =
    rowsById.get(threadId) ??
    (detail?.parentThreadId ? rowsById.get(detail.parentThreadId) : undefined);
  return anchor ? resolveSidebarProjectId(anchor, rowsById) : detail?.projectId;
}

function pendingExecutionMutations(queryClient: QueryClient, threadId: string) {
  const cache = queryClient.getMutationCache();
  return [
    ...cache.findAll({
      exact: true,
      mutationKey: ["thread-update", threadId],
      status: "pending",
    }),
    ...cache.findAll({
      exact: true,
      mutationKey: threadReasoningSaveKey(threadId),
      status: "pending",
    }),
  ];
}

function hasPendingExecutionSave(
  queryClient: QueryClient,
  threadId: string,
): boolean {
  return pendingExecutionMutations(queryClient, threadId).length > 0;
}

/** Captures the latest saved model/reasoning from switches that this send waited on or that landed while it waited. */
function latestExecutionUpdateForWait(
  queryClient: QueryClient,
  threadId: string,
  since: number,
  waitedOn: ReadonlySet<unknown>,
): SettledExecutionUpdate {
  const cache = queryClient.getMutationCache();
  const settled = [
    ...cache.findAll({
      exact: true,
      mutationKey: ["thread-update", threadId],
      status: "success",
    }),
    ...cache.findAll({
      exact: true,
      mutationKey: threadReasoningSaveKey(threadId),
      status: "success",
    }),
  ]
    .filter(
      (mutation) =>
        waitedOn.has(mutation) || mutation.state.submittedAt >= since,
    )
    .sort(
      (a, b) =>
        a.state.submittedAt - b.state.submittedAt ||
        a.mutationId - b.mutationId,
    );
  let model: string | undefined;
  let reasoningLevel: ReasoningLevel | undefined;
  let useServerReasoning = false;
  for (const mutation of settled) {
    const vars = mutation.state.variables as
      | UpdateThreadRequest
      | ReasoningLevel
      | undefined;
    if (typeof vars === "string") {
      reasoningLevel = vars;
      useServerReasoning = false;
    } else if (vars && typeof vars === "object") {
      if (typeof vars.model === "string") model = vars.model;
      if (typeof vars.reasoningLevel === "string") {
        reasoningLevel = vars.reasoningLevel;
        useServerReasoning = false;
      } else if (
        vars.reasoningLevel === null ||
        typeof vars.providerId === "string" ||
        typeof vars.model === "string"
      ) {
        reasoningLevel = undefined;
        useServerReasoning = true;
      }
    }
  }
  return { model, reasoningLevel, useServerReasoning };
}

/** Runs follow-up sends and queue writes for one thread in submit order, without locking the composer. */
export function enqueueThreadSend<T>(
  queryClient: QueryClient,
  threadId: string,
  task: (updated: SettledExecutionUpdate) => Promise<T>,
  options?: { cancelOnStop?: boolean },
): Promise<T> {
  const cancelOnStop = options?.cancelOnStop ?? true;
  // Capture the active switch and Stop timestamp at submit time so queued sends also abort on failure or Stop.
  const submitTime = Date.now();
  const submitted = ++sendOrder;
  const waitedOn = new Set<unknown>(
    pendingExecutionMutations(queryClient, threadId),
  );
  const initialExecutionReady = waitForThreadExecutionSave(
    queryClient,
    threadId,
  );
  void initialExecutionReady.catch(() => {});
  const previous = threadSendQueues.get(threadId) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(async () => {
      await initialExecutionReady;
      while (hasPendingExecutionSave(queryClient, threadId)) {
        for (const mutation of pendingExecutionMutations(
          queryClient,
          threadId,
        )) {
          waitedOn.add(mutation);
        }
        await waitForThreadExecutionSave(queryClient, threadId);
      }
      if (cancelOnStop && (threadStops.get(threadId) ?? 0) > submitted)
        throw new Error("Not sent: you stopped the agent.");
      return task(
        latestExecutionUpdateForWait(
          queryClient,
          threadId,
          submitTime,
          waitedOn,
        ),
      );
    });
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  threadSendQueues.set(threadId, settled);
  void settled.finally(() => {
    if (threadSendQueues.get(threadId) === settled) {
      threadSendQueues.delete(threadId);
    }
  });
  return next;
}

export function reconcileExecutionOverrides(
  input: {
    executionInputSources?: SendThreadMessageMutationRequest["executionInputSources"];
    model?: string | undefined;
    reasoningLevel?: ReasoningLevel | undefined;
  },
  updated: SettledExecutionUpdate,
): {
  executionInputSources: SendThreadMessageMutationRequest["executionInputSources"];
  model: string | undefined;
  reasoningLevel: ReasoningLevel | undefined;
} {
  const model =
    input.model !== undefined ? (updated.model ?? input.model) : input.model;
  const reasoningLevel = updated.useServerReasoning
    ? undefined
    : (updated.reasoningLevel ?? input.reasoningLevel);
  const executionInputSources =
    updated.useServerReasoning &&
    input.executionInputSources?.reasoningLevel !== undefined
      ? { ...input.executionInputSources, reasoningLevel: undefined }
      : input.executionInputSources;
  return { executionInputSources, model, reasoningLevel };
}
