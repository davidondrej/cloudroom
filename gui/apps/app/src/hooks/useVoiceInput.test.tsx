// @vitest-environment jsdom

import { emptyPromptDraftState } from "@cloudroom/client-core";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PromptBoxHandle } from "@/components/promptbox/PromptBoxInternal";
import { usePromptVoice } from "@/components/promptbox/usePromptVoice";
import { appToast } from "@/components/ui/app-toast";
import { transcribeVoiceInput } from "@/lib/api";
import { getPromptDraftAccessor } from "./usePromptDraftStorage";
import {
  deleteVoiceRecording,
  downloadVoiceRecording,
  loadVoiceRecordings,
  markVoiceRecordingKept,
  startVoiceRecording,
  type SavedVoiceRecording,
} from "@/lib/voice-recording-backup";
import {
  useDismissedVoiceRecordings,
  useGlobalVoiceRecordingRecovery,
  useVoiceInput,
} from "./useVoiceInput";

vi.mock("@/lib/api", () => ({
  transcribeVoiceInput: vi.fn(),
}));

vi.mock("@/components/ui/app-toast", () => ({
  appToast: {
    error: vi.fn(),
    message: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    isOpen: vi.fn(() => false),
  },
}));

vi.mock("@/lib/audio-input-device-preference", () => ({
  buildAudioInputConstraints: vi.fn(() => ({ audio: true })),
  useAudioInputDevicePreferenceValue: vi.fn(() => null),
}));

vi.mock("@/lib/voice-recording-backup", () => ({
  acquireVoiceRecording: vi.fn(),
  createRecordingFile: vi.fn(
    (chunks: BlobPart[], mimeType: string) =>
      new File(chunks, "recording.webm", { type: mimeType }),
  ),
  deleteVoiceRecording: vi.fn(async () => {}),
  downloadVoiceRecording: vi.fn(),
  isVoiceInputBusy: vi.fn(() => false),
  loadVoiceRecording: vi.fn(async () => null),
  loadVoiceRecordings: vi.fn(async () => []),
  markVoiceRecordingActive: vi.fn(),
  markVoiceRecordingKept: vi.fn(async () => {}),
  releaseVoiceRecording: vi.fn(),
  saveVoiceChunk: vi.fn(async () => {}),
  saveVoiceRecordingMeta: vi.fn(async () => {}),
  startVoiceRecording: vi.fn(() => 1_763_731_200_000),
}));

vi.mock("./voice-input-support", () => ({
  readVoiceSupportEnvironment: vi.fn(() => ({})),
  resolveVoiceSupport: vi.fn(() => ({ isSupported: true, reason: null })),
  voiceUnsupportedMessage: vi.fn(() => "Unsupported"),
}));

