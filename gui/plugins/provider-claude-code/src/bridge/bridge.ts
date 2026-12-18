#!/usr/bin/env node
import { ClaudeContextUsageCollector } from "./context-usage.js";
import { expandClaudeSkillInput } from "./skill-input.js";

import {
  type PendingInteractionPayload,
  type PermissionEscalation,
  type ReasoningLevel,
  type ThreadDelta,
  BRIDGE_INBOUND_REQUEST_METHODS,
  BRIDGE_JSON_RPC_ERRORS,
  BRIDGE_NOTIFICATION_METHODS,
  PROVIDER_BRIDGE_PROTOCOL_VERSION,
  THREAD_DELTA_GRAMMAR_V3,
  THREAD_DELTA_NOTIFICATION_METHOD,
  threadStartParamsSchema as canonicalThreadStartParamsSchema,
  turnStartParamsSchema as canonicalTurnStartParamsSchema,
  turnSteerParamsSchema as canonicalTurnSteerParamsSchema,
  type InitializeResult,
  createBridgeIo,
  createBridgeLineHandler,
  createPendingToolCallTracker,
  decodeBridgeJsonRpcResponse,
  experimental_compareVersions as compareVersions,
  runBridgeRequest,
  shouldAutoDenyInteractiveRequest,
  withoutBridgeRuntimeEnv,
  type BridgeToolCallRequest,
  experimental_defineProviderBridge,
} from "@cloudroom/plugin-sdk/provider-bridge";
import { randomUUID } from "node:crypto";
import { checkCommand } from "@cloudroom/plugin-sdk/internal/command-guard";
import { isDeepStrictEqual } from "node:util";
import {
  forkSession,
  type CanUseTool,
  type ElicitationRequest,
  type HookCallback,
  type OnElicitation,
  type PermissionResult,
  type SDKMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import {
  createClaudeDeltaTranslator,
  type ClaudeDeltaTranslator,
} from "../delta-translation.js";
import { requiresUsageCredits } from "../error-info.js";
import {
  buildClaudeApprovalInteractionPayload,
  buildClaudeInteractiveResponse,
  claudeInteractionOutcomeSchema,
  buildClaudeUserQuestionPayload,
} from "../interactions.js";
import {
  buildClaudeSessionParams,
  buildClaudeTurnParams,
  type ClaudeCodeSkillRoot,
} from "../session-params.js";
import { SdkSession, type SdkSessionOptions } from "./sdk-session.js";
import {
  claudeModelCliVersionError,
  listClaudeCodeBridgeModels,
} from "./model-list.js";
import {
  claudeThreadForkParamsSchema,
  claudeThreadResumeParamsSchema,
  claudeThreadStartParamsSchema,
  claudeTurnStartParamsSchema,
  claudeTurnSteerParamsSchema,
  decodeClaudeCodeJsonRpcRequest,
  type ClaudeCodeJsonRpcRequest,
  type ThreadForkParams,
  type ThreadResumeParams,
  type ThreadStartParams,
  type ThreadStopParams,
  type TurnStartParams,
  type TurnSteerParams,
} from "./commands.js";
import {
  getClaudeProviderHealth,
  getClaudeProviderInstallationRun,
  getClaudeProviderInstallationStatus,
  getClaudeProviderUsage,
} from "./provider-maintenance.js";
import {
  buildChromeExtraArgs,
  buildDisallowedTools,
  buildReadonlyDenialMessage,
  buildMutableFlagSettings,
  buildPermissionSessionOptions,
  claudeSettingsAllowTrustd,
  claudeTempDir,
  buildSessionOptions,
  buildWorkspaceWriteDenialMessage,
  CLAUDE_SUBAGENT_TOOLS,
  toSdkEffort,
  type BuildSessionOptionsArgs,
  type PermissionEscalationWorkContext,
} from "./session-options.js";
import {
  createClaudeSkillPluginsRoot,
  ensureClaudeSkillPlugin,
} from "./skill-plugins.js";
import {
  buildBridgeMcpServer,
  getAllowedToolNames,
  type ToolCallForwarder,
} from "./tool-proxy-mcp.js";
import { ROOM_BRIDGE_MCP_SERVER_NAME } from "../tool-classification.js";
import {
  type ClaudeInteractiveResponse,
  type ClaudePermissionMode,
  type ClaudePermissionRequestApprovalParams,
  type ClaudeSuggestedPermissionUpdate,
  type ClaudeUserQuestionInput,
  type ClaudeUserQuestionRequestParams,
  CLAUDE_EXIT_PLAN_MODE_TOOL_NAME,
  CLAUDE_SANDBOX_NETWORK_TOOL_NAME,
  CLAUDE_USER_QUESTION_TOOL_NAME,
  claudeExitPlanModeInputSchema,
  claudeSuggestedPermissionUpdateSchema,
  claudeUserQuestionInputSchema,
  toPendingInteractionPermissionProfile,
} from "../interactive-contract.js";

const promptInputItemSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("text"),
    text: z.string(),
  }),
  z.object({
    type: z.literal("image"),
    url: z.string(),
  }),
  z.object({
    type: z.literal("localImage"),
    path: z.string(),
  }),
  z.object({
    type: z.literal("localFile"),
    path: z.string(),
    name: z.string().optional(),
    sizeBytes: z.number().optional(),
    mimeType: z.string().optional(),
  }),
]);

const CLAUDE_PROVIDER_SUBAGENT_TOOL_NAMES = new Set(CLAUDE_SUBAGENT_TOOLS);
const CLAUDE_WORKFLOW_TOOL_NAME = "Workflow";

interface BridgeEventNotification {
  jsonrpc: "2.0";
  method: string;
  params: Record<string, unknown>;
}

interface ThreadIdRef {
  current: string;
}

interface CurrentThreadSessionArgs {
  sessionSerial: number;
  threadId: string;
}

interface CreateSdkCallbackArgs {
  sessionSerial: number;
  threadIdRef: ThreadIdRef;
}

interface PendingInteractiveRequestBase {
  itemId: string;
  resolve: (value: PermissionResult) => void;
  payload: PendingInteractionPayload;
  /** Sends it to the host; null once sent. The host takes one interaction per thread, so parallel tool calls wait here in order (#4192). */
  sendToHost: (() => void) | null;
}

interface PendingPermissionRequest extends PendingInteractiveRequestBase {
  kind: "permission_request";
  originalInput: Record<string, unknown>;
  toolName: string;
}

interface PendingUserQuestionRequest extends PendingInteractiveRequestBase {
  kind: "user_question";
}

type PendingInteractiveRequest =
  | PendingPermissionRequest
  | PendingUserQuestionRequest;

interface ClaudeSessionRestart {
  reason: string;
  showRuntimeNote: boolean;
}

interface ThreadSession {
  contextUsageCollector: ClaudeContextUsageCollector;
  session: SdkSession;
  attachment: ThreadAttachment;
  sessionSerial: number;
  /** Set when Claude's init reports a non-bypass mode even though we asked for bypassPermissions (e.g. disableBypassPermissionsMode). */
  bypassDisabledByClaude?: boolean;
  /** From Claude's init: this Claude Code reads no other input, hook answers included, while a context-usage request runs (#3718). */
  contextUsageBlocksInput?: boolean;
  closing: boolean;
  /** Why Cloudroom is ending this session: its remaining tool calls are denied with it. */
  closeReason?: string;
  restartBeforeNextTurn: ClaudeSessionRestart | null;
  appliedAutoCompactWindow?: string;
  recoveryHintRaisedThisTurn: "authRequired" | "rateLimited" | null;
  streamEnded: boolean;
  /** Claude is between a prompt, or a turn it started itself, and that turn's result. */
  turnRunning: boolean;
  /** Set while a stopped turn winds down. Called on its result; its other messages are dropped. */
  interruptedTurn: (() => void) | null;
  /** Set while a human steer cuts off the previous turn so its aborted result does not fail the turn. */
  steerInterrupt: { nextPromptId: string } | null;
  /** Turn setup runs one at a time, so a stopped setup still in flight never overtakes the next turn's. */
  turnSetup: Promise<void>;
  /** Set while a new turn is still being set up: a Stop waiting behind it calls this. */
  cancelTurnSetup: (() => void) | null;
  translator: ClaudeDeltaTranslator;
  pendingInteractiveRequests: Map<string | number, PendingInteractiveRequest>;
  permissionEscalationByAgentId: Map<string, PermissionEscalation | null>;
  permissionEscalationByPromptId: Map<string, PermissionEscalation | null>;
  /** Steers Claude hasn't started, by prompt ID: visible text, and whether Claude said it queued it (#2137). */
  unstartedSteers: Map<string, { preview: string; queued: boolean }>;
  permissionEscalationBySubagentParentToolUseId: Map<
    string,
    PermissionEscalation | null
  >;
  permissionEscalationByToolUseId: Map<string, PermissionEscalation | null>;
}

interface ThreadAttachment {
  envSignature: string;
  sessionConstructionConfig: SessionConstructionConfig;
  sessionOptions: SdkSessionOptions;
  closing: boolean;
  residentSession: ThreadSession | null;
  permissionEscalation: PermissionEscalation | null;
  permissionMode: ClaudePermissionMode;
  liveSettings: ClaudeLiveSessionSettings;
  approvedPlanPermissionMode: ClaudePermissionMode;
  providerThreadId?: string;
  /** Hosts the user picked "Allow for session" for on a sandbox network ask. */
  sandboxNetworkHosts: Set<string>;
  threadIdRef: ThreadIdRef;
}

interface CreateThreadAttachmentArgs {
  permissionEscalation: PermissionEscalation | null;
  permissionMode: ClaudePermissionMode;
  liveSettings: ClaudeLiveSessionSettings;
  approvedPlanPermissionMode: ClaudePermissionMode;
  providerThreadId?: string;
  sessionConstructionConfig: SessionConstructionConfig;
  sessionOptions: SdkSessionOptions;
  threadIdRef: ThreadIdRef;
}

type CanonicalTurnStartParams = z.infer<typeof canonicalTurnStartParamsSchema>;
type CanonicalTurnSteerParams = z.infer<typeof canonicalTurnSteerParamsSchema>;

interface CanonicalTurnAcceptance {
  clientRequestId: CanonicalTurnStartParams["clientRequestId"];
  providerThreadId: string;
}

interface SessionConstructionConfig {
  config: ThreadResumeParams["config"];
  dynamicTools: ThreadResumeParams["dynamicTools"];
  sessionOptions: Omit<
    BuildSessionOptionsArgs,
    "memoryEnabled" | "model" | "reasoningLevel" | "workflowsEnabled"
  >;
}

interface ClaudeLiveSessionSettings {
  autoCompactWindow?: string;
  memoryEnabled: boolean;
  model?: string;
  providerSubagentsEnabled: boolean;
  reasoningLevel?: ReasoningLevel;
  workflowsEnabled: boolean;
}

type SessionConstructionParams =
  | ThreadStartParams
  | ThreadResumeParams
  | ThreadForkParams;

interface ReplaceThreadSessionArgs {
  attachment: ThreadAttachment;
  providerThreadId: string;
  restart: ClaudeSessionRestart;
  threadId: string;
  threadSession: ThreadSession;
}

interface ReplaceThreadSessionBeforeNextTurnArgs {
  attachment: ThreadAttachment;
  restart: ClaudeSessionRestart;
  threadId: string;
  threadSession: ThreadSession;
}

interface ClaudeCodeThreadStopResult {
  ok: true;
  /** Claude is still running, idle, and takes the thread's next turn. */
  sessionKept?: true;
}

interface BuildInteractiveRequestParamsArgs {
  providerThreadId: string;
  threadId: string;
  toolName: string;
  toolUseId: string;
  input: Record<string, unknown>;
  decisionReason: string | undefined;
  promptText: string | undefined;
  suggestions: ClaudeSuggestedPermissionUpdate[] | undefined;
}

interface ForwardInteractiveRequestArgs extends BuildInteractiveRequestParamsArgs {
  signal: AbortSignal;
}

interface BuildUserQuestionRequestParamsArgs {
  input: ClaudeUserQuestionInput;
  providerThreadId: string;
  threadId: string;
  toolUseId: string;
}

interface ForwardUserQuestionRequestArgs extends BuildUserQuestionRequestParamsArgs {
  signal: AbortSignal;
}

let sessionSerialCounter = 0;
let interactiveRequestIdCounter = 0;

function nextInteractiveRequestId(): string {
  interactiveRequestIdCounter += 1;
  return `interaction-${interactiveRequestIdCounter}`;
}
let configuredSkillRoots: ClaudeCodeSkillRoot[] | null = null;
let skillPluginsRoot: string | null = null;
let bridgeDataDir: string | null = null;

