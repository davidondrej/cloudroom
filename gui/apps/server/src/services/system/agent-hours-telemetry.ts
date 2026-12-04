// oxlint-disable-next-line no-restricted-imports -- persists local telemetry cursor in server dataDir, not workspaces.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { DbQueryConnection } from "@cloudroom/db";
import type { ServerLogger } from "../../types.js";
import type { TelemetryEvent, TelemetryService } from "./telemetry.js";
import { agentHours } from "./usage-analytics.js";

// Daily Local and Cloud agent turn durations for the Settings → Account leaderboard.
// Backfills 30 days on first run; hourly afterwards, sending only days whose totals grew.
const HOUR_MS = 3_600_000, DAY_MS = 86_400_000, BACKFILL_DAYS = 30, RECENT_DAYS = 2, FIRST_SEND_MS = 2 * 60_000;
const FILE = "cloudroom-agent-hours-telemetry.json";

type AgentHoursProps = Extract<TelemetryEvent, { name: "agent_hours" }>["properties"];
type SavedState = { sent: Record<string, string> };

async function readState(file: string): Promise<SavedState | null> {
  const text = await readFile(file, "utf8").catch(() => null);
  if (text === null) return null;
  try {
    const parsed = JSON.parse(text) as { sent?: unknown };
    if (parsed.sent && typeof parsed.sent === "object" && !Array.isArray(parsed.sent)) {
      return { sent: parsed.sent as Record<string, string> };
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

export function installAgentHoursTelemetry(deps: { db: DbQueryConnection; telemetry: TelemetryService; dataDir: string; logger: ServerLogger }): () => void {
  const file = join(deps.dataDir, FILE);
  let sending = false;
  const send = async () => {
    if (sending) return;
    sending = true;
    try {
      const todayUtc = Math.floor(Date.now() / DAY_MS) * DAY_MS;
      const saved = await readState(file);
      const days = saved === null ? BACKFILL_DAYS + 1 : RECENT_DAYS;
      const sent: Record<string, string> = { ...(saved?.sent ?? {}) };
      const cutoff = new Date(todayUtc - (BACKFILL_DAYS + 5) * DAY_MS).toISOString().slice(0, 10);
      for (const day of Object.keys(sent)) if (day < cutoff) delete sent[day];

      let changed = saved === null;
      for (const properties of agentHoursByDay(deps.db, todayUtc, days)) {
        const sig = `${properties.local_s}:${properties.cloud_s}`;
        if (sent[properties.day] === sig) continue;
        deps.telemetry.capture({ name: "agent_hours", properties });
        sent[properties.day] = sig;
        changed = true;
      }
      if (changed) await writeFile(file, JSON.stringify({ sent }), { mode: 0o600 });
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
