// oxlint-disable-next-line no-restricted-imports -- persists local telemetry cursor in server dataDir, not workspaces.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { eventIdTime, type DbQueryConnection } from "@cloudroom/db";
import { sql } from "drizzle-orm";
import type { ServerLogger } from "../../types.js";
import type { TelemetryEvent, TelemetryService } from "./telemetry.js";
import { agentHours } from "./usage-analytics.js";

// Daily Local and Cloud agent turn durations for the Settings → Account leaderboard.
// Backfills 30 days on first acknowledged send. Hourly afterwards it reads again only the days, up to 7 back, that turns
// written since the last send reach, so late Cloud history catches up without rereading unchanged days (#3874).
const HOUR_MS = 3_600_000, DAY_MS = 86_400_000, BACKFILL_DAYS = 30, RECENT_DAYS = 7, FIRST_SEND_MS = 2 * 60_000;
const FILE = "cloudroom-agent-hours-telemetry.json";

type AgentHoursProps = Extract<TelemetryEvent, { name: "agent_hours" }>["properties"];
type SavedState = { sent: Record<string, string>; through?: number };

async function readState(file: string): Promise<SavedState | null> {
  const text = await readFile(file, "utf8").catch(() => null);
  if (text === null) return null;
  try {
    const parsed = JSON.parse(text) as { sent?: unknown; through?: unknown };
    if (parsed.sent && typeof parsed.sent === "object" && !Array.isArray(parsed.sent)) {
      return { sent: parsed.sent as Record<string, string>, ...(typeof parsed.through === "number" ? { through: parsed.through } : {}) };
    }
  } catch { /* damaged: start fresh from recent days */ }
  return { sent: {} };
}

/** Local and Cloud turn seconds per UTC day for `days` ending on `todayUtc` (midnight ms). Empty days omitted. */
export function agentHoursByDay(db: DbQueryConnection, todayUtc: number, days: number): AgentHoursProps[] {
  const start = todayUtc - (days - 1) * DAY_MS;
  const { local, cloud } = agentHours(db, { start, days, offset: 0 });
  const rows: AgentHoursProps[] = [];
  for (let i = 0; i < days; i += 1) {
    const local_s = Math.round((local[i] ?? 0) * 3600);
    const cloud_s = Math.round((cloud[i] ?? 0) * 3600);
    if (local_s + cloud_s === 0) continue;
    rows.push({ day: new Date(start + i * DAY_MS).toISOString().slice(0, 10), local_s, cloud_s });
  }
  return rows;
}

/**
 * How many days ending today to read again after a send at `through`: back to the earliest day that a turn event
 * written since can reach, from its turn's start. All 7 with no send in that time, or when the clock is now behind it.
 * Event IDs start with the time they were written (ids.ts), so this reads only new events, and late Cloud history
 * counts too. An hour early, in case the clock moved back.
 */
export function daysToRevisit(db: DbQueryConnection, through: number | undefined, now: number): number {
  const todayUtc = Math.floor(now / DAY_MS) * DAY_MS;
  if (through === undefined || through > now || through < todayUtc - (RECENT_DAYS - 1) * DAY_MS) return RECENT_DAYS;
  const row = db.get<{ at: number | null }>(sql`
    SELECT min(min(e.created_at, coalesce((SELECT min(s.created_at) FROM events AS s INDEXED BY events_thread_turn_type_item_sequence_idx
      WHERE s.thread_id = e.thread_id AND s.turn_id = e.turn_id AND s.type = 'turn/started'), e.created_at))) AS at
    FROM events AS e
    WHERE e.id >= ${eventIdTime(through - HOUR_MS)} AND e.id < ${eventIdTime(now + HOUR_MS)}
      AND e.type IN ('turn/started', 'turn/completed')
  `);
  if (row?.at == null) return 0;
  return Math.max(0, Math.min(RECENT_DAYS, (todayUtc - Math.floor(row.at / DAY_MS) * DAY_MS) / DAY_MS + 1));
}

export function installAgentHoursTelemetry(deps: { db: DbQueryConnection; telemetry: TelemetryService; dataDir: string; logger: ServerLogger }): () => void {
  const file = join(deps.dataDir, FILE);
  let sending = false;
  const send = async () => {
    if (sending || !deps.telemetry.isEnabled()) return;
    sending = true;
    try {
      const now = Date.now(), todayUtc = Math.floor(now / DAY_MS) * DAY_MS;
      const saved = await readState(file);
      const days = saved === null ? BACKFILL_DAYS + 1 : daysToRevisit(deps.db, saved.through, now);
      const sent: Record<string, string> = { ...(saved?.sent ?? {}) };
      const cutoff = new Date(todayUtc - (BACKFILL_DAYS + 5) * DAY_MS).toISOString().slice(0, 10);
      for (const day of Object.keys(sent)) if (day < cutoff) delete sent[day];

      let queued = 0;
      for (const properties of days > 0 ? agentHoursByDay(deps.db, todayUtc, days) : []) {
        const sig = `${properties.local_s}:${properties.cloud_s}`;
        if (sent[properties.day] === sig) continue;
        deps.telemetry.capture({ name: "agent_hours", properties });
        sent[properties.day] = sig;
        queued += 1;
      }
      // Only persist the checkpoint once the batch is actually delivered (never drop unsent days on failure or opt-out).
      if (queued > 0) await deps.telemetry.flush();
      if (!deps.telemetry.isEnabled() || deps.telemetry.pendingCount() > 0) return;
      await writeFile(file, JSON.stringify({ sent, through: now }), { mode: 0o600 });
    } catch (error) {
      deps.logger.debug({ err: error }, "Agent hours telemetry failed");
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
