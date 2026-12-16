import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { appToast, type AppToastOptions } from "@/components/ui/app-toast";
import {
  getPromptDraftAccessor,
  type PromptDraftScope,
} from "@/hooks/usePromptDraftStorage";
import { transcribeVoiceInput } from "@/lib/api";
import {
  buildAudioInputConstraints,
  useAudioInputDevicePreferenceValue,
} from "@/lib/audio-input-device-preference";
import {
  isDocumentVisible,
  subscribeToDocumentVisibility,
} from "@/lib/document-visibility";
import {
  readVoiceSupportEnvironment,
  resolveVoiceSupport,
  voiceUnsupportedMessage,
  type VoiceUnsupportedReason,
} from "./voice-input-support";
import { useLatestRef } from "./useLatestRef";
import { retryTransient } from "@/lib/retry-transient";
import {
  createRecordingFile,
  deleteVoiceRecording,
  downloadVoiceRecording,
  loadVoiceRecording,
  loadVoiceRecordings,
  markVoiceRecordingActive,
  markVoiceRecordingKept,
  releaseVoiceRecording,
  saveVoiceChunk,
  saveVoiceRecordingMeta,
  startVoiceRecording,
  type SavedVoiceRecording,
  type VoiceRecordingMeta,
} from "@/lib/voice-recording-backup";

// "starting": the mic is opening, which can take seconds (Bluetooth, Windows).
type VoiceInputState =
  | "idle"
  | "starting"
  | "recording"
  | "transcribing"
  | "error";

/**
 * Puts one recording's text where it belongs. `submit`: the user tapped send.
 * `shown`: this composer still shows the recording, so the text can go in at the cursor.
 * `replace`: the text this recording put in before; swap it out while the user hasn't changed it.
 */
type TranscriptDelivery = (
  transcript: string,
  how: { submit: boolean; shown: boolean; replace?: string },
) => void;

interface UseVoiceInputOptions {
  /**
   * Read when the user stops recording (or at start, if the composer lets go first)
   * and kept for that recording, so its text lands where it was recorded even after
   * the composer unmounts or switches threads.
   */
  onTranscript: TranscriptDelivery;
  onTranscribe: (args: {
    file: File;
    promptContext?: string;
    signal?: AbortSignal;
    clientId?: string;
    isShown?: () => boolean;
  }) => Promise<{ text: string; source?: "primary" | "backup"; warn?: true }>;
  getPromptContext?: () => string | undefined;
  recordingMeta?: VoiceRecordingMeta;
}

/** The recording this composer is capturing right now. */
interface ActiveRecording {
  recorder: MediaRecorder;
  deliver: TranscriptDelivery;
  transcribe: boolean;
  submit: boolean;
}

const MIN_RECORDING_DURATION_MS = 1_000;
const CHUNK_TIMESLICE_MS = 2_000;
// How long an errored, already inactive recorder gets to send its last chunk and stop (#4478).
const RECORDER_ERROR_STOP_WAIT_MS = 1_000;
const RECORDING_BITS_PER_SECOND = 24_000;
// The server and website transcribe at most 25 MiB; the spare MiB covers the last chunk and upload overhead (#3708).
const MAX_RECORDING_BYTES = 24 * 1024 * 1024;

const HTML_DOCUMENT_PATTERN = /<!doctype html|<html[\s>]/i;

const offeredRecordingIds = new Set<number>();
// Recordings with a live Retry. Retry sends to their own thread, so a new composer must not re-offer them.
const retryRecordingIds = new Set<number>();
const recordingToastId = (id: number, generation = toastGenerations.get(id) ?? 1) =>
  generation <= 1
    ? `voice-recording-backup-${id}`
    : `voice-recording-backup-${id}-${generation}`;
