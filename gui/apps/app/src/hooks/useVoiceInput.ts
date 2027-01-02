import { useCallback, useEffect, useRef, useState } from "react";
import { appToast } from "@/components/ui/app-toast";
import {
  buildAudioInputConstraints,
  useAudioInputDevicePreferenceValue,
} from "@/lib/settings/preferences";
import {
  isDocumentVisible,
  subscribeToDocumentVisibility,
} from "@/lib/shell/visibility";
import {
  startLiveVoice,
  type LiveText,
  type StopLiveVoice,
} from "@/lib/live-voice";
import {
  createRecordingFile,
  deleteVoiceRecording,
  releaseVoiceRecording,
  saveVoiceChunk,
  saveVoiceRecordingMeta,
  startVoiceRecording,
  VOICE_CHUNK_MS,
  type VoiceRecordingMeta,
} from "@/lib/voice-recording-backup";
import { useLatestRef } from "./useLatestRef";
import {
  HOME_VOICE_TARGET,
  holdVoice,
  transcribeVoice,
  voiceErrorMessage,
  type VoiceDelivery,
  type VoiceRecording,
} from "./useUnsentVoice";
import {
  readVoiceSupportEnvironment,
  resolveVoiceSupport,
  voiceUnsupportedMessage,
  type VoiceUnsupportedReason,
} from "./voice-input-support";

// "starting": the mic is opening, which can take seconds (Bluetooth, Windows).
type VoiceInputState =
  | "idle"
  | "starting"
  | "recording"
  | "transcribing"
  | "error";

/**
 * `isShown`: this composer still shows the recording, so its text can go straight in.
 * `finish`: closes its voice bar. The box ignores a submit while that is up, so this comes first.
 */
export type TranscriptDelivery = (
  transcript: string,
  how: Parameters<VoiceDelivery>[1] & {
    isShown: () => boolean;
    finish: () => void;
  },
) => void | Promise<void>;

interface UseVoiceInputOptions {
  /**
   * Read when the user stops recording (or at start, if the composer lets go first)
   * and kept for that recording, so its text lands where it was recorded even after
   * the composer unmounts or switches threads.
   */
  onTranscript: TranscriptDelivery;
  getPromptContext?: () => string | undefined;
  recordingMeta?: VoiceRecordingMeta;
  /** In seconds. A shorter recording is dropped if the service hears no words in it. */
  dropEmptyUnder?: number;
  /** Shows errors itself, instead of a toast in this window. */
  onError?: (message: string) => void;
}

/** The recording this composer is capturing right now. */
interface ActiveRecording {
  recorder: MediaRecorder;
  deliver: TranscriptDelivery;
  transcribe: boolean;
  submit: boolean;
}

const MIN_RECORDING_DURATION_MS = 1_000;
// How long an errored, already inactive recorder gets to send its last chunk and stop (#4478).
const RECORDER_ERROR_STOP_WAIT_MS = 1_000;
const RECORDING_BITS_PER_SECOND = 24_000;
// The server and website transcribe at most 25 MiB; the spare MiB covers the last chunk and upload overhead (#3708).
const MAX_RECORDING_BYTES = 24 * 1024 * 1024;

