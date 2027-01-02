import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { waitsForOtherAgents, type PromptInput, type PromptTextMention, type ThreadQueuedMessage } from "@cloudroom/domain";
import type { SendQueuedMessageMode } from "@cloudroom/server-contract";
import { promptDraftToInput, queuedInputToDraft, type PromptDraftAttachment, type PromptDraftState } from "@cloudroom/client-core";
import type { AttachmentFailure } from "@/components/promptbox/PromptBoxInternal";
import { limitPassed, tooBigReason, type TooBigFiles } from "@/components/promptbox/TooBigFiles";
import type {
  QueuedMessageEditRequest,
  QueuedMessageProcessingAction,
} from "@/components/promptbox/banner/QueuedMessagesList";
import { useUploadPromptAttachment } from "@/hooks/mutations/project-mutations";
import {
  useDeleteThreadQueuedMessage,
  useReorderThreadQueuedMessage,
  useSendThreadQueuedMessage,
  useUpdateThreadQueuedMessage,
} from "@/hooks/mutations/thread-runtime-mutations";
import { usePromptDraftStorage, type PromptDraftScope } from "@/hooks/usePromptDraftStorage";
import { shrinkBigImages } from "@/lib/composer/image-previews";
import type { QueuedMessageReorderRequest } from "@/lib/composer/queue";
import { getUploadErrorMessage, isNetworkTransportError, showMutationErrorToast } from "@/lib/display/errors";
import { RoomHttpError } from "@/lib/net/sdk";
import { dropFailedUploads } from "@/lib/stored-uploads";
import { trackThreadSend } from "./thread-chat-session";

export interface InlineComposerDraftSession {
  editSessionId: number;
  setDraft: (update: (current: PromptDraftState) => PromptDraftState) => void;
}

export interface InlineQueuedMessageEditState {
  draft: PromptDraftState;
  editSessionId: number;
  expectedUpdatedAt: number;
  model: ThreadQueuedMessage["model"];
  ownerThreadId: string;
  permissionMode: ThreadQueuedMessage["permissionMode"];
  queuedMessageId: string;
  queuedMessageIndex: number;
  reasoningLevel: ThreadQueuedMessage["reasoningLevel"];
  serviceTier: ThreadQueuedMessage["serviceTier"];
}

export function useActiveComposerDraft({
  draftScope,
  inlineDraft,
  inlineSessionRef,
}: {
  draftScope: PromptDraftScope;
  inlineDraft: PromptDraftState | null;
  inlineSessionRef: RefObject<InlineComposerDraftSession | null>;
}) {
  const promptDraft = usePromptDraftStorage(draftScope);
  const { setDraft, setTextAndMentions, removeAttachment } = promptDraft;

  const currentPromptDraft = useMemo<PromptDraftState>(
    () => ({
      text: promptDraft.text,
      mentions: promptDraft.mentions,
      attachments: promptDraft.attachments,
      contexts: promptDraft.contexts,
    }),
    [promptDraft.attachments, promptDraft.contexts, promptDraft.mentions, promptDraft.text],
  );
  const currentPromptDraftInput = useMemo(() => promptDraftToInput(currentPromptDraft), [currentPromptDraft]);
  const activeComposerDraft = inlineDraft ?? currentPromptDraft;
  const activeComposerDraftInput = useMemo(() => promptDraftToInput(activeComposerDraft), [activeComposerDraft]);

  const setActiveComposerDraft = useCallback(
    (draft: PromptDraftState) => {
      const session = inlineSessionRef.current;
      if (session) session.setDraft(() => draft);
      else setDraft(draft);
    },
    [inlineSessionRef, setDraft],
  );

  const handleChangeMessage = useCallback(
    (text: string, mentions: PromptTextMention[]) => {
      const session = inlineSessionRef.current;
      if (session) session.setDraft((d) => ({ ...d, text, mentions }));
      else setTextAndMentions(text, mentions);
    },
    [inlineSessionRef, setTextAndMentions],
  );

  const removeActiveComposerAttachment = useCallback(
    (path: string) => {
      const session = inlineSessionRef.current;
      if (session) session.setDraft((d) => ({ ...d, attachments: d.attachments.filter((a) => a.path !== path) }));
      else removeAttachment(path);
    },
    [inlineSessionRef, removeAttachment],
  );

  return {
    promptDraft,
    currentPromptDraft,
    currentPromptDraftInput,
    activeComposerDraft,
    activeComposerDraftInput,
    setActiveComposerDraft,
    handleChangeMessage,
    removeActiveComposerAttachment,
  };
}

const NO_UPLOAD_FAILURES: readonly AttachmentFailure[] = [];

interface UploadSink {
  key: string;
  addAttachment: (attachment: PromptDraftAttachment) => void;
}

