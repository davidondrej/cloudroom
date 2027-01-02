import type { AutomationTrigger } from "../src/rpc-types";
import { describeCron } from "./describe-cron.js";

export const PERSONAL_PROJECT_ID = "proj_personal";

const MODEL_SHORT_NAMES: Record<string, string> = {
  "deepseek-v4-1-flash-1214-uncensored": "DeepSeek 1214",
};

/** A model ID as people read it: "claude-opus-5-5" is "Opus 5.5", "gpt-6.1-sol" is "GPT-6.1 Sol". */
export function formatModelName(model: string): string {
  const [, base = model, context] = /^(.+?)(?:\[(\w+)\])?$/u.exec(model) ?? [];
  const leaf = base.split("/").at(-1) ?? base;
  const known = MODEL_SHORT_NAMES[leaf.toLowerCase()];
  if (known) {
    return context === undefined ? known : `${known} (${context.toUpperCase()})`;
  }
  const name = leaf
    .replace(/^claude-/u, "")
    .split("-")
    .map((part) =>
      part === "gpt" || part === "glm" ? part.toUpperCase() : part.charAt(0).toUpperCase() + part.slice(1),
    )
    .join(" ")
    .replace(/^Deepseek/u, "DeepSeek")
    .replace(/(\d) (?=\d{1,2}\b)/gu, "$1.")
    .replace(/^GPT /u, "GPT-");
  return context === undefined ? name : `${name} (${context.toUpperCase()})`;
}

const SCHEDULE_RUN_FORMATTER = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

interface FormatScheduleStatusLabelArgs {
  enabled: boolean;
  nextRunAt: number | null;
  trigger?: AutomationTrigger;
  runCount?: number;
  lastRunStatus?: "running" | "succeeded" | "failed" | "skipped" | null;
  now?: number;
}

interface OverviewScheduleMetadata {
  isNextRun: boolean;
  text: string;
}

export type AutomationStatusFilter = "active" | "paused";

interface OneShotLifecycleArgs {
  enabled: boolean;
  trigger: AutomationTrigger;
  runCount: number;
  lastRunStatus: "running" | "succeeded" | "failed" | "skipped" | null;
  now?: number;
}

type OneShotLifecycle =
  | "scheduled"
  | "paused"
  | "expired"
  | "running"
  | "completed"
  | "failed"
  | "skipped";

const DAY_ABBREVIATION: Record<string, string> = {
  Sunday: "Sun",
  Monday: "Mon",
  Tuesday: "Tue",
  Wednesday: "Wed",
  Thursday: "Thu",
  Friday: "Fri",
  Saturday: "Sat",
};

function formatCronCadence(cron: string): string {
  let text: string;
  try {
    text = describeCron(cron);
  } catch {
    return "Custom schedule";
  }
  return text
    .replace(/^At /, "")
    .replace(
      /\b0?(\d{1,2}):(\d{2})\s*(AM|PM)\b/g,
      (_all, hour, minute, meridiem) =>
        minute === "00" ? `${hour}${meridiem}` : `${hour}:${minute}${meridiem}`,
    )
    .replace(
      /\b(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday)\b/g,
      (day) => DAY_ABBREVIATION[day] ?? day,
    )
    .replace(/ through /g, "-")
    .replace(/,? only on /g, " ")
    .replace(/ in a month\b/g, "")
    .replace(/,? and /g, ", ")
    .replace(/\bminutes?\b/g, "min")
    .replace(/\bseconds?\b/g, "sec")
    .replace(/([AP]M),\s+/g, "$1 ")
    .trim();
}

/** A cloud webhook loop has neither a cron nor a one-time run (ADR 0262). */
export function isCloudWebhook(automation: {
  cron: string | null;
  run_at: string | null;
}): boolean {
  return automation.cron === null && automation.run_at === null;
}

export function formatIntervalSeconds(seconds: number): string {
  if (seconds % 3_600 === 0) {
    const hours = seconds / 3_600;
    return hours === 1 ? "Every hour" : `Every ${hours} hours`;
  }
  if (seconds % 60 === 0) {
    const minutes = seconds / 60;
    return minutes === 1 ? "Every min" : `Every ${minutes} min`;
  }
  return `Every ${seconds} sec`;
}

export function formatAutomationTrigger(trigger: AutomationTrigger): string {
  if (trigger.triggerType === "webhook") return "On webhook";
  if (trigger.triggerType === "once") {
    return "One time";
  }
  if (trigger.triggerType === "interval") {
    return formatIntervalSeconds(trigger.intervalSeconds);
  }
  return formatCronCadence(trigger.cron);
}

export function getOneShotLifecycle({
  enabled,
  trigger,
  runCount,
  lastRunStatus,
  now = Date.now(),
}: OneShotLifecycleArgs): OneShotLifecycle | null {
  if (trigger.triggerType !== "once") return null;
  if (enabled) return "scheduled";
  if (runCount > 0) {
    if (lastRunStatus === "running") return "running";
    if (lastRunStatus === "failed") return "failed";
    if (lastRunStatus === "skipped") return "skipped";
    return "completed";
  }
  return trigger.runAt <= now ? "expired" : "paused";
}

