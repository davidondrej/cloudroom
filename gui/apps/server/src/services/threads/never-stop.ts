import { and, desc, eq, gt, lt, sql } from "drizzle-orm";
import {
  createQueuedThreadMessage,
  events,
  getAppSettings,
  getLatestStoredThreadEventOfTypes,
  getLatestThreadSequence,
  getPluginKvValue,
  getThread,
  getThreadExecutionOverride,
  type DbConnection,
  type DbQueryConnection,
} from "@cloudroom/db";
import {
  DIRECTOR_PLUGIN_ID,
  HARNESS_SWITCH_CONTINUE_TEXT,
  NEVER_STOP_DEFAULT_MODEL,
  neverStopBridgeSchema,
  providerRateLimitStateSchema,
  reasoningLevelSchema,
  THREAD_HARNESS_SWITCH_OPERATION,
  THREAD_MODEL_SELECTION_OPERATION,
  threadScope,
  type CallerExecutionInputSource,
  type NeverStopBridge,
  type PromptInput,
  type ReasoningLevel,
  type Thread,
} from "@cloudroom/domain";
import type { PluginTurnFailedEvent } from "@cloudroom/plugin-sdk";
import { ApiError } from "../../errors.js";
import type { LoggedPendingInteractionWorkSessionDeps } from "../../types.js";
import { cloudroom, isCloudThread } from "../cloudroom/commands.js";
import { binding } from "../cloudroom/store.js";
import { emitPluginTurnFailed } from "../plugins/plugin-thread-events.js";
import { queueChildThreadContinuedNotificationBestEffort } from "./child-thread-notifications.js";
import { firstMessageFailure } from "./first-message.js";
import { requestQueuedMessageDispatch } from "./queued-message-dispatch.js";
import { appendSystemErrorEvent, getLastExecutionOptions } from "./thread-events.js";
import { resolveExistingThreadPermissionMode } from "./thread-execution-plan.js";
import { switchThreadHarness } from "./thread-harness-switch.js";
import { buildTurnFailedEvent, loadFailedTurn } from "./turn-failed.js";
import { chosenStopSequence } from "./turn-retry.js";

export const NEVER_STOP_PROVIDER_ID = "cloudroom-agent";
export const NEVER_STOP_AUTO_RETURN_BUFFER_MS = 60_000;
/** Probe interval when a Cloud limit (e.g., weekly) provides no reset timestamp. */
export const NEVER_STOP_UNKNOWN_RESET_PROBE_MS = 6 * 60 * 60_000;
const FALLBACK_WAIT_MAX_MS = 6 * 60 * 60_000;
const AUTOMATIONS_PLUGIN_ID = "automations";
const BACKUP_LOGIN_PLUGIN_ID = "backup-login";

const EXCLUDED_PROVIDERS = new Set([NEVER_STOP_PROVIDER_ID, "uncensored"]);
const neverStopInFlight = new Set<string>();
const neverStopCancelled = new Set<string>();
const neverStopSkippedRequests = new Set<string>();

export type NeverStopDeclineReason =
  | "disabled"
  | "excluded-provider"
  | "excluded-origin"
  | "backup-login-enabled"
  | "machine-restarted"
  | "interrupted"
  | "not-rate-limit"
  | "not-plan-limit"
  | "already-bridged";

export type NeverStopDecision =
  | { kind: "decline"; reason: NeverStopDeclineReason }
  | {
      kind: "bridge";
      targetProvider: typeof NEVER_STOP_PROVIDER_ID;
      targetModel: string;
      resetsAtMs: number | null;
      limitLabel: string;
    };

export interface NeverStopPolicyInput {
  enabled: boolean;
  fallbackModel: string;
  providerId: string;
  originPluginId?: string | null;
  backupLoginEnabled?: boolean;
  failure: PluginTurnFailedEvent;
  alreadyBridgedInWindow: boolean;
  now: number;
  errorText?: string | null;
}