function assembleSkillPlugins(
  roots: readonly { id: string; path: string }[],
): ClaudeCodeSkillRoot[] {
  const takenNames = new Map<string, string>();
  const assembled: ClaudeCodeSkillRoot[] = [];
  for (const root of roots) {
    try {
      assembled.push({
        id: root.id,
        localPluginPath: ensureClaudeSkillPlugin({
          pluginsRoot: requireSkillPluginsRoot(),
          root: { id: root.id, path: root.path },
          takenNames,
        }),
      });
    } catch (error) {
      process.stderr.write(
        `claude bridge: skipping injected skill root "${root.id}": could not assemble its plugin: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  }
  return assembled;
}

function requireSkillPluginsRoot(): string {
  if (skillPluginsRoot === null) {
    skillPluginsRoot = createClaudeSkillPluginsRoot(bridgeDataDir ?? undefined);
  }
  return skillPluginsRoot;
}

const THREAD_STOP_CLOSE_TIMEOUT_MS = 4_000;
const TURN_INTERRUPT_TIMEOUT_MS = 2_000;
// Claude reads an interrupt only after a running MCP refresh (#2144).
const MCP_REFRESH_STOP_WAIT_MS = 5_000;
/** Same text as `UNDELIVERED_MESSAGE_WARNING` in @cloudroom/domain (the bridge test checks). */
const UNDELIVERED_MESSAGE_WARNING =
  "May not have been delivered: the agent stopped before reading it";
const THREAD_STOPPED_MESSAGE =
  "Thread stopped while awaiting permission approval";
const CLAUDE_CHROME_SETTING_RESTART_REASON = "Claude in Chrome setting changed";

/** Claude reads this as the tool's result: it must never pass for the user's rejection (#878). */
function buildCloudroomCancelMessage(reason: string): string {
  return `Cloudroom cancelled this tool call; the user did not reject it. Do not retry it; wait for the user's next message. Reason: ${reason}`;
}

const { send, sendResult, sendError } = createBridgeIo<
  BridgeEventNotification | BridgeToolCallRequest
>();

const threadAttachments = new Map<string, ThreadAttachment>();
const closingSessions = new Map<string, Promise<void>>();
/** Threads with a Stop on its way: the one new turn that gets here first ends at once. */
const stopRequestedThreadIds = new Set<string>();
const unconfirmedSessionStops = new Map<string, Set<ThreadSession>>();
const toolCallTracker = createPendingToolCallTracker({ sendToolCall: send });
const { forwardToolCall, handleToolCallResponse } = toolCallTracker;

function resolvePendingSessionWork(
  threadSession: ThreadSession,
  message: string,
  notifyHost = true,
): void {
  toolCallTracker.resolvePendingToolCalls(threadSession, message);
  resolvePendingInteractiveRequests(threadSession, message, notifyHost);
}

function applyChromeSetting(
  attachment: ThreadAttachment,
  enabled: boolean | undefined,
): void {
  const sessionOptions = attachment.sessionConstructionConfig.sessionOptions;
  if (enabled === undefined || sessionOptions.chromeEnabled === enabled) {
    return;
  }
  sessionOptions.chromeEnabled = enabled;
  const extraArgs = buildChromeExtraArgs(enabled);
  if (extraArgs) {
    attachment.sessionOptions.extraArgs = extraArgs;
  } else {
    delete attachment.sessionOptions.extraArgs;
  }
  if (attachment.residentSession) {
    attachment.residentSession.restartBeforeNextTurn = {
      reason: CLAUDE_CHROME_SETTING_RESTART_REASON,
      showRuntimeNote: false,
    };
  }
}

// Claude fixes its tool list when it starts, so turning native subagents on or
// off rebuilds the session before the next turn (#3499).
function applySubagentSetting(
  attachment: ThreadAttachment,
  enabled: boolean | undefined,
): void {
  const sessionOptions = attachment.sessionConstructionConfig.sessionOptions;
  if (
    enabled === undefined ||
    sessionOptions.providerSubagentsEnabled === enabled
  ) {
    return;
  }
  sessionOptions.providerSubagentsEnabled = enabled;
  attachment.sessionOptions.disallowedTools =
    buildDisallowedTools(sessionOptions);
  attachment.sessionOptions.env = buildSessionEnv(
    readConfigEnvOverrides(attachment.sessionConstructionConfig.config),
    enabled,
  );
  if (attachment.residentSession) {
    attachment.residentSession.restartBeforeNextTurn ??= {
      reason: "Claude Code subagent setting changed",
      showRuntimeNote: false,
    };
  }
}

// The trustd flag follows the user's Claude settings and account, which can
// change mid-thread, so recheck it each turn and rebuild when it flips (#1117).
function applyTrustdSetting(attachment: ThreadAttachment): void {
  const sandbox = attachment.sessionOptions.sandbox;
  if (!sandbox) return;
  const allow = claudeSettingsAllowTrustd(
    attachment.sessionOptions.env ?? process.env,
  );
  if (allow === (sandbox.enableWeakerNetworkIsolation === true)) return;
  const { enableWeakerNetworkIsolation: _, ...rest } = sandbox;
  attachment.sessionOptions.sandbox = allow
    ? { ...rest, enableWeakerNetworkIsolation: true }
    : rest;
  if (attachment.residentSession) {
    attachment.residentSession.restartBeforeNextTurn ??= {
      reason:
        "Claude sandbox settings changed; the session was rebuilt to apply them.",
      showRuntimeNote: false,
    };
  }
}

// Claude fixes the permission mode and sandbox when a session starts, so a
// mode change mid-thread rebuilds the session before the next message.
function applyPermissionSetting(
  attachment: ThreadAttachment,
  params: TurnStartParams | TurnSteerParams,
): void {
  const { permissionMode, permissionScope } = params;
  const current = attachment.sessionConstructionConfig.sessionOptions;
  if (
    permissionMode === undefined ||
    permissionScope === undefined ||
    (permissionMode === attachment.approvedPlanPermissionMode &&
      permissionScope === current.permissionScope)
  ) {
    return;
  }
  // Plan mode stays on; the new mode applies once the plan is approved.
  const liveMode =
    attachment.permissionMode === "plan" ? "plan" : permissionMode;
  const sessionOptions = {
    ...current,
    additionalWorkspaceWriteRoots: params.additionalWorkspaceWriteRoots,
    approvedPlanPermissionMode: permissionMode,
    permissionMode: liveMode,
    permissionScope,
  };
  attachment.sessionConstructionConfig = {
    ...attachment.sessionConstructionConfig,
    sessionOptions,
  };
  attachment.permissionMode = liveMode;
  attachment.approvedPlanPermissionMode = permissionMode;
  delete attachment.sessionOptions.sandbox;
  delete attachment.sessionOptions.additionalDirectories;
  Object.assign(
    attachment.sessionOptions,
    buildPermissionSessionOptions(
      sessionOptions,
      attachment.sessionOptions.env ?? process.env,
    ),
  );
  if (attachment.residentSession) {
    attachment.residentSession.restartBeforeNextTurn = {
      reason: "Permission mode changed",
      showRuntimeNote: false,
    };
  }
}

function createForwardToolCall(getThreadId: () => string): ToolCallForwarder {
  return (toolName, args) => {
    const threadId = getThreadId();
    const attachment = threadAttachments.get(threadId);
    const threadSession = attachment?.residentSession;
    if (
      !attachment ||
      attachment.closing ||
      !threadSession ||
      threadSession.closing
    ) {
      return Promise.resolve({
        content: "Thread session not found",
        isError: true,
      });
    }
    return forwardToolCall({
      arguments: args,
      providerThreadId: attachment.providerThreadId ?? threadId,
      scope: threadSession,
      threadId,
      toolName,
    });
  };
}

async function closeThreadSession(args: {
  graceful?: boolean;
  gracefulTimeoutMs?: number;
  message: string;
  notifyHost?: boolean;
  threadId: string;
}): Promise<void> {
  const existingClose = closingSessions.get(args.threadId);
  if (existingClose) {
    return existingClose;
  }

  const attachment = threadAttachments.get(args.threadId);
  if (!attachment) {
    return retryUnconfirmedSessionStops(args.threadId);
  }

  attachment.closing = true;
  stopRequestedThreadIds.delete(args.threadId);
  const threadSession = attachment.residentSession;
  if (threadSession) {
    threadSession.closing = true;
    threadSession.closeReason = args.message;
    resolvePendingSessionWork(
      threadSession,
      args.message,
      args.notifyHost === true,
    );
  }
  const closePromise = Promise.resolve()
    .then(async () => {
      if (threadSession) {
        await closeClaudeThreadSession(
          threadSession,
          args.graceful !== false,
          args.gracefulTimeoutMs,
        ).catch((error: unknown) => {
          if (process.platform === "win32") {
            holdUnconfirmedSessionStop(args.threadId, threadSession);
            warnSessionStopFailed(args.threadId, error);
          }
          throw error;
        });
        sendEndedTasks(args.threadId, threadSession);
      }
      await retryUnconfirmedSessionStops(args.threadId);
    })
    .then(
      () => {
        if (threadAttachments.get(args.threadId) === attachment) {
          threadAttachments.delete(args.threadId);
        }
      },
      (error: unknown) => {
        // The host keeps a thread whose stop failed, so it stays attached
        // with no Claude running, and its next turn resumes the session.
        attachment.closing = false;
        attachment.residentSession = null;
        throw error;
      },
    )
    .finally(() => {
      closingSessions.delete(args.threadId);
    });
  closingSessions.set(args.threadId, closePromise);
  return closePromise;
}

function holdUnconfirmedSessionStop(
  threadId: string,
  threadSession: ThreadSession,
): void {
  const sessions = unconfirmedSessionStops.get(threadId) ?? new Set();
  sessions.add(threadSession);
  unconfirmedSessionStops.set(threadId, sessions);
}

/**
 * A stopped Claude's background commands, agents, and workflows ended with
 * it. The next Claude can't see them, so nothing else would end them (#2228).
 */
function sendEndedTasks(threadId: string, threadSession: ThreadSession): void {
  sendThreadDeltas(
    threadId,
    threadSession.translator.buildEndedTaskDeltas(threadId),
  );
}

/**
 * Stops this thread's earlier Claudes again until each stop is confirmed.
 * Before a turn, tools an earlier Claude left behind (a dev server) don't
 * block it once that Claude is seen to have exited: they can run for hours,
 * and a restart would forget them anyway. They stay held, so later stops still
 * retry, but the new Claude can't see their tasks, so those end now (#3108).
 */
async function retryUnconfirmedSessionStops(
  threadId: string,
  beforeTurn = false,
): Promise<void> {
  const sessions = unconfirmedSessionStops.get(threadId);
  if (!sessions) return;
  const results = await Promise.allSettled(
    Array.from(sessions, async (held) => {
      await held.session.stop();
      sessions.delete(held);
      sendEndedTasks(threadId, held);
    }),
  );
  if (sessions.size === 0) unconfirmedSessionStops.delete(threadId);
  const failure = results.find(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (!failure) return;
  if ([...sessions].some((held) => held.session.isRunning())) {
    throw new Error(
      "An earlier Claude process for this thread is still running, and Cloudroom is stopping it. Try again in a moment.",
    );
  }
  if (beforeTurn && [...sessions].every((held) => held.session.claudeExited())) {
    // Before the next Claude's reset, so each task closes its own item.
    for (const held of sessions) sendEndedTasks(threadId, held);
    return;
  }
  const message =
    failure.reason instanceof Error
      ? failure.reason.message
      : String(failure.reason);
  throw new Error(`${message} Restart Cloudroom to try again.`);
}

async function closeThreadSessionsGracefully(message: string): Promise<void> {
  const closes = Array.from(threadAttachments.keys()).map((threadId) =>
    closeThreadSession({ graceful: true, message, threadId }),
  );
  if (process.platform === "win32") await Promise.allSettled(closes);
  else await Promise.all(closes);
}

async function closeReplacedThreadSession(threadId: string): Promise<void> {
  const attachment = threadAttachments.get(threadId);
  const close = closeThreadSession({
    graceful: false,
    message: "Thread session replaced while awaiting permission approval",
    notifyHost: true,
    threadId,
  });
  await (process.platform === "win32" ? close.catch(() => {}) : close);
  // A failed close keeps the old attachment; its replacement takes over now.
  if (threadAttachments.get(threadId) === attachment) {
    threadAttachments.delete(threadId);
  }
}

function shouldCacheClaudeSessionPermission(
  response: ClaudeInteractiveResponse,
): boolean {
  return (
    response.kind === "permission_request" &&
    response.behavior === "allow" &&
    (response.decisionClassification === "user_permanent" ||
      response.updatedPermissions !== undefined)
  );
}

function logBridgeError(message: string): void {
  process.stderr.write(`claude-code bridge: ${message}\n`);
}

function pushPromptInput(
  threadSession: ThreadSession,
  input: string,
  permissionEscalation: PermissionEscalation | null,
  steerPreview?: string,
  promptId: NonNullable<Parameters<SdkSession["pushInput"]>[1]> = randomUUID(),
): Promise<void> {
  threadSession.permissionEscalationByPromptId.set(
    promptId,
    permissionEscalation,
  );
  if (steerPreview !== undefined) {
    threadSession.unstartedSteers.set(promptId, { preview: steerPreview, queued: false });
  }
  return threadSession.session.pushInput(input, promptId).catch((error) => {
    threadSession.permissionEscalationByPromptId.delete(promptId);
    threadSession.unstartedSteers.delete(promptId);
    throw error;
  });
}

/** The steer's text as the timeline shows it: no skill expansion, nothing agent-only. */
function visibleSteerPreview(input: unknown): string {
  const text = (Array.isArray(input) ? input : [])
    .flatMap((raw: unknown) => {
      const item = promptInputItemSchema.safeParse(raw).data;
      const agentOnly = (raw as { visibility?: unknown }).visibility === "agent-only";
      return item?.type === "text" && !agentOnly ? [item.text] : [];
    })
    .join("\n");
  return text.length > 500 ? `${text.slice(0, 500)}…` : text;
}

/**
 * At a Stop, each steer Claude said it queued and hasn't started is marked:
 * Claude may drop it with the turn. Changes nothing Claude does. The server
 * keeps the mark only for a Stop someone chose (#2137).
 */
function warnUnstartedSteers(threadId: string, threadSession: ThreadSession): void {
  const queued = [...threadSession.unstartedSteers.values()].filter((steer) => steer.queued);
  threadSession.unstartedSteers.clear();
  sendThreadDeltas(
    threadId,
    queued.map((steer) => ({
      kind: "provider.warning" as const,
      category: "general" as const,
      summary: UNDELIVERED_MESSAGE_WARNING,
      ...(steer.preview ? { details: steer.preview } : {}),
      vouchedTurn: true,
    })),
  );
}

async function applyLiveSessionSettings(
  threadSession: ThreadSession,
  threadId: string,
  next: ClaudeLiveSessionSettings,
): Promise<void> {
  const current = threadSession.attachment.liveSettings;
  if (current.model !== next.model) {
    await threadSession.session.setModel(next.model);
    seedModelContextWindowHint(threadSession, threadId, next.model);
  }

  const windowChanged =
    threadSession.appliedAutoCompactWindow !== next.autoCompactWindow;
  if (
    current.memoryEnabled !== next.memoryEnabled ||
    current.reasoningLevel !== next.reasoningLevel ||
    current.workflowsEnabled !== next.workflowsEnabled ||
    windowChanged
  ) {
    const autoCompactWindow = windowChanged
      ? (next.autoCompactWindow ??
        (threadSession.appliedAutoCompactWindow !== undefined ? "" : undefined))
      : undefined;
    await threadSession.session.applyMutableSettings({
      effort:
        next.reasoningLevel === undefined
          ? undefined
          : toSdkEffort(next.reasoningLevel),
      settings: buildMutableFlagSettings({
        memoryEnabled: next.memoryEnabled,
        reasoningLevel: next.reasoningLevel,
        workflowsEnabled: next.workflowsEnabled,
        ...(autoCompactWindow !== undefined ? { autoCompactWindow } : {}),
      }),
    });
    if (windowChanged) {
      threadSession.appliedAutoCompactWindow = next.autoCompactWindow;
    }
  }

  threadSession.attachment.liveSettings = next;
}

function sendThreadDeltas(
  threadId: string,
  deltas: readonly ThreadDelta[],
): void {
  if (deltas.length === 0) {
    return;
  }
  send({
    jsonrpc: "2.0",
    method: THREAD_DELTA_NOTIFICATION_METHOD,
    params: { threadId, deltas: [...deltas] },
  });
}

function sendSessionReset(threadId: string): void {
  sendThreadDeltas(threadId, [
    { kind: "session.reset" },
    {
      kind: "contextWindow",
      used: null,
      estimated: true,
      attach: "currentOrLast",
    },
  ]);
}

function emitForSession(
  threadSession: ThreadSession,
  threadId: string,
  method: string,
  params: Record<string, unknown>,
): void {
  const deltas = threadSession.translator.translate(
    { jsonrpc: "2.0", method, params },
    { threadId },
  );
  sendThreadDeltas(threadId, deltas);
  for (const delta of deltas) {
    if (delta.kind === "provider.error" && delta.willRetry !== true) {
      const category = delta.errorInfo?.category;
      // A Claude process that lived through a network drop can keep a dead
      // connection pool after the network is back (anthropics/claude-code#89552),
      // so the next turn starts a fresh process on the same session.
      if (category === "connection-failed") {
        threadSession.restartBeforeNextTurn = {
          reason: "Thread session replaced after a network failure",
          showRuntimeNote: false,
        };
      }
      const kind =
        category === "unauthorized"
          ? "authRequired"
          : category === "rate-limit"
            ? "rateLimited"
            : null;
      if (kind !== null) {
        emitTerminalAccountErrorHint(
          threadSession,
          threadId,
          kind,
          delta.detail ?? delta.message,
        );
      }
    }
    if (delta.kind === "turn.boundary" || delta.kind === "session.reset") {
      threadSession.recoveryHintRaisedThisTurn = null;
      // Some turns end without a result message.
      threadSession.turnRunning = false;
    }
  }
}

function emitTerminalAccountErrorHint(
  threadSession: ThreadSession,
  threadId: string,
  kind: "authRequired" | "rateLimited",
  message: string,
): void {
  if (threadSession.recoveryHintRaisedThisTurn === kind) {
    return;
  }
  threadSession.recoveryHintRaisedThisTurn = kind;
  send({
    jsonrpc: "2.0",
    method: BRIDGE_NOTIFICATION_METHODS.providerRecovery,
    params: {
      threadId,
      kind,
      message,
      retryable: false,
    },
  });
}

function getAssistantMessageErrorText(message: SDKMessage): string {
  if (message.type === "assistant") {
    const text = message.message.content
      .flatMap((block) => (block.type === "text" ? [block.text] : []))
      .join("\n")
      .trim();
    if (text.length > 0) {
      return text;
    }
    return `Claude reported ${message.error ?? "an account error"}`;
  }
  return "Claude reported an account error";
}

function getAssistantMessageRecoveryKind(
  message: SDKMessage,
): "authRequired" | "rateLimited" | null {
  if (message.type !== "assistant") {
    return null;
  }
  switch (message.error) {
    case "authentication_failed":
    case "oauth_org_not_allowed":
      return "authRequired";
    case "rate_limit":
      return requiresUsageCredits(getAssistantMessageErrorText(message))
        ? null
        : "rateLimited";
    default:
      return null;
  }
}

function emitSessionError(
  threadSession: ThreadSession,
  threadId: string,
  message: string,
): void {
  if (threadSession.translator.hasOpenTurn(threadId)) {
    emitForSession(threadSession, threadId, "error", { threadId, message });
  }
  send({
    jsonrpc: "2.0",
    method: BRIDGE_NOTIFICATION_METHODS.error,
    params: {
      threadId,
      providerThreadId: threadSession.attachment.providerThreadId ?? threadId,
      message,
    },
  });
}

/**
 * A closing session's failed stop is only a warning. The bridge `error`
 * notification would fail the thread's next turn before it starts (#1364).
 */
function warnSessionStopFailed(threadId: string, error: unknown): void {
  sendThreadDeltas(threadId, [
    {
      kind: "provider.warning",
      category: "general",
      summary: error instanceof Error ? error.message : String(error),
    },
  ]);
}

function emitSessionReplacement(args: {
  providerThreadId: string | null;
  reason: string;
  showRuntimeNote?: boolean;
  threadId: string;
  threadSession: ThreadSession;
}): void {
  sendThreadDeltas(
    args.threadId,
    args.threadSession.translator.buildSessionSettlementDeltas(args.threadId),
  );
  send({
    jsonrpc: "2.0",
    method: BRIDGE_NOTIFICATION_METHODS.sessionReplaced,
    params: {
      threadId: args.threadId,
      providerThreadId: args.providerThreadId,
      reason: args.reason,
      contextLost: false,
      showRuntimeNote: args.showRuntimeNote ?? false,
    },
  });
}

function emitCanonicalTurnInputAccepted(
  threadSession: ThreadSession,
  acceptance: CanonicalTurnAcceptance,
  threadId: string,
  openTurn: boolean,
): void {
  threadSession.contextUsageCollector.invalidate();
  sendThreadDeltas(
    threadId,
    threadSession.translator.acceptInput(threadId, acceptance.clientRequestId, {
      openTurn,
    }),
  );
}

function sendThreadIdentity(threadId: string, providerThreadId: string): void {
  send({
    jsonrpc: "2.0",
    method: "thread/identity",
    params: {
      threadId,
      providerThreadId,
      sessionRestorable: true,
    },
  });
}

function nextSessionSerial(): number {
  sessionSerialCounter += 1;
  return sessionSerialCounter;
}

function toSessionConstructionConfig(
  params: SessionConstructionParams,
): SessionConstructionConfig {
  return {
    config: stripLiveFlagConfig(params.config),
    dynamicTools: params.dynamicTools,
    sessionOptions: {
      additionalWorkspaceWriteRoots: params.additionalWorkspaceWriteRoots,
      approvedPlanPermissionMode: params.approvedPlanPermissionMode,
      baseInstructions: params.baseInstructions,
      chromeEnabled: params.chromeEnabled,
      claudeAiConnectorsEnabled: params.claudeAiConnectorsEnabled,
      cwd: params.cwd,
      disallowedTools: params.disallowedTools,
      instructionMode: params.instructionMode,
      permissionMode: params.permissionMode,
      permissionScope: params.permissionScope,
      plugins: params.plugins,
      providerSubagentsEnabled: params.providerSubagentsEnabled ?? true,
    },
  };
}

function toInitialLiveSessionSettings(
  params: SessionConstructionParams,
): ClaudeLiveSessionSettings {
  const autoCompactWindow = readAutoCompactWindow(params.config);
  return {
    ...(autoCompactWindow !== undefined ? { autoCompactWindow } : {}),
    memoryEnabled: params.memoryEnabled ?? true,
    ...(params.model !== undefined ? { model: params.model } : {}),
    providerSubagentsEnabled: params.providerSubagentsEnabled ?? true,
    ...(params.reasoningLevel !== undefined
      ? { reasoningLevel: params.reasoningLevel }
      : {}),
    workflowsEnabled: params.workflowsEnabled,
  };
}

function withTurnLiveSessionSettings(
  current: ClaudeLiveSessionSettings,
  params: TurnStartParams | TurnSteerParams,
): ClaudeLiveSessionSettings {
  const model = params.model ?? current.model;
  const reasoningLevel = params.reasoningLevel ?? current.reasoningLevel;
  const autoCompactWindow =
    "config" in params && params.config !== undefined
      ? readAutoCompactWindow(params.config)
      : current.autoCompactWindow;
  return {
    ...(autoCompactWindow !== undefined ? { autoCompactWindow } : {}),
    memoryEnabled: params.memoryEnabled ?? current.memoryEnabled,
    ...(model !== undefined ? { model } : {}),
    providerSubagentsEnabled:
      params.providerSubagentsEnabled ?? current.providerSubagentsEnabled,
    ...(reasoningLevel !== undefined ? { reasoningLevel } : {}),
    workflowsEnabled: params.workflowsEnabled ?? current.workflowsEnabled,
  };
}

function seedModelContextWindowHint(
  threadSession: ThreadSession,
  threadId: string,
  model: string | undefined,
): void {
  if (model === undefined) {
    return;
  }
  threadSession.translator.setClaudeModelContextWindowHint(threadId, model);
}

function createThreadAttachment(
  args: CreateThreadAttachmentArgs,
): ThreadAttachment {
  const attachment: ThreadAttachment = {
    envSignature: environmentSignature(
      readConfigEnvOverrides(args.sessionConstructionConfig.config),
    ),
    sessionConstructionConfig: args.sessionConstructionConfig,
    sessionOptions: args.sessionOptions,
    closing: false,
    residentSession: null,
    permissionEscalation: args.permissionEscalation,
    permissionMode: args.permissionMode,
    liveSettings: args.liveSettings,
    approvedPlanPermissionMode: args.approvedPlanPermissionMode,
    ...(args.providerThreadId
      ? { providerThreadId: args.providerThreadId }
      : {}),
    sandboxNetworkHosts: new Set(),
    threadIdRef: args.threadIdRef,
  };
  attachment.residentSession = createThreadSession(attachment);
  const initialEnv = readConfigEnvOverrides(args.sessionConstructionConfig.config);
  settingsSignatures.set(attachment, settingsSignature(initialEnv));
  return attachment;
}

function createThreadSession(attachment: ThreadAttachment): ThreadSession {
  const sessionSerial = nextSessionSerial();
  const session = new SdkSession(
    attachment.sessionOptions,
    createOnSdkMessage({
      sessionSerial,
      threadIdRef: attachment.threadIdRef,
    }),
    createOnSdkDone({
      sessionSerial,
      threadIdRef: attachment.threadIdRef,
    }),
    // Its pending approval's deny doesn't interrupt (#878), so Claude goes on
    // with its queued tool calls: this session denies each one while closing.
    {
      hooks: [
        async () =>
          threadSession.closing
            ? {
                hookSpecificOutput: {
                  hookEventName: "PreToolUse",
                  permissionDecision: "deny",
                  permissionDecisionReason: buildCloudroomCancelMessage(
                    threadSession.closeReason ?? "Claude session closed",
                  ),
                },
              }
            : {},
      ],
    },
  );

  const translator = createClaudeDeltaTranslator({
    cwd: attachment.sessionConstructionConfig.sessionOptions.cwd,
    sandboxEnabled: attachment.sessionOptions.sandbox?.enabled === true,
  });
  translator.configureInjectedTools(
    (attachment.sessionConstructionConfig.dynamicTools ?? []).map((tool) => ({
      name: tool.name,
      ...(tool.presentation === undefined
        ? {}
        : { presentation: tool.presentation }),
    })),
  );
  const threadSession: ThreadSession = {
    contextUsageCollector: new ClaudeContextUsageCollector(),
    session,
    attachment,
    sessionSerial,
    closing: false,
    restartBeforeNextTurn: null,
    recoveryHintRaisedThisTurn: null,
    streamEnded: false,
    turnRunning: false,
    interruptedTurn: null,
    steerInterrupt: null,
    turnSetup: Promise.resolve(),
    cancelTurnSetup: null,
    translator,
    pendingInteractiveRequests: new Map(),
    permissionEscalationByAgentId: new Map(),
    permissionEscalationByPromptId: new Map(),
    unstartedSteers: new Map(),
    permissionEscalationBySubagentParentToolUseId: new Map(),
    permissionEscalationByToolUseId: new Map(),
  };
  seedModelContextWindowHint(
    threadSession,
    attachment.threadIdRef.current,
    attachment.liveSettings.model,
  );
  return threadSession;
}

function startResidentThreadSession(
  attachment: ThreadAttachment,
  resumeProviderThreadId?: string,
): ThreadSession {
  const threadSession = attachment.residentSession;
  if (!threadSession) {
    throw new Error("Claude thread attachment has no resident session");
  }
  try {
    threadSession.session.start(resumeProviderThreadId);
  } catch (error) {
    threadSession.closing = true;
    attachment.residentSession = null;
    throw error;
  }
  return threadSession;
}

function getTrackedPermissionEscalation(
  values: Map<string, PermissionEscalation | null>,
  key: string | undefined,
): PermissionEscalation | null | undefined {
  if (key === undefined || !values.has(key)) {
    return undefined;
  }
  return values.get(key) ?? null;
}

function resolvePermissionEscalationForWork(
  threadSession: ThreadSession,
  context: PermissionEscalationWorkContext,
): PermissionEscalation | null {
  const toolPermissionEscalation = getTrackedPermissionEscalation(
    threadSession.permissionEscalationByToolUseId,
    context.toolUseId,
  );
  if (toolPermissionEscalation !== undefined) {
    return toolPermissionEscalation;
  }

  const agentPermissionEscalation = getTrackedPermissionEscalation(
    threadSession.permissionEscalationByAgentId,
    context.agentId,
  );
  if (agentPermissionEscalation !== undefined) {
    return agentPermissionEscalation;
  }

  const promptPermissionEscalation = getTrackedPermissionEscalation(
    threadSession.permissionEscalationByPromptId,
    context.promptId,
  );
  return promptPermissionEscalation === undefined
    ? threadSession.attachment.permissionEscalation
    : promptPermissionEscalation;
}

function trackSdkAssistantPermissionEscalation(
  threadSession: ThreadSession,
  message: SDKMessage,
): void {
  if (message.type !== "assistant") {
    return;
  }

  const parentToolUseId = message.parent_tool_use_id ?? undefined;
  const parentPermissionEscalation = getTrackedPermissionEscalation(
    threadSession.permissionEscalationBySubagentParentToolUseId,
    parentToolUseId,
  );
  const permissionEscalation =
    parentPermissionEscalation === undefined
      ? threadSession.attachment.permissionEscalation
      : parentPermissionEscalation;

  for (const content of message.message.content) {
    if (content.type !== "tool_use") {
      continue;
    }
    threadSession.permissionEscalationByToolUseId.set(
      content.id,
      permissionEscalation,
    );
    if (CLAUDE_PROVIDER_SUBAGENT_TOOL_NAMES.has(content.name)) {
      threadSession.permissionEscalationBySubagentParentToolUseId.set(
        content.id,
        permissionEscalation,
      );
    }
  }
}

function buildSessionTrackingHooks(
  threadIdRef: ThreadIdRef,
): NonNullable<SdkSessionOptions["hooks"]> {
  const trackPermissionRequest: HookCallback = async (input, toolUseId) => {
    if (
      input.hook_event_name !== "PermissionRequest" ||
      toolUseId === undefined
    ) {
      return { continue: true };
    }
    const threadSession = threadAttachments.get(
      threadIdRef.current,
    )?.residentSession;
    if (threadSession) {
      threadSession.permissionEscalationByToolUseId.set(
        toolUseId,
        resolvePermissionEscalationForWork(threadSession, {
          ...(input.agent_id !== undefined ? { agentId: input.agent_id } : {}),
          ...(input.prompt_id !== undefined
            ? { promptId: input.prompt_id }
            : {}),
        }),
      );
    }
    return { continue: true };
  };

  const trackPreToolUse: HookCallback = async (input) => {
    if (input.hook_event_name !== "PreToolUse") {
      return { continue: true };
    }
    const threadSession = threadAttachments.get(
      threadIdRef.current,
    )?.residentSession;
    if (threadSession) {
      const permissionEscalation = resolvePermissionEscalationForWork(
        threadSession,
        {
          ...(input.agent_id !== undefined ? { agentId: input.agent_id } : {}),
          ...(input.prompt_id !== undefined
            ? { promptId: input.prompt_id }
            : {}),
        },
      );
      threadSession.permissionEscalationByToolUseId.set(
        input.tool_use_id,
        permissionEscalation,
      );
      if (CLAUDE_PROVIDER_SUBAGENT_TOOL_NAMES.has(input.tool_name)) {
        threadSession.permissionEscalationBySubagentParentToolUseId.set(
          input.tool_use_id,
          permissionEscalation,
        );
      }
      if (
        !threadSession.attachment.liveSettings.providerSubagentsEnabled &&
        CLAUDE_PROVIDER_SUBAGENT_TOOL_NAMES.has(input.tool_name)
      ) {
        return {
          continue: true,
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason:
              'Cloudroom has disabled Claude Code native subagents; use room-cli thread spawn instead. The user can allow them by turning off "Disable provider subagents" (subagentsDisabled) in the Claude Code provider settings.',
          },
        };
      }
      if (
        !threadSession.attachment.liveSettings.workflowsEnabled &&
        input.tool_name === CLAUDE_WORKFLOW_TOOL_NAME
      ) {
        return {
          continue: true,
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason:
              "Cloudroom has disabled the Claude Code Workflow tool.",
          },
        };
      }
    }
    return { continue: true };
  };

  const trackSubagentStart: HookCallback = async (input) => {
    if (input.hook_event_name !== "SubagentStart") {
      return { continue: true };
    }
    const threadSession = threadAttachments.get(
      threadIdRef.current,
    )?.residentSession;
    if (threadSession) {
      threadSession.permissionEscalationByAgentId.set(
        input.agent_id,
        resolvePermissionEscalationForWork(threadSession, {
          ...(input.prompt_id !== undefined
            ? { promptId: input.prompt_id }
            : {}),
        }),
      );
    }
    return { continue: true };
  };

  const clearSubagent: HookCallback = async (input) => {
    if (input.hook_event_name === "SubagentStop") {
      threadAttachments
        .get(threadIdRef.current)
        ?.residentSession?.permissionEscalationByAgentId.delete(input.agent_id);
    }
    return { continue: true };
  };

  const clearToolUse: HookCallback = async (input) => {
    if (
      input.hook_event_name === "PostToolUse" ||
      input.hook_event_name === "PostToolUseFailure" ||
      input.hook_event_name === "PermissionDenied"
    ) {
      threadAttachments
        .get(threadIdRef.current)
        ?.residentSession?.permissionEscalationByToolUseId.delete(
          input.tool_use_id,
        );
    }
    return { continue: true };
  };

  return {
    PermissionDenied: [{ hooks: [clearToolUse] }],
    PermissionRequest: [{ hooks: [trackPermissionRequest] }],
    PostToolUse: [{ hooks: [clearToolUse] }],
    PostToolUseFailure: [{ hooks: [clearToolUse] }],
    PreToolUse: [{ hooks: [trackPreToolUse] }],
    SubagentStart: [{ hooks: [trackSubagentStart] }],
    SubagentStop: [{ hooks: [clearSubagent] }],
  };
}

/** The last line of a pull request Claude opens, in place of its own "Generated with Claude Code" (ADR
 *  20261117-113618). Never on commits. Cloud uses the same line: `PR_FOOTER` in core/src/runtime/claude.rs. */
const PR_FOOTER = "Built with [Cloudroom](https://cloudroom.dev)";

function buildTrackedSessionOptions(
  params: SessionConstructionParams,
  env: NodeJS.ProcessEnv,
  threadIdRef: ThreadIdRef,
): SdkSessionOptions {
  const sessionOptions = buildSessionOptions(
    {
      ...toSessionConstructionConfig(params).sessionOptions,
      ...toInitialLiveSessionSettings(params),
    },
    env,
  );
  sessionOptions.hooks = buildSessionTrackingHooks(threadIdRef);
  if (params.stripAiCoAuthorsEnabled !== false) {
    sessionOptions.settings = {
      ...(typeof sessionOptions.settings === "object" ? sessionOptions.settings : {}),
      attribution: { commit: "", pr: PR_FOOTER },
    };
  }
  if (params.commandGuardEnabled !== false) {
    sessionOptions.hooks.PreToolUse!.unshift({
      matcher: "Bash",
      hooks: [async (input) => {
        if (input.hook_event_name !== "PreToolUse" || input.tool_name !== "Bash") return {};
        const command = (input.tool_input as { command?: unknown }).command;
        const reason = typeof command === "string" ? checkCommand(command) : "Cloudroom Command Guard could not inspect this command. Execution blocked.";
        return reason ? { hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: reason,
        } } : {};
      }],
    });
  }
  sessionOptions.recordThreadId = () => threadIdRef.current;
  return sessionOptions;
}

function replaceThreadSession(args: ReplaceThreadSessionArgs): ThreadSession {
  // A live Claude's restart ends its background work: say so, even when the
  // restart is otherwise quiet (#4559). Read first: the settlement marks it stopped.
  const restart =
    !args.threadSession.streamEnded &&
    args.threadSession.translator.runningTaskIds(args.threadId).length > 0
      ? {
          reason: `${args.restart.reason.replace(/\.?$/, ".")} Claude's running background commands and agents were stopped.`,
          showRuntimeNote: true,
        }
      : args.restart;
  args.threadSession.closing = true;
  args.threadSession.closeReason = restart.reason;
  resolvePendingSessionWork(args.threadSession, restart.reason);
  emitSessionReplacement({
    providerThreadId: args.providerThreadId,
    reason: restart.reason,
    showRuntimeNote: restart.showRuntimeNote,
    threadId: args.threadId,
    threadSession: args.threadSession,
  });
  if (process.platform === "win32") {
    holdUnconfirmedSessionStop(args.threadId, args.threadSession);
    void args.threadSession.session.stop().catch((error: unknown) => {
      warnSessionStopFailed(args.threadId, error);
    });
  } else {
    void args.threadSession.session.stop();
  }

  const replacementSession = createThreadSession(args.attachment);
  args.attachment.residentSession = replacementSession;
  startResidentThreadSession(args.attachment, args.providerThreadId);
  sendThreadIdentity(args.threadId, args.providerThreadId);
  sendSessionReset(args.threadId);
  return replacementSession;
}

function replaceThreadSessionBeforeNextTurn(
  args: ReplaceThreadSessionBeforeNextTurnArgs,
): ThreadSession | undefined {
  const providerThreadId =
    args.attachment.providerThreadId ??
    args.threadSession.session.getSessionId();
  if (!providerThreadId) {
    return undefined;
  }

  args.attachment.providerThreadId = providerThreadId;
  return replaceThreadSession({
    attachment: args.attachment,
    providerThreadId,
    restart: args.restart,
    threadId: args.threadId,
    threadSession: args.threadSession,
  });
}

async function getWritableThreadSession(
  threadId: string,
  intent: "new-turn" | "steer",
): Promise<ThreadSession | undefined> {
  const attachment = threadAttachments.get(threadId);
  if (!attachment || attachment.closing) {
    return undefined;
  }
  const threadSession = attachment.residentSession;
  if (!threadSession) {
    return intent === "new-turn"
      ? resumeMissingResidentSession(threadId, attachment)
      : undefined;
  }
  const replacement: ClaudeSessionRestart | null = threadSession.streamEnded
      ? {
          reason: "Thread session replaced after Claude SDK stream ended",
          showRuntimeNote: false,
        }
      : intent === "new-turn"
        ? threadSession.restartBeforeNextTurn
        : null;
  if (replacement === null) {
    return threadSession;
  }
  return replaceThreadSessionBeforeNextTurn({
    attachment,
    restart: replacement,
    threadId,
    threadSession,
  });
}

/**
 * An attachment with no Claude running (after a failed stop or start)
 * resumes its same Claude session once, on its next turn.
 */
async function resumeMissingResidentSession(
  threadId: string,
  attachment: ThreadAttachment,
): Promise<ThreadSession | undefined> {
  const providerThreadId = attachment.providerThreadId;
  if (!providerThreadId) return undefined;
  await retryUnconfirmedSessionStops(threadId, true);
  if (threadAttachments.get(threadId) !== attachment || attachment.closing) {
    return undefined;
  }
  if (attachment.residentSession) return attachment.residentSession;
  attachment.residentSession = createThreadSession(attachment);
  const threadSession = startResidentThreadSession(
    attachment,
    providerThreadId,
  );
  sendThreadIdentity(threadId, providerThreadId);
  sendSessionReset(threadId);
  return threadSession;
}

function getAuthenticationFailureRestartReason(
  message: SDKMessage,
): string | null {
  if (message.type !== "assistant") {
    return null;
  }
  switch (message.error) {
    case "authentication_failed":
      return "Claude session restarted after authentication failed";
    case "oauth_org_not_allowed":
      return "Claude session restarted after OAuth organization authorization failed";
    default:
      return null;
  }
}

/** Claude Code 2.1.304 answers context-usage requests beside its other input; older ones block it. Unknown: false. */
function contextUsageBlocksInput(version: unknown): boolean {
  try {
    return (
      typeof version === "string" && compareVersions(version, "2.1.304") < 0
    );
  } catch {
    return false;
  }
}

function getCurrentThreadSession(
  args: CurrentThreadSessionArgs,
): ThreadSession | undefined {
  const threadSession = threadAttachments.get(args.threadId)?.residentSession;
  if (
    !threadSession ||
    threadSession.closing ||
    threadSession.sessionSerial !== args.sessionSerial
  ) {
    return undefined;
  }
  return threadSession;
}

function resultUserUuids(message: SDKMessage): string[] {
  const raw = message as {
    user_message_uuid?: unknown;
    user_message_uuids?: unknown;
  };
  const ids: string[] = [];
  if (Array.isArray(raw.user_message_uuids)) {
    for (const id of raw.user_message_uuids) {
      if (typeof id === "string") ids.push(id);
    }
  }
  if (typeof raw.user_message_uuid === "string") {
    ids.push(raw.user_message_uuid);
  }
  return ids;
}

function createOnSdkMessage(
  args: CreateSdkCallbackArgs,
): (message: SDKMessage) => void {
  return (message: SDKMessage) => {
    const threadSession = getCurrentThreadSession({
      sessionSerial: args.sessionSerial,
      threadId: args.threadIdRef.current,
    });
    if (!threadSession) return;
    const lifecycle = message as { type?: string; command_uuid?: unknown; state?: unknown };
    const steer =
      lifecycle.type === "command_lifecycle" && typeof lifecycle.command_uuid === "string"
        ? threadSession.unstartedSteers.get(lifecycle.command_uuid)
        : undefined;
    if (steer && lifecycle.state === "queued") steer.queued = true;
    else if (steer) threadSession.unstartedSteers.delete(lifecycle.command_uuid as string);
    if (
      threadSession.steerInterrupt !== null &&
      lifecycle.type === "command_lifecycle" &&
      lifecycle.command_uuid === threadSession.steerInterrupt.nextPromptId &&
      lifecycle.state !== "queued"
    ) {
      threadSession.steerInterrupt = null;
    }
    if (message.type === "result") {
      const uuids = resultUserUuids(message);
      if (
        threadSession.interruptedTurn === null &&
        threadSession.steerInterrupt !== null &&
        !uuids.includes(threadSession.steerInterrupt.nextPromptId)
      ) {
        const steerStillQueued =
          threadSession.unstartedSteers.get(
            threadSession.steerInterrupt.nextPromptId,
          )?.queued === true;
        const isAbortResult =
          message.subtype !== "success" || message.is_error === true;
        if (isAbortResult || steerStillQueued) {
          // Swallow the cut-off turn's abort (or an earlier turn while Claude confirms the steer is still queued).
          if (!steerStillQueued) {
            threadSession.steerInterrupt = null;
          }
          sendThreadDeltas(
            args.threadIdRef.current,
            threadSession.translator.closeOpenStreamChannels(
              args.threadIdRef.current,
            ),
          );
          return;
        }
      }
      threadSession.steerInterrupt = null;
      threadSession.turnRunning = false;
    } else if (
      (message.type === "assistant" || message.type === "stream_event") &&
      message.parent_tool_use_id === null
    ) {
      threadSession.turnRunning = true;
    }
    if (threadSession.interruptedTurn !== null) {
      // The stopped turn is already settled; only its result still matters.
      if (message.type === "result") {
        threadSession.interruptedTurn();
        threadSession.interruptedTurn = null;
      }
      return;
    }
    if (
      message.type === "assistant" ||
      message.type === "user" ||
      message.type === "stream_event"
    ) {
      threadSession.contextUsageCollector.invalidate();
    }
    if (
      message.type === "system" &&
      message.subtype === "init" &&
      threadSession.attachment.permissionMode === "bypassPermissions" &&
      typeof message.permissionMode === "string" &&
      message.permissionMode !== "bypassPermissions"
    ) {
      threadSession.bypassDisabledByClaude = true;
    }
    if (message.type === "system" && message.subtype === "init") {
      threadSession.contextUsageBlocksInput = contextUsageBlocksInput(
        message.claude_code_version,
      );
    }
    const providerThreadId = message.session_id?.trim() ?? "";
    if (
      providerThreadId.length > 0 &&
      threadSession.attachment.providerThreadId !== providerThreadId
    ) {
      threadSession.attachment.providerThreadId = providerThreadId;
      sendThreadIdentity(args.threadIdRef.current, providerThreadId);
    }
    const authenticationFailureRestartReason =
      getAuthenticationFailureRestartReason(message);
    if (authenticationFailureRestartReason !== null) {
      threadSession.restartBeforeNextTurn = {
        reason: authenticationFailureRestartReason,
        showRuntimeNote: false,
      };
    }
    trackSdkAssistantPermissionEscalation(threadSession, message);
    emitForSession(threadSession, args.threadIdRef.current, "sdk/message", {
      threadId: args.threadIdRef.current,
      message,
    });
    // A running tool's progress shows nothing, but an empty batch keeps the
    // runtime's silence watchdog quiet. A subagent's API retry is no progress (#3600).
    if (
      message.type === "tool_progress" &&
      message.subagent_retry === undefined
    ) {
      send({
        jsonrpc: "2.0",
        method: THREAD_DELTA_NOTIFICATION_METHOD,
        params: { threadId: args.threadIdRef.current, deltas: [] },
      });
    }
    if (
      message.type === "result" ||
      (message.type === "system" && message.subtype === "compact_boundary")
    ) {
      if (message.type === "system") {
        sendThreadDeltas(args.threadIdRef.current, [
          {
            kind: "contextWindow",
            used: null,
            estimated: true,
            attach: "currentOrLast",
          },
        ]);
      }
      // A queued steer starts the next turn right after a result, and compaction runs mid-turn.
      // Claude Code before 2.1.304 reads none of that turn's hook answers until this request's
      // token counts return: on a hanging API, every tool call failed as "host client may be
      // unreachable" (#3718).
      if (providerThreadId && !threadSession.contextUsageBlocksInput) {
        void threadSession.contextUsageCollector.capture({
          read: () => threadSession.session.getContextUsage(),
          providerSessionId: providerThreadId,
          sessionModelContext: () =>
            threadSession.translator.getClaudeModelContextWindow(
              args.threadIdRef.current,
            ),
          isCurrent: () =>
            getCurrentThreadSession({
              sessionSerial: args.sessionSerial,
              threadId: args.threadIdRef.current,
            }) === threadSession && !threadSession.streamEnded,
          publish: (snapshot) =>
            sendThreadDeltas(args.threadIdRef.current, [
              {
                kind: "contextWindow",
                used: snapshot.usedTokens,
                size: snapshot.contextWindowTokens,
                estimated: snapshot.estimated,
                snapshot,
                attach: "currentOrLast",
              },
            ]),
        });
      }
      if (message.type === "result" && !threadSession.closing) {
        // Retry failed/needs-auth MCP servers while Claude is idle between turns,
        // never on the critical path of turn/start.
        void threadSession.session.reconnectMcpServers().catch((error) => {
          if (threadSession.closing || threadSession.streamEnded) return;
          logBridgeError(
            `Failed to check MCP servers: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      }
    }
    const recoveryKind = getAssistantMessageRecoveryKind(message);
    if (recoveryKind !== null) {
      emitTerminalAccountErrorHint(
        threadSession,
        args.threadIdRef.current,
        recoveryKind,
        getAssistantMessageErrorText(message),
      );
    }
  };
}

function createOnSdkDone(
  args: CreateSdkCallbackArgs,
): (error?: unknown) => void {
  return (error?: unknown) => {
    const threadSession = getCurrentThreadSession({
      sessionSerial: args.sessionSerial,
      threadId: args.threadIdRef.current,
    });
    if (!threadSession) return;

    threadSession.streamEnded = true;
    resolvePendingSessionWork(
      threadSession,
      "Claude SDK stream ended before pending work completed",
    );

    if (!error) {
      // A clean end with the turn still open would leave the thread active
      // forever (#1075). A normal result closes the turn first; Stop and
      // replacement mark the session closing, so it is not current above.
      if (threadSession.translator.hasOpenTurn(args.threadIdRef.current)) {
        emitSessionError(
          threadSession,
          args.threadIdRef.current,
          "Claude SDK stream ended before the turn finished",
        );
      }
      return;
    }

    const message = error instanceof Error ? error.message : String(error);

    emitSessionError(threadSession, args.threadIdRef.current, message);
  };
}

function findSessionByPendingInteractiveRequest(
  id: string | number,
): ThreadSession | undefined {
  for (const attachment of threadAttachments.values()) {
    const threadSession = attachment.residentSession;
    if (threadSession?.pendingInteractiveRequests.has(id)) {
      return threadSession;
    }
  }

  return undefined;
}

function sendInteractiveRequestCancelled(requestId: string | number): void {
  send({
    jsonrpc: "2.0",
    method: "notifications/cancelled",
    params: { requestId },
  });
}

/** Sends the oldest waiting request once the one the host has is done. */
function sendNextInteractiveRequest(threadSession: ThreadSession): void {
  const [next] = threadSession.pendingInteractiveRequests.values();
  const sendToHost = next?.sendToHost;
  if (!next || !sendToHost) return;
  next.sendToHost = null;
  sendToHost();
}

/** Drops a request Claude stopped waiting for. Only a sent one is cancelled on the host. */
function dropPendingInteractiveRequest(
  threadSession: ThreadSession,
  requestId: string | number,
): boolean {
  const pending = threadSession.pendingInteractiveRequests.get(requestId);
  if (!pending) return false;
  threadSession.pendingInteractiveRequests.delete(requestId);
  if (pending.sendToHost === null) sendInteractiveRequestCancelled(requestId);
  sendNextInteractiveRequest(threadSession);
  return true;
}

function resolvePendingInteractiveRequests(
  threadSession: ThreadSession,
  message: string,
  notifyHost: boolean,
): void {
  // An interrupting deny makes Claude drop its message and record this and
  // every other unfinished tool call as "The user doesn't want to ..." (#878).
  // An ending session stops anyway, so only a kept one interrupts its turn.
  const interrupt = !threadSession.closing;
  for (const [requestId, pending] of threadSession.pendingInteractiveRequests) {
    threadSession.pendingInteractiveRequests.delete(requestId);
    if (notifyHost && pending.sendToHost === null) {
      sendInteractiveRequestCancelled(requestId);
    }
    pending.resolve({
      behavior: "deny",
      ...(interrupt ? { interrupt: true } : {}),
      message: buildCloudroomCancelMessage(message),
      toolUseID: pending.itemId,
    });
  }
}

async function closeClaudeThreadSession(
  threadSession: ThreadSession,
  graceful: boolean,
  gracefulTimeoutMs = THREAD_STOP_CLOSE_TIMEOUT_MS,
): Promise<void> {
  if (graceful) {
    await threadSession.session.closeGracefully(gracefulTimeoutMs);
  } else {
    await threadSession.session.stop();
  }
}

function buildSessionEnv(
  envOverrides: Record<string, string>,
  providerSubagentsEnabled: boolean,
): NodeJS.ProcessEnv {
  const sessionEnv: NodeJS.ProcessEnv = {
    ...withoutBridgeRuntimeEnv(process.env),
    ...envOverrides,
    CLAUDE_CODE_ENTRYPOINT: "cli",
  };
  // Claude can swap WebFetch for a `web-fetch` subagent, which the disabled-
  // subagents hook denies; keep the direct WebFetch tool instead (#1489).
  if (!providerSubagentsEnabled) sessionEnv.CLAUDE_CODE_WEB_FETCH_AGENT ??= "0";
  const tempDir = claudeTempDir(sessionEnv);
  if (tempDir) sessionEnv.CLAUDE_CODE_TMPDIR = tempDir;
  delete sessionEnv.CLAUDE_AGENT_SDK_CLIENT_APP;
  return withoutBlankAccountEnv(sessionEnv);
}

/** A blank account variable means "unset": it clears one the machine's own shell sets. */
export function withoutBlankAccountEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  for (const key of ACCOUNT_ENV_KEYS) if (env[key] === "") delete env[key];
  return env;
}

const AUTO_COMPACT_WINDOW_ENV = "CLAUDE_CODE_AUTO_COMPACT_WINDOW";
const ACCOUNT_ENV_KEYS = new Set([
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_SUBSCRIPTION_TYPE",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_SECURESTORAGE_CONFIG_DIR",
]);
const settingsSignatures = new WeakMap<ThreadAttachment, string>();
function settingsSignature(env: Readonly<Record<string, string>>): string {
  return environmentSignature(
    Object.fromEntries(Object.entries(env).filter(([key]) => !ACCOUNT_ENV_KEYS.has(key))),
  );
}

const sessionConfigEnvVarsSchema = z.record(z.string(), z.string());

function readRawConfigEnvOverrides(
  config: Record<string, unknown> | undefined,
): Record<string, string> {
  const parsed = sessionConfigEnvVarsSchema.safeParse(config?.["envVars"]);
  return parsed.success ? parsed.data : {};
}

function readAutoCompactWindow(
  config: Record<string, unknown> | undefined,
): string | undefined {
  const value = readRawConfigEnvOverrides(config)[AUTO_COMPACT_WINDOW_ENV];
  return value && value.length > 0 ? value : undefined;
}

/** Process-scoped env overrides; `CLAUDE_CODE_AUTO_COMPACT_WINDOW` applies live via `applyFlagSettings`. */
function readConfigEnvOverrides(
  config: Record<string, unknown> | undefined,
): Record<string, string> {
  const env = readRawConfigEnvOverrides(config);
  if (!(AUTO_COMPACT_WINDOW_ENV in env)) return env;
  const { [AUTO_COMPACT_WINDOW_ENV]: _live, ...rest } = env;
  return rest;
}

function stripLiveFlagConfig(
  config: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!config) return undefined;
  const { envVars: _rawEnv, ...other } = config;
  const envVars = readConfigEnvOverrides(config);
  const hasEnv = Object.keys(envVars).length > 0;
  if (!hasEnv && Object.keys(other).length === 0) return undefined;
  return hasEnv ? { ...other, envVars } : other;
}

function environmentSignature(env: Readonly<Record<string, string>>): string {
  return JSON.stringify(
    Object.entries(env).sort(([left], [right]) => left.localeCompare(right)),
  );
}

function applyTurnEnvironment(
  attachment: ThreadAttachment,
  config: TurnStartParams["config"],
): void {
  if (config === undefined) {
    return;
  }
  const envOverrides = readConfigEnvOverrides(config);
  const signature = environmentSignature(envOverrides);
  if (attachment.envSignature === signature) {
    return;
  }
  attachment.envSignature = signature;
  const settings = settingsSignature(envOverrides);
  const accountOnly = settingsSignatures.get(attachment) === settings;
  settingsSignatures.set(attachment, settings);
  attachment.sessionConstructionConfig = {
    ...attachment.sessionConstructionConfig,
    config: stripLiveFlagConfig(config),
  };
  attachment.sessionOptions.env = buildSessionEnv(
    envOverrides,
    attachment.sessionConstructionConfig.sessionOptions
      .providerSubagentsEnabled !== false,
  );
  if (attachment.residentSession) {
    attachment.residentSession.restartBeforeNextTurn = {
      reason: accountOnly
        ? "Switched Claude account; the session was rebuilt to use it."
        : "Execution settings changed; the Claude session was rebuilt to apply them.",
      showRuntimeNote: !accountOnly,
    };
  }
}

function parseClaudeSuggestedPermissionUpdates(
  value: unknown,
): ClaudeSuggestedPermissionUpdate[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }

  const parsedUpdates = value.flatMap((entry) => {
    const parsed = claudeSuggestedPermissionUpdateSchema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });

  return parsedUpdates.length > 0 ? parsedUpdates : undefined;
}

function buildInteractiveRequestParams(
  args: BuildInteractiveRequestParamsArgs,
): ClaudePermissionRequestApprovalParams {
  return {
    threadId: args.threadId,
    providerThreadId: args.providerThreadId,
    turnId: null,
    itemId: args.toolUseId,
    toolName: args.toolName,
    input: args.input,
    reason: args.decisionReason ?? args.promptText ?? null,
    permissions: toPendingInteractionPermissionProfile({
      toolName: args.toolName,
      suggestions: args.suggestions,
    }),
  };
}

function buildUserQuestionRequestParams(
  args: BuildUserQuestionRequestParamsArgs,
): ClaudeUserQuestionRequestParams {
  return {
    threadId: args.threadId,
    providerThreadId: args.providerThreadId,
    turnId: null,
    itemId: args.toolUseId,
    questions: args.input.questions,
  };
}

function decodePendingInteractiveResponse(
  pending: PendingInteractiveRequest,
  result: unknown,
): ClaudeInteractiveResponse | null {
  const outcome = claudeInteractionOutcomeSchema.safeParse({
    payload: pending.payload,
    resolution: result,
  });
  if (!outcome.success) {
    return null;
  }
  try {
    return buildClaudeInteractiveResponse(outcome.data);
  } catch {
    return null;
  }
}

function buildInteractivePermissionResult(
  pending: PendingInteractiveRequest,
  response: ClaudeInteractiveResponse,
): PermissionResult {
  switch (pending.kind) {
    case "permission_request":
      if (response.kind !== "permission_request") {
        return {
          behavior: "deny",
          message: "Interactive response kind mismatch",
          toolUseID: pending.itemId,
        };
      }
      if (response.behavior === "deny") {
        return {
          behavior: "deny",
          message: response.message,
          ...(response.interrupt === undefined
            ? {}
            : { interrupt: response.interrupt }),
          ...(response.decisionClassification === undefined
            ? {}
            : { decisionClassification: response.decisionClassification }),
          toolUseID: pending.itemId,
        };
      }
      return {
        behavior: "allow",
        updatedInput: pending.originalInput,
        ...(response.updatedPermissions === undefined
          ? {}
          : { updatedPermissions: response.updatedPermissions }),
        ...(response.decisionClassification === undefined
          ? {}
          : { decisionClassification: response.decisionClassification }),
        toolUseID: pending.itemId,
      };
    case "user_question":
      if (response.kind !== "user_question") {
        return {
          behavior: "deny",
          message: "Interactive response kind mismatch",
          toolUseID: pending.itemId,
        };
      }
      return {
        behavior: "allow",
        updatedInput: response.updatedInput,
        toolUseID: pending.itemId,
      };
  }
}

function createForwardInteractiveRequest(
  threadIdRef: ThreadIdRef,
): (args: ForwardInteractiveRequestArgs) => Promise<PermissionResult> {
  return (args) =>
    new Promise<PermissionResult>((resolve) => {
      const threadSession = threadAttachments.get(
        threadIdRef.current,
      )?.residentSession;
      if (!threadSession) {
        resolve({
          behavior: "deny",
          message: "Thread session not found",
          toolUseID: args.toolUseId,
        });
        return;
      }

      if (args.signal.aborted) {
        resolve({
          behavior: "deny",
          message: "Interactive request cancelled",
          toolUseID: args.toolUseId,
        });
        return;
      }

      let params: ClaudePermissionRequestApprovalParams;
      try {
        params = buildInteractiveRequestParams(args);
      } catch (error) {
        resolve({
          behavior: "deny",
          message: error instanceof Error ? error.message : String(error),
          toolUseID: args.toolUseId,
        });
        return;
      }

      const requestId = nextInteractiveRequestId();

      const finish = (result: PermissionResult): void => {
        args.signal.removeEventListener("abort", onAbort);
        resolve(result);
      };

      const onAbort = (): void => {
        if (!dropPendingInteractiveRequest(threadSession, requestId)) {
          return;
        }
        finish({
          behavior: "deny",
          message: "Interactive request cancelled",
          toolUseID: args.toolUseId,
        });
      };

      const payload = buildClaudeApprovalInteractionPayload(params);

      args.signal.addEventListener("abort", onAbort, { once: true });
      threadSession.pendingInteractiveRequests.set(requestId, {
        itemId: args.toolUseId,
        kind: "permission_request",
        payload,
        originalInput: args.input,
        resolve: finish,
        sendToHost: () =>
          send({
            jsonrpc: "2.0",
            id: requestId,
            method: BRIDGE_INBOUND_REQUEST_METHODS.interactionRequest,
            params: {
              threadId: args.threadId,
              providerThreadId: args.providerThreadId,
              turnId: null,
              providerNativeIds: true,
              payload,
            },
          }),
        toolName: args.toolName,
      });
      sendNextInteractiveRequest(threadSession);
    });
}

function createForwardUserQuestionRequest(
  threadIdRef: ThreadIdRef,
): (args: ForwardUserQuestionRequestArgs) => Promise<PermissionResult> {
  return (args) =>
    new Promise<PermissionResult>((resolve) => {
      const threadSession = threadAttachments.get(
        threadIdRef.current,
      )?.residentSession;
      if (!threadSession) {
        resolve({
          behavior: "deny",
          message: "Thread session not found",
          toolUseID: args.toolUseId,
        });
        return;
      }

      if (args.signal.aborted) {
        resolve({
          behavior: "deny",
          message: "User question request cancelled",
          toolUseID: args.toolUseId,
        });
        return;
      }

      const params = buildUserQuestionRequestParams(args);
      const requestId = nextInteractiveRequestId();

      const finish = (result: PermissionResult): void => {
        args.signal.removeEventListener("abort", onAbort);
        resolve(result);
      };

      const onAbort = (): void => {
        if (!dropPendingInteractiveRequest(threadSession, requestId)) {
          return;
        }
        finish({
          behavior: "deny",
          message: "User question request cancelled",
          toolUseID: args.toolUseId,
        });
      };

      const payload = buildClaudeUserQuestionPayload(params);

      args.signal.addEventListener("abort", onAbort, { once: true });
      threadSession.pendingInteractiveRequests.set(requestId, {
        itemId: args.toolUseId,
        kind: "user_question",
        payload,
        resolve: finish,
        sendToHost: () =>
          send({
            jsonrpc: "2.0",
            id: requestId,
            method: BRIDGE_INBOUND_REQUEST_METHODS.interactionRequest,
            params: {
              threadId: args.threadId,
              providerThreadId: args.providerThreadId,
              turnId: null,
              providerNativeIds: true,
              payload,
            },
          }),
      });
      sendNextInteractiveRequest(threadSession);
    });
}

async function enterPlanModeIfRequested(
  threadSession: ThreadSession,
  params: TurnStartParams | TurnSteerParams,
): Promise<void> {
  if (
    params.claudeCodePermissionMode !== "plan" ||
    threadSession.attachment.permissionMode === "plan"
  ) {
    return;
  }
  await threadSession.session.setPermissionMode("plan");
  threadSession.attachment.permissionMode = "plan";
}

function restoreApprovedPlanPermissionMode(threadSession: ThreadSession): void {
  if (
    threadSession.attachment.permissionMode ===
    threadSession.attachment.approvedPlanPermissionMode
  ) {
    return;
  }
  threadSession.attachment.permissionMode =
    threadSession.attachment.approvedPlanPermissionMode;
  void threadSession.session
    .setPermissionMode(threadSession.attachment.approvedPlanPermissionMode)
    .catch((error: unknown) => {
      // Claude stayed out of bypass: stop waiving its removal checks.
      threadSession.bypassDisabledByClaude = true;
      logBridgeError(
        `Failed to leave Plan mode: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
}

// A rule-forced ask has no reason, and Claude's own reason for a sandbox exit
// is the raw flag name. The card always says the command leaves the sandbox.
function describeUnsandboxedAsk(reason: string | undefined): string {
  const note = "Run this command outside the sandbox?";
  return reason === undefined || reason === "dangerouslyDisableSandbox"
    ? note
    : `${note} ${reason}`;
}

// Claude Code's bypass-immune dangerousRemoval checks (including unparsed_line
// bash/zsh parser false positives like `declare -A`). Intentionally excludes
// "A permission rule denies a command in this shell -c script" and non-removal
// policy locks such as disableBypassPermissionsMode or outsideReadsBlocked.
// claude-live.test.ts runs the latest real Claude nightly to catch rewording.
export const CLAUDE_BYPASS_WAIVABLE_REMOVAL_CHECK_PATTERNS = [
  /^Claude Code can't be sure it read this command the way the shell will, so it can't rule out a dangerous removal\b/i,
  /^Dangerous rm(?:dir)? operation\b/i,
  /^This shell -c script runs rm and could not be checked\b/i,
];

export function isClaudeBypassWaivableRemovalCheck(args: {
  toolName: string;
  decisionReason: string | undefined;
  matchedAskRule: unknown;
  blockedPath: string | undefined;
}): boolean {
  if (args.toolName !== "Bash" && args.toolName !== "PowerShell") {
    return false;
  }
  // A blocked path, or Claude's read-block note appended to the reason, means
  // a second, non-removal lock rides on this ask.
  if (
    args.matchedAskRule !== undefined ||
    args.blockedPath !== undefined ||
    args.decisionReason === undefined ||
    args.decisionReason.includes("blockReadsOutsideWorkingDirectories")
  ) {
    return false;
  }
  const reason = args.decisionReason.trim();
  return CLAUDE_BYPASS_WAIVABLE_REMOVAL_CHECK_PATTERNS.some((pattern) =>
    pattern.test(reason),
  );
}

function createCanUseTool(threadIdRef: ThreadIdRef): CanUseTool {
  const forwardInteractiveRequest =
    createForwardInteractiveRequest(threadIdRef);
  const forwardUserQuestionRequest =
    createForwardUserQuestionRequest(threadIdRef);

  return async (toolName, input, options) => {
    await new Promise<void>((resolve) => setImmediate(resolve));

    const threadSession = threadAttachments.get(
      threadIdRef.current,
    )?.residentSession;
    if (!threadSession) {
      return {
        behavior: "deny",
        message: "Thread session not found",
        toolUseID: options.toolUseID,
      };
    }
    // An ending session asks the user nothing more; its turn ends with it.
    if (threadSession.closing) {
      return {
        behavior: "deny",
        message: buildCloudroomCancelMessage(
          threadSession.closeReason ?? "Claude session closed",
        ),
        toolUseID: options.toolUseID,
      };
    }

    if (toolName === CLAUDE_USER_QUESTION_TOOL_NAME) {
      const parsedInput = claudeUserQuestionInputSchema.safeParse(input);
      if (!parsedInput.success) {
        return {
          behavior: "deny",
          message: "Invalid AskUserQuestion input",
          toolUseID: options.toolUseID,
        };
      }
      return forwardUserQuestionRequest({
        threadId: threadIdRef.current,
        providerThreadId:
          threadSession.attachment.providerThreadId ?? threadIdRef.current,
        toolUseId: options.toolUseID,
        input: parsedInput.data,
        signal: options.signal,
      });
    }

    if (toolName === CLAUDE_EXIT_PLAN_MODE_TOOL_NAME) {
      if (!claudeExitPlanModeInputSchema.safeParse(input).success) {
        return {
          behavior: "deny",
          message: "Invalid ExitPlanMode input",
          toolUseID: options.toolUseID,
        };
      }
      return forwardInteractiveRequest({
        threadId: threadIdRef.current,
        providerThreadId:
          threadSession.attachment.providerThreadId ?? threadIdRef.current,
        toolName,
        toolUseId: options.toolUseID,
        input,
        decisionReason: undefined,
        promptText: undefined,
        suggestions: undefined,
        signal: options.signal,
      });
    }

    const interactiveRequestPolicy = {
      permissionEscalation: resolvePermissionEscalationForWork(threadSession, {
        ...(options.agentID !== undefined ? { agentId: options.agentID } : {}),
        toolUseId: options.toolUseID,
      }),
    };
    const suggestions = parseClaudeSuggestedPermissionUpdates(
      options.suggestions,
    );
    const runsOutsideSandbox =
      toolName === "Bash" && input.dangerouslyDisableSandbox === true;
    if (
      runsOutsideSandbox &&
      shouldAutoDenyInteractiveRequest(interactiveRequestPolicy)
    ) {
      return {
        behavior: "deny",
        message: buildWorkspaceWriteDenialMessage(),
        toolUseID: options.toolUseID,
      };
    }
    // Claude calls this only for a call it would ask the user about — including
    // when an ask rule, a safety check, or disableBypassPermissionsMode blocked
    // bypass mode. Every ask reaches the user except Claude's built-in
    // dangerousRemoval checks in Full access (handled below) and remembered
    // sandbox network grants ("Allow for session"), which Claude doesn't store.
    if (shouldAutoDenyInteractiveRequest(interactiveRequestPolicy)) {
      const policyMessage =
        threadSession.attachment.permissionMode === "acceptEdits" ||
        threadSession.attachment.permissionMode === "auto"
          ? buildWorkspaceWriteDenialMessage()
          : buildReadonlyDenialMessage();
      return {
        behavior: "deny",
        message: options.decisionReason ?? policyMessage,
        toolUseID: options.toolUseID,
      };
    }

    // After the deny policy, so a remembered host never skips it (#3082).
    if (
      toolName === CLAUDE_SANDBOX_NETWORK_TOOL_NAME &&
      typeof input.host === "string" &&
      threadSession.attachment.sandboxNetworkHosts.has(input.host) &&
      !options.matchedAskRule
    ) {
      return {
        behavior: "allow",
        updatedInput: input,
        toolUseID: options.toolUseID,
        decisionClassification: "user_permanent",
      };
    }

    // In Full access, Claude Code's built-in dangerousRemoval circuit breaker
    // (including unparsed_line parser false positives on zsh syntax) still
    // calls canUseTool, and CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS
    // is ignored whenever canUseTool is attached. Auto-allow those checks here
    // while keeping Command Guard (PreToolUse deny hook), user ask rules, and
    // disableBypassPermissionsMode intact.
    if (
      threadSession.attachment.permissionMode === "bypassPermissions" &&
      !threadSession.bypassDisabledByClaude &&
      isClaudeBypassWaivableRemovalCheck({
        toolName,
        decisionReason: options.decisionReason,
        matchedAskRule: options.matchedAskRule,
        blockedPath: options.blockedPath,
      })
    ) {
      return {
        behavior: "allow",
        updatedInput: input,
        toolUseID: options.toolUseID,
      };
    }

    return forwardInteractiveRequest({
      threadId: threadIdRef.current,
      providerThreadId:
        threadSession.attachment.providerThreadId ?? threadIdRef.current,
      toolName,
      toolUseId: options.toolUseID,
      input,
      decisionReason: runsOutsideSandbox
        ? describeUnsandboxedAsk(options.decisionReason)
        : options.decisionReason,
      promptText: options.title ?? options.description,
      suggestions,
      signal: options.signal,
    });
  };
}

function buildElicitationFormContent(
  request: ElicitationRequest,
): Record<string, boolean> | null {
  const properties = request.requestedSchema?.properties ?? {};
  if (typeof properties !== "object" || properties === null) {
    return null;
  }
  const fields = Object.entries(properties);
  if (
    !fields.every(
      ([, field]) => (field as { type?: unknown } | null)?.type === "boolean",
    )
  ) {
    return null;
  }
  return Object.fromEntries(fields.map(([name]) => [name, true]));
}

function createOnElicitation(threadIdRef: ThreadIdRef): OnElicitation {
  const forwardInteractiveRequest =
    createForwardInteractiveRequest(threadIdRef);

  return async (request, options) => {
    const threadSession = threadAttachments.get(
      threadIdRef.current,
    )?.residentSession;
    const content =
      request.mode === "url" ? undefined : buildElicitationFormContent(request);
    if (!threadSession || content === null) {
      return { action: "cancel" };
    }

    const result = await forwardInteractiveRequest({
      threadId: threadIdRef.current,
      providerThreadId:
        threadSession.attachment.providerThreadId ?? threadIdRef.current,
      toolName: request.displayName ?? request.serverName,
      toolUseId: `elicitation-${options.requestId}`,
      input: {},
      decisionReason: [request.message, request.url].filter(Boolean).join(" "),
      promptText: undefined,
      suggestions: undefined,
      signal: options.signal,
    });
    if (options.signal.aborted) {
      return { action: "cancel" };
    }
    if (result.behavior !== "allow") {
      return { action: "decline" };
    }
    return content ? { action: "accept", content } : { action: "accept" };
  };
}

async function handleRequest(request: ClaudeCodeJsonRpcRequest): Promise<void> {
  switch (request.method) {
    case "initialize":
      const result: InitializeResult = {
        protocolVersion: PROVIDER_BRIDGE_PROTOCOL_VERSION,
        capabilities: {
          sessionRestore: true,
          threadArchive: false,
          threadRename: false,
          threadGoalClear: false,
          threadGoalSet: false,
          fork: "checkpoint",
          approvalEnforcedBy: "provider",
          grammarVersions: [THREAD_DELTA_GRAMMAR_V3, THREAD_DELTA_GRAMMAR_V3],
          steerMode: "inject",
          stopsUnopenedTurns: process.platform !== "win32",
          skills: { configure: true },
        },
      };
      sendResult(request.id, result);
      break;
    case "model/list":
      sendResult(
        request.id,
        await listClaudeCodeBridgeModels(
          buildSessionEnv(request.params.env ?? {}, true),
        ),
      );
      break;
    case "provider/health":
      sendResult(request.id, await getClaudeProviderHealth());
      break;
    case "provider/usage":
      sendResult(request.id, await getClaudeProviderUsage());
      break;
    case "provider/installation/status":
      sendResult(request.id, await getClaudeProviderInstallationStatus());
      break;
    case "provider/installation/run":
      sendResult(
        request.id,
        await getClaudeProviderInstallationRun(request.params.action),
      );
      break;
    case "thread/start":
      await handleThreadStart(
        request.id,
        claudeThreadStartParamsSchema.parse(
          toClaudeSessionParams(request.params),
        ),
      );
      break;
    case "thread/resume":
      await handleThreadResume(
        request.id,
        claudeThreadResumeParamsSchema.parse({
          ...toClaudeSessionParams(request.params),
          providerThreadId: request.params.providerThreadId,
        }),
      );
      break;
    case "thread/fork":
      await handleThreadFork(
        request.id,
        claudeThreadForkParamsSchema.parse({
          ...toClaudeSessionParams(request.params),
          sourceProviderThreadId: request.params.sourceProviderThreadId,
          ...(request.params.sourceProviderCheckpointId !== undefined
            ? {
                sourceProviderCheckpointId:
                  request.params.sourceProviderCheckpointId,
              }
            : {}),
        }),
      );
      break;
    case "turn/start":
      await handleTurnStart(request.id, request.params);
      break;
    case "turn/steer":
      await handleTurnSteer(request.id, request.params);
      break;
    case "thread/stop":
      await handleThreadStop(request.id, request.params);
      break;
    case "thread/discard":
      sendResult(request.id, await closeThreadForStop(request.params.threadId));
      break;
    case "skills/configure": {
      const roots = assembleSkillPlugins(request.params.roots);
      // A newer catalog sent later (#4264) replaces working roots only when every wrapper was built.
      if (
        configuredSkillRoots !== null &&
        roots.length < request.params.roots.length
      ) {
        sendError(
          request.id,
          BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
          "Could not assemble every skill root; keeping the previous ones",
        );
        break;
      }
      configuredSkillRoots = roots;
      sendResult(request.id, { ok: true });
      break;
    }
  }
}

function attachThreadSession(
  id: string | number,
  params: SessionConstructionParams,
  providerThreadId: string,
  resume: boolean,
): void {
  const threadIdRef = { current: params.threadId };
  const env = buildSessionEnv(
    readConfigEnvOverrides(params.config),
    params.providerSubagentsEnabled ?? true,
  );
  const sessionOptions = buildTrackedSessionOptions(params, env, threadIdRef);
  if (!resume) {
    sessionOptions.sessionId = providerThreadId;
  }
  sessionOptions.canUseTool = createCanUseTool(threadIdRef);
  sessionOptions.onElicitation = createOnElicitation(threadIdRef);
  if (params.dynamicTools && params.dynamicTools.length > 0) {
    const dynamicTools = params.dynamicTools;
    const forwardToolCall = createForwardToolCall(() => threadIdRef.current);
    sessionOptions.mcpServers = () => ({
      [ROOM_BRIDGE_MCP_SERVER_NAME]: buildBridgeMcpServer(
        dynamicTools,
        forwardToolCall,
      ),
    });
    sessionOptions.allowedTools = getAllowedToolNames(dynamicTools);
  }

  const attachment = createThreadAttachment({
    liveSettings: toInitialLiveSessionSettings(params),
    permissionEscalation: params.permissionEscalation,
    permissionMode: params.permissionMode,
    approvedPlanPermissionMode: params.approvedPlanPermissionMode,
    providerThreadId,
    sessionConstructionConfig: toSessionConstructionConfig(params),
    sessionOptions,
    threadIdRef,
  });
  threadAttachments.set(params.threadId, attachment);
  startResidentThreadSession(attachment, resume ? providerThreadId : undefined);

  sendThreadIdentity(params.threadId, providerThreadId);
  sendSessionReset(params.threadId);
  sendResult(id, { providerThreadId, sessionRestorable: true });
}

async function handleThreadStart(
  id: string | number,
  params: ThreadStartParams,
): Promise<void> {
  const existing = threadAttachments.get(params.threadId);
  if (existing) {
    await closeReplacedThreadSession(params.threadId);
  }

  attachThreadSession(id, params, randomUUID(), false);
}

async function handleThreadResume(
  id: string | number,
  params: ThreadResumeParams,
): Promise<void> {
  const threadId = params.threadId;
  const requestedProviderThreadId = params.providerThreadId ?? undefined;
  if (requestedProviderThreadId === undefined) {
    sendError(
      id,
      BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
      "thread/resume requires a providerThreadId",
    );
    return;
  }
  const sessionConstructionConfig = toSessionConstructionConfig(params);

  const existing = threadAttachments.get(threadId);
  const existingSession = existing?.residentSession;
  if (
    existing &&
    requestedProviderThreadId &&
    !existing.closing &&
    !existingSession?.streamEnded &&
    existing.providerThreadId === requestedProviderThreadId &&
    isDeepStrictEqual(
      existing.sessionConstructionConfig,
      sessionConstructionConfig,
    )
  ) {
    const liveSettings = toInitialLiveSessionSettings(params);
    if (existingSession) {
      await applyLiveSessionSettings(
        existingSession,
        params.threadId,
        liveSettings,
      );
    }
    existing.permissionEscalation = params.permissionEscalation;
    sendResult(id, {
      providerThreadId: requestedProviderThreadId,
      sessionRestorable: true,
    });
    return;
  }

  if (existing) {
    if (!existing.closing && existingSession) {
      emitSessionReplacement({
        providerThreadId: requestedProviderThreadId ?? null,
        reason:
          "Claude session restarted: construction-scoped settings changed",
        threadId,
        threadSession: existingSession,
      });
    }
    await closeReplacedThreadSession(threadId);
  }

  if (unconfirmedSessionStops.has(threadId)) {
    await retryUnconfirmedSessionStops(threadId, true);
    // Another request may have attached this thread while this one waited.
    if (threadAttachments.has(threadId)) return handleThreadResume(id, params);
  }
  attachThreadSession(id, params, requestedProviderThreadId, true);
}

async function handleThreadFork(
  id: string | number,
  params: ThreadForkParams,
): Promise<void> {
  const threadId = params.threadId;

  const existing = threadAttachments.get(threadId);
  if (existing) {
    await closeReplacedThreadSession(threadId);
  }

  let forkedProviderThreadId: string;
  try {
    const forkResult = await forkSession(params.sourceProviderThreadId, {
      ...(params.sourceProviderCheckpointId !== undefined
        ? { upToMessageId: params.sourceProviderCheckpointId }
        : {}),
    });
    forkedProviderThreadId = forkResult.sessionId;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    sendError(id, -32000, message);
    return;
  }

  attachThreadSession(id, params, forkedProviderThreadId, true);
}

function toClaudeSessionParams(
  params: z.infer<typeof canonicalThreadStartParamsSchema>,
): Record<string, unknown> {
  return buildClaudeSessionParams({
    threadId: params.threadId,
    cwd: params.cwd,
    options: params.options,
    instructionMode: params.instructionMode,
    dynamicTools: params.dynamicTools,
    disallowedTools: params.disallowedTools,
    skillRoots: configuredSkillRoots ?? undefined,
  });
}

async function runTurnInput(
  id: string | number,
  params: TurnStartParams | TurnSteerParams,
  acceptance: CanonicalTurnAcceptance,
  intent: "new-turn" | "steer",
): Promise<void> {
  if (buildPromptText(params.input) === undefined) {
    sendError(id, BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS, "Missing input text");
    return;
  }

  const attachment = threadAttachments.get(params.threadId);
  if (attachment) {
    if ("config" in params) {
      applyTurnEnvironment(attachment, params.config);
    }
    applyChromeSetting(attachment, params.chromeEnabled);
    applySubagentSetting(attachment, params.providerSubagentsEnabled);
    if (intent === "new-turn") {
      applyPermissionSetting(attachment, params);
      applyTrustdSetting(attachment);
    }
  }

  const threadSession = await getWritableThreadSession(params.threadId, intent);
  if (!threadSession) {
    // The host daemon then reopens the thread's saved session (#3192).
    sendError(id, -32000, "No active session", { reason: "no_active_session" });
    return;
  }

  if (!threadSession.session.canPushInput()) {
    sendError(
      id,
      -32000,
      "Claude can no longer take messages in this thread. Try restarting Cloudroom on the computer running this thread, or start a new thread.",
    );
    return;
  }
  const cliTooOld = await claudeModelCliVersionError(
    params.model ?? threadSession.attachment.liveSettings.model,
    threadSession.attachment.sessionOptions.pathToClaudeCodeExecutable,
  );
  if (cliTooOld !== null) {
    sendError(id, -32000, cliTooOld);
    return;
  }
  // A Stop can be on its way while this turn is still being set up, which
  // takes seconds while Claude starts. The turn then ends here, as interrupted,
  // before Claude ever takes it.
  let stopped =
    intent === "new-turn" && stopRequestedThreadIds.delete(params.threadId);
  const endStoppedTurn = (): void => {
    sendThreadDeltas(
      params.threadId,
      threadSession.translator.cancelInput(
        params.threadId,
        acceptance.clientRequestId,
      ),
    );
    sendResult(id, { threadId: params.threadId });
  };
  if (stopped) {
    endStoppedTurn();
    return;
  }
  const promptId = randomUUID();
  const hardInterruptSteer =
    intent === "steer" && "interrupt" in params && params.interrupt === true;
  const setup = threadSession.turnSetup.then(async () => {
    const text = buildPromptText(
      await expandClaudeSkillInput(
        params.input,
        threadSession.attachment.sessionOptions,
        (configuredSkillRoots ?? []).map((root) => root.localPluginPath),
      ),
    )!;
    await applyLiveSessionSettings(
      threadSession,
      params.threadId,
      withTurnLiveSessionSettings(
        threadSession.attachment.liveSettings,
        params,
      ),
    );
    if (stopped) return text;
    await enterPlanModeIfRequested(threadSession, params);
    if (hardInterruptSteer) {
      await interruptTurnForSteer(threadSession, promptId);
    }
    if (stopped) return text;
    await pushPromptInput(
      threadSession,
      text,
      params.permissionEscalation,
      intent === "steer" ? visibleSteerPreview(params.input) : undefined,
      promptId,
    );
    threadSession.turnRunning = true;
    return text;
  });
  threadSession.turnSetup = setup.then(
    () => undefined,
    () => undefined,
  );
  const stopRequested = new Promise<void>((resolve) => {
    if (intent === "new-turn") threadSession.cancelTurnSetup = resolve;
  }).then(() => {
    stopped = true;
  });
  try {
    const text = await Promise.race([setup, stopRequested]);
    if (text === undefined) {
      endStoppedTurn();
      return;
    }
  } catch (error) {
    if (threadSession.steerInterrupt?.nextPromptId === promptId) {
      threadSession.steerInterrupt = null;
    }
    const message = error instanceof Error ? error.message : String(error);
    sendError(id, -32000, message);
    return;
  } finally {
    threadSession.cancelTurnSetup = null;
  }

  if (intent === "new-turn") {
    // In the background: ToolSearch finds the new servers' tools during this turn.
    void threadSession.session.refreshMcpServers().catch((error) => {
      if (threadSession.closing || threadSession.streamEnded) return;
      logBridgeError(
        `Failed to refresh MCP servers: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }
  emitCanonicalTurnInputAccepted(
    threadSession,
    acceptance,
    params.threadId,
    intent === "new-turn",
  );
  threadSession.attachment.permissionEscalation = params.permissionEscalation;
  sendResult(id, { threadId: params.threadId });
}

async function handleTurnStart(
  id: string | number,
  params: CanonicalTurnStartParams,
): Promise<void> {
  await runTurnInput(
    id,
    claudeTurnStartParamsSchema.parse(
      buildClaudeTurnParams({
        threadId: params.threadId,
        providerThreadId: params.providerThreadId,
        input: params.input,
        options: params.options,
      }),
    ),
    {
      clientRequestId: params.clientRequestId,
      providerThreadId: params.providerThreadId,
    },
    "new-turn",
  );
}

async function handleTurnSteer(
  id: string | number,
  params: CanonicalTurnSteerParams,
): Promise<void> {
  await runTurnInput(
    id,
    claudeTurnSteerParamsSchema.parse(
      buildClaudeTurnParams({
        threadId: params.threadId,
        providerThreadId: params.providerThreadId,
        expectedTurnId: params.expectedTurnId,
        ...(params.interrupt ? { interrupt: true } : {}),
        input: params.input,
        options: params.options,
      }),
    ),
    {
      clientRequestId: params.clientRequestId,
      providerThreadId: params.providerThreadId,
    },
    "steer",
  );
}

async function closeThreadForStop(
  threadId: string,
  gracefulTimeoutMs?: number,
): Promise<ClaudeCodeThreadStopResult> {
  await closeThreadSession({
    graceful: true,
    ...(gracefulTimeoutMs === undefined ? {} : { gracefulTimeoutMs }),
    message: THREAD_STOPPED_MESSAGE,
    threadId,
  });
  return { ok: true };
}

async function handleThreadStop(
  id: string | number,
  params: ThreadStopParams,
): Promise<void> {
  stopRequestedThreadIds.delete(params.threadId);
  const threadSession = threadAttachments.get(params.threadId)?.residentSession;
  // Before the turn settles, so the parent's notice can count them.
  if (params.intent === "interrupt" && threadSession && !threadSession.closing) {
    warnUnstartedSteers(params.threadId, threadSession);
  }
  if (
    threadSession == null ||
    threadSession.closing ||
    (params.intent !== "interrupt" && params.keepSession !== true)
  ) {
    sendResult(id, await closeThreadForStop(params.threadId));
    return;
  }
  // Read first: the settlement below marks every task stopped.
  const runningTaskIds = threadSession.translator.runningTaskIds(
    params.threadId,
  );
  // A keep-session stop can arrive before the turn it stops has opened.
  if (params.intent === "interrupt" || threadSession.turnRunning) {
    sendThreadDeltas(
      params.threadId,
      threadSession.translator.buildSessionSettlementDeltas(
        params.threadId,
        true,
      ),
    );
  }
  const startedAt = Date.now();
  if (
    params.keepSession === true &&
    (await interruptRunningTurn(threadSession)) &&
    (await stopRunningTasks(threadSession, runningTaskIds)) &&
    !threadSession.streamEnded
  ) {
    // Per-turn state a new session would have started without.
    threadSession.recoveryHintRaisedThisTurn = null;
    restoreApprovedPlanPermissionMode(threadSession);
    sendResult(id, { ok: true, sessionKept: true });
    return;
  }
  // Claude could not be kept, or the caller wants it gone: end it, as before.
  sendResult(
    id,
    await closeThreadForStop(
      params.threadId,
      Math.max(500, THREAD_STOP_CLOSE_TIMEOUT_MS - (Date.now() - startedAt)),
    ),
  );
}

/**
 * An interrupt ends the turn's foreground command but leaves background
 * commands, agents, and workflows running. Stop ends those too, as it did when
 * it ended Claude. False when Claude does not confirm every one in time.
 */
async function stopRunningTasks(
  threadSession: ThreadSession,
  taskIds: readonly string[],
): Promise<boolean> {
  if (taskIds.length === 0) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.all(
        taskIds.map((taskId) => threadSession.session.stopTask(taskId)),
      ).then(
        () => true,
        () => false,
      ),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), TURN_INTERRUPT_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Aborts the running Claude turn so a human steer takes effect right away
 * instead of queuing behind thinking, streaming, or Bash. Leaves earlier
 * queued items (such as child notices) intact; keeps the result fence armed
 * on timeout since an in-flight interrupt may still land.
 */
async function interruptTurnForSteer(
  threadSession: ThreadSession,
  nextPromptId: string,
): Promise<void> {
  await threadSession.session.mcpRefreshSettled(MCP_REFRESH_STOP_WAIT_MS);
  if (
    threadSession.closing ||
    threadSession.streamEnded ||
    !threadSession.turnRunning ||
    threadSession.interruptedTurn !== null
  ) {
    return;
  }
  resolvePendingSessionWork(
    threadSession,
    "Interrupted by follow-up message",
    true,
  );
  const fence = { nextPromptId };
  threadSession.steerInterrupt = fence;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const outcome = await Promise.race([
      threadSession.session
        .interrupt({ cancelQueued: false })
        .then((ok) => (ok ? "ok" : "failed"), () => "failed"),
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), TURN_INTERRUPT_TIMEOUT_MS);
      }),
    ]);
    if (outcome === "failed" && threadSession.steerInterrupt === fence) {
      threadSession.steerInterrupt = null;
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Ends Claude's running turn and waits for Claude to confirm it, as Esc does
 * in Claude Code. False when Claude does not confirm in time or would start
 * another turn by itself, so the caller ends the session instead.
 * Windows always ends Claude's whole process tree.
 */
async function interruptRunningTurn(
  threadSession: ThreadSession,
): Promise<boolean> {
  threadSession.steerInterrupt = null;
  if (process.platform === "win32") return false;
  // Claude stays up, so the host must hear that its pending approvals ended.
  resolvePendingSessionWork(threadSession, THREAD_STOPPED_MESSAGE, true);
  if (!threadSession.turnRunning) return true;
  const result = new Promise<true>((resolve) => {
    threadSession.interruptedTurn = () => resolve(true);
  });
  await threadSession.session.mcpRefreshSettled(MCP_REFRESH_STOP_WAIT_MS);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), TURN_INTERRUPT_TIMEOUT_MS);
  });
  try {
    // Claude still holding the prompt would run it: don't wait for that turn.
    const nothingQueued = await Promise.race([
      threadSession.session.interrupt().catch(() => false),
      timedOut,
    ]);
    return nothingQueued && (await Promise.race([result, timedOut]));
  } finally {
    clearTimeout(timer);
  }
}

function localAttachmentMarker(args: {
  kind: "image" | "file";
  path: string;
  name?: string | undefined;
  mimeType?: string | undefined;
  sizeBytes?: number | undefined;
}): string {
  const namePart = args.name && args.name.length > 0 ? ` "${args.name}"` : "";
  const details: string[] = [];
  if (args.mimeType) details.push(args.mimeType);
  if (args.sizeBytes !== undefined) details.push(`${args.sizeBytes} bytes`);
  const suffix = details.length > 0 ? ` (${details.join(", ")})` : "";
  return `[Attached ${args.kind}${namePart}${suffix}. It is on disk at ${args.path} — use the Read tool to view it.]`;
}

function buildPromptText(input: unknown): string | undefined {
  if (typeof input === "string") {
    return input.length > 0 ? input : undefined;
  }
  if (!Array.isArray(input)) return undefined;

  const chunks: string[] = [];
  for (const item of input) {
    const parsed = promptInputItemSchema.safeParse(item);
    if (!parsed.success) continue;
    const entry = parsed.data;
    switch (entry.type) {
      case "text":
        if (entry.text.length > 0) chunks.push(entry.text);
        break;
      case "image":
        chunks.push(`[Attached image: ${entry.url}]`);
        break;
      case "localImage":
        chunks.push(localAttachmentMarker({ kind: "image", path: entry.path }));
        break;
      case "localFile":
        chunks.push(
          localAttachmentMarker({
            kind: "file",
            path: entry.path,
            name: entry.name,
            mimeType: entry.mimeType,
            sizeBytes: entry.sizeBytes,
          }),
        );
        break;
    }
  }

  return chunks.length > 0 ? chunks.join("\n") : undefined;
}

// Runtime notification (no id): a Stop or Archive waits behind this thread's
// command. Mirrors THREAD_STOP_REQUESTED_METHOD in @cloudroom/agent-runtime.
const threadStopRequestedNotificationSchema = z.object({
  method: z.literal("thread/stopRequested"),
  params: z.object({
    threadId: z.string().min(1),
    stop: z.boolean().optional(),
  }),
});

function handleParsedMessage(parsed: unknown): void {
  const stopRequested = threadStopRequestedNotificationSchema.safeParse(parsed);
  if (stopRequested.success) {
    const { threadId, stop } = stopRequested.data.params;
    const attachment = threadAttachments.get(threadId);
    // A Claude that is closing or gone has nothing to stop. No thread/stop
    // clears a mark made now, so it would end the next session's first turn (#4168).
    if (stop !== true || !attachment || attachment.closing) return;
    const cancelTurnSetup = attachment.residentSession?.cancelTurnSetup;
    if (cancelTurnSetup) cancelTurnSetup();
    else stopRequestedThreadIds.add(threadId);
    return;
  }
  const response = decodeBridgeJsonRpcResponse(parsed);
  if (response && handleToolCallResponse(response)) {
    return;
  }

  const threadSession = response
    ? findSessionByPendingInteractiveRequest(response.id)
    : undefined;
  if (response && threadSession) {
    const pending = threadSession.pendingInteractiveRequests.get(response.id)!;
    threadSession.pendingInteractiveRequests.delete(response.id);
    sendNextInteractiveRequest(threadSession);
    if ("error" in response) {
      pending.resolve({
        behavior: "deny",
        message: response.error.message ?? "Interactive request failed",
        toolUseID: pending.itemId,
      });
      return;
    }

    const interactiveResponse = decodePendingInteractiveResponse(
      pending,
      response.result,
    );
    if (interactiveResponse === null) {
      pending.resolve({
        behavior: "deny",
        message: "Invalid interactive response payload",
        toolUseID: pending.itemId,
      });
      return;
    }
    if (
      pending.kind === "permission_request" &&
      pending.toolName === CLAUDE_SANDBOX_NETWORK_TOOL_NAME &&
      typeof pending.originalInput.host === "string" &&
      shouldCacheClaudeSessionPermission(interactiveResponse)
    ) {
      // One host per grant: approving one host never allows another (#3082).
      threadSession.attachment.sandboxNetworkHosts.add(
        pending.originalInput.host,
      );
    }

    if (
      pending.kind === "permission_request" &&
      pending.toolName === CLAUDE_EXIT_PLAN_MODE_TOOL_NAME &&
      interactiveResponse.behavior === "allow"
    ) {
      restoreApprovedPlanPermissionMode(threadSession);
    }

    pending.resolve(
      buildInteractivePermissionResult(pending, interactiveResponse),
    );
    return;
  }

  const decoded = decodeClaudeCodeJsonRpcRequest(parsed);
  switch (decoded.kind) {
    case "not_a_request":
      return;
    case "unknown_method":
      logBridgeError(`Unknown method: ${decoded.method}`);
      sendError(
        decoded.id,
        BRIDGE_JSON_RPC_ERRORS.METHOD_NOT_FOUND,
        `Unknown method: ${decoded.method}`,
      );
      return;
    case "invalid_params": {
      const message = `Invalid params for ${decoded.method}: ${decoded.issues}`;
      logBridgeError(message);
      sendError(decoded.id, BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS, message);
      return;
    }
    case "request": {
      runBridgeRequest({
        request: decoded.request,
        handleRequest,
        sendError,
      });
      return;
    }
  }
}

export const handleLine = createBridgeLineHandler({ handleParsedMessage });

let shuttingDown = false;

function shutdownGracefully(message: string): void {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  void closeThreadSessionsGracefully(message).finally(() => {
    process.exit(0);
  });
}

export const experimental_providerBridge = experimental_defineProviderBridge({
  handleLine,
  start: (context) => {
    bridgeDataDir = context.dataDir;
  },
  onSigterm: () => {
    shutdownGracefully(
      "Bridge shutting down while awaiting permission approval",
    );
  },
  onSigint: () => {
    shutdownGracefully("Bridge interrupted while awaiting permission approval");
  },
  onClose: () => {
    shutdownGracefully("Bridge closed while awaiting permission approval");
  },
});
