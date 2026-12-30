import {
  experimental_presentationTitle as presentationTitle,
  getRecordProperty,
  getStringProperty,
  isRecord,
  type JsonRpcMessage,
  type ProviderErrorCategory,
  type ProviderErrorInfo,
  type ThreadDelta,
} from "@cloudroom/plugin-sdk/provider-bridge";
import { z } from "zod";
import {
  knownCodexErrorInfoSchema,
  type CodexErrorInfo,
  type CodexHandledEvent,
  type KnownCodexErrorInfo,
} from "./schemas.js";

export type CodexErrorParams = Extract<
  CodexHandledEvent,
  { method: "error" }
>["params"];

export interface CodexRetryErrorRecord {
  errorInfo: CodexErrorInfo;
  failureText: string;
}

export interface CodexTerminalErrorRecord {
  turnId: string | undefined;
  message: string;
  fromTurn: boolean;
}

export interface CodexErrorTrackingState {
  retryErrorsByTurnKey: Map<string, CodexRetryErrorRecord>;
  lastTerminalErrorByThreadId: Map<string, CodexTerminalErrorRecord>;
  windowsSandboxWarned: boolean;
}

const STRING_ERROR_CATEGORIES: Readonly<Record<string, ProviderErrorCategory>> =
  {
    contextWindowExceeded: "context-window-exceeded",
    sessionBudgetExceeded: "budget-exceeded",
    usageLimitExceeded: "rate-limit",
    serverOverloaded: "overloaded",
    cyberPolicy: "policy",
    misalignmentPolicyViolation: "policy",
    internalServerError: "internal",
    unauthorized: "unauthorized",
    badRequest: "bad-request",
    modelNotFound: "bad-request",
    threadRollbackFailed: "thread-rollback-failed",
    sandboxError: "sandbox",
    // Transient stream throttles that Codex retries itself stay "unknown", not plan limits.
    rateLimitExceeded: "unknown",
    flexUnavailable: "unknown",
    policyCapacityUnavailable: "unknown",
    tooManyDenials: "unknown",
    other: "unknown",
  };

const OBJECT_ERROR_CATEGORIES: Readonly<Record<string, ProviderErrorCategory>> =
  {
    httpConnectionFailed: "connection-failed",
    responseStreamConnectionFailed: "connection-failed",
    responseStreamDisconnected: "stream-disconnected",
    responseTooManyFailedAttempts: "too-many-failed-attempts",
    activeTurnNotSteerable: "active-turn-not-steerable",
  };

function classifyKnownError(info: KnownCodexErrorInfo): ProviderErrorInfo {
  if (typeof info === "string") {
    return {
      category: STRING_ERROR_CATEGORIES[info] ?? "unknown",
      providerCode: info,
      httpStatusCode: null,
    };
  }
  const key = Object.keys(info)[0] ?? "";
  const payload = (info as Record<string, { httpStatusCode?: number | null }>)[
    key
  ];
  const httpStatusCode =
    payload && typeof payload.httpStatusCode === "number"
      ? payload.httpStatusCode
      : null;
  return {
    category: OBJECT_ERROR_CATEGORIES[key] ?? "unknown",
    providerCode: key || null,
    httpStatusCode,
  };
}

export function toProviderErrorInfo(
  raw: CodexErrorInfo | null | undefined,
): ProviderErrorInfo | null {
  if (!raw) return null;
  const parsed = knownCodexErrorInfoSchema.safeParse(raw);
  if (parsed.success) return classifyKnownError(parsed.data);

  return {
    category: "unknown",
    providerCode: typeof raw === "string" ? raw : (Object.keys(raw)[0] ?? null),
    httpStatusCode: null,
  };
}

function makeTurnKey(threadId: string, turnId?: string): string {
  return `${threadId}\0${turnId ?? ""}`;
}

