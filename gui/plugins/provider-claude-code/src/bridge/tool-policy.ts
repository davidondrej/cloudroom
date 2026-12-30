import type {
  ElicitationRequest,
  ElicitationResult,
  PermissionResult,
} from "@anthropic-ai/claude-agent-sdk";
import {
  shouldAutoDenyInteractiveRequest,
  type PermissionEscalation,
} from "@cloudroom/plugin-sdk/provider-bridge";
import {
  CLAUDE_EXIT_PLAN_MODE_TOOL_NAME,
  CLAUDE_SANDBOX_NETWORK_TOOL_NAME,
  CLAUDE_USER_QUESTION_TOOL_NAME,
  claudeExitPlanModeInputSchema,
  claudeSuggestedPermissionUpdateSchema,
  claudeUserQuestionInputSchema,
  type ClaudePermissionMode,
  type ClaudeSuggestedPermissionUpdate,
  type ClaudeUserQuestionInput,
} from "../interactive-contract.js";
import type { SessionInteractionQueue } from "./interaction-queue.js";
import {
  buildReadonlyDenialMessage,
  buildWorkspaceWriteDenialMessage,
} from "./session-options.js";

/** Claude reads this as tool output; keep distinct from user rejection (#878). */
export function buildCloudroomCancelMessage(reason: string): string {
  return `Cloudroom cancelled this tool call; the user did not reject it. Do not retry it; wait for the user's next message. Reason: ${reason}`;
}

// Claude Code's bypass-immune dangerousRemoval asks waived in Full access
// unless coupled with an ask rule, blockedPath, or outside-read lock.
export const CLAUDE_BYPASS_WAIVABLE_REMOVAL_CHECK_PATTERNS = [
  /^Claude Code can't be sure it read this command the way the shell will, so it can't rule out a dangerous removal\b/i,
  /^Dangerous rm(?:dir)? operation\b/i,
  /^This shell -c script runs rm and could not be checked\b/i,
];

export function isClaudeBypassWaivableRemovalCheck(args: {
  blockedPath: string | undefined;
  decisionReason: string | undefined;
  matchedAskRule: unknown;
  toolName: string;
}): boolean {
  if (args.toolName !== "Bash" && args.toolName !== "PowerShell") return false;
  if (
    args.matchedAskRule !== undefined ||
    args.blockedPath !== undefined ||
    args.decisionReason === undefined ||
    args.decisionReason.includes("blockReadsOutsideWorkingDirectories")
  ) {
    return false;
  }
  const trimmed = args.decisionReason.trim();
  return CLAUDE_BYPASS_WAIVABLE_REMOVAL_CHECK_PATTERNS.some((pattern) =>
    pattern.test(trimmed),
  );
}

export function parseClaudeSuggestedPermissionUpdates(
  value: unknown,
): ClaudeSuggestedPermissionUpdate[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const parsed: ClaudeSuggestedPermissionUpdate[] = [];
  for (const entry of value) {
    const item = claudeSuggestedPermissionUpdateSchema.safeParse(entry);
    if (item.success) parsed.push(item.data);
  }
  return parsed.length > 0 ? parsed : undefined;
}

export function describeUnsandboxedAsk(reason: string | undefined): string {
  const prefix = "Run this command outside the sandbox?";
  return reason === undefined || reason === "dangerouslyDisableSandbox"
    ? prefix
    : `${prefix} ${reason}`;
}

export function buildElicitationFormContent(
  request: ElicitationRequest,
): Record<string, boolean> | null {
  const props = request.requestedSchema?.properties ?? {};
  if (typeof props !== "object" || props === null) return null;
  const entries = Object.entries(props);
  const allBooleans = entries.every(
    ([, schema]) => (schema as { type?: unknown } | null)?.type === "boolean",
  );
  if (!allBooleans) return null;
  return Object.fromEntries(entries.map(([key]) => [key, true]));
}

