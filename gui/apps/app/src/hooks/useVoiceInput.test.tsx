// @vitest-environment jsdom

import { emptyPromptDraftState } from "@cloudroom/client-core";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PromptBoxHandle } from "@/components/promptbox/PromptBoxInternal";
import { usePromptVoice } from "@/components/promptbox/usePromptVoice";
import { appToast } from "@/components/ui/app-toast";
import { transcribeVoiceInput } from "@/lib/net/voice";
import { useAudioInputDevicePreference } from "@/lib/settings/preferences";
import { getPromptDraftAccessor } from "./usePromptDraftStorage";
import {
  deleteVoiceRecording,
  downloadVoiceRecording,
  loadVoiceRecordings,
  markVoiceRecordingKept,
  startVoiceRecording,
} from "@/lib/voice-recording-backup";
import {
  discardVoice,
  downloadVoice,
  retryVoice,
  useUnsentVoice,
  useUnsentVoiceRecovery,
} from "./useUnsentVoice";
import { useVoiceInput } from "./useVoiceInput";

vi.mock("@/lib/net/voice", () => ({
  transcribeVoiceInput: vi.fn(),
}));

vi.mock("@/components/ui/app-toast", () => ({
  appToast: {
    error: vi.fn(),
    message: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
  },
}));

vi.mock("@/lib/voice-recording-backup", () => ({
  createRecordingFile: vi.fn(
    (chunks: BlobPart[], mimeType: string) =>
      new File(chunks, "recording.webm", { type: mimeType }),
  ),
  deleteVoiceRecording: vi.fn(async () => {}),
  downloadVoiceRecording: vi.fn(),
  loadVoiceRecordings: vi.fn(async () => []),
  markVoiceRecordingActive: vi.fn(),
  markVoiceRecordingKept: vi.fn(async () => {}),
  releaseVoiceRecording: vi.fn(),
  saveVoiceChunk: vi.fn(async () => {}),
  saveVoiceRecordingMeta: vi.fn(async () => {}),
  startVoiceRecording: vi.fn(() => 1_763_731_200_000),
  VOICE_CHUNK_MS: 2_000,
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
  for (const { id } of [...unsentIn("t1"), ...unsentIn(null)]) discardVoice(id);
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("useVoiceInput", () => {
  it("a recording cancelled while transcribing stays in its own chat, until Discard, even mid-retry", async () => {
    const voice = renderThreadVoice();
    await recordAndSend(voice);
    expect(voice.result.current.state).toBe("transcribing");
    const [, , signal, clientId] =
      vi.mocked(transcribeVoiceInput).mock.calls[0] ?? [];
    expect(clientId).toBe("1763731200000");

    act(() => voice.result.current.cancel());
    expect(signal?.aborted).toBe(true);
    expect(voice.result.current.state).toBe("idle");
    // A result that still arrives changes nothing.
    await act(async () => {
      voice.finish("too late");
      await vi.runAllTimersAsync();
    });
    expect(originDraftText()).toBe("");
    expect(unsentIn("t1")).toMatchObject([{ status: "failed", seconds: 2 }]);
    expect(unsentIn("t2")).toEqual([]);
    expect(unsentIn(null)).toEqual([]);
    expect(appToast.warning).not.toHaveBeenCalled();

    downloadVoice(1_763_731_200_000);
    expect(downloadVoiceRecording).toHaveBeenCalledOnce();
    expect(deleteVoiceRecording).not.toHaveBeenCalled();

    act(() => retryVoice(1_763_731_200_000));
    expect(unsentIn("t1")).toMatchObject([{ status: "retrying" }]);
    act(() => discardVoice(1_763_731_200_000));
    expect(deleteVoiceRecording).toHaveBeenCalledWith(1_763_731_200_000);
    await act(async () => {
      voice.finish("too late");
      await vi.runAllTimersAsync();
    });
    expect(originDraftText()).toBe("");
    expect(unsentIn("t1")).toEqual([]);
  });

  it("retries quietly while the network is down, then says Not sent, and sends when the network is back", async () => {
    renderHook(() => useUnsentVoiceRecovery());
    const voice = renderThreadVoice();
    vi.mocked(transcribeVoiceInput).mockRejectedValue(
      new TypeError("Failed to fetch"),
    );
    await recordAndSend(voice);
    // The composer rides out a blip by itself, then lets go: the user can type and record again.
    expect(voice.result.current.state).toBe("transcribing");
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(transcribeVoiceInput).toHaveBeenCalledTimes(3);
    expect(voice.result.current.state).toBe("idle");
    expect(unsentIn("t1")).toMatchObject([{ status: "retrying" }]);
    await act(() => vi.advanceTimersByTimeAsync(85_000));
    expect(transcribeVoiceInput).toHaveBeenCalledTimes(6);
    expect(unsentIn("t1")).toMatchObject([{ status: "failed" }]);
    expect(appToast.error).not.toHaveBeenCalled();

    // The thread was still loading when the recording stopped, so its send did nothing yet. It has loaded since.
    const loadedSend = vi.fn(async () => true);
    voice.rerender({ threadId: "t1", send: loadedSend });
    vi.mocked(transcribeVoiceInput).mockResolvedValue({
      text: "ship it",
      source: "primary",
    });
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await vi.runAllTimersAsync();
    });
    expect(originDraftText()).toBe("ship it");
    expect(loadedSend).toHaveBeenCalledOnce();
    expect(voice.send).not.toHaveBeenCalled();
    expect(unsentIn("t1")).toEqual([]);
    expect(deleteVoiceRecording).toHaveBeenCalledWith(1_763_731_200_000);
  });

  it.each([
    ["message box", false, { status: 502, body: { retryable: true } }],
    // The server restarted and lost the job.
    ["inline edit", true, { status: 404, code: "voice_job_not_found" }],
  ])("a late retry in the %s adds its text after what the user typed since, and never sends it half-written", async (_where, inline, error) => {
    const voice = renderThreadVoice({ inline });
    vi.mocked(transcribeVoiceInput)
      .mockRejectedValueOnce(
        Object.assign(new Error("Unavailable"), { ...error, retryable: false }),
      )
      .mockResolvedValueOnce({ text: "ship it", source: "primary" });
    await recordAndSend(voice);
    expect(unsentIn("t1")).toMatchObject([{ status: "retrying" }]);
    // What the user types in an inline edit never reaches the thread's stored draft.
    if (!inline) {
      getPromptDraftAccessor(ORIGIN).setDraft({
        ...emptyPromptDraftState(),
        text: "half a thou",
      });
    }
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(unsentIn("t1")).toEqual([]);
    expect(voice.send).not.toHaveBeenCalled();
    expect(voice.promptBox.submit).not.toHaveBeenCalled();
    if (inline) {
      expect(voice.promptBox.insertTextAtCursor).toHaveBeenCalledWith("ship it", { atEnd: true });
    } else {
      expect(originDraftText()).toBe("half a thou ship it");
      expect(voice.promptBox.insertTextAtCursor).not.toHaveBeenCalled();
    }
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
      expect(title).toBe("Check your voice text");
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

  it("in a queued-message edit, which has no stored draft, Retry on kept audio adds at the editor's end", async () => {
    const voice = renderThreadVoice({ inline: true });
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

  it("after a reload, kept audio waits in its own chat, and Try again runs fresh, swaps its old text, and still keeps the audio", async () => {
    vi.mocked(loadVoiceRecordings).mockResolvedValueOnce([
      {
        id: 42,
        file: new File(["x"], "r.webm"),
        keptText: "old text",
        meta: { draftScope: ORIGIN },
      },
    ]);
    const voice = renderThreadVoice();
    getPromptDraftAccessor(ORIGIN).setDraft({
      ...emptyPromptDraftState(),
      text: "old text",
    });
    renderHook(() => useUnsentVoiceRecovery());
    await act(() => vi.runAllTimersAsync());
    expect(unsentIn("t1")).toMatchObject([{ id: 42, status: "kept" }]);
    await act(async () => {
      retryVoice(42);
      await Promise.resolve();
      voice.finish("new text", { source: "backup" });
      await vi.runAllTimersAsync();
    });
    expect(vi.mocked(transcribeVoiceInput).mock.calls[0]?.[3]).toMatch(
      /^42-\d+$/,
    );
    expect(originDraftText()).toBe("new text");
    expect(deleteVoiceRecording).not.toHaveBeenCalled();
    expect(markVoiceRecordingKept).toHaveBeenCalledWith(42, "new text");
    // Its warning is open, so the chat doesn't show it too. Closing the warning brings it back.
    expect(unsentIn("t1")).toEqual([]);
    act(() => vi.mocked(appToast.warning).mock.calls[0]?.[1]?.onClose?.());
    expect(unsentIn("t1")).toMatchObject([{ id: 42, status: "kept" }]);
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

  it.each([
    ["OverconstrainedError", "Selected microphone was not found"],
    ["NotAllowedError", "Microphone permission denied"],
  ])("explains a saved mic failure on %s", async (name, description) => {
    const [, selectMic] = renderHook(useAudioInputDevicePreference).result.current;
    act(() => selectMic("usb-headset"));
    const getUserMedia = vi.mocked(navigator.mediaDevices.getUserMedia);
    getUserMedia.mockRejectedValueOnce(new DOMException("", name));
    const voice = renderThreadVoice();
    await act(() => voice.result.current.start());
    act(() => selectMic(null));

    expect(getUserMedia).toHaveBeenCalledWith({
      audio: { deviceId: { exact: "usb-headset" } },
    });
    expect(appToast.error).toHaveBeenCalledWith("Voice input failed", {
      description,
    });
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
      useVoiceInput({ onTranscript: vi.fn() }),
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
      useVoiceInput({ onTranscript: vi.fn() }),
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
    vi.mocked(transcribeVoiceInput).mockResolvedValue({
      text: "long talk",
      source: "primary",
    });
    const { result } = renderHook(() => useVoiceInput({ onTranscript }));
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
    expect(transcribeVoiceInput).not.toHaveBeenCalled();

    await act(async () => {
      emit(1);
      await vi.runAllTimersAsync();
    });
    expect(vi.mocked(transcribeVoiceInput).mock.calls[0]?.[0].size).toBe(limit);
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
      vi.mocked(transcribeVoiceInput).mockResolvedValue({
        text: "ok",
        source: "primary",
      });
      const { result } = renderHook(() =>
        useVoiceInput({ onTranscript: vi.fn() }),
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
        expect(unsentIn(null)).toEqual([]);
        act(() => vi.advanceTimersByTime(1_000));
      }
      expect(vi.getTimerCount()).toBe(0);
      expect(result.current.state).toBe("idle");
      const [unsent] = unsentIn(null);
      expect(unsent).toMatchObject({
        status: "failed",
        reason: "Voice recording was interrupted. Your partial audio was saved.",
      });
      await act(async () => {
        retryVoice(unsent!.id);
        await vi.runAllTimersAsync();
      });
      expect(vi.mocked(transcribeVoiceInput).mock.calls[0]?.[0].size).toBe(
        (earlier ? "voice-bytes".length : 0) + "tail".length,
      );
    },
  );

  it("after a reload, a recording waits in its own chat only, says if its start is missing, and saves its text there", async () => {
    const scope = { kind: "thread", projectId: "p1", threadId: "t-offline" } as const;
    getPromptDraftAccessor(scope).setDraft(emptyPromptDraftState());
    vi.mocked(loadVoiceRecordings).mockResolvedValueOnce([
      {
        id: 9_001,
        file: new File(["audio"], "recording.webm", { type: "audio/webm" }),
        missingStart: true,
        meta: { draftScope: scope, label: "Offline thread" },
      },
    ]);
    vi.mocked(transcribeVoiceInput).mockResolvedValueOnce({
      text: "saved from offline local thread",
      source: "backup",
    });
    renderHook(() => useUnsentVoiceRecovery());
    await act(() => Promise.resolve());

    expect(unsentIn("t-offline")).toMatchObject([
      { id: 9_001, status: "failed", reason: expect.stringMatching(/start wasn't saved/) },
    ]);
    expect(unsentIn("t1")).toEqual([]);
    expect(unsentIn(null)).toEqual([]);

    await act(async () => {
      retryVoice(9_001);
      await vi.runAllTimersAsync();
    });
    expect(getPromptDraftAccessor(scope).getCurrent().text).toBe(
      "saved from offline local thread",
    );
    expect(appToast.message).toHaveBeenCalledWith("Voice text saved to draft", {
      description: "Offline thread",
    });
    expect(unsentIn("t-offline")).toEqual([]);
    expect(deleteVoiceRecording).toHaveBeenCalledWith(9_001);
  });

  it.each([
    [
      "a plan limit",
      { status: 429, body: { retryable: false } },
      "You've used all 10 free voice clips",
    ],
    [
      "a rejected OpenAI key",
      { status: 502, code: "ai_service_auth_required", body: {} },
      "Incorrect API key provided",
    ],
  ])("%s says why at once and isn't retried, and Try again still works", async (_case, error, reason) => {
    const voice = renderThreadVoice();
    vi.mocked(transcribeVoiceInput).mockRejectedValueOnce(
      Object.assign(new Error(`HTTP ${error.status}: ${reason}`), {
        ...error,
        retryable: false,
      }),
    );
    await recordAndSend(voice);
    await act(() => vi.advanceTimersByTimeAsync(100_000));
    expect(transcribeVoiceInput).toHaveBeenCalledOnce();
    expect(unsentIn("t1")).toMatchObject([{ status: "failed", reason }]);
    await act(async () => {
      retryVoice(1_763_731_200_000);
      await Promise.resolve();
      voice.finish("ship it");
      await vi.runAllTimersAsync();
    });
    expect(voice.send).toHaveBeenCalledOnce();
    expect(unsentIn("t1")).toEqual([]);
  });
});

const ORIGIN = { kind: "thread", projectId: "p1", threadId: "t1" } as const;

const originDraftText = () => getPromptDraftAccessor(ORIGIN).getCurrent().text;

/** What a thread's chat shows as unsent, or a new thread's message box for null. */
const unsentIn = (threadId: string | null) =>
  renderHook(() =>
    useUnsentVoice(
      threadId === null ? { kind: "new-thread" } : { kind: "thread", threadId },
    ),
  ).result.current;

type VoiceResult = { source: "primary" | "backup"; warn?: true };

/** A thread composer's voice input, with a transcription that waits for `finish`. */
function renderThreadVoice({ inline = false } = {}) {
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
    ({ threadId, send: threadSend = send }) =>
      usePromptVoice(
        promptBoxRef,
        {
          draftScope: { ...ORIGIN, threadId },
          inline,
          send:
            threadId === ORIGIN.threadId ? threadSend : vi.fn(async () => true),
        },
      ),
    {
      initialProps: { threadId: ORIGIN.threadId } as {
        threadId: string;
        send?: typeof send;
      },
    },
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