// The audio behind each live toast. Toasts keep their callbacks after closing, so they hold only the ID.
const savedAudio = new Map<number, File>();
// Recordings kept after backup text, with the text each last put in. Only a main-service result or Discard ends them (#2896).
const keptText = new Map<number, string>();
// Recovered recordings whose first chunk (the audio header) was never saved, so they likely can't be decoded (#2444).
const missingStartIds = new Set<number>();
// The recovery read in flight. App-level recovery and composers that mount together share it.
let recovery: Promise<SavedVoiceRecording[]> | null = null;
// Where each recording started, so recovery after a reload still lands in its draft.
const savedMeta = new Map<number, VoiceRecordingMeta>();
// Recordings currently waiting in a recovery toast; closing that toast without acting surfaces the inline bar.
const unsettledIds = new Set<number>();
// Per-recording toast generation so a dismissed toast's delayed onDismiss never clears a newer toast's audio.
const toastGenerations = new Map<number, number>();

export interface DismissedVoiceRecording {
  id: number;
  missingStart: boolean;
  label?: string;
}

const dismissedRecordings = new Map<number, DismissedVoiceRecording>();
let dismissedSnapshot: readonly DismissedVoiceRecording[] = [];
const dismissedListeners = new Set<() => void>();

function emitDismissedRecordings(): void {
  dismissedSnapshot = [...dismissedRecordings.values()];
  for (const listener of dismissedListeners) listener();
}

function addDismissedRecording(id: number): void {
  const next: DismissedVoiceRecording = {
    id,
    missingStart: missingStartIds.has(id),
    ...(savedMeta.get(id)?.label ? { label: savedMeta.get(id)!.label } : {}),
  };
  dismissedRecordings.set(id, next);
  emitDismissedRecordings();
}

function removeDismissedRecording(id: number): void {
  if (!dismissedRecordings.delete(id)) return;
  emitDismissedRecordings();
}

function subscribeDismissedRecordings(listener: () => void): () => void {
  dismissedListeners.add(listener);
  return () => {
    dismissedListeners.delete(listener);
  };
}

function forgetRecording(id: number): void {
  toastGenerations.delete(id);
  unsettledIds.delete(id);
  removeDismissedRecording(id);
  retryRecordingIds.delete(id);
  keptText.delete(id);
  savedAudio.delete(id);
  savedMeta.delete(id);
  missingStartIds.delete(id);
  void deleteVoiceRecording(id);
}

// Closing a toast with X or a swipe lets go of its audio; IndexedDB keeps it and the inline bar keeps it reachable.
const releaseSavedAudio = (id: number, generation: number) => () => {
  if (toastGenerations.get(id) !== generation) return;
  savedAudio.delete(id);
  if (unsettledIds.has(id)) addDismissedRecording(id);
};

async function resolveSavedFile(id: number): Promise<File | null> {
  const live = savedAudio.get(id);
  if (live) return live;
  const loaded = await loadVoiceRecording(id);
  if (!loaded) return null;
  if (loaded.missingStart) missingStartIds.add(id);
  if (loaded.keptText !== undefined && !keptText.has(id)) {
    keptText.set(id, loaded.keptText);
  }
  if (loaded.meta && !savedMeta.has(id)) savedMeta.set(id, loaded.meta);
  return loaded.file;
}

function appendTextToScope(scope: PromptDraftScope, text: string): void {
  const draft = getPromptDraftAccessor(scope);
  const current = draft.getCurrent();
  const separator = current.text === "" || /\s$/.test(current.text) ? "" : " ";
  draft.setDraft({ ...current, text: current.text + separator + text });
}

function copyTranscriptAction(text: string): AppToastOptions["action"] | undefined {
  if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
    return undefined;
  }
  return {
    label: "Copy",
    onClick: () => {
      void navigator.clipboard.writeText(text).catch(() => {});
    },
  };
}

function loadWantedVoiceRecordings(): Promise<SavedVoiceRecording[]> {
  recovery ??= loadVoiceRecordings(
    (id) =>
      !retryRecordingIds.has(id) &&
      (!offeredRecordingIds.has(id) ||
        (!savedAudio.has(id) && appToast.isOpen(recordingToastId(id)))),
  ).finally(() => {
    recovery = null;
  });
  return recovery;
}

