// Turns finished voice recordings into text in their chat. One that fails belongs to that chat, and shows only there.
import {
  arePromptDraftStatesEqual,
  type PromptDraftState,
} from "@cloudroom/client-core";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { appToast } from "@/components/ui/app-toast";
import {
  getPromptDraftAccessor,
  type PromptDraftScope,
} from "@/hooks/usePromptDraftStorage";
import { transcribeVoiceInput } from "@/lib/net/voice";
import { retryTransient } from "@/lib/retry-transient";
import {
  deleteVoiceRecording,
  downloadVoiceRecording,
  loadVoiceRecordings,
  markVoiceRecordingActive,
  markVoiceRecordingKept,
  releaseVoiceRecording,
} from "@/lib/voice-recording-backup";

/** Quiet retries, when a retry can help. After the last one it says "Not sent", and the user decides. */
const RETRY_DELAYS_MS = [5_000, 20_000, 60_000];
/** A send that hangs holds up the next voice message this long at most. */
const LANDING_WAIT_MS = 10_000;
// The server leaves these unmarked, but trying again changes nothing.
const PERMANENT_ERROR_CODES = new Set([
  "ai_service_auth_required",
  "empty_transcript",
  "not_configured",
]);
/** Failing with this keeps the audio, the only other copy. */
export const NO_SPACE = "No space left to save its text";
const HTML_DOCUMENT_PATTERN = /<!doctype html|<html[\s>]/i;

/** The chat a voice recording belongs to. Its text lands there even after the user leaves. */
export interface PromptVoiceTarget {
  draftScope: PromptDraftScope;
  /** Shown in the toast when the text lands while the user is elsewhere, e.g. the thread title. */
  label?: string;
  /** Its text goes above the message box under this message ID, never in it: it wasn't recorded there. */
  aside?: string;
  /**
   * Sends that draft and resolves true once it is sent or queued.
   * Must read the stored draft when called: it can run after the composer is gone.
   */
  send?: () => Promise<boolean>;
  /** An edit of one message: text goes in the open editor, and in the chat's draft only after that closed. */
  inline?: boolean;
}

/** For composers with no chat yet, and recordings saved by an old version. */
export const HOME_VOICE_TARGET: PromptVoiceTarget = {
  draftScope: { kind: "new-thread" },
  label: "New thread",
};

/** Puts one recording's text where it belongs. */
export type VoiceDelivery = (
  text: string,
  how: {
    /** The user tapped send. */
    submit: boolean;
    /** Not the first try, so the user may be typing by now. */
    retry: boolean;
    /** The text this recording put in before: swap it out while the user hasn't changed it (#2896). */
    replace?: string;
    /** Aborted if the user cancels or discards it meanwhile. */
    signal: AbortSignal;
  },
) => void | Promise<void>;

/** A finished recording, and how its text gets to its chat. */
export interface VoiceRecording {
  /** When it was recorded. 0 for one saved by an old version. */
  id: number;
  file: File;
  seconds?: number;
  /** Its text from live voice, or null if any of it may be missing. */
  live?: Promise<string | null>;
  scope: PromptDraftScope;
  promptContext?: string;
  submit: boolean;
  /** Not worth keeping if the service never hears words in it. */
  dropIfEmpty?: () => boolean;
  deliver: VoiceDelivery;
}

export interface UnsentVoice extends VoiceRecording {
  /**
   * "transcribing": the first try, which its composer shows.
   * "kept": the backup's text landed but may be wrong, so the audio stays (#2896).
   */
  status: "transcribing" | "retrying" | "failed" | "kept";
  /** Why it failed, when trying again may not help. */
  reason?: string;
  keptText?: string;
  /** The open "Check your voice text" toast. Until it closes, the chat doesn't show the recording too. */
  toastId?: string;
  /** The chat's draft when recording stopped, to see if the user typed since. */
  draft?: PromptDraftState;
  retries: number;
  retryTimer?: ReturnType<typeof setTimeout>;
  /** A retry can fix it, so it also runs when the network comes back. */
  recoverable?: boolean;
  /** The try in flight. Aborted, it changes nothing when it ends. */
  request?: AbortController;
}

// --- Store ------------------------------------------------------------------

const recordings = new Map<number, UnsentVoice>();
const listeners = new Set<() => void>();
let shown: readonly UnsentVoice[] = [];

function update(id: number, next: UnsentVoice | null): void {
  if (next) recordings.set(id, next);
  else recordings.delete(id);
  shown = [...recordings.values()]
    .filter((voice) => voice.status !== "transcribing" && !voice.toastId)
    .sort((left, right) => left.id - right.id);
  for (const listener of listeners) listener();
}