function uploadErrorReason(error: unknown): string {
  return error instanceof RoomHttpError || isNetworkTransportError(error)
    ? getUploadErrorMessage(error, "Upload failed")
    : "Upload failed";
}

export function useDraftAttachmentUploads({
  projectId,
  target,
  offerStorage,
}: {
  projectId: string;
  target: UploadSink | null;
  offerStorage?: (file: File) => boolean;
}) {
  const { mutateAsync: upload } = useUploadPromptAttachment();
  const sinkRef = useRef(target);
  sinkRef.current = target;
  const activeKey = target?.key ?? null;

  const [state, setState] = useState<{
    key: string | null;
    inFlight: number;
    failures: readonly AttachmentFailure[];
  }>({ key: null, inFlight: 0, failures: NO_UPLOAD_FAILURES });

  const dismissAttachmentFailures = useCallback(
    (index?: number) => {
      setState((prev) => ({
        key: activeKey,
        inFlight: prev.key === activeKey ? prev.inFlight : 0,
        failures:
          index === undefined || prev.key !== activeKey
            ? NO_UPLOAD_FAILURES
            : prev.failures.filter((_, idx) => idx !== index),
      }));
    },
    [activeKey],
  );

  const handleAttachFiles = useCallback(
    async (files: File[]) => {
      const captured = sinkRef.current;
      if (!captured || files.length === 0) return;
      const runKey = captured.key;

      setState((prev) => ({
        key: runKey,
        inFlight: prev.key === runKey ? prev.inFlight + 1 : 1,
        failures: NO_UPLOAD_FAILURES,
      }));

      const nextFailures: AttachmentFailure[] = [];
      try {
        for (const file of await shrinkBigImages(files)) {
          const exceeded = limitPassed(file);
          if (exceeded !== null) {
            if (!offerStorage?.(file)) {
              nextFailures.push({ name: file.name, reason: tooBigReason(exceeded, offerStorage) });
            }
            continue;
          }
          try {
            const uploaded = await upload({ projectId, file });
            if (sinkRef.current?.key === runKey) sinkRef.current.addAttachment(uploaded);
          } catch (error) {
            nextFailures.push({ name: file.name, reason: uploadErrorReason(error) });
          }
        }
      } finally {
        setState((prev) => {
          if (prev.key !== runKey) return prev;
          const stillActive = sinkRef.current?.key === runKey;
          return {
            key: runKey,
            inFlight: Math.max(0, prev.inFlight - 1),
            failures: stillActive && nextFailures.length > 0 ? nextFailures : prev.failures,
          };
        });
      }
    },
    [offerStorage, projectId, upload],
  );

  const same = state.key === activeKey;
  return {
    attachmentFailures: same ? state.failures : NO_UPLOAD_FAILURES,
    dismissAttachmentFailures,
    handleAttachFiles,
    isAttachingFiles: same && state.inFlight > 0,
  };
}

export function useComposerAttachmentUploads({
  projectId,
  addDraftAttachment,
  tooBigFiles,
  inlineEditSessionId,
  inlineSessionRef,
}: {
  projectId: string;
  addDraftAttachment: (attachment: PromptDraftAttachment) => void;
  tooBigFiles?: TooBigFiles;
  inlineEditSessionId: number | null;
  inlineSessionRef: RefObject<InlineComposerDraftSession | null>;
}) {
  const bottom = useDraftAttachmentUploads({
    projectId,
    target: { key: "bottom", addAttachment: addDraftAttachment },
    offerStorage: tooBigFiles?.offer,
  });

  const storedDraftKey = tooBigFiles?.config.draft;
  const { dismissAttachmentFailures: dismissBottomUploadFailures } = bottom;
  const dismissBottomAttachmentFailures = useCallback(
    (index?: number) => {
      dismissBottomUploadFailures(index);
      if (index === undefined && storedDraftKey) dropFailedUploads(storedDraftKey);
    },
    [dismissBottomUploadFailures, storedDraftKey],
  );

  const addInlineAttachment = useCallback(
    (uploaded: PromptDraftAttachment) => {
      const session = inlineSessionRef.current;
      if (!session || session.editSessionId !== inlineEditSessionId) return;
      session.setDraft((d) =>
        d.attachments.some((item) => item.path === uploaded.path)
          ? d
          : { ...d, attachments: [...d.attachments, uploaded] },
      );
    },
    [inlineEditSessionId, inlineSessionRef],
  );

  const inline = useDraftAttachmentUploads({
    projectId,
    target: inlineEditSessionId === null ? null : { key: String(inlineEditSessionId), addAttachment: addInlineAttachment },
  });

  return {
    bottomAttachmentFailures: bottom.attachmentFailures,
    dismissBottomAttachmentFailures,
    handleAttachBottomFiles: bottom.handleAttachFiles,
    isAttachingBottomFiles: bottom.isAttachingFiles,
    inlineAttachmentFailures: inline.attachmentFailures,
    dismissInlineAttachmentFailures: inline.dismissAttachmentFailures,
    handleAttachInlineFiles: inline.handleAttachFiles,
    isAttachingInlineFiles: inline.isAttachingFiles,
  };
}

