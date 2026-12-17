import { commandGuardBlockReason } from "@cloudroom/plugin-sdk/internal/command-guard";
import {
  type ProviderErrorCategory,
  type ProviderErrorInfo,
  type ProviderRateLimitState,
  type ProviderRateLimitStatus,
  type ProviderRateLimitWindow,
  providerRawEventSchema,
  type DeltaItemShape,
  type DeltaPresentation,
  type ProviderRawEvent,
  type ThreadDelta,
  type ThreadEventItemStatus,
  type ThreadEventTurnStatus,
  type JsonRpcMessage,
  type ProviderRuntimeEvent,
  experimental_COMPACTION_PRESENTATION as COMPACTION_PRESENTATION,
  experimental_REASONING_PRESENTATION as REASONING_PRESENTATION,
  experimental_toolPresentation as toolPresentation,
  experimental_webFetchPresentation as webFetchPresentation,
  experimental_webSearchPresentation as webSearchPresentation,
  experimental_presentationTitle as presentationTitle,
  getRecordProperty,
  getStringProperty,
  isRecord,
} from "@cloudroom/plugin-sdk/provider-bridge";
import {
  codexBridgeEnvelopeSchema,
  codexHandledEventSchema,
  codexHandledThreadItemSchema,
  isHandledCodexMethod,
  knownCodexErrorInfoSchema,
  type CodexDynamicToolCallContentItem,
  type CodexErrorInfo,
  type CodexHandledEvent,
  type CodexHandledThreadItem,
  type CodexItemStatus,
  type CodexRateLimitSnapshot,
  type CodexRateLimitSnapshotUpdate,
  type CodexTurnStatus,
  type KnownCodexErrorInfo,
} from "./schemas.js";
import {
  AGENT_MESSAGE_PRESENTATION,
  PLAN_PRESENTATION,
  collabAgentPresentation,
  commandPresentation,
  fileChangePresentation,
  imageGenerationPresentation,
  imageViewPresentation,
  mcpToolPresentation,
  planStepsPresentation,
  sleepPresentation,
} from "./presentation.js";
import {
  CODEX_GOAL_EXTENSION_KIND,
  type CodexGoalState,
} from "./extension-kinds.js";
import { codexVisibilityMetadata } from "./visibility.js";
import { z } from "zod";

function assertNever(value: never): never {
  throw new Error(`Unexpected value: ${String(value)}`);
}

export interface CodexInjectedTool {
  name: string;
  presentation?: DeltaPresentation;
}

interface CodexRetryErrorContext {
  errorInfo: CodexErrorInfo;
  failureText: string;
}

interface CodexShownTerminalError {
  turnId: string | undefined;
  message: string;
  fromTurn: boolean;
}

interface CodexEventTranslationState {
  rateLimitsByLimitId: Map<string, CodexRateLimitSnapshot>;
  /** Codex sent account/rateLimits/updated; a later startup read is stale. */
  codexSentRateLimits: boolean;
  injectedToolsByName: Map<string, CodexInjectedTool>;
  retryErrorsByTurnKey: Map<string, CodexRetryErrorContext>;
  lastTerminalErrorByThreadId: Map<string, CodexShownTerminalError>;
  windowsSandboxWarned: boolean;
}

export function createCodexEventTranslationState(): CodexEventTranslationState {
  return {
    rateLimitsByLimitId: new Map(),
    codexSentRateLimits: false,
    injectedToolsByName: new Map(),
    retryErrorsByTurnKey: new Map(),
    lastTerminalErrorByThreadId: new Map(),
    windowsSandboxWarned: false,
  };
}

export function setCodexInjectedTools(
  state: CodexEventTranslationState,
  tools: readonly CodexInjectedTool[],
): void {
  state.injectedToolsByName = new Map(tools.map((tool) => [tool.name, tool]));
}

function clampRateLimitPercent(value: number): number {
  return Math.min(100, Math.max(0, value));
}

function codexWindowStatus(usedPercent: number): ProviderRateLimitStatus {
  if (usedPercent >= 100) return "blocked";
  if (usedPercent >= 90) return "warning";
  return "allowed";
}

function normalizeCodexRateLimitWindow(
  key: "primary" | "secondary",
  window: CodexRateLimitSnapshot["primary"],
): ProviderRateLimitWindow | null {
  if (!window) return null;
  const usedPercent = clampRateLimitPercent(window.usedPercent);
  const label =
    window.windowDurationMins === 10_080
      ? "Weekly limit"
      : window.windowDurationMins === 300
        ? "Current session"
        : key === "primary"
          ? "Current session"
          : "Weekly limit";
  return {
    providerKey: key,
    label,
    status: codexWindowStatus(usedPercent),
    resetsAtMs: window.resetsAt === null ? null : window.resetsAt * 1_000,
  };
}

function codexReachedReasonIsActive(
  snapshot: CodexRateLimitSnapshot,
  reachedReason: string,
): boolean {
  if (reachedReason === "rate_limit_reached") {
    return [snapshot.primary, snapshot.secondary].some(
      (window) => window !== null && window.usedPercent >= 100,
    );
  }
  if (reachedReason.includes("credits_depleted")) {
    return (
      snapshot.credits !== null &&
      !snapshot.credits.unlimited &&
      !snapshot.credits.hasCredits
    );
  }
  if (reachedReason.includes("usage_limit_reached")) {
    return (
      snapshot.individualLimit !== null &&
      snapshot.individualLimit.remainingPercent <= 0
    );
  }
  return false;
}

function mergeCodexRateLimitSnapshot(
  previous: CodexRateLimitSnapshot | null,
  update: CodexRateLimitSnapshotUpdate,
  limitId: string,
): CodexRateLimitSnapshot {
  const merged: CodexRateLimitSnapshot = {
    limitId,
    limitName: update.limitName ?? previous?.limitName ?? null,
    primary: update.primary ?? previous?.primary ?? null,
    secondary: update.secondary ?? previous?.secondary ?? null,
    credits: update.credits ?? previous?.credits ?? null,
    individualLimit:
      update.individualLimit ?? previous?.individualLimit ?? null,
    spendControlReached: update.spendControlReached ?? null,
    planType: update.planType ?? previous?.planType ?? null,
    rateLimitReachedType: update.rateLimitReachedType ?? null,
  };
  if (
    merged.rateLimitReachedType === null &&
    previous?.rateLimitReachedType !== null &&
    previous?.rateLimitReachedType !== undefined &&
    codexReachedReasonIsActive(merged, previous.rateLimitReachedType)
  ) {
    merged.rateLimitReachedType = previous.rateLimitReachedType;
  }
  return merged;
}

export function applyCodexRateLimitUpdate(
  state: CodexEventTranslationState,
  update: CodexRateLimitSnapshotUpdate,
): CodexRateLimitSnapshot {
  const limitId = update.limitId ?? "codex";
  const rateLimits = mergeCodexRateLimitSnapshot(
    state.rateLimitsByLimitId.get(limitId) ?? null,
    update,
    limitId,
  );
  state.rateLimitsByLimitId.set(limitId, rateLimits);
  return rateLimits;
}