async function transcribeRecordingGlobally(id: number): Promise<void> {
  const file = await resolveSavedFile(id);
  if (!file) return;
  markVoiceRecordingActive(id);
  unsettledIds.delete(id);
  removeDismissedRecording(id);
  savedAudio.set(id, file);
  const kept = keptText.has(id);
  const clientId = id <= 0 ? undefined : kept ? `${id}-${Date.now()}` : String(id);
  try {
    const transcription = await retryTransient(() =>
      transcribeVoiceInput(file, undefined, undefined, clientId),
    );
    const normalized = normalizeTranscript(transcription.text);
    if (normalized.length === 0) {
      throw new Error("Voice transcription returned an empty result.");
    }
    const meta = savedMeta.get(id);
    if (meta?.draftScope) {
      appendTextToScope(meta.draftScope, normalized);
    }
    if (
      transcription.source === "primary" ||
      (!kept && transcription.warn !== true)
    ) {
      forgetRecording(id);
    } else {
      keptText.set(id, normalized);
      void markVoiceRecordingKept(id, normalized);
      unsettledIds.add(id);
    }
    const copyAction = copyTranscriptAction(normalized);
    appToast.success(
      meta?.draftScope ? "Voice text saved to draft" : "Voice recording transcribed",
      {
        ...(meta?.label ? { description: meta.label } : {}),
        ...(copyAction ? { action: copyAction } : {}),
        duration: 10_000,
      },
    );
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") return;
    savedAudio.set(id, file);
    offeredRecordingIds.add(id);
    retryRecordingIds.add(id);
    unsettledIds.add(id);
    removeDismissedRecording(id);
    appToast.error("Voice input failed", {
      description: resolveRecordingErrorMessage(error),
      duration: Infinity,
      ...recoveryToast(id, () => void transcribeRecordingGlobally(id)),
    });
  } finally {
    releaseVoiceRecording(id);
  }
}

function showUnsentRecordingNotice(
  id: number,
  onTranscribe: () => void,
): void {
  offeredRecordingIds.add(id);
  retryRecordingIds.delete(id);
  unsettledIds.add(id);
  removeDismissedRecording(id);
  appToast.warning("Voice recording saved on this device", {
    description: missingStartIds.has(id)
      ? `Recorded ${new Date(id).toLocaleString()}, but its start was not saved, so it likely can't be played or transcribed.`
      : id > 0
        ? `Recorded ${new Date(id).toLocaleString()}.`
        : "Your last recording.",
    duration: Infinity,
    ...recoveryToast(id, onTranscribe, "Transcribe"),
  });
}

function recoverUnsentVoiceRecordings(onOffer: (id: number) => void): void {
  void loadWantedVoiceRecordings().then((saved) => {
    for (const { id, file, keptText: text, missingStart, meta } of saved) {
      if (retryRecordingIds.has(id)) continue;
      const toastId = recordingToastId(id);
      if (offeredRecordingIds.has(id) && !appToast.isOpen(toastId)) continue;
      savedAudio.set(id, file);
      if (missingStart) missingStartIds.add(id);
      if (text !== undefined && !keptText.has(id)) keptText.set(id, text);
      if (meta && !savedMeta.has(id)) savedMeta.set(id, meta);
      onOffer(id);
    }
  });
}

/** Offers saved IndexedDB voice recordings at app level, even when no composer is mounted (e.g. offline Local thread). */
export function useGlobalVoiceRecordingRecovery(): void {
  useEffect(() => {
    recoverUnsentVoiceRecordings((id) =>
      showUnsentRecordingNotice(id, () => void transcribeRecordingGlobally(id)),
    );
  }, []);
}

export function useDismissedVoiceRecordings() {
  const recordings = useSyncExternalStore(
    subscribeDismissedRecordings,
    () => dismissedSnapshot,
    () => dismissedSnapshot,
  );
  const transcribe = useCallback((id: number) => {
    void transcribeRecordingGlobally(id);
  }, []);
  const download = useCallback((id: number) => {
    void resolveSavedFile(id).then((file) => {
      if (file) downloadVoiceRecording(file, id);
    });
  }, []);
  const discard = useCallback((id: number) => {
    forgetRecording(id);
  }, []);
  return { recordings, transcribe, download, discard };
}

function downloadSavedRecording(
  event: { preventDefault: () => void },
  id: number,
) {
  event.preventDefault();
  const live = savedAudio.get(id);
  if (live) {
    downloadVoiceRecording(live, id);
    return;
  }
  void resolveSavedFile(id).then((file) => {
    if (file) downloadVoiceRecording(file, id);
  });
}

