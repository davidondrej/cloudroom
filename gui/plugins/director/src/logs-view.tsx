import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { useRealtime, useRoomNavigate, useRpc } from "@cloudroom/plugin-sdk/app";
import { Icon } from "@cloudroom/shared-ui/icon";
import type { CHANGED as ChangedChannel, directorRpc } from "../server.js";
import type { LogEntry, LogKind } from "./logs.js";
import { observeSlots, useTrack } from "./parts.js";

const CHANGED: typeof ChangedChannel = "changed";

export type DirectorMode = "agent" | "logs";
type LogsFilter = "all" | "auto" | "dry_run" | "needs_you";

const FILTERS: ReadonlyArray<[LogsFilter, string]> = [
  ["all", "All"],
  ["auto", "Auto"],
  ["dry_run", "Dry run"],
  ["needs_you", "Left for you"],
];

const VERB: Record<LogKind, string> = {
  unblocked: "unblocked",
  retried: "retried",
  needs_you: "left for you",
  finished: "finished",
  skipped: "skipped",
  proposed: "proposed",
  approved: "approved",
  corrected: "corrected",
};

const formatClock = (at: number) =>
  new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });

function formatDay(at: number, now: Date): string {
  const d = new Date(at);
  const dayStart = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((dayStart(now) - dayStart(d)) / 86_400_000);
  if (diff === 0) return "Today";
  if (diff === 1) return "Yesterday";
  return d.toLocaleDateString([], {
    month: "short",
    day: "numeric",
    ...(d.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  });
}

function groupByDay(entries: readonly LogEntry[]) {
  const now = new Date();
  const groups: { key: string; label: string; items: LogEntry[] }[] = [];
  const map = new Map<string, { key: string; label: string; items: LogEntry[] }>();
  for (const e of entries) {
    const d = new Date(e.at);
    const key = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
    let g = map.get(key);
    if (!g) {
      g = { key, label: formatDay(e.at, now), items: [] };
      map.set(key, g);
      groups.push(g);
    }
    g.items.push(e);
  }
  return groups;
}

/** Pure structured log stream (Option 2 — David, 2026-12-02). */
export function DirectorLogsList({
  entries,
  color,
  onOpenThread,
}: {
  entries: readonly LogEntry[] | null;
  color: string;
  onOpenThread(threadId: string): void;
}) {
  const [filter, setFilter] = useState<LogsFilter>("all");
  const [expandedId, setExpandedId] = useState<string | null | undefined>(undefined);
  const track = useTrack();

  const visible = useMemo(() => {
    if (!entries) return [];
    if (filter === "auto") return entries.filter((e) => e.mode === "autonomous");
    if (filter === "dry_run") return entries.filter((e) => e.mode === "dry_run");
    if (filter === "needs_you") return entries.filter((e) => e.kind === "needs_you");
    return entries;
  }, [entries, filter]);

  const openId = expandedId === undefined ? (visible[0]?.id ?? null) : expandedId;
  const groups = useMemo(() => groupByDay(visible), [visible]);
  const accentInk = `color-mix(in oklab, ${color || "var(--primary)"} 70%, var(--foreground))`;

  const pickFilter = (next: LogsFilter) => {
    setFilter(next);
    setExpandedId(undefined);
  };

  const filterBar = (
    <div className="flex items-center gap-3">
      {FILTERS.map(([id, label]) => (
        <button
          key={id}
          type="button"
          aria-pressed={filter === id}
          onClick={() => pickFilter(id)}
          className={`cursor-pointer text-xs transition-colors ${filter === id ? "text-foreground" : "text-subtle-foreground hover:text-foreground"}`}
        >
          {label}
        </button>
      ))}
    </div>
  );

  return (
    <div data-room-plugin="director" className="absolute inset-0 z-30 min-h-0 overflow-y-auto bg-background text-foreground">
      <div className="mx-auto w-full px-4 pb-10 pt-5" style={{ maxWidth: "760px" }}>
        {entries === null ? (
          <p className="px-2 py-6 text-xs text-subtle-foreground">Loading logs…</p>
        ) : entries.length === 0 ? (
          <div className="px-2 py-8">
            <p className="text-sm text-muted-foreground">No Director logs yet.</p>
            <p className="mt-1 text-xs text-subtle-foreground">
              Each thread the Director checks, proposes, unblocks, retries, or leaves for you will appear here.
            </p>
          </div>
        ) : visible.length === 0 ? (
          <div>
            <div className="mb-1.5 flex items-center justify-between px-2 text-xs text-subtle-foreground">
              <span>Logs</span>
              {filterBar}
            </div>
            <div className="border-t border-border/40 px-2 py-8 text-xs text-subtle-foreground">
              Nothing in this filter.{" "}
              <button type="button" onClick={() => pickFilter("all")} className="cursor-pointer text-foreground underline-offset-2 hover:underline">
                Show all
              </button>
            </div>
          </div>
        ) : (
          groups.map((group, idx) => (
            <section key={group.key} className={idx > 0 ? "mt-6" : undefined}>
              <div className="mb-1.5 flex items-center justify-between px-2 text-xs text-subtle-foreground">
                <span>{group.label}</span>
                {idx === 0 ? filterBar : null}
              </div>
              <div className="border-t border-border/40">
                {group.items.map((entry) => {
                  const open = openId === entry.id;
                  const isAuto = entry.mode === "autonomous";
                  const verbColor =
                    isAuto && (entry.kind === "unblocked" || entry.kind === "retried")
                      ? accentInk
                      : entry.kind === "needs_you" || entry.kind === "approved" || entry.kind === "corrected"
                        ? "var(--foreground)"
                        : "var(--muted-foreground)";
                  return (
                    <div key={entry.id} className={`border-b border-border/30 transition-colors ${open ? "bg-state-hover/35" : ""}`}>
                      <button
                        type="button"
                        aria-expanded={open}
                        onClick={() => {
                          if (!open) track("log_row");
                          setExpandedId(open ? null : entry.id);
                        }}
                        className="grid w-full cursor-pointer items-center gap-3 px-2 py-2.5 text-left hover:bg-state-hover/30"
                        style={{ gridTemplateColumns: "46px 84px 1fr 56px auto 16px" }}
                      >
                        <span className="font-mono text-xs tabular-nums text-subtle-foreground">{formatClock(entry.at)}</span>
                        <span className="truncate font-mono" style={{ color: verbColor, fontSize: "11.5px" }}>{VERB[entry.kind]}</span>
                        <span className="min-w-0 truncate text-sm text-foreground">{entry.threadTitle}</span>
                        <span
                          className="shrink-0 text-right font-mono"
                          style={{ color: isAuto ? accentInk : "var(--subtle-foreground)", fontSize: "11px" }}
                        >
                          {isAuto ? "auto" : "dry run"}
                        </span>
                        <span className="hidden max-w-[110px] shrink-0 truncate text-xs text-subtle-foreground sm:inline">{entry.project}</span>
                        <Icon name={open ? "ChevronDown" : "ChevronRight"} className="size-3.5 text-subtle-foreground/65" />
                      </button>

                      {open ? (
                        <div className="pb-3.5 pr-3 pt-0.5" style={{ paddingLeft: "66px" }}>
                          <div className="grid gap-x-3 gap-y-2 text-xs" style={{ gridTemplateColumns: "46px 1fr" }}>
                            <span className="pt-0.5 font-mono text-subtle-foreground">why</span>
                            <span className="text-sm leading-relaxed text-muted-foreground">{entry.why}</span>
                            {entry.sent ? (
                              <>
                                <span className="pt-0.5 font-mono text-subtle-foreground">{entry.kind === "proposed" ? "draft" : "sent"}</span>
                                <span className="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-foreground/85">“{entry.sent}”</span>
                              </>
                            ) : null}
                            <span />
                            <div className="flex flex-wrap items-center gap-3 pt-0.5 text-xs text-subtle-foreground">
                              <span>{isAuto ? "autonomous" : "dry run"}</span>
                              <span className="sm:hidden">{entry.project}</span>
                              {entry.rule ? <span>rule: {entry.rule}</span> : null}
                              <button
                                type="button"
                                onClick={() => onOpenThread(entry.threadId)}
                                className="ml-auto inline-flex cursor-pointer items-center gap-1 text-muted-foreground transition-colors hover:text-foreground"
                              >
                                Open thread
                                <Icon name="ArrowUpRight" className="size-3" />
                              </button>
                            </div>
                          </div>
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </section>
          ))
        )}
      </div>
    </div>
  );
}

/** Option 2 — Structured Log Stream (David, 2026-12-02). */
function DirectorLogsOverlay({ color }: { color: string }) {
  const rpc = useRpc<typeof directorRpc>();
  const navigate = useRoomNavigate();
  const [entries, setEntries] = useState<LogEntry[] | null>(null);

  const load = useCallback(() => {
    void rpc.call("logs", { limit: 300 }).then(setEntries).catch(() => {});
  }, [rpc]);

  useEffect(load, [load]);
  useRealtime(CHANGED, load);

  return <DirectorLogsList entries={entries} color={color} onOpenThread={(id) => navigate.toThread(id)} />;
}

/** Portals the `Agent / Logs` switch into the Director header and overlays the Logs view over the body. */
export function DirectorLogsHost({
  threadId,
  active,
  color,
  mode,
  onModeChange,
}: {
  threadId: string;
  active: boolean;
  color: string;
  mode: DirectorMode;
  onModeChange(next: DirectorMode): void;
}) {
  const [slots, setSlots] = useState<[Element | null, Element | null]>([null, null]);

  useLayoutEffect(() => {
    if (!active) return;
    const attrs = ["data-thread-header-left-slot", "data-thread-body-overlay"] as const;
    const sels = attrs.map((a) => `[${a}="${CSS.escape(threadId)}"]`);
    let cur: [Element | null, Element | null] = [null, null];

    return observeSlots(() => {
      const ok0 = cur[0]?.isConnected === true && cur[0].getAttribute(attrs[0]) === threadId;
      const ok1 = cur[1]?.isConnected === true && cur[1].getAttribute(attrs[1]) === threadId;
      if (ok0 && ok1) return true;
      const next: [Element | null, Element | null] = [
        ok0 ? cur[0] : document.querySelector(sels[0]!),
        ok1 ? cur[1] : document.querySelector(sels[1]!),
      ];
      if (next[0] !== cur[0] || next[1] !== cur[1]) {
        cur = next;
        setSlots(next);
      }
      return cur[0] !== null && cur[1] !== null;
    }, attrs);
  }, [active, threadId]);

  if (!active) return null;
  const headerSlot = slots[0]?.isConnected ? slots[0] : null;
  const bodySlot = slots[1]?.isConnected ? slots[1] : null;

  return (
    <>
      {headerSlot
        ? createPortal(
            <div data-room-plugin="director" role="tablist" aria-label="Director view" className="ml-4 inline-flex items-center gap-1.5 text-xs leading-none">
              <button
                type="button"
                role="tab"
                aria-selected={mode === "agent"}
                onClick={() => onModeChange("agent")}
                className={`cursor-pointer transition-colors ${mode === "agent" ? "text-foreground/80" : "text-subtle-foreground/65 hover:text-foreground/80"}`}
              >
                Agent
              </button>
              <span aria-hidden="true" className="select-none text-subtle-foreground/30">
                /
              </span>
              <button
                type="button"
                role="tab"
                aria-selected={mode === "logs"}
                onClick={() => onModeChange("logs")}
                className={`cursor-pointer transition-colors ${mode === "logs" ? "text-foreground/80" : "text-subtle-foreground/65 hover:text-foreground/80"}`}
              >
                Logs
              </button>
            </div>,
            headerSlot,
          )
        : null}
      {mode === "logs" && bodySlot ? createPortal(<DirectorLogsOverlay color={color} />, bodySlot) : null}
    </>
  );
}