function normalizeCodexRateLimitSnapshot(
  snapshot: CodexRateLimitSnapshot,
): ProviderRateLimitState {
  const windows = [
    normalizeCodexRateLimitWindow("primary", snapshot.primary),
    normalizeCodexRateLimitWindow("secondary", snapshot.secondary),
  ].filter((window): window is ProviderRateLimitWindow => window !== null);

  if (snapshot.individualLimit) {
    const usedPercent = clampRateLimitPercent(
      100 - snapshot.individualLimit.remainingPercent,
    );
    windows.push({
      providerKey: "individual-limit",
      label: "Spend control",
      status: codexWindowStatus(usedPercent),
      resetsAtMs: snapshot.individualLimit.resetsAt * 1_000,
    });
  }

  const reachedReason = snapshot.rateLimitReachedType;
  const isIndividualLimitBlocked =
    snapshot.individualLimit !== null &&
    snapshot.individualLimit.remainingPercent <= 0;
  const kind =
    reachedReason === "rate_limit_reached"
      ? "subscription-window"
      : reachedReason?.includes("credits_depleted")
        ? "credits"
        : reachedReason?.includes("usage_limit_reached")
          ? "spend-control"
          : reachedReason !== null
            ? "unknown"
            : isIndividualLimitBlocked
              ? "spend-control"
              : snapshot.primary !== null || snapshot.secondary !== null
                ? "subscription-window"
                : snapshot.individualLimit !== null
                  ? "spend-control"
                  : "unknown";
  const status =
    reachedReason !== null
      ? "blocked"
      : windows.some((window) => window.status === "blocked")
        ? "blocked"
        : windows.some((window) => window.status === "warning")
          ? "warning"
          : windows.length > 0 || snapshot.credits?.hasCredits === true
            ? "allowed"
            : "unknown";
  const isSpendControlBlocked = snapshot.spendControlReached === true;

  return {
    providerId: "codex",
    status: isSpendControlBlocked ? "blocked" : status,
    kind: isSpendControlBlocked ? "spend-control" : kind,
    windows,
    reachedReason,
    overageStatus: null,
    overageReason: null,
  };
}

function rateLimitStatusRank(status: ProviderRateLimitStatus): number {
  switch (status) {
    case "blocked":
      return 3;
    case "warning":
      return 2;
    case "allowed":
      return 1;
    case "unknown":
      return 0;
    default:
      return assertNever(status);
  }
}

type CodexRateLimitCandidate = {
  explicitlyBlocked: boolean;
  limitId: string;
  nonResettableBlock: boolean;
  rateLimits: ProviderRateLimitState;
};

/** The usual rate-limit event for the current state, worst bucket first. */
export function codexRateLimitsDelta(
  state: CodexEventTranslationState,
): ThreadDelta[] {
  let worst: ProviderRateLimitState | undefined;
  for (const limitId of state.rateLimitsByLimitId.keys()) {
    const rateLimits = normalizeCodexRateLimits(state, limitId);
    if (
      worst === undefined ||
      rateLimitStatusRank(rateLimits.status) > rateLimitStatusRank(worst.status)
    ) {
      worst = rateLimits;
    }
  }
  return worst === undefined
    ? []
    : [{ kind: "provider.rateLimits", rateLimits: worst }];
}

function normalizeCodexRateLimits(
  state: CodexEventTranslationState,
  preferredLimitId: string,
): ProviderRateLimitState {
  const candidates: CodexRateLimitCandidate[] = [];
  for (const limitId of new Set(["codex", preferredLimitId])) {
    const snapshot = state.rateLimitsByLimitId.get(limitId);
    if (snapshot === undefined) continue;
    const rateLimits = normalizeCodexRateLimitSnapshot(snapshot);
    candidates.push({
      explicitlyBlocked:
        snapshot.rateLimitReachedType !== null ||
        snapshot.spendControlReached === true,
      limitId,
      nonResettableBlock:
        rateLimits.status === "blocked" &&
        rateLimits.kind !== "subscription-window",
      rateLimits,
    });
  }
  let selected: CodexRateLimitCandidate | undefined;
  for (const candidate of candidates) {
    const { explicitlyBlocked, limitId, rateLimits } = candidate;
    const selectedExplicitlyBlocked = selected?.explicitlyBlocked ?? false;
    if (
      selected === undefined ||
      rateLimitStatusRank(rateLimits.status) >
        rateLimitStatusRank(selected.rateLimits.status) ||
      (rateLimits.status === selected.rateLimits.status &&
        candidate.nonResettableBlock &&
        !selected.nonResettableBlock) ||
      (rateLimits.status === selected.rateLimits.status &&
        candidate.nonResettableBlock === selected.nonResettableBlock &&
        explicitlyBlocked &&
        !selectedExplicitlyBlocked) ||
      (rateLimits.status === selected.rateLimits.status &&
        candidate.nonResettableBlock === selected.nonResettableBlock &&
        explicitlyBlocked === selectedExplicitlyBlocked &&
        limitId === preferredLimitId)
    ) {
      selected = candidate;
    }
  }
  if (selected === undefined) {
    throw new Error("Expected at least one Codex rate-limit snapshot");
  }
  const windows = candidates.flatMap((candidate) =>
    candidate === selected
      ? candidate.rateLimits.windows
      : candidate.rateLimits.status === "blocked"
        ? candidate.rateLimits.windows.filter(
            (window) => window.status === "blocked",
          )
        : [],
  );
  return windows.length === selected.rateLimits.windows.length
    ? selected.rateLimits
    : { ...selected.rateLimits, windows };
}

type CodexErrorEvent = Extract<CodexHandledEvent, { method: "error" }>;
type CodexErrorParams = CodexErrorEvent["params"];

type CodexItemTranslationResult =
  | {
      kind: "translated";
      shape: DeltaItemShape;
      presentation: DeltaPresentation;
      status: ThreadEventItemStatus;
      approvalDenied: boolean;
    }
  | { kind: "ignored" }
  | { kind: "unhandled" };

function getCodexErrorProviderCode(errorInfo: KnownCodexErrorInfo): string {
  if (typeof errorInfo === "string") {
    return errorInfo;
  }
  if ("httpConnectionFailed" in errorInfo) {
    return "httpConnectionFailed";
  }
  if ("responseStreamConnectionFailed" in errorInfo) {
    return "responseStreamConnectionFailed";
  }
  if ("responseStreamDisconnected" in errorInfo) {
    return "responseStreamDisconnected";
  }
  if ("responseTooManyFailedAttempts" in errorInfo) {
    return "responseTooManyFailedAttempts";
  }
  if ("activeTurnNotSteerable" in errorInfo) {
    return "activeTurnNotSteerable";
  }
  return assertNever(errorInfo);
}

function getCodexErrorHttpStatusCode(
  errorInfo: KnownCodexErrorInfo,
): number | null {
  if (typeof errorInfo === "string") {
    return null;
  }
  if ("httpConnectionFailed" in errorInfo) {
    return errorInfo.httpConnectionFailed.httpStatusCode;
  }
  if ("responseStreamConnectionFailed" in errorInfo) {
    return errorInfo.responseStreamConnectionFailed.httpStatusCode;
  }
  if ("responseStreamDisconnected" in errorInfo) {
    return errorInfo.responseStreamDisconnected.httpStatusCode;
  }
  if ("responseTooManyFailedAttempts" in errorInfo) {
    return errorInfo.responseTooManyFailedAttempts.httpStatusCode;
  }
  if ("activeTurnNotSteerable" in errorInfo) {
    return null;
  }
  return assertNever(errorInfo);
}

