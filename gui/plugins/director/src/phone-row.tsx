import { memo, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { experimental_useThreadVoice as useThreadVoice, useSdk, type ExperimentalThreadVoice } from "@cloudroom/plugin-sdk/app";
import { Icon } from "@cloudroom/shared-ui/icon";
import { stripMd } from "./parse.js";
import { Glyph, isDark, taught, type View } from "./parts.js";

/** The app marks where the row goes on the phone's home, above Recent. */
export const PHONE_SLOT = "[data-phone-home-top-slot]";

interface RowProps {
  view: View;
  /** Its thread is starting. */
  opening: boolean;
  error: string | null;
  /** See `useNudge`: the icon lights up when it plays. */
  nudge: number;
  onOpen(): void;
}

/**
 * The Director on the phone's home: what it did, one tap from its chat, and a mic to talk to it.
 * While you talk, the row opens upward and shows your words (David, 2026-12-17, design C3).
 */
export function PhoneRow(props: RowProps) {
  const { threadId } = props.view;
  // No chat yet, so nothing to talk to: a tap starts it.
  return threadId === null ? <Row {...props} /> : <TalkRow key={threadId} threadId={threadId} {...props} />;
}

function TalkRow({ threadId, ...props }: RowProps & { threadId: string }) {
  const voice = useThreadVoice({ threadId });
  return <Row {...props} voice={voice} />;
}

function Row({ view, opening, error, nudge, onOpen, voice }: RowProps & { voice?: ExperimentalThreadVoice }) {
  const { config, attentionAt } = view;
  const tint = config.color || "var(--primary)";
  const ink = `color-mix(in oklab, ${tint} 65%, var(--foreground))`;
  const inkOnTint = config.color ? (isDark(config.color) ? "#ffffff" : "#141414") : "var(--primary-foreground)";
  const glow = (share: number) => `color-mix(in oklab, ${tint} ${share}%, transparent)`;
  const lit = (near: number, mid: number, far = 0) => `linear-gradient(90deg, ${glow(near)} 0%, ${glow(mid)} 55%, ${glow(far)} 100%)`;

  const isTalking = voice?.state === "starting" || voice?.state === "recording";
  const isSending = voice?.state === "sending";
  // Without live words there is nothing to read, so the row keeps its size.
  const isOpen = isTalking && voice.words !== null;

  // After a send it is on it until its next turn ends or is stopped, even before that turn shows as running.
  const [isOnIt, setIsOnIt] = useState(false);
  const sentAt = voice?.sentAt ?? null;
  useEffect(() => {
    if (sentAt !== null) setIsOnIt(true);
  }, [sentAt]);
  useEffect(() => {
    if (!view.running) setIsOnIt(false);
  }, [attentionAt, view.running]);

  const { acted, needsYou } = view.unreadActivity;
  const isBusy = isSending || isOnIt || view.running;
  const isNew = view.unread && !isBusy;
  const did = [
    acted > 0 ? `Unblocked ${acted} ${acted === 1 ? "thread" : "threads"}` : "",
    needsYou > 0 ? `${needsYou} ${needsYou === 1 ? "needs" : "need"} you` : "",
  ].filter(Boolean).join(" · ");
  const reply = useReply(view, isNew && did === "");
  const learning = taught(view);
  const line = error
    ? `Couldn't start: ${error}`
    : opening
      ? "Opening…"
      : isSending
        ? "Sending…"
        : voice?.unsent === "failed"
          ? "Not sent. Tap to see it"
          : voice?.unsent === "retrying"
            ? "Trying to send again…"
            : isOnIt
              ? "On it…"
              : view.running
                ? "Working…"
                : isNew
                  ? did || reply || "New message"
                  : view.threadId === null
                    ? "Tap to start"
                    : view.waiting
                      ? "Waiting for your answer"
                      : !config.ping
                        ? "Paused"
                        : learning.showProgress
                          ? `Learning · ${learning.count} of ${learning.goal}`
                          : "All quiet";

  // The same light as its sidebar row: warmer as things it did pile up.
  const count = acted + needsYou;
  const [near, mid] = isBusy ? [38, 15] : isNew ? (count >= 5 ? [54, 25] : count >= 3 ? [46, 20] : [36, 14]) : !config.ping ? [22, 7] : learning.asking ? [34, 12] : [24, 8];
  const morph = "transition-[opacity,scale,rotate] duration-300 motion-reduce:transition-none";

  return (
    <div data-room-plugin="director" className="mb-4">
      <div className="relative h-15 animate-in fade-in duration-300 motion-reduce:animate-none">
        <div
          className={`absolute inset-x-0 bottom-0 overflow-hidden transition-[border-radius] duration-300 motion-reduce:transition-none ${isOpen ? "rounded-[18px]" : "rounded-xl"}`}
          style={{ backgroundImage: lit(near, mid) }}
        >
          <span
            aria-hidden="true"
            className={`pointer-events-none absolute inset-0 rounded-[inherit] bg-background transition-[opacity,box-shadow] duration-300 motion-reduce:transition-none ${isTalking ? "" : "opacity-0"}`}
            style={{ backgroundImage: lit(54, 32, 22), boxShadow: `inset 0 0 0 1px ${isOpen ? glow(40) : "transparent"}` }}
          />
          {voice ? <LiveWords words={voice.words} isOpen={isOpen} /> : null}
          <div className="relative flex h-15 items-center gap-2.5 px-2">
            {/* Under the content, like a thread row's link, so the buttons can sit on it. */}
            <button type="button" aria-label={`Open the Director. ${line}`} disabled={opening || isTalking} onClick={onOpen} className="press-highlight absolute inset-0 cursor-pointer rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring" />
            <span className="relative flex size-7 shrink-0 items-center justify-center">
              <span className={`pointer-events-none flex ${morph} ${isTalking ? "rotate-45 scale-50 opacity-0" : ""}`} style={{ color: ink }} aria-hidden="true">
                {/* A new key restarts the animation. */}
                <span key={nudge} data-director-nudge={nudge ? (config.icon === "Rank" ? "rank" : "icon") : undefined} className="flex text-xl leading-none" style={{ "--director-tint": tint } as CSSProperties}>
                  <Glyph icon={config.icon} size={24} />
                </span>
              </span>
              <button
                type="button"
                aria-label="Cancel"
                disabled={!isTalking}
                onClick={voice?.cancel}
                className={`absolute flex size-11 cursor-pointer items-center justify-center rounded-full text-foreground/75 ${morph} ${isTalking ? "" : "pointer-events-none -rotate-45 scale-50 opacity-0"}`}
              >
                <Icon name="X" className="size-5" />
              </button>
            </span>
            <span className={`pointer-events-none relative min-w-0 flex-1 transition-[opacity,translate] duration-200 motion-reduce:transition-none ${isTalking ? "-translate-x-2.5 opacity-0" : ""}`} aria-hidden="true">
              <span className="block truncate text-sm font-medium text-foreground max-md:pointer-coarse:text-base">Director</span>
              <span key={line} className={`flex items-center gap-1.5 text-xs leading-5 animate-in fade-in slide-in-from-bottom-1 duration-300 motion-reduce:animate-none max-md:pointer-coarse:text-sm max-md:pointer-coarse:leading-5 ${error ? "text-destructive" : "text-muted-foreground"}`}>
                {isBusy && !error ? <Icon name="Loading" className="size-3.5 shrink-0 animate-spin" style={{ color: ink }} /> : null}
                <span className="truncate">{line}</span>
              </span>
            </span>
            {voice && voice.state !== "idle" ? (
              <span className={`pointer-events-none absolute inset-y-[15px] left-[46px] right-[62px] transition-opacity duration-200 motion-reduce:transition-none ${isTalking ? "" : "opacity-0"}`}>
                {voice.waveform}
              </span>
            ) : null}
            {voice?.canStart ? (
              <button
                type="button"
                aria-label={isTalking ? "Send to the Director" : "Talk to the Director"}
                disabled={voice.state === "starting" || isSending}
                onClick={isTalking ? voice.send : voice.start}
                className="press-feedback relative flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-full outline-none [--press-scale:0.88] focus-visible:ring-2 focus-visible:ring-ring"
                style={{ color: isTalking ? inkOnTint : ink }}
              >
                <span
                  aria-hidden="true"
                  className={`absolute inset-0.5 rounded-full border transition-[background-color,opacity] duration-300 motion-reduce:transition-none ${isSending ? "opacity-0" : ""}`}
                  style={{ backgroundColor: isTalking ? tint : glow(32), borderColor: glow(54) }}
                />
                <Icon name="Mic" className={`absolute size-5 ${morph} ${isTalking || isSending ? "scale-50 opacity-0" : ""}`} />
                <Icon name="Send" className={`absolute size-[18px] ${morph} ${isTalking ? "" : "scale-50 opacity-0"}`} />
              </button>
            ) : null}
          </div>
        </div>
      </div>
      <span className="sr-only" aria-live="polite">{voice?.state === "recording" ? "Recording" : ""}</span>
    </div>
  );
}

/** What it heard so far. The box grows upward line by line; past the room above it, the words scroll. */
function LiveWords({ words, isOpen }: { words: ExperimentalThreadVoice["words"]; isOpen: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const text = useRef<HTMLParagraphElement>(null);
  const [height, setHeight] = useState(0);
  const [isFull, setIsFull] = useState(false);
  const settled = split(words?.settled);
  const all = [...settled, ...split(words?.changing)];
  useLayoutEffect(() => {
    const next = text.current?.offsetHeight ?? 0;
    setHeight(next);
    const room = box.current ? Number.parseFloat(getComputedStyle(box.current).maxHeight) : Number.NaN;
    setIsFull(next > room);
    if (next > room) box.current?.scrollTo({ top: next });
  }, [words]);
  return (
    <div
      ref={box}
      aria-hidden={!isOpen}
      className={`relative overflow-y-auto overscroll-contain transition-[height,margin,opacity] duration-300 ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none ${isOpen ? "-mb-1.5" : "opacity-0"} ${isFull ? "[mask-image:linear-gradient(transparent,#000_20px)]" : ""}`}
      style={{ height: isOpen ? height : 0, maxHeight: "var(--room-phone-home-room-above)" }}
    >
      <p ref={text} className="break-words px-3.5 pt-3 text-sm leading-5">
        {all.length === 0 ? <span className="text-foreground/55">Listening…</span> : all.map((word, i) => <Word key={i} text={word} isSettled={i < settled.length} />)}
      </p>
    </div>
  );
}

const split = (text: string | undefined) => text?.split(/\s+/).filter(Boolean) ?? [];

/** Dimmer while it may still change. */
const Word = memo(function Word({ text, isSettled }: { text: string; isSettled: boolean }) {
  return <span className={`transition-colors duration-300 animate-in fade-in ${isSettled ? "text-foreground" : "text-foreground/60"}`}>{text} </span>;
});

/** The first line of its newest message, read once per message. Null until then, and with the Mac off. */
function useReply({ threadId, attentionAt }: View, isWanted: boolean): string | null {
  const sdk = useSdk();
  const [reply, setReply] = useState<{ attentionAt: number | null; text: string } | null>(null);
  useEffect(() => {
    if (!isWanted || threadId === null) return;
    let isStale = false;
    sdk.threads.output({ threadId }).then(
      ({ output }) => {
        if (!isStale) setReply({ attentionAt, text: firstLine(output ?? "") });
      },
      () => {},
    );
    return () => {
      isStale = true;
    };
  }, [sdk, threadId, attentionAt, isWanted]);
  return reply?.attentionAt === attentionAt ? reply.text : null;
}

/** Skips its inline cards (`::director-scan{…}`). */
const firstLine = (text: string) =>
  text.split("\n").map((line) => stripMd(line.replace(/^\s*(?:#{1,6}|[-*•>]|\d+[.)])\s+/, "").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1"))).find((line) => line !== "" && !line.startsWith("::")) ?? "";
