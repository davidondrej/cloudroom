import { useCallback, useEffect, useState } from "react";
import type {
  PromptInput,
  ReasoningLevel,
  ThreadRuntimeDisplayStatus,
} from "@cloudroom/domain";
import type {
  SendMessageDelivery,
  SendMessageResponse,
} from "@cloudroom/server-contract";
import {
  promptDraftToInput,
  shouldQueueFollowUpMessage,
} from "@cloudroom/client-core";
import { canRecoverCloudSend } from "@/cloud/remote-cloud-send";
import { withDraftEdits } from "@/lib/draft-edits";
import {
  isDefiniteRejection,
  showMutationErrorToast,
} from "@/lib/display/errors";
import { appToast } from "@/components/ui/app-toast";
import * as cloudroomQueries from "@/hooks/queries/cloudroom-queries";
import { noteStop } from "@/hooks/mutations/thread-send-queue";
import {
  holdPendingPromptMessage,
  type usePromptDraftStorage,
} from "@/hooks/usePromptDraftStorage";

const QUEUE_BEFORE_STOP_CAP_MS = 1_000;

interface ThreadTrafficSlot {
  stopGen: number;
  sendGen: number;
  stoppedAtSendGen: number;
  inFlightSends: Set<Promise<{ ok: boolean; delivery?: SendMessageDelivery }>>;
  inFlightQueues: Set<Promise<unknown>>;
  listeners: Set<() => void>;
  stoppingPendingCount: number;
}

const trafficByThread = new Map<string, ThreadTrafficSlot>();

function getOrCreateSlot(threadId: string): ThreadTrafficSlot {
  let slot = trafficByThread.get(threadId);
  if (!slot) {
    slot = {
      stopGen: 0,
      sendGen: 0,
      stoppedAtSendGen: 0,
      inFlightSends: new Set(),
      inFlightQueues: new Set(),
      listeners: new Set(),
      stoppingPendingCount: 0,
    };
    trafficByThread.set(threadId, slot);
  }
  return slot;
}

function pruneSlot(threadId: string, slot: ThreadTrafficSlot): void {
  if (
    slot.inFlightSends.size === 0 &&
    slot.inFlightQueues.size === 0 &&
    slot.stoppingPendingCount === 0 &&
    slot.listeners.size === 0
  ) {
    trafficByThread.delete(threadId);
  }
}

function notifySlot(slot: ThreadTrafficSlot): void {
  for (const listener of slot.listeners) {
    listener();
  }
}

export function notifyQueuedDelivery(delivery?: SendMessageDelivery): void {
  if (delivery !== "queued") return;
  appToast.message(
    "Message queued until this thread can take it. It sends by itself; do not send it again.",
  );
}

function safeCloudRequestHelpers(): {
  create?: typeof cloudroomQueries.createCloudroomRequestId;
  clear?: typeof cloudroomQueries.clearCloudroomRequestId;
} {
  let create: typeof cloudroomQueries.createCloudroomRequestId | undefined;
  let clear: typeof cloudroomQueries.clearCloudroomRequestId | undefined;
  try {
    const fn = cloudroomQueries.createCloudroomRequestId;
    if (typeof fn === "function") create = fn;
  } catch {
    // Omitted in partial test mocks.
  }
  try {
    const fn = cloudroomQueries.clearCloudroomRequestId;
    if (typeof fn === "function") clear = fn;
  } catch {
    // Omitted in partial test mocks.
  }
  return { create, clear };
}

export async function runWithOptionalCloudRequestId<T>(
  threadId: string,
  request: unknown,
  run: (ctx: {
    requestId?: string;
    entry?: { key: string; value: string };
  }) => Promise<T>,
): Promise<T> {
  const { create, clear } = safeCloudRequestHelpers();
  if (!create) {
    return run({});
  }
  const created = await create(threadId, request);
  try {
    const result = await run({
      requestId: created.requestId,
      entry: created.entry,
    });
    clear?.(threadId, created.requestId);
    return result;
  } finally {
    created.release();
  }
}

export function trackThreadQueueWrite<T>(
  threadId: string,
  promise: Promise<T>,
): Promise<T> {
  const slot = getOrCreateSlot(threadId);
  const tracked = Promise.resolve(promise);
  slot.inFlightQueues.add(tracked);
  const cleanup = () => {
    slot.inFlightQueues.delete(tracked);
    pruneSlot(threadId, slot);
  };
  tracked.then(cleanup, cleanup);
  return tracked;
}