class FakeMediaRecorder {
  state: RecordingState = "inactive";
  mimeType = "audio/webm";
  onstart: (() => void) | null = null;
  ondataavailable: ((event: BlobEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  onstop: (() => void) | null = null;

  static isTypeSupported() {
    return true;
  }

  start() {
    this.state = "recording";
    this.onstart?.();
    this.ondataavailable?.({
      data: new Blob(["voice-bytes"], { type: "audio/webm" }),
    } as BlobEvent);
  }

  stop() {
    this.state = "inactive";
    this.onstop?.();
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-21T12:00:00Z"));
  vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: vi.fn(async () => ({
        getTracks: () => [{ stop: vi.fn() }],
      })),
    },
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("useVoiceInput", () => {
  it("preserves IndexedDB and shows Transcribe, Download, and Discard when cancelled while transcribing", async () => {
    vi.mocked(loadVoiceRecordings).mockResolvedValue([]);
    let capturedSignal: AbortSignal | undefined;
    let capturedClientId: string | undefined;
    const onTranscribe = vi.fn(
      ({ signal, clientId }: { signal?: AbortSignal; clientId?: string }) => {
        capturedSignal = signal;
        capturedClientId = clientId;
        return new Promise<{ text: string }>((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      },
    );

    const { result } = renderHook(() =>
      useVoiceInput({ onTranscript: vi.fn(), onTranscribe }),
    );

    await act(async () => {
      await result.current.start();
    });
    expect(result.current.state).toBe("recording");

    // Advance past the 1 s minimum recording duration, then stop to begin transcribing.
    vi.advanceTimersByTime(1_500);
    await act(async () => {
      result.current.stop();
      await Promise.resolve();
    });
    expect(result.current.state).toBe("transcribing");
    expect(capturedClientId).toBe("1763731200000");

    // Cancel while transcribing: aborts the request, keeps IndexedDB intact, and offers recovery actions.
    await act(async () => {
      result.current.cancel();
      await Promise.resolve();
    });

    expect(capturedSignal?.aborted).toBe(true);
    expect(result.current.state).toBe("idle");
    expect(deleteVoiceRecording).not.toHaveBeenCalled();

    expect(appToast.warning).toHaveBeenCalledWith(
      "Voice recording saved on this device",
      expect.objectContaining({
        duration: Infinity,
        action: expect.objectContaining({ label: "Transcribe" }),
        extraActions: [expect.objectContaining({ label: "Download" })],
        cancel: expect.objectContaining({ label: "Discard" }),
      }),
    );

    const toastOptions = vi.mocked(appToast.warning).mock.calls[0]?.[1];

    // Clicking Download keeps the toast open (preventDefault) and downloads the recording.
    const preventDefault = vi.fn();
    const download = () =>
      toastOptions?.extraActions?.[0]?.onClick({
        preventDefault,
      } as unknown as React.MouseEvent<HTMLButtonElement>);
    download();
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(downloadVoiceRecording).toHaveBeenCalledOnce();
    expect(deleteVoiceRecording).not.toHaveBeenCalled();

    // A swipe (or X) lets go of the in-memory audio but keeps IndexedDB, which a reload offers again.
    expect(toastOptions?.onClose).toBeDefined();
    toastOptions?.onDismiss?.({} as never);
    download();
    expect(downloadVoiceRecording).toHaveBeenCalledOnce();
    expect(deleteVoiceRecording).not.toHaveBeenCalled();

    // Only explicit Discard deletes the recording from IndexedDB.
    toastOptions?.cancel?.onClick({} as React.MouseEvent<HTMLButtonElement>);
    expect(deleteVoiceRecording).toHaveBeenCalledWith(1_763_731_200_000);
  });

  it("says a recovered recording whose start was not saved likely can't be transcribed, also after Transcribe then Cancel", async () => {
    vi.mocked(loadVoiceRecordings).mockResolvedValue([
      { id: 2_444, file: new File(["tail"], "recording.webm"), missingStart: true },
    ]);
    const onTranscribe = vi.fn(({ signal }: { signal?: AbortSignal }) =>
      new Promise<{ text: string }>((_resolve, reject) =>
        signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError"))),
      ),
    );
    const { result } = renderHook(() => useVoiceInput({ onTranscript: vi.fn(), onTranscribe }));
    await act(() => Promise.resolve());

    await act(async () => {
      vi.mocked(appToast.warning).mock.calls[0]?.[1]?.action?.onClick(
        {} as React.MouseEvent<HTMLButtonElement>,
      );
      await Promise.resolve();
    });
    expect(result.current.state).toBe("transcribing");
    await act(async () => result.current.cancel());

    const descriptions = vi.mocked(appToast.warning).mock.calls.map((call) => call[1]?.description);
    expect(descriptions).toEqual([expect.stringMatching(/start was not saved/), expect.stringMatching(/start was not saved/)]);
  });

  it("frees the audio for good when the cancel toast closes during an automatic upload retry", async () => {
    vi.mocked(startVoiceRecording).mockReturnValueOnce(7);
    // A network blip, then the re-upload sees the cancel.
    const onTranscribe = vi.fn(({ signal }: { signal?: AbortSignal }) =>
      Promise.reject(
        signal?.aborted
          ? new DOMException("Aborted", "AbortError")
          : new TypeError("Failed to fetch"),
      ),
    );
    const { result } = renderHook(() =>
      useVoiceInput({ onTranscript: vi.fn(), onTranscribe }),
    );
    await act(() => result.current.start());
    vi.advanceTimersByTime(1_500);
    await act(async () => {
      result.current.stop();
      await Promise.resolve();
    });
    act(() => result.current.cancel());
    const toast = vi.mocked(appToast.warning).mock.calls.at(-1)?.[1];
    toast?.onClose?.();
    await act(() => vi.runAllTimersAsync());

    expect(onTranscribe).toHaveBeenCalledTimes(2);
    toast?.extraActions?.[0]?.onClick({
      preventDefault: vi.fn(),
    } as unknown as React.MouseEvent<HTMLButtonElement>);
    expect(downloadVoiceRecording).not.toHaveBeenCalled();
    expect(deleteVoiceRecording).not.toHaveBeenCalled();
  });

  it.each(["closes", "moves to another thread"])(
    "sends a voice message to the thread it was recorded in when the composer %s mid-transcription",
    async (leave) => {
      const voice = renderThreadVoice();
      await recordAndSend(voice);
      expect(voice.result.current.state).toBe("transcribing");

      if (leave === "closes") {
        voice.unmount();
        voice.promptBoxRef.current = null;
      } else {
        voice.rerender({ threadId: "t2" });
        expect(voice.result.current.state).toBe("idle");
      }
      await act(async () => {
        voice.finish("ship it");
        await vi.runAllTimersAsync();
      });

      expect(originDraftText()).toBe("ship it");
      expect(voice.send).toHaveBeenCalledOnce();
      expect(appToast.success).toHaveBeenCalledWith("Voice message sent", {});
      expect(voice.promptBox.insertTextAtCursor).not.toHaveBeenCalled();
      expect(deleteVoiceRecording).toHaveBeenCalledWith(1_763_731_200_000);
    },
  );

  it("keeps a warned backup transcript's audio until the main service redoes it, with fresh Retries that never send and replace unchanged text", async () => {
    const voice = renderThreadVoice();
    await recordAndSend(voice);
    await act(async () => {
      voice.finish("backup text", { source: "backup", warn: true });
      await vi.runAllTimersAsync();
    });
    expect(voice.promptBox.submit).toHaveBeenCalledOnce();
    expect(deleteVoiceRecording).not.toHaveBeenCalled();
    const retry = async (text: string, result: VoiceResult) => {
      const [title, toast] =
        vi.mocked(appToast.warning).mock.calls.at(-1) ?? [];
      expect(title).toBe("Check the voice text");
      expect(toast?.duration).toBe(Infinity);
      await act(async () => {
        toast?.action?.onClick({} as React.MouseEvent<HTMLButtonElement>);
        // Even if the clicked toast's dismissal lets go of the audio, the next toast gets it back.
        toast?.onDismiss?.({} as never);
        await Promise.resolve();
      });
      await act(async () => {
        voice.finish(text, result);
        await vi.runAllTimersAsync();
      });
    };

    // Signed out of the main service by now: its unflagged backup text still keeps the audio.
    // The first text was sent, so this one is added.
    await retry("backup again", { source: "backup" });
    expect(originDraftText()).toBe("backup again");
    expect(deleteVoiceRecording).not.toHaveBeenCalled();
    // The user edited it, so the main service's text goes at the end, never over the cursor's selection.
    getPromptDraftAccessor(ORIGIN).setDraft({
      ...emptyPromptDraftState(),
      text: "backup again, edited",
    });
    await retry("main text", { source: "primary" });
    expect(originDraftText()).toBe("backup again, edited main text");
    const clientIds = vi
      .mocked(transcribeVoiceInput)
      .mock.calls.map((c) => c[3]);
    expect(clientIds[0]).toBe("1763731200000");
    expect(clientIds.slice(1)).toEqual([
      expect.stringMatching(/^1763731200000-\d+$/),
      expect.stringMatching(/^1763731200000-\d+$/),
    ]);
    expect(voice.promptBox.insertTextAtCursor).toHaveBeenCalledOnce();
    expect(voice.promptBox.submit).toHaveBeenCalledOnce();
    expect(deleteVoiceRecording).toHaveBeenCalledWith(1_763_731_200_000);
  });

  it("with no stored draft (a queued-message edit), Retry on kept audio adds at the editor's end", async () => {
    const voice = renderThreadVoice({ withDraft: false });
    await act(() => voice.result.current.start());
    vi.advanceTimersByTime(1_500);
    await act(async () => {
      voice.result.current.stop();
      await Promise.resolve();
    });
    await act(async () => {
      voice.finish("backup text", { source: "backup", warn: true });
      await vi.runAllTimersAsync();
    });
    const toast = vi.mocked(appToast.warning).mock.calls.at(-1)?.[1];
    await act(async () => {
      toast?.action?.onClick({} as React.MouseEvent<HTMLButtonElement>);
      await Promise.resolve();
    });
    await act(async () => {
      voice.finish("main text");
      await vi.runAllTimersAsync();
    });
    expect(voice.promptBox.insertTextAtCursor).toHaveBeenLastCalledWith(
      "main text",
      { atEnd: true },
    );
  });

  it("after a reload, Transcribe on kept audio runs fresh, swaps its old text, and still keeps the audio", async () => {
    vi.mocked(loadVoiceRecordings).mockResolvedValueOnce([
      { id: 42, file: new File(["x"], "r.webm"), keptText: "old text" },
    ]);
    const voice = renderThreadVoice();
    getPromptDraftAccessor(ORIGIN).setDraft({
      ...emptyPromptDraftState(),
      text: "old text",
    });
    await act(() => vi.runAllTimersAsync());
    const [title, toast] = vi.mocked(appToast.warning).mock.calls.at(-1) ?? [];
    expect(title).toBe("Voice recording saved on this device");
    await act(async () => {
      toast?.action?.onClick({} as React.MouseEvent<HTMLButtonElement>);
      await Promise.resolve();
    });
    await act(async () => {
      voice.finish("new text", { source: "backup" });
      await vi.runAllTimersAsync();
    });
    expect(vi.mocked(transcribeVoiceInput).mock.calls[0]?.[3]).toMatch(
      /^42-\d+$/,
    );
    expect(originDraftText()).toBe("new text");
    expect(deleteVoiceRecording).not.toHaveBeenCalled();
    expect(markVoiceRecordingKept).toHaveBeenCalledWith(42, "new text");
  });

  it("reads saved audio once: composers mounting together share the read, and remounts never re-read an offered recording", async () => {
    let finishLoad: (saved: SavedVoiceRecording[]) => void = () => {};
    vi.mocked(loadVoiceRecordings).mockImplementationOnce(
      () => new Promise((resolve) => (finishLoad = resolve)),
    );
    const mount = () =>
      renderHook(() =>
        useVoiceInput({ onTranscript: vi.fn(), onTranscribe: vi.fn() }),
      );
    mount();
    mount();
    await act(async () =>
      finishLoad([{ id: 3_708, file: new File(["x"], "r.webm") }]),
    );
    expect(loadVoiceRecordings).toHaveBeenCalledOnce();
    expect(appToast.warning).toHaveBeenCalledOnce();

    // Its notice is still open: a new composer takes it over from memory and asks to read only new recordings.
    vi.mocked(appToast.isOpen).mockImplementation(
      (id) => id === "voice-recording-backup-3708",
    );
    mount();
    expect(appToast.warning).toHaveBeenCalledTimes(2);
    const wanted = vi.mocked(loadVoiceRecordings).mock.calls[1]?.[0];
    expect(wanted?.(3_708)).toBe(false);
    expect(wanted?.(9_999)).toBe(true);
    // An open notice that let go of its audio reads it again; a closed one never does.
    vi.mocked(appToast.warning).mock.calls.at(-1)?.[1]?.onDismiss?.({} as never);
    expect(wanted?.(3_708)).toBe(true);
    vi.mocked(appToast.isOpen).mockImplementation(() => false);
    expect(wanted?.(3_708)).toBe(false);
  });

  it("app-level recovery and a composer offering the same recording share one open toast", async () => {
    const open = new Set<string | number>();
    vi.mocked(appToast.warning).mockImplementation((_title, options) => {
      if (options?.id !== undefined) open.add(options.id);
      return options?.id ?? "";
    });
    vi.mocked(appToast.isOpen).mockImplementation((id) => open.has(id));
    let finishLoad: (saved: SavedVoiceRecording[]) => void = () => {};
    vi.mocked(loadVoiceRecordings).mockImplementationOnce(
      () => new Promise((resolve) => (finishLoad = resolve)),
    );
    renderHook(() => useGlobalVoiceRecordingRecovery());
    renderHook(() =>
      useVoiceInput({ onTranscript: vi.fn(), onTranscribe: vi.fn() }),
    );
    await act(async () =>
      finishLoad([{ id: 5_150, file: new File(["x"], "r.webm") }]),
    );
    const ids = vi.mocked(appToast.warning).mock.calls.map((call) => call[1]?.id);
    expect(ids.length).toBeGreaterThan(0);
    expect(new Set(ids)).toEqual(new Set(["voice-recording-backup-5150"]));
  });

  it("finishes a recording in the background without touching the next thread's recording", async () => {
    vi.mocked(startVoiceRecording)
      .mockReturnValueOnce(1)
      .mockReturnValueOnce(2);
    const voice = renderThreadVoice();
    await recordAndSend(voice);
    voice.rerender({ threadId: "t2" });
    await act(() => voice.result.current.start());
    expect(voice.result.current.state).toBe("recording");

    await act(async () => {
      voice.finish("ship it");
      await vi.runAllTimersAsync();
    });

    expect(originDraftText()).toBe("ship it");
    expect(voice.send).toHaveBeenCalledOnce();
    expect(
      voice.promptBox.playVoiceCompletionTransition,
    ).not.toHaveBeenCalled();
    expect(voice.promptBox.insertTextAtCursor).not.toHaveBeenCalled();
    expect(voice.result.current.state).toBe("recording");
  });

  it("closes the mic if the user switches threads while it is opening", async () => {
    let openMic: (stream: MediaStream) => void = () => {};
    vi.mocked(navigator.mediaDevices.getUserMedia).mockImplementationOnce(
      () => new Promise((resolve) => (openMic = resolve)),
    );
    const stopTrack = vi.fn();
    const voice = renderThreadVoice();
    let starting: void | Promise<void> = undefined;
    act(() => {
      starting = voice.result.current.start();
    });
    voice.rerender({ threadId: "t2" });

    await act(async () => {
      openMic({
        getTracks: () => [{ stop: stopTrack }],
      } as unknown as MediaStream);
      await starting;
    });

    expect(stopTrack).toHaveBeenCalledOnce();
    expect(startVoiceRecording).not.toHaveBeenCalled();
    expect(voice.result.current.state).toBe("idle");
  });

  it("shows starting at once, ignores a double click, and Cancel closes the mic once it opens", async () => {
    let openMic: (stream: MediaStream) => void = () => {};
    vi.mocked(navigator.mediaDevices.getUserMedia).mockImplementationOnce(
      () => new Promise((resolve) => (openMic = resolve)),
    );
    const stopTrack = vi.fn();
    const { result } = renderHook(() =>
      useVoiceInput({ onTranscript: vi.fn(), onTranscribe: vi.fn() }),
    );
    let starting: Promise<void> | undefined;
    act(() => {
      starting = result.current.start();
      void result.current.start();
    });
    expect(result.current.state).toBe("starting");
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledOnce();

    act(() => result.current.cancel());
    expect(result.current.state).toBe("idle");
    await act(async () => {
      openMic({
        getTracks: () => [{ stop: stopTrack }],
      } as unknown as MediaStream);
      await starting;
    });
    expect(stopTrack).toHaveBeenCalledOnce();
    expect(startVoiceRecording).not.toHaveBeenCalled();
    expect(result.current.state).toBe("idle");
  });

  it("Cancel after the mic opens but before recording starts throws the recording away", async () => {
    // A real recorder fires its start event a task after start().
    vi.stubGlobal(
      "MediaRecorder",
      class extends FakeMediaRecorder {
        start() {
          this.state = "recording";
        }
      },
    );
    const stopTrack = vi.fn();
    vi.mocked(navigator.mediaDevices.getUserMedia).mockResolvedValueOnce({
      getTracks: () => [{ stop: stopTrack }],
    } as unknown as MediaStream);
    const { result } = renderHook(() =>
      useVoiceInput({ onTranscript: vi.fn(), onTranscribe: vi.fn() }),
    );
    await act(() => result.current.start());
    expect(result.current.state).toBe("starting");

    act(() => result.current.cancel());
    expect(result.current.state).toBe("idle");
    expect(stopTrack).toHaveBeenCalledOnce();
    expect(deleteVoiceRecording).toHaveBeenCalledWith(1_763_731_200_000);
    expect(appToast.error).not.toHaveBeenCalled();
  });

  it("stops a runaway recording at the size limit like Stop, transcribes it, and says why (#3708)", async () => {
    let recorder: FakeMediaRecorder | undefined;
    vi.stubGlobal(
      "MediaRecorder",
      class extends FakeMediaRecorder {
        start() {
          recorder = this;
          super.start();
        }
      },
    );
    const onTranscript = vi.fn();
    const onTranscribe = vi.fn(async (_args: { file: File }) => ({
      text: "long talk",
      source: "primary" as const,
    }));
    const { result } = renderHook(() =>
      useVoiceInput({ onTranscript, onTranscribe }),
    );
    await act(() => result.current.start());
    vi.advanceTimersByTime(1_500);
    const limit = 24 * 1024 * 1024;
    const emit = (bytes: number) =>
      recorder?.ondataavailable?.({
        data: new Blob([new Uint8Array(bytes)]),
      } as BlobEvent);

    // One byte short of the limit (start already sent "voice-bytes"): still recording.
    act(() => emit(limit - "voice-bytes".length - 1));
    expect(recorder?.state).toBe("recording");
    expect(onTranscribe).not.toHaveBeenCalled();

    await act(async () => {
      emit(1);
      await vi.runAllTimersAsync();
    });
    expect(onTranscribe.mock.calls[0]?.[0].file.size).toBe(limit);
    expect(onTranscript).toHaveBeenCalledWith(
      "long talk",
      expect.objectContaining({ submit: false }),
    );
    expect(appToast.warning).toHaveBeenCalledWith(
      "Voice recording stopped at the length limit",
      expect.anything(),
    );
    expect(result.current.state).toBe("idle");
  });

  it.each([
    ["with earlier chunks", true, true],
    ["with no earlier chunks", false, true],
    ["when stop never comes", true, false],
  ])(
    "an interrupted recording keeps its final chunk %s (#4478)",
    async (_case, earlier, stops) => {
      let recorder: FakeMediaRecorder | undefined;
      vi.stubGlobal(
        "MediaRecorder",
        class extends FakeMediaRecorder {
          start() {
            recorder = this;
            if (earlier) super.start();
            else this.state = "recording";
          }
        },
      );
      vi.mocked(startVoiceRecording).mockReturnValueOnce(
        earlier ? 4_478 : 4_479,
      );
      const onTranscribe = vi.fn(async (_args: { file: File }) => ({
        text: "ok",
      }));
      const { result } = renderHook(() =>
        useVoiceInput({ onTranscript: vi.fn(), onTranscribe }),
      );
      await act(() => result.current.start());
      // Spec: a fatal error makes the recorder inactive, then fires error, the last chunk, and stop.
      act(() => {
        if (!recorder) return;
        recorder.state = "inactive";
        recorder.onerror?.();
        recorder.ondataavailable?.({ data: new Blob(["tail"]) } as BlobEvent);
        if (stops) recorder.onstop?.();
      });
      if (!stops) {
        expect(appToast.error).not.toHaveBeenCalled();
        act(() => vi.advanceTimersByTime(1_000));
      }
      expect(vi.getTimerCount()).toBe(0);
      expect(appToast.error).toHaveBeenCalledOnce();
      const toast = vi.mocked(appToast.error).mock.calls[0]?.[1];
      expect(toast?.description).toBe(
        "Voice recording was interrupted. Your partial audio was saved.",
      );
      await act(async () => {
        toast?.action?.onClick({} as never);
        await vi.runAllTimersAsync();
      });
      expect(onTranscribe.mock.calls[0]?.[0].file.size).toBe(
        (earlier ? "voice-bytes".length : 0) + "tail".length,
      );
    },
  );

  it("transcribes a saved recording in the background while the mic opens", async () => {
    vi.mocked(loadVoiceRecordings).mockResolvedValueOnce([
      { id: 5, file: new File(["x"], "r.webm") },
    ]);
    vi.mocked(navigator.mediaDevices.getUserMedia).mockImplementationOnce(
      () => new Promise(() => {}),
    );
    const onTranscribe = vi.fn(() => new Promise<{ text: string }>(() => {}));
    const { result } = renderHook(() =>
      useVoiceInput({ onTranscript: vi.fn(), onTranscribe }),
    );
    await act(() => Promise.resolve());
    act(() => {
      void result.current.start();
    });
    await act(async () => {
      vi.mocked(appToast.warning).mock.calls[0]?.[1]?.action?.onClick(
        {} as React.MouseEvent<HTMLButtonElement>,
      );
      await Promise.resolve();
    });
    expect(onTranscribe).toHaveBeenCalledOnce();
    expect(result.current.state).toBe("starting");
  });

  it("recovers saved recordings globally without a composer, delivers to saved draftScope, and surfaces dismissed toasts inline", async () => {
    const scope = { kind: "thread", projectId: "p1", threadId: "t-offline" } as const;
    getPromptDraftAccessor(scope).setDraft(emptyPromptDraftState());
    vi.mocked(loadVoiceRecordings).mockResolvedValueOnce([
      {
        id: 9_001,
        file: new File(["audio"], "recording.webm", { type: "audio/webm" }),
        meta: { draftScope: scope, label: "Offline thread" },
      },
    ]);
    vi.mocked(transcribeVoiceInput).mockResolvedValueOnce({
      text: "saved from offline local thread",
      source: "backup",
    });

    const dismissed = renderHook(() => useDismissedVoiceRecordings());
    renderHook(() => useGlobalVoiceRecordingRecovery());
    await act(() => Promise.resolve());

    const toast = vi.mocked(appToast.warning).mock.calls.at(-1)?.[1];
    expect(toast?.action?.label).toBe("Transcribe");

    // Swiping the toast away surfaces the inline recovery bar without losing the recording.
    act(() => {
      toast?.onDismiss?.({} as never);
    });
    expect(dismissed.result.current.recordings.map((r) => r.id)).toContain(9_001);

    // Transcribing from global recovery saves directly to the original thread's draft.
    const { loadVoiceRecording } = await import("@/lib/voice-recording-backup");
    vi.mocked(loadVoiceRecording).mockResolvedValueOnce({
      id: 9_001,
      file: new File(["audio"], "recording.webm", { type: "audio/webm" }),
      meta: { draftScope: scope, label: "Offline thread" },
    });
    await act(async () => {
      dismissed.result.current.transcribe(9_001);
      await vi.runAllTimersAsync();
    });

    expect(getPromptDraftAccessor(scope).getCurrent().text).toBe(
      "saved from offline local thread",
    );
    expect(dismissed.result.current.recordings.map((r) => r.id)).not.toContain(9_001);
    expect(deleteVoiceRecording).toHaveBeenCalledWith(9_001);
  });

  it("keeps Retry and Download working when a fast retry fails before the old toast finishes dismissing", async () => {
    vi.mocked(startVoiceRecording).mockReturnValueOnce(8_001);
    let attempt = 0;
    const onTranscribe = vi.fn(async () => {
      attempt += 1;
      if (attempt <= 2) {
        throw Object.assign(new Error("Timed out"), { retryable: false });
      }
      return { text: "recovered on third try", source: "primary" as const };
    });
    const onTranscript = vi.fn();
    const { result } = renderHook(() =>
      useVoiceInput({ onTranscript, onTranscribe }),
    );
    await act(() => result.current.start());
    vi.advanceTimersByTime(1_500);
    await act(async () => {
      result.current.stop();
      await vi.runAllTimersAsync();
    });
    const firstToast = vi.mocked(appToast.error).mock.calls.at(-1)?.[1];
    // Retry fails immediately, opening a new toast before the old toast's onDismiss fires.
    await act(async () => {
      firstToast?.action?.onClick({} as React.MouseEvent<HTMLButtonElement>);
      await vi.runAllTimersAsync();
    });
    firstToast?.onDismiss?.({} as never);

    const secondToast = vi.mocked(appToast.error).mock.calls.at(-1)?.[1];
    expect(secondToast?.id).not.toBe(firstToast?.id);
    secondToast?.extraActions?.[0]?.onClick({
      preventDefault: vi.fn(),
    } as unknown as React.MouseEvent<HTMLButtonElement>);
    expect(downloadVoiceRecording).toHaveBeenCalledOnce();

    await act(async () => {
      secondToast?.action?.onClick({} as React.MouseEvent<HTMLButtonElement>);
      await vi.runAllTimersAsync();
    });
    expect(onTranscript).toHaveBeenCalledWith(
      "recovered on third try",
      expect.objectContaining({ submit: false }),
    );
  });
});

const ORIGIN = { kind: "thread", projectId: "p1", threadId: "t1" } as const;

const originDraftText = () => getPromptDraftAccessor(ORIGIN).getCurrent().text;

type VoiceResult = { source: "primary" | "backup"; warn?: true };

/** A thread composer's voice input, with a transcription that waits for `finish`. */
function renderThreadVoice({ withDraft = true } = {}) {
  let resolveTranscript: (text: string, result: VoiceResult) => void = () => {};
  vi.mocked(transcribeVoiceInput).mockImplementation(
    () =>
      new Promise((resolve) => {
        resolveTranscript = (text, result) => resolve({ text, ...result });
      }),
  );
  const draft = getPromptDraftAccessor(ORIGIN);
  draft.setDraft(emptyPromptDraftState());
  const send = vi.fn(async () => true);
  // Like the real editor: inserted text lands in the draft, and sending clears it.
  const promptBox = {
    attachFiles: vi.fn(),
    captureHeightForLayoutChange: vi.fn(),
    focus: vi.fn(),
    focusEnd: vi.fn(),
    getTextBeforeCursor: vi.fn(),
    insertTextAtCursor: vi.fn((text: string) =>
      draft.setDraft({ ...draft.getCurrent(), text }),
    ),
    submit: vi.fn(() => draft.setDraft(emptyPromptDraftState())),
    playVoiceCompletionTransition: vi.fn(async () => {}),
  } satisfies PromptBoxHandle;
  const promptBoxRef: { current: PromptBoxHandle | null } = {
    current: promptBox,
  };
  const hook = renderHook(
    ({ threadId }) =>
      usePromptVoice(
        promptBoxRef,
        withDraft
          ? {
              draftScope: { ...ORIGIN, threadId },
              send:
                threadId === ORIGIN.threadId ? send : vi.fn(async () => true),
            }
          : undefined,
      ),
    { initialProps: { threadId: ORIGIN.threadId as string } },
  );
  return {
    ...hook,
    send,
    promptBox,
    promptBoxRef,
    finish: (text: string, result: VoiceResult = { source: "primary" }) =>
      resolveTranscript(text, result),
  };
}

async function recordAndSend(voice: ReturnType<typeof renderThreadVoice>) {
  await act(() => voice.result.current.start());
  vi.advanceTimersByTime(1_500);
  await act(async () => {
    voice.result.current.stopAndSend?.();
    await Promise.resolve();
  });
}