const decline = (reason: NeverStopDeclineReason): NeverStopDecision => ({
  kind: "decline",
  reason,
});

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function windowLimitLabel(label: string | null | undefined): string {
  if (!label) return "plan limit";
  if (/^(?:five-hour|5-hour|5 hours)/iu.test(label)) return "5-hour limit";
  if (/^weekly/iu.test(label)) return "weekly limit";
  if (/^daily/iu.test(label)) return "daily limit";
  return "plan limit";
}

function errorLimitLabel(text: string | null | undefined): string {
  const match = /\b(weekly|session|daily|monthly|5-hour|five-hour) limit\b/iu.exec(
    text ?? "",
  );
  if (!match?.[1]) return "plan limit";
  return match[1].toLowerCase() === "five-hour"
    ? "5-hour limit"
    : `${match[1].toLowerCase()} limit`;
}

/** Parses Core's "Resumes at HH:MM UTC" fallback when a Cloud limit carries no structured rate-limit state. */
export function parseUtcResumeMs(
  text: string | null | undefined,
  now: number,
): number | null {
  const match = /\bResumes at (\d{2}):(\d{2}) UTC\b/u.exec(text ?? "");
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return null;
  const candidate = new Date(now);
  candidate.setUTCHours(hours, minutes, 0, 0);
  if (candidate.getTime() <= now - 60_000) {
    candidate.setUTCDate(candidate.getUTCDate() + 1);
  }
  return candidate.getTime();
}

/** True when `backup-login` has automatic account switching enabled for `providerId`. */
export function isBackupLoginEnabledForProvider(
  db: DbConnection,
  providerId: string,
): boolean {
  const raw = getPluginKvValue(db, BACKUP_LOGIN_PLUGIN_ID, "config:v1");
  if (!raw) return false;
  const parsed = parseJson(raw) as {
    riskAccepted?: unknown;
    providers?: unknown;
  } | null;
  return (
    parsed?.riskAccepted === true &&
    Array.isArray(parsed.providers) &&
    parsed.providers.includes(providerId)
  );
}

/** Pure policy deciding whether a failed turn should automatically bridge onto Cloudroom Agent. */
export function decideNeverStopFailover(
  input: NeverStopPolicyInput,
): NeverStopDecision {
  if (!input.enabled) return decline("disabled");
  if (
    input.originPluginId === DIRECTOR_PLUGIN_ID ||
    input.originPluginId === AUTOMATIONS_PLUGIN_ID
  ) {
    return decline("excluded-origin");
  }
  if (EXCLUDED_PROVIDERS.has(input.providerId)) {
    return decline("excluded-provider");
  }
  if (input.backupLoginEnabled) return decline("backup-login-enabled");
  if (input.failure.turnStartedBeforeBoot) return decline("machine-restarted");
  if (input.failure.interruptionReason !== null) return decline("interrupted");
  if (input.failure.errorInfo?.category !== "rate-limit") {
    return decline("not-rate-limit");
  }

  const isCloudLimit =
    input.failure.errorInfo.providerCode === "cloud_plan_limit";
  const rateLimits = input.failure.rateLimits;
  const isLocalPlanLimit =
    rateLimits !== null &&
    rateLimits.status === "blocked" &&
    rateLimits.kind === "subscription-window";
  if (!isCloudLimit && !isLocalPlanLimit) return decline("not-plan-limit");
  if (input.alreadyBridgedInWindow) return decline("already-bridged");

  let resetsAtMs: number | null = null;
  let limitLabel = errorLimitLabel(input.errorText);
  if (rateLimits) {
    const blocked = rateLimits.windows.filter((w) => w.status === "blocked");
    const windows = blocked.length > 0 ? blocked : rateLimits.windows;
    for (const w of windows) {
      if (
        w.resetsAtMs !== null &&
        Number.isFinite(w.resetsAtMs) &&
        w.resetsAtMs > input.now &&
        (resetsAtMs === null || w.resetsAtMs > resetsAtMs)
      ) {
        resetsAtMs = w.resetsAtMs;
        const nextLabel = windowLimitLabel(w.label);
        if (nextLabel !== "plan limit") limitLabel = nextLabel;
      }
    }
  }
  if (resetsAtMs === null) {
    resetsAtMs = parseUtcResumeMs(input.errorText, input.now);
  }

  const targetModel =
    input.fallbackModel.trim() || NEVER_STOP_DEFAULT_MODEL;
  return {
    kind: "bridge",
    targetProvider: NEVER_STOP_PROVIDER_ID,
    targetModel,
    resetsAtMs,
    limitLabel,
  };
}

