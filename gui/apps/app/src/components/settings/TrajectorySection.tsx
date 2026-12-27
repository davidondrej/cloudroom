import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { z } from "zod";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { COLORS, REST, RangeToggle, Stat } from "@/components/settings/UsageSection";
import { curve } from "@/components/settings/WavePlot";
import { SettingsSection } from "@/components/ui/settings-section.js";
import { createLastKnownCache } from "@/lib/settings/caches";
import { sdk } from "@/lib/net/sdk";

// Settings → Analytics → Trajectory: normalized Pace Grid (Option 2, David 2026-12-05).
const LIME = COLORS[0]!;
const BLUE = COLORS[1]!;
const CORAL = COLORS[2]!;
const TEAL = COLORS[3]!;
const CORAL_TEXT = "#f07c4e";

const seriesSchema = z.object({
  id: z.string(),
  providerId: z.string(),
  displayName: z.string(),
  accountLabel: z.nullable(z.string()),
  windowLabel: z.string(),
  bucket: z.enum(["5h", "24h", "7d"]),
  usedPct: z.number(),
  elapsedPct: z.number(),
  paceRatio: z.number(),
  burnPctPerHour: z.number(),
  projectedAtReset: z.number(),
  hitElapsedPct: z.number(),
  hitsInMs: z.nullable(z.number()),
  resetsAt: z.string(),
  resetsInMs: z.number(),
  points: z.array(z.tuple([z.number(), z.number()])),
});

const trajectorySchema = z.object({
  observedAt: z.number(),
  series: z.array(seriesSchema),
});

export type TrajectorySeries = z.infer<typeof seriesSchema>;
export type TrajectoryData = z.infer<typeof trajectorySchema>;

export const TRAJECTORY_QUERY_KEY = ["provider-usage-trajectory"] as const;
const trajectoryCache = createLastKnownCache<TrajectoryData>({
  prefix: "room.usage-trajectory",
  version: "1",
  schema: trajectorySchema,
  maxEntries: 1,
});

function formatSpan(ms: number): string {
  const mins = Math.max(0, Math.round(ms / 60_000));
  if (mins === 0) return "now";
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hrs < 48) return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
  const days = Math.floor(hrs / 24);
  const remHrs = hrs % 24;
  return remHrs > 0 ? `${days}d ${remHrs}h` : `${days}d`;
}

function assignColors(series: readonly TrajectorySeries[]): Map<string, string> {
  const overPalette = [CORAL, BLUE, TEAL, LIME];
  const safePalette = [LIME, TEAL, BLUE, CORAL];
  const used = new Set<string>();
  const pick = (palette: readonly string[]) => {
    const fresh = palette.find((c) => !used.has(c));
    if (fresh) {
      used.add(fresh);
      return fresh;
    }
    return REST;
  };
  const map = new Map<string, string>();
  for (const item of series) map.set(item.id, pick(item.hitsInMs !== null ? overPalette : safePalette));
  return map;
}

const compactName = (name: string) => name.replace(/ Code$/, "");
const shortName = (item: TrajectorySeries) =>
  item.accountLabel ? `${item.displayName} (${item.accountLabel})` : item.displayName;
const formatRate = (pctPerHour: number) =>
  `${pctPerHour >= 10 ? Math.round(pctPerHour) : pctPerHour}%/hr`;

const pathFor = (pts: [number, number][]) =>
  pts.length >= 3 ? curve(pts) : `M${pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" L")}`;

const EMPTY_SERIES: TrajectorySeries[] = [];
const CACHE_MAX_AGE_MS = 15 * 60_000;
const isEarly = (item: TrajectorySeries) => item.elapsedPct < 5 && item.usedPct < 100;
const formatForecast = (item: TrajectorySeries) =>
  isEarly(item)
    ? "too early"
    : item.hitsInMs !== null
      ? item.hitsInMs === 0 ? "at 100% now" : `hits 100% in ${formatSpan(item.hitsInMs)}`
      : `~${item.projectedAtReset}% at reset`;