export function popCodexRetryError(
  state: CodexErrorTrackingState,
  threadId: string,
  turnId?: string,
): CodexRetryErrorRecord | undefined {
  const key = makeTurnKey(threadId, turnId);
  const existing = state.retryErrorsByTurnKey.get(key);
  state.retryErrorsByTurnKey.delete(key);
  return existing;
}

export function clearErrorTrackingForThread(
  state: CodexErrorTrackingState,
  threadId: string,
): void {
  const prefix = makeTurnKey(threadId);
  for (const key of state.retryErrorsByTurnKey.keys()) {
    if (key.startsWith(prefix)) state.retryErrorsByTurnKey.delete(key);
  }
  state.lastTerminalErrorByThreadId.delete(threadId);
}

// Codex can emit a turn's terminal failure via `error`, failed `turn/completed`, or both (#941).
export function checkAndRecordTerminalErrorDuplicate(
  state: CodexErrorTrackingState,
  params: CodexErrorParams,
  fromTurnCompleted: boolean,
): boolean {
  const prior = state.lastTerminalErrorByThreadId.get(params.threadId);
  const isDuplicate =
    prior !== undefined &&
    prior.fromTurn !== fromTurnCompleted &&
    prior.message === params.error.message &&
    (prior.turnId === undefined ||
      params.turnId === undefined ||
      prior.turnId === params.turnId);

  if (isDuplicate) {
    state.lastTerminalErrorByThreadId.delete(params.threadId);
    return true;
  }

  state.lastTerminalErrorByThreadId.set(params.threadId, {
    turnId: params.turnId,
    message: params.error.message,
    fromTurn: fromTurnCompleted,
  });
  return false;
}

function correlateRetryErrorInfo(
  state: CodexErrorTrackingState,
  params: CodexErrorParams,
): CodexErrorInfo | null | undefined {
  const code = params.error.codexErrorInfo;
  const detailText = params.error.additionalDetails ?? params.error.message;

  if (params.willRetry === true) {
    if (code && code !== "other") {
      state.retryErrorsByTurnKey.set(
        makeTurnKey(params.threadId, params.turnId),
        {
          errorInfo: code,
          failureText: detailText,
        },
      );
    }
    return code;
  }

  if (params.willRetry !== false) return code;

  const prior = popCodexRetryError(state, params.threadId, params.turnId);
  return code === "other" && prior?.failureText === detailText
    ? prior.errorInfo
    : code;
}

// Recovery guidance for opaque or pre-model Codex errors (#941, #2009, #2206, #2426, #2888, #2771).
const BARE_BAD_REQUEST_RE =
  /^\s*(?:\{\s*"detail"\s*:\s*"bad request"\s*\}|bad request)\s*$/iu;
const BAD_REQUEST_RETRY_HINT =
  "Send a message to try again. If it keeps failing, start a new thread.";
const BARE_BAD_REQUEST_DETAIL = `The model API returned only a generic Bad Request, and Codex passed it on with no reason or request ID. ${BAD_REQUEST_RETRY_HINT}`;

const UNSUPPORTED_MODEL_RE =
  /model is not supported when using Codex with a ChatGPT account/iu;
const UNSUPPORTED_MODEL_HINT =
  "This account can't use this model now. Pick another one in the model picker (or `room-cli thread update <thread> --model <model>`), then send again. A loop that starts new threads keeps its own model: change it in the loop's Agent setting (or `room-cli loop update <loop> --project <project> --model <model>`).";

const ROUTING_DISCOVERY_RE =
  /\bworkspace routing discovery (?:timed out|failed)\b/iu;
const SETTINGS_RELOAD_RE =
  /^failed to (?:re)?load workspace requirements: (.*)$/su;
const LOCAL_CONFIG_REASON_RE = /^(?:invalid data$|invalid configuration at )/u;

export interface PreModelHint {
  readonly cause: string;
  readonly retry: string;
  readonly check: string;
}