/** True while Never Stop is actively bridging `threadId`, so `provider-retry` skips scheduling a wait retry. */
export function isNeverStopInFlight(threadId: string): boolean {
  return neverStopInFlight.has(threadId);
}

/** The switch is over, so the app shows the thread's own status again (`shownStatus`). */
function endNeverStopBridge(
  deps: Pick<LoggedPendingInteractionWorkSessionDeps, "hub">,
  threadId: string,
): void {
  neverStopInFlight.delete(threadId);
  neverStopCancelled.delete(threadId);
  deps.hub.notifyThread(threadId, ["status-changed"]);
}

/** Cancels any in-flight Never Stop bridge when the user explicitly presses Stop. */
export function cancelNeverStopBridge(threadId: string): void {
  if (neverStopInFlight.has(threadId)) neverStopCancelled.add(threadId);
}

/**
 * Active Never Stop bridge for `thread`, derived from its latest harness/model operation events.
 * Clears automatically if the user switched agents or manually picked another model outside the popover.
 */
export function getActiveNeverStopBridge(
  db: DbQueryConnection,
  thread: Pick<Thread, "id" | "providerId">,
): NeverStopBridge | null {
  if (thread.providerId !== NEVER_STOP_PROVIDER_ID) return null;
  const rows = db
    .select({ data: events.data })
    .from(events)
    .where(
      and(
        eq(events.threadId, thread.id),
        eq(events.type, "system/operation"),
        sql`json_extract(${events.data}, '$.status') = 'completed'`,
        sql`json_extract(${events.data}, '$.operation') IN (${THREAD_HARNESS_SWITCH_OPERATION}, ${THREAD_MODEL_SELECTION_OPERATION})`,
      ),
    )
    .orderBy(desc(events.sequence))
    .limit(20)
    .all();

  let swappedModel: string | null = null;
  for (const row of rows) {
    const parsed = parseJson(row.data) as {
      operation?: unknown;
      metadata?: Record<string, unknown>;
    } | null;
    if (!parsed) continue;
    if (parsed.operation === THREAD_MODEL_SELECTION_OPERATION) {
      if (parsed.metadata?.neverStopKeepBridge === true) {
        if (swappedModel === null && typeof parsed.metadata.model === "string") {
          swappedModel = parsed.metadata.model;
        }
        continue;
      }
      // A manual composer model pick ends the active bridge so auto-return never overrides it.
      return null;
    }
    if (parsed.operation === THREAD_HARNESS_SWITCH_OPERATION) {
      const bridge = neverStopBridgeSchema.safeParse(
        parsed.metadata?.neverStop,
      ).data;
      if (
        bridge &&
        bridge.kind === "bridge" &&
        !bridge.firstFailure &&
        bridge.toProvider === thread.providerId
      ) {
        return swappedModel ? { ...bridge, toModel: swappedModel } : bridge;
      }
      return null;
    }
  }
  return null;
}

/** Loop guard: true if the thread just auto-returned and hit the limit again before completing any turn. */
function hitLimitImmediatelyAfterReturn(
  db: DbQueryConnection,
  threadId: string,
  failedRequestSequence: number | null,
): boolean {
  const lastSwitch = db
    .select({ sequence: events.sequence, data: events.data })
    .from(events)
    .where(
      and(
        eq(events.threadId, threadId),
        eq(events.type, "system/operation"),
        sql`json_extract(${events.data}, '$.operation') = ${THREAD_HARNESS_SWITCH_OPERATION}`,
        sql`json_extract(${events.data}, '$.status') = 'completed'`,
        ...(failedRequestSequence !== null
          ? [lt(events.sequence, failedRequestSequence)]
          : []),
      ),
    )
    .orderBy(desc(events.sequence))
    .limit(1)
    .get();
  if (!lastSwitch) return false;
  const parsed = parseJson(lastSwitch.data) as {
    metadata?: Record<string, unknown>;
  } | null;
  const bridge = neverStopBridgeSchema.safeParse(
    parsed?.metadata?.neverStop,
  ).data;
  if (!bridge || bridge.kind !== "return") return false;

  const completedAfterReturn = db
    .select({ sequence: events.sequence })
    .from(events)
    .where(
      and(
        eq(events.threadId, threadId),
        eq(events.type, "turn/completed"),
        gt(events.sequence, lastSwitch.sequence),
        ...(failedRequestSequence !== null
          ? [lt(events.sequence, failedRequestSequence)]
          : []),
      ),
    )
    .limit(1)
    .get();
  return completedAfterReturn === undefined;
}