export function oneShotLifecycleAllowsToggle(
  lifecycle: OneShotLifecycle | null,
): boolean {
  return (
    lifecycle === null || lifecycle === "scheduled" || lifecycle === "paused"
  );
}

export function formatScheduleRunTime(timestamp: number): string {
  return SCHEDULE_RUN_FORMATTER.format(new Date(timestamp));
}

export function formatTimeUntil(timestamp: number, now = Date.now()): string {
  const diffMs = timestamp - now;
  if (diffMs <= 0) return "now";
  if (diffMs < 60_000) return `in ${Math.ceil(diffMs / 1_000)}s`;
  const minutes = Math.ceil(diffMs / 60_000);
  if (minutes < 60) return `in ${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours >= 24) return `in ${Math.round(hours / 24)}d`;
  return minutes % 60 === 0 ? `in ${hours}h` : `in ${hours}h ${minutes % 60}m`;
}

export function formatScheduleStatusLabel({
  enabled,
  nextRunAt,
  trigger,
  runCount = 0,
  lastRunStatus = null,
  now = Date.now(),
}: FormatScheduleStatusLabelArgs): string {
  if (trigger !== undefined) {
    const oneShotLifecycle = getOneShotLifecycle({
      enabled,
      trigger,
      runCount,
      lastRunStatus,
      now,
    });
    if (oneShotLifecycle === "running") return "Running";
    if (oneShotLifecycle === "failed") return "Failed";
    if (oneShotLifecycle === "skipped") return "Skipped";
    if (oneShotLifecycle === "completed") return "Completed";
    if (oneShotLifecycle === "expired") return "Expired — edit to reschedule";
  }
  if (!enabled) {
    return "Off";
  }
  if (nextRunAt === null) {
    return trigger?.triggerType === "webhook"
      ? "Waits for a webhook"
      : "Not scheduled";
  }
  return `Next ${formatScheduleRunTime(nextRunAt)}`;
}

export function formatOverviewScheduleMetadata(
  args: FormatScheduleStatusLabelArgs,
): OverviewScheduleMetadata | null {
  const label = formatScheduleStatusLabel(args);
  if (
    label === "Failed" ||
    label === "Off" ||
    label === "Completed" ||
    label === "Expired — edit to reschedule"
  ) {
    return null;
  }
  if (label.startsWith("Next ")) {
    return { isNextRun: true, text: label.slice("Next ".length) };
  }
  return { isNextRun: false, text: label };
}

export function formatDetailScheduleStatusLabel(
  args: FormatScheduleStatusLabelArgs,
): string | null {
  const label = formatScheduleStatusLabel(args);
  return label === "Off" || label === "Completed" ? null : label;
}

export function matchesAutomationStatusFilters(
  automation: FormatScheduleStatusLabelArgs,
  filters: readonly AutomationStatusFilter[],
): boolean {
  if (filters.length === 0) return true;
  if (automation.enabled) return filters.includes("active");
  if (automation.trigger?.triggerType !== "once") {
    return filters.includes("paused");
  }
  const lifecycle = getOneShotLifecycle({
    enabled: automation.enabled,
    trigger: automation.trigger,
    runCount: automation.runCount ?? 0,
    lastRunStatus: automation.lastRunStatus ?? null,
    now: automation.now,
  });
  if (lifecycle === "running") return filters.includes("active");
  if (lifecycle === "paused" || lifecycle === "completed") {
    return filters.includes("paused");
  }
  return false;
}

function clockLabel(hour: number, minute: number): string {
  const minutes = minute === 0 ? "" : `:${String(minute).padStart(2, "0")}`;
  return `${hour % 12 || 12}${minutes}${hour < 12 ? "AM" : "PM"}`;
}

/** A cron in a few characters, for a template card: "Every 2h", "Every 30m", "Daily 3AM". Other crons get the long description. */
export function cronCadence(cron: string): string {
  const [minute = "", hour = "", day = "", month, weekday] = cron
    .trim()
    .split(/\s+/u);
  const every = (spec: string) => /^\*\/(\d+)$/u.exec(spec)?.[1];
  const long = () =>
    formatAutomationTrigger({ triggerType: "schedule", cron, timezone: "UTC" });
  if (month !== "*" || weekday !== "*" || !/^\d+$|^\*\/\d+$/u.test(minute))
    return long();
  const at = Number(minute);
  if (every(minute))
    return hour === "*" && day === "*" ? `Every ${every(minute)}m` : long();
  if (hour === "*") return day === "*" ? "Every 1h" : long();
  if (every(hour)) return day === "*" ? `Every ${every(hour)}h` : long();
  const span = /^(\d+)-(\d+)\/(\d+)$/u.exec(hour);
  if (span && day === "*")
    return `Every ${span[3]}h, ${clockLabel(Number(span[1]), at)}-${clockLabel(Number(span[2]), at)}`;
  if (!/^\d+$/u.test(hour)) return long();
  const clock = clockLabel(Number(hour), at);
  if (day === "*") return `Daily ${clock}`;
  return every(day) ? `Every ${every(day)}d, ${clock}` : long();
}
