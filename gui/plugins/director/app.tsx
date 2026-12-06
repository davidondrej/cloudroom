import { useCallback, useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { definePluginApp, experimental_ProviderModelPicker as AgentPicker, useRoomContext, useRoomNavigate, useSidebarSplitLayout } from "@cloudroom/plugin-sdk/app";
import { Button } from "@cloudroom/shared-ui/button";
import { Checkbox } from "@cloudroom/shared-ui/checkbox";
import { Icon } from "@cloudroom/shared-ui/icon";
import { Input } from "@cloudroom/shared-ui/input";
import { Switch } from "@cloudroom/shared-ui/switch";
import { COLORS, COMPACT_MAX, COMPACT_MIN, COMPACT_PRESETS, CompactPercent, Glyph, ICONS, INTERVALS, Meter, Minutes, Prompt, SLOT, Tile, USAGE_GUARDS, WeakModel, message, taught, timeLeft, usageGuardHint, useDirector, useSettings } from "./src/parts.js";
import { Discovery } from "./src/discovery.js";
import { LearningsDialog, lessonsCount } from "./src/learnings-view.js";
import { DirectorLogsHost, type DirectorMode } from "./src/logs-view.js";
import { DirectorModal } from "./src/modal.js";
import { DirectorModeCard } from "./src/mode-card.js";
import { DirectorScanCard } from "./src/scan-card.js";
import { DirectorTour } from "./src/tour.js";

/** Minutes the user was there while the Director waited, at which its icon nudges. Then it stays quiet (David, 2026-12-03). */
const NUDGES = [1, 3, 10];
const NUDGE_TICK_MS = 5_000;
/** Two rounds of the 1300 ms animation. */
const NUDGE_MS = 2_700;

/** True while the user can see the Director's row: the window is visible and focused, and the row is not hidden or behind a closed drawer. */
function present(): boolean {
  const slot = document.querySelector(SLOT);
  return slot !== null && document.visibilityState === "visible" && document.hasFocus() && slot.closest("[inert]") === null && slot.checkVisibility?.({ visibilityProperty: true }) !== false;
}

/** The nudge that is playing (1, 2 or 3), or 0. `since` is when the Director began to wait, or null; a new wait starts over. */
function useNudge(since: number | null): number {
  const [playing, setPlaying] = useState(0);
  useEffect(() => {
    if (since === null || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    let there = 0;
    let seen = Date.now();
    let done = 0;
    let rest: number | undefined;
    const timer = window.setInterval(() => {
      const next = NUDGES[done];
      if (next === undefined) {
        window.clearInterval(timer);
      } else if (present()) {
        const gap = Date.now() - seen;
        seen += gap;
        // A minute or more away (another app, sleep, a closed sidebar) plays the next nudge now.
        there = gap >= 60_000 ? Math.max(there, next * 60_000) : there + gap;
        if (there >= next * 60_000) {
          setPlaying(++done);
          window.clearTimeout(rest);
          // Cleared once it has played, so a redrawn sidebar never replays it.
          rest = window.setTimeout(() => setPlaying(0), NUDGE_MS);
        }
      }
    }, NUDGE_TICK_MS);
    return () => {
      window.clearInterval(timer);
      window.clearTimeout(rest);
      setPlaying(0);
    };
  }, [since]);
  return playing;
}

/** The nudge: the rank lights up from the bottom chevron to the star, twice. Any other icon pulses twice. */
const NUDGE_CSS = `@media (prefers-reduced-motion: no-preference) {
  @keyframes director-low { 0%, 42%, 100% { stroke: currentColor; transform: none; filter: none } 16% { stroke: var(--director-lit); transform: translateY(-1px); filter: drop-shadow(0 0 2px var(--director-tint)) } }
  @keyframes director-high { 0%, 14%, 58%, 100% { stroke: currentColor; transform: none; filter: none } 32% { stroke: var(--director-lit); transform: translateY(-1px); filter: drop-shadow(0 0 2px var(--director-tint)) } }
  @keyframes director-star { 0%, 30%, 84%, 100% { stroke: currentColor; transform: none; filter: none } 52% { stroke: var(--director-lit); transform: scale(1.22); filter: drop-shadow(0 0 3px var(--director-tint)) } }
  @keyframes director-pulse { 50% { color: var(--director-lit); transform: scale(1.22); filter: drop-shadow(0 0 3px var(--director-tint)) } }
  [data-director-nudge] { --director-lit: var(--foreground) }
  .dark [data-director-nudge] { --director-lit: #fff }
  [data-director-nudge="rank"] svg { overflow: visible }
  [data-director-nudge="rank"] path { transform-box: fill-box; transform-origin: center; animation: 1300ms ease-in-out 2 both }
  [data-director-nudge="rank"] path:nth-child(3) { animation-name: director-low }
  [data-director-nudge="rank"] path:nth-child(2) { animation-name: director-high }
  [data-director-nudge="rank"] path:nth-child(1) { animation-name: director-star }
  [data-director-nudge="icon"] { animation: director-pulse 1300ms ease-in-out 2 }
}`;

const MAX_BARS = 5;
const HOVER_OPEN_MS = 160;
const DIGEST_VERB = { unblocked: "unblocked", retried: "retried", needs_you: "left for you" } as const;

const formatClock = (at: number) =>
  new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });

function digestHeader(acted: number, needsYou: number): string {
  if (acted > 0 && needsYou > 0) return `${acted} acted · ${needsYou} left for you`;
  if (acted > 0) return `Acted on ${acted} ${acted === 1 ? "thread" : "threads"}`;
  return `${needsYou} left for you`;
}
/** The sidebar row above Pinned. It opens the Director's thread. */
function Row() {
  const { rpc, view, setView, refresh } = useDirector();
  const navigate = useRoomNavigate();
  const { threadId: activeThreadId } = useRoomContext();
  const splitLayout = useSidebarSplitLayout();
  const [slot, setSlot] = useState<Element | null>(null);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [settings, setSettings] = useState(false);
  const [mode, setMode] = useState<DirectorMode>("agent");
  const [digestRect, setDigestRect] = useState<DOMRect | null>(null);
  const rowRef = useRef<HTMLDivElement | null>(null);
  // The tour points at the row, so it needs the element in state, not only in the ref.
  const [rowEl, setRowEl] = useState<HTMLDivElement | null>(null);
  // Turning it on already ends the tour on the server, so this keeps it up until its thread opens, or to show why it failed.
  const [turningOn, setTurningOn] = useState(false);
  const setRow = useCallback((el: HTMLDivElement | null) => {
    rowRef.current = el;
    setRowEl(el);
  }, []);
  const hoverTimerRef = useRef<number | null>(null);
  const openingInBackground = useRef(false);
  const activeThreadIdRef = useRef(activeThreadId);
  useEffect(() => {
    activeThreadIdRef.current = activeThreadId;
  }, [activeThreadId]);

  const closeDigest = () => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    setDigestRect(null);
  };

  useEffect(() => () => {
    if (hoverTimerRef.current !== null) window.clearTimeout(hoverTimerRef.current);
  }, []);

  // The sidebar remounts its slot on its own (Settings swaps it out), so follow it the moment it changes,
  // not on a timer, or the row vanishes briefly.
  useEffect(() => {
    let current: Element | null = null;
    const find = () => {
      if (current?.isConnected) return;
      const next = document.querySelector(SLOT);
      if (next === current) return;
      current = next;
      setSlot(next);
    };
    find();
    const observer = new MutationObserver(find);
    observer.observe(document.body, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, []);

  const threadId = view?.threadId ?? null;
  const active = threadId !== null && activeThreadId === threadId;
  const visible = active || (threadId !== null && (splitLayout?.panes.some((pane) => pane.threadId === threadId) ?? false));
  // Leaving the Director's thread means it was read, so the unread indicator is asked for again.
  useEffect(() => {
    if (!visible) refresh();
  }, [visible, refresh]);

  // While unread and not open, the Director waits for the user, so its icon nudges now and then.
  const nudge = useNudge(view?.unread === true && !view.running && !visible ? view.attentionAt : null);

  const learning = view ? taught(view) : null;
  const unreadActivity = view?.unreadActivity;
  const acted = unreadActivity?.acted ?? 0;
  const needsYou = unreadActivity?.needsYou ?? 0;
  const totalUnread = acted + needsYou;
  const showBars = Boolean(view && !view.running && !learning?.asking && view.unread && !visible && totalUnread > 0);

  useEffect(() => {
    if ((!showBars || settings) && hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  }, [showBars, settings]);

  useEffect(() => {
    if (digestRect === null) return;
    const hide = () => setDigestRect(null);
    window.addEventListener("scroll", hide, true);
    window.addEventListener("resize", hide);
    return () => {
      window.removeEventListener("scroll", hide, true);
      window.removeEventListener("resize", hide);
    };
  }, [digestRect]);

  const byline = view ? <Byline threadId={view.threadId} icon={view.config.icon} color={view.config.color} /> : null;
  const logsHost = view?.threadId ? <DirectorLogsHost threadId={view.threadId} active={visible} color={view.config.color} mode={mode} onModeChange={setMode} /> : null;
  if (slot === null || view === null || learning === null) return <>{byline}{logsHost}</>;
  const { config } = view;
  const open = () => {
    closeDigest();
    if (active && mode === "logs") {
      setMode("agent");
      return;
    }
    if (view.unread) setMode("agent");
    setError(null);
    // Navigate immediately when the thread already exists; reconcile in the background.
    if (threadId !== null) {
      navigate.toThread(threadId);
      if (openingInBackground.current) return;
      openingInBackground.current = true;
      rpc
        .call("open", null)
        .then(
          ({ threadId: id }) => {
            if (id !== threadId && activeThreadIdRef.current === threadId) {
              navigate.toThread(id, { replace: true });
            }
          },
          (cause: unknown) => {
            if (activeThreadIdRef.current === threadId) setError(message(cause));
          },
        )
        .finally(() => {
          openingInBackground.current = false;
        });
      return;
    }
    setOpening(true);
    rpc
      .call("open", null)
      .then(({ threadId: id }) => navigate.toThread(id), (cause: unknown) => setError(message(cause)))
      .finally(() => setOpening(false));
  };

  // The tour's last step: turn it on, then into its thread, where it introduces itself (ADR 20261206-222158).
  // Hidden at once, so a failed call can't leave the page dimmed.
  const endTour = () => {
    setTurningOn(false);
    setView((prev) => prev && { ...prev, tour: false });
    void rpc.call("endTour", null).then(setView, () => {});
  };
  const turnOn = async () => {
    setTurningOn(true);
    const was = view?.config.ping ?? false;
    await rpc.call("save", { ping: true });
    // A failed start puts the timer back, so "Later" leaves it as it was.
    const { threadId: id } = await rpc.call("open", null).catch(async (cause: unknown) => {
      await rpc.call("save", { ping: was }).catch(() => {});
      throw cause;
    });
    setMode("agent");
    navigate.toThread(id);
    endTour();
  };

  // The row is lit from the left in the Director's color, and fades into the sidebar (David, 2026-11-27).
  // After graduation, the glow warms gently as unreviewed actions accumulate (David, 2026-12-03).
  const tint = config.color || "var(--primary)";
  const ink = `color-mix(in oklab, ${tint} 65%, var(--foreground))`;
  const glow = (share: string) => `color-mix(in oklab, ${tint} var(${share}), var(--sidebar))`;
  const glowTone =
    active || settings
      ? "[--director-near:46%] [--director-mid:20%]"
      : view.running
        ? "[--director-near:38%] [--director-mid:15%] hover:[--director-near:46%] hover:[--director-mid:20%]"
        : !config.ping && !opening && !(view.unread && !visible)
          ? "[--director-near:22%] [--director-mid:7%] hover:[--director-near:36%] hover:[--director-mid:14%]"
          : learning.asking
            ? "[--director-near:34%] [--director-mid:12%] hover:[--director-near:46%] hover:[--director-mid:20%]"
            : showBars && totalUnread >= MAX_BARS
              ? "[--director-near:54%] [--director-mid:25%]"
              : showBars && totalUnread >= 3
                ? "[--director-near:46%] [--director-mid:20%] hover:[--director-near:52%] hover:[--director-mid:23%]"
                : showBars || (view.unread && !visible)
                  ? "[--director-near:36%] [--director-mid:14%] hover:[--director-near:46%] hover:[--director-mid:20%]"
                  : "[--director-near:24%] [--director-mid:8%] hover:[--director-near:42%] hover:[--director-mid:18%]";

  // Reserve gray bars for left-for-you items first so overflow never pushes them off (David, 2026-12-03).
  const shownNeeds = Math.min(needsYou, MAX_BARS);
  const shownActed = Math.min(acted, MAX_BARS - shownNeeds);
  const overflow = totalUnread > MAX_BARS;
  const extraCount = Math.max(0, totalUnread - (unreadActivity?.items.length ?? 0));

  const onPointerEnter = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "touch" || !showBars || settings) return;
    if (hoverTimerRef.current !== null) window.clearTimeout(hoverTimerRef.current);
    hoverTimerRef.current = window.setTimeout(() => {
      hoverTimerRef.current = null;
      if (rowRef.current) setDigestRect(rowRef.current.getBoundingClientRect());
    }, HOVER_OPEN_MS);
  };

  return (
    <>
      {createPortal(
        // The mark puts the row inside the plugin's own stylesheet scope.
        // 10px below: the sticky label under it paints a 10px sidebar-colored strip above itself.
        <div className="mb-2.5" data-room-plugin="director">
          <div
            ref={setRow}
            onPointerEnter={onPointerEnter}
            onPointerLeave={closeDigest}
            className={`room-sidebar-hover-actions-row group/director relative flex h-[var(--room-sidebar-row-height)] items-center rounded-md text-sm text-sidebar-foreground max-md:pointer-coarse:h-[var(--room-sidebar-row-height-coarse)] ${glowTone}`}
            style={{ backgroundImage: `linear-gradient(90deg, ${glow("--director-near")} 0%, ${glow("--director-mid")} 55%, var(--sidebar) 100%)` }}
          >
            <button type="button" data-director-thread-id={threadId ?? undefined} onClick={open} disabled={opening} aria-label="Open the Director" className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md pl-2 pr-2.5">
              {/* A new key restarts the animation. */}
              <span key={nudge} data-director-nudge={nudge ? (config.icon === "Rank" ? "rank" : "icon") : undefined} className="flex shrink-0 items-center text-sm leading-none" style={{ color: ink, "--director-tint": tint } as CSSProperties} aria-hidden="true">
                <Glyph icon={config.icon} size={16} />
              </span>
              <span className="min-w-0 flex-1 truncate text-left font-medium text-foreground">Director</span>
              <span
                className={`flex shrink-0 items-center max-md:pointer-coarse:mr-9 ${
                  showBars
                    ? `transition-[margin] duration-150 group-hover/director:mr-6 ${settings ? "mr-6" : ""}`
                    : `group-hover/director:opacity-0 ${settings ? "opacity-0" : ""}`
                }`}
              >
                {view.running ? (
                  <Icon name="Loading" className="-mr-1 size-4 animate-spin max-md:pointer-coarse:-mr-0.5 max-md:pointer-coarse:size-5" style={{ color: ink }} aria-label="Director is working" />
                ) : showBars ? (
                  <span className="inline-flex items-center gap-[3.5px]" aria-label={digestHeader(acted, needsYou)}>
                    {Array.from({ length: shownActed }).map((_, i) => (
                      <span
                        key={`a-${i}`}
                        className="h-[11px] w-[2.5px] rounded-full"
                        style={{
                          background: ink,
                          boxShadow: i === shownActed - 1 && shownNeeds === 0 ? `0 0 6px color-mix(in oklab, ${tint} 70%, transparent)` : undefined,
                        }}
                      />
                    ))}
                    {Array.from({ length: shownNeeds }).map((_, i) => (
                      <span
                        key={`n-${i}`}
                        className="h-[11px] w-[2.5px] rounded-full"
                        style={{ background: "var(--subtle-foreground)" }}
                      />
                    ))}
                    {overflow ? (
                      <span
                        className="ml-0.5 font-mono text-[11px] font-semibold leading-none"
                        style={{ color: shownNeeds > 0 ? "var(--subtle-foreground)" : ink }}
                      >
                        +
                      </span>
                    ) : null}
                  </span>
                ) : view.unread && !visible ? (
                  <span className="size-1.5 rounded-full" style={{ background: ink }} aria-label="New from the Director" />
                ) : !config.ping && !opening ? (
                  // Off: say so, so nobody waits on a Director that is not running (David, 2026-11-27).
                  <span className="rounded-full bg-state-active px-2 py-0.5 text-[11px] font-medium text-muted-foreground">Paused</span>
                ) : opening ? (
                  <span className="font-mono text-[11px] tabular-nums" style={{ color: ink }}>…</span>
                ) : learning.asking ? (
                  <span className="font-mono text-[11px] tabular-nums" style={{ color: ink }}>
                    {learning.showProgress ? `${learning.count}/${learning.goal}` : learning.count}
                  </span>
                ) : null}
              </span>
            </button>
            {/* The same three dots a thread row shows on hover; here they open the settings. */}
            <span className="room-sidebar-hover-actions absolute inset-y-0 right-0.5 flex items-center" data-sidebar-hover-actions-open={settings ? "true" : undefined} data-sidebar-hover-actions-mobile="always">
              <button
                type="button"
                aria-label="Director settings"
                onClick={() => {
                  closeDigest();
                  setSettings(true);
                }}
                className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-subtle-foreground outline-none hover:bg-state-hover hover:text-muted-foreground active:bg-state-active max-md:pointer-coarse:h-9 max-md:pointer-coarse:w-9"
              >
                <Icon name="MoreHorizontal" className="size-4" />
              </button>
            </span>
          </div>
          {error ? (
            <p className="px-2 pt-1 text-xs leading-snug text-destructive" role="alert">
              The Director could not start: {error}
            </p>
          ) : null}
        </div>,
        slot,
      )}
      {digestRect && showBars && !settings && unreadActivity && unreadActivity.items.length > 0
        ? createPortal(
            <div
              data-room-plugin="director"
              role="tooltip"
              className="pointer-events-none fixed z-50 w-[276px] rounded-xl border border-border/70 bg-popover px-3 py-2.5 text-popover-foreground shadow-lg"
              style={{
                left: Math.min(digestRect.right + 12, window.innerWidth - 288),
                top: Math.max(8, Math.min(digestRect.top - 4, window.innerHeight - 220)),
              }}
            >
              <div className="flex items-center justify-between text-[11px] font-medium">
                <span className="text-foreground">{digestHeader(acted, needsYou)}</span>
                {unreadActivity.sinceAt !== null ? (
                  <span className="text-subtle-foreground">since {formatClock(unreadActivity.sinceAt)}</span>
                ) : null}
              </div>
              <div className="mt-2 space-y-1.5 text-xs">
                {unreadActivity.items.map((item) => (
                  <div key={item.id} className="flex items-center gap-2">
                    <span
                      className="h-[9px] w-[2.5px] shrink-0 rounded-full"
                      style={{ background: item.kind === "needs_you" ? "var(--subtle-foreground)" : ink }}
                    />
                    <span className="min-w-0 flex-1 truncate text-foreground/90">{item.threadTitle}</span>
                    <span
                      className="shrink-0 font-mono text-[10.5px] text-subtle-foreground"
                    >
                      {DIGEST_VERB[item.kind]}
                    </span>
                  </div>
                ))}
              </div>
              {extraCount > 0 ? (
                <div className="mt-2 border-t border-border/40 pt-1.5 text-[11px] text-subtle-foreground">
                  + {extraCount} more — click to review in Logs
                </div>
              ) : null}
            </div>,
            document.body,
          )
        : null}
      {settings ? <DirectorModal onClose={() => setSettings(false)} /> : null}
      {(view.tour || turningOn) && rowEl && !settings ? <DirectorTour view={view} row={rowEl} onTurnOn={turnOn} onEnd={endTour} /> : null}
      {byline}
      {logsHost}
      <style>{NUDGE_CSS}</style>
    </>
  );
}

