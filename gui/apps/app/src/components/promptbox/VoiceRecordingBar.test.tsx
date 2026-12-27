// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VoiceRecordingBar } from "./VoiceRecordingBar";

vi.mock("./WaveformVisualizer.js", () => ({
  WaveformVisualizer: () => <div data-testid="waveform" />,
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("VoiceRecordingBar", () => {
  it("disables confirm while transcribing", () => {
    const onConfirm = vi.fn();
    render(
      <VoiceRecordingBar
        state="transcribing"
        stream={null}
        onConfirm={onConfirm}
        onCancel={vi.fn()}
      />,
    );

    const confirm = screen.getByRole("button", {
      name: "Transcribing voice input",
    });
    expect(confirm).toHaveProperty("disabled", true);
    fireEvent.click(confirm);
    expect(onConfirm).not.toHaveBeenCalled();

    expect(
      screen.getByRole("button", { name: "Cancel transcription" }),
    ).toBeTruthy();
  });

  it("while the mic opens, only Cancel works", () => {
    const onCancel = vi.fn();
    render(
      <VoiceRecordingBar
        state="starting"
        stream={null}
        onConfirm={vi.fn()}
        onSend={vi.fn()}
        onCancel={onCancel}
      />,
    );
    for (const name of [
      "Stop and transcribe recording",
      "Stop and send recording",
    ]) {
      expect(screen.getByRole("button", { name })).toHaveProperty(
        "disabled",
        true,
      );
    }
    fireEvent.click(screen.getByRole("button", { name: "Cancel recording" }));
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it("reuses one AudioContext across recordings and suspends it when the last waveform goes", async () => {
    const { WaveformVisualizer } = await vi.importActual<
      typeof import("./WaveformVisualizer.js")
    >("./WaveformVisualizer.js");
    const contexts: FakeAudioContext[] = [];
    class FakeAudioContext {
      state = "running";
      resume = vi.fn(async () => {});
      suspend = vi.fn(async () => {});
      createMediaStreamSource = () => ({
        connect: vi.fn(),
        disconnect: vi.fn(),
      });
      createAnalyser = () => ({ disconnect: vi.fn() });
      constructor() {
        contexts.push(this);
      }
    }
    vi.stubGlobal("AudioContext", FakeAudioContext);
    vi.stubGlobal("MediaStream", class {});
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      new Proxy({}, { get: () => vi.fn() }) as CanvasRenderingContext2D,
    );
    const stream = {
      getAudioTracks: () => [{ clone: () => ({ stop: vi.fn() }) }],
    } as unknown as MediaStream;
    const waveform = () =>
      render(<WaveformVisualizer stream={stream} active />);

    const first = waveform();
    const second = waveform();
    first.unmount();
    expect(contexts[0]?.suspend).not.toHaveBeenCalled();
    second.unmount();
    expect(contexts[0]?.suspend).toHaveBeenCalledOnce();
    waveform().unmount();
    expect(contexts).toHaveLength(1);
    expect(contexts[0]?.resume).toHaveBeenCalledTimes(3);
    // A context the browser closed is replaced, never reused.
    (contexts[0] as FakeAudioContext).state = "closed";
    waveform().unmount();
    expect(contexts).toHaveLength(2);
    // A waveform still holding a context the browser closed must not stop the new one from suspending.
    const stale = waveform();
    (contexts[1] as FakeAudioContext).state = "closed";
    const fresh = waveform();
    expect(contexts).toHaveLength(3);
    fresh.unmount();
    expect(contexts[2]?.suspend).toHaveBeenCalledOnce();
    stale.unmount();
    expect(contexts[2]?.suspend).toHaveBeenCalledOnce();
  });
});
