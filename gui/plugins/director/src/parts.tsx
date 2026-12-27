import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { experimental_ProviderIcon as ProviderIcon, experimental_ProviderModelPicker as AgentPicker, experimental_useProviders as useProviders, useRealtime, useRpc, type StandardSchemaV1InferOutput } from "@cloudroom/plugin-sdk/app";
import { Icon } from "@cloudroom/shared-ui/icon";
import { Input } from "@cloudroom/shared-ui/input";
import type { CHANGED as ChangedChannel, directorRpc } from "../server.js";
import { MAX_FALLBACKS, agentKey, sameAgentCore, type AgentSpec } from "./failover.js";
import { DEFAULT_GOAL, directorState, isAutonomous, patchForState, type DirectorState, type Lesson } from "./learn.js";
import type { UI_KEYS } from "./telemetry.js";

export type View = StandardSchemaV1InferOutput<(typeof directorRpc)["get"]["output"]>;
export type Config = View["config"];
export type LessonUpdate = StandardSchemaV1InferOutput<(typeof directorRpc)["updateLesson"]["input"]>;
export type LessonCreate = StandardSchemaV1InferOutput<(typeof directorRpc)["addLesson"]["input"]>;

const CHANGED: typeof ChangedChannel = "changed";
/** The app marks where the row goes; the plugin never targets the sidebar's own classes. */
export const SLOT = "[data-sidebar-top-slot]";
/** "Rank" is the Director's own icon; the rest are the app's. */
export const ICONS = ["Rank", "Target", "Zap", "Star", "Brain", "Eye", "Explore", "Workflow", "Terminal", "Globe", "Puzzle", "Coffee", "Play"];
/** The first is the default; "" is the app's own color. */
export const COLORS = ["#a78bfa", "", "#7dd3fc", "#fdba74", "#f9a8d4", "#fca5a5", "#ffffff"];
/** The slider's stops, in minutes. */
export const INTERVALS: ReadonlyArray<number> = [2, 5, 10, 15, 30, 60, 120, 360];
export const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Follow DOM slot elements across remounts without scanning the page on every mutation.
 * `sync` returns true once every wanted slot is connected; while missing, retries coalesce to one per frame.
 */
export function observeSlots(
  sync: () => boolean,
  attributeFilter?: readonly string[],
): () => void {
  let frame: number | null = null;
  let ready = sync();
  const root = document.getElementById("root") ?? document.body;
  const run = () => {
    frame = null;
    ready = sync();
  };
  const observer = new MutationObserver(() => {
    if (ready) {
      ready = sync();
      return;
    }
    if (frame === null) frame = window.requestAnimationFrame(run);
  });
  observer.observe(root, {
    childList: true,
    subtree: true,
    ...(attributeFilter ? { attributes: true, attributeFilter: [...attributeFilter] } : {}),
  });
  return () => {
    observer.disconnect();
    if (frame !== null) window.cancelAnimationFrame(frame);
  };
}

export function useDirector(guard?: RefObject<{ version: number; busy: number }>) {
  const rpc = useRpc<typeof directorRpc>();
  const [view, setView] = useState<View | null>(null);
  const refresh = useCallback(() => {
    const start = guard?.current.version;
    void rpc.call("get", null).then(
      (next) => {
        if (!guard || (guard.current.busy === 0 && guard.current.version === start)) setView(next);
      },
      (cause: unknown) => {
        if (cause && typeof cause === "object" && (cause as { code?: unknown }).code === "not_configured") {
          setView(null);
        }
      },
    );
  }, [rpc, guard]);
  useEffect(refresh, [refresh]);
  useRealtime(CHANGED, refresh);
  return { rpc, view, setView, refresh };
}

/** Usage tracking: counts one click by name. It never blocks or fails the click. */
export function useTrack() {
  const rpc = useRpc<typeof directorRpc>();
  return useCallback((key: (typeof UI_KEYS)[number]) => void rpc.call("track", { key }).catch(() => {}), [rpc]);
}