export function detectPreModelFailureHint(
  error: CodexErrorParams["error"],
): PreModelHint | null {
  const combined = `${error.message}\n${error.additionalDetails ?? ""}`;
  if (ROUTING_DISCOVERY_RE.test(combined)) {
    return {
      cause:
        "Codex couldn't get an answer from ChatGPT about this account's workspace, so the model was never reached. This is usually a network or ChatGPT problem, not this thread or its worktree.",
      retry: "The chat is kept: send again to retry.",
      check:
        "If it keeps failing, check that this computer can reach chatgpt.com (VPN, proxy or firewall).",
    };
  }

  const settingsMatch = SETTINGS_RELOAD_RE.exec(error.message);
  if (!settingsMatch) return null;
  const reason = settingsMatch[1] ?? "";
  return {
    cause: "",
    retry:
      "Codex failed to load its settings, so this request couldn't reach the model. Earlier steps in this turn may have run: once it's fixed, continue in this thread rather than repeating the task.",
    check: LOCAL_CONFIG_REASON_RE.test(reason)
      ? "Check your Codex config.toml and this project's .codex/config.toml."
      : "",
  };
}

export function buildCodexProviderErrorDelta(
  state: CodexErrorTrackingState,
  params: CodexErrorParams,
): ThreadDelta {
  const { error, turnId, willRetry } = params;
  let info = toProviderErrorInfo(correlateRetryErrorInfo(state, params));

  const isBareBadRequest =
    willRetry !== true &&
    (info?.category ?? "unknown") === "unknown" &&
    BARE_BAD_REQUEST_RE.test(error.message);
  if (isBareBadRequest) {
    info = {
      category: "bad-request",
      providerCode: info?.providerCode ?? null,
      httpStatusCode: null,
    };
  }

  const preModelHint =
    willRetry === true ? null : detectPreModelFailureHint(error);
  const isUnsupportedModel =
    willRetry !== true &&
    (info?.providerCode === "modelNotFound" ||
      UNSUPPORTED_MODEL_RE.test(error.message));
  if (isUnsupportedModel) {
    info = {
      category: "bad-request",
      providerCode: "modelNotFound",
      httpStatusCode: info?.httpStatusCode ?? null,
    };
  }

  const detailLines: string[] = [];
  if (error.message) detailLines.push(error.message);
  if (error.additionalDetails) detailLines.push(error.additionalDetails);
  if (isBareBadRequest) {
    detailLines.push(
      error.additionalDetails
        ? BAD_REQUEST_RETRY_HINT
        : BARE_BAD_REQUEST_DETAIL,
    );
  }
  if (isUnsupportedModel) detailLines.push(UNSUPPORTED_MODEL_HINT);
  if (preModelHint) {
    const joined = [preModelHint.cause, preModelHint.retry, preModelHint.check]
      .filter(Boolean)
      .join(" ");
    if (joined) detailLines.push(joined);
  }

  return {
    kind: "provider.error",
    message: "Provider error",
    detail: detailLines.join("\n"),
    ...(willRetry !== undefined ? { willRetry } : {}),
    ...(info ? { errorInfo: info } : {}),
    ...(turnId !== undefined
      ? { providerTurnId: turnId }
      : { threadScoped: true }),
  };
}

const fallbackTurnCompletedSchema = z
  .object({
    threadId: z.string(),
    turn: z.object({ id: z.string().min(1) }).passthrough(),
  })
  .passthrough();

