import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { TerminalWebSocketTransport } from "@cloudroom/client-core";
import type { TerminalSession } from "@cloudroom/server-contract";
import type { FitAddon, Terminal as TerminalEmulator } from "ghostty-web";
import { useAppCommandKeyDispatch } from "@/components/commands/AppCommandProvider";
import { useAppThemeEpoch } from "@/hooks/useAppTheme";
import { usePreferredTheme } from "@/hooks/useTheme";
import {
  applyTerminalFontFamily,
  buildTerminalWebSocketUrl,
  dispatchTerminalServerMessage,
  forceTerminalFontMeasurement,
  forwardTerminalData,
  hasNonZeroBox,
  observeTerminalFontLoading,
  readTerminalFontFromDom,
  readTerminalThemeFromDom,
  shouldFocusTerminalAfterAsyncMount,
  syncSessionStatusNotice,
  writeDimStatusLine,
  type ReplayWriteGuard,
  type TerminalStatusNotice,
} from "./emulator-helpers";
import { replaceTerminalLinkProviders, routeTerminalLinks, wrappedUrlLinks, type TerminalLinkTarget } from "./link-routing";

export interface UseTerminalMountArgs {
  autoFocus: boolean;
  containerRef: RefObject<HTMLDivElement | null>;
  isPanelOpen: boolean;
  isPointerDownRef: RefObject<boolean>;
  onAutoFocusHandled?: () => void;
  onHoverLink: (target: TerminalLinkTarget | null) => void;
  onLinkActivate: (target: TerminalLinkTarget) => void;
  onSelectionChanged: () => void;
  onSessionChange?: (session: TerminalSession) => void;
  onTitleChange?: (title: string) => void;
  session: TerminalSession;
}