function change(id: number, changes: Partial<UnsentVoice>): void {
  const current = recordings.get(id);
  if (current) update(id, { ...current, ...changes });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

type VoiceChat = PromptDraftScope | { kind: "thread"; threadId: string };

const chatKey = (chat: VoiceChat): string =>
  chat.kind === "thread"
    ? chat.threadId
    : getPromptDraftAccessor(chat).storageKey;

/** The unsent voice messages of one chat, oldest first. */
export function useUnsentVoice(chat: VoiceChat): readonly UnsentVoice[] {
  const all = useSyncExternalStore(subscribe, () => shown);
  const key = chatKey(chat);
  return useMemo(
    () => all.filter(({ scope }) => chatKey(scope) === key),
    [all, key],
  );
}

/** True when a voice message in this thread waits for the user, for the thread's row in the list. */
export function useHasFailedVoice(threadId: string): boolean {
  return useSyncExternalStore(subscribe, () =>
    shown.some(
      ({ scope, status }) =>
        status === "failed" && chatKey(scope) === threadId,
    ),
  );
}

// --- Drafts -----------------------------------------------------------------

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

/** Swaps out the text a recording put in before, else adds the text at the end, the way it would have been typed. */
export function putVoiceText(
  scope: PromptDraftScope,
  text: string,
  replace?: string,
): void {
  if (replace !== undefined && replaceInDraft(scope, replace, text)) return;
  const draft = getPromptDraftAccessor(scope);
  const current = draft.getCurrent();
  const separator = current.text === "" || /\s$/.test(current.text) ? "" : " ";
  draft.setDraft({ ...current, text: current.text + separator + text });
}

/** Puts the text in a chat the user isn't looking at, sends it if asked, then says honestly where it ended up. */
export async function saveVoiceText(
  target: PromptVoiceTarget,
  text: string,
  { submit, replace }: { submit: boolean; replace?: string },
): Promise<void> {
  const description = target.label ? { description: target.label } : {};
  if (target.aside !== undefined) {
    if (!getPromptDraftAccessor(target.draftScope).setTextAside(target.aside, text, replace))
      throw new Error(NO_SPACE);
    appToast.message("Voice text saved", description);
    return;
  }
  putVoiceText(target.draftScope, text, replace);
  const sent =
    submit && target.send ? await target.send().catch(() => false) : false;
  if (sent) appToast.success("Voice message sent", description);
  else appToast.message("Voice text saved to draft", description);
}

// --- Transcribing -----------------------------------------------------------

/** Transcribes a finished recording. Resolves once its text landed, or its chat shows it as unsent. */
export function transcribeVoice(recording: VoiceRecording): Promise<void> {
  update(recording.id, {
    ...recording,
    draft: getPromptDraftAccessor(recording.scope).getCurrent(),
    status: "transcribing",
    retries: 0,
  });
  return attempt(recording.id);
}

/** Stops transcribing, and leaves the recording in its chat until the user tries again. */
export function holdVoice(recording: VoiceRecording, reason?: string): void {
  recordings.get(recording.id)?.request?.abort();
  releaseVoiceRecording(recording.id);
  update(recording.id, {
    ...recording,
    submit: false,
    status: "failed",
    reason,
    retries: 0,
  });
}

// One text lands at a time, so two sends in one chat can't read the same draft.
let landing: Promise<unknown> = Promise.resolve();

async function attempt(id: number): Promise<void> {
  const current = recordings.get(id);
  if (!current || current.request) return;
  clearTimeout(current.retryTimer);
  const request = new AbortController();
  const { signal } = request;
  const isFirst = current.status === "transcribing";
  markVoiceRecordingActive(id);
  change(id, {
    request,
    status: isFirst ? "transcribing" : "retrying",
    reason: undefined,
    toastId: undefined,
  });
  // The server already has a result for kept audio, so a redo needs a fresh ID.
  const clientId =
    id <= 0
      ? undefined
      : current.keptText === undefined
        ? String(id)
        : `${id}-${Date.now()}`;
  try {
    const liveText = isFirst ? await current.live : null;
    const result = liveText
      ? { text: liveText, source: "primary" as const }
      : await retryTransient(
          () =>
            transcribeVoiceInput(
              current.file,
              current.promptContext,
              signal,
              clientId,
            ),
          // The composer waits for the first try, so that one rides out a network blip by itself.
          isFirst ? 3 : 1,
        );
    const turn = landing.then(() => land(current, result, !isFirst, signal));
    landing = Promise.race([
      turn,
      new Promise((resolve) => setTimeout(resolve, LANDING_WAIT_MS)),
    ]).catch(() => {});
    await turn;
  } catch (error) {
    if (!signal.aborted) fail(id, error);
  }
}

/** Puts the text in its chat and lets go of the audio, unless it's backup text that may be wrong (#2896). */
async function land(
  recording: UnsentVoice,
  {
    text: raw,
    source,
    warn,
  }: Awaited<ReturnType<typeof transcribeVoiceInput>>,
  retry: boolean,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return;
  const { draft, id, keptText, scope } = recording;
  const text = raw.replace(/\s+/g, " ").trim();
  if (text === "") {
    throw new Error("Voice transcription returned an empty result.");
  }
  await recording.deliver(text, {
    // Typed something since? The text still goes in, but a half-written message is never sent.
    submit:
      recording.submit &&
      draft !== undefined &&
      arePromptDraftStatesEqual(
        draft,
        getPromptDraftAccessor(scope).getCurrent(),
      ),
    retry,
    replace: keptText,
    signal,
  });
  if (signal.aborted) return;
  if (source === "primary" || (keptText === undefined && warn !== true)) {
    discardVoice(id);
    return;
  }
  releaseVoiceRecording(id);
  // A reload must still redo it and swap its text.
  void markVoiceRecordingKept(id, text);
  // A fresh ID each time: Sonner's exit timer would remove a reused one.
  const toastId = `voice-recording-${id}-${Date.now()}`;
  const onClose = () => {
    if (recordings.get(id)?.toastId === toastId) {
      change(id, { toastId: undefined });
    }
  };
  change(id, {
    submit: false,
    status: "kept",
    keptText: text,
    toastId,
    recoverable: undefined,
    request: undefined,
  });
  // Only Retry shows here. Once closed, the recording waits in its chat, which has Download and Discard.
  appToast.warning("Check your voice text", {
    id: toastId,
    description: "A backup model wrote this one",
    cardIcon: "Mic",
    className: "room-toast-above-composer",
    duration: Infinity,
    action: { label: "Retry", onClick: () => retryVoice(id) },
    onClose,
    onDismiss: onClose,
  });
}

function fail(id: number, error: unknown): void {
  const current = recordings.get(id);
  if (!current) return;
  const recoverable = isRecoverable(error);
  const delay = recoverable ? RETRY_DELAYS_MS[current.retries] : undefined;
  if (delay !== undefined) {
    // It stays marked active, so an app update can't reload the page between tries.
    change(id, {
      request: undefined,
      status: "retrying",
      recoverable,
      retries: current.retries + 1,
      retryTimer: setTimeout(() => void attempt(id), delay),
    });
    return;
  }
  if (
    current.dropIfEmpty?.() &&
    current.keptText === undefined &&
    (error as { code?: unknown } | null)?.code === "empty_transcript"
  )
    return discardVoice(id);
  releaseVoiceRecording(id);
  change(id, {
    request: undefined,
    status: current.keptText === undefined ? "failed" : "kept",
    recoverable,
    reason: recoverable ? undefined : voiceErrorMessage(error),
  });
}

/** The network, the relay or the service was down. The server marks what a retry can't fix, like a plan limit. */
function isRecoverable(error: unknown): boolean {
  if (error instanceof TypeError || error instanceof DOMException) return true;
  const { body, code, status } = (error ?? {}) as {
    body?: { retryable?: unknown } | null;
    code?: string;
    status?: number;
  };
  if (typeof body?.retryable === "boolean") return body.retryable;
  // The server restarted and lost the job: a new upload starts another.
  if (code === "voice_job_not_found") return true;
  return (
    status !== undefined &&
    status >= 500 &&
    !PERMANENT_ERROR_CODES.has(code ?? "")
  );
}

export function voiceErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : "";
  const message = raw.replace(/\s+/g, " ").trim();
  const html = message.search(HTML_DOCUMENT_PATTERN);
  return (
    (html >= 0 ? message.slice(0, html) : message)
      .replace(/^HTTP\s+\d{3}:\s*/i, "")
      .trim() || "Voice input failed"
  );
}

