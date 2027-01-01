import { useCallback, useEffect, useMemo, useState } from "react";
import { emptyPromptDraftState } from "@cloudroom/client-core";
import type { ExperimentalThreadVoice } from "@cloudroom/plugin-sdk";
import { WaveformVisualizer } from "@/components/promptbox/WaveformVisualizer";
import { useSendThreadMessage } from "@/hooks/mutations/thread-runtime-mutations";
import { useThread } from "@/hooks/queries/thread-queries";
import {
  holdPendingPromptMessage,
  usePromptDraftStorage,
} from "@/hooks/usePromptDraftStorage";
import { saveVoiceText, useUnsentVoice } from "@/hooks/useUnsentVoice";
import { useVoiceInput, type TranscriptDelivery } from "@/hooks/useVoiceInput";
import { recordFeatureUse } from "@/lib/feature-usage";
import {
  isDefiniteRejection,
  showMutationErrorToast,
} from "@/lib/display/errors";
import { nativeHaptic } from "@/lib/native-app";
import { getThreadDisplayTitle } from "@/lib/threads/threads";

/**
 * Talking to a thread from outside its message box: the box's own recorder, live words and retries, but Send goes
 * straight to the thread. The thread's draft stays as it is: the user can't see it from here.
 */
export function usePluginThreadVoice({
  threadId,
}: {
  threadId: string;
}): ExperimentalThreadVoice {
  const thread = useThread(threadId).data;
  const projectId = thread?.projectId ?? "";
  const label = thread ? getThreadDisplayTitle(thread) : undefined;
  const isCloud = thread?.executionTarget === "cloud";
  const draftScope = useMemo(
    () => ({ kind: "thread" as const, projectId, threadId }),
    [projectId, threadId],
  );
  const { storageKey, restoreFailedSend } = usePromptDraftStorage(draftScope);
  const { mutateAsync: sendMessage } = useSendThreadMessage();
  const [sentAt, setSentAt] = useState<number | null>(null);
  const [isRefused, setIsRefused] = useState(false);

  const onTranscript = useCallback<TranscriptDelivery>(
    async (text, { submit, replace, signal, finish }) => {
      recordFeatureUse("voice", isCloud ? "cloud_sandbox" : "local");
      if (!submit) {
        finish();
        await saveVoiceText({ draftScope, label }, text, {
          submit: false,
          ...(replace === undefined ? {} : { replace }),
        });
        return;
      }
      if (signal.aborted) return;
      const submittedDraft = { ...emptyPromptDraftState(), text };
      const releasePending = holdPendingPromptMessage(storageKey, submittedDraft);
      try {
        await sendMessage({
          id: threadId,
          input: [{ type: "text", text, mentions: [] }],
          mode: "queue-if-active",
          requestId: crypto.randomUUID(),
        });
        releasePending();
        setSentAt(Date.now());
      } catch (error) {
        releasePending();
        setIsRefused(true);
        // Kept in the thread like any message that didn't send, so nothing the user said is lost.
        restoreFailedSend(submittedDraft, {
          cleared: true,
          refused: isDefiniteRejection(error),
        });
        showMutationErrorToast({
          error,
          fallbackMessage: "Failed to send message",
          lifecycleOperation: "send_message",
        });
      }
    },
    [draftScope, isCloud, label, restoreFailedSend, sendMessage, storageKey, threadId],
  );

  const recordingMeta = useMemo(
    () => ({ draftScope, ...(label ? { label } : {}) }),
    [draftScope, label],
  );
  const { state, isSupported, stream, liveText, start, stop, cancel, detach } =
    useVoiceInput({ onTranscript, recordingMeta });
  // Another thread now: the recording finishes on its own and goes to the one it was made in.
  useEffect(() => detach, [detach, threadId]);

  const unsent = useUnsentVoice({ kind: "thread", threadId });

  return useMemo<ExperimentalThreadVoice>(
    () => ({
      canStart: isSupported && projectId !== "",
      state:
        state === "transcribing"
          ? "sending"
          : state === "error"
            ? "idle"
            : state,
      words: liveText,
      waveform: (
        <WaveformVisualizer stream={stream} active={state === "recording"} />
      ),
      unsent:
        isRefused || unsent.some(({ status }) => status === "failed")
          ? "failed"
          : unsent.some(({ status }) => status === "retrying")
            ? "retrying"
            : null,
      sentAt,
      start: () => {
        nativeHaptic("light");
        setIsRefused(false);
        void start();
      },
      send: () => {
        nativeHaptic("light");
        stop(true);
      },
      cancel,
    }),
    [
      cancel,
      isRefused,
      isSupported,
      liveText,
      projectId,
      sentAt,
      start,
      state,
      stop,
      stream,
      unsent,
    ],
  );
}
