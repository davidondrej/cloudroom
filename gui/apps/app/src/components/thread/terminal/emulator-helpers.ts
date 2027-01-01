import { buildTerminalWebSocketPath, type BuildTerminalWebSocketPathArgs } from "@cloudroom/client-core";
import { TERMINAL_DATA_MAX_BYTES } from "@cloudroom/domain";
import type { TerminalServerMessage, TerminalSession } from "@cloudroom/server-contract";
import type { ITheme, Terminal as TerminalEmulator } from "ghostty-web";
import {
  createLiveSelectionRectReader,
  type MessageProseSelection,
  type SelectionAnchor,
  type SelectionAnchorPoint,
} from "@/components/thread/timeline/SelectableMessageProse.js";
import { decodeBase64Bytes } from "@/lib/composer/image-previews";
import { buildBrowserWebSocketUrl } from "@/lib/net/socket-url";
import type { TerminalLinkTarget } from "./link-routing";

export const TERMINAL_FONT_FAMILY =
  '"JetBrainsMono Nerd Font Mono", "MesloLGS NF", "Symbols Nerd Font Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace';

const TAP_MAX_MS = 700;
const TAP_MAX_PX = 10;
const ANSI_THEME_KEYS = [
  "black", "red", "green", "yellow", "blue", "magenta", "cyan", "white",
  "brightBlack", "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan", "brightWhite",
] as const;

export type TerminalStatusNotice = "disconnected" | "exited";
export interface ReplayWriteGuard { suppressedWriteCount: number; }
export interface TouchPoint extends SelectionAnchorPoint { identifier: number; }
export interface TouchTapState { identifier: number; maximumMovementPx: number; startedAt: number; startPoint: SelectionAnchorPoint; }
export interface TerminalContextSnapshot { link: TerminalLinkTarget | null; selectionText: string; }

export function buildTerminalWebSocketUrl(args: BuildTerminalWebSocketPathArgs): string {
  return buildBrowserWebSocketUrl(buildTerminalWebSocketPath(args));
}

export function normalizeTerminalTitle({ title }: { title: string }): string | null {
  const cleaned = title.trim();
  if (!cleaned) return null;
  const hostPath = /^[^@\s:]+@[^:\s]+:(.+)$/u.exec(cleaned)?.[1]?.trimStart();
  if (hostPath && (hostPath === "~" || hostPath === "." || hostPath.startsWith("~/") || hostPath.startsWith("/") || hostPath.startsWith("./"))) {
    return null;
  }
  return cleaned.slice(0, 200);
}

export function shouldFocusTerminalAfterAsyncMount({
  currentFocusIsAvailable,
  hasExplicitFocusRequest,
  focusMovedDuringMount,
  isPanelOpen,
}: {
  currentFocusIsAvailable: boolean;
  hasExplicitFocusRequest: boolean;
  focusMovedDuringMount: boolean;
  isPanelOpen: boolean;
}): boolean {
  if (!isPanelOpen || (focusMovedDuringMount && currentFocusIsAvailable)) return false;
  return hasExplicitFocusRequest || !currentFocusIsAvailable;
}

export function startTerminalTouchFocusGesture(touches: readonly TouchPoint[], startedAt: number): TouchTapState | null {
  const pt = touches.length === 1 ? touches[0] : undefined;
  return pt ? { identifier: pt.identifier, maximumMovementPx: 0, startedAt, startPoint: { x: pt.x, y: pt.y } } : null;
}

export function updateTerminalTouchFocusGesture(gesture: TouchTapState | null, touches: readonly TouchPoint[]): TouchTapState | null {
  const pt = touches.length === 1 ? touches[0] : undefined;
  if (!gesture || !pt || pt.identifier !== gesture.identifier) return null;
  return { ...gesture, maximumMovementPx: Math.max(gesture.maximumMovementPx, Math.hypot(pt.x - gesture.startPoint.x, pt.y - gesture.startPoint.y)) };
}

