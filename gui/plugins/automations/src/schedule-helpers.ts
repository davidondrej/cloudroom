import { CronExpressionParser } from "cron-parser";
import { INTERVAL_SECONDS_MAX, INTERVAL_SECONDS_MIN } from "./limits.js";

const CRON_FIELD_COUNT = 5;

class ScheduleValidationError extends Error {}

export type TriggerLike =
  | { triggerType: "schedule"; cron: string; timezone: string }
  | { triggerType: "interval"; intervalSeconds: number }
  | { triggerType: "once"; runAt: number }
  | { triggerType: "webhook" };

function parseExpression(args: {
  cron: string;
  now: number;
  timezone: string;
}) {
  try {
    return CronExpressionParser.parse(args.cron, {
      currentDate: new Date(args.now),
      tz: args.timezone,
    });
  } catch (error) {
    throw new ScheduleValidationError(
      error instanceof Error ? error.message : "Invalid cron expression",
    );
  }
}

function assertValidTimezone(timezone: string): void {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format(
      new Date(0),
    );
  } catch {
    throw new ScheduleValidationError("Invalid timezone");
  }
}

export function validateScheduleDefinition(args: {
  cron: string;
  timezone: string;
}): void {
  const fields = args.cron.trim().split(/\s+/u);
  if (fields.length !== CRON_FIELD_COUNT) {
    throw new ScheduleValidationError(
      "Cron expression must have exactly 5 fields (minute hour day-of-month month day-of-week)",
    );
  }
  assertValidTimezone(args.timezone);
  parseExpression({
    cron: args.cron,
    now: Date.now(),
    timezone: args.timezone,
  });
}

export function computeNextScheduledTime(args: {
  cron: string;
  now: number;
  timezone: string;
}): number {
  validateScheduleDefinition({ cron: args.cron, timezone: args.timezone });
  return parseExpression(args).next().getTime();
}

export function validateIntervalDefinition(intervalSeconds: number): void {
  if (
    !Number.isInteger(intervalSeconds) ||
    intervalSeconds < INTERVAL_SECONDS_MIN ||
    intervalSeconds > INTERVAL_SECONDS_MAX
  ) {
    throw new ScheduleValidationError(
      `Interval must be an integer between ${INTERVAL_SECONDS_MIN} and ${INTERVAL_SECONDS_MAX} seconds`,
    );
  }
}

export function computeNextIntervalTime(args: {
  intervalSeconds: number;
  now: number;
}): number {
  validateIntervalDefinition(args.intervalSeconds);
  return args.now + args.intervalSeconds * 1_000;
}

export function computeNextRecurringTime(
  trigger: TriggerLike,
  now: number,
): number | null {
  if (trigger.triggerType === "schedule") {
    return computeNextScheduledTime({
      cron: trigger.cron,
      timezone: trigger.timezone,
      now,
    });
  }
  if (trigger.triggerType === "interval") {
    return computeNextIntervalTime({
      intervalSeconds: trigger.intervalSeconds,
      now,
    });
  }
  return null;
}

export function validateOnceDefinition(args: {
  runAt: number;
  now: number;
}): void {
  if (args.runAt <= args.now) {
    throw new ScheduleValidationError(
      "One-shot run time must be in the future",
    );
  }
}

export function computeInitialNextRunAt(args: {
  trigger: TriggerLike;
  enabled: boolean;
  now: number;
}): number | null {
  // A webhook loop has no next run: its Mac starts a run when the website hands it events (src/hooks.ts).
  if (!args.enabled || args.trigger.triggerType === "webhook") return null;
  if (args.trigger.triggerType === "once") {
    validateOnceDefinition({ runAt: args.trigger.runAt, now: args.now });
    return args.trigger.runAt;
  }
  return computeNextRecurringTime(args.trigger, args.now);
}
