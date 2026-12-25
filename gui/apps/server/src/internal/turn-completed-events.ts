import {
  findLastRootStoredTurnStarted,
  getLastStoredTurnRequestEvent,
  getThread,
  hasRootStoredTurnStarted,
  listStoredTurnCompletedRowsByTurnIds,
  listStoredTurnInputAcceptedRowsByClientRequestIds,
} from "@cloudroom/db";
import {
  requireThreadEventScopeTurnId,
  type ThreadEvent,
  type ThreadLifecycleEvent,
  type ThreadStatus,
} from "@cloudroom/domain";
import type { AppDeps } from "../types.js";
import {
  pruneThreadEventHistoryBestEffort,
  resetActiveThreadEventPruningState,
} from "../services/system/event-pruning.js";
import { applyLoggedThreadLifecycleEvent } from "../services/threads/lifecycle-outcome.js";
import { parseStoredTurnRequestEvent } from "../services/threads/thread-events.js";
import { countHostInterruptionsAfter } from "../services/threads/thread-lifecycle.js";

interface ApplyTurnCompletedEventResult {
  isRootTurnCompletion: boolean;
  nextStatus: ThreadStatus | null;
  thread: ReturnType<typeof getThread>;
}

/** The thread's latest request when this turn is its latest run, else null. */
function latestRunRequest(
  deps: Pick<AppDeps, "db">,
  args: { threadId: string; turnId: string },
): { request: ReturnType<typeof getLastStoredTurnRequestEvent> } | null {
  const started = findLastRootStoredTurnStarted(deps.db, {
    threadId: args.threadId,
  });
  if (started?.turnId !== args.turnId) return null;
  const completions = listStoredTurnCompletedRowsByTurnIds(deps.db, {
    threadId: args.threadId,
    turnIds: [args.turnId],
  });
  const [first, second] = completions;
  const request = getLastStoredTurnRequestEvent(deps.db, args.threadId);
  return first === undefined ||
    second === undefined ||
    request === null ||
    request.sequence < first.sequence
    ? { request }
    : null;
}

function lifecycleEventForTurnCompletion(
  status: Extract<ThreadEvent, { type: "turn/completed" }>["status"],
  threadStatus: ThreadStatus,
): ThreadLifecycleEvent {
  if (status === "failed") {
    return { type: "run.failed" };
  }
  if (status === "interrupted" && threadStatus === "stopping") {
    return { type: "stop.settled" };
  }
  return { type: "run.succeeded" };
}

export function applyTurnCompletedEvent(
  deps: Pick<AppDeps, "db" | "hub" | "logger" | "providerRegistry">,
  payload: Extract<ThreadEvent, { type: "turn/completed" }>,
  lostRequestSequence?: number,
): ApplyTurnCompletedEventResult {
  const thread = getThread(deps.db, payload.threadId);
  if (
    !thread ||
    (lostRequestSequence !== undefined &&
      (thread.executionTarget !== "local" ||
        thread.archivedAt !== null ||
        thread.deletedAt !== null ||
        (thread.status !== "active" && thread.status !== "error")))
  ) {
    return { isRootTurnCompletion: false, nextStatus: null, thread };
  }

  const turnId = requireThreadEventScopeTurnId({
    type: payload.type,
    scope: payload.scope,
  });
  const isRootTurnCompletion = hasRootStoredTurnStarted(deps.db, {
    threadId: payload.threadId,
    turnId,
  });
  if (!isRootTurnCompletion) {
    return { isRootTurnCompletion, nextStatus: null, thread };
  }
  const latest =
    thread.status === "stopping"
      ? null
      : latestRunRequest(deps, { threadId: payload.threadId, turnId });
  if (thread.status !== "stopping" && latest === null) {
    return { isRootTurnCompletion: false, nextStatus: null, thread };
  }
  // A late start alone stays ignored (#2636). Only the turn that took the
  // interrupted request can settle it once its success arrives (#3460).
  if (lostRequestSequence !== undefined) {
    const request = latest?.request;
    if (
      request?.sequence !== lostRequestSequence ||
      !listStoredTurnInputAcceptedRowsByClientRequestIds(deps.db, {
        threadId: thread.id,
        clientRequestIds: [parseStoredTurnRequestEvent(request).requestId],
        afterSequence: request.sequence,
      }).some((row) => row.turnId === turnId)
    ) {
      return { isRootTurnCompletion: false, nextStatus: null, thread };
    }
  }
  // A lost host failed this turn, then its success landed late: it settles (#2636), whether or not a retry is queued.
  // `error` has no way out on a success. A queued retry of it then doesn't run (`isRetryOfLatestFailedTurn`).
  if (
    thread.status === "error" &&
    payload.status === "completed" &&
    (lostRequestSequence !== undefined ||
      countHostInterruptionsAfter(
        deps.db,
        payload.threadId,
        latest?.request?.sequence ?? 0,
      ) > 0)
  ) {
    applyLoggedThreadLifecycleEvent(deps, {
      event: { type: "run.started" },
      threadId: payload.threadId,
    });
  }

  const outcome = applyLoggedThreadLifecycleEvent(deps, {
    event: lifecycleEventForTurnCompletion(payload.status, thread.status),
    threadId: payload.threadId,
  });
  const nextStatus = outcome.applied ? outcome.thread.status : null;

  if (nextStatus) {
    resetActiveThreadEventPruningState(payload.threadId);
  }

  if (nextStatus === "idle") {
    pruneThreadEventHistoryBestEffort(deps, {
      mode: "idle",
      threadId: payload.threadId,
    });
  }

  return { isRootTurnCompletion, nextStatus, thread };
}