interface TranscriptionAttempt {
  submit: boolean;
  promptContext?: string;
}

type TranscribeRecording = (
  id: number,
  file: File,
  deliver: TranscriptDelivery,
  attempt: TranscriptionAttempt,
) => Promise<void>;

/** Runs again from the saved audio (falling back to IndexedDB if memory was released). Built out here so the closure can't capture a transcription's audio. */
function retryFromSaved(
  transcribe: TranscribeRecording,
  id: number,
  deliver: TranscriptDelivery,
  attempt: TranscriptionAttempt,
): () => void {
  return () => {
    const live = savedAudio.get(id);
    if (live) {
      void transcribe(id, live, deliver, attempt);
      return;
    }
    void resolveSavedFile(id).then((file) => {
      if (file) void transcribe(id, file, deliver, attempt);
    });
  };
}

/** Primary action (Retry or Transcribe), Download, and Discard for a saved recording. Only Discard deletes it. */
function recoveryToast(
  id: number,
  onAction: () => void,
  actionLabel = "Retry",
): AppToastOptions {
  // An open toast updates in place; a dismissed one gets a fresh ID, since Sonner's exit timer would remove a reused one.
  const existing = toastGenerations.get(id);
  const generation =
    existing !== undefined && appToast.isOpen(recordingToastId(id, existing))
      ? existing
      : (existing ?? 0) + 1;
  toastGenerations.set(id, generation);
  const release = releaseSavedAudio(id, generation);
  return {
    id: recordingToastId(id, generation),
    action: { label: actionLabel, onClick: onAction },
    extraActions: [
      {
        label: "Download",
        onClick: (event) => downloadSavedRecording(event, id),
      },
    ],
    cancel: { label: "Discard", onClick: () => forgetRecording(id) },
    onClose: release,
    onDismiss: release,
  };
}

function normalizeTranscript(rawText: string): string {
  return rawText.replace(/\s+/g, " ").trim();
}

function sanitizeErrorMessage(raw: string): string | null {
  let normalized = raw.replace(/\s+/g, " ").trim();
  if (normalized.length === 0) {
    return null;
  }

  const htmlDocumentMatch = normalized.search(HTML_DOCUMENT_PATTERN);
  if (htmlDocumentMatch >= 0) {
    normalized = normalized.slice(0, htmlDocumentMatch).trim();
  }
  if (normalized.length === 0) {
    return null;
  }

  normalized = normalized.replace(/^HTTP\s+\d{3}:\s*/i, "").trim();
  if (normalized.length === 0) {
    return null;
  }

  return normalized;
}

function resolveRecordingErrorMessage(
  error: unknown,
  hasPreferredAudioInput = false,
): string {
  if (error instanceof DOMException) {
    switch (error.name) {
      case "NotAllowedError":
      case "SecurityError":
        return "Microphone permission denied";
      case "NotFoundError":
      case "DevicesNotFoundError":
        return hasPreferredAudioInput
          ? "Selected microphone was not found"
          : "No microphone was found";
      case "NotReadableError":
      case "TrackStartError":
        return "Microphone is already in use";
      case "AbortError":
        return "Voice capture was aborted";
      default:
        return "Failed to start voice recording";
    }
  }
  if (error instanceof Error && error.message.trim().length > 0) {
    const message = sanitizeErrorMessage(error.message);
    if (message) {
      return message;
    }
  }
  return "Voice input failed";
}

