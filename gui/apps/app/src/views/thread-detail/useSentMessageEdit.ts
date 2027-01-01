import { useCallback, useEffect, useMemo, useState } from "react";
import {
  isBackgroundCommandTaskType,
  isHeldReport,
  type PromptInput,
  type ThreadQueuedMessage,
  type ThreadWithRuntime,
} from "@cloudroom/domain";
import type {
  TimelineRow,
  TimelineUserConversationRow,
  TimelineWorkflowWorkRow,
} from "@cloudroom/server-contract";
import { promptInputToDraft, type PromptDraftState } from "@cloudroom/client-core";
import type {
  ThreadTimelineEditMessageHandler,
  ThreadTimelineEditMessageTarget,
  ThreadTimelineInlineMessageEditor,
} from "@/components/thread/timeline";
import { appToast } from "@/components/ui/app-toast";
import { useEditThreadMessage } from "@/hooks/mutations/thread-runtime-mutations";
import { cloudFeatureSupported } from "@/hooks/queries/cloudroom-queries";
import { useCommittedRef } from "@/hooks/useLatestRef";
import { showMutationErrorToast } from "@/lib/display/errors";
import { randomId } from "@/lib/random-id";
import type { ThreadDetailSentMessageEdit } from "./ThreadDetailPromptArea";

interface ActiveEditSession {
  draft: PromptDraftState;
  operationId: string;
  target: ThreadTimelineEditMessageTarget;
  threadId: string;
}

interface PendingEditOverlay {
  input: PromptInput[];
  operationId: string;
  row: TimelineUserConversationRow;
  settled: boolean;
  threadId: string;
}

/** Shared queue & background eligibility check for opening and submitting sent-message edits (#821, #1774). */
export function getSentEditEligibility({
  isCloud,
  providerId,
  queuedMessages,
  activeBackgroundAgentCount,
  activeWorkflowCount,
  activeBackgroundCommandCount,
}: {
  isCloud: boolean;
  providerId: string | undefined;
  queuedMessages: readonly ThreadQueuedMessage[];
  activeBackgroundAgentCount: number;
  activeWorkflowCount: number;
  activeBackgroundCommandCount: number;
}): { queueReady: boolean; waitsForBackground: boolean } {
  const queueReady = isCloud
    ? queuedMessages.length === 0
    : queuedMessages.every(isHeldReport);
  // Local Codex stops its background commands first on edit (#1774).
  const stopsCommands = providerId === "codex" && !isCloud;
  const waitsForBackground =
    activeWorkflowCount > 0 ||
    activeBackgroundAgentCount > 0 ||
    (activeBackgroundCommandCount > 0 && !stopsCommands);
  return { queueReady, waitsForBackground };
}

export function canEditWithQueueAndBackground(
  args: Parameters<typeof getSentEditEligibility>[0],
): boolean {
  const { queueReady, waitsForBackground } = getSentEditEligibility(args);
  return queueReady && !waitsForBackground;
}

function timelineHasRow(rows: readonly TimelineRow[], id: string): boolean {
  for (const row of rows) {
    if (row.id === id) return true;
    if (row.kind === "turn" && row.children && timelineHasRow(row.children, id)) {
      return true;
    }
  }
  return false;
}

function editHasLanded(
  rows: readonly TimelineRow[],
  pending: PendingEditOverlay,
): boolean {
  return (
    !timelineHasRow(rows, pending.row.id) &&
    rows.some(
      (r) =>
        r.kind === "conversation" &&
        r.role === "user" &&
        r.sourceSeqStart >= pending.row.sourceSeqStart,
    )
  );
}

function overlayPendingEdit(
  rows: TimelineRow[],
  pending: PendingEditOverlay,
): TimelineRow[] {
  if (editHasLanded(rows, pending)) return rows;
  const visible = pending.input.flatMap((part) =>
    part.type === "text" && part.visibility !== "agent-only" ? [part] : [],
  );
  return [
    ...rows.filter((r) => r.sourceSeqStart < pending.row.sourceSeqStart),
    {
      ...pending.row,
      text: visible.map((part) => part.text).join("\n\n"),
      mentions: visible.length === 1 ? visible[0]!.mentions : [],
    },
  ];
}