const W = 640;
const H = 242;
const PAD_T = 26;
const PAD_B = 10;
const PLOT_H = H - PAD_T - PAD_B;
const xOf = (pct: number) => (pct / 100) * W;
const yOf = (pct: number) => PAD_T + (1 - Math.min(100, Math.max(0, pct)) / 100) * PLOT_H;
const ROW_GRID = { gridTemplateColumns: "minmax(0,1fr) 3.5rem 4rem 4rem 11.5rem" };

export function TrajectorySection() {
  const [scope, setScope] = useState<"all" | "5h" | "24h" | "7d">("all");
  const [hoverId, setHoverId] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  const query = useQuery({
    queryKey: TRAJECTORY_QUERY_KEY,
    queryFn: async ({ signal }) => {
      const data = await sdk.plugins.callRpc({
        pluginId: "provider-usage",
        method: "getTrajectory",
        input: { force: false },
        outputSchema: trajectorySchema,
        signal,
      });
      trajectoryCache.write(trajectoryCache.key("default"), data);
      return data;
    },
    initialData: () => {
      const cached = trajectoryCache.read(trajectoryCache.key("default"));
      return cached && Date.now() - cached.observedAt <= CACHE_MAX_AGE_MS ? cached : undefined;
    },
    initialDataUpdatedAt: 0,
    staleTime: 60_000,
    refetchInterval: 60_000,
    retry: false,
  });

  const observedAt = query.data?.observedAt ?? 0;
  const rawSeries = query.data?.series ?? EMPTY_SERIES;
  const allSeries = useMemo(() => {
    if (rawSeries.length === 0) return EMPTY_SERIES;
    const ageMs = observedAt > 0 ? Math.max(0, now - observedAt) : 0;
    return rawSeries.flatMap((s) => {
      const resetsAtMs = Date.parse(s.resetsAt);
      if (Number.isFinite(resetsAtMs) && resetsAtMs <= now) return [];
      const resetsInMs = Number.isFinite(resetsAtMs)
        ? Math.max(0, resetsAtMs - now)
        : Math.max(0, s.resetsInMs - ageMs);
      const hitsInMs = s.hitsInMs !== null ? Math.min(resetsInMs, Math.max(0, s.hitsInMs - ageMs)) : null;
      return [{ ...s, resetsInMs, hitsInMs }];
    });
  }, [rawSeries, observedAt, now]);
  const has24h = allSeries.some((s) => s.bucket === "24h");
  const visible = useMemo(
    () => (scope === "all" ? allSeries : allSeries.filter((s) => s.bucket === scope)),
    [allSeries, scope],
  );
  const colors = useMemo(() => assignColors(visible), [visible]);
  const hovered = hoverId ? visible.find((s) => s.id === hoverId) ?? null : null;

  const nextHit = visible.find((s) => s.hitsInMs !== null) ?? null;
  const fastest = visible.reduce<TrajectorySeries | null>(
    (best, item) => (!best || item.burnPctPerHour > best.burnPctPerHour ? item : best),
    null,
  );
  const safeCount = visible.filter((s) => s.hitsInMs === null).length;
  const overCount = visible.length - safeCount;

  // Collision-avoided inline endpoint labels: top edge for hits, right edge for safe trajectories.
  const labels = useMemo(() => {
    const topXs: number[] = [];
    const rightYs: number[] = [];
    const out: { item: TrajectorySeries; color: string; edge: "top" | "right"; pos: number }[] = [];
    for (const item of visible) {
      if (isEarly(item)) continue;
      const color = colors.get(item.id) ?? REST;
      if (item.hitsInMs !== null) {
        const xPct = Math.min(98, Math.max(10, item.hitElapsedPct));
        if (topXs.every((x) => Math.abs(x - xPct) >= 24)) {
          topXs.push(xPct);
          out.push({ item, color, edge: "top", pos: xPct });
        }
      } else {
        const yPx = yOf(item.projectedAtReset);
        if (rightYs.every((y) => Math.abs(y - yPx) >= 20)) {
          rightYs.push(yPx);
          out.push({ item, color, edge: "right", pos: yPx });
        }
      }
    }
    return out;
  }, [visible, colors]);

  const scopeOptions: { value: "all" | "5h" | "24h" | "7d"; label: string }[] = [
    { value: "all", label: "All" },
    { value: "5h", label: "5h" },
    ...(has24h ? [{ value: "24h" as const, label: "24h" }] : []),
    { value: "7d", label: "7d" },
  ];

  return (
    <SettingsSection
      title="Trajectory"
      description="Every active plan on one pace grid. Above the diagonal means you'll hit 100% before reset."
      action={<RangeToggle label="Window filter" value={scope} options={scopeOptions} onChange={setScope} />}
      plain
    >
      {query.data === undefined ? (
        <p className="text-sm text-muted-foreground">
          {query.isError ? "Enable the Provider Usage plugin to track plan trajectory." : "Loading…"}
        </p>
      ) : allSeries.length === 0 ? (
        <p className="py-10 text-center text-sm text-muted-foreground">
          {query.isError
            ? "Couldn't refresh plan trajectory right now."
            : "No active plan limits tracked yet. Connect Claude Code, Codex, or Antigravity to see burn trajectory."}
        </p>
      ) : (
        <div className="space-y-5">
          <div className="flex gap-3">
            <Stat
              label="Next limit hit"
              value={nextHit ? formatSpan(nextHit.hitsInMs!) : "None"}
              sub={nextHit ? `${compactName(nextHit.displayName)} ${nextHit.bucket}` : "all on track"}
            />
            <Stat
              label="Fastest burn"
              value={fastest && fastest.burnPctPerHour > 0 ? formatRate(fastest.burnPctPerHour) : "—"}
              sub={fastest && fastest.burnPctPerHour > 0 ? `${compactName(fastest.displayName)} ${fastest.bucket}` : undefined}
            />
            <Stat
              label="On track"
              value={`${safeCount} of ${visible.length}`}
              sub={overCount === 0 ? "all safe" : `${overCount} over pace`}
            />
          </div>

          {visible.length === 0 ? (
            <p className="py-8 text-center text-sm text-muted-foreground">No active {scope} windows right now.</p>
          ) : (
            <>
              <div>
                <div className="flex">
                  <div className="relative w-10 shrink-0 font-mono text-[10.5px] text-muted-foreground tabular-nums">
                    <span className="absolute right-3 -translate-y-1/2" style={{ top: `${(yOf(100) / H) * 100}%` }}>100%</span>
                    <span className="absolute right-3 -translate-y-1/2" style={{ top: `${(yOf(50) / H) * 100}%` }}>50%</span>
                    <span className="absolute right-3 -translate-y-1/2" style={{ top: `${(yOf(0) / H) * 100}%` }}>0%</span>
                  </div>
                  <div className="relative min-w-0 flex-1" onMouseLeave={() => setHoverId(null)}>
                    <svg aria-hidden viewBox={`0 0 ${W} ${H}`} className="block w-full overflow-visible">
                      <defs>
                        <linearGradient id="pace-grid-danger" x1="0" y1="0" x2="1" y2="1">
                          <stop offset="0%" stopColor={CORAL} stopOpacity={0.12} />
                          <stop offset="100%" stopColor={CORAL} stopOpacity={0.01} />
                        </linearGradient>
                      </defs>

                      <polygon points={`0,${yOf(0)} 0,${yOf(100)} ${W},${yOf(100)}`} fill="url(#pace-grid-danger)" />

                      {[0, 50, 100].map((v) => (
                        <line key={`h-${v}`} x1={0} x2={W} y1={yOf(v)} y2={yOf(v)} stroke="var(--border)" strokeDasharray={v === 50 ? "3 4" : undefined} strokeWidth={1} />
                      ))}
                      {[25, 50, 75, 100].map((v) => (
                        <line key={`v-${v}`} x1={xOf(v)} x2={xOf(v)} y1={yOf(100)} y2={yOf(0)} stroke="var(--border)" strokeOpacity={0.5} strokeDasharray={v < 100 ? "3 4" : undefined} strokeWidth={1} />
                      ))}

                      <line x1={0} y1={yOf(0)} x2={W} y2={yOf(100)} stroke="var(--muted-foreground)" strokeOpacity={0.45} strokeDasharray="4 4" strokeWidth={1.2} />

                      {visible.map((item) => {
                        const color = colors.get(item.id) ?? REST;
                        const pts: [number, number][] = item.points.map(([e, u]) => [xOf(e), yOf(u)]);
                        const [curX, curY] = pts[pts.length - 1] ?? [xOf(item.elapsedPct), yOf(item.usedPct)];
                        const endX = xOf(item.hitElapsedPct);
                        const endY = yOf(item.hitsInMs !== null ? 100 : item.projectedAtReset);
                        const dimmed = hoverId !== null && hoverId !== item.id;
                        return (
                          <g
                            key={item.id}
                            opacity={dimmed ? 0.25 : 1}
                            className="cursor-pointer transition-opacity"
                            onMouseEnter={() => setHoverId(item.id)}
                          >
                            <path d={pathFor(pts)} fill="none" stroke="transparent" strokeWidth={14} />
                            <path d={pathFor(pts)} fill="none" stroke={color} strokeWidth={hoverId === item.id ? 2.8 : 2.2} strokeLinecap="round" />
                            {!isEarly(item) ? (
                              <>
                                <line x1={curX} y1={curY} x2={endX} y2={endY} stroke={color} strokeWidth={1.6} strokeDasharray="4 4" strokeOpacity={0.85} />
                                <circle cx={endX} cy={endY} r={3.5} fill="var(--background)" stroke={color} strokeWidth={1.8} />
                              </>
                            ) : null}
                            <circle cx={curX} cy={curY} r={4} fill={color} stroke="var(--background)" strokeWidth={1.8} />
                          </g>
                        );
                      })}
                    </svg>

                    <span
                      className="pointer-events-none absolute font-mono text-[10.5px] whitespace-nowrap uppercase tracking-[0.08em]"
                      style={{ top: 36, left: 12, color: "color-mix(in oklab, #d95926 82%, var(--foreground))" }}
                    >
                      over pace · hits limit early
                    </span>
                    <span
                      className="pointer-events-none absolute font-mono text-[10.5px] whitespace-nowrap uppercase tracking-[0.08em] text-muted-foreground/70"
                      style={{ right: 12, bottom: 18 }}
                    >
                      safe pace
                    </span>

                    {labels.map(({ item, color, edge, pos }) => {
                      const dimmed = hoverId !== null && hoverId !== item.id;
                      return edge === "top" ? (
                        <span
                          key={item.id}
                          className="pointer-events-none absolute font-mono text-[11px] font-medium whitespace-nowrap transition-opacity"
                          style={{
                            ...(pos > 84 ? { right: 4 } : { left: `${pos}%`, transform: "translateX(-50%)" }),
                            top: 3,
                            color: color === CORAL ? CORAL_TEXT : color,
                            opacity: dimmed ? 0.25 : 1,
                          }}
                        >
                          {compactName(item.displayName)} {item.bucket} · {Math.round(item.hitElapsedPct)}%
                        </span>
                      ) : (
                        <span
                          key={item.id}
                          className="pointer-events-none absolute font-mono text-[11px] whitespace-nowrap transition-opacity"
                          style={{
                            right: 12,
                            top: `${(pos / H) * 100}%`,
                            transform: "translateY(-135%)",
                            color,
                            opacity: dimmed ? 0.25 : 1,
                          }}
                        >
                          {compactName(item.displayName)} {item.bucket} · {item.projectedAtReset}%
                        </span>
                      );
                    })}

                    {hovered ? (
                      <div
                        className="pointer-events-none absolute top-9 z-10 min-w-52 rounded-md border border-border bg-popover px-3 py-2.5 text-xs text-popover-foreground shadow-md"
                        style={hovered.elapsedPct > 55 ? { left: 12 } : { right: 12 }}
                      >
                        <div className="flex items-center gap-2 font-medium text-foreground">
                          <span className="size-2 shrink-0 rounded-full" style={{ background: colors.get(hovered.id) }} />
                          <span className="truncate">{shortName(hovered)} · {hovered.bucket}</span>
                        </div>
                        <div className="mt-1.5 space-y-0.5 font-mono text-[11px] tabular-nums">
                          <div className="flex justify-between gap-4">
                            <span className="text-muted-foreground">Used / elapsed</span>
                            <span>{Math.round(hovered.usedPct)}% / {Math.round(hovered.elapsedPct)}%</span>
                          </div>
                          <div className="flex justify-between gap-4">
                            <span className="text-muted-foreground">Pace</span>
                            <span style={{ color: hovered.paceRatio > 1 ? CORAL_TEXT : undefined }}>
                              {isEarly(hovered) ? "—" : `${hovered.paceRatio.toFixed(1)}× (${hovered.burnPctPerHour}%/hr)`}
                            </span>
                          </div>
                          <div className="flex justify-between gap-4">
                            <span className="text-muted-foreground">Resets in</span>
                            <span>{formatSpan(hovered.resetsInMs)}</span>
                          </div>
                          <div className="flex justify-between gap-4 border-t border-border pt-1">
                            <span className="text-muted-foreground">Forecast</span>
                            <span style={{ color: hovered.hitsInMs !== null ? CORAL_TEXT : undefined }}>
                              {formatForecast(hovered)}
                            </span>
                          </div>
                        </div>
                      </div>
                    ) : null}
                  </div>
                </div>

                <div className="relative mt-2 ml-10 h-4 font-mono text-[10.5px] text-muted-foreground">
                  {[
                    { pct: 0, text: "0% elapsed" },
                    { pct: 25, text: "25%" },
                    { pct: 50, text: "50%" },
                    { pct: 75, text: "75%" },
                    { pct: 100, text: "100% reset" },
                  ].map((t) => (
                    <span
                      key={t.text}
                      className={cn("absolute whitespace-nowrap", t.pct === 0 ? "left-0" : t.pct === 100 ? "right-0" : "-translate-x-1/2")}
                      style={t.pct === 0 || t.pct === 100 ? undefined : { left: `${t.pct}%` }}
                    >
                      {t.text}
                    </span>
                  ))}
                </div>
              </div>

              <div role="list" aria-label="Plan burn trajectories">
                <div className="grid h-7 items-center gap-3 text-[11px] text-muted-foreground" style={ROW_GRID}>
                  <span>Plan</span>
                  <span className="text-right">Win</span>
                  <span className="text-right">Used</span>
                  <span className="text-right">Pace</span>
                  <span className="text-right">Forecast</span>
                </div>
                {visible.map((item) => {
                  const color = colors.get(item.id) ?? REST;
                  return (
                    <div
                      key={item.id}
                      role="listitem"
                      onMouseEnter={() => setHoverId(item.id)}
                      onMouseLeave={() => setHoverId(null)}
                      className={cn(
                        "grid h-8 items-center gap-3 border-t border-border font-mono text-xs transition-colors",
                        hoverId === item.id && "bg-state-hover",
                      )}
                      style={ROW_GRID}
                    >
                      <span className="flex min-w-0 items-center gap-2 text-foreground">
                        <span className="size-2 shrink-0 rounded-full" style={{ background: color }} />
                        <span className="truncate">{shortName(item)}</span>
                      </span>
                      <span className="text-right text-muted-foreground">{item.bucket}</span>
                      <span className="text-right text-foreground tabular-nums">{Math.round(item.usedPct)}%</span>
                      <span className="text-right tabular-nums" style={{ color: item.paceRatio > 1 ? CORAL_TEXT : "var(--muted-foreground)" }}>
                        {isEarly(item) ? "—" : `${item.paceRatio.toFixed(1)}×`}
                      </span>
                      <span className="text-right tabular-nums" style={{ color: item.hitsInMs !== null ? CORAL_TEXT : "var(--muted-foreground)" }}>
                        {formatForecast(item)}
                      </span>
                    </div>
                  );
                })}
              </div>
            </>
          )}

          <p className="text-xs text-muted-foreground">
            {query.isError && observedAt > 0
              ? `Couldn't refresh right now — showing cached data from ${now - observedAt < 60_000 ? "just now" : `${formatSpan(now - observedAt)} ago`}.`
              : "Recorded from Provider Usage snapshots. Curve fills in as your plans update; forecasts tighten over each window."}
          </p>
        </div>
      )}
    </SettingsSection>
  );
}
