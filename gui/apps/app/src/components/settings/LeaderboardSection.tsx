import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import { z } from "zod";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { RangeToggle, Stat } from "@/components/settings/UsageSection";
import { curve } from "@/components/settings/WavePlot";
import { useCloudroomAccount } from "@/hooks/queries/cloudroom-queries";
import { useSystemConfig } from "@/hooks/queries/system-queries";
import { fetchWithAppSurface } from "@/lib/shell/surface";
import { getLocalStorage } from "@/lib/settings/storage";
import { getSettingsSectionRoutePath } from "./settings-sections";

export type LeaderboardRange = "day" | "week" | "month";

const standingSchema = z.object({
  rank: z.number().nullable(), topPercent: z.number().nullable(),
  hrs: z.number().default(0), localHrs: z.number().default(0), cloudHrs: z.number().default(0), delta: z.number().nullable(), isNew: z.boolean().optional(),
  nextMilestone: z.object({ label: z.string(), gapHrs: z.number(), targetHandle: z.string().nullable() }).nullable(),
  peakDay: z.object({ label: z.string(), hrs: z.number() }).nullable().optional(),
});
const rowSchema = z.object({
  rank: z.number(), handle: z.string(), isPublic: z.boolean(), plan: z.string().nullable(),
  hrs: z.number(), localHrs: z.number(), cloudHrs: z.number(), delta: z.number().nullable(), isNew: z.boolean().optional(), rhythm: z.array(z.number()), self: z.boolean(),
});
const leaderboardSchema = z.object({
  available: z.boolean(), range: z.enum(["day", "week", "month"]), updatedAt: z.string(),
  visibility: z.object({ public: z.boolean(), handle: z.string().nullable() }),
  standing: z.object({
    today: standingSchema, week: standingSchema, month: standingSchema, streakDays: z.number(),
    last14Days: z.array(z.object({ date: z.string(), hrs: z.number(), rank: z.number().nullable() })),
  }),
  board: z.object({ rows: z.array(rowSchema), selfRow: rowSchema.nullable() }),
});

export type LeaderboardData = z.infer<typeof leaderboardSchema>;
type Standing = z.infer<typeof standingSchema>;
type Row = z.infer<typeof rowSchema>;
type Visibility = LeaderboardData["visibility"];

export const LEADERBOARD_KEY = ["cloudroom-leaderboard"] as const;
const CACHE_TTL_MS = 15 * 60_000;
const storageKey = (id: string, range: LeaderboardRange) => `cloudroom.leaderboard.v3.${id}.${range}`;
const readCached = (id: string, range: LeaderboardRange): LeaderboardData | undefined => {
  if (!id) return undefined;
  try {
    const storage = getLocalStorage();
    const raw = JSON.parse(storage?.getItem(storageKey(id, range)) ?? "null") as { at?: unknown; data?: unknown } | null;
    if (!raw || typeof raw.at !== "number" || Date.now() - raw.at > CACHE_TTL_MS) {
      storage?.removeItem(storageKey(id, range));
      return undefined;
    }
    const parsed = leaderboardSchema.safeParse(raw.data);
    return parsed.success ? parsed.data : undefined;
  } catch { return undefined; }
};
const writeCached = (id: string, range: LeaderboardRange, data: LeaderboardData) => {
  try {
    // Never persist other users' handles to localStorage so opt-outs don't linger on disk.
    const stripHandle = (s: Standing): Standing => (s.nextMilestone ? { ...s, nextMilestone: { ...s.nextMilestone, targetHandle: null } } : s);
    const sanitized: LeaderboardData = {
      ...data,
      standing: { ...data.standing, today: stripHandle(data.standing.today), week: stripHandle(data.standing.week), month: stripHandle(data.standing.month) },
      board: {
        ...data.board,
        rows: data.board.rows.map((r) => (r.self ? r : { ...r, handle: "Anonymous", isPublic: false })),
      },
    };
    getLocalStorage()?.setItem(storageKey(id, range), JSON.stringify({ at: Date.now(), data: sanitized }));
  } catch { /* quota */ }
};