export function useSentMessageEdit({
  thread,
  cloudConnectionData,
  hasPendingInteraction,
  isSendPending,
  isQueueCreatePending,
  timelineLoading,
  timelineRows,
  queuedMessages,
  activeWorkflows,
  activeBackgroundCommands,
}: {
  thread:
    | (ThreadWithRuntime & { activeBackgroundAgentCount?: number })
    | undefined;
  cloudConnectionData: Parameters<typeof cloudFeatureSupported>[0];
  hasPendingInteraction: boolean;
  isSendPending: boolean;
  isQueueCreatePending: boolean;
  timelineLoading: boolean;
  timelineRows: TimelineRow[];
  queuedMessages: readonly ThreadQueuedMessage[];
  activeWorkflows: readonly TimelineWorkflowWorkRow[];
  activeBackgroundCommands: readonly TimelineWorkflowWorkRow[];
}) {
  const editMutation = useEditThreadMessage();
  const [session, setSession] = useState<ActiveEditSession | null>(null);
  const [hostEl, setHostEl] = useState<HTMLDivElement | null>(null);
  const [pending, setPending] = useState<PendingEditOverlay | null>(null);

  const threadId = thread?.id;
  const activeSession =
    session && session.threadId === threadId ? session : null;
  const rawPending = pending && pending.threadId === threadId ? pending : null;
  const landed =
    rawPending?.settled === true && editHasLanded(timelineRows, rawPending);
  const activePending = landed ? null : rawPending;

  const displayedTimelineRows = useMemo(
    () =>
      activePending
        ? overlayPendingEdit(timelineRows, activePending)
        : timelineRows,
    [activePending, timelineRows],
  );

  const settledOpId = pending?.settled ? pending.operationId : null;
  useEffect(() => {
    if (!settledOpId) return;
    const timer = window.setTimeout(
      () =>
        setPending((cur) => (cur?.operationId === settledOpId ? null : cur)),
      landed ? 0 : 15_000,
    );
    return () => window.clearTimeout(timer);
  }, [landed, settledOpId]);

  const { queueReady, waitsForBackground } = getSentEditEligibility({
    isCloud: thread?.executionTarget === "cloud",
    providerId: thread?.providerId,
    queuedMessages,
    activeBackgroundAgentCount: thread?.activeBackgroundAgentCount ?? 0,
    activeWorkflowCount: activeWorkflows.length,
    activeBackgroundCommandCount: activeBackgroundCommands.length,
  });
  const canOffer =
    thread !== undefined &&
    (thread.executionTarget !== "cloud" ||
      cloudFeatureSupported(cloudConnectionData, thread.providerId, "rewind")) &&
    thread.archivedAt === null &&
    thread.deletedAt === null &&
    !hasPendingInteraction &&
    session === null &&
    activePending === null &&
    !isSendPending &&
    !isQueueCreatePending &&
    !editMutation.isPending &&
    !(timelineLoading && timelineRows.length === 0) &&
    queueReady;
  const canEdit = canOffer && !waitsForBackground;

  const entryRef = useCommittedRef({ canEdit, thread });
  const handleEditMessage = useCallback<ThreadTimelineEditMessageHandler>(
    (target) => {
      const cur = entryRef.current;
      if (!cur.thread || !cur.canEdit) return;
      setHostEl(null);
      setSession({
        draft: promptInputToDraft(target.input),
        operationId: randomId(),
        target,
        threadId: cur.thread.id,
      });
    },
    [entryRef],
  );

  // Drop edit session if target message disappeared from timeline.
  const missingTarget =
    activeSession !== null &&
    !timelineLoading &&
    !timelineHasRow(timelineRows, activeSession.target.messageId);
  useEffect(() => {
    if (!missingTarget) return;
    setHostEl(null);
    setSession(null);
    appToast.warning("The message being edited is no longer available.");
  }, [missingTarget]);

  const activeOpId = activeSession?.operationId ?? null;
  const updateDraft = useCallback(
    (updater: (cur: PromptDraftState) => PromptDraftState) => {
      setSession((cur) =>
        cur?.operationId === activeOpId
          ? { ...cur, draft: updater(cur.draft) }
          : cur,
      );
    },
    [activeOpId],
  );
  const closeSession = useCallback((opId: string) => {
    setSession((cur) => (cur?.operationId === opId ? null : cur));
  }, []);
  const cancelEdit = useCallback(() => {
    if (activeSession) closeSession(activeSession.operationId);
  }, [activeSession, closeSession]);

  const submitEdit = useCallback<ThreadDetailSentMessageEdit["onSubmit"]>(
    ({ execution, input }) => {
      if (!activeSession) return;
      const snap = activeSession;
      const row = timelineRows.find((r) => r.id === snap.target.messageId);
      const isOptimistic = row?.kind === "conversation" && row.role === "user";
      if (isOptimistic) {
        setPending({
          input,
          operationId: snap.operationId,
          row,
          settled: false,
          threadId: snap.threadId,
        });
        closeSession(snap.operationId);
      }
      void editMutation
        .mutateAsync({
          id: snap.threadId,
          operationId: snap.operationId,
          expectedRequestSequence: snap.target.expectedRequestSequence,
          input,
          ...(execution
            ? {
                model: execution.model,
                permissionMode: execution.permissionMode,
                reasoningLevel: execution.reasoningLevel,
                executionInputSources: execution.executionInputSources,
                ...(execution.supportsServiceTier && execution.serviceTier
                  ? { serviceTier: execution.serviceTier }
                  : {}),
              }
            : {}),
        })
        .then(() => {
          closeSession(snap.operationId);
          setPending((cur) =>
            cur?.operationId === snap.operationId
              ? { ...cur, settled: true }
              : cur,
          );
        })
        .catch((error) => {
          if (isOptimistic) {
            setPending((cur) =>
              cur?.operationId === snap.operationId ? null : cur,
            );
            setHostEl(null);
            setSession((cur) => cur ?? { ...snap, operationId: randomId() });
          }
          showMutationErrorToast({
            error,
            fallbackMessage: "Failed to edit the message",
            lifecycleOperation: "edit_message",
          });
        });
    },
    [activeSession, closeSession, editMutation, timelineRows],
  );

  const editingMessageId = activeSession?.target.messageId ?? null;
  const inlineMessageEditor = useMemo<
    ThreadTimelineInlineMessageEditor | undefined
  >(
    () =>
      editingMessageId !== null
        ? {
            messageId: editingMessageId,
            onHostElementChange: setHostEl,
          }
        : undefined,
    [editingMessageId],
  );

  const sentMessageEdit = useMemo<ThreadDetailSentMessageEdit | undefined>(
    () =>
      activeSession
        ? {
            draft: activeSession.draft,
            hostElement: hostEl,
            isSubmitting: editMutation.isPending,
            operationId: activeSession.operationId,
            onCancel: cancelEdit,
            onSubmit: submitEdit,
            updateDraft,
          }
        : undefined,
    [
      activeSession,
      cancelEdit,
      editMutation.isPending,
      hostEl,
      submitEdit,
      updateDraft,
    ],
  );

  const waitingCommands = useMemo(
    () =>
      activeBackgroundCommands.filter((r) =>
        isBackgroundCommandTaskType(r.taskType),
      ),
    [activeBackgroundCommands],
  );

  return {
    activePendingEdit: activePending,
    canOfferEdit: canOffer,
    displayedTimelineRows,
    editBlockedReason:
      canOffer && waitsForBackground
        ? "Wait for background work to finish to edit"
        : undefined,
    handleEditMessage: canOffer ? handleEditMessage : undefined,
    inlineMessageEditor,
    sentMessageEdit,
    waitingCommands,
  };
}