/** "42m", "2h", or "now". */
export function timeLeft(at: number): string {
  const minutes = Math.ceil((at - Date.now()) / 60_000);
  if (minutes <= 0) return "now";
  return minutes < 60 ? `${minutes}m` : `${Math.round(minutes / 60)}h`;
}

const darkness = new Map<string, boolean>();
/** True when a CSS color is dark, so the icon on it has to be light. */
export function isDark(color: string): boolean {
  const known = darkness.get(color);
  if (known !== undefined) return known;
  const paint = document.createElement("canvas").getContext("2d");
  if (paint === null) return false;
  paint.fillStyle = color;
  paint.fillRect(0, 0, 1, 1);
  const [red = 0, green = 0, blue = 0] = paint.getImageData(0, 0, 1, 1).data;
  const dark = 0.299 * red + 0.587 * green + 0.114 * blue < 140;
  darkness.set(color, dark);
  return dark;
}

/** The Director's icon alone: its own (a general's star over two chevrons, drawn like the app's icons), one of the app's, or an emoji. */
export function Glyph({ icon, size }: { icon: string; size: number }) {
  if (icon === "Rank") {
    return (
      <svg xmlns="http://www.w3.org/2000/svg" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" className="shrink-0" aria-hidden="true">
        <path d="M12 2.5L13.23 5.8L16.76 5.95L14 8.15L14.94 11.55L12 9.6L9.06 11.55L10 8.15L7.24 5.95L10.77 5.8Z" />
        <path d="m5 14.5 7 3.25 7-3.25" />
        <path d="m5 18.25 7 3.25 7-3.25" />
      </svg>
    );
  }
  return ICONS.includes(icon) ? <Icon name={icon} style={{ width: size, height: size }} /> : <>{icon}</>;
}

/** The Director's icon in its small solid tile. */
export function Tile({ icon, color, size = 20 }: { icon: string; color: string; size?: number }) {
  const ink = color ? (isDark(color) ? "#ffffff" : "#141414") : "var(--primary-foreground)";
  return (
    <span
      className="flex shrink-0 items-center justify-center rounded-[6px]"
      style={{ width: size, height: size, background: color || "var(--primary)", color: ink, fontSize: size * 0.6 }}
      aria-hidden="true"
    >
      <Glyph icon={icon} size={size * 0.65} />
    </span>
  );
}

export const COMPACT_MIN = 30;
export const COMPACT_MAX = 95;
export const COMPACT_PRESETS: ReadonlyArray<number> = [30, 50, 70, 85];
export const USAGE_GUARDS: ReadonlyArray<[label: string, value: Config["usageGuard"]]> = [
  ["Auto", "auto"],
  ["80%", "80"],
  ["90%", "90"],
  ["Off", "off"],
];
export const usageGuardHint = (mode: Config["usageGuard"]) =>
  mode === "off"
    ? "Off. Director keeps running regardless of plan limits."
    : mode === "auto"
      ? "Pauses at 80% on $20 plans and 90% on $100+ plans when no 2nd account has headroom."
      : `Pauses at ${mode}% in any window when no 2nd account has headroom.`;

/** Context usage percent that triggers auto-compaction (30–95). Typed freely, saved on leaving the box or on Enter. */
export function CompactPercent({ value, disabled = false, className = "", onSave }: { value: number; disabled?: boolean; className?: string; onSave(next: number): void }) {
  const [draft, setDraft] = useState(String(value));
  const commit = () => {
    const typed = Math.round(Number(draft));
    const percent = draft.trim() === "" || Number.isNaN(typed) ? value : Math.min(COMPACT_MAX, Math.max(COMPACT_MIN, typed));
    setDraft(String(percent));
    if (percent !== value) onSave(percent);
  };
  return (
    <Input
      type="number"
      min={COMPACT_MIN}
      max={COMPACT_MAX}
      disabled={disabled}
      aria-label="Auto-compact percent"
      className={`h-8 w-20 tabular-nums ${className}`}
      value={draft}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") commit();
      }}
    />
  );
}

