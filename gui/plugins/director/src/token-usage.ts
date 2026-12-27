import type { ModelInfo } from "@cloudroom/domain";
import type { RoomPluginApi } from "@cloudroom/plugin-sdk";
import { z } from "zod";
import { GUARDED_PROVIDERS, providerLabel, readProviderAccounts, type GuardAccount } from "./usage-guard.js";

const DAY_MS = 24 * 60 * 60_000;
const WEEK_MS = 7 * DAY_MS;
const RANGE_DAYS = 30;
const RETENTION_DAYS = 45;
const CACHE_TTL_MS = 60_000;
const MAX_THREADS = 30;
const MAX_SYNC_PAGES = 500;
const MIN_WEEK_PERCENT = 3;
const GUARDED_SET = new Set<string>(GUARDED_PROVIDERS);
const CACHED_IN_INPUT = new Set(["codex", "acp-antigravity"]);

export const tokenUsageDaySchema = z.object({
  /** Local calendar date (`YYYY-MM-DD`). */
  date: z.string(),
  tokens: z.number().nonnegative(),
  credits: z.number().nonnegative().nullable().optional(),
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

export interface RawUsageEventRow {
  seq: number;
  createdAt: number;
  type: string;
  data?: Record<string, unknown>;
}

export interface TokenTotals {
  fresh: number;
  cached: number;
  cacheWrite: number;
  output: number;
}

export interface UsageCursor {
  lastSeq: number;
  providerId: string;
  model: string;
  last: TokenTotals;
}

export interface UsageEntry {
  seq: number;
  at: number;
  providerId: string;
  tokens: number;
  weighted: number;
  turns: number;
  model: string;
  fresh: number;
  cached: number;
  cacheWrite: number;
  output: number;
}

type PluginDb = ReturnType<RoomPluginApi["storage"]["database"]>;
type CreditRateMap = ReadonlyMap<string, ModelInfo["creditsPer1M"]>;

const zeroTotals = (): TokenTotals => ({ fresh: 0, cached: 0, cacheWrite: 0, output: 0 });
const rawOf = (t: TokenTotals) => t.fresh + t.cached + t.cacheWrite + t.output;
/** Weighted like API pricing (matching `loop-usage.ts`), so cached context counts less than fresh input and output. */
const weightedOf = (t: TokenTotals) => t.fresh + 0.1 * t.cached + 1.25 * t.cacheWrite + 5 * t.output;
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
const round1 = (v: number) => Math.round(v * 10) / 10;

function localDayStart(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function localDateKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function parseTokenTotals(data: Record<string, unknown> | undefined, providerId: string): TokenTotals | null {
  const tu = data?.tokenUsage;
  if (!tu || typeof tu !== "object") return null;
  const total = (tu as { total?: unknown }).total;
  if (!total || typeof total !== "object") return null;
  const rec = total as Record<string, unknown>;
  const input = num(rec.inputTokens);
  const output = num(rec.outputTokens);
  const cached = num(rec.cacheReadInputTokens ?? rec.cachedInputTokens);
  const cacheWrite = num(rec.cacheWriteInputTokens);
  // Codex and Antigravity include cache reads inside `inputTokens`; Claude Code and Uncensored report them separately.
  const fresh = CACHED_IN_INPUT.has(providerId) ? Math.max(0, input - cached) : input;
  const parsed: TokenTotals = { fresh, cached, cacheWrite, output };
  return rawOf(parsed) > 0 ? parsed : null;
}

export function harnessSwitchMeta(data: Record<string, unknown> | undefined): { from: string | null; to: string } | null {
  if (!data || typeof data !== "object" || data.operation !== "harness_switch") return null;
  const meta = data.metadata;
  if (!meta || typeof meta !== "object") return null;
  const { from, to } = meta as { from?: unknown; to?: unknown };
  if (typeof to !== "string" || !to) return null;
  return { from: typeof from === "string" && from ? from : null, to };
}

/** Pure fold over ascending thread events from `cursor`, producing idempotent per-seq deltas and the next cursor. */
export function foldUsageEvents(
  rows: readonly RawUsageEventRow[],
  initialProvider: string,
  cursor: UsageCursor | null,
): { entries: UsageEntry[]; cursor: UsageCursor } {
  let currentProvider = cursor?.providerId ?? initialProvider;
  let model = cursor?.model ?? "";
  let last = cursor ? { ...cursor.last } : zeroTotals();
  let lastSeq = cursor?.lastSeq ?? 0;

  if (!cursor) {
    for (const row of rows) {
      if (row.type !== "system/operation") continue;
      const sw = harnessSwitchMeta(row.data);
      if (sw?.from) {
        currentProvider = sw.from;
        break;
      }
    }
  }

  const entries: UsageEntry[] = [];
  for (const row of rows) {
    if (row.seq <= lastSeq) continue;
    lastSeq = row.seq;
    if (row.type === "system/operation") {
      const sw = harnessSwitchMeta(row.data);
      if (sw) {
        currentProvider = sw.to;
        model = "";
        // Every harness_switch starts a fresh native session whose cumulative counter restarts at 0.
        last = zeroTotals();
      }
      continue;
    }
    if (row.type === "client/turn/requested") {
      const execution = row.data?.execution as { model?: string } | undefined;
      model = execution?.model ?? "";
      if (row.data && typeof row.data.retryAttempt === "number") continue;
      entries.push({ seq: row.seq, at: row.createdAt, providerId: currentProvider, tokens: 0, weighted: 0, turns: 1, model, ...zeroTotals() });
      continue;
    }
    if (row.type !== "thread/tokenUsage/updated") continue;
    const next = parseTokenTotals(row.data, currentProvider);
    if (!next) continue;
    const base = next.output >= last.output && rawOf(next) >= rawOf(last) ? last : zeroTotals();
    last = next;
    const delta: TokenTotals = {
      fresh: Math.max(0, next.fresh - base.fresh),
      cached: Math.max(0, next.cached - base.cached),
      cacheWrite: Math.max(0, next.cacheWrite - base.cacheWrite),
      output: Math.max(0, next.output - base.output),
    };
    const tokens = rawOf(delta);
    const weighted = weightedOf(delta);
    if (tokens > 0 || weighted > 0) {
      entries.push({ seq: row.seq, at: row.createdAt, providerId: currentProvider, tokens, weighted, turns: 0, model, ...delta });
    }
  }
  return { entries, cursor: { lastSeq, providerId: currentProvider, model, last } };
}

function weeklyWindowOf(accounts: readonly GuardAccount[] | undefined, now: number): { usedPercent: number; start: number } | null {
  if (!accounts || accounts.length === 0) return null;
  const active = accounts.find((a) => a.inUse) ?? accounts[0]!;
  const win =
    active.windows.find((w) => !w.model && w.label === "Weekly limit") ??
    active.windows.find((w) => !w.model && /week|7\s*d/i.test(w.label ?? ""));
  // Below 3% integer rounding makes the implied % per token too coarse (matching Loops).
  if (!win || win.usedPercent < MIN_WEEK_PERCENT) return null;
  const resetsAt = win.resetsAt !== null && win.resetsAt > now ? win.resetsAt : now + WEEK_MS;
  return { usedPercent: win.usedPercent, start: resetsAt - WEEK_MS };
}

async function readEventsAfter(
  room: RoomPluginApi,
  threadId: string,
  startAfterSeq: number,
): Promise<{ rows: RawUsageEventRow[]; complete: boolean }> {
  const out: RawUsageEventRow[] = [];
  let afterSeq = startAfterSeq;
  for (let page = 0; page < MAX_SYNC_PAGES; page += 1) {
    const rows = await room.sdk.threads.events.list({
      threadId,
      types: ["thread/tokenUsage/updated", "client/turn/requested", "system/operation"],
      experimental_compact: true,
      ...(afterSeq > 0 ? { afterSeq: String(afterSeq) } : {}),
      order: "asc",
      limit: "100",
    });
    if (rows.length === 0) return { rows: out, complete: true };
    const prevAfterSeq = afterSeq;
    for (const row of rows) {
      out.push(row as unknown as RawUsageEventRow);
      afterSeq = Math.max(afterSeq, row.seq);
    }
    if (rows.length < 100) return { rows: out, complete: true };
    if (afterSeq <= prevAfterSeq) return { rows: out, complete: false };
  }
  return { rows: out, complete: false };
}

export interface TokenUsageCache {
  read(primaryProviderId: string, knownThreadIds: readonly (string | null | undefined)[]): Promise<DirectorTokenUsage>;
  syncThread(threadId: string, providerId?: string): Promise<void>;
  invalidate(): void;
}

export function createTokenUsageCache(room: RoomPluginApi, db: PluginDb): TokenUsageCache {
  let cached: { at: number; primaryProviderId: string; value: DirectorTokenUsage } | null = null;
  let inflight: { gen: number; primaryProviderId: string; promise: Promise<DirectorTokenUsage> } | null = null;
  let generation = 0;
  let syncChain: Promise<void> = Promise.resolve();

  const selectCursor = db.prepare(
    `SELECT last_seq AS lastSeq, provider_id AS providerId, model, last_fresh AS fresh, last_cached AS cached,
            last_cache_write AS cacheWrite, last_output AS output
     FROM director_usage_cursors WHERE thread_id = ?`,
  );
  const insertEvent = db.prepare(
    `INSERT OR IGNORE INTO director_usage_events
       (thread_id, seq, at, provider_id, tokens, weighted, turns, model, fresh, cached, cache_write, output)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const upsertCursor = db.prepare(
    `INSERT INTO director_usage_cursors (thread_id, last_seq, provider_id, model, last_fresh, last_cached, last_cache_write, last_output, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(thread_id) DO UPDATE SET
       last_seq = excluded.last_seq, provider_id = excluded.provider_id, model = excluded.model,
       last_fresh = excluded.last_fresh, last_cached = excluded.last_cached,
       last_cache_write = excluded.last_cache_write, last_output = excluded.last_output,
       updated_at = excluded.updated_at`,
  );
  const selectRange = db.prepare(
    `SELECT at, provider_id AS providerId, tokens, weighted, turns, model, fresh, cached, cache_write AS cacheWrite, output
     FROM director_usage_events WHERE at >= ?`,
  );
  const pruneOld = db.prepare(`DELETE FROM director_usage_events WHERE at < ?`);

  function loadCursor(threadId: string): UsageCursor | null {
    const row = selectCursor.get(threadId) as
      | { lastSeq: number; providerId: string; model: string; fresh: number; cached: number; cacheWrite: number; output: number }
      | undefined;
    return row
      ? {
          lastSeq: row.lastSeq,
          providerId: row.providerId,
          model: row.model ?? "",
          last: { fresh: row.fresh, cached: row.cached, cacheWrite: row.cacheWrite, output: row.output },
        }
      : null;
  }

  function runSerialized(work: () => Promise<void>): Promise<void> {
    const next = syncChain.then(work, work);
    syncChain = next.catch(() => {});
    return next;
  }

  async function loadUncensoredPrices(): Promise<CreditRateMap | null> {
    return room.sdk.system
      .executionOptions({ providerId: "uncensored", signal: AbortSignal.timeout(10_000) })
      .then(({ models }) => new Map(models.map((m) => [m.model, m.modelInfo?.creditsPer1M])), () => null);
  }

  async function syncOne(threadId: string, providerIdHint?: string): Promise<void> {
    const cursor = loadCursor(threadId);
    const providerId =
      cursor?.providerId ?? providerIdHint ?? (await room.sdk.threads.get({ threadId }).catch(() => null))?.providerId;
    if (!providerId) return;
    const { rows, complete } = await readEventsAfter(room, threadId, cursor?.lastSeq ?? 0);
    if (rows.length === 0 || (!cursor && !complete)) return;
    const { entries, cursor: next } = foldUsageEvents(rows, providerId, cursor);
    if (entries.length === 0 && next.lastSeq === (cursor?.lastSeq ?? 0)) return;
    db.transaction(() => {
      for (const e of entries) {
        insertEvent.run(threadId, e.seq, e.at, e.providerId, e.tokens, e.weighted, e.turns, e.model, e.fresh, e.cached, e.cacheWrite, e.output);
      }
      upsertCursor.run(
        threadId,
        next.lastSeq,
        next.providerId,
        next.model,
        next.last.fresh,
        next.last.cached,
        next.last.cacheWrite,
        next.last.output,
        Date.now(),
      );
    })();
  }

  async function syncThreads(knownThreadIds: readonly (string | null | undefined)[], rangeStart: number): Promise<void> {
    const [open, archived] = await Promise.all([
      room.sdk.threads.list({ originPluginId: "director", includeHidden: true, archived: false, limit: MAX_THREADS }).catch(() => []),
      room.sdk.threads.list({ originPluginId: "director", includeHidden: true, archived: true, limit: MAX_THREADS }).catch(() => []),
    ]);
    const targets = new Map<string, string>();
    for (const t of [...open, ...archived]) {
      if (t.updatedAt >= rangeStart || t.latestAttentionAt >= rangeStart) targets.set(t.id, t.providerId);
    }
    for (const id of knownThreadIds) {
      if (!id || targets.has(id)) continue;
      const t = await room.sdk.threads.get({ threadId: id }).catch(() => null);
      if (t && (t.updatedAt >= rangeStart || t.latestAttentionAt >= rangeStart)) targets.set(t.id, t.providerId);
    }
    for (const [id, providerId] of targets) await syncOne(id, providerId).catch(() => {});
    pruneOld.run(Date.now() - RETENTION_DAYS * DAY_MS);
  }

  async function compute(primaryProviderId: string, knownThreadIds: readonly (string | null | undefined)[]): Promise<DirectorTokenUsage> {
    const now = Date.now();
    const todayStart = localDayStart(now);
    const rangeStart = todayStart - (RANGE_DAYS - 1) * DAY_MS;
    const weekCutoff = now - (WEEK_MS + DAY_MS);

    await runSerialized(() => syncThreads(knownThreadIds, rangeStart));

    const dates = Array.from({ length: RANGE_DAYS }, (_, i) => localDateKey(rangeStart + i * DAY_MS));
    const dateIndex = new Map(dates.map((d, i) => [d, i]));
    const byProvider = new Map<
      string,
      { days: Array<{ tokens: number; weighted: number; turns: number; credits?: number | null }>; recentWeighted: Array<{ at: number; weighted: number }> }
    >();
    const bucketFor = (providerId: string) => {
      let b = byProvider.get(providerId);
      if (!b) {
        b = { days: Array.from({ length: RANGE_DAYS }, () => ({ tokens: 0, weighted: 0, turns: 0 })), recentWeighted: [] };
        byProvider.set(providerId, b);
      }
      return b;
    };

    const stored = selectRange.all(rangeStart) as Array<{
      at: number;
      providerId: string;
      tokens: number;
      weighted: number;
      turns: number;
      model: string;
      fresh: number;
      cached: number;
      cacheWrite: number;
      output: number;
    }>;
    const uncensoredPrices = stored.some((r) => r.providerId === "uncensored" && r.tokens > 0)
      ? await loadUncensoredPrices()
      : null;
    for (const row of stored) {
      const idx = dateIndex.get(localDateKey(row.at));
      if (idx === undefined) continue;
      const b = bucketFor(row.providerId);
      const day = b.days[idx]!;
      day.tokens += row.tokens;
      day.weighted += row.weighted;
      day.turns += row.turns;
      if (row.providerId === "uncensored" && row.tokens > 0 && day.credits !== null) {
        const rate = uncensoredPrices?.get(row.model);
        day.credits = rate
          ? (day.credits ?? 0) +
            ((row.fresh + row.cacheWrite) * rate.input + row.cached * (rate.cachedInput ?? rate.input) + row.output * rate.output) /
              1_000_000
          : null;
      }
      if (row.weighted > 0 && row.at >= weekCutoff) b.recentWeighted.push({ at: row.at, weighted: row.weighted });
    }

    const usedProviders = [...byProvider.keys()].filter((id) => byProvider.get(id)!.days.some((d) => d.tokens > 0 || d.turns > 0));
    const guardedUsed = usedProviders.filter((id) => GUARDED_SET.has(id));
    const accountsByProvider =
      guardedUsed.length > 0
        ? await readProviderAccounts(room, guardedUsed).catch(() => new Map<string, GuardAccount[]>())
        : new Map<string, GuardAccount[]>();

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
          ...(d.credits !== undefined ? { credits: d.credits } : {}),
          turns: d.turns,
          // Turns with zero recorded tokens mean token reporting was missing, not 0% usage.
          limitPercent: rate !== null && (d.tokens > 0 || d.turns === 0) ? round1(d.weighted * rate) : null,
        }));
        const last7 = bucket.days.slice(-7);
        const tokens7d = Math.round(last7.reduce((s, d) => s + d.tokens, 0));
        const tokens30d = Math.round(bucket.days.reduce((s, d) => s + d.tokens, 0));
        const turns7d = last7.reduce((s, d) => s + d.turns, 0);
        const turns30d = bucket.days.reduce((s, d) => s + d.turns, 0);
        const weighted7d = last7.reduce((s, d) => s + d.weighted, 0);
        const weeklyPercent = rate !== null && (tokens7d > 0 || turns7d === 0) ? Math.min(100, round1(weighted7d * rate)) : null;
        return { providerId, label: providerLabel(providerId), tokens7d, tokens30d, turns7d, turns30d, weeklyPercent, days };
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
      if (cached && cached.primaryProviderId === primaryProviderId && now - cached.at < CACHE_TTL_MS) return cached.value;
      if (inflight && inflight.gen === generation && inflight.primaryProviderId === primaryProviderId) return inflight.promise;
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
    syncThread(threadId, providerId) {
      return runSerialized(() => syncOne(threadId, providerId));
    },
    invalidate() {
      generation += 1;
      cached = null;
    },
  };
}
