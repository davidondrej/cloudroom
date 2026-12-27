// Preset and custom local wall-clock time helpers for the Send later picker.

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const MORNING = 9;
const EVENING = 18;

export const MAX_SCHEDULE_AHEAD_MS = 365 * DAY;

const PRESETS = [
  ["in-30-minutes", "In 30 minutes", (now: number) => now + 30 * MIN],
  ["in-1-hour", "In 1 hour", (now: number) => now + HOUR],
  ["in-2-hours", "In 2 hours", (now: number) => now + 2 * HOUR],
  [
    "this-evening",
    "This evening",
    (now: number) => localTimeMs(now, 0, EVENING),
  ],
  [
    "tomorrow-morning",
    "Tomorrow morning",
    (now: number) => localTimeMs(now, 1, MORNING),
  ],
] as const;

export type SchedulePresetId = (typeof PRESETS)[number][0];
export const DEFAULT_SCHEDULE_PRESET_ID: SchedulePresetId = "in-1-hour";

export interface SchedulePreset {
  id: SchedulePresetId;
  label: string;
  at: number;
}

export interface CustomScheduleFields {
  date: string;
  time: string;
}

export type ScheduleTimeParse =
  | { ok: true; at: number }
  | { ok: false; message: string };

const PRESET_IDS = new Set<string>(PRESETS.map(([id]) => id));
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^(\d{2}):(\d{2})$/;
const RELATIVE_DAYS = new Map([
  [-1, "yesterday"],
  [0, "today"],
  [1, "tomorrow"],
]);

const pad = (n: number, len = 2) => String(n).padStart(len, "0");
const fail = (message: string): ScheduleTimeParse => ({ ok: false, message });

function localTimeMs(now: number, addDays: number, hour: number): number {
  const d = new Date(now);
  return new Date(
    d.getFullYear(),
    d.getMonth(),
    d.getDate() + addDays,
    hour,
  ).getTime();
}

function calendarDayNumber(d: Date): number {
  const u = new Date(0);
  u.setUTCFullYear(d.getFullYear(), d.getMonth(), d.getDate());
  return u.getTime() / DAY;
}

export function isSchedulePresetId(value: string): value is SchedulePresetId {
  return PRESET_IDS.has(value);
}

export function listSchedulePresets(now: number): SchedulePreset[] {
  return PRESETS.flatMap(([id, label, resolve]) => {
    const at = resolve(now);
    return at > now ? [{ id, label, at }] : [];
  });
}

export function formatDateInputValue(at: number): string {
  const d = new Date(at);
  return `${pad(d.getFullYear(), 4)}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function defaultCustomSchedule(now: number): CustomScheduleFields {
  return {
    date: formatDateInputValue(localTimeMs(now, 1, MORNING)),
    time: `${pad(MORNING)}:00`,
  };
}

export function parseCustomScheduleTime(
  fields: CustomScheduleFields,
  now: number,
): ScheduleTimeParse {
  const dm = DATE_RE.exec(fields.date);
  if (!dm) return fail("Choose a date.");

  const tm = TIME_RE.exec(fields.time);
  if (!tm) return fail("Choose a time.");

  const [y, mo, day] = [Number(dm[1]), Number(dm[2]), Number(dm[3])];
  const [h, min] = [Number(tm[1]), Number(tm[2])];
  const d = new Date(y, mo - 1, day, h, min);

  if (
    d.getFullYear() !== y ||
    d.getMonth() !== mo - 1 ||
    d.getDate() !== day ||
    d.getHours() !== h ||
    d.getMinutes() !== min
  ) {
    return fail("Choose a real date and time.");
  }

  const at = d.getTime();
  if (!Number.isFinite(now) || at <= now) return fail("Choose a future time.");
  if (at > now + MAX_SCHEDULE_AHEAD_MS) {
    return fail("Pick a time within the next year.");
  }
  return { ok: true, at };
}

export function formatScheduleTime(at: number, now: number): string {
  const target = new Date(at);
  const base = new Date(now);
  const clock = target.toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
  });
  const dayLabel =
    RELATIVE_DAYS.get(calendarDayNumber(target) - calendarDayNumber(base)) ??
    target.toLocaleDateString([], {
      month: "short",
      day: "numeric",
      ...(target.getFullYear() !== base.getFullYear()
        ? { year: "numeric" }
        : {}),
    });
  return `${dayLabel} at ${clock}`;
}

export function formatScheduleTimeZone(at: number): string {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const target = new Date(at);
  const abbr = Number.isNaN(target.getTime())
    ? undefined
    : new Intl.DateTimeFormat(undefined, { timeZoneName: "short" })
        .formatToParts(target)
        .find((p) => p.type === "timeZoneName")?.value;

  const detail =
    zone && abbr && abbr !== zone ? `${zone} (${abbr})` : zone || abbr;
  return detail ? `Local time · ${detail}` : "Local time";
}
