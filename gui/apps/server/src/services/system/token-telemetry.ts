import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { eventIdTime, type DbQueryConnection } from "@cloudroom/db";
import {
  THREAD_CONTEXT_CLEAR_OPERATION,
  THREAD_HARNESS_SWITCH_OPERATION,
} from "@cloudroom/domain";
import { sql } from "drizzle-orm";
import type { ServerLogger } from "../../types.js";
import { CACHED_IN_INPUT } from "../cloudroom/loop-usage.js";
import type { TelemetryEvent, TelemetryService } from "./telemetry.js";
import { modelName } from "./usage-analytics.js";

// Tokens Local threads use (docs/scopes/analytics.md#token-counts): every hour, one `token_usage` event per UTC day, agent, model
// and main thread or subagent. Numbers only: no text, titles or thread IDs. Cloud threads are counted by Core (its
// `tokens` diagnostics), so a Cloud thread followed on two computers counts once. The first send covers the last 90
// days from saved history, so the charts start full.

const HOUR_MS = 3_600_000, DAY_MS = 86_400_000, BACKFILL_DAYS = 90, FIRST_SEND_MS = 2 * 60_000;
const FILE = "cloudroom-token-telemetry.json";

type TokenUsage = Extract<TelemetryEvent, { name: "token_usage" }>["properties"];
type Totals = Pick<TokenUsage, "input" | "cached" | "cache_write" | "output">;
/** Per Local thread: the last event counted, its last total, active provider/session, and last model.
 *  Kept in the data folder, so pruned history can't move a thread's base. */
interface Saved { seq: number; total: Totals | null; provider?: string; sessionId?: string | null; model: string }
export interface TokenState { through: number; threads: Record<string, Saved> }
interface Row {
  seq: number; type: string; at: number; providerThreadId: string | null; model: string | null; retry: number | null;
  operation: string | null; switchFrom: string | null; switchTo: string | null;
  input: number | null; cached: number | null; cacheWrite: number | null; output: number | null;
  lastInput: number | null; lastCached: number | null; lastCacheWrite: number | null; lastOutput: number | null;
}
const zero = (): Totals => ({ input: 0, cached: 0, cache_write: 0, output: 0 });
function breakdown(provider: string, input: number | null, cached: number | null, cacheWrite: number | null, output: number | null): Totals {
  const c = Math.max(0, cached ?? 0), i = Math.max(0, input ?? 0);
  return { input: CACHED_IN_INPUT.has(provider) ? Math.max(0, i - c) : i, cached: c, cache_write: Math.max(0, cacheWrite ?? 0), output: Math.max(0, output ?? 0) };
}

/**
 * Tokens Local threads used since the last send (the last 90 days the first time). A thread's totals only grow, so
 * its use is the change since its saved total, dated by the event and counted for the model of the prompt before
 * it. Session switches reset the baseline; in-session drops re-anchor without recounting. A thread seen for the first
 * time starts from its last total before the window. Threads are picked by their newest event, since token events
 * don't touch `updated_at`. After the first send, only threads with token events written since the last send are read:
 * the rest keep their state.
 */