function getProviderErrorCategory(
  errorInfo: KnownCodexErrorInfo,
): ProviderErrorCategory {
  if (typeof errorInfo === "string") {
    switch (errorInfo) {
      case "contextWindowExceeded":
        return "context-window-exceeded";
      case "sessionBudgetExceeded":
        return "budget-exceeded";
      case "usageLimitExceeded":
        return "rate-limit";
      case "serverOverloaded":
        return "overloaded";
      case "cyberPolicy":
      case "misalignmentPolicyViolation":
        return "policy";
      case "internalServerError":
        return "internal";
      case "unauthorized":
        return "unauthorized";
      case "badRequest":
      case "modelNotFound":
        return "bad-request";
      case "threadRollbackFailed":
        return "thread-rollback-failed";
      case "sandboxError":
        return "sandbox";
      // A short in-stream throttle Codex retries itself, not a plan limit.
      case "rateLimitExceeded":
      case "flexUnavailable":
      case "policyCapacityUnavailable":
      case "tooManyDenials":
      case "other":
        return "unknown";
    }
  }
  if ("httpConnectionFailed" in errorInfo) {
    return "connection-failed";
  }
  if ("responseStreamConnectionFailed" in errorInfo) {
    return "connection-failed";
  }
  if ("responseStreamDisconnected" in errorInfo) {
    return "stream-disconnected";
  }
  if ("responseTooManyFailedAttempts" in errorInfo) {
    return "too-many-failed-attempts";
  }
  if ("activeTurnNotSteerable" in errorInfo) {
    return "active-turn-not-steerable";
  }
  return assertNever(errorInfo);
}

function toProviderErrorInfo(
  errorInfo: CodexErrorInfo | null | undefined,
): ProviderErrorInfo | null {
  if (!errorInfo) {
    return null;
  }
  const known = knownCodexErrorInfoSchema.safeParse(errorInfo);
  if (!known.success) {
    // A code newer than this adapter reads as `other` but keeps its name.
    return {
      category: "unknown",
      providerCode:
        typeof errorInfo === "string"
          ? errorInfo
          : (Object.keys(errorInfo)[0] ?? null),
      httpStatusCode: null,
    };
  }
  return {
    category: getProviderErrorCategory(known.data),
    providerCode: getCodexErrorProviderCode(known.data),
    httpStatusCode: getCodexErrorHttpStatusCode(known.data),
  };
}

function codexTurnKey(scope: { threadId: string; turnId?: string }): string {
  return `${scope.threadId}\0${scope.turnId ?? ""}`;
}

function takeCodexRetryError(
  state: CodexEventTranslationState,
  scope: { threadId: string; turnId?: string },
): CodexRetryErrorContext | undefined {
  const key = codexTurnKey(scope);
  const retryError = state.retryErrorsByTurnKey.get(key);
  state.retryErrorsByTurnKey.delete(key);
  return retryError;
}

export function clearCodexEventTranslationThreadState(
  state: CodexEventTranslationState,
  threadId: string,
): void {
  const prefix = codexTurnKey({ threadId });
  for (const key of state.retryErrorsByTurnKey.keys()) {
    if (key.startsWith(prefix)) {
      state.retryErrorsByTurnKey.delete(key);
    }
  }
  state.lastTerminalErrorByThreadId.delete(threadId);
}

/**
 * Codex can report a turn's terminal error as an `error` notification, a
 * failed `turn/completed`, or both, in either order (#941). Shows it once: a
 * report from the other path with the same message is its twin.
 */
function isTwinOfShownTerminalError(
  state: CodexEventTranslationState,
  params: CodexErrorParams,
  fromTurn: boolean,
): boolean {
  const { threadId, turnId, error } = params;
  const last = state.lastTerminalErrorByThreadId.get(threadId);
  const twin =
    last !== undefined &&
    last.fromTurn !== fromTurn &&
    last.message === error.message &&
    (last.turnId === undefined ||
      turnId === undefined ||
      last.turnId === turnId);
  if (twin) {
    state.lastTerminalErrorByThreadId.delete(threadId);
  } else {
    state.lastTerminalErrorByThreadId.set(threadId, {
      turnId,
      message: error.message,
      fromTurn,
    });
  }
  return twin;
}

function resolveCodexErrorInfo(
  state: CodexEventTranslationState,
  params: CodexErrorParams,
): CodexErrorInfo | null | undefined {
  const errorInfo = params.error.codexErrorInfo;
  const failureText = params.error.additionalDetails ?? params.error.message;
  if (params.willRetry === true) {
    if (errorInfo && errorInfo !== "other") {
      state.retryErrorsByTurnKey.set(codexTurnKey(params), {
        errorInfo,
        failureText,
      });
    }
    return errorInfo;
  }
  if (params.willRetry !== false) {
    return errorInfo;
  }
  const retryError = takeCodexRetryError(state, params);
  return errorInfo === "other" && retryError?.failureText === failureText
    ? retryError.errorInfo
    : errorInfo;
}

/**
 * Codex tags an HTTP 400 it can't classify as `other` and sends the raw body as
 * the whole message, without the status or request id (#941).
 */
const BARE_BAD_REQUEST_PATTERN =
  /^\s*(?:\{\s*"detail"\s*:\s*"bad request"\s*\}|bad request)\s*$/iu;
const BAD_REQUEST_RECOVERY =
  "Send a message to try again. If it keeps failing, start a new thread.";
const BARE_BAD_REQUEST_NOTE = `The model API returned only a generic Bad Request, and Codex passed it on with no reason or request ID. ${BAD_REQUEST_RECOVERY}`;
/**
 * The account can't use the thread's model (anymore), as when a ChatGPT plan
 * drops one. Codex tags it `other`, `badRequest`, or nothing, so one code lets
 * the server reload the agent's models (#2009).
 */
const UNSUPPORTED_MODEL_PATTERN =
  /model is not supported when using Codex with a ChatGPT account/iu;
const UNSUPPORTED_MODEL_NOTE =
  "This account can't use this model now. Pick another one in the model picker (or `room-cli thread update <thread> --model <model>`), then send again. A loop that starts new threads keeps its own model: change it in the loop's Agent setting (or `room-cli loop update <loop> --project <project> --model <model>`).";
/**
 * Before each model request, Codex asks chatgpt.com which workspace backend to
 * use. Each thread's Codex keeps the answer in memory, so one thread can work
 * while a restarted one can't get an answer (#2426). The 401 variant is handled
 * separately (#2206).
 */
const ROUTING_DISCOVERY_PATTERN =
  /\bworkspace routing discovery (?:timed out|failed)\b/iu;
const ROUTING_DISCOVERY_CAUSE =
  "Codex couldn't get an answer from ChatGPT about this account's workspace, so the model was never reached. This is usually a network or ChatGPT problem, not this thread or its worktree.";
const ROUTING_DISCOVERY_RETRY = "The chat is kept: send again to retry.";
const ROUTING_DISCOVERY_CHECK =
  "If it keeps failing, check that this computer can reach chatgpt.com (VPN, proxy or firewall).";

/**
 * Codex reloads its settings before that lookup, which runs before every model
 * request, and names only the error kind (like "invalid data") of a local file
 * (#2888). The same prefix covers managed and cloud configuration failures.
 */
const SETTINGS_LOAD_PATTERN =
  /^failed to (?:re)?load workspace requirements: (.*)$/su;
const LOCAL_SETTINGS_REASON_PATTERN =
  /^(?:invalid data$|invalid configuration at )/u;
const SETTINGS_LOAD_RETRY =
  "Codex failed to load its settings, so this request couldn't reach the model. Earlier steps in this turn may have run: once it's fixed, continue in this thread rather than repeating the task.";
const SETTINGS_LOAD_CHECK =
  "Check your Codex config.toml and this project's .codex/config.toml.";

