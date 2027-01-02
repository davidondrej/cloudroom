// @vitest-environment jsdom

import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useVoiceInput } from "@/hooks/useVoiceInput";
import type { PromptBoxHandle } from "./PromptBoxInternal";
import { usePromptVoice } from "./usePromptVoice";

vi.mock("@/lib/net/voice", () => ({
  transcribeVoiceInput: vi.fn(),
}));

vi.mock("@/hooks/useVoiceInput", () => ({
  useVoiceInput: vi.fn(),
}));

const voiceInput = {
  state: "transcribing" as const,
  isSupported: true,
  unsupportedReason: null,
  stream: null,
  liveText: null,
  start: vi.fn(),
  stop: vi.fn(),
  cancel: vi.fn(),
  detach: vi.fn(),
  getRecordingId: () => null,
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("usePromptVoice", () => {
  it("waits for the completion transition, then closes the voice bar before it submits", async () => {
    vi.mocked(useVoiceInput).mockReturnValue({
      ...voiceInput,
      isRecording: false,
      isProcessing: true,
      isListening: false,
    });

    let finishTransition: (() => void) | undefined;
    const playVoiceCompletionTransition = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishTransition = resolve;
        }),
    );
    const order: string[] = [];
    const insertTextAtCursor = vi.fn(() => void order.push("insert"));
    const promptBoxRef = {
      current: {
        attachFiles: vi.fn(),
        captureHeightForLayoutChange: vi.fn(),
        focus: vi.fn(),
        focusEnd: vi.fn(),
        getTextBeforeCursor: vi.fn(),
        insertTextAtCursor,
        submit: vi.fn(() => void order.push("submit")),
        playVoiceCompletionTransition,
      } satisfies PromptBoxHandle,
    };

    renderHook(() => usePromptVoice(promptBoxRef));
    const options = vi.mocked(useVoiceInput).mock.calls[0]?.[0];
    const delivery = options?.onTranscript("Transcript", {
      submit: true,
      retry: false,
      signal: new AbortController().signal,
      isShown: () => true,
      finish: () => void order.push("close bar"),
    });

    await act(async () => {
      await Promise.resolve();
    });
    expect(playVoiceCompletionTransition).toHaveBeenCalledOnce();
    expect(order).toEqual([]);

    finishTransition?.();
    await delivery;
    // The box ignores a submit while its voice bar is up, so the bar closes first.
    expect(order).toEqual(["close bar", "insert", "submit"]);
    expect(insertTextAtCursor).toHaveBeenCalledWith("Transcript", {
      atEnd: false,
    });
  });
});