/**
 * Puts the Director's icon and name above each of its messages, in its color (David, 2026-11-28, option 2 of 8).
 * A message it sent to another thread is one row there, lit from the left like its sidebar row (David, 2026-12-03, design D of 4).
 */
function Byline({ threadId, icon, color }: { threadId: string | null; icon: string; color: string }) {
  const glyph = useRef<HTMLSpanElement>(null);
  const [css, setCss] = useState("");
  useEffect(() => {
    const svg = glyph.current?.querySelector("svg");
    // An emoji icon goes in the text; an svg icon is drawn in the Director's color.
    const ink = color || getComputedStyle(document.documentElement).getPropertyValue("--primary").trim() || "currentColor";
    const source = svg?.outerHTML.replace(/^<svg(?![^>]*xmlns=)/, '<svg xmlns="http://www.w3.org/2000/svg"').replaceAll("currentColor", ink) ?? "";
    const url = (markup: string) => `url("data:image/svg+xml,${encodeURIComponent(markup)}")`;
    const image = svg ? `${url(source)} left center / 15px 15px no-repeat` : "none";
    const label = svg ? "Director" : `${glyph.current?.textContent ?? ""}  Director`;
    const tint = color || "var(--primary)";
    const name = `color-mix(in oklab,${tint} 80%,var(--foreground))`;
    const glow = (share: number) => `color-mix(in oklab,${tint} ${share}%,transparent)`;
    // The app marks a message the Director sent with `data-plugin-sender`, in any thread.
    const sent = '[data-plugin-sender="director"]';
    // Match both the active Director thread and any archived Director chat opened from the archive.
    const threadView = threadId
      ? `:is([data-thread-view="${threadId}"],[data-director-thread="true"])`
      : '[data-director-thread="true"]';
    // Past Director rows in Archived use the user's configured Director icon and color (David, 2026-12-06, option 2 of 4).
    const archivedIcon = "[data-archived-director-icon]";
    // The app marks a row's unread dot with the thread that sent its latest message, `data-last-sender-thread-id`,
    // a sidebar row with its parent thread, `data-parent-thread-id`, and @-mentions with the thread id.
    const perThread = threadId
      ? `[data-last-sender-thread-id="${threadId}"]{background:${tint}}` +
        `[data-parent-thread-id="${threadId}"]{margin-right:3px}` +
        `[data-parent-thread-id="${threadId}"]::before{content:"";position:absolute;inset:-3px;z-index:-1;border-radius:5px;background:color-mix(in oklab,var(--foreground) 12%,transparent);pointer-events:none}` +
        `[data-parent-thread-id="${threadId}"]::after{${svg ? `content:"";width:12px;height:12px;background:${url(source.replaceAll('stroke-width="1.5"', 'stroke-width="2"'))} center / 12px 12px no-repeat` : `content:${JSON.stringify(glyph.current?.textContent ?? "")};font-size:10px;line-height:12px`};flex-shrink:0;pointer-events:none}` +
        `[data-thread-mention-icon="${threadId}"]>*{display:none}` +
        `[data-thread-mention-icon="${threadId}"]::before{${svg ? `content:"";width:14px;height:14px;background:${url(source.replaceAll('stroke-width="1.5"', 'stroke-width="1.65"'))} center / 14px 14px no-repeat` : `content:${JSON.stringify(glyph.current?.textContent ?? "")};font-size:12px;line-height:14px`};flex-shrink:0}` +
        `[data-thread-mention-label="${threadId}"]{color:${name};font-weight:500}`
      : "";
    setCss(
      `${threadView} [data-message-column]:not(:has([data-user-message-bubble]))::before{content:${JSON.stringify(label)};display:flex;align-items:center;height:18px;margin-bottom:6px;padding-left:${svg ? 21 : 0}px;font-size:12.5px;font-weight:600;color:${name};background:${image}}` +
        `${sent}{background-image:linear-gradient(90deg,${glow(30)} 0%,${glow(10)} 55%,transparent 100%)}` +
        `${sent} [data-plugin-sender-name]{color:${name};padding-left:${svg ? 21 : 0}px;background:${image}}` +
        (svg ? "" : `${sent} [data-plugin-sender-name]::before{content:${JSON.stringify(`${glyph.current?.textContent ?? ""}  `)}}`) +
        `${archivedIcon}>*{display:none}` +
        `${archivedIcon}::before{${svg ? `content:"";width:14px;height:14px;background:${url(source)} center / 14px 14px no-repeat` : `content:${JSON.stringify(glyph.current?.textContent ?? "")};font-size:12px;line-height:14px`};flex-shrink:0}` +
        perThread,
    );
  }, [threadId, icon, color]);
  return (
    <>
      <span ref={glyph} hidden>
        <Glyph icon={icon} size={15} />
      </span>
      <style>{css}</style>
    </>
  );
}