/** Explains a request that failed before reaching the model, or null. */
function preModelFailureHint(error: CodexErrorParams["error"]) {
  const text = `${error.message}\n${error.additionalDetails ?? ""}`;
  if (ROUTING_DISCOVERY_PATTERN.test(text)) {
    return {
      cause: ROUTING_DISCOVERY_CAUSE,
      retry: ROUTING_DISCOVERY_RETRY,
      check: ROUTING_DISCOVERY_CHECK,
    };
  }
  const reason = SETTINGS_LOAD_PATTERN.exec(error.message)?.[1];
  if (reason === undefined) return null;
  return {
    cause: "",
    retry: SETTINGS_LOAD_RETRY,
    check: LOCAL_SETTINGS_REASON_PATTERN.test(reason)
      ? SETTINGS_LOAD_CHECK
      : "",
  };
}

function codexProviderErrorDelta(
  state: CodexEventTranslationState,
  params: CodexErrorParams,
): ThreadDelta {
  const { error, turnId, willRetry } = params;
  let errorInfo = toProviderErrorInfo(resolveCodexErrorInfo(state, params));
  const bareBadRequest =
    willRetry !== true &&
    (errorInfo?.category ?? "unknown") === "unknown" &&
    BARE_BAD_REQUEST_PATTERN.test(error.message);
  if (bareBadRequest) {
    errorInfo = {
      category: "bad-request",
      providerCode: errorInfo?.providerCode ?? null,
      httpStatusCode: null,
    };
  }
  const hint = willRetry === true ? null : preModelFailureHint(error);
  const unsupportedModel =
    willRetry !== true &&
    (errorInfo?.providerCode === "modelNotFound" ||
      UNSUPPORTED_MODEL_PATTERN.test(error.message));
  if (unsupportedModel) {
    errorInfo = {
      category: "bad-request",
      providerCode: "modelNotFound",
      httpStatusCode: errorInfo?.httpStatusCode ?? null,
    };
  }
  return {
    kind: "provider.error",
    message: "Provider error",
    detail: [
      error.message,
      error.additionalDetails,
      bareBadRequest
        ? error.additionalDetails
          ? BAD_REQUEST_RECOVERY
          : BARE_BAD_REQUEST_NOTE
        : null,
      unsupportedModel ? UNSUPPORTED_MODEL_NOTE : null,
      hint
        ? [hint.cause, hint.retry, hint.check].filter(Boolean).join(" ")
        : null,
    ]
      .filter(Boolean)
      .join("\n"),
    ...(willRetry !== undefined ? { willRetry } : {}),
    ...(errorInfo ? { errorInfo } : {}),
    ...(turnId !== undefined
      ? { providerTurnId: turnId }
      : { threadScoped: true }),
  };
}

function toRawEvent(rawEvent: JsonRpcMessage): ProviderRawEvent {
  const parsed = providerRawEventSchema.safeParse(rawEvent);
  if (parsed.success) {
    return parsed.data;
  }
  return {
    jsonrpc: "2.0",
    ...(rawEvent.id !== undefined ? { id: rawEvent.id } : {}),
    method: rawEvent.method,
    params: {
      serializationError:
        "Provider raw event params were not JSON-serializable.",
    },
  };
}

interface CodexUnhandledDeltaArgs {
  rawEvent: JsonRpcMessage;
  rawType?: string;
  providerTurnId?: string;
  parentRef?: string;
}

function buildUnhandledCodexDeltas(
  args: CodexUnhandledDeltaArgs,
): ThreadDelta[] {
  const description = codexVisibilityMetadata.describeRawEvent(args.rawEvent);
  if (description.coverage !== "unknown" && args.rawType === undefined) {
    return [];
  }

  return [
    {
      kind: "unhandled",
      raw: toRawEvent(args.rawEvent),
      rawType: args.rawType ?? description.kind,
      vouchedTurn: args.providerTurnId !== undefined,
      ...(args.providerTurnId !== undefined
        ? { providerTurnId: args.providerTurnId }
        : {}),
      ...(args.parentRef !== undefined ? { parentRef: args.parentRef } : {}),
    },
  ];
}

const unreadableTurnCompletedSchema = z
  .object({
    threadId: z.string(),
    turn: z.object({ id: z.string().min(1) }).passthrough(),
  })
  .passthrough();

/**
 * A turn/completed Cloudroom can't parse (say, a newer status) still ends the
 * turn it names, as failed. Dropping it left the turn running forever, and
 * every steer failed with "no active turn to steer" (#986).
 */
function endUnreadableCodexTurn(
  state: CodexEventTranslationState,
  rawEvent: JsonRpcMessage,
): ThreadDelta[] {
  const parsed =
    rawEvent.method === "turn/completed"
      ? unreadableTurnCompletedSchema.safeParse(rawEvent.params)
      : null;
  if (!parsed?.success) {
    return [];
  }
  const { threadId, turn } = parsed.data;
  takeCodexRetryError(state, { threadId, turnId: turn.id });
  const message =
    "Codex ended this turn, but Cloudroom couldn't read how it finished";
  return [
    {
      kind: "provider.error",
      message,
      detail: "Its work may be incomplete. Updating Cloudroom may fix this.",
      willRetry: false,
      providerTurnId: turn.id,
    },
    {
      kind: "turn.boundary",
      providerTurnId: turn.id,
      status: "failed",
      error: { message },
    },
  ];
}

function toTurnStatus(status: CodexTurnStatus): ThreadEventTurnStatus {
  switch (status) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "interrupted":
      return "interrupted";
    case "inProgress":
      return "completed";
    default:
      return assertNever(status);
  }
}

function toItemStatus(status: CodexItemStatus): ThreadEventItemStatus {
  switch (status) {
    case "inProgress":
      return "pending";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "declined":
      return "interrupted";
    default:
      return assertNever(status);
  }
}

function extractDynamicToolCallResult(
  contentItems: CodexDynamicToolCallContentItem[] | null,
): unknown {
  if (!contentItems || contentItems.length === 0) {
    return undefined;
  }

  const parts = contentItems
    .map((contentItem) => {
      switch (contentItem.type) {
        case "inputText":
          return contentItem.text;
        case "inputImage":
          return `[image: ${contentItem.imageUrl}]`;
      }
    })
    .filter((part) => part.trim().length > 0);

  if (parts.length === 0) {
    return undefined;
  }

  return parts.join("\n");
}

function buildDynamicToolCallError(
  success: boolean | null,
  result: unknown,
): string | undefined {
  if (success !== false) {
    return undefined;
  }
  if (typeof result === "string" && result.trim().length > 0) {
    return result;
  }
  return "Dynamic tool call failed";
}

function collectNonEmptyStrings(
  values: Array<string | null | undefined>,
): string[] {
  return values.filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
}

function dedupeStrings(values: string[]): string[] {
  return [...new Set(values)];
}

interface CodexSearchQueriesArgs {
  itemQuery: string;
  actionQuery: string | null | undefined;
  actionQueries: string[] | null | undefined;
}

function normalizeCodexSearchQueries(
  args: CodexSearchQueriesArgs,
): string[] | null {
  const queries = dedupeStrings(
    collectNonEmptyStrings([
      ...(args.actionQueries ?? []),
      args.actionQuery,
      args.itemQuery,
    ]),
  );
  return queries.length > 0 ? queries : null;
}

interface CodexUrlArgs {
  actionUrl: string | null | undefined;
}

function normalizeCodexUrl(args: CodexUrlArgs): string | null {
  const url = collectNonEmptyStrings([args.actionUrl])[0];
  return url ?? null;
}

interface CodexWebItemTranslation {
  shape: DeltaItemShape;
  presentation: DeltaPresentation;
}