/** Resolves the thread's current model and reasoning before bridging, so auto-return restores them cleanly. */
export function resolveCurrentAgentSnapshot(
  deps: Pick<LoggedPendingInteractionWorkSessionDeps, "db" | "providerRegistry">,
  thread: Thread,
): { model: string | null; reasoningLevel: ReasoningLevel | null } {
  if (isCloudThread(thread)) {
    const saved = binding(deps.db, thread.id);
    const failed = loadFailedTurn(deps.db, thread.id);
    const reasoning =
      reasoningLevelSchema.safeParse(
        saved?.reasoning ?? failed?.request.execution.reasoningLevel,
      ).data ?? null;
    return {
      model: saved?.model ?? failed?.request.execution.model ?? null,
      reasoningLevel: reasoning,
    };
  }
  const override = getThreadExecutionOverride(deps.db, thread.id);
  const last = getLastExecutionOptions(deps, thread.id);
  const failed = loadFailedTurn(deps.db, thread.id);
  const reasoning =
    override?.reasoningLevelOverride ??
    last?.reasoningLevel ??
    failed?.request.execution.reasoningLevel ??
    null;
  return {
    model:
      override?.modelOverride ??
      last?.model ??
      failed?.request.execution.model ??
      null,
    reasoningLevel: reasoning,
  };
}

/** Builds complete bridge metadata for a client-initiated opt-in bridge (Design 1 inline toggle). */
export function buildManualNeverStopBridge(
  deps: Pick<LoggedPendingInteractionWorkSessionDeps, "db" | "providerRegistry">,
  thread: Thread,
  args: {
    toProvider: string;
    toModel: string;
    auto?: boolean | undefined;
    resetsAtMs?: number | null | undefined;
    limitLabel?: string | null | undefined;
  },
): NeverStopBridge {
  const snapshot = resolveCurrentAgentSnapshot(deps, thread);
  return {
    kind: "bridge",
    auto: args.auto === true,
    fromProvider: thread.providerId,
    fromModel: snapshot.model,
    fromReasoning: snapshot.reasoningLevel,
    toProvider: args.toProvider,
    toModel: args.toModel,
    resetsAtMs: args.resetsAtMs ?? null,
    limitLabel: args.limitLabel ?? null,
    bridgedAt: Date.now(),
  };
}

function readFailureErrorText(
  db: DbConnection,
  threadId: string,
  afterSequence: number,
): string | null {
  const row = getLatestStoredThreadEventOfTypes(db, {
    threadId,
    types: ["system/error", "provider/error"],
    afterSequence,
  });
  if (!row) return null;
  const parsed = parseJson(row.data) as {
    detail?: unknown;
    message?: unknown;
  } | null;
  const detail = typeof parsed?.detail === "string" ? parsed.detail : null;
  const message = typeof parsed?.message === "string" ? parsed.message : null;
  return detail || message || null;
}

function markSkippedRequest(key: string): void {
  neverStopSkippedRequests.add(key);
  if (neverStopSkippedRequests.size > 500) {
    const oldest = neverStopSkippedRequests.values().next().value;
    if (oldest) neverStopSkippedRequests.delete(oldest);
  }
}

