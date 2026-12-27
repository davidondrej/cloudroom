import { useCallback, useRef, useState } from "react";
import { useUploadPromptAttachment } from "@/hooks/mutations/project-mutations";
import {
  getUploadErrorMessage,
  isNetworkTransportError,
} from "@/lib/display/errors";
import { RoomHttpError } from "@/lib/net/sdk";
import type { PromptDraftAttachment } from "@cloudroom/client-core";
import type { AttachmentFailure } from "@/components/promptbox/PromptBoxInternal";
import {
  limitPassed,
  tooBigReason,
  type TooBigFiles,
} from "@/components/promptbox/TooBigFiles";
import { shrinkBigImages } from "@/lib/composer/image-previews";
import { dropFailedUploads } from "@/lib/stored-uploads";
import type { InlineComposerDraftSession } from "./useActiveComposerDraft";

interface UseComposerAttachmentUploadsArgs {
  projectId: string;
  addDraftAttachment: (attachment: PromptDraftAttachment) => void;
  /** Offers to store files that are too big. The boxes that edit a message don't: their draft can be gone by then. */
  tooBigFiles?: TooBigFiles;
  inlineEditSessionId: number | null;
  inlineSessionRef: React.RefObject<InlineComposerDraftSession | null>;
}

interface UseComposerAttachmentUploadsResult {
  bottomAttachmentFailures: readonly AttachmentFailure[];
  dismissBottomAttachmentFailures: (index?: number) => void;
  handleAttachBottomFiles: (files: File[]) => Promise<void>;
  isAttachingBottomFiles: boolean;
  inlineAttachmentFailures: readonly AttachmentFailure[];
  dismissInlineAttachmentFailures: (index?: number) => void;
  handleAttachInlineFiles: (files: File[]) => Promise<void>;
  isAttachingInlineFiles: boolean;
}

interface DraftAttachmentUploadTarget {
  key: string;
  addAttachment: (attachment: PromptDraftAttachment) => void;
}

interface UseDraftAttachmentUploadsArgs {
  projectId: string;
  target: DraftAttachmentUploadTarget | null;
  /** Takes over a file that is too big. False when it can't. */
  offerStorage?: (file: File) => boolean;
}

interface UseDraftAttachmentUploadsResult {
  attachmentFailures: readonly AttachmentFailure[];
  /** Dismisses one failed file, or all of them without an index. */
  dismissAttachmentFailures: (index?: number) => void;
  handleAttachFiles: (files: File[]) => Promise<void>;
  isAttachingFiles: boolean;
}

interface DraftAttachmentOperationState {
  failures: readonly AttachmentFailure[];
  pendingCount: number;
  targetKey: string | null;
}

function uploadRejectionReason(error: unknown): string {
  return error instanceof RoomHttpError || isNetworkTransportError(error)
    ? getUploadErrorMessage(error, "Upload failed")
    : "Upload failed";
}

const NO_FAILURES: readonly AttachmentFailure[] = [];