/** What a settings surface needs: the view, a save that queues, and the lesson/ping actions. */
export function useSettings() {
  const guard = useRef({ version: 0, busy: 0 });
  const { rpc, view, setView, refresh } = useDirector(guard);
  const [error, setError] = useState<string | null>(null);
  const [action, setAction] = useState<null | "run" | "scan" | "reset">(null);
  const [switching, setSwitching] = useState(false);
  const switches = useRef(0);
  /** Saves run one at a time, so an older answer never lands on a newer change. */
  const saves = useRef<Promise<void>>(Promise.resolve());
  /** The newest unsaved settings, so two quick changes build on each other. */
  const unsaved = useRef<Config | null>(null);
  /** Lesson writes run one at a time so rapid toggles never race on the website. */
  const lessonOps = useRef<Promise<unknown>>(Promise.resolve());

  const save = (change: Partial<Config>) => {
    if (view === null) return;
    const base = unsaved.current ?? view.config;
    const next = { ...base, ...change };
    const harnessSwitch = view.threadId !== null && change.agent !== undefined && change.agent.providerId !== base.agent.providerId;
    unsaved.current = next;
    guard.current.version += 1;
    setView((prev) => (prev ? { ...prev, config: next, environmentPending: prev.environmentPending || change.environment !== undefined } : prev));
    setError(null);
    if (harnessSwitch) {
      switches.current += 1;
      setSwitching(true);
    }
    saves.current = saves.current
      .then(() => rpc.call("save", change))
      .then(
        (saved) => {
          // A newer change is still on its way; its own answer redraws the form.
          if (unsaved.current !== next) return;
          unsaved.current = null;
          setView((prev) => (guard.current.busy > 0 && prev ? { ...saved, learned: prev.learned } : saved));
        },
        (cause: unknown) => {
          // A refused save must not stay in the form, or every later save would carry it.
          unsaved.current = null;
          setError(message(cause));
          refresh();
        },
      )
      .finally(() => {
        if (!harnessSwitch) return;
        switches.current = Math.max(0, switches.current - 1);
        if (switches.current === 0) setSwitching(false);
      });
  };

  const mutateLessons = (optimistic: ((list: Lesson[]) => Lesson[]) | null, call: () => Promise<View>): Promise<boolean> => {
    setError(null);
    guard.current.version += 1;
    guard.current.busy += 1;
    if (optimistic) setView((prev) => (prev?.learned ? { ...prev, learned: { ...prev.learned, lessons: optimistic(prev.learned.lessons) } } : prev));
    const settle = (ok: boolean, saved?: View, cause?: unknown) => {
      if (--guard.current.busy === 0) {
        if (ok && saved) setView((prev) => (unsaved.current && prev ? { ...saved, config: prev.config } : saved));
        else refresh();
      }
      if (!ok) setError(message(cause));
      return ok;
    };
    const next = lessonOps.current.then(call, call).then((saved) => settle(true, saved), (cause: unknown) => settle(false, undefined, cause));
    lessonOps.current = next;
    return next;
  };
  const forget = (id: string) => mutateLessons((list) => list.filter((l) => l.id !== id), () => rpc.call("forget", { id }));
  const updateLesson = (patch: LessonUpdate) =>
    mutateLessons(
      (list) =>
        list.map((l) => {
          if (l.id !== patch.id) return l;
          const scope = patch.scope ?? l.scope;
          const disabled = patch.disabled ?? l.disabled;
          return {
            ...l,
            scope,
            target: scope === "general" ? null : patch.target !== undefined ? patch.target : l.target,
            words: patch.words ?? l.words,
            meaning: patch.meaning ?? l.meaning,
            disabled: disabled ? true : undefined,
          };
        }),
      () => rpc.call("updateLesson", patch),
    );
  const addLesson = (input: LessonCreate) => mutateLessons(null, () => rpc.call("addLesson", input));

  /** Runs after the saves still on their way, so a ping right after an edit uses it. */
  const run = (method: "pingNow" | "skip", onDone?: (next: View) => void) => {
    setAction("run");
    setError(null);
    saves.current
      .then(() => rpc.call(method, null))
      .then((next) => {
        setView(next);
        onDone?.(next);
      }, (cause: unknown) => setError(message(cause)))
      .finally(() => setAction(null));
  };
  /** Starts a thread scan or resets the Director chat after pending saves, returning the thread ID. */
  const launch = (kind: "scan" | "reset", method: "scanNow" | "resetChat", onReady: (threadId: string) => void) => {
    setAction(kind);
    setError(null);
    saves.current
      .then(() => rpc.call(method, null))
      .then(({ threadId }) => onReady(threadId), (cause: unknown) => setError(message(cause)))
      .finally(() => setAction(null));
  };
  const scan = (onReady: (threadId: string) => void) => launch("scan", "scanNow", onReady);
  const reset = (onReady: (threadId: string) => void) => launch("reset", "resetChat", onReady);
  return { view, save, run, scan, reset, forget, updateLesson, addLesson, busy: action !== null, resetting: action === "reset", switching, error };
}

