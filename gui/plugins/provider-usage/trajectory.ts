import { z } from "zod";
import type { UsageMachine } from "./usage-schema.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const RESET_DRIFT_MS = 10 * 60_000;
const DEDUP_INTERVAL_MS = 30 * 60_000;
const EARLY_ELAPSED_PCT = 5;
const MAX_POINTS = 48;

export const trajectoryBucketSchema = z.enum(["5h", "24h", "7d"]);
export type TrajectoryBucket = z.infer<typeof trajectoryBucketSchema>;

export const trajectorySeriesSchema = z.strictObject({
  id: z.string(),
  providerId: z.string(),
  displayName: z.string(),
  accountLabel: z.nullable(z.string()),
  windowLabel: z.string(),
  bucket: trajectoryBucketSchema,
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

export const trajectoryResponseSchema = z.strictObject({
  observedAt: z.number(),
  series: z.array(trajectorySeriesSchema),
});

export type TrajectorySeries = z.infer<typeof trajectorySeriesSchema>;
export type TrajectoryResponse = z.infer<typeof trajectoryResponseSchema>;

export interface StoredWindowTrail {
  resetsAt: number;
  points: [number, number][];
}
export type TrajectoryHistory = Record<string, StoredWindowTrail>;

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));
const round1 = (v: number) => Math.round(v * 10) / 10;

export function parseWindowSpec(label: string): { bucket: TrajectoryBucket; durationMs: number } | null {
  if (/limit hit/i.test(label)) return null;
  if (/\b5\s*h\b|(?:five|5)[- ]?hour/i.test(label)) return { bucket: "5h", durationMs: 5 * HOUR_MS };
  if (/\b7\s*d\b|week/i.test(label)) return { bucket: "7d", durationMs: 7 * DAY_MS };
  if (/\b24\s*h\b|daily|\b1\s*d\b/i.test(label)) return { bucket: "24h", durationMs: DAY_MS };
  return null;
}

const primaryMachine = (machines: readonly UsageMachine[]) =>
  machines.find((machine) => machine.primary) ?? machines[0] ?? null;

const historyKey = (providerId: string, account: string | null, label: string) =>
  `${providerId}::${!account || account === "local" ? "default" : account}::${label}`;

export function parseTrajectoryHistory(raw: unknown): TrajectoryHistory {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const out: TrajectoryHistory = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
    const resetsAt = (value as { resetsAt?: unknown }).resetsAt;
    const points = (value as { points?: unknown }).points;
    if (typeof resetsAt !== "number" || !Number.isFinite(resetsAt) || !Array.isArray(points)) continue;
    const clean: [number, number][] = [];
    for (const pt of points) {
      if (Array.isArray(pt) && typeof pt[0] === "number" && typeof pt[1] === "number" && Number.isFinite(pt[0]) && Number.isFinite(pt[1])) {
        clean.push([pt[0], pt[1]]);
      }
    }
    if (clean.length > 0) out[key] = { resetsAt, points: clean.slice(-MAX_POINTS) };
  }
  return out;
}

function capPoints(points: [number, number][]): [number, number][] {
  if (points.length <= MAX_POINTS) return points;
  // Always keep the earliest point in this window and the most recent tail.
  const first = points[0]!;
  const tail = points.slice(-(MAX_POINTS - 1));
  return [first, ...tail];
}

function appendWindows(
  history: TrajectoryHistory,
  providerId: string,
  account: string | null,
  windows: readonly { label: string; usedPercent: number; resetsAt: string | null }[],
  observedAt: number,
): boolean {
  if (!Number.isFinite(observedAt) || observedAt <= 0) return false;
  let changed = false;
  for (const win of windows) {
    if (!win.resetsAt || !parseWindowSpec(win.label)) continue;
    const resetsAtMs = Date.parse(win.resetsAt);
    if (!Number.isFinite(resetsAtMs) || resetsAtMs <= observedAt) continue;
    const used = round1(clamp(win.usedPercent, 0, 100));
    const key = historyKey(providerId, account, win.label);
    const entry = history[key];
    const last = entry?.points[entry.points.length - 1];
    const rolled = !entry || Math.abs(entry.resetsAt - resetsAtMs) > RESET_DRIFT_MS;

    if (rolled) {
      history[key] = { resetsAt: resetsAtMs, points: [[observedAt, used]] };
      changed = true;
      continue;
    }
    if (last && (observedAt <= last[0] || used < last[1])) continue;
    if (last && Math.abs(last[1] - used) < 0.5 && observedAt - last[0] < DEDUP_INTERVAL_MS) continue;
    entry.resetsAt = resetsAtMs;
    entry.points = capPoints([...entry.points, [observedAt, used]]);
    changed = true;
  }
  return changed;
}

/** Appends windows from a single background provider measurement; returns true if anything changed. */
export function recordMeasurementTrajectory(
  history: TrajectoryHistory,
  providerId: string,
  windows: readonly { label: string; usedPercent: number; resetsAt: string | null }[],
  observedAt: number,
  account: string | null = null,
): boolean {
  return appendWindows(history, providerId, account, windows, observedAt);
}