export function focusTerminalFromTouchRelease({
  changedTouches,
  focus,
  gesture,
  releasedAt,
  remainingTouchCount,
}: {
  changedTouches: readonly TouchPoint[];
  focus: () => void;
  gesture: TouchTapState | null;
  releasedAt: number;
  remainingTouchCount: number;
}): boolean {
  if (remainingTouchCount !== 0) return false;
  const done = updateTerminalTouchFocusGesture(gesture, changedTouches);
  if (!done) return false;
  const dt = releasedAt - done.startedAt;
  if (dt < 0 || dt >= TAP_MAX_MS || done.maximumMovementPx > TAP_MAX_PX) return false;
  focus();
  return true;
}

type CssVarLookup = (name: string) => string | undefined;

export function resolveTerminalFontFamily(get: CssVarLookup): string {
  return get("--font-terminal")?.trim() || TERMINAL_FONT_FAMILY;
}

export function buildTerminalThemeFromCssColors(get: CssVarLookup): ITheme {
  const theme: ITheme = {
    background: get("--sidebar"),
    foreground: get("--foreground"),
    cursor: get("--foreground"),
    cursorAccent: get("--sidebar"),
    selectionBackground: get("--muted"),
  };
  ANSI_THEME_KEYS.forEach((key, idx) => {
    theme[key] = get(`--ansi-${idx}`);
  });
  return theme;
}

export function readTerminalThemeFromDom(): ITheme {
  if (typeof document === "undefined") return {};
  const probe = document.createElement("span");
  probe.style.cssText = "position:absolute;visibility:hidden;pointer-events:none;";
  document.body.appendChild(probe);
  const canvas = document.createElement("canvas");
  canvas.width = 1;
  canvas.height = 1;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const rootStyles = getComputedStyle(document.documentElement);
  try {
    return buildTerminalThemeFromCssColors((name) => {
      const raw = rootStyles.getPropertyValue(name).trim();
      if (!raw) return undefined;
      probe.style.color = raw;
      const computed = getComputedStyle(probe).color;
      if (!ctx) return computed;
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = computed;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
      return `rgb(${r}, ${g}, ${b})`;
    });
  } finally {
    probe.remove();
  }
}

export function readTerminalFontFromDom(): string {
  if (typeof document === "undefined") return TERMINAL_FONT_FAMILY;
  const styles = getComputedStyle(document.documentElement);
  return resolveTerminalFontFamily((name) => styles.getPropertyValue(name));
}

export function applyTerminalFontFamily(terminal: Pick<TerminalEmulator, "options">, fontFamily: string, scheduleFit: () => void): boolean {
  if (terminal.options.fontFamily === fontFamily) return false;
  terminal.options.fontFamily = fontFamily;
  scheduleFit();
  return true;
}

export function forceTerminalFontMeasurement(terminal: Pick<TerminalEmulator, "options">): void {
  const family = terminal.options.fontFamily;
  terminal.options.fontFamily = `${family} `;
  terminal.options.fontFamily = family;
}

export function observeTerminalFontLoading(
  fontSet: Pick<FontFaceSet, "ready" | "addEventListener" | "removeEventListener">,
  onFontsLoaded: () => void,
): () => void {
  let active = true;
  const notify = () => active && onFontsLoaded();
  fontSet.addEventListener("loadingdone", notify);
  void fontSet.ready.then(notify);
  return () => {
    active = false;
    fontSet.removeEventListener("loadingdone", notify);
  };
}

export function encodeTerminalInputChunks(value: string): string[] {
  const bytes = new TextEncoder().encode(value);
  const chunks: string[] = [];
  for (let start = 0; start < bytes.byteLength; start += TERMINAL_DATA_MAX_BYTES) {
    const slice = bytes.subarray(start, Math.min(start + TERMINAL_DATA_MAX_BYTES, bytes.byteLength));
    let bin = "";
    for (let i = 0; i < slice.length; i += 1) bin += String.fromCharCode(slice[i]!);
    chunks.push(btoa(bin));
  }
  return chunks;
}

export function forwardTerminalData({
  data,
  onInput,
  replayWriteState,
  sessionStatus,
}: {
  data: string;
  onInput: (dataBase64: string) => void;
  replayWriteState: ReplayWriteGuard;
  sessionStatus: TerminalSession["status"];
}): void {
  if (replayWriteState.suppressedWriteCount > 0 || sessionStatus !== "running") return;
  for (const chunk of encodeTerminalInputChunks(data)) onInput(chunk);
}