/** How well taught the Director is, in numbers and one sentence (ADR 20261205-123329). */
export function taught(view: View) {
  const known = view.learned;
  if (!view.config.learning) {
    return { on: false, asking: false, showProgress: false, count: 0, goal: DEFAULT_GOAL, note: "Off. It acts on its own and remembers no corrections." };
  }
  if (known === null) {
    return { on: false, asking: false, showProgress: false, count: 0, goal: DEFAULT_GOAL, note: "Sign in to Cloudroom to teach the Director. Lessons are saved with your account." };
  }
  const asking = !isAutonomous(view.config, known);
  const showProgress = asking && known.reviewed < known.goal && known.lessons.length < known.goal;
  const count = showProgress ? known.reviewed : known.lessons.length;
  const note = view.waiting
    ? "It is waiting for your answer in its thread."
    : asking
      ? "It asks before it acts. Approve or correct it in its thread."
      : "Acting on its own. Still learns from your corrections.";
  return { on: true, asking, showProgress, count, goal: known.goal, note };
}

const MODE_SLIDE = "duration-300 ease-[cubic-bezier(0.2,0.8,0.2,1)]";
const MODES: ReadonlyArray<readonly [DirectorState, string]> = [
  ["off", "Off"],
  ["learning", "Learning"],
  ["autonomous", "Autonomous"],
];
const THUMB_OFFSET = ["translate-x-0", "translate-x-full", "translate-x-[200%]"] as const;

/** Unified 3-state mode pill: Off (paused), Learning (running, asks first), or Autonomous (running, acts alone). */
export function ModePill({ view, save, className = "" }: { view: View; save(change: Partial<Config>): void; className?: string }) {
  const current = directorState(view.config, view.learned);
  const index = current === "off" ? 0 : current === "learning" ? 1 : 2;
  const signedOut = view.learned === null;
  const activeOff = current === "off";
  return (
    <div role="radiogroup" aria-label="Director mode" className={`relative grid h-9 grid-cols-3 rounded-full bg-state-hover p-1 text-[12px] font-medium ${className}`}>
      <span
        aria-hidden="true"
        className={`absolute inset-y-1 left-1 w-[calc((100%-8px)/3)] rounded-full transition-[transform,background-color] ${MODE_SLIDE} ${THUMB_OFFSET[index]} ${activeOff ? "bg-state-active" : "bg-foreground"}`}
      />
      {MODES.map(([value, label]) => {
        const on = current === value;
        const disabled = value === "learning" && signedOut && !on;
        return (
          <button
            key={value}
            type="button"
            role="radio"
            aria-checked={on}
            disabled={disabled}
            onClick={() => {
              if (!on) save(patchForState(value));
            }}
            className={`relative cursor-pointer rounded-full px-1 transition-colors ${MODE_SLIDE} disabled:cursor-default disabled:opacity-45 ${
              on ? (activeOff ? "text-foreground" : "text-background") : "text-muted-foreground enabled:hover:text-foreground"
            }`}
          >
            {label}
          </button>
        );
      })}
    </div>
  );
}

