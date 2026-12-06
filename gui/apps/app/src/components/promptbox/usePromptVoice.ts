import { useCallback, useEffect, useMemo, type RefObject } from "react";
import { appToast } from "@/components/ui/app-toast";
import { useVoiceInput } from "@/hooks/useVoiceInput";
import {
  getPromptDraftAccessor,
  type PromptDraftScope,
} from "@/hooks/usePromptDraftStorage";
import { recordFeatureUse, type FeatureUsageExecution } from "@/lib/feature-usage";
import { transcribeVoiceInput } from "@/lib/api";
import type { PromptBoxHandle, PromptVoiceConfig } from "./PromptBoxInternal";

/** The draft a voice recording belongs to. Its text lands there even after the user leaves. */
export interface PromptVoiceTarget {
  draftScope: PromptDraftScope;
  /** Shown in the toast when the text lands while the user is elsewhere, e.g. the thread title. */
  label?: string;
  /**
   * Sends that draft and resolves true once it is sent or queued.
   * Must read the stored draft when called: it can run after the composer is gone.
   */
  send?: () => Promise<boolean>;
}

async function requestVoiceTranscription({
  file,
  promptContext,
  signal,
  clientId,
}: {
  file: File;
  promptContext?: string;
  signal?: AbortSignal;
  clientId?: string;
}) {
  return transcribeVoiceInput(file, promptContext, signal, clientId);
}

function createVoiceAbortError(): DOMException {
  return new DOMException("Voice transcription was cancelled", "AbortError");
}

/** Sends the draft if asked, then says honestly where the text ended up. */
async function reportBackgroundDelivery(
  target: PromptVoiceTarget,
  submit: boolean,
): Promise<void> {
  const sent =
    submit && target.send ? await target.send().catch(() => false) : false;
  const description = target.label ? { description: target.label } : {};
  if (sent) appToast.success("Voice message sent", description);
  else appToast.message("Voice text saved to draft", description);
}

/** Adds the text to the end of a stored draft, the way it would have been typed. */
function appendToDraft(scope: PromptDraftScope, text: string): void {
  const draft = getPromptDraftAccessor(scope);
  const current = draft.getCurrent();
  const separator = current.text === "" || /\s$/.test(current.text) ? "" : " ";
  draft.setDraft({ ...current, text: current.text + separator + text });
}

/** Swaps `old` for `text` in a stored draft while `old` is there once, whole and untouched. */
function replaceInDraft(
  scope: PromptDraftScope,
  old: string,
  text: string,
): boolean {
  const draft = getPromptDraftAccessor(scope);
  const current = draft.getCurrent();
  const start = current.text.lastIndexOf(old);
  const end = start + old.length;
  // Whitespace or the draft's edge on both sides: a word typed onto it counts as a change.
  const edge = (index: number) => !/\S/.test(current.text.charAt(index));
  if (
    start < 0 ||
    current.text.indexOf(old) !== start ||
    !edge(start - 1) ||
    !edge(end) ||
    current.mentions.some((m) => m.start < end && m.end > start)
  ) {
    return false;
  }
  const shift = text.length - old.length;
  draft.setDraft({
    ...current,
    text: current.text.slice(0, start) + text + current.text.slice(end),
    mentions: current.mentions.map((m) =>
      m.start >= end ? { ...m, start: m.start + shift, end: m.end + shift } : m,
    ),
  });
  return true;
}

export function usePromptVoice(
  promptBoxRef: RefObject<PromptBoxHandle | null>,
  target?: PromptVoiceTarget,
  telemetryExecution: FeatureUsageExecution = "local",
): PromptVoiceConfig {
  const draftKey = target
    ? getPromptDraftAccessor(target.draftScope).storageKey
    : null;

  // Captured per recording by useVoiceInput, so `target` is the draft that recording belongs to.
  const onTranscript = useCallback(
    (
      text: string,
      {
        submit,
        shown,
        replace,
      }: { submit: boolean; shown: boolean; replace?: string },
    ) => {
      const promptBox = promptBoxRef.current;
      recordFeatureUse("voice", telemetryExecution);
      // A redo of kept audio swaps out its old text while the user hasn't changed it, else adds it at the end,
      // never at the cursor, where it would replace text the user left selected (#2896).
      // With no stored draft (a queued-message edit), it goes at the end of the live editor.
      const redo = replace !== undefined && target !== undefined;
      if (redo && !replaceInDraft(target.draftScope, replace, text)) {
        appendToDraft(target.draftScope, text);
      }
      if (shown && promptBox) {
        if (!redo) {
          promptBox.insertTextAtCursor(text, { atEnd: replace !== undefined });
        }
        if (submit) promptBox.submit();
        return;
      }
      if (!target) {
        // Throwing keeps the audio and offers Retry and Download.
        throw new Error(
          "The message box closed before transcription finished.",
        );
      }
      if (!redo) appendToDraft(target.draftScope, text);
      void reportBackgroundDelivery(target, submit);
    },
    [promptBoxRef, target, telemetryExecution],
  );

  const getPromptContext = useCallback(
    () => promptBoxRef.current?.getTextBeforeCursor(),
    [promptBoxRef],
  );

  const transcribeAfterCompletionTransition = useCallback(
    async (
      args: Parameters<typeof requestVoiceTranscription>[0] & {
        isShown?: () => boolean;
      },
    ) => {
      const transcription = await requestVoiceTranscription(args);
      // Only the recording this box shows may fade its voice bar; another may be recording now.
      if (args.isShown?.()) {
        await promptBoxRef.current?.playVoiceCompletionTransition();
      }
      if (args.signal?.aborted) {
        throw createVoiceAbortError();
      }
      return transcription;
    },
    [promptBoxRef],
  );

  const recordingMeta = useMemo(
    () =>
      target
        ? {
            draftScope: target.draftScope,
            ...(target.label ? { label: target.label } : {}),
          }
        : undefined,
    [target],
  );

  const voiceInput = useVoiceInput({
    onTranscript,
    onTranscribe: transcribeAfterCompletionTransition,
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
      start: voiceInput.start,
      stop,
      stopAndSend,
      cancel: voiceInput.cancel,
    }),
    [
      voiceInput.state,
      voiceInput.isSupported,
      voiceInput.stream,
      voiceInput.start,
      stop,
      stopAndSend,
      voiceInput.cancel,
    ],
  );
}
