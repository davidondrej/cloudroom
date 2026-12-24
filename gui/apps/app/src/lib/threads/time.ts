const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;

const AGE_UNITS = [
  { until: HOUR_MS, size: MINUTE_MS, suffix: "m" },
  { until: DAY_MS, size: HOUR_MS, suffix: "h" },
  { until: WEEK_MS, size: DAY_MS, suffix: "d" },
  { until: 5 * WEEK_MS, size: WEEK_MS, suffix: "w" },
];

interface FormatTimeArgs {
  now: number;
  timestamp: number;
}

const formatMonthDay = (timestamp: number) =>
  new Date(timestamp).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });

export function formatRelativeTime({ timestamp, now }: FormatTimeArgs): string {
  const age = now - timestamp;
  if (age < MINUTE_MS) return "just now";
  if (Math.floor(age / DAY_MS) === 1) return "Yesterday";
  const unit = AGE_UNITS.find(({ until }) => age < until);
  return unit
    ? `${Math.floor(age / unit.size)}${unit.suffix} ago`
    : formatMonthDay(timestamp);
}

export function formatScheduledTime({
  timestamp,
  now,
}: FormatTimeArgs): string {
  const clock = new Date(timestamp).toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
  });
  // Calendar days, not 24 hour steps: a clock change makes a day 23 or 25 hours.
  const isDaysAhead = (days: number) => {
    const day = new Date(now);
    day.setDate(day.getDate() + days);
    return day.toDateString() === new Date(timestamp).toDateString();
  };
  if (isDaysAhead(0)) return clock;
  if (isDaysAhead(1)) return `Tomorrow ${clock}`;
  return `${formatMonthDay(timestamp)} ${clock}`;
}