function resolvePreferredAudioMimeType(): string | null {
  if (typeof MediaRecorder === "undefined") return null;
  const candidates = ["audio/webm", "audio/mp4", "audio/ogg"];
  for (const candidate of candidates) {
    if (MediaRecorder.isTypeSupported(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function useVoiceInput(options: UseVoiceInputOptions) {
  const preferredAudioInputDeviceId = useAudioInputDevicePreferenceValue();
  const streamRef = useRef<MediaStream | null>(null);
  const recordingRef = useRef<ActiveRecording | null>(null);
  const transcriptionRef = useRef<{
    id: number;
    file: File;
    abort: AbortController;
  } | null>(null);
  // The recording whose progress this composer shows. Detaching clears it; the recording itself keeps going.
  const shownIdRef = useRef<number | null>(null);
  // The mic open in flight. Detach and Cancel clear it, so a mic that opens after that is closed again.
  const openingRef = useRef<object | null>(null);
  const wakeLockSentinelRef = useRef<WakeLockSentinel | null>(null);
  const wakeLockRequestRef = useRef<Promise<void> | null>(null);
  const shouldHoldWakeLockRef = useRef(false);

  const [state, setState] = useState<VoiceInputState>("idle");
  const [isSupported, setIsSupported] = useState(false);
  const [unsupportedReason, setUnsupportedReason] =
    useState<VoiceUnsupportedReason | null>("unsupported-browser");
  const [stream, setStream] = useState<MediaStream | null>(null);

  const showError = useCallback(
    (
      message: string,
      recordingId?: number,
      retry?: () => void,
      actionLabel = "Retry",
    ) => {
      // A recording that finishes in the background must not flag the composer the user moved to.
      if (recordingId === undefined || shownIdRef.current === recordingId) {
        setState("error");
      }
      if (retry && recordingId !== undefined) {
        unsettledIds.add(recordingId);
        removeDismissedRecording(recordingId);
      }
      appToast.error("Voice input failed", {
        description: message,
        ...(retry && recordingId !== undefined
          ? {
              ...recoveryToast(recordingId, retry, actionLabel),
              duration: Infinity,
            }
          : {}),
      });
    },
    [],
  );

  const transcribe = useCallback(
    async function transcribeRecording(
      recordingId: number,
      file: File,
      deliver: TranscriptDelivery,
      attempt: TranscriptionAttempt,
    ): Promise<void> {
      const isShown = () => shownIdRef.current === recordingId;
      unsettledIds.delete(recordingId);
      removeDismissedRecording(recordingId);
      savedAudio.set(recordingId, file);
      const replace = keptText.get(recordingId);
      const kept = replace !== undefined;
      // Kept audio already has a backup result on the server, so each run gets a fresh ID; automatic re-uploads reuse it.
      const clientId =
        recordingId <= 0
          ? undefined
          : kept
            ? `${recordingId}-${Date.now()}`
            : String(recordingId);
      const settle = (next: VoiceInputState) => {
        if (isShown()) setState(next);
      };
      const abortController = new AbortController();
      markVoiceRecordingActive(recordingId);
      if (isShown()) {
        transcriptionRef.current = {
          id: recordingId,
          file,
          abort: abortController,
        };
      }
      settle("transcribing");
      try {
        const transcription = await retryTransient(() =>
          options.onTranscribe({
            file,
            promptContext: attempt.promptContext,
            signal: abortController.signal,
            isShown,
            ...(clientId ? { clientId } : {}),
          }),
        );
        const normalized = normalizeTranscript(transcription.text);
        if (normalized.length === 0) {
          throw new Error("Voice transcription returned an empty result.");
        }
        deliver(normalized, {
          submit: attempt.submit,
          shown: isShown(),
          ...(kept ? { replace } : {}),
        });
        if (
          transcription.source === "primary" ||
          (!kept && transcription.warn !== true)
        ) {
          forgetRecording(recordingId);
        } else {
          // The backup can return fluent but wrong text: keep the audio until Discard or a main-service redo (#2896).
          // Its Retry lets the user check the text before sending.
          keptText.set(recordingId, normalized);
          // In case the clicked toast's dismissal let go of the audio.
          savedAudio.set(recordingId, file);
          // A reload must still run it fresh and swap its text.
          void markVoiceRecordingKept(recordingId, normalized);
          offeredRecordingIds.add(recordingId);
          retryRecordingIds.add(recordingId);
          unsettledIds.add(recordingId);
          removeDismissedRecording(recordingId);
          appToast.warning("Check the voice text", {
            description:
              "The main transcription failed, so a backup wrote it. If it looks wrong, Retry or Download the audio.",
            duration: Infinity,
            ...recoveryToast(
              recordingId,
              retryFromSaved(transcribeRecording, recordingId, deliver, {
                ...attempt,
                submit: false,
              }),
            ),
          });
        }
        settle("idle");
      } catch (error) {
        // Cancel already gave its toast the audio; closing that toast must free it for good.
        if (error instanceof DOMException && error.name === "AbortError") {
          settle("idle");
          return;
        }
        // The next toast offers this audio again, even if the clicked one's dismissal let go of it.
        savedAudio.set(recordingId, file);
        offeredRecordingIds.add(recordingId);
        retryRecordingIds.add(recordingId);
        // Retry shows progress only if this composer still shows the recording.
        showError(
          resolveRecordingErrorMessage(error),
          recordingId,
          retryFromSaved(transcribeRecording, recordingId, deliver, attempt),
        );
      } finally {
        releaseVoiceRecording(recordingId);
        if (transcriptionRef.current?.abort === abortController) {
          transcriptionRef.current = null;
        }
      }
    },
    [options, showError],
  );
  const transcribeRef = useLatestRef(transcribe);
  const onTranscriptRef = useLatestRef(options.onTranscript);

  const showUnsentRecordingToast = useCallback(
    (id: number) => {
      showUnsentRecordingNotice(
        id,
        () => {
          const run = (file: File) => {
            // Show progress here only if this composer is free; otherwise transcribe in the background.
            if (
              !openingRef.current &&
              !recordingRef.current &&
              !transcriptionRef.current
            ) {
              shownIdRef.current = id;
            }
            void transcribeRef.current(
              id,
              file,
              (text, how) => onTranscriptRef.current(text, how),
              { submit: false },
            );
          };
          const live = savedAudio.get(id);
          if (live) {
            run(live);
            return;
          }
          void resolveSavedFile(id).then((file) => {
            if (file) run(file);
          });
        },
      );
    },
    [onTranscriptRef, transcribeRef],
  );

  useEffect(() => {
    // Open notices move to the newest composer, so Transcribe inserts there. Their audio is already in memory.
    for (const id of offeredRecordingIds) {
      if (
        !retryRecordingIds.has(id) &&
        savedAudio.has(id) &&
        appToast.isOpen(recordingToastId(id))
      ) {
        showUnsentRecordingToast(id);
      }
    }
    // Reads audio only for recordings not offered yet this session, never again on each mount (#3708).
    recoverUnsentVoiceRecordings(showUnsentRecordingToast);
  }, [showUnsentRecordingToast]);

  const stopMediaStream = useCallback((target: MediaStream | null) => {
    target?.getTracks().forEach((track) => track.stop());
    if (streamRef.current !== target) return;
    streamRef.current = null;
    setStream(null);
  }, []);

  const requestRecordingWakeLock = useCallback(() => {
    if (
      typeof window === "undefined" ||
      typeof navigator === "undefined" ||
      typeof document === "undefined" ||
      !("wakeLock" in navigator) ||
      window.isSecureContext === false ||
      document.visibilityState !== "visible"
    ) {
      return;
    }

    const wakeLock = navigator.wakeLock;
    if (!wakeLock) {
      return;
    }

    const currentSentinel = wakeLockSentinelRef.current;
    if (currentSentinel && !currentSentinel.released) {
      return;
    }
    if (wakeLockRequestRef.current) {
      return;
    }

    wakeLockRequestRef.current = wakeLock
      .request("screen")
      .then((sentinel) => {
        if (!shouldHoldWakeLockRef.current) {
          if (!sentinel.released) {
            void sentinel.release().catch(() => {});
          }
          return;
        }

        wakeLockSentinelRef.current = sentinel;
        sentinel.addEventListener("release", () => {
          if (wakeLockSentinelRef.current === sentinel) {
            wakeLockSentinelRef.current = null;
          }
        });
      })
      .catch(() => {})
      .finally(() => {
        wakeLockRequestRef.current = null;
      });
  }, []);

  const releaseRecordingWakeLock = useCallback(() => {
    shouldHoldWakeLockRef.current = false;

    const sentinel = wakeLockSentinelRef.current;
    wakeLockSentinelRef.current = null;
    if (!sentinel || sentinel.released) {
      return;
    }

    void sentinel.release().catch(() => {});
  }, []);

  /**
   * Lets go of the current recording without losing it: recording stops,
   * transcription keeps going, and the text still goes where it started.
   * Only the user's Cancel throws a recording away.
   */
  const detach = useCallback(() => {
    openingRef.current = null;
    shownIdRef.current = null;
    transcriptionRef.current = null;
    const recording = recordingRef.current;
    recordingRef.current = null;
    if (recording?.recorder.state === "recording") {
      try {
        recording.recorder.stop();
      } catch {}
    }
    releaseRecordingWakeLock();
    setState("idle");
  }, [releaseRecordingWakeLock]);

  useEffect(() => {
    const support = resolveVoiceSupport(readVoiceSupportEnvironment());
    setIsSupported(support.isSupported);
    setUnsupportedReason(support.reason);
  }, []);

  useEffect(() => detach, [detach]);

  useEffect(() => {
    return subscribeToDocumentVisibility(() => {
      if (isDocumentVisible() && shouldHoldWakeLockRef.current) {
        requestRecordingWakeLock();
      }
    });
  }, [requestRecordingWakeLock]);

  const start = useCallback(async () => {
    if (!isSupported) {
      showError(voiceUnsupportedMessage(unsupportedReason));
      return;
    }
    // A second click while the mic opens must not open another one.
    if (openingRef.current || (state !== "idle" && state !== "error")) {
      return;
    }

    const promptContext = options.getPromptContext?.();
    const opening = {};
    openingRef.current = opening;
    setState("starting");
    let mediaStream: MediaStream | null = null;
    let recordingId: number | null = null;
    try {
      mediaStream = await navigator.mediaDevices.getUserMedia(
        buildAudioInputConstraints(preferredAudioInputDeviceId),
      );
      const stream = mediaStream;
      if (openingRef.current !== opening) {
        stopMediaStream(stream);
        return;
      }
      streamRef.current = stream;
      setStream(stream);
      shouldHoldWakeLockRef.current = true;
      requestRecordingWakeLock();

      const preferredMimeType = resolvePreferredAudioMimeType();
      const recorder = new MediaRecorder(stream, {
        audioBitsPerSecond: RECORDING_BITS_PER_SECOND,
        ...(preferredMimeType ? { mimeType: preferredMimeType } : {}),
      });
      const id = startVoiceRecording();
      recordingId = id;
      if (options.recordingMeta) {
        savedMeta.set(id, options.recordingMeta);
        void saveVoiceRecordingMeta(id, options.recordingMeta);
      }
      const recording: ActiveRecording = {
        recorder,
        deliver: options.onTranscript,
        transcribe: true,
        submit: false,
      };
      recordingRef.current = recording;
      shownIdRef.current = id;
      const chunks: Blob[] = [];
      const startedAtMs = Date.now();
      let chunkSeq = 0;
      let recordedBytes = 0;
      let recorderErrored = false;
      let errorStopTimer: ReturnType<typeof setTimeout> | undefined;
      let stopped = false;

      recorder.onstart = () => {
        if (shownIdRef.current === id) setState("recording");
      };

      recorder.ondataavailable = (event: BlobEvent) => {
        if (event.data.size > 0) {
          chunks.push(event.data);
          void saveVoiceChunk(id, chunkSeq++, event.data);
          recordedBytes += event.data.size;
          // At the limit, stop as the Stop button does, so what was recorded still transcribes.
          if (
            recordedBytes >= MAX_RECORDING_BYTES &&
            recorder.state === "recording"
          ) {
            recording.deliver = onTranscriptRef.current;
            recorder.stop();
            appToast.warning("Voice recording stopped at the length limit", {
              description: "What you recorded is saved and being transcribed.",
            });
          }
        }
      };

      const handleStop = async () => {
        if (stopped) return;
        stopped = true;
        clearTimeout(errorStopTimer);
        if (shownIdRef.current === id) releaseRecordingWakeLock();
        stopMediaStream(stream);
        if (recordingRef.current === recording) recordingRef.current = null;
        const discardRecording = () => {
          void deleteVoiceRecording(id);
          releaseVoiceRecording(id);
        };

        if (!recording.transcribe) {
          discardRecording();
          if (shownIdRef.current === id) setState("idle");
          return;
        }
        if (recorderErrored) {
          if (chunks.length > 0) {
            const recordedMimeType =
              recorder.mimeType || preferredMimeType || "audio/webm";
            const audioFile = createRecordingFile(chunks, recordedMimeType);
            savedAudio.set(id, audioFile);
            offeredRecordingIds.add(id);
            retryRecordingIds.add(id);
            showError(
              "Voice recording was interrupted. Your partial audio was saved.",
              id,
              retryFromSaved(transcribe, id, recording.deliver, {
                submit: false,
                promptContext,
              }),
              "Transcribe",
            );
            releaseVoiceRecording(id);
          } else {
            showError("Voice recording failed", id);
            discardRecording();
          }
          return;
        }
        if (Date.now() - startedAtMs < MIN_RECORDING_DURATION_MS) {
          showError("Recording too short (minimum 1 second)", id);
          discardRecording();
          return;
        }
        if (chunks.length === 0) {
          showError("No audio was captured", id);
          discardRecording();
          return;
        }

        const recordedMimeType =
          recorder.mimeType || preferredMimeType || "audio/webm";
        const audioFile = createRecordingFile(chunks, recordedMimeType);
        await transcribe(id, audioFile, recording.deliver, {
          submit: recording.submit,
          promptContext,
        });
      };

      recorder.onerror = () => {
        recorderErrored = true;
        if (recorder.state === "recording") {
          try {
            recorder.stop();
            return;
          } catch {}
        }
        // Per spec the recorder is already inactive, and its last chunk and stop come next: finish on stop.
        if (!stopped) {
          errorStopTimer ??= setTimeout(
            () => void handleStop(),
            RECORDER_ERROR_STOP_WAIT_MS,
          );
        }
      };

      recorder.onstop = handleStop;

      recorder.start(CHUNK_TIMESLICE_MS);
    } catch (error) {
      if (openingRef.current !== opening) return;
      if (recordingId !== null) releaseVoiceRecording(recordingId);
      stopMediaStream(mediaStream);
      recordingRef.current = null;
      shownIdRef.current = null;
      releaseRecordingWakeLock();
      showError(
        resolveRecordingErrorMessage(
          error,
          preferredAudioInputDeviceId !== null,
        ),
      );
    } finally {
      if (openingRef.current === opening) openingRef.current = null;
    }
  }, [
    isSupported,
    onTranscriptRef,
    options,
    unsupportedReason,
    preferredAudioInputDeviceId,
    releaseRecordingWakeLock,
    requestRecordingWakeLock,
    showError,
    state,
    stopMediaStream,
    transcribe,
  ]);

  /** Stops recording and transcribes. `submit` sends the message once the text lands. */
  const stop = useCallback(
    (submit = false) => {
      const recording = recordingRef.current;
      if (state !== "recording" || recording?.recorder.state !== "recording") {
        return;
      }
      recording.submit = submit;
      // This render's settings: the thread may have finished loading since recording started.
      recording.deliver = onTranscriptRef.current;
      try {
        recording.recorder.stop();
      } catch (error) {
        showError(resolveRecordingErrorMessage(error));
      }
    },
    [onTranscriptRef, showError, state],
  );

  const cancel = useCallback(() => {
    if (state === "starting" || state === "recording") {
      const recording = recordingRef.current;
      if (state === "starting" && !recording) {
        // The mic is still opening: start() closes it once it opens.
        openingRef.current = null;
        setState("idle");
        return;
      }
      if (recording?.recorder.state === "recording") {
        recording.transcribe = false;
        try {
          recording.recorder.stop();
        } catch (error) {
          showError(resolveRecordingErrorMessage(error));
        }
      }
      return;
    }

    if (state === "transcribing") {
      const transcription = transcriptionRef.current;
      transcription?.abort.abort();
      transcriptionRef.current = null;
      shownIdRef.current = null;
      setState("idle");
      if (transcription) {
        // This toast owns the audio now, even if the clicked one's dismissal let go of it.
        savedAudio.set(transcription.id, transcription.file);
        showUnsentRecordingToast(transcription.id);
      }
    }
  }, [showError, showUnsentRecordingToast, state]);

  return {
    state,
    isSupported,
    unsupportedReason,
    stream,
    isRecording: state === "recording",
    isProcessing: state === "transcribing",
    isListening: state === "recording" || state === "transcribing",
    start,
    stop,
    cancel,
    detach,
  };
}
