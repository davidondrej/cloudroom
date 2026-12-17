import { useCallback, useEffect, useMemo, type RefObject } from "react";
import {
  HOME_VOICE_TARGET,
  putVoiceText,
  saveVoiceText,
  type PromptVoiceTarget,
} from "@/hooks/useUnsentVoice";
import {
  useVoiceInput,
  type TranscriptDelivery,
} from "@/hooks/useVoiceInput";
import { getPromptDraftAccessor } from "@/hooks/usePromptDraftStorage";
import { recordFeatureUse, type FeatureUsageExecution } from "@/lib/feature-usage";
import type { PromptBoxHandle, PromptVoiceConfig } from "./PromptBoxInternal";

export function usePromptVoice(
  promptBoxRef: RefObject<PromptBoxHandle | null>,
  target: PromptVoiceTarget = HOME_VOICE_TARGET,
  telemetryExecution: FeatureUsageExecution = "local",
): PromptVoiceConfig {
  const { draftScope, label } = target;
  const draftKey = getPromptDraftAccessor(draftScope).storageKey;

  // Kept with each recording by useVoiceInput, so `target` is the chat that recording belongs to.
  const onTranscript = useCallback<TranscriptDelivery>(
    async (text, { submit, retry, replace, signal, isShown }) => {
      // Only the recording this box waits for may fade its voice bar; another may be recording now.
      if (!retry && isShown()) {
        await promptBoxRef.current?.playVoiceCompletionTransition();
        if (signal.aborted) return;
      }
      recordFeatureUse("voice", telemetryExecution);
      const promptBox = isShown() ? promptBoxRef.current : null;
      if (!promptBox) {
        await saveVoiceText(target, text, {
          submit,
          ...(replace === undefined ? {} : { replace }),
        });
        return;
      }
      // Only the first try takes the cursor. A later one goes at the end, so it never lands in the middle of
      // what the user is typing, or replaces text they selected (#2896).
      if (!retry || target.inline) {
        promptBox.insertTextAtCursor(text, { atEnd: retry });
      } else {
        putVoiceText(target.draftScope, text, replace);
      }
      if (!submit) return;
      // The box ignores a submit while it checks for open questions, as it does right when the network is back.
      if (retry && target.send) await target.send().catch(() => false);
      else promptBox.submit();
    },
    [promptBoxRef, target, telemetryExecution],
  );

  const getPromptContext = useCallback(
    () => promptBoxRef.current?.getTextBeforeCursor(),
    [promptBoxRef],
  );

  const recordingMeta = useMemo(
    () => ({ draftScope, ...(label ? { label } : {}) }),
    [draftScope, label],
  );

  const voiceInput = useVoiceInput({
    onTranscript,
    getPromptContext,
    recordingMeta,
  });

  // The composer stays mounted when the user opens another thread. Hand the old recording off so
  // its text goes to its own thread, and this composer is free for the new one.
  const { detach } = voiceInput;
  useEffect(() => detach, [detach, draftKey]);

  const { stop: stopVoiceInput } = voiceInput;
  const stop = useCallback(() => stopVoiceInput(false), [stopVoiceInput]);
  const stopAndSend = useCallback(() => stopVoiceInput(true), [stopVoiceInput]);

  return useMemo<PromptVoiceConfig>(
    () => ({
      state: voiceInput.state,
      isSupported: voiceInput.isSupported,
      stream: voiceInput.stream,
      draftScope,
      start: voiceInput.start,
      stop,
      stopAndSend,
      cancel: voiceInput.cancel,
    }),
    [
      voiceInput.state,
      voiceInput.isSupported,
      voiceInput.stream,
      draftScope,
      voiceInput.start,
      stop,
      stopAndSend,
      voiceInput.cancel,
    ],
  );
}