export function useInlineQueuedMessageEditing({
  ownerThreadId,
  queuedMessages,
  onBeginEdit,
}: {
  ownerThreadId: string;
  queuedMessages: readonly ThreadQueuedMessage[];
  onBeginEdit?: () => void;
}) {
  const [rawState, setRawState] = useState<InlineQueuedMessageEditState | null>(null);
  const stateRef = useRef<InlineQueuedMessageEditState | null>(null);
  const seqRef = useRef(0);

  const byId = useMemo(() => new Map(queuedMessages.map((row) => [row.id, row])), [queuedMessages]);
  const byIdRef = useRef(byId);
  byIdRef.current = byId;

  const commitInlineQueuedMessage = useCallback((next: InlineQueuedMessageEditState | null) => {
    stateRef.current = next;
    setRawState(next);
  }, []);

  const updateInlineQueuedMessage = useCallback(
    (updater: (current: InlineQueuedMessageEditState | null) => InlineQueuedMessageEditState | null) => {
      setRawState((prev) => {
        const next = updater(prev);
        stateRef.current = next;
        return next;
      });
    },
    [],
  );

  const dismissInlineQueuedMessageEditor = useCallback(() => commitInlineQueuedMessage(null), [commitInlineQueuedMessage]);

  const activeEdit =
    rawState !== null && rawState.ownerThreadId === ownerThreadId && byId.has(rawState.queuedMessageId)
      ? rawState
      : null;

  useEffect(() => {
    if (rawState !== null && activeEdit === null) dismissInlineQueuedMessageEditor();
  }, [activeEdit, dismissInlineQueuedMessageEditor, rawState]);

  // The queue to show, without agents' reports that aren't sent yet. A Cloud message that may have run while this app
  // was away also stays out until the app knows, unless it's being edited: hiding it would close the editor and lose
  // the text.
  const editingId = activeEdit?.queuedMessageId;
  const shownQueuedMessages = useMemo(
    () => queuedMessages.filter((row) => !waitsForOtherAgents(row) && (!row.mayHaveRun || row.id === editingId)),
    [editingId, queuedMessages],
  );

  const beginEditQueuedMessage = useCallback(
    ({ queuedMessageId, queuedMessageIndex }: QueuedMessageEditRequest) => {
      const target = byIdRef.current.get(queuedMessageId);
      if (!target) return;
      seqRef.current += 1;
      commitInlineQueuedMessage({
        draft: queuedInputToDraft(target.content),
        editSessionId: seqRef.current,
        expectedUpdatedAt: target.updatedAt,
        model: target.model,
        ownerThreadId,
        permissionMode: target.permissionMode,
        queuedMessageId,
        queuedMessageIndex,
        reasoningLevel: target.reasoningLevel,
        serviceTier: target.serviceTier,
      });
      onBeginEdit?.();
    },
    [commitInlineQueuedMessage, onBeginEdit, ownerThreadId],
  );

  const editSessionId = activeEdit?.editSessionId ?? null;
  const queuedMessageDraftSession = useMemo<InlineComposerDraftSession | null>(() => {
    if (editSessionId === null) return null;
    return {
      editSessionId,
      setDraft: (update) => {
        const current = stateRef.current;
        if (current) commitInlineQueuedMessage({ ...current, draft: update(current.draft) });
      },
    };
  }, [commitInlineQueuedMessage, editSessionId]);

  return {
    shownQueuedMessages,
    inlineEditingQueuedMessage: activeEdit,
    inlineEditingQueuedMessageRef: stateRef,
    commitInlineQueuedMessage,
    updateInlineQueuedMessage,
    dismissInlineQueuedMessageEditor,
    beginEditQueuedMessage,
    queuedMessageDraftSession,
  };
}