/** The recorder that has the mic, in any message box or row. A second one can mute it on iPhones. */
let micRecorder: MediaRecorder | null = null;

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
      case "OverconstrainedError":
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
  return voiceErrorMessage(error);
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
  // The recording this composer waits for right now.
  const transcribingRef = useRef<VoiceRecording | null>(null);
  // This composer's latest recording. Detaching clears it; the recording itself keeps going.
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
  const [liveText, setLiveText] = useState<LiveText | null>(null);

  const onTranscriptRef = useLatestRef(options.onTranscript);
  const onErrorRef = useLatestRef(options.onError);

  const showError = useCallback((message: string, recordingId?: number) => {
    // A recording that ends in the background must not flag the composer the user moved to.
    if (recordingId === undefined || shownIdRef.current === recordingId) {
      setState("error");
    }
    if (onErrorRef.current) onErrorRef.current(message);
    else appToast.error("Voice input failed", { description: message });
  }, [onErrorRef]);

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
    transcribingRef.current = null;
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
    if (micRecorder?.state === "recording") {
      onErrorRef.current?.("Cloudroom is already recording");
      return;
    }

    const promptContext = options.getPromptContext?.();
    const opening = {};
    openingRef.current = opening;
    setState("starting");
    setLiveText(null);
    let mediaStream: MediaStream | null = null;
    let recordingId: number | null = null;
    let stopLiveVoice: StopLiveVoice | null = null;
    try {
      const microphone = navigator.mediaDevices.getUserMedia(
        buildAudioInputConstraints(preferredAudioInputDeviceId),
      );
      let hasLiveWords = false;
      stopLiveVoice = startLiveVoice(microphone, promptContext, (text) => {
        hasLiveWords ||= /\S/.test(text.settled + text.changing);
        if (shownIdRef.current === recordingId) setLiveText(text);
      });
      mediaStream = await microphone;
      const stream = mediaStream;
      if (openingRef.current !== opening) {
        void stopLiveVoice?.();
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
      const { recordingMeta } = options;
      if (recordingMeta) void saveVoiceRecordingMeta(id, recordingMeta);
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
        const seconds = (Date.now() - startedAtMs) / 1_000;
        const live = stopLiveVoice?.(
          recording.transcribe ? seconds : undefined,
        );
        const discardRecording = () => {
          void deleteVoiceRecording(id);
          releaseVoiceRecording(id);
        };

        if (!recording.transcribe) {
          discardRecording();
          if (shownIdRef.current === id) setState("idle");
          return;
        }
        const problem = recorderErrored
          ? chunks.length === 0 && "Voice recording failed"
          : Date.now() - startedAtMs < MIN_RECORDING_DURATION_MS
            ? "Recording too short (minimum 1 second)"
            : chunks.length === 0 && "No audio was captured";
        if (problem) {
          showError(problem, id);
          discardRecording();
          return;
        }

        const isShown = () => shownIdRef.current === id;
        const finish = () => {
          if (transcribingRef.current !== finished) return;
          transcribingRef.current = null;
          setState("idle");
        };
        const finished: VoiceRecording = {
          id,
          file: createRecordingFile(
            chunks,
            recorder.mimeType || preferredMimeType || "audio/webm",
          ),
          seconds: Math.round(seconds),
          live,
          scope: recordingMeta?.draftScope ?? HOME_VOICE_TARGET.draftScope,
          promptContext,
          submit: recording.submit,
          // Live words can still come in after the recording stopped.
          dropIfEmpty: () =>
            !hasLiveWords && seconds < (options.dropEmptyUnder ?? 0),
          deliver: (text, how) =>
            recording.deliver(text, { ...how, isShown, finish }),
        };
        if (recorderErrored) {
          holdVoice(
            finished,
            "Voice recording was interrupted. Your partial audio was saved.",
          );
          if (isShown()) setState("idle");
          return;
        }
        if (isShown()) {
          transcribingRef.current = finished;
          setState("transcribing");
        }
        await transcribeVoice(finished);
        // If it failed, its chat shows it now, and this composer is free again.
        finish();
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

      recorder.start(VOICE_CHUNK_MS);
      micRecorder = recorder;
    } catch (error) {
      void stopLiveVoice?.();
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
    onErrorRef,
    onTranscriptRef,
    options,
    unsupportedReason,
    preferredAudioInputDeviceId,
    releaseRecordingWakeLock,
    requestRecordingWakeLock,
    showError,
    state,
    stopMediaStream,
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
      const transcribing = transcribingRef.current;
      transcribingRef.current = null;
      setState("idle");
      if (transcribing) holdVoice(transcribing);
    }
  }, [showError, state]);

  return {
    state,
    isSupported,
    unsupportedReason,
    stream,
    liveText,
    /** This composer's latest recording. */
    getRecordingId: () => shownIdRef.current,
    isRecording: state === "recording",
    isProcessing: state === "transcribing",
    isListening: state === "recording" || state === "transcribing",
    start,
    stop,
    cancel,
    detach,
  };
}