function Field({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <div>
      <h3 className="text-sm font-medium text-foreground">{title}</h3>
      {hint ? <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{hint}</p> : null}
      <div className="mt-2">{children}</div>
    </div>
  );
}

function Settings() {
  const { view, save, run, scan, forget, updateLesson, addLesson, busy, switching, error } = useSettings();
  const navigate = useRoomNavigate();
  const [learningsOpen, setLearningsOpen] = useState(false);
  if (view === null) return <p className="text-sm text-muted-foreground">Loading…</p>;
  const { config } = view;
  const watched = config.projectIds;
  const toggleProject = (id: string, on: boolean) => {
    const ids = watched ?? view.projects.map((project) => project.id);
    save({ projectIds: on ? [...new Set([...ids, id])] : ids.filter((each) => each !== id) });
  };

  return (
    <div className="w-full space-y-6">
      <Field title="Ping" hint="Each ping wakes the Director with stopped threads in your focus so it chooses what to unblock. When nothing changed, no model runs.">
        <label className="flex items-center gap-3 text-sm">
          <Switch checked={config.ping} onCheckedChange={(ping) => save({ ping })} aria-label="Wake the Director on a timer" />
          Wake the Director on a timer
        </label>
        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          {INTERVALS.map(([label, minutes]) => (
            <Button key={minutes} size="sm" variant={config.minutes === minutes ? "secondary" : "outline"} onClick={() => save({ minutes })}>
              {label}
            </Button>
          ))}
          <Minutes key={config.minutes} value={config.minutes} onSave={(minutes) => save({ minutes })} />
          <span className="text-xs text-muted-foreground">minutes</span>
          <Button size="sm" variant="outline" className="ml-auto" disabled={busy} onClick={() => run("pingNow")}>
            Ping now
          </Button>
        </div>
        <p className="mt-2 text-xs text-muted-foreground" role="status">
          {view.last ? `Last ping ${new Date(view.last.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}: ${view.last.text}. ` : "No ping yet. "}
          {config.ping ? `Next in ${timeLeft(view.nextAt)}.` : "The timer is off."}
        </p>
      </Field>

      <Field title="Agent" hint="The harness, model and effort the Director runs on. Changes apply to the Director's thread right away.">
        {view.resolvingAgent ? (
          <p className="text-xs text-muted-foreground">Finding an authenticated agent…</p>
        ) : (
          <>
            <AgentPicker value={config.agent} onChange={(agent) => save({ agent })} allowProviderChange align="start" />
            {switching ? (
              <p className="mt-1.5 text-xs text-muted-foreground">Switching agent…</p>
            ) : view.switchingAgent ? (
              <p className="mt-1.5 text-xs text-muted-foreground">Will switch once the Director finishes its current turn.</p>
            ) : null}
            <WeakModel check={view.modelCheck} onPick={(agent) => save({ agent })} />
          </>
        )}
      </Field>

      <Field
        title="Auto-compact"
        hint={
          view.supportsAutoCompact
            ? `Automatically compacts the Director's thread once context usage hits this threshold (${COMPACT_MIN}%–${COMPACT_MAX}%).`
            : "Not supported by this harness."
        }
      >
        <label className={`flex items-center gap-3 text-sm ${view.supportsAutoCompact ? "" : "opacity-40"}`}>
          <Switch checked={config.autoCompact} disabled={!view.supportsAutoCompact} onCheckedChange={(autoCompact) => save({ autoCompact })} aria-label="Auto-compact Director context" />
          Auto-compact Director context
        </label>
        <div className={`mt-3 flex flex-wrap items-center gap-1.5 transition-opacity ${view.supportsAutoCompact && config.autoCompact ? "" : "opacity-40"}`}>
          {COMPACT_PRESETS.map((percent) => (
            <Button key={percent} size="sm" disabled={!view.supportsAutoCompact} variant={view.supportsAutoCompact && config.autoCompact && config.autoCompactPercent === percent ? "secondary" : "outline"} onClick={() => save({ autoCompact: true, autoCompactPercent: percent })}>
              {percent}%
            </Button>
          ))}
          <CompactPercent key={config.autoCompactPercent} value={config.autoCompactPercent} disabled={!view.supportsAutoCompact} onSave={(autoCompactPercent) => view.supportsAutoCompact && save({ autoCompact: true, autoCompactPercent })} />
          <span className="text-xs text-muted-foreground">%</span>
        </div>
      </Field>

      <Field title="Limit guard" hint={usageGuardHint(config.usageGuard)}>
        <div className="flex flex-wrap items-center gap-1.5">
          {USAGE_GUARDS.map(([label, value]) => (
            <Button key={value} size="sm" variant={config.usageGuard === value ? "secondary" : "outline"} onClick={() => save({ usageGuard: value })}>
              {label}
            </Button>
          ))}
        </div>
      </Field>

      <Field title="Where the Director can work" hint="Choose which threads the Director can work on. Sub-agents and threads waiting on a prompt or a form are always skipped.">
        <label className="flex items-center gap-3 py-1 text-sm">
          <Checkbox checked={config.pinnedOnly} onCheckedChange={(on) => save({ pinnedOnly: on === true })} />
          Pinned threads only
        </label>
        <label className="flex items-center gap-3 py-1 text-sm">
          <Checkbox checked={watched === null} onCheckedChange={(all) => save({ projectIds: all === true ? null : view.projects.map((project) => project.id) })} />
          All projects
        </label>
        {watched !== null
          ? view.projects.map((project) => (
              <label key={project.id} className="flex items-center gap-3 py-1 pl-6 text-sm">
                <Checkbox checked={watched.includes(project.id)} onCheckedChange={(on) => toggleProject(project.id, on === true)} />
                <span className="truncate">{project.name}</span>
              </label>
            ))
          : null}
        <label className="flex items-center gap-3 py-1 text-sm">
          <Checkbox checked={config.watchLoops} onCheckedChange={(on) => save({ watchLoops: on === true })} />
          Also threads that loops started
        </label>
      </Field>

      <Field title="Learning" hint="Until it is taught, the Director asks before it acts. It remembers each correction with the place it applies to. Lessons are saved with your Cloudroom account, so they work on every computer and from your phone.">
        <div className="mb-3 flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-3 text-sm">
            <Switch checked={config.learning} onCheckedChange={(learning) => save({ learning })} aria-label="Learn from my corrections" />
            Learn from my corrections
          </label>
          <Button size="sm" variant="outline" className="ml-auto" disabled={busy || !config.learning} onClick={() => scan((id) => navigate.toThread(id))}>
            Scan threads
          </Button>
        </div>
        <Meter view={view} onSkip={() => run("skip")} onAskFirst={() => save({ mode: "learning", autonomous: false })} />
        <label className="mt-3 flex items-start gap-3 text-sm">
          <Switch className="mt-0.5" checked={config.discovery} disabled={!config.learning} onCheckedChange={(discovery) => save({ discovery })} aria-label="Offer to handle the thread I have open" />
          <span>
            Offer to handle the thread I have open
            <span className="block text-xs text-muted-foreground">When a lesson clearly covers what an agent asks, a quiet “Director can handle this” line shows under its message. Paid plans only. Each check uses about one Cloud Credit or less.</span>
          </span>
        </label>
        {config.learning && view.learned !== null ? (
          <div className="mt-3">
            <Button size="sm" variant="outline" onClick={() => setLearningsOpen(true)}>
              Manage learnings ({lessonsCount(view.learned.lessons)})
              <Icon name="Maximize2" className="ml-1.5 size-3.5 text-muted-foreground" />
            </Button>
          </div>
        ) : null}
      </Field>
      {learningsOpen ? (
        <LearningsDialog
          view={view}
          onClose={() => setLearningsOpen(false)}
          onUpdate={updateLesson}
          onAdd={addLesson}
          onForget={forget}
          onScan={() => { setLearningsOpen(false); scan((id) => navigate.toThread(id)); }}
          busy={busy}
          error={error}
        />
      ) : null}

      <Field title="Role" hint="The Director's standing instructions. An edit reaches it with its next ping.">
        <Prompt key={config.role} value={config.role} fallback={view.defaults.role} rows={12} max={4096} onSave={(role) => save({ role })} />
      </Field>

      <Field title="Ping message" hint="What each ping asks. The stopped threads in your focus are added below it.">
        <Prompt key={config.prompt} value={config.prompt} fallback={view.defaults.prompt} rows={2} max={2000} onSave={(prompt) => save({ prompt })} />
      </Field>

      <Field title="Look" hint="The icon and color of the Director's row in the sidebar. Type an emoji to use your own icon.">
        <div className="flex flex-wrap items-center gap-1.5">
          {ICONS.map((icon) => (
            <button key={icon} type="button" aria-label={icon} aria-pressed={config.icon === icon} onClick={() => save({ icon })} className="cursor-pointer rounded-md p-1 hover:bg-state-hover aria-pressed:bg-state-active">
              <Tile icon={icon} color={config.color} size={22} />
            </button>
          ))}
          <Input
            key={config.icon}
            aria-label="Emoji icon"
            placeholder="Emoji"
            className="h-8 w-20"
            defaultValue={ICONS.includes(config.icon) ? "" : config.icon}
            onBlur={(event) => {
              const icon = event.target.value.trim();
              if (icon && icon !== config.icon) save({ icon: [...icon].slice(0, 4).join("") });
            }}
          />
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {COLORS.map((color) => (
            <button key={color || "accent"} type="button" aria-label={color || "App color"} aria-pressed={config.color === color} onClick={() => save({ color })} className="cursor-pointer rounded-md p-1 hover:bg-state-hover aria-pressed:bg-state-active">
              <span className="block size-5 rounded-full" style={{ background: color || "var(--primary)" }} />
            </button>
          ))}
          <Input
            key={config.color}
            aria-label="Custom color"
            placeholder="#bfff00"
            className="h-8 w-28"
            defaultValue={COLORS.includes(config.color) ? "" : config.color}
            onBlur={(event) => {
              const color = event.target.value.trim();
              if (color && color !== config.color && CSS.supports("color", color)) save({ color });
            }}
          />
        </div>
      </Field>

      {error ? (
        <p className="text-xs text-destructive" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_appOverlay({ id: "sidebar-row", component: Row });
  app.slots.experimental_appOverlay({ id: "discovery", component: Discovery });
  app.slots.settingsSection({ id: "director", component: Settings });
  app.slots.messageDirective({ id: "director-scan", component: DirectorScanCard });
  app.slots.messageDirective({ id: "director-mode", component: DirectorModeCard });
});