/** Queues a timed continuation on the restored original agent so the thread resumes at reset instead of stranding. */
function queueTimedResetResume(
  deps: LoggedPendingInteractionWorkSessionDeps,
  thread: Thread,
  bridge: NeverStopBridge,
): void {
  const now = Date.now();
  if (
    isCloudThread(thread) ||
    !bridge.fromModel ||
    bridge.resetsAtMs === null ||
    !Number.isFinite(bridge.resetsAtMs) ||
    bridge.resetsAtMs <= now - NEVER_STOP_AUTO_RETURN_BUFFER_MS ||
    bridge.resetsAtMs - now > FALLBACK_WAIT_MAX_MS
  ) {
    return;
  }
  const sendAt = Math.max(bridge.resetsAtMs, now) + NEVER_STOP_AUTO_RETURN_BUFFER_MS;
  const permissionMode = resolveExistingThreadPermissionMode(deps, thread.id, {
    providerId: thread.providerId,
  });
  createQueuedThreadMessage(deps.db, deps.hub, {
    threadId: thread.id,
    content: [
      {
        type: "text",
        text: HARNESS_SWITCH_CONTINUE_TEXT,
        mentions: [],
        visibility: "agent-only",
      },
    ],
    senderThreadId: null,
    model: bridge.fromModel,
    reasoningLevel: bridge.fromReasoning ?? "high",
    permissionMode,
    serviceTier: "default",
    waitingOn: { kind: "time" },
    sendAt,
    payload: { kind: "inline" },
    systemNotice: null,
  });
  requestQueuedMessageDispatch(deps, {
    kind: "thread-ready",
    threadId: thread.id,
  });
}

/**
 * Shared failure recovery: if a bridge fails, its start is refused, or Cloudroom runs out of credits mid-bridge,
 * clear the in-flight state, restore the original agent if needed, and fall back to the normal wait retry.
 */
async function recoverFromBridgeFailure(
  deps: LoggedPendingInteractionWorkSessionDeps,
  args: {
    threadId: string;
    bridge: NeverStopBridge;
    requestKey: string | null;
    reason: string;
    error?: unknown;
  },
): Promise<void> {
  if (args.requestKey) markSkippedRequest(args.requestKey);
  endNeverStopBridge(deps, args.threadId);
  deps.logger.warn(
    { err: args.error, threadId: args.threadId, reason: args.reason },
    "Never Stop bridge unavailable; falling back to normal retry",
  );

  const current = getThread(deps.db, args.threadId);
  if (!current || current.archivedAt !== null || current.deletedAt !== null) {
    return;
  }

  const { firstFailure } = args.bridge;
  // Still on the original limited agent: re-emit turn.failed so provider-retry schedules its standard wait retry.
  if (current.providerId === args.bridge.fromProvider && current.status === "error") {
    // Core retries Cloud turns itself, except after a plan limit.
    if (!firstFailure || !isCloudThread(current)) emitPluginTurnFailed(args.threadId);
    return;
  }

  // Already switched onto Cloudroom Agent: switch back cleanly and schedule a timed resume at reset.
  if (
    current.providerId === NEVER_STOP_PROVIDER_ID &&
    args.bridge.fromModel &&
    current.status !== "active" &&
    current.status !== "starting"
  ) {
    // A first message stays with its new agent. A resend that never became a turn left no error to show.
    if (firstFailure) {
      const last = loadFailedTurn(deps.db, args.threadId)?.request.requestId;
      if (args.requestKey === `${args.threadId}:${last}`) {
        appendSystemErrorEvent(deps, {
          threadId: args.threadId,
          environmentId: current.environmentId,
          code: "first_message_fallback_failed",
          message: "DeepSeek couldn't start either",
          detail: args.reason,
          scope: threadScope(),
        });
      }
      return;
    }
    try {
      await switchThreadHarness(
        deps,
        args.threadId,
        {
          providerId: args.bridge.fromProvider,
          model: args.bridge.fromModel,
          ...(args.bridge.fromReasoning !== null
            ? { reasoningLevel: args.bridge.fromReasoning }
            : {}),
        },
        { resend: false },
      );
      const restored = getThread(deps.db, args.threadId);
      if (restored) queueTimedResetResume(deps, restored, args.bridge);
    } catch (restoreError) {
      deps.logger.warn(
        { err: restoreError, threadId: args.threadId },
        "Never Stop could not restore original agent after failure",
      );
    }
  }
}