export function isCloudFeatureSupported(
  status: Parameters<typeof cloudroomQueries.cloudFeatureSupported>[0],
  harness: string,
  feature: "steer" | "compact" | "rewind",
): boolean {
  try {
    const fn = cloudroomQueries.cloudFeatureSupported;
    return typeof fn === "function" ? fn(status, harness, feature) : false;
  } catch {
    return false;
  }
}

export function trackThreadSend<
  T extends { delivery?: SendMessageDelivery } | undefined,
>(
  threadId: string,
  promise: Promise<T>,
  stopMutate: (threadId: string) => void,
): Promise<T> {
  const slot = getOrCreateSlot(threadId);
  const startGen = slot.stopGen;
  slot.sendGen += 1;
  const tracked = Promise.resolve(promise);
  const outcomePromise = tracked.then(
    (res) => ({ ok: true as const, delivery: res?.delivery }),
    () => ({ ok: false as const }),
  );
  slot.inFlightSends.add(outcomePromise);
  void outcomePromise.then((outcome) => {
    slot.inFlightSends.delete(outcomePromise);
    // Re-stop any send that started before Stop (even if another pre-stop send was queued behind it),
    // while never killing a new send submitted after Stop.
    if (
      outcome.ok &&
      outcome.delivery !== "queued" &&
      slot.stopGen > startGen &&
      slot.sendGen === slot.stoppedAtSendGen
    ) {
      stopMutate(threadId);
    }
    pruneSlot(threadId, slot);
  });
  return tracked;
}

function waitWithCap(promises: readonly Promise<unknown>[], capMs: number): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve();
    };
    const timer = window.setTimeout(finish, capMs);
    void Promise.allSettled(promises).then(finish);
  });
}

/**
 * Serializes Stop cleanly against in-flight queue writes and in-flight sends:
 * - Marks stop immediately via noteStop so queued follow-ups can't overtake it.
 * - Waits briefly (capped) for already-submitted queue writes to register while active, then stops.
 * - Fires Stop immediately for active/starting sends and re-stops if an in-flight send raced past it.
 */
export function useFencedThreadStop(
  threadId: string,
  stopThread: {
    mutate: (id: string) => void;
    isPending: boolean;
    variables?: string;
  },
  serverStatus: string | undefined,
): { isStopRequested: boolean; requestStop: () => void } {
  const [localStopping, setLocalStopping] = useState(false);

  useEffect(() => {
    const slot = getOrCreateSlot(threadId);
    const sync = () => setLocalStopping(slot.stoppingPendingCount > 0);
    sync();
    slot.listeners.add(sync);
    return () => {
      slot.listeners.delete(sync);
      pruneSlot(threadId, slot);
    };
  }, [threadId]);

  const stopMutate = stopThread.mutate;
  const requestStop = useCallback(() => {
    const slot = getOrCreateSlot(threadId);
    slot.stopGen += 1;
    slot.stoppedAtSendGen = slot.sendGen;
    noteStop(threadId);
    const pendingQueues = [...slot.inFlightQueues];
    if (pendingQueues.length === 0) {
      stopMutate(threadId);
      return;
    }
    // Wait briefly for pre-stop queue writes to register before stopping; never block indefinitely.
    slot.stoppingPendingCount += 1;
    notifySlot(slot);
    void waitWithCap(pendingQueues, QUEUE_BEFORE_STOP_CAP_MS).then(() => {
      slot.stoppingPendingCount = Math.max(0, slot.stoppingPendingCount - 1);
      notifySlot(slot);
      stopMutate(threadId);
      pruneSlot(threadId, slot);
    });
  }, [stopMutate, threadId]);

  const isStopRequested =
    serverStatus === "stopping" ||
    localStopping ||
    (stopThread.isPending && stopThread.variables === threadId);

  return { isStopRequested, requestStop };
}