function normalizeCodexWebItemShape(
  item: Extract<CodexHandledThreadItem, { type: "webSearch" }>,
): CodexWebItemTranslation | null {
  if (!item.action) {
    return null;
  }

  switch (item.action.type) {
    case "search": {
      const queries = normalizeCodexSearchQueries({
        itemQuery: item.query,
        actionQuery: item.action.query,
        actionQueries: item.action.queries,
      });
      if (!queries) {
        return null;
      }
      return {
        shape: { type: "webSearch", queries },
        presentation: webSearchPresentation(queries[0]),
      };
    }
    case "openPage": {
      const url = normalizeCodexUrl({ actionUrl: item.action.url });
      if (!url) {
        return null;
      }
      return {
        shape: { type: "webFetch", url, pattern: null },
        presentation: webFetchPresentation(url),
      };
    }
    case "findInPage": {
      const url = normalizeCodexUrl({ actionUrl: item.action.url });
      if (!url) {
        return null;
      }
      return {
        shape: { type: "webFetch", url, pattern: item.action.pattern ?? null },
        presentation: webFetchPresentation(url),
      };
    }
    case "other":
      return null;
    default:
      return assertNever(item.action);
  }
}

function shouldIgnoreCodexWebItem(
  item: Extract<CodexHandledThreadItem, { type: "webSearch" }>,
): boolean {
  return item.action === null || item.action.type === "other";
}

function toolStatusFields(status: CodexItemStatus): {
  status: ThreadEventItemStatus;
  approvalDenied: boolean;
} {
  return {
    status: toItemStatus(status),
    approvalDenied: status === "declined",
  };
}

const PLAN_STEPS_CHANNEL = "planSteps";

const ROOM_TOOL_SERVER = "room";

function isTerminalCodexItemStatus(status: CodexItemStatus): boolean {
  return status !== "inProgress";
}

type CodexCollabAgentToolCall = Extract<
  CodexHandledThreadItem,
  { type: "collabAgentToolCall" }
>;

const COLLAB_DELEGATION_VERBS: Readonly<Record<string, string>> = {
  spawnAgent: "Spawn agent",
  wait: "Wait for agent",
  resumeAgent: "Resume agent",
  sendInput: "Send input to agent",
  closeAgent: "Close agent",
};

function collabDelegationLabel(item: CodexCollabAgentToolCall): string {
  if (item.prompt !== null && item.prompt.trim().length > 0) {
    return item.prompt.trim();
  }
  return COLLAB_DELEGATION_VERBS[item.tool] ?? item.tool;
}

function summarizeCollabAgentsStates(
  agentsStates: Record<string, unknown>,
): string | undefined {
  const lines = Object.entries(agentsStates).map(([agentThreadId, state]) => {
    let rendered: string | undefined;
    try {
      rendered = typeof state === "string" ? state : JSON.stringify(state);
    } catch {
      // Provider JSON can nest beyond JSON.stringify's stack limit.
      rendered = "[state too deeply nested]";
    }
    return `${agentThreadId}: ${rendered}`;
  });
  return lines.length > 0 ? lines.join("\n") : undefined;
}

function translateCodexItemShape(
  item: unknown,
  state: CodexEventTranslationState,
): CodexItemTranslationResult {
  const parsed = codexHandledThreadItemSchema.safeParse(item);
  if (!parsed.success) {
    return { kind: "unhandled" };
  }

  const parsedItem: CodexHandledThreadItem = parsed.data;
  switch (parsedItem.type) {
    case "agentMessage":
      return {
        kind: "translated",
        shape: { type: "agentMessage", text: parsedItem.text },
        presentation: AGENT_MESSAGE_PRESENTATION,
        status: "completed",
        approvalDenied: false,
      };
    case "userMessage":
      return { kind: "ignored" };
    case "commandExecution":
      return {
        kind: "translated",
        shape: {
          type: "command",
          command: parsedItem.command,
          cwd: parsedItem.cwd,
          ...(parsedItem.aggregatedOutput === null
            ? {}
            : { aggregatedOutput: parsedItem.aggregatedOutput }),
          ...(parsedItem.exitCode === null
            ? {}
            : { exitCode: parsedItem.exitCode }),
          ...(parsedItem.durationMs === null
            ? {}
            : { durationMs: parsedItem.durationMs }),
        },
        presentation: commandPresentation(parsedItem.command),
        ...toolStatusFields(parsedItem.status),
      };
    case "fileChange":
      return {
        kind: "translated",
        shape: {
          type: "fileChange",
          changes: parsedItem.changes.map((change) => ({
            path: change.path,
            kind: change.kind.type,
            ...(change.kind.type === "update" && change.kind.move_path
              ? { movePath: change.kind.move_path }
              : {}),
            ...(change.diff ? { diff: change.diff } : {}),
          })),
        },
        presentation: fileChangePresentation(
          parsedItem.changes.map((change) => change.path),
        ),
        ...toolStatusFields(parsedItem.status),
      };
    case "mcpToolCall":
      return {
        kind: "translated",
        shape: {
          type: "tool",
          server: parsedItem.server,
          tool: parsedItem.tool,
          ...(parsedItem.arguments === undefined
            ? {}
            : { args: parsedItem.arguments }),
          ...(parsedItem.error?.message === undefined
            ? {}
            : { error: parsedItem.error.message }),
          ...(parsedItem.durationMs === null ||
          parsedItem.durationMs === undefined
            ? {}
            : { durationMs: parsedItem.durationMs }),
        },
        presentation: mcpToolPresentation({
          server: parsedItem.server,
          tool: parsedItem.tool,
          args: parsedItem.arguments,
        }),
        ...toolStatusFields(parsedItem.status),
      };
    case "dynamicToolCall": {
      const result = extractDynamicToolCallResult(parsedItem.contentItems);
      const error = buildDynamicToolCallError(parsedItem.success, result);
      const injected = state.injectedToolsByName.get(parsedItem.tool);
      return {
        kind: "translated",
        shape: {
          type: "tool",
          ...(injected === undefined ? {} : { server: ROOM_TOOL_SERVER }),
          tool: parsedItem.tool,
          ...(parsedItem.arguments === undefined
            ? {}
            : { args: parsedItem.arguments }),
          ...(result === undefined ? {} : { result }),
          ...(error === undefined ? {} : { error }),
          ...(parsedItem.durationMs === null ||
          parsedItem.durationMs === undefined
            ? {}
            : { durationMs: parsedItem.durationMs }),
        },
        presentation:
          injected?.presentation ?? toolPresentation(parsedItem.tool),
        ...toolStatusFields(parsedItem.status),
      };
    }
    case "collabAgentToolCall": {
      const presentation = collabAgentPresentation({
        tool: parsedItem.tool,
        prompt: parsedItem.prompt,
      });
      const childRef = parsedItem.receiverThreadIds[0];
      if (childRef !== undefined && childRef.length > 0) {
        return {
          kind: "translated",
          shape: {
            type: "delegation",
            childRef,
            label: collabDelegationLabel(parsedItem),
            background: false,
            ...(isTerminalCodexItemStatus(parsedItem.status)
              ? {
                  summary: summarizeCollabAgentsStates(parsedItem.agentsStates),
                }
              : {}),
          },
          presentation,
          ...toolStatusFields(parsedItem.status),
        };
      }
      return {
        kind: "translated",
        shape: {
          type: "tool",
          tool: parsedItem.tool,
          args: {
            senderThreadId: parsedItem.senderThreadId,
            receiverThreadIds: parsedItem.receiverThreadIds,
            ...(parsedItem.prompt ? { prompt: parsedItem.prompt } : {}),
            ...(parsedItem.model ? { model: parsedItem.model } : {}),
            ...(parsedItem.reasoningEffort
              ? { reasoningEffort: parsedItem.reasoningEffort }
              : {}),
          },
          result: parsedItem.agentsStates,
        },
        presentation,
        ...toolStatusFields(parsedItem.status),
      };
    }
    case "subAgentActivity":
      return { kind: "ignored" };
    case "webSearch": {
      if (shouldIgnoreCodexWebItem(parsedItem)) {
        return { kind: "ignored" };
      }
      const translation = normalizeCodexWebItemShape(parsedItem);
      return translation
        ? {
            kind: "translated",
            shape: translation.shape,
            presentation: translation.presentation,
            status: "completed",
            approvalDenied: false,
          }
        : { kind: "unhandled" };
    }
    case "imageView":
      return {
        kind: "translated",
        shape: { type: "imageView", path: parsedItem.path },
        presentation: imageViewPresentation(parsedItem.path),
        status: "completed",
        approvalDenied: false,
      };
    case "sleep": {
      const durationMs =
        typeof parsedItem.durationMs === "number"
          ? parsedItem.durationMs
          : undefined;
      return {
        kind: "translated",
        shape: {
          type: "tool",
          tool: "sleep",
          ...(durationMs === undefined
            ? {}
            : { args: { durationMs }, durationMs }),
        },
        presentation: sleepPresentation(durationMs),
        status: "completed",
        approvalDenied: false,
      };
    }
    case "imageGeneration": {
      const path = parsedItem.savedPath ?? null;
      const prompt = parsedItem.revisedPrompt;
      return {
        kind: "translated",
        shape: {
          type: "imageGeneration",
          prompt,
          path,
          ...(parsedItem.result.length === 0
            ? {}
            : { result: parsedItem.result }),
          error:
            parsedItem.failure === null
              ? null
              : "Image generation usage limit exceeded",
          transparentBackground: parsedItem.transparentBackground ?? false,
        },
        presentation: imageGenerationPresentation({ path, prompt }),
        ...toolStatusFields(parsedItem.status),
      };
    }
    case "reasoning":
      return {
        kind: "translated",
        shape: {
          type: "reasoning",
          summary: parsedItem.summary,
          content: parsedItem.content,
        },
        presentation: REASONING_PRESENTATION,
        status: "completed",
        approvalDenied: false,
      };
    case "plan":
      return {
        kind: "translated",
        shape: { type: "plan", text: parsedItem.text },
        presentation: PLAN_PRESENTATION,
        status: "completed",
        approvalDenied: false,
      };
    case "contextCompaction":
      return {
        kind: "translated",
        shape: { type: "compaction" },
        presentation: COMPACTION_PRESENTATION,
        status: "completed",
        approvalDenied: false,
      };
    default:
      return assertNever(parsedItem);
  }
}