/**
 * Triggered synchronously when a turn fails. Decides synchronously before any `await` whether Never Stop
 * owns this plan limit so `provider-retry` never schedules a competing wait retry, then runs the fenced handoff.
 */
export function handleNeverStopTurnFailed(
  deps: LoggedPendingInteractionWorkSessionDeps,
  threadId: string,
): void {
  if (neverStopInFlight.has(threadId)) return;
  const thread = getThread(deps.db, threadId);
  if (
    !thread ||
    // Cloud also shows a failed turn's error on an idle thread.
    (thread.status !== "error" && !(isCloudThread(thread) && thread.status === "idle")) ||
    thread.archivedAt !== null ||
    thread.deletedAt !== null
  ) {
    return;
  }
  const failure = buildTurnFailedEvent(deps.db, threadId);
  if (!failure) return;

  // Out of credits on an actively bridged Cloudroom Agent turn: restore original agent and wait for its reset.
  if (
    thread.providerId === NEVER_STOP_PROVIDER_ID &&
    (failure.errorInfo?.category === "billing" ||
      failure.errorInfo?.category === "budget-exceeded")
  ) {
    const activeBridge = getActiveNeverStopBridge(deps.db, thread);
    if (activeBridge && activeBridge.fromModel) {
      neverStopInFlight.add(threadId);
      void recoverFromBridgeFailure(deps, {
        threadId,
        bridge: activeBridge,
        requestKey: null,
        reason: "cloudroom-credits-exhausted",
      });
    }
    return;
  }

  const requestKey = `${threadId}:${failure.requestId}`;
  if (neverStopSkippedRequests.has(requestKey)) return;

  const settings = getAppSettings(deps.db);
  const failed = loadFailedTurn(deps.db, threadId);
  const failedSequence = failed?.requestSequence ?? null;
  const errorText = readFailureErrorText(deps.db, threadId, failedSequence ?? 0);
  const backupLoginEnabled = isBackupLoginEnabledForProvider(
    deps.db,
    thread.providerId,
  );
  const limit = decideNeverStopFailover({
    enabled: settings.neverStopEnabled && thread.status === "error",
    fallbackModel: settings.neverStopModel,
    providerId: thread.providerId,
    originPluginId: thread.originPluginId,
    backupLoginEnabled,
    failure,
    alreadyBridgedInWindow: hitLimitImmediatelyAfterReturn(
      deps.db,
      threadId,
      failedSequence,
    ),
    now: Date.now(),
    errorText,
  });
  // The first message to every agent gets an answer, whatever stopped the agent.
  const firstFailure =
    limit.kind !== "bridge" &&
    settings.firstMessageFallback &&
    failed !== null &&
    (chosenStopSequence(threadId) ?? 0) < failed.requestSequence &&
    !EXCLUDED_PROVIDERS.has(thread.providerId) &&
    !settings.hiddenProviderIds.includes(NEVER_STOP_PROVIDER_ID) &&
    !(backupLoginEnabled && failure.errorInfo?.category === "rate-limit")
      ? firstMessageFailure(deps.db, thread, failed, failure)
      : null;
  if (limit.kind !== "bridge" && !firstFailure) return;
  const decision =
    limit.kind === "bridge"
      ? limit
      : {
          targetProvider: NEVER_STOP_PROVIDER_ID,
          targetModel: NEVER_STOP_DEFAULT_MODEL,
          resetsAtMs: null,
          limitLabel: null,
        };

  // Verify Local Cloudroom Agent readiness synchronously before claiming the failure from provider-retry.
  if (!isCloudThread(thread)) {
    const provider = deps.providerRegistry.get(decision.targetProvider);
    if (!provider) return;
    try {
      const permissionMode = resolveExistingThreadPermissionMode(
        deps,
        thread.id,
        { providerId: decision.targetProvider },
      );
      provider.deriveProviderOptions({
        threadId: thread.id,
        projectId: thread.projectId,
        model: decision.targetModel,
        permissionMode,
      });
    } catch {
      return;
    }
  }

  const snapshot = resolveCurrentAgentSnapshot(deps, thread);
  const bridge: NeverStopBridge = {
    kind: "bridge",
    auto: true,
    fromProvider: thread.providerId,
    fromModel: snapshot.model,
    fromReasoning: snapshot.reasoningLevel,
    toProvider: decision.targetProvider,
    toModel: decision.targetModel,
    resetsAtMs: decision.resetsAtMs,
    limitLabel: decision.limitLabel,
    ...(firstFailure ? { firstFailure } : {}),
    bridgedAt: Date.now(),
  };

  neverStopCancelled.delete(threadId);
  neverStopInFlight.add(threadId);
  deps.hub.notifyThread(threadId, ["status-changed"]);
  const originalProviderId = thread.providerId;
  const stopSeqAtStart = chosenStopSequence(threadId);
  const stoppedSince = () => {
    if (neverStopCancelled.has(threadId)) return true;
    const seq = chosenStopSequence(threadId);
    return (
      seq !== null &&
      seq !== stopSeqAtStart &&
      (failedSequence === null || seq >= failedSequence)
    );
  };

  const bridgeNow = () =>
    switchThreadHarness(
      deps,
      threadId,
      { providerId: decision.targetProvider, model: decision.targetModel },
      {
        resend: true,
        neverStop: bridge,
        isCancelled: stoppedSince,
        beforeSwitch: (current) => {
          if (
            stoppedSince() ||
            current.status !== thread.status ||
            current.providerId !== originalProviderId ||
            (failedSequence !== null &&
              loadFailedTurn(deps.db, threadId)?.requestSequence !== failedSequence)
          ) {
            throw new ApiError(
              409,
              "never_stop_stale",
              "Thread moved on before Never Stop could bridge it.",
            );
          }
        },
      },
    );
  const switched = firstFailure
    ? cloudroom(deps)
        .sandboxes.firstMessageFallback()
        .then((allowed) => {
          if (!allowed) throw new Error("The website is out of reach or said no");
          return bridgeNow();
        })
    : bridgeNow();
  void switched
    .then(async (result) => {
      if (stoppedSince()) {
        endNeverStopBridge(deps, threadId);
        return;
      }
      if (result?.delivery === "failed") {
        await recoverFromBridgeFailure(deps, {
          threadId,
          bridge,
          requestKey,
          reason: `resend-failed: ${result.error}`,
        });
        return;
      }
      endNeverStopBridge(deps, threadId);
      const updated = getThread(deps.db, threadId);
      if (updated && updated.parentThreadId !== null) {
        queueChildThreadContinuedNotificationBestEffort(
          deps,
          updated,
          getLatestThreadSequence(deps.db, { threadId }),
        );
      }
    })
    .catch(async (error: unknown) => {
      if (
        stoppedSince() ||
        (error instanceof ApiError && error.body.code === "never_stop_stale")
      ) {
        endNeverStopBridge(deps, threadId);
        return;
      }
      await recoverFromBridgeFailure(deps, {
        threadId,
        bridge,
        requestKey,
        reason: "switch-failed",
        error,
      });
    });
}