export interface CloudDraftSubmitArgs {
  threadId: string;
  threadStatus: string | undefined;
  displayStatus: ThreadRuntimeDisplayStatus;
  cloudModel: string | undefined;
  cloudReasoning: ReasoningLevel;
  steer: boolean;
  remoteMac: boolean;
  movingToLocal?: boolean;
  promptDraft: ReturnType<typeof usePromptDraftStorage>;
  checkUncensoredBeforeSubmit: () => Promise<boolean>;
  sendMessage: {
    mutateAsync: (payload: {
      id: string;
      input: PromptInput[];
      model: string;
      reasoningLevel: ReasoningLevel;
      permissionMode: "full";
      mode: "queue-if-active" | "steer-if-active";
      requestId?: string;
      recoverCloudDelivery?: true;
    }) => Promise<SendMessageResponse>;
  };
  stopMutate: (id: string) => void;
  dismissFailures: () => void;
  onPendingDelta?: (delta: 1 | -1) => void;
  toastDelivery?: boolean;
}

/** Shared Cloud draft submitter with request-ID idempotency for both main chat and side chat. */
export async function submitCloudDraft(
  args: CloudDraftSubmitArgs,
): Promise<boolean> {
  const {
    threadId,
    threadStatus,
    displayStatus,
    cloudModel,
    cloudReasoning,
    steer,
    remoteMac,
    movingToLocal = false,
    promptDraft,
    checkUncensoredBeforeSubmit,
    sendMessage,
    stopMutate,
    dismissFailures,
    onPendingDelta,
    toastDelivery = false,
  } = args;

  const submittedDraft = promptDraft.getCurrent();
  const draftEdits = withDraftEdits(threadId, promptDraftToInput(submittedDraft));
  const submittedInput = draftEdits.input;
  if (!cloudModel || submittedInput.length === 0 || movingToLocal) return false;

  const slot = getOrCreateSlot(threadId);
  const preGateStopGen = slot.stopGen;
  if (!(await checkUncensoredBeforeSubmit())) return false;
  if (slot.stopGen > preGateStopGen) return false;

  const isQueuing = !steer && shouldQueueFollowUpMessage(displayStatus);
  // Omit volatile delivery mode from the idempotency fingerprint so retrying a lost steer after idle reuses the same requestId.
  const requestIdentity = {
    id: threadId,
    input: submittedInput,
    model: cloudModel,
    reasoningLevel: cloudReasoning,
    permissionMode: "full" as const,
  };
  const request = {
    ...requestIdentity,
    mode:
      steer && threadStatus === "active"
        ? ("steer-if-active" as const)
        : ("queue-if-active" as const),
  };

  const cleared = promptDraft.clearIfCurrentMatches(submittedDraft);
  draftEdits.commit();
  dismissFailures();
  onPendingDelta?.(1);

  const recoverPayload =
    remoteMac && canRecoverCloudSend(submittedInput)
      ? { recoverCloudDelivery: true as const }
      : {};
  let pinned: { key: string; value: string } | undefined;
  let releasePending = holdPendingPromptMessage(
    promptDraft.storageKey,
    submittedDraft,
  );

  try {
    const response = await runWithOptionalCloudRequestId(
      threadId,
      requestIdentity,
      async ({ requestId, entry }) => {
        pinned = entry;
        if (entry) {
          releasePending();
          releasePending = holdPendingPromptMessage(
            promptDraft.storageKey,
            submittedDraft,
            entry,
          );
        }
        const sendPromise = sendMessage.mutateAsync({
          ...request,
          ...(requestId ? { requestId } : {}),
          ...recoverPayload,
        });
        const tracked = trackThreadSend(threadId, sendPromise, stopMutate);
        return isQueuing ? trackThreadQueueWrite(threadId, tracked) : tracked;
      },
    );
    releasePending();
    if (toastDelivery && !isQueuing) notifyQueuedDelivery(response?.delivery);
    return true;
  } catch (error) {
    releasePending();
    draftEdits.rollback();
    // Unless surely refused, keep the failed message and its request ID so a retry can't run twice.
    promptDraft.restoreFailedSend(submittedDraft, {
      cleared,
      refused: isDefiniteRejection(error),
      request: pinned,
    });
    showMutationErrorToast({
      error,
      fallbackMessage: "Cloud message was not confirmed",
      lifecycleOperation: "send_message",
    });
    return false;
  } finally {
    onPendingDelta?.(-1);
  }
}

export function getThreadStopGen(threadId: string): number {
  return trafficByThread.get(threadId)?.stopGen ?? 0;
}