/** The meter: "12 / 30 learnings" while graduating, or uncapped "47 learnings" once autonomous or past 30. */
export function Meter({ view, onSkip }: { view: View; onSkip(): void }) {
  const { on, showProgress, count, goal, note } = taught(view);
  const unit = !showProgress && count === 1 ? "learning" : "learnings";
  return (
    <div>
      <div className="flex items-baseline gap-2">
        <span className={`text-[22px] font-semibold leading-none tabular-nums tracking-[-0.02em] ${on ? "text-foreground" : "text-subtle-foreground"}`}>
          {showProgress ? `${count} / ${goal}` : count}
        </span>
        <span className="text-[13px] text-muted-foreground">{unit}</span>
      </div>
      {showProgress ? (
        <div className="mt-2.5 h-1.5 overflow-hidden rounded-full bg-state-active" role="progressbar" aria-label="Learnings" aria-valuemin={0} aria-valuemax={goal} aria-valuenow={count}>
          <div className="h-full rounded-full transition-[width] duration-500" style={{ width: `${(100 * count) / goal}%`, background: view.config.color || "var(--primary)" }} />
        </div>
      ) : null}
      <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
        {note}
        {view.waiting ? (
          <button type="button" onClick={onSkip} className="ml-1.5 cursor-pointer font-medium text-foreground underline-offset-2 hover:underline">
            Skip it
          </button>
        ) : null}
      </p>
    </div>
  );
}