export function writeTerminalOutput({
  data,
  isReplay,
  replayWriteState,
  terminal,
}: {
  data: string | Uint8Array;
  isReplay: boolean;
  replayWriteState: ReplayWriteGuard;
  terminal: TerminalEmulator;
}): void {
  if (data.length === 0) return;
  if (!isReplay) {
    terminal.write(data);
    return;
  }
  replayWriteState.suppressedWriteCount += 1;
  terminal.write(data, () => {
    replayWriteState.suppressedWriteCount -= 1;
  });
}

export function writeDimStatusLine(terminal: TerminalEmulator, text: string): void {
  terminal.write(`\r\n\x1b[2m${text}\x1b[0m\r\n`);
}

const exitLine = (code: number | null) => (code === null ? "Terminal exited" : `Terminal exited with code ${code}`);

export function syncSessionStatusNotice(
  terminal: TerminalEmulator,
  session: TerminalSession,
  lastNoticeRef: { current: TerminalStatusNotice | null },
): void {
  if (session.status === "disconnected") {
    if (lastNoticeRef.current === "disconnected") return;
    lastNoticeRef.current = "disconnected";
    writeDimStatusLine(terminal, "Terminal disconnected");
  } else if (session.status === "exited") {
    if (lastNoticeRef.current === "exited") return;
    lastNoticeRef.current = "exited";
    writeDimStatusLine(terminal, exitLine(session.exitCode));
  } else {
    if (lastNoticeRef.current === "disconnected") writeDimStatusLine(terminal, "Terminal reconnected");
    lastNoticeRef.current = null;
  }
}

export function dispatchTerminalServerMessage({
  message,
  onSessionChange,
  replayNextSeq,
  replayWriteState,
  setReplayNextSeq,
  terminal,
}: {
  message: TerminalServerMessage;
  onSessionChange?: (session: TerminalSession) => void;
  replayNextSeq: number | null;
  replayWriteState: ReplayWriteGuard;
  setReplayNextSeq: (seq: number) => void;
  terminal: TerminalEmulator;
}): void {
  if (message.type === "attached") {
    onSessionChange?.(message.session);
    setReplayNextSeq(message.nextSeq);
  } else if (message.type === "session-updated") {
    onSessionChange?.(message.session);
  } else if (message.type === "output") {
    writeTerminalOutput({
      data: decodeBase64Bytes(message.chunk.dataBase64),
      isReplay: replayNextSeq !== null && message.chunk.seq < replayNextSeq,
      replayWriteState,
      terminal,
    });
  } else if (message.type === "error") {
    writeDimStatusLine(terminal, `Terminal error: ${message.message}`);
  } else if (message.type === "exited") {
    onSessionChange?.(message.session);
    writeDimStatusLine(terminal, exitLine(message.session.exitCode));
  }
}

export function captureTerminalContextMenuState({
  link,
  terminal,
}: {
  link: TerminalLinkTarget | null;
  terminal: Pick<TerminalEmulator, "getSelection"> | null;
}): TerminalContextSnapshot {
  return { link, selectionText: terminal?.getSelection() ?? "" };
}

export function buildTerminalSelection(el: HTMLElement, text: string, anchor: SelectionAnchor | null): MessageProseSelection | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const rect = anchor ? new DOMRect(anchor.point.x, anchor.point.y, 0, 0) : el.getBoundingClientRect();
  return {
    text: trimmed,
    copyText: text,
    rect,
    anchorElement: el,
    getAnchorRect: createLiveSelectionRectReader({ anchor, anchorElement: el, rect }),
    ...(anchor ? { anchorPoint: anchor.point, anchorSide: anchor.side } : undefined),
  };
}

export function hasNonZeroBox(el: HTMLElement, entries?: readonly ResizeObserverEntry[]): boolean {
  const r = entries?.[0]?.contentRect;
  return (r?.width ?? el.clientWidth) > 0 && (r?.height ?? el.clientHeight) > 0;
}