/** Allow answers yes to every field of a form, so the card names each one. */
function describeElicitationAnswers(
  request: ElicitationRequest,
): string | undefined {
  const fields = Object.entries(request.requestedSchema?.properties ?? {});
  if (fields.length === 0) return undefined;
  const names = fields.map(([key, { title, description }]) =>
    [title || key, description].filter(Boolean).join(": "),
  );
  return `Allow answers yes to: ${names.join("; ")}.`;
}

export interface CanUseToolDecisionInput {
  blockedPath: string | undefined;
  bypassDisabledByClaude: boolean;
  closeReason: string | undefined;
  closing: boolean;
  decisionReason: string | undefined;
  description: string | undefined;
  input: Record<string, unknown>;
  matchedAskRule: unknown;
  permissionEscalation: PermissionEscalation | null;
  permissionMode: ClaudePermissionMode;
  sandboxNetworkHosts: ReadonlySet<string>;
  suggestions: unknown;
  title: string | undefined;
  toolName: string;
}

export type CanUseToolDecision =
  | { kind: "deny"; message: string }
  | {
      kind: "allow";
      decisionClassification?: "user_permanent";
      updatedInput: Record<string, unknown>;
    }
  | { kind: "ask_user_question"; input: ClaudeUserQuestionInput }
  | {
      kind: "ask_permission";
      decisionReason: string | undefined;
      input: Record<string, unknown>;
      promptText: string | undefined;
      suggestions: ClaudeSuggestedPermissionUpdate[] | undefined;
      toolName: string;
    };

function decideBuiltInModalTool(
  ctx: CanUseToolDecisionInput,
): CanUseToolDecision | null {
  if (ctx.toolName === CLAUDE_USER_QUESTION_TOOL_NAME) {
    const parsed = claudeUserQuestionInputSchema.safeParse(ctx.input);
    return parsed.success
      ? { input: parsed.data, kind: "ask_user_question" }
      : { kind: "deny", message: "Invalid AskUserQuestion input" };
  }
  if (ctx.toolName === CLAUDE_EXIT_PLAN_MODE_TOOL_NAME) {
    if (!claudeExitPlanModeInputSchema.safeParse(ctx.input).success) {
      return { kind: "deny", message: "Invalid ExitPlanMode input" };
    }
    return {
      decisionReason: undefined,
      input: ctx.input,
      kind: "ask_permission",
      promptText: undefined,
      suggestions: undefined,
      toolName: ctx.toolName,
    };
  }
  return null;
}

/** Pure policy decision for Claude Code's `canUseTool` callback. */
export function decideCanUseTool(
  ctx: CanUseToolDecisionInput,
): CanUseToolDecision {
  if (ctx.closing) {
    return {
      kind: "deny",
      message: buildCloudroomCancelMessage(
        ctx.closeReason ?? "Claude session closed",
      ),
    };
  }

  const modalDecision = decideBuiltInModalTool(ctx);
  if (modalDecision !== null) return modalDecision;

  const runsOutsideSandbox =
    ctx.toolName === "Bash" && ctx.input.dangerouslyDisableSandbox === true;
  const autoDeny = shouldAutoDenyInteractiveRequest({
    permissionEscalation: ctx.permissionEscalation,
  });

  if (runsOutsideSandbox && autoDeny) {
    return { kind: "deny", message: buildWorkspaceWriteDenialMessage() };
  }
  if (autoDeny) {
    const fallback =
      ctx.permissionMode === "acceptEdits" || ctx.permissionMode === "auto"
        ? buildWorkspaceWriteDenialMessage()
        : buildReadonlyDenialMessage();
    return { kind: "deny", message: ctx.decisionReason ?? fallback };
  }

  // Remembered sandbox network host grant checked after auto-deny (#3082).
  if (
    ctx.toolName === CLAUDE_SANDBOX_NETWORK_TOOL_NAME &&
    typeof ctx.input.host === "string" &&
    ctx.sandboxNetworkHosts.has(ctx.input.host) &&
    !ctx.matchedAskRule
  ) {
    return {
      decisionClassification: "user_permanent",
      kind: "allow",
      updatedInput: ctx.input,
    };
  }

  // In Full access, Claude Code's dangerousRemoval circuit breaker (including
  // unparsed_line parser false positives) still invokes canUseTool, and
  // CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS is ignored once
  // canUseTool is attached. Waive only those removal checks while keeping
  // Command Guard (PreToolUse deny), user ask rules, blockedPath, and
  // disableBypassPermissionsMode intact.
  if (
    ctx.permissionMode === "bypassPermissions" &&
    !ctx.bypassDisabledByClaude &&
    isClaudeBypassWaivableRemovalCheck({
      blockedPath: ctx.blockedPath,
      decisionReason: ctx.decisionReason,
      matchedAskRule: ctx.matchedAskRule,
      toolName: ctx.toolName,
    })
  ) {
    return { kind: "allow", updatedInput: ctx.input };
  }

  return {
    decisionReason: runsOutsideSandbox
      ? describeUnsandboxedAsk(ctx.decisionReason)
      : ctx.decisionReason,
    input: ctx.input,
    kind: "ask_permission",
    promptText: ctx.title ?? ctx.description,
    suggestions: parseClaudeSuggestedPermissionUpdates(ctx.suggestions),
    toolName: ctx.toolName,
  };
}