// A failed, blocked or stopped hook becomes a warning; the timeline folds
// identical repeats into one "×N" row. The detail is the raw notification
// minus the per-run id and timings, so repeats of one failure stay identical.
function hookProblemWarning(
  params: Record<string, unknown> | undefined,
): ThreadDelta | null {
  const run = params ? getRecordProperty(params, "run") : null;
  const status = run ? getStringProperty(run, "status") : undefined;
  if (
    !run ||
    !(status === "failed" || status === "blocked" || status === "stopped")
  ) {
    return null;
  }
  const entries: unknown[] = Array.isArray(run.entries) ? run.entries : [];
  // Codex puts failures in error entries and block or stop reasons in
  // feedback or stop entries. statusMessage is only the progress label, and
  // context entries are notes for the model, so both come last.
  const texts = (match: (kind: unknown) => boolean) =>
    entries.map((entry) =>
      isRecord(entry) && match(entry.kind)
        ? getStringProperty(entry, "text")
        : undefined,
    );
  const reason = [
    ...texts((kind) => kind === "error"),
    ...texts((kind) => kind !== "error" && kind !== "context"),
    getStringProperty(run, "statusMessage"),
    ...texts((kind) => kind === "context"),
  ]
    .map((text) => text?.trim())
    .find(Boolean);
  const source = getStringProperty(run, "sourcePath")?.split(/[\\/]/).pop();
  const hook = `${getStringProperty(run, "eventName") ?? "Codex"} hook${source ? ` in ${source}` : ""}`;
  const { id, startedAt, completedAt, durationMs, ...stableRun } = run;
  return {
    kind: "provider.warning",
    category: "general",
    summary:
      presentationTitle(`${hook} ${status}${reason ? `: ${reason}` : ""}`) ??
      hook,
    details: JSON.stringify(
      { method: "hook/completed", params: { ...params, run: stableRun } },
      null,
      2,
    ),
  };
}

// Codex's Windows sandbox can fail its setup before a command starts, so every
// command fails with "setup refresh had errors" (#1231). Warn once per thread
// with the repair and where Codex logs the cause; the failed command shows
// as before.
function windowsSandboxSetupWarning(
  state: CodexEventTranslationState,
  translation: Extract<CodexItemTranslationResult, { kind: "translated" }>,
): ThreadDelta[] {
  if (
    process.platform !== "win32" ||
    state.windowsSandboxWarned ||
    translation.shape.type !== "command" ||
    translation.status === "completed"
  ) {
    return [];
  }
  const line = translation.shape.aggregatedOutput
    ?.split("\n")
    .find((text) => text.includes("setup refresh had errors"));
  if (line === undefined) return [];
  state.windowsSandboxWarned = true;
  // The bridge starts Codex with its own env. Env-var names, not the resolved
  // path, keep the Windows user name out of warnings that Teleport uploads.
  const home = process.env.CODEX_HOME
    ? "%CODEX_HOME%"
    : "%USERPROFILE%\\.codex";
  return [
    {
      kind: "provider.warning",
      category: "general",
      summary: `Codex can't set up its command sandbox on this Windows computer (${line.trim()}). Update Codex, or switch this thread to Full Access. Details: ${home}\\.sandbox\\sandbox.<date>.log (the "setup refresh completed with errors" line).`,
    },
  ];
}

const MCP_ACCESS_DENIED = /permission denied|access is denied/i;

// Codex MCP errors can quote URLs, headers and rejected credentials, so a
// warning shows only a fixed reason picked from the error, never its text.
const MCP_STARTUP_REASONS: ReadonlyArray<readonly [RegExp, string]> = [
  [/not logged in|reauthenticat/i, "It needs a sign-in."],
  [
    /\b40[13]\b|unauthori[sz]ed|forbidden|auth required|invalid (credential|api.?key|token)/i,
    "It rejected the sign-in or key.",
  ],
  [MCP_ACCESS_DENIED, "It was denied access."],
  [/timed out|timeout/i, "It took too long to start."],
  [
    /os error 2\b|no such file|cannot find the file|program not found|not recognized as/i,
    "Its command was not found.",
  ],
  [
    /error sending request|connection refused|could not connect|dns error|failed to lookup/i,
    "Codex could not reach it.",
  ],
  [
    /connection closed|initialize response|handshak|exit/i,
    "It stopped while starting.",
  ],
  // Codex 0.177's own texts for a failed OAuth token refresh ("MCP OAuth
  // preparation failed" in its log); a new sign-in fixes it (#4494). Not the
  // bare word: URLs, paths and HTML pages can say oauth too. Last, so errors
  // the rules above already name keep their reason.
  [
    /failed to refresh OAuth tokens|OAuth token refresh failed|OAuth refresh task failed|failed to resolve OAuth metadata|failed to stage OAuth/i,
    "Its OAuth sign-in failed or expired.",
  ],
];

