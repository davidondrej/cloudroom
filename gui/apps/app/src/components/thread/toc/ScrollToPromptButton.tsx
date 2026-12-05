import { useEffect, useMemo, useRef, useState } from "react";
import type { TimelineRow } from "@cloudroom/server-contract";
import { splitMessageContextSegments } from "@cloudroom/client-core";
import { Icon } from "@cloudroom/shared-ui/icon";
import { loopRun } from "@/components/thread/timeline/LoopRunMarker";
import {
  getTopVisibleTimelineRow,
  useBottomAnchoredScroll,
} from "@/components/ui/bottom-anchored-scroll-body.js";

interface Prompt {
  id: string;
  seq: number;
  label: string;
}

const SHOW_AFTER_UP_PX = 8;
const HIDE_AFTER_DOWN_PX = 4;
const NOISE_PX = 2;
const BOTTOM_PX = 4;
const MOUNT_WAIT_FRAMES = 10;
const MIN_SCROLL_MS = 80;
const MAX_SCROLL_MS = 160;
const SCROLL_PX_PER_MS = 8;

/** Prompts the user typed (not system, agent, or loop messages), in timeline order. */
function buildPrompts(rows: readonly TimelineRow[]): Prompt[] {
  const prompts: Prompt[] = [];
  for (const row of rows) {
    if (
      row.kind !== "conversation" ||
      row.role !== "user" ||
      row.initiator !== "user" ||
      loopRun(row.text) !== null
    ) {
      continue;
    }
    prompts.push({
      id: row.id,
      seq: row.sourceSeqStart,
      label: promptLabel(row.text),
    });
  }
  return prompts;
}

/** First line of the typed text, without "Add to chat" context blocks. */
function promptLabel(text: string): string {
  for (const segment of splitMessageContextSegments(text)) {
    if (segment.kind !== "text") continue;
    const line = segment.text.split("\n").find((part) => part.trim());
    if (line) return line.trim();
  }
  return "Attachment";
}