// Close a turn whose turn/completed payload couldn't be parsed so steers don't wedge (#986).
export function recoverUnparseableTurnCompletion(
  state: CodexErrorTrackingState,
  rawEvent: JsonRpcMessage,
): ThreadDelta[] {
  if (rawEvent.method !== "turn/completed") return [];
  const parsed = fallbackTurnCompletedSchema.safeParse(rawEvent.params);
  if (!parsed.success) return [];

  const { threadId, turn } = parsed.data;
  popCodexRetryError(state, threadId, turn.id);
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

// Warn once on Windows when Codex sandbox setup refresh fails (#1231).
export function maybeWindowsSandboxWarning(
  state: CodexErrorTrackingState,
  itemType: string,
  status: string,
  aggregatedOutput: string | undefined,
): ThreadDelta[] {
  if (
    process.platform !== "win32" ||
    state.windowsSandboxWarned ||
    itemType !== "command" ||
    status === "completed" ||
    !aggregatedOutput
  ) {
    return [];
  }
  const failingLine = aggregatedOutput
    .split("\n")
    .find((ln) => ln.includes("setup refresh had errors"));
  if (failingLine === undefined) return [];

  state.windowsSandboxWarned = true;
  const homeVar = process.env.CODEX_HOME
    ? "%CODEX_HOME%"
    : "%USERPROFILE%\\.codex";
  return [
    {
      kind: "provider.warning",
      category: "general",
      summary: `Codex can't set up its command sandbox on this Windows computer (${failingLine.trim()}). Update Codex, or switch this thread to Full Access. Details: ${homeVar}\\.sandbox\\sandbox.<date>.log (the "setup refresh completed with errors" line).`,
    },
  ];
}

// The agent got the reason and moved on, so a block belongs in its work log, not under its answer.
export function blockedHookTurn(params: Record<string, unknown> | undefined): {
  providerTurnId?: string;
} {
  const turnId = params && getStringProperty(params, "turnId");
  return turnId ? { providerTurnId: turnId } : {};
}

export function buildHookFailureWarning(
  params: Record<string, unknown> | undefined,
): ThreadDelta | null {
  const run = params ? getRecordProperty(params, "run") : null;
  const status = run ? getStringProperty(run, "status") : undefined;
  if (
    !run ||
    (status !== "failed" && status !== "blocked" && status !== "stopped")
  ) {
    return null;
  }

  const entries: unknown[] = Array.isArray(run.entries) ? run.entries : [];
  const collectByKind = (predicate: (kind: unknown) => boolean): string[] => {
    const found: string[] = [];
    for (const entry of entries) {
      if (!isRecord(entry) || !predicate(entry.kind)) continue;
      const text = getStringProperty(entry, "text")?.trim();
      if (text) found.push(text);
    }
    return found;
  };

  const statusMsg = getStringProperty(run, "statusMessage")?.trim();
  const reason =
    collectByKind((k) => k === "error")[0] ??
    collectByKind((k) => k !== "error" && k !== "context")[0] ??
    (statusMsg || undefined) ??
    collectByKind((k) => k === "context")[0];

  const sourceFile = getStringProperty(run, "sourcePath")?.split(/[\\/]/).pop();
  const eventName = getStringProperty(run, "eventName") ?? "Codex";
  // Command Guard is the only PreToolUse hook we inject through Codex session flags.
  const hookLabel =
    status === "failed" &&
    eventName === "preToolUse" &&
    run.source === "sessionFlags"
      ? "Cloudroom Command Guard"
      : `${eventName} hook${sourceFile ? ` in ${sourceFile}` : ""}`;

  const stableRun = { ...run };
  delete stableRun.id;
  delete stableRun.startedAt;
  delete stableRun.completedAt;
  delete stableRun.durationMs;

  return {
    kind: "provider.warning",
    category: "general",
    ...(status === "blocked" ? blockedHookTurn(params) : {}),
    summary:
      presentationTitle(
        `${hookLabel} ${status}${reason ? `: ${reason}` : ""}`,
      ) ?? hookLabel,
    details: JSON.stringify(
      { method: "hook/completed", params: { ...params, run: stableRun } },
      null,
      2,
    ),
  };
}

const ACCESS_DENIED_RE = /permission denied|access is denied/i;
export const MCP_COMMAND_NOT_FOUND = "Its command was not found.";

// Map raw MCP startup errors to sanitized user-facing reasons without quoting URLs or tokens (#4494).
const MCP_ERROR_CLASSIFIERS: ReadonlyArray<readonly [RegExp, string]> = [
  [/not logged in|reauthenticat/i, "It needs a sign-in."],
  [
    /\b40[13]\b|unauthori[sz]ed|forbidden|auth required|invalid (credential|api.?key|token)/i,
    "It rejected the sign-in or key.",
  ],
  [ACCESS_DENIED_RE, "It was denied access."],
  [/timed out|timeout/i, "It took too long to start."],
  [
    /os error 2\b|no such file|cannot find the file|program not found|not recognized as/i,
    MCP_COMMAND_NOT_FOUND,
  ],
  [
    /error sending request|connection refused|could not connect|dns error|failed to lookup/i,
    "Codex could not reach it.",
  ],
  [
    /connection closed|initialize response|handshak|exit/i,
    "It stopped while starting.",
  ],
  [
    /failed to refresh OAuth tokens|OAuth token refresh failed|OAuth refresh task failed|failed to resolve OAuth metadata|failed to stage OAuth/i,
    "Its OAuth sign-in failed or expired.",
  ],
];

export const SAFE_MCP_SERVER_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;

function matchComesFromServerName(
  text: string,
  serverName: unknown,
  matchStart: number,
  matchEnd: number,
): boolean {
  if (typeof serverName !== "string" || serverName.length === 0) return false;
  let cursor = text.indexOf(serverName);
  while (cursor !== -1) {
    const end = cursor + serverName.length;
    if (matchEnd > cursor && end > matchStart) {
      if (cursor <= matchStart && matchEnd <= end) return true;
      if (/\w/.test(text[cursor - 1] ?? "") || /\w/.test(text[end] ?? "")) {
        return true;
      }
    }
    cursor = text.indexOf(serverName, cursor + 1);
  }
  return false;
}

export function codexMcpStartupReason(params: {
  name?: unknown;
  error?: unknown;
  failureReason?: unknown;
}): string {
  if (params.failureReason === "reauthenticationRequired") {
    return "It needs a sign-in.";
  }
  if (typeof params.error !== "string" || params.error.trim().length === 0) {
    return "Codex did not say why.";
  }

  const scrubbed =
    typeof params.name === "string" && params.name.length > 0
      ? params.error.replaceAll(params.name, "")
      : params.error;

  if (process.platform === "win32" && /\bos error 3\b/i.test(scrubbed)) {
    return MCP_COMMAND_NOT_FOUND;
  }

  for (const [pattern, label] of MCP_ERROR_CLASSIFIERS) {
    if (pattern.test(scrubbed)) return label;
  }

  // Fallback for access-denied errors whose first word overlaps the server's own name.
  const globalRe = new RegExp(ACCESS_DENIED_RE.source, "gi");
  for (const found of params.error.matchAll(globalRe)) {
    const start = found.index ?? 0;
    if (
      !matchComesFromServerName(
        params.error,
        params.name,
        start,
        start + found[0].length,
      )
    ) {
      return "It was denied access.";
    }
  }

  return "Codex gave an error that Cloudroom does not show.";
}

export function codexPluginMcpWarning(pluginIds: string[]): ThreadDelta {
  const safeNames = pluginIds
    .map((id) => id.split("@")[0] ?? "")
    .filter((name) => SAFE_MCP_SERVER_NAME_RE.test(name));
  const suffix = safeNames.length > 0 ? ` (${safeNames.join(", ")})` : "";
  return {
    kind: "provider.warning",
    category: "general",
    summary: `Some OpenAI plugins in Codex${suffix} could not start their tools.`,
    details:
      "These plugins come with your ChatGPT account, not from Cloudroom, and this thread won't retry them. Run `codex` in a terminal to see why. To stop this note, uninstall those plugins in Codex.",
  };
}