function hasVisibleUserContent(input: readonly PromptInput[]): boolean {
  return input.some(
    (block) => block.type !== "text" || block.visibility !== "agent-only",
  );
}

/** True when a bridged thread's original plan limit has reset (or hit the 6h unknown-reset probe) and is ready for auto-return. */
export function shouldAutoReturnBridge(
  db: DbQueryConnection,
  threadId: string,
  bridge: NeverStopBridge,
  now: number,
): boolean {
  if (
    bridge.resetsAtMs !== null &&
    now >= bridge.resetsAtMs + NEVER_STOP_AUTO_RETURN_BUFFER_MS
  ) {
    return true;
  }
  if (
    bridge.resetsAtMs === null &&
    now - bridge.bridgedAt >= NEVER_STOP_UNKNOWN_RESET_PROBE_MS
  ) {
    return true;
  }
  const latest = db
    .select({ createdAt: events.createdAt, data: events.data })
    .from(events)
    .where(
      and(
        eq(events.threadId, threadId),
        eq(events.type, "provider/rateLimits/updated"),
        sql`json_extract(${events.data}, '$.rateLimits.providerId') = ${bridge.fromProvider}`,
      ),
    )
    .orderBy(desc(events.sequence))
    .limit(1)
    .get();
  if (!latest || latest.createdAt <= bridge.bridgedAt) return false;
  const parsed = parseJson(latest.data) as { rateLimits?: unknown } | null;
  const limits = providerRateLimitStateSchema.safeParse(
    parsed?.rateLimits,
  ).data;
  return limits !== undefined && limits.status !== "blocked";
}