function useLeaderboard(range: LeaderboardRange) {
  const account = useCloudroomAccount().data;
  const accountId = account?.account?.id ?? "";
  return useQuery({
    queryKey: [...LEADERBOARD_KEY, accountId, range],
    enabled: Boolean(accountId && !account?.signingIn && account?.ready),
    retry: false,
    staleTime: 10 * 60_000,
    initialData: () => readCached(accountId, range),
    initialDataUpdatedAt: 0,
    queryFn: async ({ signal }) => {
      const res = await fetchWithAppSurface(`/api/v1/cloudroom/account/leaderboard?range=${range}`, { signal });
      const body = (await res.json().catch(() => null)) as { message?: unknown; error?: unknown } | null;
      if (!res.ok) throw new Error(typeof body?.message === "string" ? body.message : typeof body?.error === "string" ? body.error : "Leaderboard is unavailable right now.");
      const parsed = leaderboardSchema.parse(body);
      writeCached(accountId, range, parsed);
      return parsed;
    },
  });
}

function useToggleVisibility() {
  const client = useQueryClient();
  const accountId = useCloudroomAccount().data?.account?.id ?? "";
  return useMutation({
    mutationFn: async (makePublic: boolean) => {
      const res = await fetchWithAppSurface("/api/v1/cloudroom/account/leaderboard/visibility", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ public: makePublic }),
      });
      const body = (await res.json().catch(() => null)) as { visibility?: Visibility; message?: unknown; error?: unknown } | null;
      if (!res.ok || !body?.visibility) throw new Error(typeof body?.message === "string" ? body.message : typeof body?.error === "string" ? body.error : "Could not update leaderboard visibility.");
      return body.visibility;
    },
    onSuccess: (visibility) => {
      for (const range of ["day", "week", "month"] as const) {
        client.setQueryData<LeaderboardData>([...LEADERBOARD_KEY, accountId, range], (prev) => {
          if (!prev) return prev;
          const patch = (r: Row): Row => (r.self ? { ...r, isPublic: visibility.public, handle: visibility.public && visibility.handle ? `@${visibility.handle}` : "Anonymous" } : r);
          const next: LeaderboardData = { ...prev, visibility, board: { rows: prev.board.rows.map(patch), selfRow: prev.board.selfRow ? patch(prev.board.selfRow) : null } };
          writeCached(accountId, range, next);
          return next;
        });
      }
    },
  });
}

const fmtDelta = (d: number | null, isNew?: boolean) => (isNew ? "NEW" : !d ? "—" : d > 0 ? `↑ ${d}` : `↓ ${Math.abs(d)}`);
const standingLabel = (s: Standing | null) => (!s ? "—" : s.rank ? `#${s.rank}` : s.topPercent !== null ? `Top ${s.topPercent}%` : s.hrs > 0 ? "Building" : "—");
const fmtDate = (iso: string, todayIso: string) =>
  iso === todayIso ? "Today" : new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const visLabel = (v: Visibility) => (v.public && v.handle ? `Public · @${v.handle}` : "Anonymous");

function VisibilityToggle({ visibility, pending, onToggle, compact }: { visibility: Visibility; pending: boolean; onToggle: () => void; compact?: boolean }) {
  const [hovered, setHovered] = useState(false);
  const tip = visibility.public
    ? `Shown on the public board as @${visibility.handle}. Click to switch to Anonymous.`
    : "Hidden from other users. Your rank is still calculated privately.";
  return (
    <div className="relative">
      {compact ? (
        <button type="button" disabled={pending} onClick={onToggle} onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}
          className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-[11px] text-subtle-foreground/75 transition-colors hover:bg-state-hover hover:text-foreground disabled:opacity-50">
          <Icon name={visibility.public ? "Eye" : "EyeOff"} className={cn("size-3", visibility.public ? "text-primary" : "text-muted-foreground")} aria-hidden />
          <span>{visLabel(visibility)}</span>
        </button>
      ) : (
        <Button type="button" variant="outline" size="sm" disabled={pending} onClick={onToggle} onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}
          className="h-8 min-w-[9.5rem] justify-center gap-1.5 px-2.5 text-xs font-normal text-muted-foreground hover:text-foreground">
          <Icon name={visibility.public ? "Eye" : "EyeOff"} className={cn("size-3.5", visibility.public ? "text-primary" : "text-muted-foreground")} aria-hidden />
          <span>{visLabel(visibility)}</span>
        </Button>
      )}
      {hovered && (
        <div className="pointer-events-none absolute right-0 bottom-full z-20 mb-2 w-60 rounded-lg border border-border bg-popover px-2.5 py-1.5 text-[11px] text-muted-foreground shadow-xl">{tip}</div>
      )}
    </div>
  );
}

