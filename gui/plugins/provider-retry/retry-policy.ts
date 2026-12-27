import type { PluginTurnFailedEvent } from "@cloudroom/plugin-sdk";

export const RESET_BUFFER_MS = 15_000;
export const RESET_JITTER_MS = 30_000;
export const RESET_GRACE_MS = 2 * 60 * 1_000;
export const DEFAULT_MAXIMUM_WAIT_MS = 6 * 60 * 60 * 1_000;
export const OVERLOAD_RETRY_BASE_MS = 5_000;
export const MAX_RETRY_ATTEMPTS = 5;

const RESTART_RETRY_DELAY_MS = 5_000;
const LOCAL_SERVER_RESTART_DELAY_MS = 2_000;

export type RetryDeclineReason =
  | "machine-restarted"
  | "not-retryable"
  | "no-rate-limit-state"
  | "not-resettable"
  | "reset-passed"
  | "beyond-maximum-wait"
  | "attempts-exhausted";

export type RetryReason =
  | "Rate limited"
  | "Provider overloaded"
  | "App restarted"
  | "Local model server restarted";

export type RetryDecision =
  | { kind: "decline"; reason: RetryDeclineReason }
  | { kind: "retry"; sendAt: number; reason: RetryReason };

export interface RetryPolicyInput {
  failure: PluginTurnFailedEvent;
  maximumWaitMs: number | null;
  now: number;
  random: number;
}

const decline = (reason: RetryDeclineReason): RetryDecision => ({
  kind: "decline",
  reason,
});

const retry = (sendAt: number, reason: RetryReason): RetryDecision => ({
  kind: "retry",
  sendAt,
  reason,
});

function jitter(spanMs: number, random: number): number {
  const unit = Number.isFinite(random)
    ? Math.min(Math.max(random, 0), 1 - Number.EPSILON)
    : 0;
  return Math.floor(unit * spanMs);
}

function latestResetMs(
  rateLimits: NonNullable<PluginTurnFailedEvent["rateLimits"]>,
): number | null {
  const blocked = rateLimits.windows.filter((w) => w.status === "blocked");
  const windows = blocked.length > 0 ? blocked : rateLimits.windows;
  let latest: number | null = null;
  for (const w of windows) {
    if (w.resetsAtMs !== null && Number.isFinite(w.resetsAtMs)) {
      latest = latest === null ? w.resetsAtMs : Math.max(latest, w.resetsAtMs);
    }
  }
  return latest;
}

export function decideRetry({
  failure,
  maximumWaitMs,
  now,
  random,
}: RetryPolicyInput): RetryDecision {
  if (failure.turnStartedBeforeBoot) return decline("machine-restarted");
  if (
    !Number.isFinite(failure.attemptNumber) ||
    failure.attemptNumber >= MAX_RETRY_ATTEMPTS
  ) {
    return decline("attempts-exhausted");
  }
  // Cloud plan limits use Core's own resume loop, not Local provider-retry.
  if (failure.errorInfo?.providerCode === "cloud_plan_limit") {
    return decline("not-retryable");
  }
  if (failure.interruptionReason === "host-daemon-restarted") {
    return retry(now + RESTART_RETRY_DELAY_MS, "App restarted");
  }
  if (
    failure.errorInfo?.providerCode === "llamacpp_disconnected" &&
    failure.attemptNumber === 1
  ) {
    return retry(
      now + LOCAL_SERVER_RESTART_DELAY_MS,
      "Local model server restarted",
    );
  }
  if (failure.errorInfo?.category === "overloaded") {
    const backoff =
      OVERLOAD_RETRY_BASE_MS *
      2 ** Math.max(0, Math.floor(failure.attemptNumber) - 1);
    return retry(
      now + backoff + jitter(backoff, random),
      "Provider overloaded",
    );
  }
  if (failure.errorInfo?.category !== "rate-limit") {
    return decline("not-retryable");
  }

  const { rateLimits } = failure;
  if (rateLimits === null || rateLimits.status !== "blocked") {
    return decline("no-rate-limit-state");
  }
  const resetsAtMs = latestResetMs(rateLimits);
  if (rateLimits.kind !== "subscription-window" || resetsAtMs === null) {
    return decline("not-resettable");
  }
  // Still blocked past the grace window means the provider is repeating a stale reset (#2678).
  if (resetsAtMs <= now - RESET_GRACE_MS) return decline("reset-passed");
  if (maximumWaitMs !== null && resetsAtMs - now > maximumWaitMs) {
    return decline("beyond-maximum-wait");
  }
  return retry(
    Math.max(resetsAtMs, now) +
      RESET_BUFFER_MS +
      jitter(RESET_JITTER_MS, random),
    "Rate limited",
  );
}
