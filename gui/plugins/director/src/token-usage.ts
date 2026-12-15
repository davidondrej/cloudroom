import type { RoomPluginApi } from "@cloudroom/plugin-sdk";
import { z } from "zod";
import { GUARDED_PROVIDERS, providerLabel, readProviderAccounts, type GuardAccount } from "./usage-guard.js";

const DAY_MS = 24 * 60 * 60_000;
const WEEK_MS = 7 * DAY_MS;
const RANGE_DAYS = 30;
const CACHE_TTL_MS = 60_000;
const MAX_THREADS = 12;
const MAX_EVENT_PAGES = 40;
const GUARDED_SET = new Set<string>(GUARDED_PROVIDERS);

export const tokenUsageDaySchema = z.object({
  /** Local calendar date (`YYYY-MM-DD`). */
  date: z.string(),
  tokens: z.number().nonnegative(),
  turns: z.number().int().nonnegative(),
  /** Estimated share (%) of this provider's weekly limit used on this day, or null when unavailable. */
  limitPercent: z.number().nonnegative().nullable(),
});
export type TokenUsageDay = z.infer<typeof tokenUsageDaySchema>;

export const providerTokenUsageSchema = z.object({
  providerId: z.string(),
  label: z.string(),
  tokens7d: z.number().nonnegative(),
  tokens30d: z.number().nonnegative(),
  turns7d: z.number().int().nonnegative(),
  turns30d: z.number().int().nonnegative(),
  /** Estimated share (%) of this provider's weekly limit over the last 7 days, or null when unavailable. */
  weeklyPercent: z.number().nonnegative().nullable(),
  days: z.array(tokenUsageDaySchema),
});
export type ProviderTokenUsage = z.infer<typeof providerTokenUsageSchema>;

export const directorTokenUsageSchema = z.object({
  primaryProviderId: z.string(),
  providers: z.array(providerTokenUsageSchema),
  updatedAt: z.number(),
});
export type DirectorTokenUsage = z.infer<typeof directorTokenUsageSchema>;

interface RawEventRow {
  seq: number;
  createdAt: number;
  type: string;
  data?: Record<string, unknown>;
}

interface TokenTotals {
  fresh: number;
  cached: number;
  cacheWrite: number;
  output: number;
}

const zeroTotals = (): TokenTotals => ({ fresh: 0, cached: 0, cacheWrite: 0, output: 0 });
const rawOf = (t: TokenTotals) => t.fresh + t.cached + t.cacheWrite + t.output;
/** Weighted like API pricing (matching `loop-usage.ts`), so cached context counts less than fresh input and output. */
const weightedOf = (t: TokenTotals) => t.fresh + 0.1 * t.cached + 1.25 * t.cacheWrite + 5 * t.output;

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);