/** The last prompt at or before a timeline position. */
function promptAtOrBefore(prompts: readonly Prompt[], seq: number) {
  let low = 0;
  let high = prompts.length - 1;
  let found: Prompt | null = null;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const prompt = prompts[mid]!;
    if (prompt.seq <= seq) {
      found = prompt;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return found;
}

function findRow(scroll: HTMLElement, id: string): HTMLElement | null {
  const value = id.replace(/["\\]/g, "\\$&");
  return scroll.querySelector(`[data-timeline-row-id="${value}"]`);
}

/** The prompt behind the top visible row, if that prompt is scrolled out of view. */
function findHiddenPrompt(
  scroll: HTMLElement,
  topRow: HTMLElement,
  prompts: readonly Prompt[],
) {
  const seq = Number(topRow.dataset.timelineRowSeq);
  const prompt = Number.isFinite(seq) ? promptAtOrBefore(prompts, seq) : null;
  if (!prompt) return null;
  // Windowing unmounts far rows; an unmounted earlier prompt is above the viewport.
  const row = findRow(scroll, prompt.id);
  const bubble = row?.querySelector("[data-user-message-bubble]") ?? row;
  const scrollTop = scroll.getBoundingClientRect().top;
  return bubble && bubble.getBoundingClientRect().bottom > scrollTop
    ? null
    : prompt;
}

/** Scrolls `rowId` to the top of `scroll` at constant speed; returns a cancel function. */
function scrollToRowLinear(
  scroll: HTMLElement,
  rowId: string,
  onDone: () => void,
): () => void {
  const abort = new AbortController();
  let frame = 0;
  let waits = 0;
  let prev = 0;
  let end = 0;

  const finish = () => {
    if (abort.signal.aborted) return;
    abort.abort();
    cancelAnimationFrame(frame);
    onDone();
  };
  for (const type of ["wheel", "touchstart", "pointerdown"] as const) {
    scroll.addEventListener(type, finish, {
      passive: true,
      signal: abort.signal,
    });
  }

  const tick = () => {
    if (abort.signal.aborted) return;
    const row = findRow(scroll, rowId);
    if (!row) {
      if (end > 0 || ++waits >= MOUNT_WAIT_FRAMES) return finish();
      frame = requestAnimationFrame(tick);
      return;
    }
    const remaining =
      row.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
    if (end === 0) {
      const reduceMotion =
        window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ??
        false;
      if (reduceMotion || Math.abs(remaining) <= 1) {
        scroll.scrollTop += remaining;
        return finish();
      }
      prev = performance.now();
      end =
        prev +
        Math.min(
          MAX_SCROLL_MS,
          Math.max(MIN_SCROLL_MS, Math.abs(remaining) / SCROLL_PX_PER_MS),
        );
      frame = requestAnimationFrame(tick);
      return;
    }
    const now = performance.now();
    const prevLeft = end - prev;
    const dt = Math.max(0, now - prev);
    prev = now;
    if (now >= end || prevLeft <= 0 || Math.abs(remaining) <= 1) {
      scroll.scrollTop += remaining;
      return finish();
    }
    const delta = remaining * Math.min(1, dt / prevLeft);
    const before = scroll.scrollTop;
    scroll.scrollTop += delta;
    if (Math.abs(scroll.scrollTop - before) < 0.5 && Math.abs(delta) >= 1) {
      return finish();
    }
    frame = requestAnimationFrame(tick);
  };

  tick();
  return finish;
}

// Once the user scrolls up, shows the prompt behind the reply they are
// reading, at the top right of the message column. Click to jump to it.
export function ScrollToPromptButton({
  timelineRows,
  onNavigateToRow,
}: {
  timelineRows: readonly TimelineRow[];
  onNavigateToRow?: (rowId: string) => void;
}) {
  const bottomAnchor = useBottomAnchoredScroll();
  const getScrollElement = bottomAnchor?.getScrollElement;
  const prompts = useMemo(() => buildPrompts(timelineRows), [timelineRows]);
  const promptsRef = useRef(prompts);
  useEffect(() => {
    promptsRef.current = prompts;
  }, [prompts]);
  const [promptId, setPromptId] = useState<string | null>(null);
  // Scroll tracking shared by the listener and the click handler.
  const trackRef = useRef({
    up: false,
    upPx: 0,
    top: 0,
    row: null as HTMLElement | null,
    rowTop: 0,
    cancel: null as (() => void) | null,
  });

  useEffect(() => {
    const scroll = getScrollElement?.();
    if (!scroll) return;
    const track = trackRef.current;
    track.top = scroll.scrollTop;
    track.row = null;
    const onScroll = () => {
      const areaTop = scroll.getBoundingClientRect().top;
      const row = getTopVisibleTimelineRow(scroll);
      const rowTop = row ? row.getBoundingClientRect().top - areaTop : 0;
      // Windowing and scroll anchoring shift scrollTop without moving the
      // content, so measure how far the last top row moved on screen instead.
      const ref = track.row?.isConnected ? track.row : null;
      const dy = ref
        ? track.rowTop - (ref.getBoundingClientRect().top - areaTop)
        : scroll.scrollTop - track.top;
      track.top = scroll.scrollTop;
      track.row = row;
      track.rowTop = rowTop;
      if (track.cancel) return;
      const atBottom =
        scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop <=
        BOTTOM_PX;
      if (atBottom || dy >= HIDE_AFTER_DOWN_PX) {
        track.up = false;
        track.upPx = 0;
      } else if (dy >= NOISE_PX) {
        track.upPx = 0;
      } else if (dy <= -NOISE_PX) {
        track.upPx -= dy;
        if (track.upPx >= SHOW_AFTER_UP_PX) track.up = true;
      }
      const prompt =
        track.up && row
          ? findHiddenPrompt(scroll, row, promptsRef.current)
          : null;
      setPromptId(prompt?.id ?? null);
    };
    scroll.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      track.cancel?.();
      scroll.removeEventListener("scroll", onScroll);
    };
  }, [getScrollElement]);

  const activePrompt = promptId
    ? (prompts.find((prompt) => prompt.id === promptId) ?? null)
    : null;

  if (!bottomAnchor || !activePrompt) return null;

  const jump = () => {
    const scroll = getScrollElement?.();
    if (!scroll) return;
    const track = trackRef.current;
    track.cancel?.();
    track.up = false;
    track.upPx = 0;
    setPromptId(null);
    onNavigateToRow?.(activePrompt.id);
    let done = false;
    const cancel = scrollToRowLinear(scroll, activePrompt.id, () => {
      done = true;
      track.cancel = null;
      track.top = scroll.scrollTop;
      track.row = null;
    });
    if (!done) track.cancel = cancel;
  };

  return (
    <div className="pointer-events-none absolute inset-x-0 top-0">
      {/* Same width and padding as PageShell's message column. */}
      <div className="mx-auto flex w-full max-w-[760px] justify-end px-4 pt-3">
        <button
          type="button"
          onClick={jump}
          aria-label={`Scroll to your message: ${activePrompt.label}`}
          className="pointer-events-auto flex h-8 min-w-0 max-w-96 cursor-pointer items-center gap-1.5 rounded-full bg-[color-mix(in_oklab,var(--foreground)_8%,var(--background))] pr-3.5 pl-2.5 text-[13px] text-foreground/80 shadow-message transition-colors duration-100 hover:bg-primary hover:text-primary-foreground active:scale-95 motion-reduce:transition-none"
        >
          <Icon name="ArrowUp" className="size-3.5 shrink-0" />
          <span className="truncate">{activePrompt.label}</span>
        </button>
      </div>
    </div>
  );
}