/** Quiet 4-cell standing strip at the bottom of Settings → Account (Design #1). */
export function AccountStandingBar() {
  const navigate = useNavigate();
  const account = useCloudroomAccount().data;
  const config = useSystemConfig().data;
  const query = useLeaderboard("day");
  const toggle = useToggleVisibility();
  const [hovered, setHovered] = useState<"today" | "week" | null>(null);
  const [hoveredBar, setHoveredBar] = useState<number | null>(null);

  if (!account?.account || account.signingIn || !account.ready) return null;
  const data = query.data;
  if (data && !data.available) return null;

  const telemetryOff = config?.telemetryAllowed === false || config?.generalSettings.telemetryEnabled === false;
  const openBoard = () => navigate(getSettingsSectionRoutePath("leaderboard"));
  if (!data) {
    if (!telemetryOff) return null;
    return (
      <div className="flex items-center justify-between gap-4 rounded-xl bg-surface-recessed px-4 py-3 text-xs text-muted-foreground">
        <span>Turn on usage data in General to track your daily and weekly builder rank.</span>
        <Button variant="outline" size="sm" className="h-7 shrink-0 gap-1.5 px-2.5 text-xs" onClick={openBoard}>Leaderboard<Icon name="ArrowRight" className="size-3" aria-hidden /></Button>
      </div>
    );
  }

  const { today, week, streakDays, last14Days } = data.standing;
  const maxDayHrs = Math.max(...last14Days.map((d) => d.hrs), 0.1);
  const todayIso = last14Days[last14Days.length - 1]?.date ?? "";
  const activeDay = hoveredBar !== null ? last14Days[hoveredBar] : null;

  const cell = (kind: "today" | "week", title: string, s: Standing) => (
    <button type="button" onClick={openBoard} onMouseEnter={() => setHovered(kind)} onMouseLeave={() => setHovered((c) => (c === kind ? null : c))}
      className={cn("relative px-4 py-3.5 text-left transition-colors duration-150 hover:bg-state-hover", kind === "today" && "rounded-l-xl")}>
      {hovered === kind && s.hrs > 0 && (
        <div className="pointer-events-none absolute -top-2 left-3 z-20 w-56 -translate-y-full rounded-lg border border-border bg-popover px-3 py-2 text-left shadow-xl">
          <div className="flex items-center justify-between font-mono text-[11px] tabular-nums">
            <span className="font-semibold text-foreground">{standingLabel(s)}</span>
            <span className="text-primary">{s.hrs.toFixed(1)}h</span>
          </div>
          <p className="mt-1 font-mono text-[11px] text-muted-foreground tabular-nums">
            {kind === "week" && s.peakDay ? `Peak day: ${s.peakDay.label} · ${s.peakDay.hrs.toFixed(1)}h` : `${s.localHrs.toFixed(1)}h local · ${s.cloudHrs.toFixed(1)}h cloud`}
          </p>
          {s.nextMilestone && (
            <p className="mt-0.5 text-[11px] text-subtle-foreground/80">
              {s.nextMilestone.gapHrs.toFixed(1)}h behind {s.nextMilestone.label}{s.nextMilestone.targetHandle ? ` (${s.nextMilestone.targetHandle})` : ""}
            </p>
          )}
        </div>
      )}
      <p className="text-2xs font-medium tracking-[0.08em] text-subtle-foreground uppercase">{title}</p>
      <div className="mt-1.5 flex items-baseline gap-2 tabular-nums">
        <span className="font-mono text-xl leading-none font-semibold text-foreground">{standingLabel(s)}</span>
        {(s.isNew || (s.delta !== null && s.delta !== 0)) && <span className={cn("font-mono text-xs", s.isNew || (s.delta ?? 0) > 0 ? "text-primary" : "text-muted-foreground")}>{fmtDelta(s.delta, s.isNew)}</span>}
      </div>
      <p className="mt-1 text-xs text-subtle-foreground/75 tabular-nums">{s.hrs > 0 ? `${s.hrs.toFixed(1)} agent hrs` : telemetryOff ? "Usage data is off" : "No turns yet"}</p>
    </button>
  );

  return (
    <div data-testid="account-standing-bar" className="relative rounded-xl bg-surface-recessed">
      <div className="grid divide-y divide-border sm:grid-cols-[1fr_1fr_11.5rem_auto] sm:divide-x sm:divide-y-0">
        {cell("today", "Today", today)}
        {cell("week", "This week", week)}
        <div onMouseLeave={() => setHoveredBar(null)} className="relative flex flex-col justify-between px-4 py-3.5 transition-colors duration-150 hover:bg-state-hover/50">
          {activeDay && hoveredBar !== null && (
            <div className="pointer-events-none absolute -top-2 z-20 -translate-x-1/2 -translate-y-full whitespace-nowrap rounded-lg border border-border bg-popover px-2.5 py-1.5 font-mono text-[11px] shadow-xl tabular-nums"
              style={{ left: `${16 + ((hoveredBar + 0.5) / Math.max(last14Days.length, 1)) * 152}px` }}>
              <span className="text-muted-foreground">{fmtDate(activeDay.date, todayIso)}</span>
              <span className="mx-1.5 opacity-35">·</span>
              <span className="font-semibold text-foreground">{activeDay.hrs.toFixed(1)}h</span>
              {activeDay.rank !== null && <><span className="mx-1.5 opacity-35">·</span><span className="text-primary">#{activeDay.rank}</span></>}
            </div>
          )}
          <div className="flex items-baseline justify-between gap-2">
            <p className="text-2xs font-medium tracking-[0.08em] text-subtle-foreground uppercase">Streak</p>
            <span className="font-mono text-xs font-semibold text-foreground tabular-nums">{streakDays}d</span>
          </div>
          <div className="mt-2.5 flex h-7 items-end gap-[3px]">
            {last14Days.map((day, i) => {
              const active = hoveredBar === i, dim = hoveredBar !== null && !active;
              const pct = day.hrs > 0 ? Math.max(0.18, day.hrs / maxDayHrs) : 0.1;
              return (
                <button key={day.date} type="button" aria-label={`${fmtDate(day.date, todayIso)}: ${day.hrs.toFixed(1)}h`} onMouseEnter={() => setHoveredBar(i)} className="flex h-full flex-1 items-end focus:outline-none">
                  <span className={cn("block w-full rounded-[1px] transition-all duration-150",
                    active ? "bg-primary shadow-[0_0_8px_var(--primary)]"
                      : day.hrs > 0 && i >= last14Days.length - 4 ? (dim ? "bg-primary/40" : "bg-primary")
                      : day.hrs > 0 ? (dim ? "bg-foreground/12" : "bg-foreground/25") : "bg-foreground/8")}
                    style={{ height: `${Math.round(pct * 100)}%` }} />
                </button>
              );
            })}
          </div>
          <p className="mt-1 font-mono text-2xs text-subtle-foreground/75 tabular-nums">
            {activeDay ? `${fmtDate(activeDay.date, todayIso)} · ${activeDay.hrs.toFixed(1)}h` : "Last 14 days"}
          </p>
        </div>
        <div className="flex flex-col items-end justify-center gap-1.5 px-4 py-3.5">
          <Button variant="outline" size="sm" onClick={openBoard} className="h-8 gap-1.5 px-3 text-xs">Leaderboard<Icon name="ArrowRight" className="size-3.5" aria-hidden /></Button>
          <VisibilityToggle visibility={data.visibility} pending={toggle.isPending} onToggle={() => toggle.mutate(!data.visibility.public)} compact />
        </div>
      </div>
      {toggle.error instanceof Error && <p role="alert" className="border-t border-border px-4 py-2 text-xs text-destructive">{toggle.error.message}</p>}
    </div>
  );
}

const SPARK_W = 104, SPARK_H = 18;
const RANGE_LABEL: Record<LeaderboardRange, string> = { day: "Today", week: "Week", month: "Month" };

/** Dedicated Settings → Account → Leaderboard tab. */
export function LeaderboardSettingsSection() {
  const navigate = useNavigate();
  const account = useCloudroomAccount().data;
  const signedIn = Boolean(account?.account && !account?.signingIn);
  const [range, setRange] = useState<LeaderboardRange>("day");
  const [hoveredRank, setHoveredRank] = useState<number | null>(null);
  const query = useLeaderboard(range);
  const toggle = useToggleVisibility();

  if (!signedIn) {
    return (
      <section className="space-y-5" data-testid="leaderboard-tab">
        <div>
          <h2 className="text-sm font-semibold text-foreground">Leaderboard</h2>
          <p className="mt-0.5 text-xs text-subtle-foreground/75">Most active builders across Local and Cloud agent turns.</p>
        </div>
        <div className="flex items-center justify-between gap-4 rounded-xl bg-surface-recessed px-4 py-4">
          <div className="min-w-0">
            <p className="text-sm font-medium text-foreground">Sign in to see your rank</p>
            <p className="mt-0.5 text-xs text-subtle-foreground/75">Anonymous by default. Opt in any time to show your GitHub handle.</p>
          </div>
          <Button type="button" size="sm" className="h-8 shrink-0 gap-1.5 px-3.5 text-xs" onClick={() => navigate(getSettingsSectionRoutePath("account"))}>
            Sign in<Icon name="ArrowRight" className="size-3.5" aria-hidden />
          </Button>
        </div>
      </section>
    );
  }

  const data = query.data;
  const s = data ? (range === "day" ? data.standing.today : range === "week" ? data.standing.week : data.standing.month) : null;
  const rows = data ? [...data.board.rows, ...(data.board.selfRow ? [data.board.selfRow] : [])] : [];
  const maxHrs = Math.max(...rows.map((r) => r.hrs), 0.1);

  return (
    <section className="space-y-5" data-testid="leaderboard-tab">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-foreground">Leaderboard</h2>
          <p className="mt-0.5 text-xs text-subtle-foreground/75">Most active builders across Local and Cloud agent turns. Refreshes every 15 minutes.</p>
        </div>
        <div className="flex shrink-0 items-center gap-2.5">
          {data && <VisibilityToggle visibility={data.visibility} pending={toggle.isPending} onToggle={() => toggle.mutate(!data.visibility.public)} />}
          <RangeToggle value={range} options={[{ value: "day", label: "Today" }, { value: "week", label: "Week" }, { value: "month", label: "Month" }]} onChange={setRange} />
        </div>
      </div>

      {toggle.error instanceof Error && <p role="alert" className="text-xs text-destructive">{toggle.error.message}</p>}

      {query.isError && !data ? (
        <p className="text-sm text-muted-foreground">{query.error instanceof Error ? query.error.message : "Could not load leaderboard."}</p>
      ) : !data ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : !data.available ? (
        <p className="text-sm text-muted-foreground">Leaderboard is not available on this server.</p>
      ) : (
        <>
          <div className="flex gap-3">
            <Stat label={`Your rank · ${RANGE_LABEL[range]}`} value={standingLabel(s)}
              sub={s?.isNew ? "New in Top 100" : s?.delta ? fmtDelta(s.delta) : s?.rank ? "Top 100" : s?.hrs ? "Outside Top 100" : undefined} />
            <Stat label="Agent hours" value={`${(s?.hrs ?? 0).toFixed(1)}h`}
              sub={s && s.cloudHrs > 0 ? `${s.cloudHrs.toFixed(1)}h in cloud` : s?.localHrs ? "Local turns" : undefined} />
            <Stat label="Next milestone" value={s?.rank === 1 ? "#1" : s?.nextMilestone?.label ?? "—"}
              sub={s?.rank === 1 ? "Leading the board" : s?.nextMilestone ? `${s.nextMilestone.gapHrs.toFixed(1)}h to pass` : undefined} />
          </div>

          {rows.length === 0 ? (
            <p className="rounded-xl bg-surface-recessed px-4 py-6 text-center text-sm text-muted-foreground">No agent hours logged for {RANGE_LABEL[range].toLowerCase()} yet.</p>
          ) : (
            <div className="overflow-hidden rounded-xl bg-surface-recessed">
              <div className="grid h-7 grid-cols-[2.5rem_11.5rem_1fr_6.5rem_4.75rem_2.75rem] items-center gap-3 border-b border-border/70 px-4 text-[11px] text-subtle-foreground/75">
                <span>#</span><span>Builder</span><span>Share</span><span>7d rhythm</span><span className="text-right">Agent hrs</span><span className="text-right">Move</span>
              </div>
              {rows.map((row, idx) => {
                const pinnedGap = row.self && row.rank > 10, isHov = hoveredRank === row.rank;
                const series = row.rhythm.length >= 2 ? row.rhythm : [0, row.hrs];
                const lo = Math.min(...series) * 0.82, span = Math.max(Math.max(...series) - lo, 0.1);
                const pts: [number, number][] = series.map((v, i) => [(i / (series.length - 1)) * SPARK_W, SPARK_H - 2 - ((v - lo) / span) * (SPARK_H - 4)]);
                return (
                  <div key={`${range}-${row.rank}-${row.self ? "self" : idx}`} onMouseEnter={() => setHoveredRank(row.rank)} onMouseLeave={() => setHoveredRank((r) => (r === row.rank ? null : r))}
                    className={cn("grid h-9 grid-cols-[2.5rem_11.5rem_1fr_6.5rem_4.75rem_2.75rem] items-center gap-3 px-4 font-mono text-xs tabular-nums transition-colors duration-150",
                      idx > 0 && !pinnedGap && "border-t border-border/60", pinnedGap && "border-t border-dashed border-border",
                      row.self ? (isHov ? "bg-primary/[0.14]" : "bg-primary/[0.08]") : isHov ? "bg-state-hover" : "")}>
                    <span className={cn(row.self ? "font-semibold text-primary" : isHov ? "text-foreground" : "text-muted-foreground")}>{String(row.rank).padStart(2, "0")}</span>
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className={cn("truncate", row.self ? (row.isPublic ? "font-semibold text-foreground" : "italic text-muted-foreground") : row.isPublic ? "text-foreground/90" : "text-muted-foreground")}>{row.handle}</span>
                      {row.self ? <span className="shrink-0 rounded-sm bg-primary/15 px-1 py-0.5 text-[10px] leading-none font-semibold text-primary">you</span>
                        : row.plan ? <span className="shrink-0 text-[10px] text-subtle-foreground/65">{row.plan}</span> : null}
                    </span>
                    <div className="flex min-w-0 items-center gap-2">
                      {isHov ? (
                        <span className="truncate text-[11px] text-muted-foreground">
                          <span className="text-foreground/90">{row.localHrs.toFixed(1)}h</span> local<span className="mx-1 opacity-40">·</span><span className="text-foreground/90">{row.cloudHrs.toFixed(1)}h</span> cloud
                        </span>
                      ) : (
                        <span className="h-2 w-full overflow-hidden rounded-xs bg-foreground/8">
                          <span className={cn("block h-full rounded-xs transition-all duration-200", row.self ? "bg-primary" : "bg-foreground/30")} style={{ width: `${Math.max(2, (row.hrs / maxHrs) * 100)}%` }} />
                        </span>
                      )}
                    </div>
                    <svg aria-hidden viewBox={`0 0 ${SPARK_W} ${SPARK_H}`} preserveAspectRatio="none" className={cn("w-full transition-colors duration-150", row.self ? "text-primary" : isHov ? "text-foreground/85" : "text-foreground/40")} style={{ height: SPARK_H }}>
                      <path d={curve(pts)} fill="none" stroke="currentColor" strokeWidth={isHov || row.self ? 1.5 : 1.25} vectorEffect="non-scaling-stroke" />
                    </svg>
                    <span className={cn("text-right", row.self || isHov ? "font-semibold text-foreground" : "text-foreground/90")}>{row.hrs.toFixed(1)}h</span>
                    <span className={cn("text-right", row.isNew || (row.delta && row.delta > 0) ? "text-primary" : "text-muted-foreground")}>{fmtDelta(row.delta, row.isNew)}</span>
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}
    </section>
  );
}
