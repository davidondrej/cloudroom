// A loop its own failures paused (ADR 20261101-191413). The sidebar label and the Overview's Paused group share this,
// so their counts match. Local loops pass structured pause metadata from SQLite; Cloud loops still parse `last_error`.
export type FailurePause = {
  failures: number;
  reason: string;
  /** A plan limit holds the loop: the words on its button, which opens billing. */
  billing?: "Upgrade" | "Buy credits";
};
export type StructuredPause = { reason: string; failures?: number };

export const QUIET_AFTER_MS = 7 * 86_400_000;
const CLOUD =
  /^Paused after (\d+) failed runs\.\s*(?:Last error: |The last run failed: )?/u;
/** Cloud's words when 0 credits or Free's thread limit holds a Cloud loop (web/lib/sandbox/limits.ts). Its hourly and daily
 *  thread limits pass by themselves, so they don't count. */
const PLAN_LIMIT =
  /^You (?:used your .+ Cloud Credits|started \d+ new cloud threads(?: this month)?, the Free plan's limit)\./u;
export const heldByLimit = (error: string | null | undefined): boolean =>
  PLAN_LIMIT.test(error ?? "");

export function failurePause(
  loop: {
    enabled: boolean;
    lastError: string | null | undefined;
    at: number;
    pause?: StructuredPause | null;
  },
  now: number,
): FailurePause | null {
  if (loop.enabled) {
    // A held Cloud loop stays on and runs again once the account has credits, so it never goes quiet, like a sign-in.
    if (loop.pause !== undefined || !heldByLimit(loop.lastError)) return null;
    const error = loop.lastError!;
    return {
      failures: 0,
      // Without the part that sells: the iPhone and Android app shows these words too, but no button (App Review 3.1.3(f)).
      reason: error.replace(/(?:\.|, or) (?:upgrade|buy) .*/iu, "."),
      billing: /\bupgrade\b/iu.test(error) ? "Upgrade" : "Buy credits",
    };
  }
  if (loop.pause !== undefined) {
    if (loop.pause === null) return null;
    if (loop.pause.reason === "sign_in") {
      return {
        failures: 0,
        reason: loop.lastError?.trim() || "Sign in again to resume this loop.",
      };
    }
    if (loop.pause.reason === "failures") {
      if (!(now - loop.at < QUIET_AFTER_MS)) return null;
      return {
        failures: loop.pause.failures ?? 0,
        reason:
          loop.lastError?.trim() || "Loop paused after consecutive failures.",
      };
    }
    return null;
  }
  const error = loop.lastError;
  if (!error || !(now - loop.at < QUIET_AFTER_MS)) return null;
  const cloud = CLOUD.exec(error);
  return cloud
    ? { failures: Number(cloud[1]), reason: error.slice(cloud[0].length) }
    : null;
}

/** The title of the thread a paused loop's Fix button starts, by which the loop finds it again. */
export const fixTitle = (name: string): string => `Fix: ${name}`;

/** Prompt sent to a new thread started from a paused loop's Fix button (David, 2026-11-27). */
export function buildFixLoopPrompt(loop: {
  name: string;
  id: string;
  cloud: boolean;
  reason: string;
}): string {
  const where = loop.cloud ? "Cloud" : "Local";
  const name = loop.name.replace(/[\s"]+/gu, " ").trim();
  const reason = loop.reason.replace(/\s+/gu, " ").trim();
  return [
    `Fix my paused ${where} loop "${name}" (${loop.id}).`,
    `Error: ${reason}`,
    "",
    "Inspect the loop and its latest failed run with `room-cli loop`.",
    "If the fix is obvious, apply it.",
    "Verify it works.",
    "Resume the loop.",
    "If it needs a secret or a decision, stop and tell me.",
  ].join("\n");
}
