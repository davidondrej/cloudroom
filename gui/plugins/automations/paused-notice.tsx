import { useEffect, useRef, useState } from "react";
import type { SyntheticEvent } from "react";
import {
  experimental_useSidebarThreadIds,
  experimental_useSidebarThreads,
  useRoomNavigate,
} from "@cloudroom/plugin-sdk/app";
import { toast } from "sonner";
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "@cloudroom/shared-ui/hover-card";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cloudLoginProvider, type CloudLoginProvider } from "@cloudroom/domain/cloud-login";
import { fixTitle, QUIET_AFTER_MS } from "./lib/paused";
import type { PausedLoop } from "./src/paused";

const POLL_MS = 60_000;
const LOOPS_CHANGED = "cloudroom:loops-changed";
/** The label's own list turned a loop on or off: an open Loops page reloads. */
export const LABEL_CHANGED = "cloudroom:label-loops-changed";

/** A loop changed on the Loops page, or it read a newer list: the label reloads now, not within a minute. */
export const loopsChanged = () => window.dispatchEvent(new Event(LOOPS_CHANGED));

// The app's one Reconnect for an agent Cloud refused (gui/apps/app/src/lib/cloud-reconnect.ts), over window events.
export const reconnect = (provider: CloudLoginProvider) =>
  window.dispatchEvent(new CustomEvent("cloudroom:reconnect", { detail: provider }));

export type ReconnectState = { waiting: boolean; code: string | null; error: string | null };
const IDLE: ReconnectState = { waiting: false, code: null, error: null };
// The last state per agent, so a card that mounts mid sign-in (say, opening Loops) shows it too.
const reconnectStates = new Map<string, ReconnectState>();
const RECONNECT_STATE = "cloudroom:reconnect-state";
window.addEventListener(RECONNECT_STATE, (event) => {
  const { provider, waiting, code, error } = (event as CustomEvent<ReconnectState & { provider: string }>).detail;
  reconnectStates.set(provider, { waiting, code, error });
});

/** The app's sign-in for this agent, started from any Reconnect button: waiting, its device code, or why it failed. */
export function useReconnectState(provider: CloudLoginProvider | null): ReconnectState {
  const [state, setState] = useState(() => (provider && reconnectStates.get(provider)) || IDLE);
  useEffect(() => {
    if (!provider) return;
    setState(reconnectStates.get(provider) ?? IDLE);
    const update = (event: Event) => {
      const { provider: from, waiting, code, error } = (event as CustomEvent<ReconnectState & { provider: string }>).detail;
      if (from === provider) setState({ waiting, code, error });
    };
    window.addEventListener(RECONNECT_STATE, update);
    return () => window.removeEventListener(RECONNECT_STATE, update);
  }, [provider]);
  return state;
}

/** Loop lists wait for Cloud to retry paused loops. Login previews can refresh immediately. */
export function useCloudLoginFixed(then: () => void, delay = 5_000): void {
  const latest = useRef(then);
  latest.current = then;
  useEffect(() => {
    let timer = 0;
    const fixed = () => { window.clearTimeout(timer); timer = window.setTimeout(() => latest.current(), delay); };
    window.addEventListener("cloudroom:cloud-login-fixed", fixed);
    return () => { window.clearTimeout(timer); window.removeEventListener("cloudroom:cloud-login-fixed", fixed); };
  }, [delay]);
}

/** Runs `then` when the app's pop-up after buying a plan saw the new plan or turned Cloud loops on
 *  (gui/apps/app/src/components/PlanLoops.tsx), or on LABEL_CHANGED: an open Loops page then shows them without a reload. */
export function usePlanLoopsChanged(then: () => void, event = "cloudroom:plan-loops-changed"): void {
  const latest = useRef(then);
  latest.current = then;
  useEffect(() => {
    const changed = () => latest.current();
    window.addEventListener(event, changed);
    return () => window.removeEventListener(event, changed);
  }, [event]);
}

