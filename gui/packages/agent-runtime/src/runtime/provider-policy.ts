import { withoutHtmlPages, type ThreadEvent } from "@cloudroom/domain";
import type {
  ProviderCommandPlan,
  ProviderRequestCommandPlan,
} from "@cloudroom/provider-bridge-protocol/bridge-kit";
import { bridgeLaunchProcessKey } from "../bridge-launch-process-key.js";
import type { AdapterCommand } from "../provider-adapter.js";
import type { AgentRuntimeBridgeLaunch } from "../types.js";

/** Hermes Python + plugin cold boots often beat the 30 s default RPC timeout on resume/rebuild. */
const HERMES_SLOW_STARTUP_TIMEOUT_MS = 90_000;
const CODEX_STEER_TIMEOUT_MS = 120_000;
/** A busy Windows PC can take over a minute to start an agent, so 30 s failed turns that were still starting (#730). */
const WINDOWS_SLOW_START_TIMEOUT_MS = 2 * 60_000;
export const DEFAULT_THREAD_CREATION_REQUEST_TIMEOUT_MS = 2 * 60_000;
export const FAILED_CONSTRUCTION_RELEASE_TIMEOUT_MS = 5_000;
export const THREAD_GOAL_CLEAR_EVENT_TIMEOUT_MS = 5_000;
export const PREPARED_THREAD_REWIND_TTL_MS = 5 * 60_000;
export const PREPARED_THREAD_REWIND_RETRY_MS = 30_000;
export const DEFAULT_RATE_LIMITED_RETRY_DELAYS_MS = [2_000, 8_000] as const;
/** Notification (no reply): a Stop or Archive waits behind this thread's command. */
export const THREAD_STOP_REQUESTED_METHOD = "thread/stopRequested";

interface ProviderSpecialPolicy {
  readonly compactionNotificationMethod?: string;
  readonly extendedStartWaitCapMs?: number;
  readonly slowStartupDefaultMs?: number;
  readonly steerTimeoutMs?: number;
  readonly turnStartFailureMessages?: {
    readonly bridgeErrorDuringStart: string;
    readonly lateAckAfterDeadline: string;
    readonly stopFailedAfterTimeout: string;
    readonly stopRejectedAfterDeadline: string;
    readonly stoppedNextStep: string;
  };
  readonly usesCreationTimeoutOnResume?: boolean;
}

const DEFAULT_TURN_START_MESSAGES = {
  bridgeErrorDuringStart:
    "The provider failed before starting this turn. Retry the thread to send the message again.",
  lateAckAfterDeadline:
    "The provider acknowledged this turn after the start deadline. Retry the thread to send the message again.",
  stopFailedAfterTimeout:
    "The provider did not start the turn and could not be stopped. Retry the thread to send the message again.",
  stopRejectedAfterDeadline:
    "The provider did not start this turn in time and was stopped. Retry the thread to send the message again.",
  stoppedNextStep: "Retry the thread to send the message again.",
} as const;

const PROVIDER_POLICIES: Readonly<Record<string, ProviderSpecialPolicy>> = {
  "acp-hermes-agent": {
    slowStartupDefaultMs: HERMES_SLOW_STARTUP_TIMEOUT_MS,
  },
  codex: {
    steerTimeoutMs: CODEX_STEER_TIMEOUT_MS,
    usesCreationTimeoutOnResume: true,
  },
  pi: {
    compactionNotificationMethod: "pi/compaction",
    extendedStartWaitCapMs: 30_000,
    turnStartFailureMessages: {
      bridgeErrorDuringStart:
        "Pi failed while starting this turn. Check the thread before sending the message again.",
      lateAckAfterDeadline:
        "Pi acknowledged this turn after the start deadline. Check the thread before sending it again.",
      stopFailedAfterTimeout:
        "Pi did not start the turn and could not be stopped. Check the thread before sending the message again.",
      stopRejectedAfterDeadline:
        "Pi did not start this turn in time and was stopped. Check the thread before sending the message again.",
      stoppedNextStep: "Check the thread before sending the message again.",
    },
    usesCreationTimeoutOnResume: true,
  },
};

function policyFor(providerId: string): ProviderSpecialPolicy | undefined {
  return PROVIDER_POLICIES[providerId];
}

