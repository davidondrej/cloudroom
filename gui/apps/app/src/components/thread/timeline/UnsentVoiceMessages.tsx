import { Shine } from "@cloudroom/shared-ui/shine";
import { useEffect, useRef, useState } from "react";
import {
  VoiceLength,
  VoiceMenu,
} from "@/components/promptbox/UnsentVoiceChips";
import { useBottomAnchoredScroll } from "@/components/ui/bottom-anchored-scroll-body";
import { retryVoice, useUnsentVoice } from "@/hooks/useUnsentVoice";

/** The thread's voice messages that didn't send. Each looks like a sent message that didn't go out. */
export function UnsentVoiceMessages({ threadId }: { threadId: string }) {
  const voices = useUnsentVoice({ kind: "thread", threadId });
  // Like a send, a new one scrolls the chat down, or a user reading further up would think it's gone.
  const scrollToBottom = useBottomAnchoredScroll()?.scrollToBottom;
  const newestId = voices.at(-1)?.id;
  const lastNewestId = useRef(newestId);
  useEffect(() => {
    if (newestId !== undefined && newestId !== lastNewestId.current) {
      scrollToBottom?.();
    }
    lastNewestId.current = newestId;
  }, [newestId, scrollToBottom]);

  return voices.map((voice) => (
    <div
      key={voice.id}
      data-unsent-voice={voice.status}
      className="mt-1 ml-auto flex w-fit max-w-[70%] flex-col items-end"
    >
      <VoiceMenu id={voice.id}>
        <div className="flex h-11 max-w-full select-none items-center gap-3 rounded-xl bg-background px-4 text-sm text-foreground shadow-message dark:bg-surface-recessed">
          <Waveform file={voice.file} />
          <VoiceLength seconds={voice.seconds} />
        </div>
      </VoiceMenu>
      <div className="flex h-8 items-center gap-1.5 pr-1 text-xs">
        {voice.status === "retrying" ? (
          <span role="status">
            <Shine active>Retrying…</Shine>
          </span>
        ) : (
          <>
            {voice.status === "kept" ? (
              <span className="text-muted-foreground">Check the text</span>
            ) : (
              <span className="text-destructive-text">Not sent</span>
            )}
            <span aria-hidden="true" className="text-muted-foreground">
              ·
            </span>
            <button
              type="button"
              onClick={() => retryVoice(voice.id)}
              className="relative font-medium text-foreground hover:underline before:absolute before:-inset-x-2 before:-inset-y-3 before:content-['']"
            >
              Try again
            </button>
          </>
        )}
      </div>
      {voice.reason ? (
        <p className="pb-2 pr-1 text-right text-xs text-muted-foreground">
          {voice.reason}
        </p>
      ) : null}
    </div>
  ));
}

const WAVE_BARS = 30;
// About 5 minutes. A longer one keeps flat bars rather than decoding it all.
const MAX_WAVE_BYTES = 1024 * 1024;

/** The recording's real shape, or flat bars when the browser can't read it. */
function Waveform({ file }: { file: File }) {
  const [levels, setLevels] = useState<readonly number[]>();
  useEffect(() => {
    if (file.size > MAX_WAVE_BYTES) return;
    let stale = false;
    void readLevels(file).then(
      (next) => {
        if (!stale) setLevels(next);
      },
      () => {},
    );
    return () => {
      stale = true;
    };
  }, [file]);
  return (
    <span
      role="img"
      aria-label="Voice message"
      className="flex h-6 min-w-0 items-center gap-[2px] overflow-hidden"
    >
      {Array.from({ length: WAVE_BARS }, (_, bar) => (
        <span
          key={bar}
          className="w-[3px] shrink-0 rounded-full bg-current"
          style={{ height: `max(3px, ${(levels?.[bar] ?? 0) * 100}%)` }}
        />
      ))}
    </span>
  );
}

async function readLevels(file: File): Promise<number[]> {
  const audio = await new OfflineAudioContext(1, 1, 8_000).decodeAudioData(
    await file.arrayBuffer(),
  );
  const samples = audio.getChannelData(0);
  const size = Math.max(1, Math.floor(samples.length / WAVE_BARS));
  const loudness = Array.from({ length: WAVE_BARS }, (_, bar) => {
    const part = samples.subarray(bar * size, (bar + 1) * size);
    return Math.sqrt(
      part.reduce((sum, sample) => sum + sample * sample, 0) /
        Math.max(1, part.length),
    );
  });
  const loudest = Math.max(...loudness, 0.001);
  return loudness.map((level) => level / loudest);
}