export function useQueuedMessageActions({
  threadId,
  queuedMessages,
  sendProcessingPersistence,
  onSendSuccess,
  onSaveSuccess,
  inlineEditingQueuedMessage,
  dismissInlineQueuedMessageEditor,
  activeComposerDraftInput,
  stopMutate,
}: {
  threadId: string;
  queuedMessages: readonly ThreadQueuedMessage[];
  sendProcessingPersistence: "clear-on-settle" | "until-left-queue";
  onSendSuccess?: () => void;
  onSaveSuccess?: () => void;
  inlineEditingQueuedMessage: InlineQueuedMessageEditState | null;
  dismissInlineQueuedMessageEditor: () => void;
  activeComposerDraftInput: PromptInput[];
  stopMutate?: (threadId: string) => void;
}) {
  const updateMutation = useUpdateThreadQueuedMessage();
  const sendMutation = useSendThreadQueuedMessage();
  const deleteMutation = useDeleteThreadQueuedMessage();
  const reorderMutation = useReorderThreadQueuedMessage();

  const [busyRow, setBusyRow] = useState<{ id: string; action: QueuedMessageProcessingAction } | null>(null);
  const queueRef = useRef(queuedMessages);
  queueRef.current = queuedMessages;

  const processingQueuedMessage =
    busyRow && (sendProcessingPersistence === "clear-on-settle" || queuedMessages.some((r) => r.id === busyRow.id))
      ? busyRow
      : null;

  const clearIfMatching = (id: string) => setBusyRow((cur) => (cur?.id === id ? null : cur));

  const sendQueuedMessageById = useCallback(
    async ({ guard, messageId, mode }: { guard: "current-head" | "exists" | "none"; messageId: string; mode: SendQueuedMessageMode }) => {
      const current = queueRef.current;
      if (guard === "exists" && !current.some((row) => row.id === messageId)) return;
      if (guard === "current-head" && current[0]?.id !== messageId) return;

      setBusyRow({ id: messageId, action: "send" });
      try {
        const sendPromise = sendMutation.mutateAsync({ id: threadId, mode, queuedMessageId: messageId });
        const res = await (stopMutate ? trackThreadSend(threadId, sendPromise, stopMutate) : sendPromise);
        onSendSuccess?.();
        if (mode === "steer" || res?.delivery === "queued" || sendProcessingPersistence === "clear-on-settle") {
          clearIfMatching(messageId);
        }
      } catch (error) {
        showMutationErrorToast({
          error,
          fallbackMessage: "Failed to send queued message",
          lifecycleOperation: "send_queued_message",
        });
        clearIfMatching(messageId);
      }
    },
    [onSendSuccess, sendMutation, sendProcessingPersistence, stopMutate, threadId],
  );

  const handleSaveInlineQueuedMessage = useCallback(async () => {
    const edit = inlineEditingQueuedMessage;
    if (!edit || activeComposerDraftInput.length === 0 || updateMutation.isPending) return;
    if (edit.ownerThreadId !== threadId || !queueRef.current.some((r) => r.id === edit.queuedMessageId)) {
      dismissInlineQueuedMessageEditor();
      return;
    }

    setBusyRow({ id: edit.queuedMessageId, action: "edit" });
    try {
      await updateMutation.mutateAsync({
        expectedUpdatedAt: edit.expectedUpdatedAt,
        id: edit.ownerThreadId,
        input: activeComposerDraftInput,
        queuedMessageId: edit.queuedMessageId,
      });
      onSaveSuccess?.();
      dismissInlineQueuedMessageEditor();
    } catch (error) {
      if (error instanceof RoomHttpError && error.status === 404) dismissInlineQueuedMessageEditor();
      showMutationErrorToast({
        error,
        fallbackMessage: "Failed to update queued message",
        lifecycleOperation: "update_queued_message",
      });
    } finally {
      clearIfMatching(edit.queuedMessageId);
    }
  }, [activeComposerDraftInput, dismissInlineQueuedMessageEditor, inlineEditingQueuedMessage, onSaveSuccess, threadId, updateMutation]);

  // Deletes never lock the queue so rapid multi-deletes stay responsive on slow Cloud sandboxes.
  const handleDeleteQueuedMessage = useCallback(
    (queuedMessageId: string) => {
      void deleteMutation.mutateAsync({ id: threadId, queuedMessageId }).catch((error) => {
        showMutationErrorToast({
          error,
          fallbackMessage: "Failed to delete queued message",
          lifecycleOperation: "queue_message",
        });
      });
    },
    [deleteMutation, threadId],
  );

  const handleReorderQueuedMessage = useCallback(
    (request: QueuedMessageReorderRequest) => {
      void reorderMutation.mutateAsync({ ...request, id: threadId }).catch((error) => {
        showMutationErrorToast({
          error,
          fallbackMessage: "Failed to reorder queued message",
          lifecycleOperation: "reorder_queued_message",
        });
      });
    },
    [reorderMutation, threadId],
  );

  return {
    processingQueuedMessage,
    queuedMessageActionPending: reorderMutation.isPending || sendMutation.isPending || updateMutation.isPending,
    isUpdateQueuedMessagePending: updateMutation.isPending,
    sendQueuedMessageById,
    handleSaveInlineQueuedMessage,
    handleDeleteQueuedMessage,
    handleReorderQueuedMessage,
  };
}