/** Appends changed window readings into `history` in place; returns true if anything changed. */
export function recordMachinesTrajectory(
  history: TrajectoryHistory,
  machines: UsageMachine[],
  observedAtByProviderId: ReadonlyMap<string, number>,
  now = Date.now(),
): boolean {
  const machine = primaryMachine(machines);
  let changed = false;

  if (machine) {
    for (const provider of machine.providers) {
      if (provider.usage?.status !== "ok") continue;
      const observedAt = observedAtByProviderId.get(provider.id) ?? 0;
      const acct = provider.accountId ?? null;
      if (appendWindows(history, provider.providerId, acct, provider.usage.windows, observedAt)) changed = true;
    }
  }

  for (const [key, entry] of Object.entries(history)) {
    if (entry.resetsAt < now - DAY_MS) {
      delete history[key];
      changed = true;
    }
  }
  return changed;
}

/** Computes Pace Grid series from current snapshot + recorded window history. */
export function buildTrajectory(
  history: TrajectoryHistory,
  machines: UsageMachine[],
  now = Date.now(),
): TrajectoryResponse {
  const machine = primaryMachine(machines);
  if (!machine) return { observedAt: now, series: [] };

  const series: TrajectorySeries[] = [];
  for (const provider of machine.providers) {
    if (provider.inUse === false || provider.duplicate || provider.usage?.status !== "ok") continue;
    const acct = provider.accountId ?? null;
    for (const win of provider.usage.windows) {
      const spec = parseWindowSpec(win.label);
      if (!spec || !win.resetsAt) continue;
      const resetsAtMs = Date.parse(win.resetsAt);
      if (!Number.isFinite(resetsAtMs) || resetsAtMs <= now) continue;

      const windowStart = resetsAtMs - spec.durationMs;
      const elapsedPct = clamp(((now - windowStart) / spec.durationMs) * 100, 0, 100);
      const usedPct = clamp(win.usedPercent, 0, 100);
      const resetsInMs = Math.max(0, resetsAtMs - now);

      const key = historyKey(provider.providerId, acct, win.label);
      const entry = history[key];
      const sameWindow = entry && Math.abs(entry.resetsAt - resetsAtMs) <= RESET_DRIFT_MS;
      const rawPoints = sameWindow ? entry.points.filter(([ts]) => ts >= windowStart && ts <= now) : [];

      // Normalize trail to [elapsedPct, usedPct], anchored at (0,0) and ending at (elapsedPct, usedPct).
      const points: [number, number][] = [[0, 0]];
      for (const [ts, pct] of rawPoints) {
        const e = clamp(((ts - windowStart) / spec.durationMs) * 100, 0, elapsedPct);
        const u = clamp(pct, 0, 100);
        const prev = points[points.length - 1]!;
        if (e - prev[0] >= 0.8 && u >= prev[1]) points.push([round1(e), round1(u)]);
      }
      const last = points[points.length - 1]!;
      const curE = round1(elapsedPct);
      const curU = round1(usedPct);
      if (curE > last[0]) points.push([curE, curU]);
      else if (curU > last[1]) points[points.length - 1] = [last[0], curU];

      // Average window slope + recent slope blend; hold off projecting early-window spikes until 5% elapsed.
      let slope = 0;
      if (elapsedPct >= EARLY_ELAPSED_PCT) {
        const avgSlope = usedPct / elapsedPct;
        const minSpanMs = Math.max(
          spec.bucket === "5h" ? 15 * 60_000 : spec.bucket === "24h" ? HOUR_MS : 3 * HOUR_MS,
          0.02 * spec.durationMs,
        );
        const anchor = [...rawPoints].reverse().find(([ts]) => now - ts >= minSpanMs);
        let recentSlope: number | null = null;
        if (anchor) {
          const dElapsed = ((now - anchor[0]) / spec.durationMs) * 100;
          const dUsed = usedPct - anchor[1];
          if (dUsed >= 0) recentSlope = dUsed / dElapsed;
        }
        slope = Math.max(0, recentSlope !== null ? avgSlope * 0.5 + recentSlope * 0.5 : avgSlope);
      }

      const projectedRaw = usedPct >= 100 ? 100 : usedPct + slope * (100 - elapsedPct);
      const projectedAtReset = Math.round(projectedRaw);

      let hitsInMs: number | null = null;
      let hitElapsedPct = 100;
      if (usedPct >= 100) {
        hitsInMs = 0;
        hitElapsedPct = curE;
      } else if (projectedRaw >= 100 && slope > 0) {
        const remElapsed = (100 - usedPct) / slope;
        hitsInMs = Math.min(resetsInMs, Math.max(0, Math.round((remElapsed / 100) * spec.durationMs)));
        hitElapsedPct = round1(clamp(elapsedPct + remElapsed, elapsedPct, 100));
      }

      const burnPctPerHour = round1(slope * (100 / (spec.durationMs / HOUR_MS)));
      series.push({
        id: `${provider.id}:${win.label}`,
        providerId: provider.providerId,
        displayName: provider.displayName,
        accountLabel: provider.accountLabel,
        windowLabel: win.label,
        bucket: spec.bucket,
        usedPct: curU,
        elapsedPct: curE,
        paceRatio: round1(slope),
        burnPctPerHour,
        projectedAtReset,
        hitElapsedPct,
        hitsInMs,
        resetsAt: win.resetsAt,
        resetsInMs,
        points,
      });
    }
  }

  series.sort((a, b) => {
    if (a.hitsInMs !== null && b.hitsInMs !== null) return a.hitsInMs - b.hitsInMs;
    if (a.hitsInMs !== null) return -1;
    if (b.hitsInMs !== null) return 1;
    return b.projectedAtReset - a.projectedAtReset || b.usedPct - a.usedPct;
  });

  return { observedAt: now, series };
}