export function useDraftAttachmentUploads({
  projectId,
  target,
  offerStorage,
}: UseDraftAttachmentUploadsArgs): UseDraftAttachmentUploadsResult {
  const uploadPromptAttachment = useUploadPromptAttachment();
  const targetRef = useRef(target);
  targetRef.current = target;
  const [operation, setOperation] = useState<DraftAttachmentOperationState>({
    failures: [],
    pendingCount: 0,
    targetKey: null,
  });
  const targetKey = target?.key ?? null;
  const isCurrentOperation = operation.targetKey === targetKey;

  const dismissAttachmentFailures = useCallback(
    (index?: number) => {
      setOperation((current) => ({
        failures:
          index === undefined || current.targetKey !== targetKey
            ? []
            : current.failures.filter((_, i) => i !== index),
        pendingCount:
          current.targetKey === targetKey ? current.pendingCount : 0,
        targetKey,
      }));
    },
    [targetKey],
  );
  const handleAttachFiles = useCallback(
    async (files: File[]) => {
      const activeTarget = targetRef.current;
      if (!activeTarget || files.length === 0) return;
      const capturedTargetKey = activeTarget.key;
      setOperation((current) => ({
        failures: [],
        pendingCount:
          current.targetKey === capturedTargetKey
            ? current.pendingCount + 1
            : 1,
        targetKey: capturedTargetKey,
      }));
      const failures: AttachmentFailure[] = [];
      try {
        for (const file of await shrinkBigImages(files)) {
          // Oversized files never start uploading.
          const limit = limitPassed(file);
          if (limit !== null) {
            if (!offerStorage?.(file)) {
              failures.push({
                name: file.name,
                reason: tooBigReason(limit, offerStorage),
              });
            }
            continue;
          }
          try {
            const uploaded = await uploadPromptAttachment.mutateAsync({
              projectId,
              file,
            });
            const currentTarget = targetRef.current;
            if (currentTarget?.key === capturedTargetKey) {
              currentTarget.addAttachment(uploaded);
            }
          } catch (error) {
            failures.push({ name: file.name, reason: uploadRejectionReason(error) });
          }
        }
      } finally {
        setOperation((current) =>
          current.targetKey === capturedTargetKey
            ? {
                failures:
                  failures.length > 0 &&
                  targetRef.current?.key === capturedTargetKey
                    ? failures
                    : current.failures,
                pendingCount: Math.max(0, current.pendingCount - 1),
                targetKey: capturedTargetKey,
              }
            : current,
        );
      }
    },
    [offerStorage, projectId, uploadPromptAttachment],
  );

  return {
    attachmentFailures: isCurrentOperation ? operation.failures : NO_FAILURES,
    dismissAttachmentFailures,
    handleAttachFiles,
    isAttachingFiles: isCurrentOperation && operation.pendingCount > 0,
  };
}

export function useComposerAttachmentUploads({
  projectId,
  addDraftAttachment,
  tooBigFiles,
  inlineEditSessionId,
  inlineSessionRef,
}: UseComposerAttachmentUploadsArgs): UseComposerAttachmentUploadsResult {
  const {
    attachmentFailures: bottomAttachmentFailures,
    dismissAttachmentFailures: dismissBottomFailures,
    handleAttachFiles: handleAttachBottomFiles,
    isAttachingFiles: isAttachingBottomFiles,
  } = useDraftAttachmentUploads({
    projectId,
    target: { key: "bottom", addAttachment: addDraftAttachment },
    offerStorage: tooBigFiles?.offer,
  });
  const storedDraft = tooBigFiles?.config.draft;
  const dismissBottomAttachmentFailures = useCallback(
    (index?: number) => {
      dismissBottomFailures(index);
      if (index === undefined && storedDraft) dropFailedUploads(storedDraft);
    },
    [dismissBottomFailures, storedDraft],
  );
  const addInlineAttachment = useCallback(
    (uploaded: PromptDraftAttachment) => {
      const current = inlineSessionRef.current;
      if (current === null || current.editSessionId !== inlineEditSessionId) {
        return;
      }
      current.setDraft((draft) =>
        draft.attachments.some((existing) => existing.path === uploaded.path)
          ? draft
          : { ...draft, attachments: [...draft.attachments, uploaded] },
      );
    },
    [inlineEditSessionId, inlineSessionRef],
  );
  const {
    attachmentFailures: inlineAttachmentFailures,
    dismissAttachmentFailures: dismissInlineAttachmentFailures,
    handleAttachFiles: handleAttachInlineFiles,
    isAttachingFiles: isAttachingInlineFiles,
  } = useDraftAttachmentUploads({
    projectId,
    target:
      inlineEditSessionId !== null
        ? {
            key: String(inlineEditSessionId),
            addAttachment: addInlineAttachment,
          }
        : null,
  });

  return {
    bottomAttachmentFailures,
    dismissBottomAttachmentFailures,
    handleAttachBottomFiles,
    isAttachingBottomFiles,
    inlineAttachmentFailures,
    dismissInlineAttachmentFailures,
    handleAttachInlineFiles,
    isAttachingInlineFiles,
  };
}