/** A red alert under the model picker when the Director's model is too weak or an older version (David, 2026-11-27). */
export function WeakModel({ check, onPick }: { check: View["modelCheck"]; onPick(agent: Config["agent"]): void }) {
  const { providers } = useProviders();
  if (check === null || check.problem === null) return null;
  const picks = check.picks.flatMap((pick) => {
    const provider = providers.find((each) => each.id === pick.agent.providerId);
    return provider ? [{ ...pick, provider }] : [];
  });
  return (
    <div className="mt-2.5 flex items-start gap-2.5 rounded-xl px-3.5 py-3" style={{ background: "color-mix(in oklab, var(--destructive) 14%, transparent)" }} role="alert">
      <span className="mt-0.5 shrink-0 text-destructive">
        <Icon name="AlertTriangle" className="size-4" />
      </span>
      <div className="min-w-0 space-y-2">
        <p className="text-[13px] font-semibold text-foreground">
          {check.name} is too {check.problem === "old" ? "old" : "weak"} to be your Director.
        </p>
        <p className="text-xs text-muted-foreground">Use a frontier model:</p>
        <div className="flex flex-wrap gap-1.5">
          {picks.map(({ name, agent, provider }) => (
            <button key={name} type="button" onClick={() => onPick(agent)} className="flex h-7 cursor-pointer items-center gap-1.5 rounded-full bg-state-hover px-2.5 text-[13px] text-foreground hover:bg-state-active">
              <ProviderIcon providerKind="agent" provider={provider} className="size-3.5 shrink-0" aria-hidden />
              {name}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

type Handover = NonNullable<View["handover"]>;
const STARTS_FROM: Record<Exclude<Handover["step"], "summarize">, string> = {
  summary: "starts from a short summary. Same chat.",
  recent: "starts from the latest messages. Same chat.",
  full: "takes over next turn, with the full chat.",
};
/** No harness says how far its summary is, so the dots ease toward 15% of the old chat, then land on the real number. */
const easedPercent = ({ at, percent }: Handover) => Math.round(percent * (0.15 + 0.85 * Math.exp(-Math.max(0, Date.now() - at) / 25_000)));

const Fold = ({ open, children }: { open: boolean; children: ReactNode }) => (
  <div
    className={`grid transition-[grid-template-rows,opacity] ${MODE_SLIDE} motion-reduce:transition-none starting:grid-rows-[0fr] starting:opacity-0 ${open ? "grid-rows-[1fr]" : "grid-rows-[0fr] opacity-0"}`}
  >
    <div className="min-h-0 overflow-hidden">{children}</div>
  </div>
);

/** Under the first agent, once the user picks another model: the old one sums the chat up (one dot is 1% of the context),
 *  then one line says what the new one starts from (David, 2026-12-16, design 2A of 6). */
function ModelHandover({ view, switching, className }: { view: View; switching: boolean; className: string }) {
  const { config, running, switchingAgent } = view;
  // The view of a phone with the computer off has no handover.
  const handover = view.handover ?? null;
  const summing = handover?.step === "summarize";
  const [eased, setEased] = useState(() => (handover ? easedPercent(handover) : 0));
  // null: never shown. Once shut they stay folded, so they can close while the line opens.
  const [dots, setDots] = useState<boolean | null>(summing || null);
  if (summing && !dots) setDots(true);
  const { at = 0, percent = 0, left = null } = handover ?? {};
  useEffect(() => {
    if (!summing) return;
    const tick = () => setEased(easedPercent({ step: "summarize", at, percent, left: null }));
    tick();
    const timer = window.setInterval(tick, 400);
    return () => window.clearInterval(timer);
  }, [summing, at, percent]);
  // The real number stays for a moment before the dots fold away.
  useEffect(() => {
    if (summing || !dots) return;
    const timer = window.setTimeout(() => setDots(false), left === null ? 0 : 900);
    return () => window.clearTimeout(timer);
  }, [summing, dots, left]);

  const tint = config.color || "var(--primary)";
  const used = summing ? eased : (left ?? eased);
  const note = switching
    ? "Switching agent…"
    : switchingAgent && !handover
      ? running
        ? "Will switch once the Director finishes its current turn."
        : "Will switch before its next ping."
      : null;
  if (note === null && handover === null) return null;
  return (
    <div className={className} role="status">
      {note !== null ? <p className="pb-1 pt-0.5 text-xs text-muted-foreground">{note}</p> : null}
      {note === null && dots !== null ? (
        <Fold open={dots}>
          <div className="flex items-center gap-5 py-2.5">
            <div aria-hidden className="grid grid-flow-col grid-cols-[repeat(20,7px)] grid-rows-5 gap-[3px]">
              {Array.from({ length: 100 }, (_, dot) => (
                <span
                  key={dot}
                  className={`aspect-square rounded-full transition-[scale,background-color] duration-200 ease-out ${dot < used ? "scale-[0.8]" : "scale-[0.28] bg-foreground/30"}`}
                  style={dot < used ? { background: tint } : undefined}
                />
              ))}
            </div>
            <div className="min-w-0">
              <p className="flex items-baseline gap-1.5">
                <span className="text-[19px] font-semibold leading-none tracking-[-0.01em] tabular-nums text-foreground">{used}%</span>
                <span className="text-xs text-muted-foreground">context used</span>
              </p>
              <p className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground">
                <Icon name="Spinner" className="size-3.5 shrink-0 animate-spin" />
                Summarizing the chat…
              </p>
            </div>
          </div>
        </Fold>
      ) : null}
      {note === null && !dots && handover && handover.step !== "summarize" ? (
        <Fold open>
          <p className="flex min-h-7 items-center gap-1.5 text-xs text-muted-foreground">
            <Icon name="Check" className="size-3.5 shrink-0" style={{ color: tint }} />
            {(view.modelCheck?.name ?? config.agent.model).replace(/ \(([^()]+)\)$/, " $1")} {STARTS_FROM[handover.step]}
          </p>
        </Fold>
      ) : null}
    </div>
  );
}

/** Primary agent plus ordered fallback stack (Design 1, ADR 20261206-111342). */
export function AgentStack({
  view,
  config,
  save,
  switching,
}: {
  view: View;
  config: Config;
  save(change: Partial<Config>): void;
  switching: boolean;
}) {
  if (view.resolvingAgent) {
    return <p className="text-xs text-muted-foreground">Finding an authenticated agent…</p>;
  }
  const { creditOffer } = view;
  const fallbacks = config.fallbacks ?? [];
  const hasFallbacks = fallbacks.length > 0;
  const addFallback = () => {
    if (fallbacks.length >= MAX_FALLBACKS) return;
    const used = new Set([config.agent, ...fallbacks].map(agentKey));
    const suggested = view.modelCheck?.picks.find((pick) => !used.has(agentKey(pick.agent)))?.agent;
    const next: AgentSpec = suggested ?? fallbacks[fallbacks.length - 1] ?? config.agent;
    save({ fallbacks: [...fallbacks, next] });
  };
  const updateFallback = (idx: number, next: AgentSpec) => {
    save({ fallbacks: fallbacks.map((each, i) => (i === idx ? next : each)) });
  };
  const moveUp = (idx: number) => {
    if (idx === 0) {
      const promoted = fallbacks[0];
      if (!promoted) return;
      save({ agent: promoted, fallbacks: [config.agent, ...fallbacks.slice(1)] });
      return;
    }
    const copy = [...fallbacks];
    [copy[idx - 1], copy[idx]] = [copy[idx]!, copy[idx - 1]!];
    save({ fallbacks: copy });
  };
  const removeFallback = (idx: number) => {
    save({ fallbacks: fallbacks.filter((_, i) => i !== idx) });
  };

  return (
    <div className="space-y-1">
      {creditOffer ? (
        <button type="button" className="cursor-pointer text-xs text-muted-foreground hover:text-foreground" onClick={() => save({ agent: creditOffer.agent })}>
          Use {creditOffer.name} with Cloud Credits
        </button>
      ) : null}
      <div className="flex min-h-8 items-center gap-2">
        {hasFallbacks ? (
          <span className="w-4 shrink-0 text-center font-mono text-[11px] tabular-nums text-subtle-foreground">1</span>
        ) : null}
        <AgentPicker value={config.agent} onChange={(agent) => save({ agent })} allowProviderChange align="start" />
      </div>
      <ModelHandover view={view} switching={switching} className={hasFallbacks ? "pl-8" : "pl-2"} />
      {fallbacks.map((fb, idx) => {
        const isActiveFallback = view.activeAgent !== null && sameAgentCore(fb, view.activeAgent);
        return (
          <div
            key={`${fb.providerId}:${fb.model}:${idx}`}
            className="group flex min-h-8 items-center gap-2 rounded-lg pr-1 transition-colors hover:bg-state-hover/70"
          >
            <span className="w-4 shrink-0 text-center font-mono text-[11px] tabular-nums text-subtle-foreground">
              {idx + 2}
            </span>
            <AgentPicker
              value={fb}
              onChange={(next) => updateFallback(idx, next)}
              allowProviderChange
              align="start"
            />
            <span className="ml-auto flex shrink-0 items-center gap-0.5">
              {isActiveFallback ? (
                <span className="mr-1 text-[11px] text-muted-foreground/80">active</span>
              ) : null}
              <button
                type="button"
                aria-label="Move fallback up"
                onClick={() => moveUp(idx)}
                className="flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-state-active hover:text-foreground"
              >
                <Icon name="ArrowUp" className="size-3.5" />
              </button>
              <button
                type="button"
                aria-label="Remove fallback"
                onClick={() => removeFallback(idx)}
                className="flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-state-active hover:text-foreground"
              >
                <Icon name="X" className="size-3.5" />
              </button>
            </span>
          </div>
        );
      })}
      {fallbacks.length < MAX_FALLBACKS ? (
        <button
          type="button"
          onClick={addFallback}
          className={`inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground ${
            hasFallbacks ? "ml-4" : "-ml-2"
          }`}
        >
          <Icon name="Plus" className="size-3.5" />
          <span>Add fallback</span>
        </button>
      ) : null}
      {hasFallbacks ? (
        <p className="pt-1 text-xs text-muted-foreground">Switches down the list when a model or plan hits a limit.</p>
      ) : null}
      {[config.agent, ...fallbacks].some((a) => a.providerId === "uncensored") ? (
        <p className="pt-1 text-xs text-muted-foreground">Uncensored uses Cloud Credits for every turn, including scheduled pings.</p>
      ) : null}
      <WeakModel check={view.modelCheck} onPick={(agent) => save({ agent })} />
    </div>
  );
}