interface ReturnablePayload {
  input: readonly PromptInput[];
  model?: string | undefined;
  reasoningLevel?: ReasoningLevel | undefined;
  executionInputSources?:
    | {
        model?: CallerExecutionInputSource | undefined;
        reasoningLevel?: CallerExecutionInputSource | undefined;
      }
    | undefined;
}

/**
 * Auto-returns a bridged thread back to its original agent on the next idle turn boundary once the limit resets.
 * Drops the stale Cloudroom Agent model/reasoning from the outgoing payload unless the user explicitly picked a model.
 * Never interrupts a running turn and never blocks sending if the return switch fails.
 */
export async function maybeReturnNeverStopBridge<P extends ReturnablePayload>(
  deps: LoggedPendingInteractionWorkSessionDeps,
  thread: Thread,
  payload: P,
): Promise<{ thread: Thread; payload: P; returned: boolean }> {
  if (thread.providerId !== NEVER_STOP_PROVIDER_ID) {
    return { thread, payload, returned: false };
  }
  if (thread.status === "active" || thread.status === "starting") {
    return { thread, payload, returned: false };
  }
  if (
    payload.executionInputSources?.model === "explicit" ||
    !hasVisibleUserContent(payload.input)
  ) {
    return { thread, payload, returned: false };
  }
  const settings = getAppSettings(deps.db);
  if (!settings.neverStopAutoReturn) {
    return { thread, payload, returned: false };
  }
  const bridge = getActiveNeverStopBridge(deps.db, thread);
  if (!bridge || !bridge.fromModel) {
    return { thread, payload, returned: false };
  }
  // A manual "Continue with DeepSeek" click while Never Stop is off stays on DeepSeek.
  if (!bridge.auto && !settings.neverStopEnabled) {
    return { thread, payload, returned: false };
  }
  if (!shouldAutoReturnBridge(deps.db, thread.id, bridge, Date.now())) {
    return { thread, payload, returned: false };
  }

  try {
    await switchThreadHarness(
      deps,
      thread.id,
      {
        providerId: bridge.fromProvider,
        model: bridge.fromModel,
        ...(bridge.fromReasoning !== null
          ? { reasoningLevel: bridge.fromReasoning }
          : {}),
      },
      {
        resend: false,
        neverStop: {
          kind: "return",
          auto: true,
          fromProvider: bridge.toProvider,
          fromModel: bridge.toModel,
          fromReasoning: null,
          toProvider: bridge.fromProvider,
          toModel: bridge.fromModel,
          resetsAtMs: bridge.resetsAtMs,
          limitLabel: bridge.limitLabel,
          bridgedAt: Date.now(),
        },
      },
    );
    const updatedThread = getThread(deps.db, thread.id) ?? thread;
    const {
      model: _staleModel,
      reasoningLevel: _staleReasoning,
      executionInputSources,
      ...rest
    } = payload;
    const cleanedSources = executionInputSources
      ? Object.fromEntries(
          Object.entries(executionInputSources).filter(
            ([key]) => key !== "model" && key !== "reasoningLevel",
          ),
        )
      : undefined;
    return {
      thread: updatedThread,
      payload: {
        ...rest,
        ...(cleanedSources && Object.keys(cleanedSources).length > 0
          ? { executionInputSources: cleanedSources }
          : {}),
      } as P,
      returned: true,
    };
  } catch (error) {
    deps.logger.warn(
      { err: error, threadId: thread.id, fromProvider: bridge.fromProvider },
      "Never Stop auto-return failed; continuing on Cloudroom Agent",
    );
    return { thread, payload, returned: false };
  }
}
