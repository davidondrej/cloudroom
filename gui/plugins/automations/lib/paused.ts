// A loop its own failures paused (ADR 20261101-191413). The sidebar label and the Overview's Paused group share this,
// so their counts match. Local loops pass structured pause metadata from SQLite; Cloud loops still parse `last_error`.
export type FailurePause = { failures: number; reason: string };
export type StructuredPause = { reason: string; failures?: number };

export const QUIET_AFTER_MS = 7 * 86_400_000;
const CLOUD =
  /^Paused after (\d+) failed runs\.\s*(?:Last error: |The last run failed: )?/u;

export function failurePause(
  loop: {
    enabled: boolean;
    lastError: string | null | undefined;
    at: number;
    pause?: StructuredPause | null;
  },
  now: number,
): FailurePause | null {
  if (loop.enabled) return null;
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