/** Listing models starts the agent too. Only slow-boot providers wait longer: the server gives the others 30 s. */
export const modelListRpcTimeoutMs = (providerId: string) =>
  policyFor(providerId)?.slowStartupDefaultMs;

/** Scoped longer RPC timeout for slow-boot providers and Windows; leaves other ACP agents at 30 s for offline retry. */
export function slowProviderRpcTimeoutMs(
  providerId: string,
  configuredTimeoutMs?: number,
): number | undefined {
  const defaultMs =
    process.platform === "win32"
      ? WINDOWS_SLOW_START_TIMEOUT_MS
      : policyFor(providerId)?.slowStartupDefaultMs;
  if (defaultMs === undefined) {
    return undefined;
  }
  return configuredTimeoutMs ?? defaultMs;
}

/**
 * Codex's bridge waits 60 s for thread/resume alone (#4370) and Pi's
 * spawns a new process whose startup readiness budget is 100 s (#183),
 * so the 30 s default cut them off first with no reason given.
 */
export function resolveResumeRpcTimeoutMs(
  providerId: string,
  threadCreationTimeoutMs: number,
  configuredTimeoutMs?: number,
): number | undefined {
  if (policyFor(providerId)?.usesCreationTimeoutOnResume) {
    return threadCreationTimeoutMs;
  }
  return slowProviderRpcTimeoutMs(providerId, configuredTimeoutMs);
}

export function resolveSteerRpcTimeoutMs(
  providerId: string,
  configuredTimeoutMs?: number,
): number | undefined {
  const customSteer = policyFor(providerId)?.steerTimeoutMs;
  if (customSteer !== undefined) {
    return customSteer;
  }
  return slowProviderRpcTimeoutMs(providerId, configuredTimeoutMs);
}

/**
 * Pi can consume the prompt after the normal RPC deadline. Keep the
 * request alive until the watchdog stops the session or the user stops it.
 */
export function resolveExtendedStartWaitCapMs(
  providerId: string,
  stopsUnopenedTurns: boolean,
): number | undefined {
  if (!stopsUnopenedTurns) return undefined;
  return policyFor(providerId)?.extendedStartWaitCapMs;
}

export function matchesCompactionProgressNotification(
  providerId: string,
  method: string,
): boolean {
  const expected = policyFor(providerId)?.compactionNotificationMethod;
  return expected !== undefined && expected === method;
}

export function reportsFailedWatchdogStop(providerId: string): boolean {
  return policyFor(providerId)?.turnStartFailureMessages !== undefined;
}

export function getTurnStartFailureMessages(providerId: string) {
  return (
    policyFor(providerId)?.turnStartFailureMessages ??
    DEFAULT_TURN_START_MESSAGES
  );
}

/** A provider error's reason on one line, without HTML pages (#1853, #2601). */
export function formatProviderErrorOneLine(
  event: Extract<ThreadEvent, { type: "provider/error" }>,
): string {
  return withoutHtmlPages(event.detail ?? event.message).replace(
    /\s*\n\s*/gu,
    ": ",
  );
}

/** Why a turn has not started: the provider's last error, or how far it got (#3202). */
export function describePendingTurnStart(entry: {
  accepted: boolean;
  lastReason: string;
}): string {
  const trimmed = entry.lastReason.trim();
  if (trimmed !== "") {
    const suffix = /[.!?]$/u.test(trimmed) ? "" : ".";
    return `Its last error: ${trimmed}${suffix}`;
  }
  return entry.accepted
    ? "It accepted the turn, then sent nothing and gave no reason."
    : "It never acknowledged the turn request and gave no reason.";
}

export function resolveProviderProcessKey(
  providerId: string,
  bridgeLaunch: AgentRuntimeBridgeLaunch,
): string {
  return `${providerId}#bridge:${bridgeLaunchProcessKey(bridgeLaunch)}`;
}

export function requireRequestCommandPlan(
  providerId: string,
  commandType: AdapterCommand["type"],
  plan: ProviderCommandPlan,
): ProviderRequestCommandPlan {
  if (plan.kind === "request") {
    return plan;
  }
  throw new Error(
    `Adapter "${providerId}" returned no provider request for ${commandType}: ${plan.reason}`,
  );
}