export function localTokenUse(db: DbQueryConnection, state: TokenState | null, now = Date.now()): { use: TokenUsage[]; state: TokenState } {
  const from = state?.through ?? now - BACKFILL_DAYS * DAY_MS;
  const newest = (type: string) => sql`coalesce((SELECT max(e.sequence) FROM events AS e WHERE e.thread_id = t.id AND e.type = ${type}), 0)`;
  const before = (type: string) => sql`coalesce((SELECT e.sequence FROM events AS e WHERE e.thread_id = t.id AND e.type = ${type}
    AND e.created_at < ${from} ORDER BY e.sequence DESC LIMIT 1), 0)`;
  const local = sql`t.execution_target = 'local' AND t.deleted_at IS NULL`;
  // Event IDs start with the time they were written (ids.ts), so this finds new events without reading every thread.
  // An hour early, in case the clock moved back.
  const fresh = state === null ? sql`` : sql`AND t.id IN (SELECT e.thread_id FROM events AS e
    WHERE e.id >= ${eventIdTime(from - HOUR_MS)} AND e.id < ${eventIdTime(now + HOUR_MS)}
      AND e.type IN ('thread/tokenUsage/updated', 'client/turn/requested', 'system/operation'))`;
  const threads = db.all<{ id: string; provider: string; child: number; seq: number; tokens: number; turns: number }>(sql`
    SELECT t.id AS id, t.provider_id AS provider, t.parent_thread_id IS NOT NULL AS child,
      max(${newest("thread/tokenUsage/updated")}, ${newest("client/turn/requested")}, ${newest("system/operation")}) AS seq,
      ${before("thread/tokenUsage/updated")} AS tokens, ${before("client/turn/requested")} AS turns
    FROM threads AS t WHERE ${local} ${fresh}
  `);
  const use = new Map<string, TokenUsage>(), next: TokenState = { through: now, threads: {} };
  if (state) for (const { id } of db.all<{ id: string }>(sql`SELECT t.id AS id FROM threads AS t WHERE ${local}`)) {
    if (state.threads[id]) next.threads[id] = state.threads[id];
  }
  for (const thread of threads) {
    const saved = state?.threads[thread.id], child = thread.child === 1;
    if (saved && thread.seq <= saved.seq) { next.threads[thread.id] = saved; continue; }
    // Nothing since the window began: a later send finds its base the same way.
    if (!saved && thread.seq <= Math.max(thread.tokens, thread.turns)) continue;
    const add = (at: number, provider: string, model: string, spent: Totals, turns: number) => {
      const day = new Date(at).toISOString().slice(0, 10), key = `${day}\n${provider}\n${model}\n${child}`;
      const one = use.get(key) ?? { day, provider, model, is_child_thread: child, ...zero(), turns: 0 };
      one.input += spent.input; one.cached += spent.cached; one.cache_write += spent.cache_write; one.output += spent.output;
      one.turns += turns;
      use.set(key, one);
    };
    const after = saved ? saved.seq : Math.min(thread.tokens, thread.turns) - 1;
    const rows = db.all<Row>(sql`
      SELECT e.sequence AS seq, e.type AS type, e.created_at AS at,
        e.provider_thread_id AS providerThreadId,
        json_extract(e.data, '$.execution.model') AS model,
        json_extract(e.data, '$.retryAttempt') AS retry,
        json_extract(e.data, '$.operation') AS operation,
        json_extract(e.data, '$.metadata.from') AS switchFrom,
        json_extract(e.data, '$.metadata.to') AS switchTo,
        json_extract(e.data, '$.tokenUsage.total.inputTokens') AS input,
        coalesce(json_extract(e.data, '$.tokenUsage.total.cacheReadInputTokens'),
          json_extract(e.data, '$.tokenUsage.total.cachedInputTokens')) AS cached,
        json_extract(e.data, '$.tokenUsage.total.cacheWriteInputTokens') AS cacheWrite,
        json_extract(e.data, '$.tokenUsage.total.outputTokens') AS output,
        json_extract(e.data, '$.tokenUsage.last.inputTokens') AS lastInput,
        coalesce(json_extract(e.data, '$.tokenUsage.last.cacheReadInputTokens'),
          json_extract(e.data, '$.tokenUsage.last.cachedInputTokens')) AS lastCached,
        json_extract(e.data, '$.tokenUsage.last.cacheWriteInputTokens') AS lastCacheWrite,
        json_extract(e.data, '$.tokenUsage.last.outputTokens') AS lastOutput
      FROM events AS e
      WHERE e.thread_id = ${thread.id}
        AND e.parent_tool_call_id IS NULL
        AND (e.type != 'thread/tokenUsage/updated' OR NOT EXISTS (
          SELECT 1 FROM events AS nested
          WHERE nested.thread_id = e.thread_id
            AND nested.turn_id = e.turn_id
            AND nested.type = 'turn/started'
            AND nested.parent_tool_call_id IS NOT NULL
        ))
        AND e.type IN ('thread/tokenUsage/updated', 'client/turn/requested', 'system/operation')
        AND (e.type != 'system/operation'
          OR json_extract(e.data, '$.operation') IN (${THREAD_HARNESS_SWITCH_OPERATION}, ${THREAD_CONTEXT_CLEAR_OPERATION}))
        AND e.sequence > ${after}
        AND e.created_at <= ${now}
      ORDER BY e.sequence
    `);
    if (rows.length === 0) { if (saved) next.threads[thread.id] = saved; continue; }
    let provider = saved?.provider;
    if (!provider) {
      const firstSwitch = rows.find((r) => r.type === "system/operation" && r.operation === THREAD_HARNESS_SWITCH_OPERATION && r.switchFrom);
      provider = firstSwitch?.switchFrom ?? thread.provider;
    }
    let seq = after, last = saved?.total ?? null, sessionId = saved?.sessionId ?? null, model = saved?.model ?? modelName(null);
    for (const row of rows) {
      seq = row.seq;
      const counts = saved !== undefined || row.at >= from;
      if (row.type === "system/operation") {
        if (row.operation === THREAD_HARNESS_SWITCH_OPERATION && row.switchTo) {
          provider = row.switchTo;
          model = modelName(null);
          last = null;
          sessionId = null;
        } else if (row.operation === THREAD_CONTEXT_CLEAR_OPERATION) {
          last = null;
          sessionId = null;
        }
        continue;
      }
      if (row.type === "client/turn/requested") {
        if (row.model) model = modelName(row.model);
        if (counts && row.retry === null) add(row.at, provider, model, zero(), 1);
        continue;
      }
      if (row.providerThreadId) {
        if (sessionId !== null && row.providerThreadId !== sessionId) last = null;
        sessionId = row.providerThreadId;
      }
      const total = breakdown(provider, row.input, row.cached, row.cacheWrite, row.output);
      const hasLast = row.lastInput !== null || row.lastOutput !== null || row.lastCached !== null || row.lastCacheWrite !== null;
      const lastTurn = hasLast ? breakdown(provider, row.lastInput, row.lastCached, row.lastCacheWrite, row.lastOutput) : null;
      const cappedLastTurn = () =>
        lastTurn
          ? {
              input: Math.min(total.input, lastTurn.input),
              cached: Math.min(total.cached, lastTurn.cached),
              cache_write: Math.min(total.cache_write, lastTurn.cache_write),
              output: Math.min(total.output, lastTurn.output),
            }
          : zero();
      let spent: Totals;
      if (last === null) {
        // A thread's first total: a forked or imported Codex chat brings back its old totals, so only its last request is new.
        spent = provider === "codex" && lastTurn ? cappedLastTurn() : total;
        last = total;
      } else if (total.output < last.output) {
        // In-session counter drop: re-anchor and count only the turn's `last` reading when available.
        spent = lastTurn && lastTurn.output <= total.output ? cappedLastTurn() : zero();
        last = total;
      } else {
        spent = {
          input: Math.max(0, total.input - last.input),
          cached: Math.max(0, total.cached - last.cached),
          cache_write: Math.max(0, total.cache_write - last.cache_write),
          output: total.output - last.output,
        };
        last = total;
      }
      if (!counts) continue;
      if (spent.input + spent.cached + spent.cache_write + spent.output > 0) add(row.at, provider, model, spent, 0);
    }
    next.threads[thread.id] = { seq, total: last, provider, sessionId, model };
  }
  return { use: [...use.values()], state: next };
}

