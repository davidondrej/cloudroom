import { randomUUID } from "node:crypto";
import { open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { getAppSettings } from "@cloudroom/db";
import type { AppDeps } from "../../types.js";

// Minutes the user actively spends in Cloudroom: an app window reports each focused minute with recent input.
// Local days feed the Time in Cloudroom plugin's heatmap. When usage telemetry is on, `app_time` sends the UTC day's total
// so far with the other usage events. Finished UTC days also ride along with the next day's active-day ping to the
// website (0056), but that never comes from someone who leaves.
type Deps = Pick<AppDeps, "config"> & Partial<Pick<AppDeps, "db" | "telemetry">>;
const file = (deps: Deps) => join(deps.config.dataDir, "cloudroom-time-in-app.json");
const localDay = (at: Date) => at.toLocaleDateString("en-CA");
const utcDay = (at: Date) => at.toISOString().slice(0, 10);
const WIN_LOCK_CODES = new Set(["EACCES", "EBUSY", "EPERM"]);

interface TimeState { days: Record<string, number>; unsent: Record<string, number>; minute: number; saveQueue: Promise<void> }
const states = new Map<string, Promise<TimeState>>();

function dayMinutes(value: unknown): Record<string, number> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result: Record<string, number> = {};
  for (const [day, count] of Object.entries(value)) {
    if (day !== "__proto__" && typeof count === "number" && Number.isFinite(count) && count >= 0) result[day] = count;
  }
  return result;
}

function load(deps: Deps): Promise<TimeState> {
  let state = states.get(deps.config.dataDir);
  if (!state) {
    state = readFile(file(deps), "utf8").then((text) => JSON.parse(text) as Partial<TimeState>).catch(() => null)
      .then((saved) => ({ days: dayMinutes(saved?.days), unsent: dayMinutes(saved?.unsent), minute: 0, saveQueue: Promise.resolve() }));
    states.set(deps.config.dataDir, state);
  }
  return state;
}

async function renameIntoPlace(temp: string, target: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rename(temp, target);
      return;
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : null;
      if (process.platform !== "win32" || attempt >= 10 || !code || !WIN_LOCK_CODES.has(code)) throw error;
      await sleep(25);
    }
  }
}

function save(deps: Deps, state: TimeState): Promise<void> {
  const run = state.saveQueue.catch(() => {}).then(async () => {
    const target = file(deps);
    const temp = `${target}.${randomUUID()}.tmp`;
    try {
      const handle = await open(temp, "w", 0o600);
      try {
        await handle.writeFile(JSON.stringify({ days: state.days, unsent: state.unsent }), "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await renameIntoPlace(temp, target);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => {});
      throw error;
    }
  });
  state.saveQueue = run.catch(() => {});
  return run;
}

/** Active minutes per local day for the last year, and today's. */
export async function timeInApp(deps: Deps): Promise<{ days: Record<string, number>; today: number }> {
  const { days } = await load(deps);
  return { days, today: days[localDay(new Date())] ?? 0 };
}

/** Counts this minute once, however many windows report it. */
export async function noteActiveMinute(deps: Deps): Promise<void> {
  const state = await load(deps);
  const now = new Date();
  const minute = Math.floor(now.getTime() / 60_000);
  if (minute === state.minute) return;
  state.minute = minute;
  const day = localDay(now);
  if (state.days[day] === undefined) {
    const oldest = localDay(new Date(now.getTime() - 371 * 864e5));
    for (const key of Object.keys(state.days)) if (key < oldest) delete state.days[key];
  }
  state.days[day] = Math.min(1440, (state.days[day] ?? 0) + 1);
  const shareMinutes = deps.config.telemetryAllowed !== false && (deps.db ? getAppSettings(deps.db).telemetryEnabled : true);
  if (shareMinutes) {
    const utc = utcDay(now);
    const minutes = state.unsent[utc] = Math.min(1440, (state.unsent[utc] ?? 0) + 1);
    if (minutes === 1 || minutes % 5 === 0) deps.telemetry?.capture({ name: "app_time", properties: { day: utc, minutes } });
  }
  await save(deps, state);
}

/** Finished UTC days not yet sent to the website, the last 7 at most. */
export async function unsentMinutes(deps: Deps): Promise<Record<string, number>> {
  const { unsent } = await load(deps);
  const today = utcDay(new Date());
  return Object.fromEntries(Object.entries(unsent).filter(([day]) => day < today).sort().slice(-7));
}

/** Forgets days the website saved, and any finished day too old to send. */
export async function markMinutesSent(deps: Deps, sent: Record<string, number>): Promise<void> {
  const state = await load(deps);
  const oldest = utcDay(new Date(Date.now() - 7 * 864e5));
  for (const day of Object.keys(state.unsent)) if (day in sent || day < oldest) delete state.unsent[day];
  await save(deps, state);
}

/** Drops queued unsent days when telemetry is turned off so opting out sends no prior minutes. */
export async function clearUnsentMinutes(deps: Deps): Promise<void> {
  const state = await load(deps);
  if (Object.keys(state.unsent).length === 0) return;
  state.unsent = {};
  await save(deps, state);
}