function localDayStart(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function localDateKey(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function parseTokenTotals(data: Record<string, unknown> | undefined, providerId: string): TokenTotals | null {
  const tu = data?.tokenUsage;
  if (!tu || typeof tu !== "object") return null;
  const total = (tu as { total?: unknown }).total;
  if (!total || typeof total !== "object") return null;
  const rec = total as Record<string, unknown>;
  const input = num(rec.inputTokens);
  const output = num(rec.outputTokens);
  const cached = num(rec.cacheReadInputTokens ?? rec.cachedInputTokens);
  const cacheWrite = num(rec.cacheWriteInputTokens);
  // Codex and Antigravity count cache reads inside `inputTokens`; Claude Code counts them separately.
  const fresh = providerId === "codex" || providerId === "acp-antigravity" || input > cached ? Math.max(0, input - cached) : input;
  const parsed: TokenTotals = { fresh, cached, cacheWrite, output };
  return rawOf(parsed) > 0 ? parsed : null;
}

function harnessSwitchMeta(data: Record<string, unknown> | undefined): { from: string | null; to: string | null } | null {
  if (!data || typeof data !== "object") return null;
  const meta = data.metadata;
  if (!meta || typeof meta !== "object") return null;
  const { from, to } = meta as { from?: unknown; to?: unknown };
  if (typeof to !== "string" || !to) return null;
  return { from: typeof from === "string" && from ? from : null, to };
}

function weeklyWindowOf(accounts: readonly GuardAccount[] | undefined, now: number): { usedPercent: number; start: number } | null {
  if (!accounts || accounts.length === 0) return null;
  const active = accounts.find((a) => a.inUse) ?? accounts[0]!;
  const win =
    active.windows.find((w) => !w.model && w.label === "Weekly limit") ??
    active.windows.find((w) => !w.model && /week|7\s*d/i.test(w.label ?? ""));
  if (!win || win.usedPercent < 1) return null;
  const resetsAt = win.resetsAt !== null && win.resetsAt > now ? win.resetsAt : now + WEEK_MS;
  return { usedPercent: win.usedPercent, start: resetsAt - WEEK_MS };
}

interface DayBucket {
  tokens: number;
  weighted: number;
  turns: number;
}

interface ProviderBuckets {
  days: DayBucket[];
  /** Individual timestamped weighted deltas in the last 8 days, for exact alignment with a provider's weekly reset. */
  recentWeighted: Array<{ at: number; weighted: number }>;
}

const round1 = (v: number) => Math.round(v * 10) / 10;

async function readThreadUsageEvents(room: RoomPluginApi, threadId: string): Promise<RawEventRow[]> {
  const out: RawEventRow[] = [];
  let afterSeq = 0;
  for (let page = 0; page < MAX_EVENT_PAGES; page += 1) {
    const rows = await room.sdk.threads.events
      .list({
        threadId,
        types: ["thread/tokenUsage/updated", "client/turn/requested", "system/operation"],
        experimental_compact: true,
        ...(afterSeq > 0 ? { afterSeq: String(afterSeq) } : {}),
        order: "asc",
        limit: "100",
      })
      .catch(() => []);
    if (rows.length === 0) break;
    for (const row of rows) {
      out.push(row as unknown as RawEventRow);
      afterSeq = Math.max(afterSeq, row.seq);
    }
    if (rows.length < 100) break;
  }
  return out;
}

export interface TokenUsageCache {
  read(primaryProviderId: string, knownThreadIds: readonly (string | null | undefined)[]): Promise<DirectorTokenUsage>;
  invalidate(): void;
}

export function createTokenUsageCache(room: RoomPluginApi): TokenUsageCache {
  let cached: { at: number; primaryProviderId: string; value: DirectorTokenUsage } | null = null;
  let inflight: { gen: number; primaryProviderId: string; promise: Promise<DirectorTokenUsage> } | null = null;
  let generation = 0;

  async function compute(primaryProviderId: string, knownThreadIds: readonly (string | null | undefined)[]): Promise<DirectorTokenUsage> {
    const now = Date.now();
    const todayStart = localDayStart(now);
    const rangeStart = todayStart - (RANGE_DAYS - 1) * DAY_MS;
    const weekStartCutoff = now - (WEEK_MS + DAY_MS);
    const dates = Array.from({ length: RANGE_DAYS }, (_, i) => localDateKey(rangeStart + i * DAY_MS));
    const dateIndex = new Map(dates.map((d, i) => [d, i]));

    const [open, archived] = await Promise.all([
      room.sdk.threads.list({ originPluginId: "director", includeHidden: true, archived: false, limit: 30 }).catch(() => []),
      room.sdk.threads.list({ originPluginId: "director", includeHidden: true, archived: true, limit: 30 }).catch(() => []),
    ]);

    const threadMap = new Map<string, { id: string; providerId: string; updatedAt: number }>();
    for (const t of [...open, ...archived]) {
      if (t.updatedAt >= rangeStart || t.latestAttentionAt >= rangeStart) {
        threadMap.set(t.id, { id: t.id, providerId: t.providerId, updatedAt: Math.max(t.updatedAt, t.latestAttentionAt) });
      }
    }
    for (const id of knownThreadIds) {
      if (!id || threadMap.has(id)) continue;
      const t = await room.sdk.threads.get({ threadId: id }).catch(() => null);
      if (t && (t.updatedAt >= rangeStart || t.latestAttentionAt >= rangeStart)) {
        threadMap.set(t.id, { id: t.id, providerId: t.providerId, updatedAt: Math.max(t.updatedAt, t.latestAttentionAt) });
      }
    }

    const targets = [...threadMap.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_THREADS);
    const byProvider = new Map<string, ProviderBuckets>();
    const bucketFor = (providerId: string): ProviderBuckets => {
      let b = byProvider.get(providerId);
      if (!b) {
        b = {
          days: Array.from({ length: RANGE_DAYS }, () => ({ tokens: 0, weighted: 0, turns: 0 })),
          recentWeighted: [],
        };
        byProvider.set(providerId, b);
      }
      return b;
    };

    const eventLists = await Promise.all(targets.map((t) => readThreadUsageEvents(room, t.id)));

    for (let ti = 0; ti < targets.length; ti += 1) {
      const thread = targets[ti]!;
      const rows = eventLists[ti]!;
      // Determine initial provider before any harness switch recorded in this thread.
      let currentProvider = thread.providerId;
      for (const row of rows) {
        if (row.type === "system/operation") {
          const sw = harnessSwitchMeta(row.data);
          if (sw?.from) {
            currentProvider = sw.from;
            break;
          }
        }
      }

      let last = zeroTotals();
      for (const row of rows) {
        if (row.type === "system/operation") {
          const sw = harnessSwitchMeta(row.data);
          if (sw?.to && sw.to !== currentProvider) {
            currentProvider = sw.to;
            last = zeroTotals();
          }
          continue;
        }
        if (row.type === "client/turn/requested") {
          if (row.data && typeof row.data.retryAttempt === "number") continue;
          const idx = dateIndex.get(localDateKey(row.createdAt));
          if (idx !== undefined) bucketFor(currentProvider).days[idx]!.turns += 1;
          continue;
        }
        if (row.type !== "thread/tokenUsage/updated") continue;
        const next = parseTokenTotals(row.data, currentProvider);
        if (!next) continue;
        // A drop in output or total tokens means the native session restarted (e.g. compaction/switch).
        const base = next.output >= last.output && rawOf(next) >= rawOf(last) ? last : zeroTotals();
        last = next;
        const delta: TokenTotals = {
          fresh: Math.max(0, next.fresh - base.fresh),
          cached: Math.max(0, next.cached - base.cached),
          cacheWrite: Math.max(0, next.cacheWrite - base.cacheWrite),
          output: Math.max(0, next.output - base.output),
        };
        const raw = rawOf(delta);
        const weighted = weightedOf(delta);
        if (raw <= 0 && weighted <= 0) continue;
        const idx = dateIndex.get(localDateKey(row.createdAt));
        if (idx !== undefined) {
          const bucket = bucketFor(currentProvider);
          bucket.days[idx]!.tokens += raw;
          bucket.days[idx]!.weighted += weighted;
          if (row.createdAt >= weekStartCutoff) bucket.recentWeighted.push({ at: row.createdAt, weighted });
        }
      }
    }

    const usedProviders = [...byProvider.keys()].filter((id) =>
      byProvider.get(id)!.days.some((d) => d.tokens > 0 || d.turns > 0),
    );
    const guardedUsed = usedProviders.filter((id) => GUARDED_SET.has(id));
    const accountsByProvider =
      guardedUsed.length > 0
        ? await readProviderAccounts(room, guardedUsed).catch(() => new Map<string, GuardAccount[]>())
        : new Map<string, GuardAccount[]>();

    // Compute per-provider `% of weekly limit per weighted token` using cached account limits + local SQLite token totals.
    const rateByProvider = new Map<string, number>();
    await Promise.all(
      guardedUsed.map(async (providerId) => {
        const week = weeklyWindowOf(accountsByProvider.get(providerId), now);
        if (!week) return;
        const totalSince = Math.max(week.start, now - WEEK_MS);
        const usage = await room.sdk.cloudroom
          .tokenUsage({ providerId, threadIds: [], threadsSince: now, totalSince })
          .catch(() => null);
        if (!usage || usage.total <= 0) return;
        const directorSinceReset = byProvider
          .get(providerId)!
          .recentWeighted.reduce((sum, entry) => sum + (entry.at >= totalSince ? entry.weighted : 0), 0);
        const denom = Math.max(usage.total, directorSinceReset);
        if (denom > 0) rateByProvider.set(providerId, week.usedPercent / denom);
      }),
    );

    const providers: ProviderTokenUsage[] = usedProviders
      .map((providerId) => {
        const bucket = byProvider.get(providerId)!;
        const rate = rateByProvider.get(providerId) ?? null;
        const days: TokenUsageDay[] = bucket.days.map((d, i) => ({
          date: dates[i]!,
          tokens: Math.round(d.tokens),
          turns: d.turns,
          limitPercent: rate !== null ? round1(d.weighted * rate) : null,
        }));
        const last7 = bucket.days.slice(-7);
        const tokens7d = Math.round(last7.reduce((s, d) => s + d.tokens, 0));
        const tokens30d = Math.round(bucket.days.reduce((s, d) => s + d.tokens, 0));
        const turns7d = last7.reduce((s, d) => s + d.turns, 0);
        const turns30d = bucket.days.reduce((s, d) => s + d.turns, 0);
        const weighted7d = last7.reduce((s, d) => s + d.weighted, 0);
        const weeklyPercent = rate !== null ? Math.min(100, round1(weighted7d * rate)) : null;
        return {
          providerId,
          label: providerLabel(providerId),
          tokens7d,
          tokens30d,
          turns7d,
          turns30d,
          weeklyPercent,
          days,
        };
      })
      .sort((a, b) => {
        if (a.providerId === primaryProviderId && b.providerId !== primaryProviderId) return -1;
        if (b.providerId === primaryProviderId && a.providerId !== primaryProviderId) return 1;
        return (b.weeklyPercent ?? -1) - (a.weeklyPercent ?? -1) || b.tokens7d - a.tokens7d || b.tokens30d - a.tokens30d;
      });

    return { primaryProviderId, providers, updatedAt: now };
  }

  return {
    async read(primaryProviderId, knownThreadIds) {
      const now = Date.now();
      if (cached && cached.primaryProviderId === primaryProviderId && now - cached.at < CACHE_TTL_MS) {
        return cached.value;
      }
      if (inflight && inflight.gen === generation && inflight.primaryProviderId === primaryProviderId) {
        return inflight.promise;
      }
      const gen = generation;
      const promise = compute(primaryProviderId, knownThreadIds)
        .then((value) => {
          if (gen === generation) cached = { at: Date.now(), primaryProviderId, value };
          return value;
        })
        .finally(() => {
          if (inflight?.promise === promise) inflight = null;
        });
      inflight = { gen, primaryProviderId, promise };
      return promise;
    },
    invalidate() {
      generation += 1;
      cached = null;
    },
  };
}