/** The saved state: none on first run (send 90 days); a damaged file starts from now, so nothing is sent twice. */
async function readState(file: string): Promise<TokenState | null> {
  const text = await readFile(file, "utf8").catch(() => null);
  if (text === null) return null;
  try {
    const saved = JSON.parse(text) as Partial<TokenState>;
    if (Number.isFinite(saved.through)) return { through: saved.through!, threads: saved.threads ?? {} };
  } catch { /* damaged: start from now */ }
  return { through: Date.now(), threads: {} };
}

/** Sends Local token use every hour, from where the last send stopped (saved in the data folder). */
export function installTokenTelemetry(deps: { db: DbQueryConnection; telemetry: TelemetryService; dataDir: string; logger: ServerLogger }): () => void {
  const file = join(deps.dataDir, FILE);
  let sending = false;
  const send = async () => {
    if (sending) return;
    sending = true;
    try {
      const { use, state } = localTokenUse(deps.db, await readState(file));
      for (const [index, properties] of use.entries()) {
        deps.telemetry.capture({ name: "token_usage", properties });
        // The 90-day first send can pass the queue's 1,000 events: send as it goes.
        if (index % 100 === 99) await deps.telemetry.flush();
      }
      await writeFile(file, JSON.stringify(state), { mode: 0o600 });
    } catch (error) {
      deps.logger.debug({ err: error }, "Token telemetry failed");
    } finally {
      sending = false;
    }
  };
  const first = setTimeout(() => void send(), FIRST_SEND_MS);
  const hourly = setInterval(() => void send(), HOUR_MS);
  first.unref();
  hourly.unref();
  return () => { clearTimeout(first); clearInterval(hourly); };
}