// --- What the user can do ---------------------------------------------------

export function retryVoice(id: number): void {
  change(id, { retries: 0 });
  void attempt(id);
}

export function downloadVoice(id: number): void {
  const recording = recordings.get(id);
  if (recording) downloadVoiceRecording(recording.file, id);
}

/** Deletes the recording for good. */
export function discardVoice(id: number): void {
  const current = recordings.get(id);
  current?.request?.abort();
  clearTimeout(current?.retryTimer);
  if (current?.toastId) appToast.dismiss(current.toastId);
  releaseVoiceRecording(id);
  void deleteVoiceRecording(id);
  update(id, null);
}

/** Once per app: brings back recordings saved before a reload, and retries when the network comes back. */
export function useUnsentVoiceRecovery(): void {
  useEffect(() => {
    void loadVoiceRecordings((id) => !recordings.has(id)).then((saved) => {
      for (const { meta, missingStart, ...recording } of saved) {
        if (recordings.has(recording.id)) continue;
        const target: PromptVoiceTarget = meta?.draftScope
          ? { ...meta, draftScope: meta.draftScope }
          : HOME_VOICE_TARGET;
        update(recording.id, {
          ...recording,
          scope: target.draftScope,
          submit: false,
          deliver: (text, how) => saveVoiceText(target, text, how),
          status: recording.keptText === undefined ? "failed" : "kept",
          reason: missingStart
            ? "Its start wasn't saved, so it likely can't be played or transcribed."
            : undefined,
          retries: 0,
        });
      }
    });
    const retryRecoverable = () => {
      for (const { id, recoverable } of recordings.values()) {
        if (recoverable) retryVoice(id);
      }
    };
    window.addEventListener("online", retryRecoverable);
    return () => window.removeEventListener("online", retryRecoverable);
  }, []);
}