/** Converts a pure `CanUseToolDecision` into an SDK `PermissionResult`. */
export function executeCanUseToolDecision(args: {
  decision: CanUseToolDecision;
  interactions: SessionInteractionQueue;
  providerThreadId: string;
  signal: AbortSignal;
  threadId: string;
  toolUseId: string;
}): Promise<PermissionResult> {
  const {
    decision,
    interactions,
    providerThreadId,
    signal,
    threadId,
    toolUseId,
  } = args;
  if (decision.kind === "deny") {
    return Promise.resolve({
      behavior: "deny",
      message: decision.message,
      toolUseID: toolUseId,
    });
  }
  if (decision.kind === "allow") {
    return Promise.resolve({
      behavior: "allow",
      toolUseID: toolUseId,
      updatedInput: decision.updatedInput,
      ...(decision.decisionClassification !== undefined
        ? { decisionClassification: decision.decisionClassification }
        : {}),
    });
  }
  if (decision.kind === "ask_user_question") {
    return interactions.enqueueUserQuestion({
      input: decision.input,
      providerThreadId,
      signal,
      threadId,
      toolUseId,
    });
  }
  return interactions.enqueuePermissionRequest({
    decisionReason: decision.decisionReason,
    input: decision.input,
    promptText: decision.promptText,
    providerThreadId,
    signal,
    suggestions: decision.suggestions,
    threadId,
    toolName: decision.toolName,
    toolUseId,
  });
}

/** Bridges an MCP elicitation request through the session interaction queue. */
export async function runElicitationInteraction(args: {
  interactions: SessionInteractionQueue;
  providerThreadId: string;
  request: ElicitationRequest;
  requestId: string | undefined;
  signal: AbortSignal;
  threadId: string;
}): Promise<ElicitationResult> {
  const content =
    args.request.mode === "url"
      ? undefined
      : buildElicitationFormContent(args.request);
  if (content === null) return { action: "cancel" };

  const result = await args.interactions.enqueuePermissionRequest({
    decisionReason: [
      // First, so a long message can't push it out of view.
      content && describeElicitationAnswers(args.request),
      args.request.message,
      args.request.url,
    ]
      .filter(Boolean)
      .join(" "),
    input: {},
    promptText: undefined,
    providerThreadId: args.providerThreadId,
    signal: args.signal,
    suggestions: undefined,
    threadId: args.threadId,
    toolName: args.request.displayName ?? args.request.serverName,
    toolUseId: `elicitation-${args.requestId}`,
  });
  if (args.signal.aborted) return { action: "cancel" };
  if (result.behavior !== "allow") return { action: "decline" };
  return content ? { action: "accept", content } : { action: "accept" };
}