async function rpc(method: string, input: unknown = null): Promise<unknown> {
  const response = await fetch(`/api/v1/plugins/automations/rpc/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  const body = (await response.json().catch(() => null)) as {
    ok?: boolean;
    result?: unknown;
    error?: string | { message?: string };
  } | null;
  if (!response.ok || body?.ok !== true)
    throw new Error(
      typeof body?.error === "string"
        ? body.error
        : (body?.error?.message ?? "Loops are unavailable."),
    );
  return body.result;
}

/** Resume runs a paused loop at once, and rejects with why when it failed again. */
const setOn = (loop: PausedLoop, enabled: boolean) =>
  loop.kind === "local"
    ? rpc(enabled ? "automations_resume" : "automations_pause", {
        projectId: loop.projectId,
        automationId: loop.id,
      })
    : rpc("cloud_automations", { action: "update", id: loop.id, enabled });

/** The open thread this loop's Fix button started in the last week, if any: still at it, or done and waiting for the user. */
export function useFixThread(name: string): { working: boolean; label: string; open: () => void } | null {
  const navigate = useRoomNavigate();
  const title = fixTitle(name);
  const [thread] = experimental_useSidebarThreads()
    .threads.filter((each) => each.title === title && Date.now() - each.createdAt < QUIET_AFTER_MS)
    .sort((a, b) => b.createdAt - a.createdAt);
  if (!thread) return null;
  const working = !["idle", "error"].includes(thread.status) && !thread.hasPendingInteraction;
  return { working, label: working ? "Fixing…" : "Needs your answer", open: () => navigate.toThread(thread.id) };
}

const stop = (event: SyntheticEvent) => event.stopPropagation();

// The purpose cards' loop line on threads loops started or wake (#1136, gui/apps/app/src/lib/loop-threads.ts). Each label
// sends its own set, and null when it goes, so a copy that remounts never clears another's loop names.
const sendLoopThreads = (
  owner: string,
  threads: Record<string, string> | null,
) =>
  window.dispatchEvent(
    new CustomEvent("cloudroom:loop-threads", { detail: { owner, threads } }),
  );

/** The agent whose Cloud login paused this Cloud loop: Reconnect fixes it, not Resume. */
export const loginOf = (loop: Pick<PausedLoop, "kind" | "reason">) =>
  loop.kind === "cloud" ? cloudLoginProvider(loop.reason) : null;

export function PausedLoopsLabel() {
  const navigate = useRoomNavigate();
  const [loops, setLoops] = useState<PausedLoop[]>([]);
  // Each loop's Resume ("trying", "resumed") or Turn off ("stopping", "off") by key, or why it failed.
  const [done, setDone] = useState<Record<string, string>>({});
  // Changes under way. A list read meanwhile is not shown: a loop leaves only once it works or is off.
  const trying = useRef(0);
  const [offset, setOffset] = useState(14);
  const label = useRef<HTMLSpanElement>(null);
  // Only the newest answer counts: one that started before a Resume may arrive after it. Icons count separately, so
  // a names-only read never drops the paused list (#1136).
  const latest = useRef(0);
  const latestIcons = useRef(0);
  // This mount's ID for its loop names; null once Loops is turned off or hidden, so a late answer can't bring them back.
  const owner = useRef<string | null>(null);
  // The open threads the sidebar already shows: the read looks up only these for loop names, not all run history.
  // From the app's cache, so showing Loops again costs no request (not even hosts).
  const shown = [...experimental_useSidebarThreadIds()].sort().join(" ");
  const threads = useRef(shown);
  const load = (fresh = false, iconsOnly = false) => {
    const id = owner.current;
    if (id === null || document.visibilityState !== "visible") return;
    const request = iconsOnly ? null : ++latest.current;
    const icons = ++latestIcons.current;
    rpc("paused_loops", {
      ...(fresh ? { fresh: true } : {}),
      ...(iconsOnly ? { iconsOnly: true } : {}),
      threads: threads.current ? threads.current.split(" ") : [],
    }).then(
      (result) => {
        if (owner.current !== id) return;
        const read = result as {
          loops?: PausedLoop[];
          threads: Record<string, string>;
        };
        if (read.loops && request === latest.current && !trying.current) setLoops(read.loops);
        if (icons === latestIcons.current) sendLoopThreads(id, read.threads);
      },
      () => {},
    );
  };
  useEffect(() => {
    const id = Math.random().toString(36).slice(2);
    owner.current = id;
    const poll = () => load();
    poll();
    const timer = window.setInterval(poll, POLL_MS);
    document.addEventListener("visibilitychange", poll);
    window.addEventListener(LOOPS_CHANGED, poll);
    return () => {
      owner.current = null;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", poll);
      window.removeEventListener(LOOPS_CHANGED, poll);
      sendLoopThreads(id, null);
    };
  }, []);
  // A thread opened or closed (or the sidebar loaded after the first read): only the loop names, so a new loop thread gets
  // its names at once without reading the paused loops again.
  useEffect(() => {
    if (threads.current === shown) return;
    threads.current = shown;
    load(false, true);
  }, [shown]);
  useCloudLoginFixed(() => load(true));
  const change = (list: PausedLoop[], enabled: boolean) => {
    for (const loop of list) {
      const set = (state: string) => setDone((d) => ({ ...d, [loop.key]: state }));
      trying.current += 1;
      set(enabled ? "trying" : "stopping");
      setOn(loop, enabled)
        .then(
          () => set(enabled ? "resumed" : "off"),
          (error: Error) => {
            set(error.message);
            toast.error(error.message);
          },
        )
        .finally(() => {
          trying.current -= 1;
          if (trying.current) return;
          load();
          window.dispatchEvent(new Event(LABEL_CHANGED));
        });
    }
  };
  const gone = (loop: PausedLoop) => done[loop.key] === "resumed" || done[loop.key] === "off";
  const paused = loops.filter((loop) => !gone(loop));
  if (!loops.length) return null;
  const count = paused.length;
  const held = paused.filter((loop) => loop.billing).length;
  // Reconnect fixes a refused login and billing a plan limit, not Resume.
  const resumable = paused.filter((loop) => !loginOf(loop) && !loop.billing);
  return (
    <HoverCard
      openDelay={150}
      closeDelay={200}
      onOpenChange={(open) => {
        if (open) load(true);
        const row = label.current?.closest("[data-sidebar-navigation-item]");
        if (open && row && label.current)
          setOffset(row.getBoundingClientRect().right - label.current.getBoundingClientRect().right + 14);
      }}
    >
      <HoverCardTrigger asChild>
        <span
          ref={label}
          role="status"
          className="inline-flex shrink-0 items-center gap-1.5 text-xs font-medium text-destructive-text"
        >
          <span className="size-1.5 rounded-full bg-destructive" />
          {count ? `${count} paused` : loops.some((loop) => done[loop.key] === "resumed") ? "Resumed" : "Turned off"}
        </span>
      </HoverCardTrigger>
      <HoverCardContent
        side="right"
        align="start"
        sideOffset={offset}
        alignOffset={-10}
        className="max-h-96 w-[340px] overflow-y-auto rounded-xl border-foreground/15 p-1.5 shadow-2xl"
        onClick={stop}
        onPointerDown={stop}
      >
        <div className="flex items-center gap-1.5 px-2 pb-2 pt-1.5 text-xs font-medium text-warning-text">
          <Icon name="Pause" className="size-3 fill-current" aria-hidden />
          {count} loop{count === 1 ? "" : "s"} paused{held === 0 ? " after failed runs" : held === count ? " by your plan's limit" : ""}
        </div>
        {loops.map((loop) => (
          <PausedRow
            key={loop.key}
            loop={loop}
            state={done[loop.key]}
            onChange={(enabled) => change([loop], enabled)}
          />
        ))}
        <div className="mt-1.5 flex items-center justify-between border-t border-foreground/10 px-2 pb-1 pt-2 text-xs">
          <button
            type="button"
            onClick={() => navigate.toPluginPanel("automations")}
            className="text-muted-foreground hover:text-foreground"
          >
            Open Loops
          </button>
          {resumable.length > 1 && (
            <button
              type="button"
              onClick={() => change(resumable.filter((loop) => done[loop.key] !== "trying"), true)}
              className="flex items-center gap-1.5 font-semibold text-primary hover:underline"
            >
              <Icon name="Play" className="size-2.5 fill-current" aria-hidden />
              Resume all
            </button>
          )}
        </div>
      </HoverCardContent>
    </HoverCard>
  );
}

const ROW_BUTTON =
  "flex h-[22px] shrink-0 items-center gap-1.5 rounded-md border border-foreground/15 px-2 text-xs font-medium hover:border-foreground/40 hover:bg-primary/15 disabled:opacity-50";

/** One paused loop in the label's list: Turn off, and the one button that moves it on. */
function PausedRow({ loop, state, onChange }: { loop: PausedLoop; state: string | undefined; onChange: (enabled: boolean) => void }) {
  const navigate = useRoomNavigate();
  const fix = useFixThread(loop.name);
  const busy = state === "trying" || state === "stopping", gone = state === "resumed" || state === "off";
  const error = busy || gone ? undefined : state;
  return (
    <div
      className={`flex items-center gap-2 overflow-hidden rounded-md pl-2 pr-1.5 text-[13px] transition-all duration-300 ${gone ? "h-0 opacity-0" : "h-[30px]"}`}
    >
      <span className="min-w-0 flex-1 truncate" title={loop.reason}>
        {loop.name}
      </span>
      <button
        type="button"
        disabled={busy || gone}
        onClick={() => onChange(false)}
        className="shrink-0 text-xs text-muted-foreground hover:text-foreground disabled:opacity-50"
      >
        Turn off
      </button>
      {loginOf(loop) ? (
        <ReconnectButton provider={loginOf(loop)!} reason={loop.reason} />
      ) : loop.billing ? (
        "cloudroomNative" in window ? null : (
          <button
            type="button"
            onClick={() => navigate.openUrl("https://www.cloudroom.dev/billing?from=loops")}
            className={`${ROW_BUTTON} text-primary`}
          >
            {loop.billing}
          </button>
        )
      ) : fix ? (
        <button type="button" onClick={fix.open} className={`${ROW_BUTTON} ${fix.working ? "text-muted-foreground" : "text-primary"}`}>
          {fix.label}
        </button>
      ) : (
        <button
          type="button"
          disabled={busy || gone}
          title={error}
          onClick={() => onChange(true)}
          className={`${ROW_BUTTON} text-primary`}
        >
          <Icon name="Play" className="size-2.5 fill-current" aria-hidden />
          {state === "trying" ? "Trying…" : state === "resumed" ? "Resumed" : error ? "Retry" : "Resume"}
        </button>
      )}
    </div>
  );
}

/** The sidebar list's Reconnect: hover shows why the last try failed. */
function ReconnectButton({ provider, reason }: { provider: CloudLoginProvider; reason: string }) {
  const state = useReconnectState(provider);
  return (
    <button
      type="button"
      disabled={state.waiting}
      title={state.error ?? reason}
      onClick={() => reconnect(provider)}
      className={`flex h-[22px] shrink-0 items-center rounded-md border px-2 text-xs font-medium hover:bg-primary/15 disabled:opacity-50 ${state.error ? "border-destructive/50 text-destructive-text" : "border-foreground/15 text-primary hover:border-foreground/40"}`}
    >
      {state.waiting ? "Waiting…" : state.error ? "Retry" : "Reconnect"}
    </button>
  );
}