// A server name can be a URL with a credential, so only plain names are shown.
const SAFE_MCP_SERVER_NAME = /^[A-Za-z0-9_.-]{1,64}$/;

export function codexMcpStartupReason(params: {
  name?: unknown;
  error?: unknown;
  failureReason?: unknown;
}): string {
  const { name, error, failureReason } = params;
  if (failureReason === "reauthenticationRequired")
    return "It needs a sign-in.";
  if (typeof error !== "string" || !error.trim())
    return "Codex did not say why.";
  // Codex quotes the name in its error, so `timeout-tools` is not a timeout.
  const named = typeof name === "string" && name;
  const main = named ? error.replaceAll(name, "") : error;
  const match = MCP_STARTUP_REASONS.find(([pattern]) => pattern.test(main));
  if (match) return match[1];
  // Only if that finds nothing, and only for access denied, a match that runs
  // past the name counts, so a server named Access keeps "Access is denied".
  const denied = [...error.matchAll(new RegExp(MCP_ACCESS_DENIED, "gi"))].some(
    (m) => !fromName(error, name, m.index, m.index + m[0].length),
  );
  return denied
    ? "It was denied access."
    : "Codex gave an error that Cloudroom does not show.";
}

// A match inside a copy of the name, or touching a copy that is part of a
// longer word (time in /timeout-tools/), comes from the name, not the error.
function fromName(
  error: string,
  name: unknown,
  start: number,
  end: number,
): boolean {
  if (typeof name !== "string" || !name) return false;
  for (
    let at = error.indexOf(name);
    at !== -1;
    at = error.indexOf(name, at + 1)
  ) {
    const stop = at + name.length;
    if (end <= at || stop <= start) continue;
    if (at <= start && end <= stop) return true;
    if (/\w/.test(error[at - 1] ?? "") || /\w/.test(error[stop] ?? ""))
      return true;
  }
  return false;
}

/** One warning for every OpenAI plugin whose MCP server failed. */
export function codexPluginMcpWarning(pluginIds: string[]): ThreadDelta {
  const names = pluginIds
    .map((id) => id.split("@")[0] ?? "")
    .filter((name) => SAFE_MCP_SERVER_NAME.test(name));
  const plugins = names.length ? ` (${names.join(", ")})` : "";
  return {
    kind: "provider.warning",
    category: "general",
    summary: `Some OpenAI plugins in Codex${plugins} could not start their tools.`,
    details:
      "These plugins come with your ChatGPT account, not from Cloudroom, and this thread won't retry them. Run `codex` in a terminal to see why. To stop this note, uninstall those plugins in Codex.",
  };
}