export function useTerminalMount(args: UseTerminalMountArgs): RefObject<TerminalEmulator | null> {
  const { autoFocus, containerRef, isPanelOpen, isPointerDownRef, onHoverLink, onLinkActivate, session } = args;
  const terminalRef = useRef<TerminalEmulator | null>(null);
  const fitRef = useRef<(() => void) | null>(null);
  const lastNoticeRef = useRef<TerminalStatusNotice | null>(null);

  const preferredTheme = usePreferredTheme();
  const themeEpoch = useAppThemeEpoch();
  const dispatchShortcut = useAppCommandKeyDispatch();
  const liveRef = useRef({ ...args, dispatchShortcut });
  useLayoutEffect(() => {
    liveRef.current = { ...args, dispatchShortcut };
  });

  useEffect(() => {
    const host = containerRef.current;
    if (!host) return;

    const initialFocus = document.activeElement;
    let alive = true;
    let transport: TerminalWebSocketTransport | null = null;
    let emulator: TerminalEmulator | null = null;
    let fitAddon: FitAddon | null = null;
    let replayNextSeq: number | null = null;
    const replayGuard: ReplayWriteGuard = { suppressedWriteCount: 0 };
    let fitRaf: number | null = null;
    let selRaf: number | null = null;
    let resizeObs: ResizeObserver | null = null;
    let selSub: { dispose: () => void } | null = null;
    let stopFonts: (() => void) | null = null;

    const boot = async () => {
      const { FitAddon: FitCtor, Ghostty, OSC8LinkProvider, Terminal, UrlRegexProvider } = await import("ghostty-web");
      // Its own instance: in a shared one, a closed terminal can break the next (#681).
      const ghostty = await Ghostty.load();
      if (!alive) return;

      emulator = new Terminal({
        convertEol: true,
        cursorBlink: true,
        fontFamily: readTerminalFontFromDom(),
        fontSize: 12,
        ghostty,
        scrollback: 10_000,
        theme: readTerminalThemeFromDom(),
      });
      terminalRef.current = emulator;
      fitAddon = new FitCtor();
      emulator.loadAddon(fitAddon);

      const focusNow = document.activeElement;
      emulator.open(host);

      // App shortcuts win over the shell (#2218). Plain keys, Escape and
      // Ctrl+letter (Ctrl+C, Ctrl+W, Ctrl+R) always reach the shell.
      emulator.attachCustomKeyEventHandler(
        (ev) => (ev.metaKey || ev.altKey || (ev.ctrlKey && ev.shiftKey)) && liveRef.current.dispatchShortcut(ev),
      );

      const linkCb = {
        onActivate: onLinkActivate,
        onHover: (target: TerminalLinkTarget | null) => {
          if (alive) onHoverLink(target);
        },
      };
      replaceTerminalLinkProviders(emulator, [
        routeTerminalLinks(new OSC8LinkProvider(emulator), "osc8", linkCb),
        routeTerminalLinks(wrappedUrlLinks(emulator, UrlRegexProvider), "detected-url", linkCb),
      ]);
      syncSessionStatusNotice(emulator, liveRef.current.session, lastNoticeRef);

      const performFit = () => {
        if (!fitAddon || !emulator || !hasNonZeroBox(host)) return;
        fitAddon.fit();
        transport?.sendResize(emulator.cols, emulator.rows);
      };
      const scheduleFit = () => {
        if (fitRaf !== null) return;
        fitRaf = window.requestAnimationFrame(() => {
          fitRaf = null;
          performFit();
        });
      };

      performFit();
      fitRef.current = scheduleFit;
      if (document.fonts) {
        stopFonts = observeTerminalFontLoading(document.fonts, () => {
          if (!emulator) return;
          forceTerminalFontMeasurement(emulator);
          scheduleFit();
        });
      }

      const focusAvailable = focusNow !== null && focusNow !== document.body && focusNow.isConnected;
      if (
        shouldFocusTerminalAfterAsyncMount({
          currentFocusIsAvailable: focusAvailable,
          hasExplicitFocusRequest: liveRef.current.autoFocus,
          focusMovedDuringMount: focusNow !== initialFocus,
          isPanelOpen: liveRef.current.isPanelOpen,
        })
      ) {
        emulator.focus();
        liveRef.current.onAutoFocusHandled?.();
      } else if (focusNow instanceof HTMLElement && focusNow !== document.body) {
        focusNow.focus({ preventScroll: true });
      } else {
        emulator.blur();
      }

      const term = emulator;
      let openedOnce = false;
      let showingReconnect = false;
      const ws = new TerminalWebSocketTransport({
        url: buildTerminalWebSocketUrl({ terminalId: session.id }),
        shouldReconnect: () => alive && liveRef.current.session.status !== "exited",
        onConnectionState(state) {
          if (!alive) return;
          if (state === "reconnecting" && !showingReconnect) {
            showingReconnect = true;
            writeDimStatusLine(term, "Terminal connection lost; reconnecting...");
          } else if (state === "open") {
            if (openedOnce && showingReconnect) writeDimStatusLine(term, "Terminal reconnected");
            openedOnce = true;
            showingReconnect = false;
          }
        },
        onInputOverflow: (max) => writeDimStatusLine(term, `Terminal input queue is full (${max} bytes); input was not sent`),
        onInvalidMessage: () => writeDimStatusLine(term, "Terminal received an invalid server message"),
        onSequenceGap: () => {
          term.reset();
          writeDimStatusLine(term, "Some terminal output was unavailable after reconnect");
        },
        onMessage: (message) =>
          dispatchTerminalServerMessage({
            message,
            onSessionChange: liveRef.current.onSessionChange,
            replayNextSeq,
            replayWriteState: replayGuard,
            setReplayNextSeq: (next) => {
              replayNextSeq = next;
            },
            terminal: term,
          }),
      });
      transport = ws;
      ws.sendResize(term.cols, term.rows);
      ws.start();

      term.onData((data) =>
        forwardTerminalData({ data, onInput: (b64) => ws.sendInput(b64), replayWriteState: replayGuard, sessionStatus: liveRef.current.session.status }),
      );
      term.onTitleChange((title) => {
        if (replayGuard.suppressedWriteCount === 0 && liveRef.current.session.status === "running") {
          liveRef.current.onTitleChange?.(title);
        }
      });
      selSub = term.onSelectionChange(() => {
        if (isPointerDownRef.current || selRaf !== null) return;
        selRaf = window.requestAnimationFrame(() => {
          selRaf = null;
          liveRef.current.onSelectionChanged();
        });
      });
      resizeObs = new ResizeObserver((entries) => {
        if (hasNonZeroBox(host, entries)) scheduleFit();
      });
      resizeObs.observe(host);
    };

    void boot().catch((err) => {
      if (alive) host.textContent = err instanceof Error ? err.message : String(err);
    });

    return () => {
      alive = false;
      stopFonts?.();
      if (fitRaf !== null) window.cancelAnimationFrame(fitRaf);
      if (selRaf !== null) window.cancelAnimationFrame(selRaf);
      resizeObs?.disconnect();
      selSub?.dispose();
      transport?.dispose();
      emulator?.dispose();
      terminalRef.current = null;
      fitRef.current = null;
    };
  }, [containerRef, isPointerDownRef, onHoverLink, onLinkActivate, preferredTheme, session.id, session.threadId, themeEpoch]);

  useEffect(() => {
    if (!isPanelOpen || !autoFocus) return;
    if (terminalRef.current) {
      terminalRef.current.focus();
      liveRef.current.onAutoFocusHandled?.();
    }
    fitRef.current?.();
  }, [autoFocus, isPanelOpen]);

  useEffect(() => {
    if (terminalRef.current) syncSessionStatusNotice(terminalRef.current, session, lastNoticeRef);
  }, [session]);

  useEffect(() => {
    if (terminalRef.current) applyTerminalFontFamily(terminalRef.current, readTerminalFontFromDom(), () => fitRef.current?.());
  }, [preferredTheme, themeEpoch]);

  return terminalRef;
}