export function translateCodexEventToDeltas(
  event: ProviderRuntimeEvent,
  state: CodexEventTranslationState,
): ThreadDelta[] {
  const envelope = codexBridgeEnvelopeSchema.safeParse(event);
  if (!envelope.success) {
    return [];
  }

  if (envelope.data.method === "hook/completed") {
    const reason = commandGuardBlockReason(envelope.data.params);
    if (reason)
      return [
        { kind: "provider.warning", category: "general", summary: reason },
      ];
    const problem = hookProblemWarning(envelope.data.params);
    if (problem) return [problem];
  }

  const rawEvent: JsonRpcMessage = {
    jsonrpc: "2.0",
    method: envelope.data.method,
    ...(envelope.data.params ? { params: envelope.data.params } : {}),
  };

  const parsed = codexHandledEventSchema.safeParse(rawEvent);
  if (!parsed.success) {
    return [
      ...(isHandledCodexMethod(rawEvent.method)
        ? buildUnhandledCodexDeltas({ rawEvent, rawType: rawEvent.method })
        : buildUnhandledCodexDeltas({ rawEvent })),
      ...endUnreadableCodexTurn(state, rawEvent),
    ];
  }

  const handledEvent: CodexHandledEvent = parsed.data;
  switch (handledEvent.method) {
    case "account/rateLimits/updated": {
      state.codexSentRateLimits = true;
      const rateLimits = applyCodexRateLimitUpdate(
        state,
        handledEvent.params.rateLimits,
      );
      return [
        {
          kind: "provider.rateLimits",
          rateLimits: normalizeCodexRateLimits(
            state,
            rateLimits.limitId ?? "codex",
          ),
        },
      ];
    }
    case "turn/started":
      state.lastTerminalErrorByThreadId.delete(handledEvent.params.threadId);
      return [
        { kind: "turn.open", providerTurnId: handledEvent.params.turn.id },
      ];
    case "turn/completed": {
      const { threadId, turn } = handledEvent.params;
      const status = toTurnStatus(turn.status);
      // A failed turn shows its error, with its code and details, unless an
      // `error` notification already did (#941).
      const failure =
        status === "failed" && turn.error
          ? { threadId, turnId: turn.id, error: turn.error, willRetry: false }
          : null;
      const hint = turn.error ? preModelFailureHint(turn.error) : null;
      const deltas: ThreadDelta[] =
        failure && !isTwinOfShownTerminalError(state, failure, true)
          ? [codexProviderErrorDelta(state, failure)]
          : [];
      if (!failure) {
        state.lastTerminalErrorByThreadId.delete(threadId);
      }
      takeCodexRetryError(state, { threadId, turnId: turn.id });
      return [
        ...deltas,
        {
          kind: "turn.boundary",
          providerTurnId: turn.id,
          status,
          // A parent's notice of a failed child reads this message, and a
          // batched one cuts it at 300 characters: the retry goes first (#2771).
          ...(turn.error?.message
            ? {
                error: {
                  message: hint
                    ? [
                        hint.retry,
                        turn.error.message,
                        [hint.cause, hint.check].filter(Boolean).join(" "),
                      ]
                        .filter(Boolean)
                        .join("\n")
                    : turn.error.message,
                },
              }
            : {}),
          ...(status === "completed" || status === "interrupted"
            ? { providerCheckpointId: turn.id }
            : {}),
        },
      ];
    }
    case "thread/started": {
      const deltas: ThreadDelta[] = [
        { kind: "thread.started" },
        {
          kind: "thread.identity",
          providerThreadId: handledEvent.params.thread.id,
        },
      ];
      if (handledEvent.params.thread.preview) {
        deltas.push({
          kind: "thread.name",
          name: handledEvent.params.thread.preview,
        });
      }
      return deltas;
    }
    case "thread/archived":
    case "thread/unarchived":
      return [];
    case "thread/name/updated":
      return handledEvent.params.threadName
        ? [{ kind: "thread.name", name: handledEvent.params.threadName }]
        : [];
    case "thread/compacted":
      return [
        {
          kind: "context.compacted",
          providerTurnId: handledEvent.params.turnId,
        },
      ];
    case "thread/goal/updated": {
      const goal: CodexGoalState = {
        objective: handledEvent.params.goal.objective,
        status: handledEvent.params.goal.status,
        tokenBudget: handledEvent.params.goal.tokenBudget,
        tokensUsed: handledEvent.params.goal.tokensUsed,
        timeUsedSeconds: handledEvent.params.goal.timeUsedSeconds,
      };
      return [
        {
          kind: "extension.state",
          extensionKind: CODEX_GOAL_EXTENSION_KIND,
          payload: goal,
        },
      ];
    }
    case "thread/goal/cleared":
      return [
        {
          kind: "extension.state",
          extensionKind: CODEX_GOAL_EXTENSION_KIND,
          payload: null,
        },
      ];
    case "item/started":
    case "item/completed": {
      const translation = translateCodexItemShape(
        handledEvent.params.item,
        state,
      );
      if (translation.kind === "ignored") {
        return [];
      }
      if (translation.kind === "unhandled") {
        return buildUnhandledCodexDeltas({
          rawEvent,
          rawType: handledEvent.method,
          providerTurnId: handledEvent.params.turnId,
        });
      }
      const key = { providerItemId: handledEvent.params.item.id };
      if (handledEvent.method === "item/started") {
        return [
          {
            kind: "item.open",
            key,
            item: translation.shape,
            presentation: translation.presentation,
            providerTurnId: handledEvent.params.turnId,
          },
        ];
      }
      return [
        {
          kind: "item.close",
          key,
          status: translation.status,
          ...(translation.approvalDenied ? { approvalStatus: "denied" } : {}),
          item: translation.shape,
          presentation: translation.presentation,
          providerTurnId: handledEvent.params.turnId,
        },
        ...windowsSandboxSetupWarning(state, translation),
      ];
    }
    case "item/agentMessage/delta":
      return [
        {
          kind: "item.textDelta",
          key: { providerItemId: handledEvent.params.itemId },
          channel: "agentMessage",
          text: handledEvent.params.delta,
          providerTurnId: handledEvent.params.turnId,
        },
      ];
    case "item/commandExecution/outputDelta":
      return [
        {
          kind: "item.outputDelta",
          key: { providerItemId: handledEvent.params.itemId },
          channel: "command",
          text: handledEvent.params.delta,
          providerTurnId: handledEvent.params.turnId,
        },
      ];
    case "item/fileChange/outputDelta":
      return [
        {
          kind: "item.outputDelta",
          key: { providerItemId: handledEvent.params.itemId },
          channel: "fileChange",
          text: handledEvent.params.delta,
          providerTurnId: handledEvent.params.turnId,
        },
      ];
    case "item/reasoning/summaryTextDelta":
      return [
        {
          kind: "item.textDelta",
          key: { providerItemId: handledEvent.params.itemId },
          channel: "reasoningSummary",
          text: handledEvent.params.delta,
          providerTurnId: handledEvent.params.turnId,
        },
      ];
    case "item/reasoning/textDelta":
      return [
        {
          kind: "item.textDelta",
          key: { providerItemId: handledEvent.params.itemId },
          channel: "reasoningText",
          text: handledEvent.params.delta,
          providerTurnId: handledEvent.params.turnId,
        },
      ];
    case "item/plan/delta":
      return [
        {
          kind: "item.textDelta",
          key: { providerItemId: handledEvent.params.itemId },
          channel: "plan",
          text: handledEvent.params.delta,
          providerTurnId: handledEvent.params.turnId,
        },
      ];
    case "item/mcpToolCall/progress":
      return [
        {
          kind: "item.progress",
          key: { providerItemId: handledEvent.params.itemId },
          ...(handledEvent.params.message
            ? { message: handledEvent.params.message }
            : {}),
          providerTurnId: handledEvent.params.turnId,
        },
      ];
    case "thread/tokenUsage/updated": {
      const { tokenUsage, turnId } = handledEvent.params;
      return [
        {
          kind: "usage",
          total: {
            totalTokens: tokenUsage.total.totalTokens,
            inputTokens: tokenUsage.total.inputTokens,
            cachedInputTokens: tokenUsage.total.cachedInputTokens,
            cacheReadInputTokens: tokenUsage.total.cachedInputTokens,
            ...(tokenUsage.total.cacheWriteInputTokens === undefined
              ? {}
              : {
                  cacheWriteInputTokens: tokenUsage.total.cacheWriteInputTokens,
                }),
            outputTokens: tokenUsage.total.outputTokens,
            reasoningOutputTokens: tokenUsage.total.reasoningOutputTokens,
          },
          last: {
            totalTokens: tokenUsage.last.totalTokens,
            inputTokens: tokenUsage.last.inputTokens,
            cachedInputTokens: tokenUsage.last.cachedInputTokens,
            cacheReadInputTokens: tokenUsage.last.cachedInputTokens,
            ...(tokenUsage.last.cacheWriteInputTokens === undefined
              ? {}
              : {
                  cacheWriteInputTokens: tokenUsage.last.cacheWriteInputTokens,
                }),
            outputTokens: tokenUsage.last.outputTokens,
            reasoningOutputTokens: tokenUsage.last.reasoningOutputTokens,
          },
          modelContextWindow: tokenUsage.modelContextWindow,
          providerTurnId: turnId,
        },
        {
          kind: "contextWindow",
          used: tokenUsage.last.totalTokens,
          size: tokenUsage.modelContextWindow,
          estimated: false,
          attach: "currentOrLast",
          providerTurnId: turnId,
        },
      ];
    }
    case "turn/plan/updated": {
      const steps = handledEvent.params.plan.map((step) => ({
        step: step.step,
        status:
          step.status === "inProgress" ? ("active" as const) : step.status,
      }));
      const explanation = handledEvent.params.explanation;
      return [
        {
          kind: "item.close",
          key: { channel: PLAN_STEPS_CHANNEL },
          status: "completed",
          item: {
            type: "planSteps",
            steps,
            ...(explanation ? { explanation } : {}),
          },
          presentation: planStepsPresentation({
            steps,
            explanation: explanation ?? null,
          }),
          providerTurnId: handledEvent.params.turnId,
        },
      ];
    }
    case "turn/diff/updated":
      return [
        {
          kind: "turn.diff",
          diff: handledEvent.params.diff,
          providerTurnId: handledEvent.params.turnId,
        },
      ];
    case "error":
      return handledEvent.params.willRetry !== true &&
        isTwinOfShownTerminalError(state, handledEvent.params, false)
        ? []
        : [codexProviderErrorDelta(state, handledEvent.params)];
    case "deprecationNotice":
      return [
        {
          kind: "provider.warning",
          category: "deprecation",
          summary: handledEvent.params.summary,
          ...(handledEvent.params.details
            ? { details: handledEvent.params.details }
            : {}),
        },
      ];
    case "warning":
      return [
        {
          kind: "provider.warning",
          category: "general",
          summary: handledEvent.params.message,
        },
      ];
    case "mcpServer/startupStatus/updated": {
      const { name, status } = handledEvent.params;
      if (status !== "failed") return [];
      const reason = codexMcpStartupReason(handledEvent.params);
      const safe = typeof name === "string" && SAFE_MCP_SERVER_NAME.test(name);
      const server = safe ? `MCP server ${name}` : "An MCP server";
      const check = safe
        ? `Check its setup with \`codex mcp get ${name}\` or sign in again with \`codex mcp login ${name}\``
        : "See your servers with `codex mcp list`";
      const fix =
        name === "codex_apps"
          ? ""
          : ` ${check}. A new thread picks up the fix. With Codex 0.147 or newer, this thread retries it too, at most once a minute.`;
      return [
        {
          kind: "provider.warning",
          category: "general",
          summary:
            presentationTitle(`${server} did not start. ${reason}`) ??
            `${server} did not start`,
          details: `${reason} Run \`codex\` in a terminal to see the full error.${fix}`,
        },
      ];
    }
    case "configWarning":
      return [
        {
          kind: "provider.warning",
          category: "config",
          summary: handledEvent.params.summary,
          ...(handledEvent.params.details
            ? { details: handledEvent.params.details }
            : {}),
        },
      ];
    default:
      return assertNever(handledEvent);
  }
}
