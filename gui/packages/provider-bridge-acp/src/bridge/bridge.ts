import {
  isStandaloneBuiltinCompactCommand,
  pendingInteractionResolutionSchema,
  reasoningEffortsForLevels,
} from "@cloudroom/domain";
import type { AvailableModel, PromptInput, ReasoningLevel } from "@cloudroom/domain";
import { syncHermesLocalProvidersConfig } from "@cloudroom/process-utils/local-models";
import { acpLaunchSpecSchema, type AcpLaunchSpec } from "../launch-spec.js";
import {
  BRIDGE_INBOUND_REQUEST_METHODS,
  BRIDGE_JSON_RPC_ERRORS,
  BRIDGE_NOTIFICATION_METHODS,
  PROVIDER_BRIDGE_PROTOCOL_VERSION,
  THREAD_DELTA_GRAMMAR_V3,
  THREAD_DELTA_NOTIFICATION_METHOD,
} from "@cloudroom/provider-bridge-protocol";
import type {
  InitializeResult,
  ThreadDelta,
} from "@cloudroom/provider-bridge-protocol";
import {
  PROVIDER_TOOL_CALL_CANCELLED_METHOD,
  BridgeRecoveryError,
  bridgeRequestEnvelopeSchema,
  createBridgeIo,
  createBridgeLineHandler,
  decodeBridgeJsonRpcResponse,
  decodeToolCallResponsePayload,
  execPortableFile,
  experimental_defineProviderBridge,
  findCliExecutable,
  mimeTypeFromExtension,
  runBridgeRequest,
  withoutBridgeRuntimeEnv,
} from "@cloudroom/provider-bridge-protocol/bridge-kit";
import type {
  BridgeJsonRpcResponse,
  BridgeToolCallContent,
  BridgeToolCallImage,
} from "@cloudroom/provider-bridge-protocol/bridge-kit";
import { randomBytes } from "node:crypto";
import { promises as fs, readFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { dirname, basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  ACP_BRIDGE_NO_ACTIVE_TURN_ERROR_CODE,
  ACP_COMPACTION_COMPLETED_METHOD,
  ACP_COMPACTION_STARTED_METHOD,
  ACP_DEFAULT_MODEL_ID,
  ACP_FS_WRITE_METHOD,
  ACP_TURN_COMPLETED_METHOD,
  ACP_TURN_STARTED_METHOD,
  ACP_UPDATE_METHOD,
  ACP_WARNING_METHOD,
  acpBridgeCommandSchema,
  type AcpBridgeCommand,
  type AcpBridgeNativeReasoning,
  type AcpBridgePermissionCli,
  type AcpBridgePermissionEnv,
  type AcpBridgeReasoningCli,
  acpBridgeCommandMethodValues,
} from "../bridge-protocol.js";
import {
  createAcpContextEstimate,
  type AcpContextEstimate,
} from "../context-estimate.js";
import {
  createAcpDeltaTranslator,
  type AcpDeltaTranslator,
} from "../delta-translation.js";
import {
  acpJoinsSteering,
  acpPromptResultSchemaFor,
  compactionOutcomeForEndTurn,
  resolveAcpDialect,
  type AcpDialect,
} from "../dialect.js";
import type {
  AcpMaintenanceDialect,
  AcpMaintenanceTarget,
} from "./provider-maintenance.js";
import {
  buildAcpPermissionInteractionPayload,
  resolveAcpPermissionDecision,
} from "../interactions.js";
import {
  applyAcpTurnSettings,
  buildAcpModelListParams,
  buildAcpSessionParams,
  type AcpAgentCommandParam,
  type AcpModelListParams,
  type AcpSessionParams,
  type AcpSkillRoot,
} from "../session-params.js";
import { ANTIGRAVITY_VERIFY_NOTICE } from "../antigravity.js";
import { buildCursorParameterizedModelCatalog } from "../cursor-model-selection.js";
import {
  acpInstallerCommand,
  acpInstallerSchema,
  getAcpProviderHealth,
  getAcpProviderInstallationRun,
  getAcpProviderInstallationStatus,
  getAcpProviderUsage,
  withKimiMirrorForThisMachine,
} from "./provider-maintenance.js";
import {
  type AcpConfigOption,
  acpConfigStateResultSchema,
  acpReadTextFileParamsSchema,
  acpRequestPermissionParamsSchema,
  acpSessionForkResultSchema,
  acpSessionNewResultSchema,
  acpSessionNotificationParamsSchema,
  acpAgentMessageChunkUpdateSchema,
  extractAcpContentText,
  acpUsageUpdateSchema,
  type AcpConfigStateResult,
  type AcpSessionModels,
  type AcpUsageUpdate,
  type AcpStopReason,
  acpStopReasonSchema,
  acpWriteTextFileParamsSchema,
  type AcpContentBlock,
  type AcpPermissionOption,
} from "../wire.js";
import {
  AcpAgentExitedError,
  AcpAgentResponseError,
  agentErrorHttpStatus,
  createAcpAgentConnection,
  requestAcpInitialize,
  type AcpAgentConnection,
  type AcpAgentRequestResponder,
} from "./agent-connection.js";
import {
  approveCursorSessionMcpServer,
  revokeCursorSessionMcpServer,
  type CursorMcpApproval,
} from "./cursor-mcp-approval.js";
import {
  ACP_NATIVE_REASONING_EFFORTS,
  buildAgentModelCatalog,
  buildAcpNativeReasoningSupport,
  buildModelCatalogFromConfigOptions,
  buildModelCatalogFromSessionModels,
  acpNativeReasoningLevelToValue,
  findAcpModelConfigOption,
  findAcpThoughtLevelConfigOption,
  parseAgentModelLines,
  splitPrimaryModels,
  type AcpNativeReasoningSupport,
  type AgentModelCatalog,
} from "./model-catalog.js";
import {
  ACP_BRIDGE_MCP_SERVER_NAME,
  buildAcpMcpServerConfig,
  dynamicToolBridgeRequestSchema,
  runAcpDynamicToolMcpServer,
  type AcpMcpServerConfig,
} from "./tool-proxy-mcp.js";
import { createAcpWake } from "./wake.js";
import type { AcpWake } from "./wake.js";
import { isPathInsideRoots } from "./workspace-path.js";

interface AcpSessionPolicy {
  permissionMode: "accept-edits" | "full";
  workspaceWriteRoots: string[];
}

interface PendingAcpPermission {
  responder: AcpAgentRequestResponder;
  options: AcpPermissionOption[];
}

interface AcpPendingTurnInput {
  clientRequestId: string;
  input: PromptInput[];
  requestId: AcpBridgeRequestId | null;
}

interface AcpThreadSession {
  bbThreadId: string;
  turnOutput: boolean;
  /** A steer's cancel waits for this prompt's first output (`steerCancelWaitsForOutput`). */
  steerCancelWaiting: boolean;
  /** The agent replied in this provider session, replayed a reply while it was restored, or it forks an earlier chat (#3107). */
  replied: boolean;
  // The turn's first reply, held while it may still be a failure or limit notice. `decided` once
  // the turn showed anything else.
  heldReply: { text: string; updates: unknown[] } | "decided" | null;
  lastAgentMessageText: string;
  construction: AcpSessionParams;
  providerThreadId: string;
  cwd: string;
  env: Readonly<Record<string, string | undefined>>;
  dialect: AcpDialect;
  translator: AcpDeltaTranslator;
  contextEstimate: AcpContextEstimate | undefined;
  lastExactContextWindow: number | undefined;
  tokenTotals?: {
    totalTokens: number;
    inputTokens: number;
    cachedInputTokens: number;
    cacheReadInputTokens: number;
    cacheWriteInputTokens: number;
    outputTokens: number;
    reasoningOutputTokens: number;
  };
  model: string | undefined;
  configOptions: readonly AcpConfigOption[] | undefined;
  models: AcpSessionModels | undefined;
  connection: AcpAgentConnection;
  supportsImageInput: boolean;
  supportsLoadSession: boolean;
  joinsSteering: boolean;
  joinedSteers: Promise<AcpStopReason | undefined>[];
  policy: AcpSessionPolicy;
  pendingInstructions: string | undefined;
  activePromptKind: "turn" | "compaction" | null;
  wake: AcpWake;
  compactionAgentMessage: string;
  queuedInputs: AcpPendingTurnInput[];
  promptRequestPending: boolean;
  cancelRequested: boolean;
  /** The agent's provider stream closed (#890); restart it before the next turn. */
  providerStreamClosed: boolean;
  /** The live agent lost this session (#889); rebuild it before the next turn. */
  sessionLost: boolean;
  loading: boolean;
  /** A thread/resume before a message is sent: Stop may end it, and an outage the dialect names fails it. */
  beforeTurnResume: boolean;
  loadingSessionId: string | undefined;
  pendingLoadUsageUpdate: AcpUsageUpdate | undefined;
  stopping: boolean;
  stopPromise: Promise<void> | undefined;
  promptErrorEmitted: boolean;
  exitReportPending: boolean;
  turnSettled: Promise<void> | undefined;
  pendingPermissions: Set<PendingAcpPermission>;
  pendingToolCalls: Set<AbortController>;
  cursorMcpApproval: CursorMcpApproval | undefined;
  deferStartEmit: AcpDeferredStartEmitter | undefined;
}

type AcpDeferredStartEmitter = (
  method: string,
  params: Record<string, unknown>,
  sessionId?: string,
) => void;

const sessionsByRoomThreadId = new Map<string, AcpThreadSession>();
const roomThreadIdByProviderThreadId = new Map<string, string>();
const pendingRuntimeRequests = new Map<
  number,
  (response: BridgeJsonRpcResponse) => void
>();
let runtimeRequestIdCounter = 0;
let dynamicToolBridgePromise: Promise<AcpDynamicToolBridge> | null = null;

const THREAD_STOP_CANCEL_TIMEOUT_MS = 4_000;
/** An agent's own words for a session it no longer has (#889). */
const LOST_SESSION_MESSAGE =
  /^(?:Internal error: )?Session (?:\S+ )?not found/i;
/** OpenCode's own words (v2.x, then 1.x, which ACP prefixes with "Internal error: ") for a chat it can't compact any smaller; every later prompt fails the same way (#2780). */
const OPENCODE_COMPACTION_LIMIT_MESSAGE =
  /^(?:Internal error: )?(?:The compaction request cannot be reduced further without losing the latest exchange or checkpoint|Conversation history too large to compact - exceeds model context limit|Session too large to compact - context exceeds model limit even after stripping media)(?::|$)/;
/** Google's 401 for a rejected access token as the error's own, only status. agy can hit it mid-turn, and its next prompt usually works (#2383). */
const antigravityTokenRejected = (message: string): boolean =>
  message.split("(code ").length === 2 &&
  message.split("UNAUTHENTICATED (code 401):")[1]?.includes("Expected OAuth 2 access token") === true;
const ANTIGRAVITY_TOKEN_REJECTED_HINT =
  'Antigravity rejected its sign-in token during this turn. Send "continue" once; if it fails again, sign in to Antigravity again.';
const COMPACTION_LIMIT_HINT =
  "This chat is too long for the agent to compact, so resending fails the same way. The chat is kept: start a new thread to continue (a child's parent can start a replacement child). ";
/** The same error before the agent's first reply: its starting prompt and the user's message overflow the model (#3107). */
const FIRST_REPLY_CONTEXT_HINT =
  "The agent's starting prompt and your message don't fit in the model's context window. Start a new thread with a shorter message, raise the model's context size (e.g. your local server's context length, and OpenCode's limit.context to match), or choose a model with a larger window. ";

interface BridgeNotification {
  jsonrpc: "2.0";
  method: string;
  params: Record<string, unknown>;
}

interface BridgeRuntimeRequest {
  jsonrpc: "2.0";
  id: number;
  method: string;
  params: Record<string, unknown>;
}

const { send, sendResult, sendError } = createBridgeIo<
  BridgeNotification | BridgeRuntimeRequest
>();

type AcpBridgeRequestId = Parameters<typeof sendResult>[0];

function sendNotification(
  method: string,
  params: Record<string, unknown>,
): void {
  send({ jsonrpc: "2.0", method, params });
}

function sendRuntimeRequest(
  method: string,
  params: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  signal?.throwIfAborted();
  runtimeRequestIdCounter += 1;
  const requestId = runtimeRequestIdCounter;
  let abort: () => void;
  const responsePromise = new Promise<unknown>(
    (resolveResponse, rejectResponse) => {
      abort = () => {
        pendingRuntimeRequests.delete(requestId);
        sendNotification(PROVIDER_TOOL_CALL_CANCELLED_METHOD, { requestId });
        rejectResponse(new Error("ACP dynamic tool call cancelled"));
      };
      signal?.addEventListener("abort", abort, { once: true });
      pendingRuntimeRequests.set(requestId, (response) => {
        if ("error" in response) {
          rejectResponse(
            new Error(response.error.message ?? "Runtime request failed"),
          );
          return;
        }
        resolveResponse(response.result);
      });
    },
  );
  send({
    jsonrpc: "2.0",
    id: requestId,
    method,
    params,
  });
  return responsePromise.finally(() =>
    signal?.removeEventListener("abort", abort),
  );
}

let configuredSkillRoots: AcpSkillRoot[] | null = null;
// Every skill folder this bridge was given: a session from before a newer catalog (#4264) still reads its own.
let readableSkillRootPaths: string[] = [];

function sendThreadDeltas(
  threadId: string,
  deltas: readonly ThreadDelta[],
): void {
  if (deltas.length === 0) {
    return;
  }
  sendNotification(THREAD_DELTA_NOTIFICATION_METHOD, {
    threadId,
    deltas: [...deltas],
  });
}

function emitForSession(
  session: AcpThreadSession,
  method: string,
  params: Record<string, unknown>,
): void {
  sendThreadDeltas(
    session.bbThreadId,
    session.translator.translateAcpEvent(
      { jsonrpc: "2.0", method, params },
      { threadId: session.bbThreadId },
    ),
  );
}

function emitStoredContextUsage(session: AcpThreadSession): boolean {
  if (session.providerThreadId === "") {
    return false;
  }
  const reading = session.dialect.readContextUsage?.({
    sessionId: session.providerThreadId,
    model: session.model,
    env: session.env,
  });
  if (reading === undefined) {
    return false;
  }
  session.lastExactContextWindow = reading.size;
  sendThreadDeltas(session.bbThreadId, [
    {
      kind: "contextWindow",
      used: reading.used,
      size: reading.size,
      estimated: reading.estimated,
      ...(reading.snapshot ? { snapshot: reading.snapshot } : {}),
      attach: "open",
    },
  ]);
  return true;
}

function emitContextEstimate(session: AcpThreadSession): void {
  if (emitStoredContextUsage(session)) {
    return;
  }
  const estimate = session.contextEstimate;
  if (estimate === undefined) {
    return;
  }
  sendThreadDeltas(session.bbThreadId, [
    {
      kind: "contextWindow",
      used: estimate.used(),
      size: session.lastExactContextWindow ?? estimate.windowSize(session.model),
      estimated: true,
      attach: "open",
    },
  ]);
}

/** Emits Antigravity's per-turn prompt usage (`result.usage`) as running `thread/tokenUsage/updated` totals (matching Cloud Core). */
function emitPromptUsage(session: AcpThreadSession, result: Record<string, unknown>): void {
  if (session.dialect.id !== "antigravity") return;
  const raw = result["usage"];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const rec = raw as Record<string, unknown>;
  const u = (k: string) => (typeof rec[k] === "number" && Number.isFinite(rec[k]) && rec[k] >= 0 ? rec[k] : 0);
  const totalTokens = u("totalTokens");
  if (totalTokens <= 0) return;
  const cached = u("cachedReadTokens");
  const last = {
    totalTokens,
    inputTokens: u("inputTokens") + cached,
    cachedInputTokens: cached,
    cacheReadInputTokens: cached,
    cacheWriteInputTokens: u("cachedWriteTokens"),
    outputTokens: u("outputTokens"),
    reasoningOutputTokens: u("thoughtTokens"),
  };
  const prev = session.tokenTotals ?? {
    totalTokens: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheReadInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
  };
  const total = {
    totalTokens: prev.totalTokens + last.totalTokens,
    inputTokens: prev.inputTokens + last.inputTokens,
    cachedInputTokens: prev.cachedInputTokens + last.cachedInputTokens,
    cacheReadInputTokens: prev.cacheReadInputTokens + last.cacheReadInputTokens,
    cacheWriteInputTokens: prev.cacheWriteInputTokens + last.cacheWriteInputTokens,
    outputTokens: prev.outputTokens + last.outputTokens,
    reasoningOutputTokens: prev.reasoningOutputTokens + last.reasoningOutputTokens,
  };
  session.tokenTotals = total;
  sendThreadDeltas(session.bbThreadId, [
    { kind: "usage", total: { ...total }, last, modelContextWindow: session.lastExactContextWindow ?? null },
  ]);
}

/** The reply without its leading "⚠", while it is still the start of, or starts with, one of the dialect's limit
 *  notices. Null once it can't be one. */
function limitNotice(dialect: AcpDialect, text: string): string | null {
  const rest = text.replace(/^\s*⚠?\s*/u, "");
  const held = dialect.limitNotices?.some((notice) => notice.startsWith(rest) || rest.startsWith(notice));
  return held === true && dialect.mayBeLimitNotice?.(rest, text) !== false ? rest : null;
}

const isFullNotice = (dialect: AcpDialect, rest: string): boolean =>
  dialect.limitNotices?.some((notice) => rest.startsWith(notice)) === true &&
  (dialect.limitError === undefined || dialect.limitError(rest) !== undefined);

/** Reports the limit blocked until the reset its notice names, so provider-retry waits it out (#3217). */
function emitLimitReset(session: AcpThreadSession, notice: string): void {
  const resetsInMs = session.dialect.limitError?.(notice)?.resetsInMs;
  const providerId = session.construction.providerId;
  if (!resetsInMs || providerId === undefined) return;
  const resetsAtMs = Date.now() + resetsInMs;
  sendThreadDeltas(session.bbThreadId, [
    {
      kind: "provider.rateLimits",
      rateLimits: {
        providerId,
        status: "blocked",
        kind: "subscription-window",
        windows: [
          { providerKey: null, label: null, status: "blocked", resetsAtMs },
        ],
        reachedReason: null,
        overageStatus: null,
        overageReason: null,
      },
    },
  ]);
}

/** Shows held-back reply chunks as they came. */
function releaseHeld(session: AcpThreadSession, updates: unknown[]): void {
  for (const update of updates)
    emitForSession(session, ACP_UPDATE_METHOD, { threadId: session.bbThreadId, update });
}

function emitSessionError(session: AcpThreadSession, message: string, httpStatus?: number): void {
  for (const controller of session.pendingToolCalls) controller.abort();
  if (session.activePromptKind !== null) {
    emitForSession(session, "error", {
      threadId: session.bbThreadId,
      message,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
    });
  }
  sendNotification(BRIDGE_NOTIFICATION_METHODS.error, {
    threadId: session.bbThreadId,
    ...(session.providerThreadId !== ""
      ? { providerThreadId: session.providerThreadId }
      : {}),
    message,
  });
}

function resolveBridgeProcessArgsForMcpServer(): string[] {
  return [...process.execArgv, fileURLToPath(import.meta.url), "--mcp-stdio"];
}

function resolveBridgeProcessEnvForMcpServer(): AcpMcpServerConfig["env"] {
  const electronRunAsNode = process.env.ELECTRON_RUN_AS_NODE;
  if (electronRunAsNode === undefined) {
    return [];
  }

  return [{ name: "ELECTRON_RUN_AS_NODE", value: electronRunAsNode }];
}

async function forwardDynamicToolCall(
  args: {
    arguments: Record<string, unknown>;
    callId: string;
    threadId: string;
    tool: string;
  },
  signal: AbortSignal,
): Promise<
  | {
      ok: true;
      content: string;
      contentBlocks: BridgeToolCallContent[];
      images: BridgeToolCallImage[];
      isError?: boolean;
    }
  | { ok: false; error: string }
> {
  const session = sessionsByRoomThreadId.get(args.threadId);
  if (!session || !session.providerThreadId || session.stopping) {
    return { ok: false, error: "No active ACP session for dynamic tool call." };
  }

  const controller = new AbortController();
  session.pendingToolCalls.add(controller);
  session.translator.noteInjectedToolCall(session.bbThreadId, args.tool);
  try {
    const result = await sendRuntimeRequest(
      "item/tool/call",
      {
        providerThreadId: session.providerThreadId,
        threadId: session.bbThreadId,
        turnId: null,
        callId: args.callId,
        tool: args.tool,
        arguments: args.arguments,
      },
      AbortSignal.any([signal, controller.signal]),
    );
    return { ok: true, ...decodeToolCallResponsePayload(result) };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    session.pendingToolCalls.delete(controller);
  }
}

function handleDynamicToolBridgeSocket(
  bridge: AcpDynamicToolBridge,
  socket: Socket,
): void {
  const controller = new AbortController();
  socket.once("close", () => controller.abort());
  let handled = false;
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("error", () => {});
  socket.on("data", (chunk) => {
    if (handled) return;
    buffer += chunk;
    const newlineIndex = buffer.indexOf("\n");
    if (newlineIndex === -1) {
      return;
    }
    handled = true;
    const line = buffer.slice(0, newlineIndex);
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      socket.end(`${JSON.stringify({ ok: false, error: "Invalid JSON" })}\n`);
      return;
    }
    const request = dynamicToolBridgeRequestSchema.safeParse(parsed);
    if (!request.success || request.data.token !== bridge.token) {
      socket.end(
        `${JSON.stringify({ ok: false, error: "Invalid dynamic tool request" })}\n`,
      );
      return;
    }
    if (request.data.kind === "initialized") {
      process.stderr.write(
        `acp bridge: "${ACP_BRIDGE_MCP_SERVER_NAME}" answered initialize for thread "${request.data.threadId}" (${request.data.toolCount} tools)\n`,
      );
      socket.end(`${JSON.stringify({ ok: true, content: "" })}\n`);
      return;
    }
    void forwardDynamicToolCall(request.data, controller.signal).then(
      (response) => {
        if (controller.signal.aborted) return;
        socket.end(`${JSON.stringify(response)}\n`);
      },
    );
  });
}

async function ensureDynamicToolBridge(): Promise<AcpDynamicToolBridge> {
  if (dynamicToolBridgePromise) {
    return dynamicToolBridgePromise;
  }

  dynamicToolBridgePromise = new Promise((resolveBridge, rejectBridge) => {
    const host = "127.0.0.1";
    const server = createServer((socket) => {
      socket.on("error", () => {});
      void dynamicToolBridgePromise?.then((bridge) => {
        handleDynamicToolBridgeSocket(bridge, socket);
      });
    });
    server.once("error", rejectBridge);
    server.listen(0, host, () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        rejectBridge(
          new Error("ACP dynamic tool bridge did not bind a TCP port"),
        );
        return;
      }
      resolveBridge({
        host,
        port: address.port,
        server,
        token: randomBytes(32).toString("hex"),
      });
    });
  });

  return dynamicToolBridgePromise;
}

async function buildSessionMcpServers(
  params: AcpSessionParams,
): Promise<AcpMcpServerConfig[]> {
  const dynamicTools = params.dynamicTools ?? [];
  if (dynamicTools.length === 0) {
    return [];
  }
  const bridge = await ensureDynamicToolBridge();
  const config = buildAcpMcpServerConfig({
    bridgeArgs: resolveBridgeProcessArgsForMcpServer(),
    command: process.execPath,
    dynamicTools,
    host: bridge.host,
    port: bridge.port,
    runtimeEnv: resolveBridgeProcessEnvForMcpServer(),
    threadId: params.threadId,
    token: bridge.token,
  });
  process.stderr.write(
    `acp bridge: built "${config.name}" session MCP config for thread "${params.threadId}" (${dynamicTools.length} tools)\n`,
  );
  return [config];
}

// The agent's own model, when discovery found no list. It carries the model's name when the agent told us it (ADR 0249).
function acpDefaultModel(modelName: string | undefined): AvailableModel {
  return {
    id: ACP_DEFAULT_MODEL_ID,
    model: ACP_DEFAULT_MODEL_ID,
    displayName: modelName ?? "Agent default",
    description: "Model selection is managed by the connected ACP agent.",
    supportedReasoningEfforts: ACP_NATIVE_REASONING_EFFORTS,
    defaultReasoningEffort: "medium",
    isDefault: true,
  };
}

const DEFAULT_MODEL_NAME_TIMEOUT_MS = 5_000;

async function readAgentDefaultModelName(
  agent: AcpAgentCommandParam,
  dialect: AcpDialect,
  deadline: number,
): Promise<string | undefined> {
  const args = dialect.defaultModelArgs?.(agent.args);
  const timeoutMs = Math.min(
    DEFAULT_MODEL_NAME_TIMEOUT_MS,
    deadline - Date.now(),
  );
  if (
    args === undefined ||
    dialect.defaultModelName === undefined ||
    timeoutMs <= 0
  ) {
    return undefined;
  }
  try {
    const { stdout } = await execPortableFile(agent.command, args, {
      cwd: agent.cwd ?? process.cwd(),
      env: {
        ...withoutBridgeRuntimeEnv(process.env),
        ...(agent.envVars ?? {}),
      },
      timeoutMs,
      maxBuffer: 64 * 1024,
    });
    return dialect.defaultModelName(stdout);
  } catch {
    // Not logged: the error quotes the whole command, which can carry a key.
    return undefined;
  }
}

const MODEL_LIST_TIMEOUT_MS = 30_000;
// The server waits 30 s for provider.list_models (COMMAND_TIMEOUT_MS). ACP-native discovery, its reasoning probe and
// the default-model lookup share it, less 0.5 s for this bridge's start and reply (~0.1 s measured) (#3605).
const ACP_NATIVE_MODEL_LIST_BUDGET_MS = 29_500;
const ACP_NATIVE_REASONING_DISCOVERY_TIMEOUT_MS = 5_000;
const AUTH_REQUIRED_MODEL_LIST_ERROR_MESSAGE =
  "ACP agent is not authenticated.";
// `grok models` exits 0 and still lists models when signed out or expired; its
// ACP side then advertises only the interactive `grok.com` login.
const SIGNED_OUT_MODEL_LIST_LINE = "You are not authenticated.";

// The server's own code: the picker shows "Timed out" with Retry, not a made-up "Agent default" (#3605). The server
// keeps the message as the error's detail, and the picker shows it, e.g. Hermes's hint to keep its gateway running.
function acpModelListTimeoutError(dialect: AcpDialect | undefined): Error {
  return Object.assign(
    new Error(
      dialect?.modelListTimeoutError ??
        `The agent did not list its models within ${ACP_NATIVE_MODEL_LIST_BUDGET_MS / 1000} s.`,
    ),
    { code: "command_timeout" },
  );
}

function reasoningSupportFromCli(
  reasoningCli:
    | Pick<AcpBridgeReasoningCli, "supportedLevels" | "defaultLevel">
    | undefined,
):
  | Pick<AvailableModel, "supportedReasoningEfforts" | "defaultReasoningEffort">
  | undefined {
  if (reasoningCli === undefined) {
    return undefined;
  }
  const supportedLevels = reasoningCli.supportedLevels;
  const defaultReasoningEffort =
    reasoningCli.defaultLevel !== undefined &&
    supportedLevels.includes(reasoningCli.defaultLevel)
      ? reasoningCli.defaultLevel
      : supportedLevels.includes("medium")
        ? "medium"
        : supportedLevels[0];
  return {
    supportedReasoningEfforts: reasoningEffortsForLevels(supportedLevels),
    defaultReasoningEffort,
  };
}

function applyReasoningCliToModel(
  model: AvailableModel,
  reasoningCli: AcpBridgeReasoningCli | undefined,
): AvailableModel {
  const reasoningSupport = reasoningSupportFromCli(reasoningCli);
  return reasoningSupport === undefined
    ? model
    : {
        ...model,
        ...reasoningSupport,
      };
}

function modelHasOnlyAgentManagedReasoning(model: AvailableModel): boolean {
  return (
    model.supportedReasoningEfforts.length === 1 &&
    model.supportedReasoningEfforts[0]?.reasoningEffort === "medium" &&
    model.defaultReasoningEffort === "medium"
  );
}

function applyNativeReasoningHintToModel(
  model: AvailableModel,
  nativeReasoning: AcpBridgeNativeReasoning | undefined,
): AvailableModel {
  const reasoningSupport = reasoningSupportFromCli(nativeReasoning);
  return reasoningSupport === undefined ||
    !modelHasOnlyAgentManagedReasoning(model)
    ? model
    : {
        ...model,
        ...reasoningSupport,
      };
}

function applyConfiguredReasoningToModel(
  model: AvailableModel,
  args: {
    reasoningCli: AcpBridgeReasoningCli | undefined;
    nativeReasoning: AcpBridgeNativeReasoning | undefined;
  },
): AvailableModel {
  return args.reasoningCli !== undefined
    ? applyReasoningCliToModel(model, args.reasoningCli)
    : applyNativeReasoningHintToModel(model, args.nativeReasoning);
}

function applyConfiguredReasoningToModels(
  models: readonly AvailableModel[],
  args: {
    reasoningCli: AcpBridgeReasoningCli | undefined;
    nativeReasoning: AcpBridgeNativeReasoning | undefined;
  },
): AvailableModel[] {
  return models.map((model) => applyConfiguredReasoningToModel(model, args));
}

function resolveHintReasoningValue(args: {
  hint: Pick<AcpBridgeReasoningCli, "supportedLevels" | "levelValues">;
  reasoningLevel: ReasoningLevel;
}): string | undefined {
  const override = args.hint.levelValues?.[args.reasoningLevel];
  if (override !== undefined) {
    return override;
  }
  return args.hint.supportedLevels.includes(args.reasoningLevel)
    ? args.reasoningLevel
    : undefined;
}

function nativeReasoningToThoughtLevelOption(
  nativeReasoning: AcpBridgeNativeReasoning | undefined,
): AcpConfigOption | undefined {
  if (nativeReasoning === undefined) {
    return undefined;
  }
  const options = nativeReasoning.supportedLevels.flatMap((level) => {
    const value = resolveHintReasoningValue({
      hint: nativeReasoning,
      reasoningLevel: level,
    });
    return value === undefined
      ? []
      : [
          {
            value,
            name: value,
          },
        ];
  });
  const currentValue =
    nativeReasoning.defaultLevel === undefined
      ? undefined
      : resolveHintReasoningValue({
          hint: nativeReasoning,
          reasoningLevel: nativeReasoning.defaultLevel,
        });
  return {
    id: nativeReasoning.configId,
    category: "thought_level",
    type: "select",
    ...(currentValue !== undefined ? { currentValue } : {}),
    options,
  };
}

function permissionCliArgsForMode(
  permissionCli: AcpBridgePermissionCli | undefined,
  permissionMode: AcpSessionPolicy["permissionMode"],
): string[] {
  if (permissionCli === undefined) {
    return [];
  }
  switch (permissionMode) {
    case "full":
      return permissionCli.full ?? [];
    case "accept-edits":
      return permissionCli.workspaceWrite ?? [];
  }
}

function permissionEnvForMode(
  permissionEnv: AcpBridgePermissionEnv | undefined,
  permissionMode: AcpSessionPolicy["permissionMode"],
): Record<string, string> {
  switch (permissionMode) {
    case "full":
      return permissionEnv?.full ?? {};
    case "accept-edits":
      return permissionEnv?.workspaceWrite ?? {};
  }
}

function switchesPermissionModeInPlace(
  session: AcpThreadSession,
  next: AcpSessionParams,
): boolean {
  const current = session.construction;
  return (
    next.permissionMode !== current.permissionMode &&
    session.dialect.openSession === undefined &&
    isDeepStrictEqual(
      { ...current, permissionMode: next.permissionMode },
      next,
    ) &&
    isDeepStrictEqual(
      permissionCliArgsForMode(current.permissionCli, current.permissionMode),
      permissionCliArgsForMode(next.permissionCli, next.permissionMode),
    ) &&
    isDeepStrictEqual(
      permissionEnvForMode(current.permissionEnv, current.permissionMode),
      permissionEnvForMode(next.permissionEnv, next.permissionMode),
    )
  );
}

function switchesModelInPlace(
  session: AcpThreadSession,
  next: AcpSessionParams,
): boolean {
  const current = session.construction;
  return (
    session.dialect.switchesModelInPlace === true &&
    session.dialect.openSession === undefined &&
    !session.wake.active &&
    next.modelSelection !== undefined &&
    "modelId" in next.modelSelection &&
    isDeepStrictEqual(
      {
        ...current,
        modelSelection: next.modelSelection,
        permissionMode: next.permissionMode,
      },
      next,
    ) &&
    isDeepStrictEqual(
      permissionCliArgsForMode(current.permissionCli, current.permissionMode),
      permissionCliArgsForMode(next.permissionCli, next.permissionMode),
    ) &&
    isDeepStrictEqual(
      permissionEnvForMode(current.permissionEnv, current.permissionMode),
      permissionEnvForMode(next.permissionEnv, next.permissionMode),
    )
  );
}

class AcpModelRejectedError extends AcpAgentResponseError {
  readonly rejectedModelId: string;

  constructor(
    modelId: string,
    message: string,
    reason: AcpAgentResponseError,
  ) {
    super(message, reason.code, reason.data);
    this.name = "AcpModelRejectedError";
    this.rejectedModelId = modelId;
  }
}

function applyPermissionCliArgs(
  agentArgs: readonly string[],
  permissionCli: AcpBridgePermissionCli | undefined,
  permissionMode: AcpSessionPolicy["permissionMode"],
): string[] {
  const permissionArgs = permissionCliArgsForMode(
    permissionCli,
    permissionMode,
  );
  if (permissionArgs.length === 0) {
    return [...agentArgs];
  }
  const insertAfterArgs = Math.min(
    permissionCli?.insertAfterArgs ?? 0,
    agentArgs.length,
  );
  return [
    ...agentArgs.slice(0, insertAfterArgs),
    ...permissionArgs,
    ...agentArgs.slice(insertAfterArgs),
  ];
}

interface AcpDynamicToolBridge {
  host: string;
  port: number;
  server: Server;
  token: string;
}

let cachedModelCatalog: { key: string; catalog: AgentModelCatalog } | null =
  null;
const SESSION_MODEL_DISCOVERY_TTL_MS = 60_000;
// OpenCode 2's session/new waits at most 5 s for the folder's plugins, then lists before its provider policy
// (`enabled_providers`, `policies`) or plugin providers apply, and sends the right list once they load (#1236).
// With plugins that took 5.5-9 s to load, that list came 0.8-4.3 s after session/new (OpenCode 2.5.0).
const OPENCODE_PLUGIN_WAIT_MS = 5_000;
const OPENCODE_LIST_UPDATE_WAIT_MS = 4_000;
const DISCOVERY_SESSION_DELETE_TIMEOUT_MS = 5_000;
// Under the runtime's 5 s stop timeout: its kill of the bridge's group would also skip the temp folder's cleanup.
const DISCOVERY_STOP_WAIT_MS = 4_000;
// Each model discovery's agent, until its probe session's delete ends. The bridge exits only after them: the runtime
// then ends the bridge's process group, and a delete still running with it (#4037).
const runningDiscoveries = new Set<{
  connection: AcpAgentConnection;
  stopped: boolean;
  cleanedUp: Promise<void>;
}>();
let cachedSessionDiscoveredModels: {
  key: string;
  models: AvailableModel[];
  fetchedAt: number;
} | null = null;
// Bumped when a list must be fresh; a discovery that began before it caches nothing (#1236).
let sessionDiscoveryGeneration = 0;

function invalidateSessionDiscoveredModels(): void {
  sessionDiscoveryGeneration += 1;
  cachedSessionDiscoveredModels = null;
}

function resolveAcpAuthMethodId(
  authMethods: readonly { id: string }[] | undefined,
  env: Record<string, string | undefined>,
): string | undefined {
  const methodIds = new Set((authMethods ?? []).map((method) => method.id));
  if (methodIds.size === 0) {
    return undefined;
  }
  if (env.XAI_API_KEY && methodIds.has("xai.api_key")) {
    return "xai.api_key";
  }
  if (methodIds.has("cached_token")) {
    return "cached_token";
  }
  return undefined;
}

async function authenticateAcpAgent(args: {
  connection: AcpAgentConnection;
  env: Record<string, string | undefined>;
  initializeResult: { authMethods?: readonly { id: string }[] };
}): Promise<void> {
  const methodId = resolveAcpAuthMethodId(
    args.initializeResult.authMethods,
    args.env,
  );
  if (methodId === undefined) {
    return;
  }
  try {
    await args.connection.request({
      method: "authenticate",
      params: { methodId, _meta: { headless: true } },
      resultSchema: z.unknown(),
    });
  } catch (error) {
    throw new AcpAuthRequiredError(
      error instanceof Error ? error.message : String(error),
    );
  }
}

async function loadAgentModelCatalog(
  listCommand: AcpAgentCommandParam,
): Promise<AgentModelCatalog | null> {
  const stdout = await execPortableFile(listCommand.command, listCommand.args, {
    ...(listCommand.cwd !== undefined ? { cwd: listCommand.cwd } : {}),
    env: {
      ...withoutBridgeRuntimeEnv(process.env),
      ...(listCommand.envVars ?? {}),
    },
    timeoutMs: MODEL_LIST_TIMEOUT_MS,
  }).then(
    ({ stdout: out }) => out,
    (error: { stdout?: string; stderr?: string }) => {
      if (isMissingExecutableError(error)) throw error;
      if (
        isAuthRequiredModelListError(error, error.stdout ?? "", error.stderr ?? "")
      ) {
        throw new AcpModelListAuthRequiredError();
      }
      return null;
    },
  );
  if (
    stdout
      ?.split("\n")
      .some((line) => line.trim() === SIGNED_OUT_MODEL_LIST_LINE)
  ) {
    throw new AcpModelListAuthRequiredError();
  }
  const key = JSON.stringify(listCommand);
  if (stdout === null) {
    process.stderr.write(
      `acp bridge: model list command "${listCommand.command}" failed\n`,
    );
    return cachedModelCatalog?.key === key ? cachedModelCatalog.catalog : null;
  }
  const catalog = buildAgentModelCatalog(parseAgentModelLines(stdout));
  if (!catalog) {
    process.stderr.write(
      `acp bridge: model list command "${listCommand.command}" printed no models\n`,
    );
    return cachedModelCatalog?.key === key ? cachedModelCatalog.catalog : null;
  }
  cachedModelCatalog = { key, catalog };
  return catalog;
}

async function loadSessionDiscoveredModels(
  agent: AcpAgentCommandParam,
  reasoningProbePriorityModelIds: readonly string[],
  parameterizedModelPicker: boolean,
  dialect: AcpDialect | undefined,
  probeReasoning: boolean,
  deadline: number,
): Promise<{ models: AvailableModel[] | null; currentModelId?: string }> {
  const key = JSON.stringify({
    agent,
    reasoningProbePriorityModelIds,
    parameterizedModelPicker,
    probeReasoning,
  });
  if (
    cachedSessionDiscoveredModels?.key === key &&
    Date.now() - cachedSessionDiscoveredModels.fetchedAt <
      SESSION_MODEL_DISCOVERY_TTL_MS
  ) {
    return { models: cachedSessionDiscoveredModels.models };
  }
  const generation = sessionDiscoveryGeneration;
  const cache = (models: AvailableModel[]): void => {
    if (generation === sessionDiscoveryGeneration) {
      cachedSessionDiscoveredModels = { key, models, fetchedAt: Date.now() };
    }
  };

  const childEnv = {
    ...withoutBridgeRuntimeEnv(process.env),
    ...(agent.envVars ?? {}),
  };
  let listsBeforePlugins = false;
  let updatedModelOption: AcpConfigOption | undefined;
  let agentExited = false;
  let listUpdated = (): void => {};
  const connection = createAcpAgentConnection({
    command: agent.command,
    args: agent.args,
    cwd: agent.cwd ?? process.cwd(),
    env: childEnv,
    recordThreadId: null,
    onNotification: (method, params) => {
      const update =
        listsBeforePlugins && method === "session/update"
          ? acpSessionNotificationParamsSchema.safeParse(params).data?.update
          : undefined;
      if (update?.sessionUpdate !== "config_option_update") return;
      const option = findAcpModelConfigOption(
        acpConfigStateResultSchema.safeParse(update).data?.configOptions,
      );
      if (option === undefined) return;
      updatedModelOption = option;
      listUpdated();
    },
    onRequest: (_method, _params, responder) => {
      responder.error(-32601, "ACP model discovery does not support requests");
    },
    onExit: () => {
      agentExited = true;
      listUpdated();
    },
  });

  let cleanUp!: () => void;
  const discovery = {
    connection,
    stopped: false,
    cleanedUp: new Promise<void>((resolve) => {
      cleanUp = resolve;
    }),
  };
  runningDiscoveries.add(discovery);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let listUpdateTimeout: ReturnType<typeof setTimeout> | undefined;
  let probeSessionId: string | undefined;
  let askedAt = 0;
  const timedOut = acpModelListTimeoutError(dialect);
  // A list a stop cut short fails, so the server keeps its last good one rather than "Agent default" (#4037).
  const stopped = new Error(
    "Model discovery stopped because the agent's bridge is shutting down.",
  );
  const timeoutReached = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => {
      void connection.kill({ descendants: true });
      reject(timedOut);
    }, deadline - Date.now());
  });

  try {
    const newSession = await Promise.race([
      (async () => {
        const initializeResult = await requestAcpInitialize(connection, {
          parameterizedModelPicker,
          fsAccess: false,
        });
        await authenticateAcpAgent({
          connection,
          env: childEnv,
          initializeResult,
        });
        // OpenCode 2 only: OpenCode 1 can also answer late, but with its final list.
        const agentInfo = z
          .object({ name: z.string(), version: z.string() })
          .safeParse(initializeResult.agentInfo).data;
        listsBeforePlugins =
          agentInfo?.name === "OpenCode" &&
          Number.parseInt(agentInfo.version, 10) >= 2;
        askedAt = Date.now();
        return await connection.request({
          method: "session/new",
          params: { cwd: agent.cwd ?? process.cwd(), mcpServers: [] },
          resultSchema: acpSessionNewResultSchema,
        });
      })(),
      timeoutReached,
    ]);
    probeSessionId = newSession.sessionId;
    if (timeout !== undefined) {
      clearTimeout(timeout);
      timeout = undefined;
    }

    let modelOption = findAcpModelConfigOption(newSession.configOptions);
    // A late answer is OpenCode's list before its plugins loaded: wait for the right one before the model switches
    // below, which resend the same list, and leave them their time. Only a list with other entries replaces it.
    const listed = modelOption;
    const listChanged = () =>
      updatedModelOption !== undefined &&
      !isDeepStrictEqual(updatedModelOption.options, listed?.options);
    if (
      listsBeforePlugins &&
      listed?.options?.length &&
      Date.now() - askedAt >= OPENCODE_PLUGIN_WAIT_MS
    ) {
      await new Promise<void>((resolve) => {
        listUpdateTimeout = setTimeout(
          resolve,
          // Never negative: Node warns and waits 1 ms anyway.
          Math.max(
            0,
            Math.min(
              OPENCODE_LIST_UPDATE_WAIT_MS,
              deadline -
                Date.now() -
                (probeReasoning ? ACP_NATIVE_REASONING_DISCOVERY_TIMEOUT_MS : 0),
            ),
          ),
        );
        listUpdated = () => {
          if (agentExited || listChanged()) resolve();
        };
        listUpdated();
      });
      if (discovery.stopped) {
        throw stopped;
      }
      if (listChanged()) modelOption = updatedModelOption;
    }
    const configOptionModels = buildModelCatalogFromConfigOptions(modelOption);
    const sessionModels = buildModelCatalogFromSessionModels(newSession.models);
    if (configOptionModels.length === 0 && sessionModels.length === 0) {
      // Hermes can name its current model with an empty list (a ChatGPT-login Codex model it can't list yet).
      const currentModelId = newSession.models?.currentModelId?.trim();
      return currentModelId
        ? { models: null, currentModelId }
        : { models: null };
    }

    if (configOptionModels.length === 0) {
      cache(sessionModels);
      return { models: sessionModels };
    }

    // Static levels (Hermes) mean one reasoning select for every model: read it from session/new instead of
    // switching to each model; without one, the static levels apply (#3605).
    const reasoningOption = findAcpThoughtLevelConfigOption(
      newSession.configOptions,
    );
    const reasoningByModel = probeReasoning
      ? await discoverAcpNativeReasoningByModel({
          connection,
          sessionId: newSession.sessionId,
          modelOption,
          reasoningProbePriorityModelIds,
          timeoutMs: Math.min(
            ACP_NATIVE_REASONING_DISCOVERY_TIMEOUT_MS,
            deadline - Date.now(),
          ),
        })
      : reasoningOption === undefined
        ? null
        : new Map(
            configOptionModels.map((model) => [
              model.id,
              buildAcpNativeReasoningSupport(reasoningOption),
            ]),
          );
    if (discovery.stopped) {
      throw stopped;
    }
    const models =
      reasoningByModel === null
        ? configOptionModels
        : buildModelCatalogFromConfigOptions(modelOption, reasoningByModel);
    cache(models);
    return { models };
  } catch (error) {
    if (discovery.stopped) {
      throw stopped;
    }
    if (error === timedOut) {
      throw error;
    }
    // A signed-out agent (agy answers session/new with -32000) must show Sign in, not a fake "Agent default" model.
    if (error instanceof AcpAuthRequiredError || isAcpAuthRequiredResponse(error)) {
      throw new AcpModelListAuthRequiredError();
    }
    // A missing CLI must show Install, not "Agent default" (the list-command path does the same).
    if (error instanceof Error && isMissingExecutableError(error.cause)) {
      throw error.cause;
    }
    process.stderr.write(
      `acp bridge: ACP-native model discovery for "${agent.command}" failed: ${
        error instanceof Error ? error.message : String(error)
      }\n`,
    );
    if (dialect?.id === "antigravity") {
      throw error;
    }
    return { models: null };
  } finally {
    if (timeout !== undefined) {
      clearTimeout(timeout);
    }
    if (listUpdateTimeout !== undefined) {
      clearTimeout(listUpdateTimeout);
    }
    // Also what the agent started: agy leaves the user's MCP servers running when it exits (#3564).
    const exited = connection.kill({ descendants: true });
    const deleteArgs =
      probeSessionId === undefined
        ? undefined
        : dialect?.deleteSessionArgs?.(agent.args, probeSessionId);
    // Best effort, in the background once the agent is gone: a delete never fails or slows the list.
    void exited
      .then(() =>
        deleteArgs === undefined
          ? undefined
          : execPortableFile(agent.command, deleteArgs, {
              cwd: agent.cwd ?? process.cwd(),
              env: childEnv,
              timeoutMs: DISCOVERY_SESSION_DELETE_TIMEOUT_MS,
            }),
      )
      // Not logged: the error quotes the whole command, which can carry a key (`env OPENAI_API_KEY=… opencode`).
      .catch(() => undefined)
      .finally(() => {
        runningDiscoveries.delete(discovery);
        cleanUp();
      });
  }
}

// Ends running discoveries' agents, so their probe sessions are deleted before the bridge exits (#4037).
function endDiscoveries(): Promise<unknown> {
  const ended = Array.from(runningDiscoveries, (discovery) => {
    discovery.stopped = true;
    void discovery.connection.kill({ descendants: true });
    return discovery.cleanedUp;
  });
  return Promise.race([
    Promise.all(ended),
    delay(DISCOVERY_STOP_WAIT_MS, undefined, { ref: false }),
  ]);
}

async function discoverAcpNativeReasoningByModel(args: {
  connection: AcpAgentConnection;
  sessionId: string;
  modelOption: AcpConfigOption | undefined;
  reasoningProbePriorityModelIds: readonly string[];
  timeoutMs: number;
}): Promise<ReadonlyMap<string, AcpNativeReasoningSupport> | null> {
  const modelOptions = args.modelOption?.options ?? [];
  if (!args.modelOption || modelOptions.length === 0) {
    return null;
  }
  const modelOption = args.modelOption;
  const modelByValue = new Map(
    modelOptions.map((model) => [model.value, model] as const),
  );
  const modelsToProbe: typeof modelOptions = [];
  const addedModels = new Set<string>();
  for (const value of args.reasoningProbePriorityModelIds) {
    const model = modelByValue.get(value);
    if (model && !addedModels.has(model.value)) {
      modelsToProbe.push(model);
      addedModels.add(model.value);
    }
  }
  for (const model of modelOptions) {
    if (!addedModels.has(model.value)) {
      modelsToProbe.push(model);
    }
  }

  const supportByModel = new Map<string, AcpNativeReasoningSupport>();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timeoutReached = new Promise<
    ReadonlyMap<string, AcpNativeReasoningSupport>
  >((resolve) => {
    timeout = setTimeout(() => {
      args.connection.kill();
      resolve(supportByModel);
    }, args.timeoutMs);
  });

  try {
    return await Promise.race([
      (async () => {
        for (const model of modelsToProbe) {
          const configState = await args.connection.request({
            method: "session/set_config_option",
            params: {
              sessionId: args.sessionId,
              configId: modelOption.id,
              value: model.value,
            },
            resultSchema: acpConfigStateResultSchema,
          });
          supportByModel.set(
            model.value,
            buildAcpNativeReasoningSupport(
              findAcpThoughtLevelConfigOption(configState.configOptions),
            ),
          );
        }
        return supportByModel;
      })(),
      timeoutReached,
    ]);
  } catch {
    return supportByModel.size > 0 ? supportByModel : null;
  } finally {
    if (timeout !== undefined) {
      clearTimeout(timeout);
    }
  }
}

function isMissingExecutableError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    error.code === "ENOENT" &&
    "syscall" in error &&
    typeof error.syscall === "string" &&
    error.syscall.startsWith("spawn")
  );
}

class AcpAuthRequiredError extends BridgeRecoveryError {
  constructor(message: string) {
    super({
      code: -32000,
      message,
      recovery: { kind: "authRequired", message, retryable: false },
    });
    this.name = "AcpAuthRequiredError";
  }
}

class AcpModelListAuthRequiredError extends AcpAuthRequiredError {
  constructor() {
    super(AUTH_REQUIRED_MODEL_LIST_ERROR_MESSAGE);
    this.name = "AcpModelListAuthRequiredError";
  }
}

function isAcpAuthRequiredText(...texts: readonly string[]): boolean {
  const text = texts.join("\n");
  return (
    text.includes("Authentication required") &&
    (text.includes("agent login") ||
      text.includes("CURSOR_API_KEY") ||
      text.includes("CURSOR_AUTH_TOKEN") ||
      text.includes("auth token") ||
      text.includes("api key") ||
      text.includes("login"))
  );
}

function isAuthRequiredModelListError(
  error: unknown,
  stdout: string,
  stderr: string,
): boolean {
  return isAcpAuthRequiredText(
    error instanceof Error ? error.message : String(error),
    stdout,
    stderr,
  );
}

const ACP_AUTH_REQUIRED_ERROR_CODE = -32000;
const ACP_AUTH_REQUIRED_ERROR_MESSAGE = "Authentication required";

function isAcpAuthRequiredResponse(error: unknown): boolean {
  return (
    error instanceof AcpAgentResponseError &&
    error.code === ACP_AUTH_REQUIRED_ERROR_CODE &&
    error.message.startsWith(ACP_AUTH_REQUIRED_ERROR_MESSAGE)
  );
}

/** omp answers an unknown method with -32603 "Unknown ACP ext method: ...". */
function isAcpMethodNotFound(error: unknown): boolean {
  return (
    error instanceof AcpAgentResponseError &&
    (error.code === -32601 || /unknown acp ext method/i.test(error.message))
  );
}

function withAcpAuthRequiredRecovery(error: unknown): unknown {
  if (error instanceof AcpAuthRequiredError) return error;
  if (
    error instanceof Error &&
    (isAcpAuthRequiredResponse(error) || isAcpAuthRequiredText(error.message))
  ) {
    return new AcpAuthRequiredError(error.message);
  }
  return error;
}

async function resolveAgentLaunchArgs(
  params: AcpSessionParams,
): Promise<{ args: string[]; warning: string | undefined }> {
  const selection = params.modelSelection;
  const agentArgs = applyPermissionCliArgs(
    params.agent.args,
    params.permissionCli,
    params.permissionMode,
  );
  const prefixArgs: string[] = [];
  let warning: string | undefined;

  if (selection && "selectFlag" in selection) {
    let resolved: string | undefined;
    const variantReasoningLevel =
      params.reasoningCli === undefined ? selection.reasoningLevel : undefined;
    if (
      variantReasoningLevel !== undefined ||
      selection.serviceTier === "fast"
    ) {
      const key = JSON.stringify(selection.listCommand);
      const catalog =
        cachedModelCatalog?.key === key
          ? cachedModelCatalog.catalog
          : await loadAgentModelCatalog(selection.listCommand);
      resolved = catalog?.resolveVariant({
        model: selection.model,
        reasoningLevel: variantReasoningLevel,
        serviceTier: selection.serviceTier,
      });
      if (resolved === undefined && variantReasoningLevel !== undefined) {
        warning = `Model "${selection.model}" has no ${variantReasoningLevel} reasoning variant; launching it at its default effort.`;
      }
    }
    prefixArgs.push(selection.selectFlag, resolved ?? selection.model);
  }

  if (
    params.reasoningCli !== undefined &&
    params.launchReasoningLevel !== undefined
  ) {
    const reasoningValue = resolveHintReasoningValue({
      hint: params.reasoningCli,
      reasoningLevel: params.launchReasoningLevel,
    });
    if (reasoningValue !== undefined) {
      prefixArgs.push(params.reasoningCli.flag, reasoningValue);
    } else if (warning === undefined) {
      warning = `Reasoning level "${params.launchReasoningLevel}" is not supported by this ACP agent's launch flag; launching it at its default effort.`;
    }
  }

  return {
    args: [...prefixArgs, ...agentArgs],
    warning,
  };
}

const MODEL_SELECT_ATTEMPTS = 3;
const MODEL_SELECT_RETRY_MS = 1_000;

interface SelectAcpNativeModelResult {
  model: string | undefined;
  configOptions: readonly AcpConfigOption[] | undefined;
  models: AcpSessionModels | undefined;
}

async function selectAcpNativeModel(args: {
  connection: AcpAgentConnection;
  sessionId: string;
  configOptions: readonly AcpConfigOption[] | undefined;
  models: AcpSessionModels | undefined;
  modelSelection: AcpSessionParams["modelSelection"];
  nativeReasoning: AcpBridgeNativeReasoning | undefined;
  /** Stop, or the agent's exit, ends the retry wait and the retries (#3036). */
  signal: AbortSignal;
  unlistedModelConfigId: string | undefined;
  allowUnlistedSetModel?: boolean;
}): Promise<SelectAcpNativeModelResult> {
  const selection = args.modelSelection;
  if (!selection || !("modelId" in selection)) {
    return {
      model:
        findAcpModelConfigOption(args.configOptions)?.currentValue ??
        args.models?.currentModelId,
      configOptions: args.configOptions,
      models: args.models,
    };
  }
  let configOptions = args.configOptions;
  let models = args.models;
  const modelOption = findAcpModelConfigOption(args.configOptions);
  const availableSessionModels = args.models?.availableModels ?? [];
  const sessionModelsIncludeSelection = availableSessionModels.some(
    (model) => model.modelId === selection.modelId,
  );
  // A session that lists no models still gets the chosen one when its agent may have failed to load its list (#3036).
  const unlisted =
    args.unlistedModelConfigId !== undefined &&
    !modelOption &&
    availableSessionModels.length === 0;
  const modelConfigId =
    modelOption?.id ?? (unlisted ? args.unlistedModelConfigId : undefined);
  const shouldSetModel =
    (modelOption && modelOption.currentValue !== selection.modelId) ||
    (!modelOption &&
      (sessionModelsIncludeSelection ||
        unlisted ||
        args.allowUnlistedSetModel === true) &&
      args.models?.currentModelId !== selection.modelId);
  if (shouldSetModel) {
    const requestModel = async (): Promise<AcpConfigStateResult | null> => {
      let configError: unknown;
      if (modelConfigId !== undefined) {
        try {
          return await args.connection.request({
            method: "session/set_config_option",
            params: {
              sessionId: args.sessionId,
              configId: modelConfigId,
              value: selection.modelId,
            },
            resultSchema: z.union([acpConfigStateResultSchema, z.null()]),
          });
        } catch (error) {
          configError = error;
        }
      }
      try {
        return await args.connection.request({
          method: "session/set_model",
          params: { sessionId: args.sessionId, modelId: selection.modelId },
          resultSchema: z.union([acpConfigStateResultSchema, z.null()]),
        });
      } catch (error) {
        // An agent without set_model (OpenCode, omp) already gave the real reason (#711).
        throw configError instanceof AcpAgentResponseError &&
          isAcpMethodNotFound(error)
          ? configError
          : error;
      }
    };
    const offered = modelOption
      ? (modelOption.options ?? []).map((option) => option.value)
      : availableSessionModels.map((model) => model.modelId);
    let configState: AcpConfigStateResult | null = null;
    for (let attempt = 1; ; attempt += 1) {
      try {
        configState = await requestModel();
        break;
      } catch (reason) {
        if (
          !(reason instanceof AcpAgentResponseError) ||
          isAcpAuthRequiredResponse(reason) ||
          (args.allowUnlistedSetModel === true && isAcpMethodNotFound(reason))
        ) {
          throw reason;
        }
        // A session can reject a model it lists: agy says "Unknown model ID" when its own model list failed to load,
        // and loads it again on the next request (#3036).
        if (
          attempt < MODEL_SELECT_ATTEMPTS &&
          (unlisted || offered.includes(selection.modelId)) &&
          !isAcpMethodNotFound(reason)
        ) {
          await delay(MODEL_SELECT_RETRY_MS, undefined, {
            signal: args.signal,
          }).catch(() => {});
          // Stop ends the retries; a gone agent fails the next try at once with its own reason.
          if (!args.signal.aborted || args.connection.exited) continue;
        }
        throw new AcpModelRejectedError(
          selection.modelId,
          `Model "${selection.modelId}" rejected: ${reason.message.replace(/\.?$/, ".")} ${
            offered.length === 0
              ? "This session offers no models."
              : `This session offers: ${offered.join(", ")}.`
          }`,
          reason,
        );
      }
    }
    configOptions =
      configState?.configOptions ??
      (modelOption && configOptions
        ? configOptions.map((option) =>
            option.id === modelOption.id
              ? { ...option, currentValue: selection.modelId }
              : option,
          )
        : configOptions);
    if (configState?.models !== undefined) {
      models = configState.models;
    } else if (models !== undefined) {
      models = { ...models, currentModelId: selection.modelId };
    } else if (!modelOption) {
      models = { currentModelId: selection.modelId, availableModels: [] };
    }
  }
  await selectAcpNativeReasoning({
    connection: args.connection,
    sessionId: args.sessionId,
    configOptions,
    modelSelection: selection,
    nativeReasoning: args.nativeReasoning,
  });
  await selectAcpNativeServiceTier({
    connection: args.connection,
    sessionId: args.sessionId,
    configOptions,
    modelSelection: selection,
  });
  return {
    model:
      findAcpModelConfigOption(configOptions)?.currentValue ?? selection.modelId,
    configOptions,
    models,
  };
}

async function selectAcpNativeReasoning(args: {
  connection: AcpAgentConnection;
  sessionId: string;
  configOptions: readonly AcpConfigOption[] | undefined;
  modelSelection: Extract<
    AcpSessionParams["modelSelection"],
    { modelId: string }
  >;
  nativeReasoning: AcpBridgeNativeReasoning | undefined;
}): Promise<void> {
  const reasoningLevel = args.modelSelection.reasoningLevel;
  if (reasoningLevel === undefined) {
    return;
  }
  const thoughtLevelOption =
    findAcpThoughtLevelConfigOption(args.configOptions) ??
    nativeReasoningToThoughtLevelOption(args.nativeReasoning);
  if (!thoughtLevelOption) {
    return;
  }
  const value = acpNativeReasoningLevelToValue(
    reasoningLevel,
    thoughtLevelOption,
  );
  if (value === undefined) {
    return;
  }
  try {
    await args.connection.request({
      method: "session/set_config_option",
      params: {
        sessionId: args.sessionId,
        configId: thoughtLevelOption.id,
        value,
      },
      resultSchema: acpConfigStateResultSchema,
    });
  } catch (error) {
    console.error(`ACP reasoning level ${value} was not applied:`, error);
  }
}

async function selectAcpNativeServiceTier(args: {
  connection: AcpAgentConnection;
  sessionId: string;
  configOptions: readonly AcpConfigOption[] | undefined;
  modelSelection: Extract<
    AcpSessionParams["modelSelection"],
    { modelId: string }
  >;
}): Promise<void> {
  const serviceTier = args.modelSelection.serviceTier;
  if (serviceTier === undefined) {
    return;
  }
  const fastOption = (args.configOptions ?? []).find(
    (option) => option.id === "fast" && option.type === "select",
  );
  const value = serviceTier === "fast" ? "true" : "false";
  if (!fastOption?.options?.some((option) => option.value === value)) {
    return;
  }
  await args.connection.request({
    method: "session/set_config_option",
    params: {
      sessionId: args.sessionId,
      configId: fastOption.id,
      value,
    },
    resultSchema: acpConfigStateResultSchema,
  });
}

function startsWithCommand(input: PromptInput[]): boolean {
  return input[0]?.type === "text" && input[0].text.startsWith("/");
}

function buildPromptContentBlocks(
  session: AcpThreadSession,
  input: PromptInput[],
): AcpContentBlock[] {
  const blocks: AcpContentBlock[] = [];

  const instructions = session.pendingInstructions;
  session.pendingInstructions = undefined;
  const instructionBlock: AcpContentBlock | null = instructions
    ? {
        type: "text",
        text: `<system_instructions>\n${instructions}\n</system_instructions>`,
      }
    : null;
  // An agent runs a slash command (agy's `/swarm`) only when the prompt starts with it, so the rules go after it.
  const command = startsWithCommand(input);
  if (instructionBlock && !command) blocks.push(instructionBlock);

  for (const item of input) {
    switch (item.type) {
      case "text":
        blocks.push({ type: "text", text: item.text });
        break;
      case "image":
        blocks.push({ type: "text", text: `[image attachment: ${item.url}]` });
        break;
      case "localImage": {
        if (!session.supportsImageInput) {
          blocks.push({
            type: "text",
            text: `[image attachment on disk: ${item.path}]`,
          });
          break;
        }
        try {
          const data = readFileSync(item.path).toString("base64");
          blocks.push({
            type: "image",
            data,
            mimeType: mimeTypeFromExtension(item.path),
          });
        } catch (error) {
          blocks.push({
            type: "text",
            text: `[unreadable image attachment: ${item.path} (${error instanceof Error ? error.message : String(error)})]`,
          });
        }
        break;
      }
      case "localFile":
        blocks.push({
          type: "resource_link",
          uri: `file://${item.path}`,
          name: item.name ?? basename(item.path),
        });
        break;
    }
  }

  if (instructionBlock && command) blocks.push(instructionBlock);
  return blocks;
}

function findOptionIdByKinds(
  options: AcpPermissionOption[],
  kinds: AcpPermissionOption["kind"][],
): string | undefined {
  for (const kind of kinds) {
    const option = options.find((candidate) => candidate.kind === kind);
    if (option) {
      return option.optionId;
    }
  }
  return undefined;
}

function pickPermissionOptionId(
  options: AcpPermissionOption[],
  decision: "allow_once" | "allow_for_session" | "deny",
): string | undefined {
  switch (decision) {
    case "allow_once":
      return findOptionIdByKinds(options, ["allow_once", "allow_always"]);
    case "allow_for_session":
      return findOptionIdByKinds(options, ["allow_always", "allow_once"]);
    case "deny":
      return findOptionIdByKinds(options, ["reject_once", "reject_always"]);
  }
}

function respondPermission(
  pending: PendingAcpPermission,
  decision: "allow_once" | "allow_for_session" | "deny" | null,
): void {
  if (decision === null) {
    pending.responder.result({ outcome: { outcome: "cancelled" } });
    return;
  }
  const optionId = pickPermissionOptionId(pending.options, decision);
  if (optionId === undefined) {
    pending.responder.result({ outcome: { outcome: "cancelled" } });
    return;
  }
  pending.responder.result({ outcome: { outcome: "selected", optionId } });
}

function cancelPendingPermissions(session: AcpThreadSession): void {
  for (const pending of session.pendingPermissions) {
    pending.responder.result({ outcome: { outcome: "cancelled" } });
  }
  session.pendingPermissions.clear();
}

function handlePermissionRequest(
  session: AcpThreadSession,
  params: unknown,
  responder: AcpAgentRequestResponder,
): void {
  const parsed = acpRequestPermissionParamsSchema.safeParse(params);
  if (!parsed.success) {
    responder.error(-32602, "Invalid session/request_permission params");
    return;
  }

  if (session.stopping || session.cancelRequested) {
    responder.result({ outcome: { outcome: "cancelled" } });
    return;
  }

  if (session.activePromptKind !== "turn") {
    if (session.policy.permissionMode === "full") {
      respondPermission(
        { responder, options: parsed.data.options },
        "allow_once",
      );
    } else {
      responder.error(
        -32000,
        "Permission denied: Cloudroom cannot request approval outside an active turn in accept-edits mode.",
      );
    }
    return;
  }

  const toolCall = parsed.data.toolCall;
  const bound =
    toolCall?.toolCallId !== undefined
      ? session.translator.notePermissionToolCall(session.bbThreadId, {
          toolCallId: toolCall.toolCallId,
          ...(toolCall.title !== undefined ? { title: toolCall.title } : {}),
          ...(toolCall.kind !== undefined ? { kind: toolCall.kind } : {}),
          ...(toolCall.rawKind !== undefined
            ? { rawKind: toolCall.rawKind }
            : {}),
          ...(toolCall.locations !== undefined
            ? { locations: toolCall.locations }
            : {}),
          ...(toolCall.rawInput !== undefined
            ? { rawInput: toolCall.rawInput }
            : {}),
          ...(toolCall.rawOutput !== undefined
            ? { rawOutput: toolCall.rawOutput }
            : {}),
        })
      : undefined;
  const pending: PendingAcpPermission = {
    responder,
    options: parsed.data.options,
  };

  if (session.policy.permissionMode === "full") {
    respondPermission(pending, "allow_once");
    return;
  }

  session.pendingPermissions.add(pending);

  const normalizedToolCall =
    toolCall?.toolCallId !== undefined && bound !== undefined
      ? {
          toolCallId: bound.toolCallId,
          ...(toolCall.title !== undefined ? { title: toolCall.title } : {}),
          ...(toolCall.kind !== undefined ? { kind: toolCall.kind } : {}),
          ...(toolCall.rawKind !== undefined
            ? { rawKind: toolCall.rawKind }
            : {}),
          ...(toolCall.content !== undefined
            ? { content: toolCall.content }
            : {}),
          ...(toolCall.rawInput !== undefined
            ? { rawInput: toolCall.rawInput }
            : {}),
          ...(toolCall.locations !== undefined
            ? { locations: toolCall.locations }
            : {}),
          startedToolCall: bound.event,
          injectedTool: session.translator.getInjectedToolBinding(
            session.bbThreadId,
            bound.toolCallId,
          ),
        }
      : undefined;

  const payload = buildAcpPermissionInteractionPayload({
    toolCall: normalizedToolCall,
    options: parsed.data.options,
    cwd: session.cwd,
    classifyToolCall: session.dialect.classifyToolCall,
    // Only the agent's own call, bound by its exact ID, before any output.
    streamedArgsTitle:
      bound?.event?.toolCallId === toolCall?.toolCallId &&
      toolCall?.rawOutput === undefined
        ? session.dialect.streamedArgsTitle
        : undefined,
    commandTitleInCodeTicks: session.dialect.commandTitleInCodeTicks,
  });
  void sendRuntimeRequest(BRIDGE_INBOUND_REQUEST_METHODS.interactionRequest, {
    providerThreadId: session.providerThreadId,
    threadId: session.bbThreadId,
    turnId: null,
    payload,
  })
    .then((result) => {
      if (!session.pendingPermissions.delete(pending)) {
        return;
      }
      session.wake.touch();
      const resolution = pendingInteractionResolutionSchema.safeParse(result);
      const response = resolution.success
        ? resolveAcpPermissionDecision({
            payload,
            resolution: resolution.data,
          })
        : null;
      respondPermission(pending, response?.decision ?? null);
    })
    .catch(() => {
      if (!session.pendingPermissions.delete(pending)) {
        return;
      }
      session.wake.touch();
      respondPermission(pending, null);
    });
}

function sliceFileContent(
  content: string,
  line: number | null | undefined,
  limit: number | null | undefined,
): string {
  if (line == null && limit == null) {
    return content;
  }
  const lines = content.split("\n");
  const startIndex = line == null ? 0 : Math.max(0, line - 1);
  const endIndex = limit == null ? lines.length : startIndex + limit;
  return lines.slice(startIndex, endIndex).join("\n");
}

async function handleFsReadTextFile(
  session: AcpThreadSession,
  params: unknown,
  responder: AcpAgentRequestResponder,
): Promise<void> {
  const parsed = acpReadTextFileParamsSchema.safeParse(params);
  if (!parsed.success) {
    responder.error(-32602, "Invalid fs/read_text_file params");
    return;
  }
  // Skill folders stay readable: session instructions point at their SKILL.md.
  if (
    session.policy.permissionMode === "accept-edits" &&
    !(await isPathInsideRoots(parsed.data.path, [
      ...session.policy.workspaceWriteRoots,
      ...readableSkillRootPaths,
    ]))
  ) {
    responder.error(
      -32000,
      `File reads outside the workspace are denied by Cloudroom's accept-edits permission mode: ${parsed.data.path}`,
    );
    return;
  }
  try {
    const content = await fs.readFile(parsed.data.path, "utf8");
    responder.result({
      content: sliceFileContent(content, parsed.data.line, parsed.data.limit),
    });
  } catch (error) {
    responder.error(
      -32603,
      error instanceof Error ? error.message : String(error),
    );
  }
}

async function handleFsWriteTextFile(
  session: AcpThreadSession,
  params: unknown,
  responder: AcpAgentRequestResponder,
): Promise<void> {
  const parsed = acpWriteTextFileParamsSchema.safeParse(params);
  if (!parsed.success) {
    responder.error(-32602, "Invalid fs/write_text_file params");
    return;
  }

  if (
    session.policy.permissionMode === "accept-edits" &&
    !(await isPathInsideRoots(
      parsed.data.path,
      session.policy.workspaceWriteRoots,
    ))
  ) {
    responder.error(
      -32000,
      `File writes outside the workspace are denied by Cloudroom's accept-edits permission mode: ${parsed.data.path}`,
    );
    return;
  }

  try {
    let oldText: string | undefined;
    try {
      oldText = await fs.readFile(parsed.data.path, "utf8");
    } catch {
      oldText = undefined;
    }
    await fs.mkdir(dirname(parsed.data.path), { recursive: true });
    await fs.writeFile(parsed.data.path, parsed.data.content, "utf8");

    emitForSession(session, ACP_FS_WRITE_METHOD, {
      threadId: session.bbThreadId,
      path: parsed.data.path,
      kind: oldText === undefined ? "add" : "update",
      ...(oldText === undefined ? {} : { oldText }),
      content: parsed.data.content,
    });
    // An object, not null: Rust ACP agents such as Devin read null as a Parse
    // error after the write succeeded, and retry it (#2061).
    responder.result({});
  } catch (error) {
    responder.error(
      -32603,
      error instanceof Error ? error.message : String(error),
    );
  }
}

function liveSessionForThread(
  roomThreadId: string,
): AcpThreadSession | undefined {
  const session = sessionsByRoomThreadId.get(roomThreadId);
  if (!session || session.stopping || session.providerThreadId === "") {
    return undefined;
  }
  return session;
}

function removeSession(session: AcpThreadSession): void {
  session.wake.end();
  for (const controller of session.pendingToolCalls) controller.abort();
  if (sessionsByRoomThreadId.get(session.bbThreadId) === session) {
    sessionsByRoomThreadId.delete(session.bbThreadId);
  }
  if (
    roomThreadIdByProviderThreadId.get(session.providerThreadId) ===
    session.bbThreadId
  ) {
    roomThreadIdByProviderThreadId.delete(session.providerThreadId);
  }
}

async function releaseCursorMcpApproval(
  session: AcpThreadSession,
): Promise<void> {
  const approval = session.cursorMcpApproval;
  session.cursorMcpApproval = undefined;
  if (!approval) {
    return;
  }
  try {
    await revokeCursorSessionMcpServer(approval);
  } catch (error) {
    process.stderr.write(
      `acp bridge: failed to remove Cursor session MCP approval for thread "${session.bbThreadId}": ${
        error instanceof Error ? error.message : String(error)
      }\n`,
    );
  }
}

function getSessionByProviderThreadId(
  providerThreadId: string,
): AcpThreadSession | undefined {
  const roomThreadId = roomThreadIdByProviderThreadId.get(providerThreadId);
  return roomThreadId ? sessionsByRoomThreadId.get(roomThreadId) : undefined;
}

type AcpSessionStartRequest =
  | { kind: "start"; params: AcpSessionParams }
  | {
      kind: "resume";
      params: AcpSessionParams;
      resumeProviderThreadId: string;
      /** A thread/resume, which comes before any message. */
      beforeTurn?: true;
      /** Restart in a turn/start after a lost session (#889), closed stream (#890) or new settings: aborts on Stop; `reloadOnly` never starts fresh. */
      recovery?: {
        signal: AbortSignal;
        reloadOnly: boolean;
        killOnAbort?: boolean;
      };
    }
  | {
      kind: "fork";
      params: AcpSessionParams;
      sourceProviderThreadId: string;
    };

async function startAgentSession(
  request: AcpSessionStartRequest,
): Promise<AcpThreadSession> {
  const params = request.params;
  const roomThreadId = params.threadId;

  const existing = sessionsByRoomThreadId.get(roomThreadId);
  if (existing) {
    await stopSession(existing);
  }

  const dialect = resolveAcpDialect({
    ...(params.dialectId === undefined ? {} : { dialectId: params.dialectId }),
    command: params.agent.command,
  });
  const translator = createAcpDeltaTranslator({
    cwd: params.cwd,
    dialect,
  });
  translator.configureInjectedTools(
    (params.dynamicTools ?? []).map((tool) => ({
      name: tool.name,
      ...(tool.presentation === undefined
        ? {}
        : { presentation: tool.presentation }),
    })),
  );
  const deferredEmits: {
    method: string;
    params: Record<string, unknown>;
    sessionId: string | undefined;
  }[] = [];
  const emitStartNotification: AcpDeferredStartEmitter = (
    method,
    notificationParams,
    sessionId,
  ) => {
    deferredEmits.push({ method, params: notificationParams, sessionId });
  };

  const launch = await resolveAgentLaunchArgs(params);
  if (launch.warning) {
    emitStartNotification(ACP_WARNING_METHOD, {
      threadId: roomThreadId,
      summary: launch.warning,
    });
  }
  const agentLabel = [params.agent.command, ...params.agent.args].join(" ");
  let session: AcpThreadSession;
  const childEnv = {
    ...withoutBridgeRuntimeEnv(process.env),
    ...params.envVars,
    ...permissionEnvForMode(params.permissionEnv, params.permissionMode),
  };
  await dialect.prepareLaunch?.(params.agent.command, childEnv);
  if (request.kind === "resume" && request.recovery?.signal.aborted) {
    throw new Error("Stopped before the agent restarted");
  }
  // Ends a model retry when the agent exits (release, Stop, crash) or Stop cancels a restart (#3036).
  const agentExit = new AbortController();
  const startSignal =
    request.kind === "resume" && request.recovery
      ? AbortSignal.any([agentExit.signal, request.recovery.signal])
      : agentExit.signal;
  const connection = createAcpAgentConnection({
    command: params.agent.command,
    args: launch.args,
    cwd: params.cwd,
    env: childEnv,
    recordThreadId: roomThreadId,
    onNotification: (method, notificationParams) =>
      handleAgentNotification(session, method, notificationParams),
    onRequest: (method, requestParams, responder) =>
      handleAgentRequest(session, method, requestParams, responder),
    onExit: (info) => {
      agentExit.abort();
      const wasCurrent = sessionsByRoomThreadId.get(roomThreadId) === session;
      const hadPendingPrompt = session.promptRequestPending;
      cancelPendingPermissions(session);
      if (!session.stopping) {
        removeSession(session);
      }
      if (!wasCurrent || session.stopping || session.providerThreadId === "") {
        return;
      }
      void releaseCursorMcpApproval(session);
      const reportExit = (): void => {
        session.exitReportPending = false;
        if (session.stopping) return;
        const backgroundDeltas = session.translator.closeBackgroundCommands(
          session.bbThreadId,
          "failed",
        );
        if (backgroundDeltas.length > 0) {
          sendThreadDeltas(session.bbThreadId, backgroundDeltas);
        }
        if (session.promptErrorEmitted) return;
        emitSessionError(
          session,
          `ACP agent "${agentLabel}" exited unexpectedly` +
            `${info.code !== null ? ` (code ${info.code})` : ""}` +
            `${info.stderrTail ? `: ${info.stderrTail}` : ""}`,
        );
        session.activePromptKind = null;
        session.wake.disarm();
      };
      if (hadPendingPrompt) {
        // Give an already-delivered JSON-RPC error response one microtask to settle first.
        session.exitReportPending = true;
        queueMicrotask(reportExit);
      } else {
        reportExit();
      }
    },
  });
  session = {
    bbThreadId: roomThreadId,
    turnOutput: false,
    steerCancelWaiting: false,
    // A fork's replayed history arrives before its session ID, so it never marks a reply itself.
    replied: request.kind === "fork",
    heldReply: null,
    lastAgentMessageText: "",
    construction: params,
    providerThreadId: "",
    cwd: params.cwd,
    env: childEnv,
    dialect,
    translator,
    contextEstimate:
      dialect.contextEstimate === undefined
        ? undefined
        : createAcpContextEstimate(dialect.contextEstimate),
    lastExactContextWindow: undefined,
    model: undefined,
    configOptions: undefined,
    models: undefined,
    connection,
    supportsImageInput: false,
    supportsLoadSession: false,
    joinsSteering: false,
    joinedSteers: [],
    policy: {
      permissionMode: params.permissionMode,
      workspaceWriteRoots: params.workspaceWriteRoots,
    },
    pendingInstructions: [params.instructions, dialect.workspaceInstructions?.(params.cwd)].filter(Boolean).join("\n\n") || undefined,
    activePromptKind: null,
    wake: createAcpWake({
      isIdle: () => session.activePromptKind === null,
      isHeld: () =>
        session.pendingPermissions.size > 0 ||
        session.pendingToolCalls.size > 0,
      isNotice: dialect.isNotice,
      openTurn: () => {
        session.activePromptKind = "turn";
        session.promptErrorEmitted = false;
        emitForSession(session, ACP_TURN_STARTED_METHOD, {
          threadId: roomThreadId,
        });
      },
      closeTurn: () => finishTurn(session, "end_turn"),
    }),
    compactionAgentMessage: "",
    queuedInputs: [],
    promptRequestPending: false,
    cancelRequested: false,
    providerStreamClosed: false,
    sessionLost: false,
    loading: false,
    beforeTurnResume: request.kind === "resume" && request.beforeTurn === true,
    loadingSessionId: undefined,
    pendingLoadUsageUpdate: undefined,
    stopping: false,
    stopPromise: undefined,
    promptErrorEmitted: false,
    exitReportPending: false,
    turnSettled: undefined,
    pendingPermissions: new Set(),
    pendingToolCalls: new Set(),
    cursorMcpApproval: undefined,
    deferStartEmit: emitStartNotification,
  };
  sessionsByRoomThreadId.set(roomThreadId, session);
  const recoveryAbort =
    request.kind === "resume" && request.recovery?.killOnAbort
      ? request.recovery.signal
      : undefined;
  const onRecoveryAbort = (): void => {
    session.stopping = true;
    connection.kill();
  };
  if (recoveryAbort) {
    if (recoveryAbort.aborted) {
      onRecoveryAbort();
    } else {
      recoveryAbort.addEventListener("abort", onRecoveryAbort, { once: true });
    }
  }

  try {
    const initializeResult = await requestAcpInitialize(connection, {
      parameterizedModelPicker: params.parameterizedModelPicker,
      fsAccess: true,
    });
    await authenticateAcpAgent({
      connection,
      env: childEnv,
      initializeResult,
    });
    session.supportsImageInput =
      initializeResult.agentCapabilities?.promptCapabilities?.image ?? false;
    const supportsLoadSession =
      initializeResult.agentCapabilities?.loadSession ?? false;
    const supportsFork =
      initializeResult.agentCapabilities?.sessionCapabilities?.fork != null;
    if (request.kind === "fork" && !supportsFork) {
      throw new Error(
        `ACP agent "${agentLabel}" does not advertise session/fork support.`,
      );
    }
    session.supportsLoadSession = supportsLoadSession;
    session.joinsSteering = acpJoinsSteering(
      dialect,
      initializeResult.agentCapabilities,
    );
    const sessionCapabilities =
      initializeResult.agentCapabilities?.sessionCapabilities;
    const mcpServers =
      dialect.sessionMcpServers === false
        ? []
        : await buildSessionMcpServers(params);
    const mcpServer = mcpServers[0];
    if (mcpServer) {
      session.cursorMcpApproval = await approveCursorSessionMcpServer({
        agentCommand: params.agent.command,
        config: mcpServer,
        cwd: params.cwd,
        env: childEnv,
      });
      if (session.cursorMcpApproval?.installedByBb) {
        process.stderr.write(
          `acp bridge: installed Cursor session MCP approval for thread "${roomThreadId}"\n`,
        );
      }
    }

    let sessionId: string | undefined;
    let loadedConfigOptions: readonly AcpConfigOption[] | undefined;
    let loadedModels: AcpSessionModels | undefined;
    const openSession =
      request.kind === "fork" ? undefined : dialect.openSession;
    if (openSession) {
      const selection = params.modelSelection;
      const opening = {
        command: params.agent.command,
        env: childEnv,
        cwd: params.cwd,
        fullAccess: params.permissionMode === "full",
        ...(selection && "modelId" in selection
          ? { model: selection.modelId, reasoningLevel: selection.reasoningLevel }
          : {}),
      };
      const open = async (resumeId?: string) => {
        const id = await openSession({
          ...opening,
          ...(resumeId === undefined ? {} : { resumeId }),
        });
        const state = await connection.request({
          method: "session/resume",
          params: { sessionId: id, cwd: params.cwd, mcpServers },
          resultSchema: z.union([acpConfigStateResultSchema, z.null()]),
        });
        return { id, state };
      };
      let opened: Awaited<ReturnType<typeof open>> | undefined;
      if (request.kind === "resume") {
        try {
          opened = await open(request.resumeProviderThreadId);
        } catch (error) {
          if (request.recovery?.reloadOnly) throw error;
          console.error(`ACP session restore failed for ${request.resumeProviderThreadId}; starting a new session:`, error);
          emitStartNotification(ACP_WARNING_METHOD, {
            threadId: roomThreadId,
            summary: `${agentLabel} could not restore the previous session; continuing in a fresh session without in-agent history.`,
          });
        }
      }
      opened ??= await open();
      sessionId = opened.id;
      loadedConfigOptions = opened.state?.configOptions;
      loadedModels = opened.state?.models;
    } else if (request.kind === "fork") {
      const forkedSession = await connection.request({
        method: "session/fork",
        params: {
          sessionId: request.sourceProviderThreadId,
          cwd: params.cwd,
          mcpServers,
        },
        resultSchema: acpSessionForkResultSchema,
      });
      if (
        forkedSession.sessionId === request.sourceProviderThreadId ||
        getSessionByProviderThreadId(forkedSession.sessionId) !== undefined
      ) {
        throw new Error(
          `ACP agent "${agentLabel}" returned an active session ID for session/fork.`,
        );
      }
      sessionId = forkedSession.sessionId;
      loadedConfigOptions = forkedSession.configOptions;
      loadedModels = forkedSession.models;
    } else if (request.kind === "resume" && supportsLoadSession) {
      dialect.prepareRestore?.(
        request.resumeProviderThreadId,
        params.cwd,
        childEnv,
      );
      session.loading = true;
      session.loadingSessionId = request.resumeProviderThreadId;
      session.pendingLoadUsageUpdate = undefined;
      try {
        const restoreMethod =
          dialect.resumeSession === true && sessionCapabilities?.resume != null
            ? "session/resume"
            : "session/load";
        const configState = await retryWhileSessionBusy(dialect, () =>
          connection.request({
            method: restoreMethod,
            params: {
              sessionId: request.resumeProviderThreadId,
              cwd: params.cwd,
              mcpServers,
            },
            resultSchema: z.union([acpConfigStateResultSchema, z.null()]),
          }),
        );
        loadedConfigOptions = configState?.configOptions;
        loadedModels = configState?.models;
        sessionId = request.resumeProviderThreadId;
      } catch (error) {
        if (session.beforeTurnResume) throwIfAgentUnreachable(dialect, error);
        // Resume failed, so a fresh session starts below; log why so the lost context is traceable.
        console.error(`ACP session restore failed for ${request.resumeProviderThreadId}; starting a new session:`, error);
        sessionId = undefined;
        session.loading = false;
        session.loadingSessionId = undefined;
        session.pendingLoadUsageUpdate = undefined;
      }
    }

    if (
      sessionId === undefined &&
      request.kind === "resume" &&
      request.recovery?.reloadOnly
    ) {
      throw new Error(`ACP agent "${agentLabel}" could not reload the session`);
    }
    let loadedSession = false;
    let emittedLoadUsage = false;
    if (sessionId === undefined) {
      session.loading = false;
      session.loadingSessionId = undefined;
      session.pendingLoadUsageUpdate = undefined;
      // A failed restore may have replayed a reply; the fresh session has none.
      session.replied = false;
      const systemPrompt = sessionSystemPrompt(
        dialect,
        sessionCapabilities?.systemPrompt,
        session.pendingInstructions,
      );
      const newSession = await connection
        .request({
          method: "session/new",
          params: {
            cwd: params.cwd,
            mcpServers,
            ...(systemPrompt === undefined ? {} : { systemPrompt }),
          },
          resultSchema: acpSessionNewResultSchema,
        })
        .catch((error: unknown) => {
          // A fresh thread's start sent no message yet, so the daemon retries it (#3282).
          if (request.kind === "start") throwIfAgentUnreachable(dialect, error);
          throw error;
        });
      if (systemPrompt !== undefined) {
        session.pendingInstructions = undefined;
      }
      sessionId = newSession.sessionId;
      session.contextEstimate?.reset();
      const selected = await selectAcpNativeModel({
        connection,
        sessionId,
        configOptions: newSession.configOptions,
        models: newSession.models,
        modelSelection: params.modelSelection,
        nativeReasoning: params.nativeReasoning,
        signal: startSignal,
        unlistedModelConfigId: dialect.unlistedModelConfigId,
      });
      session.model = selected.model;
      session.configOptions = selected.configOptions;
      session.models = selected.models;
      if (request.kind === "resume") {
        emitStartNotification(ACP_WARNING_METHOD, {
          threadId: roomThreadId,
          summary: `${agentLabel} could not restore the previous session; continuing in a fresh session without in-agent history.`,
        });
      }
    } else {
      loadedSession = true;
      const selected = await selectAcpNativeModel({
        connection,
        sessionId,
        configOptions: loadedConfigOptions,
        models: loadedModels,
        modelSelection: params.modelSelection,
        nativeReasoning: params.nativeReasoning,
        signal: startSignal,
        // A loaded session keeps its saved model while its list is down; a blind switch would block the prompt.
        unlistedModelConfigId: undefined,
      });
      session.model = selected.model;
      session.configOptions = selected.configOptions;
      session.models = selected.models;
      const loadUsageUpdate = session.pendingLoadUsageUpdate;
      session.loading = false;
      session.loadingSessionId = undefined;
      session.pendingLoadUsageUpdate = undefined;
      if (loadUsageUpdate) {
        emittedLoadUsage = true;
        session.lastExactContextWindow = loadUsageUpdate.size;
        emitStartNotification(ACP_UPDATE_METHOD, {
          threadId: session.bbThreadId,
          update: loadUsageUpdate,
        });
      }
    }

    if (session.stopping) {
      throw new Error(
        `ACP session for thread "${roomThreadId}" was released during construction`,
      );
    }
    session.providerThreadId = sessionId;
    roomThreadIdByProviderThreadId.set(sessionId, roomThreadId);
    sendNotification(BRIDGE_NOTIFICATION_METHODS.threadIdentity, {
      threadId: roomThreadId,
      providerThreadId: sessionId,
      sessionRestorable: session.supportsLoadSession,
    });
    sendThreadDeltas(roomThreadId, [{ kind: "session.reset" }]);
    session.deferStartEmit = undefined;
    for (const deferred of deferredEmits) {
      if (
        deferred.sessionId !== undefined &&
        deferred.sessionId !== sessionId
      ) {
        continue;
      }
      emitForSession(session, deferred.method, deferred.params);
    }
    deferredEmits.length = 0;
    if (loadedSession && !emittedLoadUsage) {
      emitStoredContextUsage(session);
    }
    return session;
  } catch (error) {
    session.stopping = true;
    session.deferStartEmit = undefined;
    connection.kill();
    removeSession(session);
    await releaseCursorMcpApproval(session);
    const startError =
      error instanceof Error
        ? dialect.startError?.(error.message, params.agent.command)
        : undefined;
    if (startError === undefined) throw error;
    // A reworded model rejection stays one: a mid-thread switch reloads the previous session on it (#2822).
    throw error instanceof AcpModelRejectedError
      ? new AcpModelRejectedError(error.rejectedModelId, startError, error)
      : new Error(startError);
  } finally {
    recoveryAbort?.removeEventListener("abort", onRecoveryAbort);
  }
}

const sessionRecoveries = new Map<string, AbortController>();
const pendingSessionRestores = new Map<string, Promise<void>>();
const REJECTED_SWITCH_RESTORE_TIMEOUT_MS = 15_000;

/**
 * Restores a working session in the background after a rebuild failed on a rejected model switch (#2822),
 * so turn/start returns the model rejection immediately without risking the RPC timeout.
 */
function scheduleRejectedSwitchRestore(args: {
  threadId: string;
  previousProviderThreadId: string;
  previousConstruction: AcpSessionParams;
}): void {
  const { threadId, previousProviderThreadId, previousConstruction } = args;
  sessionRecoveries.get(threadId)?.abort();
  const stop = new AbortController();
  sessionRecoveries.set(threadId, stop);
  const timeout = setTimeout(
    () => stop.abort(),
    REJECTED_SWITCH_RESTORE_TIMEOUT_MS,
  );
  timeout.unref?.();
  let work: Promise<void> | undefined;
  work = (async () => {
    try {
      const restored = await startAgentSession({
        kind: "resume",
        params: previousConstruction,
        resumeProviderThreadId: previousProviderThreadId,
        recovery: { signal: stop.signal, reloadOnly: true, killOnAbort: true },
      });
      if (stop.signal.aborted) {
        await stopSession(restored);
      }
    } catch (error) {
      if (!stop.signal.aborted) {
        console.error(
          `ACP background restore after rejected model switch failed for ${threadId}:`,
          error,
        );
      }
    } finally {
      clearTimeout(timeout);
      if (sessionRecoveries.get(threadId) === stop) {
        sessionRecoveries.delete(threadId);
      }
      if (pendingSessionRestores.get(threadId) === work) {
        pendingSessionRestores.delete(threadId);
      }
    }
  })();
  pendingSessionRestores.set(threadId, work);
}

/**
 * Restarts an agent whose provider stream closed (#890) and reloads its
 * session, or whose session was lost (#889) and reloads it or starts fresh.
 * Returns why the message must not be sent when Stop came first or the
 * restart failed; a failed restart keeps the session marked for a retry.
 */
async function recoverSession(
  old: AcpThreadSession,
  params: AcpSessionParams,
): Promise<AcpThreadSession | string> {
  const stop = new AbortController();
  sessionRecoveries.set(old.bbThreadId, stop);
  try {
    await stopSession(old, { tree: true });
    const session = await startAgentSession({
      kind: "resume",
      params,
      resumeProviderThreadId: old.providerThreadId,
      recovery: { signal: stop.signal, reloadOnly: old.providerStreamClosed },
    });
    if (!stop.signal.aborted) return session;
    await stopSession(session);
  } catch (error) {
    if (!stop.signal.aborted && !sessionsByRoomThreadId.has(old.bbThreadId)) {
      old.stopping = false;
      old.stopPromise = undefined;
      sessionsByRoomThreadId.set(old.bbThreadId, old);
      roomThreadIdByProviderThreadId.set(old.providerThreadId, old.bbThreadId);
      console.error("ACP session recovery failed:", error);
      return old.providerStreamClosed
        ? "The agent lost its connection and could not reload this conversation. Your message was not sent; send it again to retry."
        : "The agent lost this session and could not restart. Your message was not sent; send it again to retry.";
    }
  } finally {
    if (sessionRecoveries.get(old.bbThreadId) === stop) {
      sessionRecoveries.delete(old.bbThreadId);
    }
  }
  return "Stopped before the agent restarted; your message was not sent.";
}

async function stopSession(
  session: AcpThreadSession,
  killOptions?: { tree?: boolean },
): Promise<void> {
  if (session.stopPromise) {
    return session.stopPromise;
  }
  session.stopping = true;
  session.wake.disarm();
  const work = (async () => {
    dropQueuedTurnInputs(
      session,
      "ACP session stopped before the steer was sent",
    );
    cancelPendingPermissions(session);

    if (session.activePromptKind !== null && !session.connection.exited) {
      session.connection.notify("session/cancel", {
        sessionId: session.providerThreadId,
      });
      if (session.turnSettled) {
        await Promise.race([
          session.turnSettled,
          new Promise<void>((resolveTimeout) =>
            setTimeout(resolveTimeout, THREAD_STOP_CANCEL_TIMEOUT_MS),
          ),
        ]);
      }
    }
    settleInterruptedPrompt(session);
    sendEndedBackgroundCommands(session);

    const exited = session.connection.kill(
      session.dialect.stopEndsCommands
        ? { ...killOptions, descendants: true }
        : killOptions,
    );
    try {
      await Promise.all([exited, releaseCursorMcpApproval(session)]);
    } finally {
      removeSession(session);
    }
  })();
  session.stopPromise = work;
  return work;
}

function settleInterruptedPrompt(session: AcpThreadSession): void {
  switch (session.activePromptKind) {
    case "turn":
      finishTurn(session, "cancelled");
      return;
    case "compaction":
      finishCompaction(session, { status: "interrupted" });
      return;
    case null:
      return;
  }
}

/**
 * A stopped agent's background commands end with it, and the next agent
 * can't see them, so nothing else would close their rows (#4194).
 */
function sendEndedBackgroundCommands(session: AcpThreadSession): void {
  sendThreadDeltas(
    session.bbThreadId,
    session.translator.closeBackgroundCommands(session.bbThreadId, "stopped"),
  );
}

async function releaseSession(session: AcpThreadSession): Promise<void> {
  if (session.stopPromise) {
    return session.stopPromise;
  }
  session.stopping = true;
  session.wake.disarm();
  const work = (async () => {
    dropQueuedTurnInputs(
      session,
      "ACP session released before the steer was sent",
    );
    cancelPendingPermissions(session);
    settleInterruptedPrompt(session);
    sendEndedBackgroundCommands(session);
    const exited = session.connection.kill();
    try {
      await Promise.all([exited, releaseCursorMcpApproval(session)]);
    } finally {
      removeSession(session);
    }
  })();
  session.stopPromise = work;
  return work;
}

function joinSteer(
  session: AcpThreadSession,
  steerMeta: string,
  pending: AcpPendingTurnInput,
): void {
  const prompt = buildPromptContentBlocks(session, pending.input);
  session.contextEstimate?.addPrompt(prompt);
  session.joinedSteers.push(
    session.connection
      .request({
        method: "session/prompt",
        params: {
          sessionId: session.providerThreadId,
          prompt,
          _meta: { [steerMeta]: { steer: true } },
        },
        resultSchema: acpPromptResultSchemaFor(session.dialect),
      })
      .then(
        (result) => {
          emitPromptUsage(session, result);
          return result.stopReason;
        },
        (error: unknown) => {
          console.error("ACP steer failed:", error);
          return undefined;
        },
      ),
  );
  acceptTurnInput(session, pending);
}

const SESSION_BUSY_ATTEMPTS = 4;
const SESSION_BUSY_RETRY_MS = 500;

/** Cursor's outage error is not a lost session: the daemon retries it before sending a message. */
function throwIfAgentUnreachable(dialect: AcpDialect, error: unknown): void {
  if (
    dialect.unreachableError !== undefined &&
    error instanceof AcpAgentResponseError &&
    error.message.includes(dialect.unreachableError)
  ) {
    throw Object.assign(
      new Error(`The agent couldn't reach its servers: ${error.message}`, { cause: error }),
      { code: "agent_unreachable" },
    );
  }
}

const shouldRetryBusyPrompt = (
  session: AcpThreadSession,
  error: unknown,
  attempt: number,
  hasHeldReply: boolean,
): boolean =>
  session.dialect.retryBusyPrompt === true &&
  !session.stopping &&
  !session.connection.exited &&
  !session.cancelRequested &&
  !session.turnOutput &&
  !hasHeldReply &&
  attempt < SESSION_BUSY_ATTEMPTS - 1 &&
  error instanceof AcpAgentResponseError &&
  session.dialect.isBusySession?.(error.message) === true;

async function retryWhileSessionBusy<T>(
  dialect: AcpDialect,
  request: () => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await request();
    } catch (error) {
      if (
        attempt >= SESSION_BUSY_ATTEMPTS ||
        !(error instanceof AcpAgentResponseError) ||
        dialect.isBusySession?.(error.message) !== true
      ) {
        throw error;
      }
      await new Promise((resolve) =>
        setTimeout(resolve, SESSION_BUSY_RETRY_MS),
      );
    }
  }
}

function sessionSystemPrompt(
  dialect: AcpDialect,
  capability: unknown,
  instructions: string | undefined,
): { type: "text"; text: string }[] | undefined {
  const limit = dialect.systemPromptLimit;
  if (
    limit === undefined ||
    capability == null ||
    instructions === undefined ||
    Buffer.byteLength(instructions) > limit
  ) {
    return undefined;
  }
  return [{ type: "text", text: instructions }];
}

function requestSteerCancel(session: AcpThreadSession): void {
  if (
    session.dialect.steerWaits === true ||
    session.stopping ||
    session.cancelRequested ||
    !session.promptRequestPending ||
    session.connection.exited
  ) {
    return;
  }
  // A prompt's first output shows its turn started (#3843).
  if (
    session.dialect.steerCancelWaitsForOutput === true &&
    !session.turnOutput
  ) {
    session.steerCancelWaiting = true;
    return;
  }
  session.cancelRequested = true;
  cancelPendingPermissions(session);
  session.connection.notify("session/cancel", {
    sessionId: session.providerThreadId,
  });
}

function acceptTurnInput(
  session: AcpThreadSession,
  pending: AcpPendingTurnInput,
): void {
  sendThreadDeltas(session.bbThreadId, [
    { kind: "input.accepted", clientRequestId: pending.clientRequestId },
  ]);
  const requestId = takeTurnInputRequestId(pending);
  if (requestId !== null) {
    sendResult(requestId, { threadId: session.bbThreadId });
  }
}

function dropTurnInput(pending: AcpPendingTurnInput, reason: string): void {
  const requestId = takeTurnInputRequestId(pending);
  if (requestId !== null) {
    sendError(requestId, -32000, reason);
  }
}

function takeTurnInputRequestId(
  pending: AcpPendingTurnInput,
): AcpBridgeRequestId | null {
  const requestId = pending.requestId;
  pending.requestId = null;
  return requestId;
}

function dropQueuedTurnInputs(session: AcpThreadSession, reason: string): void {
  for (const pending of session.queuedInputs.splice(0)) {
    dropTurnInput(pending, reason);
  }
}

function finishTurn(
  session: AcpThreadSession,
  stopReason: z.infer<typeof acpStopReasonSchema>,
): void {
  if (session.activePromptKind !== "turn") {
    return;
  }
  endWake(session);
  for (const controller of session.pendingToolCalls) controller.abort();
  session.activePromptKind = null;
  dropQueuedTurnInputs(session, "ACP turn ended before the steer was sent");
  session.promptRequestPending = false;
  session.cancelRequested = false;
  emitContextEstimate(session);
  emitForSession(session, ACP_TURN_COMPLETED_METHOD, {
    threadId: session.bbThreadId,
    stopReason,
  });
}

const TURN_OUTPUT_UPDATES: ReadonlySet<string> = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
]);

/** Ends a turn the agent started itself, whether it is over or a prompt takes it over. */
function endWake(session: AcpThreadSession): void {
  if (!session.wake.active) {
    return;
  }
  session.wake.end();
  cancelPendingPermissions(session);
}

function runTurn(
  session: AcpThreadSession,
  firstInput: AcpPendingTurnInput,
): void {
  session.activePromptKind = "turn";
  emitForSession(session, ACP_TURN_STARTED_METHOD, {
    threadId: session.bbThreadId,
  });
  runPrompts(session, firstInput);
}

/** Sends the input, then the steers queued behind it, all in one prompt, and ends the turn. */
function runPrompts(
  session: AcpThreadSession,
  firstInput: AcpPendingTurnInput,
): void {
  session.turnSettled = (async () => {
    let pending = [firstInput];
    let refused: typeof pending | null = null;
    let busyAttempts = 0;
    for (;;) {
      if (session.stopping) {
        for (const input of pending)
          dropTurnInput(input, "ACP session is stopping");
        finishTurn(session, "cancelled");
        return;
      }

      let stopReason: z.infer<typeof acpStopReasonSchema>;
      session.cancelRequested = false;
      session.steerCancelWaiting = false;
      session.promptErrorEmitted = false;
      // Only this prompt's output counts: a follow-up sent after a steer's
      // cancel must not borrow the earlier reply's (#1721).
      session.turnOutput = false;
      // Typed wide: chunks fill it while the prompt below is awaited.
      session.heldReply = null as AcpThreadSession["heldReply"];
      session.lastAgentMessageText = "";
      try {
        session.promptRequestPending = true;
        const prompt = buildPromptContentBlocks(
          session,
          pending.flatMap((input) => input.input),
        );
        if (busyAttempts === 0 && refused !== pending) {
          session.contextEstimate?.addPrompt(prompt);
        }
        const promptResult = session.connection.request({
          method: "session/prompt",
          params: { sessionId: session.providerThreadId, prompt },
          resultSchema: acpPromptResultSchemaFor(session.dialect),
        });
        if (session.connection.exited) {
          await promptResult;
        }
        if (busyAttempts === 0 && refused !== pending) {
          for (const input of pending) acceptTurnInput(session, input);
        }
        const result = await promptResult;
        emitPromptUsage(session, result);
        session.wake.promptEnded();
        const lateText = session.dialect.lateTextMs;
        if (lateText !== undefined) await new Promise((resolve) => setTimeout(resolve, lateText));
        stopReason = result.stopReason;
        for (
          let joined = session.joinedSteers.shift();
          joined !== undefined;
          joined = session.joinedSteers.shift()
        ) {
          stopReason = (await joined) ?? stopReason;
        }
      } catch (error) {
        const held = session.heldReply;
        session.heldReply = null;
        const notice = held && held !== "decided" ? held : null;
        if (shouldRetryBusyPrompt(session, error, busyAttempts, notice !== null)) {
          session.promptRequestPending = false;
          busyAttempts += 1;
          await new Promise((resolve) => setTimeout(resolve, SESSION_BUSY_RETRY_MS));
          if (session.connection.exited && !session.stopping) {
            dropQueuedTurnInputs(session, "ACP agent exited before the steer was sent");
            return;
          }
          continue;
        }
        const failure = !session.stopping && !session.cancelRequested && error instanceof AcpAgentResponseError
          ? session.dialect.failureNotice?.(notice?.text ?? "", {
              code: error.code,
              message: error.message,
              httpStatus: agentErrorHttpStatus(error.data),
            })
          : undefined;
        if (!failure && notice) releaseHeld(session, notice.updates);
        if (session.stopping || session.connection.exited) {
          session.wake.disarm();
        } else {
          session.wake.promptEnded();
        }
        session.promptRequestPending = false;
        for (const input of pending)
          dropTurnInput(input, "ACP turn failed before the prompt was sent");
        dropQueuedTurnInputs(
          session,
          "ACP turn failed before the steer was sent",
        );
        session.cancelRequested = false;
        if (session.stopping) {
          finishTurn(session, "cancelled");
          return;
        }
        if (error instanceof AcpAgentExitedError && session.exitReportPending) {
          // Deferred reportExit still needs activePromptKind !== null to emit
          // the settling provider/error + turn/completed (failed).
          return;
        }
        if (!(error instanceof AcpAgentExitedError)) {
          const message = error instanceof Error ? error.message : String(error);
          const code =
            error instanceof AcpAgentResponseError ? error.code : undefined;
          // Cursor keeps failing this way until its process restarts (#890).
          session.providerStreamClosed =
            session.supportsLoadSession &&
            code === -32603 &&
            message === "Internal error: WritableIterable is closed";
          // A live agent that dropped the session fails every later prompt
          // (#889). Needs a "not found" naming exactly this session (text or
          // data.sessionId/uri): -32002 alone also means a file, which may
          // sit in a folder named after the session.
          const id = session.providerThreadId;
          const data =
            error instanceof AcpAgentResponseError ? error.data : undefined;
          const dataNamesSession =
            typeof data === "object" &&
            data !== null &&
            (("sessionId" in data && data.sessionId === id) ||
              ("uri" in data && data.uri === id));
          session.sessionLost =
            error instanceof AcpAgentResponseError &&
            (LOST_SESSION_MESSAGE.test(message) ||
              /not found: (.*)$/i.exec(message)?.[1] === id ||
              (/not found/i.test(message) && dataNamesSession));
          const formattedError =
            failure ?? session.dialect.formatTurnError?.(message) ?? message;
          emitSessionError(
            session,
            session.providerStreamClosed
              ? `${message}. The agent lost its connection; your next message restarts it and reloads this conversation.`
              : session.sessionLost
                ? `${message}. The agent lost this session; your next message restarts it.`
                : session.dialect.id === "opencode" && OPENCODE_COMPACTION_LIMIT_MESSAGE.test(message)
                  ? `${session.replied ? COMPACTION_LIMIT_HINT : FIRST_REPLY_CONTEXT_HINT}${message}`
                  : session.dialect.id === "antigravity" && antigravityTokenRejected(message)
                    ? `${message} ${ANTIGRAVITY_TOKEN_REJECTED_HINT}`
                    : formattedError,
            agentErrorHttpStatus(data),
          );
          session.promptErrorEmitted = true;
        }
        session.activePromptKind = null;
        return;
      }
      session.promptRequestPending = false;

      // A reply that is only the plan's limit fails the turn as a 429 (delta-translation), so the Accounts plugin notes
      // it, and drops queued steers: they'd hit the same limit. Anything else held back shows as it came.
      const held = session.heldReply;
      session.heldReply = null;
      if (held !== null && held !== "decided") {
        const notice = limitNotice(session.dialect, held.text);
        if (stopReason === "end_turn" && !session.stopping && notice !== null && isFullNotice(session.dialect, notice)) {
          // Google's account check can pass on a second try, so only a repeat fails the turn (#4829). Core does the same.
          if (notice.trim() === ANTIGRAVITY_VERIFY_NOTICE && refused !== pending && !session.cancelRequested) {
            refused = pending;
            continue;
          }
          dropQueuedTurnInputs(session, "ACP turn ended at the plan's limit");
          const other = session.dialect.noticeError?.(notice, {
            pid: session.connection.pid,
            home: session.env.HOME,
          });
          if (other === undefined) emitLimitReset(session, notice);
          emitSessionError(session, other ?? notice.trim(), other === undefined ? 429 : undefined);
          session.activePromptKind = null;
          return;
        }
        releaseHeld(session, held.updates);
      }

      const endTurnError =
        stopReason === "end_turn" && !session.stopping
          ? session.dialect.endTurnError?.(session.lastAgentMessageText)
          : undefined;
      if (endTurnError !== undefined) {
        dropQueuedTurnInputs(session, "ACP turn ended with an executor error");
        emitSessionError(session, endTurnError);
        session.activePromptKind = null;
        return;
      }

      // Steers queued meanwhile go as one prompt: cancelling a prompt right after sending it could lose it (#3843).
      // An agent runs a slash command only from a prompt's start and drops the rest, so a command goes alone, and
      // the steers queued behind it follow once it ends.
      if (!session.stopping && session.queuedInputs.length > 0) {
        const queued = session.queuedInputs;
        const command = queued.findIndex((input) =>
          startsWithCommand(input.input),
        );
        pending = queued.splice(
          0,
          command === 0 ? 1 : command < 0 ? queued.length : command,
        );
        busyAttempts = 0;
        continue;
      }

      const emptyTurnError = session.dialect.emptyTurnError;
      if (
        stopReason === "end_turn" &&
        !session.turnOutput &&
        emptyTurnError !== undefined
      ) {
        dropQueuedTurnInputs(session, "ACP turn ended before the steer was sent");
        emitSessionError(session, emptyTurnError);
        session.activePromptKind = null;
        return;
      }
      finishTurn(session, stopReason);
      return;
    }
  })();
}

function startCompaction(
  session: AcpThreadSession,
  pending: AcpPendingTurnInput,
): void {
  session.activePromptKind = "compaction";
  session.promptErrorEmitted = false;
  session.compactionAgentMessage = "";
  emitForSession(session, ACP_COMPACTION_STARTED_METHOD, {
    threadId: session.bbThreadId,
  });

  const finish = (outcome: Record<string, unknown>): void => {
    finishCompaction(session, outcome);
  };

  const promptResult = session.connection.request({
    method: "session/prompt",
    params: {
      sessionId: session.providerThreadId,
      prompt: [{ type: "text", text: "/compact" }],
    },
    resultSchema: acpPromptResultSchemaFor(session.dialect),
  });
  acceptTurnInput(session, pending);

  session.turnSettled = promptResult
    .then((result) => {
      emitPromptUsage(session, result);
      finish(
        result.stopReason === "end_turn"
          ? compactionOutcomeForEndTurn(
              session.dialect,
              session.compactionAgentMessage,
            )
          : result.stopReason === "cancelled"
            ? { status: "interrupted" }
            : {
                status: "failed",
                error: `Agent stopped compaction: ${result.stopReason}`,
              },
      );
    })
    .catch((error: unknown) => {
      finish(
        session.stopping
          ? { status: "interrupted" }
          : {
              status: "failed",
              error: error instanceof Error ? error.message : String(error),
            },
      );
    });
}

function finishCompaction(
  session: AcpThreadSession,
  outcome: Record<string, unknown>,
): void {
  if (session.activePromptKind !== "compaction") {
    return;
  }
  if (outcome["status"] === "completed") {
    session.contextEstimate?.reset();
    emitContextEstimate(session);
  }
  emitForSession(session, ACP_COMPACTION_COMPLETED_METHOD, {
    threadId: session.bbThreadId,
    ...outcome,
  });
  session.activePromptKind = null;
  session.turnSettled = undefined;
}

function handleAgentRequest(
  session: AcpThreadSession,
  method: string,
  params: unknown,
  responder: AcpAgentRequestResponder,
): void {
  switch (method) {
    case "session/request_permission":
      handlePermissionRequest(session, params, responder);
      return;
    case "fs/read_text_file":
      void handleFsReadTextFile(session, params, responder);
      return;
    case "fs/write_text_file":
      void handleFsWriteTextFile(session, params, responder);
      return;
    default:
      handleDialectRequest(session, method, params, responder);
  }
}

function handleDialectRequest(
  session: AcpThreadSession,
  method: string,
  params: unknown,
  responder: AcpAgentRequestResponder,
): void {
  const outcome = session.dialect.handleClientRequest?.(method, params);
  if (outcome === undefined) {
    responder.error(-32601, `Unsupported ACP client method "${method}"`);
    return;
  }
  if (outcome.delegation !== undefined) {
    sendThreadDeltas(
      session.bbThreadId,
      session.translator.noteDelegationReport(
        session.bbThreadId,
        outcome.delegation,
      ),
    );
  }
  responder.result(outcome.result);
}

function handleAgentNotification(
  session: AcpThreadSession,
  method: string,
  params: unknown,
): void {
  if (method !== "session/update") {
    return;
  }
  if (session.stopping) {
    return;
  }
  const parsed = acpSessionNotificationParamsSchema.safeParse(params);
  if (!parsed.success) {
    return;
  }
  if (session.loading) {
    if (parsed.data.sessionId === session.loadingSessionId) {
      session.contextEstimate?.addUpdate(parsed.data.update);
      if (TURN_OUTPUT_UPDATES.has(parsed.data.update.sessionUpdate)) {
        session.replied = true;
      }
    }
    if (
      parsed.data.sessionId === session.loadingSessionId &&
      parsed.data.update.sessionUpdate === "usage_update"
    ) {
      const usageUpdate = acpUsageUpdateSchema.safeParse(parsed.data.update);
      if (usageUpdate.success) {
        session.pendingLoadUsageUpdate = usageUpdate.data;
      }
    }
    return;
  }
  const update = {
    threadId: session.bbThreadId,
    update: parsed.data.update,
  };
  if (session.providerThreadId === "") {
    session.deferStartEmit?.(ACP_UPDATE_METHOD, update, parsed.data.sessionId);
    return;
  }
  if (parsed.data.sessionId !== session.providerThreadId) {
    return;
  }
  session.contextEstimate?.addUpdate(parsed.data.update);
  if (parsed.data.update.sessionUpdate === "usage_update") {
    const usageUpdate = acpUsageUpdateSchema.safeParse(parsed.data.update);
    if (usageUpdate.success) session.lastExactContextWindow = usageUpdate.data.size;
  }
  session.wake.note(parsed.data.update);
  if (TURN_OUTPUT_UPDATES.has(parsed.data.update.sessionUpdate)) {
    session.turnOutput = true;
    session.replied = true;
    // A steer that waited for the turn to start interrupts it now.
    if (session.steerCancelWaiting) {
      session.steerCancelWaiting = false;
      requestSteerCancel(session);
    }
  }
  if (session.activePromptKind === "turn" && session.promptRequestPending) {
    if (parsed.data.update.sessionUpdate === "agent_message_chunk") {
      const chunk = acpAgentMessageChunkUpdateSchema.safeParse(parsed.data.update);
      if (chunk.success) {
        session.lastAgentMessageText += extractAcpContentText(chunk.data.content) ?? "";
      }
    } else if (TURN_OUTPUT_UPDATES.has(parsed.data.update.sessionUpdate)) {
      session.lastAgentMessageText = "";
    }
  }
  // Hold a possible failure notice until the prompt settles so it appears only once.
  if (
    session.activePromptKind === "turn" &&
    session.promptRequestPending &&
    (session.dialect.limitNotices || session.dialect.failureNotice) &&
    session.heldReply !== "decided" &&
    TURN_OUTPUT_UPDATES.has(parsed.data.update.sessionUpdate)
  ) {
    const chunk = acpAgentMessageChunkUpdateSchema.safeParse(parsed.data.update);
    const text = chunk.success ? extractAcpContentText(chunk.data.content) : undefined;
    const held = session.heldReply ?? { text: "", updates: [] };
    const reply = held.text + (text ?? "");
    if (
      text !== undefined &&
      (limitNotice(session.dialect, reply) !== null ||
        (reply.length <= 4096 && session.dialect.failureNotice?.(reply) !== undefined))
    ) {
      session.heldReply = { text: reply, updates: [...held.updates, parsed.data.update] };
      return;
    }
    session.heldReply = "decided";
    releaseHeld(session, held.updates);
  }
  if (session.activePromptKind === "compaction") {
    const chunk = acpAgentMessageChunkUpdateSchema.safeParse(
      parsed.data.update,
    );
    if (chunk.success) {
      session.compactionAgentMessage +=
        extractAcpContentText(chunk.data.content) ?? "";
    }
  }
  emitForSession(session, ACP_UPDATE_METHOD, update);
}

type DecodedAcpBridgeRequest =
  | { kind: "request"; request: AcpBridgeCommand & { id: string | number } }
  | { kind: "unknown-method"; id: string | number; method: string }
  | {
      kind: "invalid-params";
      id: string | number;
      method: string;
      issues: string;
    }
  | { kind: "ignored" };

function decodeAcpBridgeJsonRpcRequest(raw: unknown): DecodedAcpBridgeRequest {
  const envelope = bridgeRequestEnvelopeSchema.safeParse(raw);
  if (!envelope.success) {
    return { kind: "ignored" };
  }
  const command = acpBridgeCommandSchema.safeParse({
    method: envelope.data.method,
    params: envelope.data.params ?? {},
  });
  if (command.success) {
    return {
      kind: "request",
      request: { ...command.data, id: envelope.data.id },
    };
  }
  if (
    !(acpBridgeCommandMethodValues as readonly string[]).includes(
      envelope.data.method,
    )
  ) {
    return {
      kind: "unknown-method",
      id: envelope.data.id,
      method: envelope.data.method,
    };
  }
  return {
    kind: "invalid-params",
    id: envelope.data.id,
    method: envelope.data.method,
    issues: command.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; "),
  };
}

async function handleModelList(
  id: string | number,
  params: AcpModelListParams,
  dialectId: string | undefined,
): Promise<void> {
  const defaultLevel = resolveAcpDialect({
    ...(dialectId === undefined ? {} : { dialectId }),
    command: params.listCommand?.command ?? params.agent?.command ?? "",
  }).defaultReasoningLevel;
  function sendModels(
    models: readonly AvailableModel[],
    primaryModels: readonly string[] = params.primaryModels,
  ): void {
    const configured = applyConfiguredReasoningToModels(models, {
      reasoningCli: params.reasoningCli,
      nativeReasoning: params.nativeReasoning,
    });
    sendResult(
      id,
      splitPrimaryModels(
        defaultLevel === undefined
          ? configured
          : configured.map((model) =>
              model.supportedReasoningEfforts.some(
                (effort) => effort.reasoningEffort === defaultLevel,
              )
                ? { ...model, defaultReasoningEffort: defaultLevel }
                : model,
            ),
        primaryModels,
      ),
    );
  }

  const catalog = params.listCommand
    ? await loadAgentModelCatalog(params.listCommand)
    : null;
  if (catalog) {
    const listDialect = resolveAcpDialect({
      ...(dialectId === undefined ? {} : { dialectId }),
      command: params.listCommand?.command ?? "",
    });
    let models = catalog.models.filter(
      (model) => !listDialect.hidesModel?.(model.id),
    );
    let primaryModels = params.primaryModels;
    // Grok's own "(default)" model leads the picker, even when the curated list predates it (#3335).
    const cliDefault =
      listDialect.id === "grok" ? catalog.cliDefaultModelId : undefined;
    if (cliDefault !== undefined && models.some((m) => m.id === cliDefault)) {
      models = [
        ...models.filter((m) => m.id === cliDefault),
        ...models.filter((m) => m.id !== cliDefault),
      ].map((m) => ({ ...m, isDefault: m.id === cliDefault }));
      if (models.some((m) => primaryModels.includes(m.id))) {
        primaryModels = [
          cliDefault,
          ...primaryModels.filter((id) => id !== cliDefault),
        ];
      }
    }
    sendModels(
      params.parameterizedModelPicker && dialectId === "cursor"
        ? buildCursorParameterizedModelCatalog(models)
        : models,
      primaryModels,
    );
    return;
  }
  const agentDialect =
    params.agent === undefined
      ? undefined
      : resolveAcpDialect({
          ...(dialectId === undefined ? {} : { dialectId }),
          command: params.agent.command,
        });
  // Hermes' local-model sync below spends the same budget as discovery (#3605).
  const deadline = Date.now() + ACP_NATIVE_MODEL_LIST_BUDGET_MS;
  if (
    agentDialect?.id === "hermes" &&
    !process.env.VITEST &&
    process.env.ROOM_DISABLE_LOCAL_MODELS !== "1"
  ) {
    const changed = await syncHermesLocalProvidersConfig().catch(() => false);
    if (changed) invalidateSessionDiscoveredModels();
  }
  const discovery =
    params.listCommand === undefined && params.agent
      ? await loadSessionDiscoveredModels(
          params.agent,
          params.reasoningProbePriorityModelIds,
          params.parameterizedModelPicker,
          agentDialect,
          params.nativeReasoning === undefined,
          deadline,
        )
      : { models: null };
  if (discovery.models) {
    sendModels(discovery.models);
    return;
  }
  if (dialectId === "cursor") {
    // The code reaches the model picker, which shows this text and offers the update (#3177).
    throw Object.assign(
      new Error(
        "Cursor returned no models. Your Cursor CLI may be out of date. Run `cursor-agent update`, then restart Cloudroom.",
      ),
      { code: "cli_outdated" },
    );
  }
  if (agentDialect?.id === "antigravity" || dialectId === "antigravity") {
    // agy returns an empty session/new list when it cannot reach Google; fail instead of fabricating acp-default.
    throw new Error(
      "Antigravity returned no models. Check your connection and try again.",
    );
  }
  const defaultModelName =
    discovery.currentModelId ??
    (params.listCommand === undefined && params.agent && agentDialect
      ? await readAgentDefaultModelName(params.agent, agentDialect, deadline)
      : undefined);
  // Past the budget the server has given up, and a placeholder would stand as the list for 10 min (#3605).
  if (Date.now() >= deadline) {
    throw acpModelListTimeoutError(agentDialect);
  }
  sendResult(id, {
    models: [
      applyConfiguredReasoningToModel(acpDefaultModel(defaultModelName), {
        reasoningCli: params.reasoningCli,
        nativeReasoning: params.nativeReasoning,
      }),
    ],
    selectedOnlyModels: [],
  });
}

function decodeLaunchSpec(
  providerOptions: Record<string, unknown> | undefined,
): AcpLaunchSpec | null {
  const launchSpec = acpLaunchSpecSchema.safeParse(
    providerOptions?.["acpLaunchSpec"],
  );
  if (!launchSpec.success) return null;
  const { command } = launchSpec.data;
  return command.includes("/")
    ? launchSpec.data
    : { ...launchSpec.data, command: findCliExecutable(command) ?? command };
}

const acpProviderOptionsSchema = z
  .object({
    additionalWorkspaceWriteRoots: z.array(z.string()).optional(),
    acpDialect: z.string().min(1).optional(),
    acpProviderId: z.string().min(1).optional(),
    parameterizedModelPicker: z.boolean().optional(),
    primaryModels: z.array(z.string().min(1)).optional(),
    reasoningProbePriorityModelIds: z.array(z.string().min(1)).optional(),
  })
  .passthrough();

interface AcpModelPickerOptions {
  parameterizedModelPicker: boolean;
  primaryModels?: string[];
  reasoningProbePriorityModelIds: string[];
}

function decodeAcpModelPickerOptions(
  providerOptions: Record<string, unknown> | undefined,
): AcpModelPickerOptions {
  const parsed = acpProviderOptionsSchema.parse(providerOptions ?? {});
  return {
    parameterizedModelPicker: parsed.parameterizedModelPicker === true,
    ...(parsed.primaryModels === undefined
      ? {}
      : { primaryModels: [...parsed.primaryModels] }),
    reasoningProbePriorityModelIds: [
      ...(parsed.reasoningProbePriorityModelIds ?? []),
    ],
  };
}

function decodeAdditionalWorkspaceWriteRoots(
  providerOptions: Record<string, unknown> | undefined,
): string[] {
  return (
    acpProviderOptionsSchema.parse(providerOptions ?? {})
      .additionalWorkspaceWriteRoots ?? []
  );
}

function decodeDialectId(
  providerOptions: Record<string, unknown> | undefined,
): string | undefined {
  return acpProviderOptionsSchema.parse(providerOptions ?? {}).acpDialect;
}

function maintenanceForRequest(
  providerOptions: Record<string, unknown> | undefined,
  launchSpec: AcpLaunchSpec | null,
): AcpMaintenanceDialect | undefined {
  const dialectId = decodeDialectId(providerOptions);
  return resolveAcpDialect({
    ...(dialectId === undefined ? {} : { dialectId }),
    command: launchSpec?.command ?? "",
  }).maintenance;
}

function maintenanceTarget(
  providerOptions: Record<string, unknown> | undefined,
): AcpMaintenanceTarget {
  const launchSpec = decodeLaunchSpec(providerOptions);
  const maintenance = maintenanceForRequest(providerOptions, launchSpec);
  const installer = acpInstallerSchema.safeParse(
    providerOptions?.["acpInstaller"],
  );
  return {
    maintenance,
    installer:
      maintenance?.installer ??
      (installer.success
        ? () =>
            acpInstallerCommand(withKimiMirrorForThisMachine(installer.data))
        : undefined),
    command: launchSpec?.command ?? null,
    ...(typeof providerOptions?.["acpMinimumVersion"] === "string"
      ? { minimumVersion: providerOptions["acpMinimumVersion"] }
      : {}),
    ...(typeof providerOptions?.["acpPinnedVersion"] === "string"
      ? { pinnedVersion: providerOptions["acpPinnedVersion"] }
      : {}),
  };
}

async function handleRequest(
  request: AcpBridgeCommand & { id: string | number },
): Promise<void> {
  switch (request.method) {
    case "initialize":
      const result: InitializeResult = {
        ok: true,
        protocolVersion: PROVIDER_BRIDGE_PROTOCOL_VERSION,
        capabilities: {
          sessionRestore: false,
          threadArchive: false,
          threadRename: false,
          threadGoalClear: false,
          threadGoalSet: false,
          fork: "tip",
          approvalEnforcedBy: "runtime",
          grammarVersions: [THREAD_DELTA_GRAMMAR_V3, THREAD_DELTA_GRAMMAR_V3],
          steerMode: "queue",
          stopsUnopenedTurns: false,
          skills: { configure: true },
        },
      };
      sendResult(request.id, result);
      return;

    case "model/list": {
      const modelPicker = decodeAcpModelPickerOptions(
        request.params.providerOptions,
      );
      const launchSpec = decodeLaunchSpec(request.params.providerOptions);
      const { cwd, fresh, env } = request.params;
      // The agent refused a listed model, so its list changed (OpenCode's opencode/ ids became opencode-go/).
      if (fresh) invalidateSessionDiscoveredModels();
      await handleModelList(
        request.id,
        buildAcpModelListParams(
          // Like thread start: list in the project, where its agent config applies (#1236), on the threads' login.
          launchSpec && {
            ...launchSpec,
            cwd: launchSpec.cwd ?? cwd,
            env: { ...launchSpec.env, ...env },
          },
          modelPicker,
        ),
        decodeDialectId(request.params.providerOptions),
      );
      return;
    }

    case "provider/health":
      sendResult(
        request.id,
        await getAcpProviderHealth(
          maintenanceTarget(request.params.providerOptions),
        ),
      );
      return;

    case "provider/usage":
      sendResult(
        request.id,
        await getAcpProviderUsage(
          maintenanceTarget(request.params.providerOptions),
        ),
      );
      return;

    case "provider/installation/status":
      sendResult(
        request.id,
        await getAcpProviderInstallationStatus(
          maintenanceTarget(request.params.providerOptions),
        ),
      );
      return;

    case "provider/installation/run":
      sendResult(
        request.id,
        await getAcpProviderInstallationRun({
          ...maintenanceTarget(request.params.providerOptions),
          action: request.params.action,
        }),
      );
      return;

    case "thread/start":
    case "thread/resume":
    case "thread/fork": {
      if (
        request.method === "thread/fork" &&
        request.params.sourceProviderCheckpointId !== undefined
      ) {
        sendError(
          request.id,
          BRIDGE_JSON_RPC_ERRORS.FORK_CHECKPOINT_UNSUPPORTED,
          "ACP session/fork cannot fork at a checkpoint; only tip forks are supported",
        );
        return;
      }
      const params = request.params;
      const launchSpec = decodeLaunchSpec(params.options.providerOptions);
      if (launchSpec === null) {
        sendError(
          request.id,
          BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
          `Invalid params for "${request.method}": options.providerOptions.acpLaunchSpec is required by the ACP bridge`,
        );
        return;
      }
      const modelPicker = decodeAcpModelPickerOptions(
        params.options.providerOptions,
      );
      const sessionParams = buildAcpSessionParams({
        additionalWorkspaceWriteRoots: decodeAdditionalWorkspaceWriteRoots(
          params.options.providerOptions,
        ),
        dialectId: decodeDialectId(params.options.providerOptions),
        providerId: acpProviderOptionsSchema.parse(
          params.options.providerOptions ?? {},
        ).acpProviderId,
        cwd: params.cwd,
        dynamicTools: params.dynamicTools,
        options: {
          ...params.options,
          skillRoots: configuredSkillRoots ?? undefined,
        },
        parameterizedModelPicker: modelPicker.parameterizedModelPicker,
        launchSpec,
        providerLabel: launchSpec.displayName,
        threadId: params.threadId,
      });
      sessionRecoveries.get(params.threadId)?.abort();
      const pendingRestore = pendingSessionRestores.get(params.threadId);
      if (pendingRestore) await pendingRestore;
      const session = await startAgentSession(
        request.method === "thread/resume"
          ? {
              kind: "resume",
              params: sessionParams,
              resumeProviderThreadId: request.params.providerThreadId,
              beforeTurn: true,
            }
          : request.method === "thread/fork"
            ? {
                kind: "fork",
                params: sessionParams,
                sourceProviderThreadId: request.params.sourceProviderThreadId,
              }
            : { kind: "start", params: sessionParams },
      );
      sendResult(request.id, {
        providerThreadId: session.providerThreadId,
        sessionRestorable: session.supportsLoadSession,
      });
      return;
    }

    case "turn/start": {
      const params = request.params;
      const pendingRestore = pendingSessionRestores.get(params.threadId);
      if (pendingRestore) await pendingRestore;
      let session = liveSessionForThread(params.threadId);
      if (session === undefined) {
        // A failed rebuild (a rejected model) can drop the session; the host then reopens it once and sends (#3192, #3315).
        sendError(request.id, -32000, "No active ACP session", {
          reason: "no_active_session",
        });
        return;
      }
      if (session.activePromptKind !== null && !session.wake.active) {
        sendError(request.id, -32000, "A turn is already active");
        return;
      }
      const construction = applyAcpTurnSettings(
        session.construction,
        decodeLaunchSpec(params.options.providerOptions),
        params.options,
      );
      // A message that compacts, or needs a new session, first ends a turn the agent started itself.
      if (
        session.wake.active &&
        (isStandaloneBuiltinCompactCommand(params.input) ||
          session.providerStreamClosed ||
          session.sessionLost ||
          (!switchesPermissionModeInPlace(session, construction) &&
            !switchesModelInPlace(session, construction) &&
            !isDeepStrictEqual(construction, session.construction)))
      ) {
        finishTurn(session, "end_turn");
      }
      if (session.providerStreamClosed || session.sessionLost) {
        const closed = session.providerStreamClosed;
        const previousProviderThreadId = session.providerThreadId;
        const recovered = await recoverSession(session, construction);
        if (typeof recovered === "string") {
          sendError(request.id, -32000, recovered);
          return;
        }
        session = recovered;
        sendNotification(BRIDGE_NOTIFICATION_METHODS.sessionReplaced, {
          threadId: params.threadId,
          providerThreadId: session.providerThreadId,
          reason: closed
            ? "The agent's connection closed; the ACP session was restarted and reloaded."
            : "The agent lost its session; the ACP session was restarted.",
          contextLost: session.providerThreadId !== previousProviderThreadId,
        });
      } else if (switchesPermissionModeInPlace(session, construction)) {
        session.construction = construction;
        session.policy.permissionMode = construction.permissionMode;
      } else if (!isDeepStrictEqual(construction, session.construction)) {
        let switchedInPlace = false;
        if (switchesModelInPlace(session, construction)) {
          const stop = new AbortController();
          sessionRecoveries.set(params.threadId, stop);
          try {
            const selected = await selectAcpNativeModel({
              connection: session.connection,
              sessionId: session.providerThreadId,
              configOptions: session.configOptions,
              models: session.models,
              modelSelection: construction.modelSelection,
              nativeReasoning: construction.nativeReasoning,
              signal: stop.signal,
              unlistedModelConfigId: session.dialect.unlistedModelConfigId,
              allowUnlistedSetModel: true,
            });
            session.model = selected.model;
            session.configOptions = selected.configOptions;
            session.models = selected.models;
            session.construction = construction;
            session.policy.permissionMode = construction.permissionMode;
            switchedInPlace = true;
          } catch (error) {
            if (!stop.signal.aborted && !isAcpMethodNotFound(error)) {
              throw error;
            }
          } finally {
            if (sessionRecoveries.get(params.threadId) === stop) {
              sessionRecoveries.delete(params.threadId);
            }
          }
          if (stop.signal.aborted) {
            sendError(
              request.id,
              -32000,
              "Stopped before the agent restarted; your message was not sent.",
              { reason: "stopped_before_send" },
            );
            return;
          }
        }
        if (!switchedInPlace) {
          const previousProviderThreadId = session.providerThreadId;
          const previousConstruction = session.construction;
          const previousModel = session.model;
          const canReloadPrevious =
            session.supportsLoadSession &&
            session.dialect.openSession === undefined;
          // As in a restart, Stop during the rebuild means the message is not sent (#3036).
          const stop = new AbortController();
          sessionRecoveries.set(params.threadId, stop);
          let rebuildError: unknown;
          let hadRebuildError = false;
          try {
            session = await startAgentSession({
              kind: "resume",
              params: construction,
              resumeProviderThreadId: previousProviderThreadId,
              recovery: { signal: stop.signal, reloadOnly: false },
            });
            if (stop.signal.aborted) await stopSession(session);
          } catch (error) {
            if (!stop.signal.aborted) {
              rebuildError = error;
              hadRebuildError = true;
            }
          } finally {
            if (sessionRecoveries.get(params.threadId) === stop) {
              sessionRecoveries.delete(params.threadId);
            }
          }
          if (hadRebuildError) {
            // Return rejection immediately and reload the working session in the background (#2822).
            if (
              canReloadPrevious &&
              rebuildError instanceof AcpModelRejectedError &&
              rebuildError.rejectedModelId !== previousModel
            ) {
              scheduleRejectedSwitchRestore({
                threadId: params.threadId,
                previousProviderThreadId,
                previousConstruction,
              });
            }
            throw rebuildError;
          }
          if (stop.signal.aborted) {
            // The host's own Stop-before-send code: the thread settles as stopped, not failed.
            sendError(
              request.id,
              -32000,
              "Stopped before the agent restarted; your message was not sent.",
              { reason: "stopped_before_send" },
            );
            return;
          }
          sendNotification(BRIDGE_NOTIFICATION_METHODS.sessionReplaced, {
            threadId: params.threadId,
            providerThreadId: session.providerThreadId,
            reason:
              "Execution settings changed; the ACP session was rebuilt to apply them.",
            contextLost: session.providerThreadId !== previousProviderThreadId,
          });
        }
      }
      const pending: AcpPendingTurnInput = {
        clientRequestId: params.clientRequestId,
        input: params.input,
        requestId: request.id,
      };
      if (isStandaloneBuiltinCompactCommand(params.input)) {
        startCompaction(session, pending);
      } else if (session.wake.active) {
        // The message becomes the prompt of the turn the agent started itself.
        endWake(session);
        runPrompts(session, pending);
      } else {
        runTurn(session, pending);
      }
      return;
    }

    case "turn/steer": {
      const params = request.params;
      const session = liveSessionForThread(params.threadId);
      if (session === undefined) {
        sendError(request.id, -32000, "No active ACP session");
        return;
      }
      if (session.activePromptKind !== "turn") {
        const message = "No active turn to steer";
        sendError(request.id, ACP_BRIDGE_NO_ACTIVE_TURN_ERROR_CODE, message, {
          recovery: { kind: "staleTurn", message, retryable: false },
        });
        return;
      }
      const construction = applyAcpTurnSettings(session.construction, null, {
        permissionMode: params.options.permissionMode,
      });
      if (construction !== session.construction) {
        if (!switchesPermissionModeInPlace(session, construction)) {
          const agent =
            decodeLaunchSpec(params.options.providerOptions)?.displayName ??
            "This agent";
          sendError(
            request.id,
            -32000,
            `${agent} can't change its permission mode in the middle of a turn. Wait for the turn to finish or stop it, then send your message again.`,
          );
          return;
        }
        session.construction = construction;
        session.policy.permissionMode = construction.permissionMode;
      }
      const pending: AcpPendingTurnInput = {
        clientRequestId: params.clientRequestId,
        input: params.input,
        requestId: null,
      };
      // A turn the agent started itself has no prompt to steer: this one becomes its prompt.
      if (session.wake.active) {
        endWake(session);
        sendResult(request.id, { threadId: params.threadId });
        runPrompts(session, pending);
        return;
      }
      const steerMeta = session.dialect.steerMeta;
      if (
        session.joinsSteering &&
        steerMeta !== undefined &&
        session.promptRequestPending &&
        !session.cancelRequested
      ) {
        sendResult(request.id, { threadId: params.threadId });
        joinSteer(session, steerMeta, pending);
        return;
      }
      session.queuedInputs.push(pending);
      requestSteerCancel(session);
      sendResult(request.id, { threadId: params.threadId });
      return;
    }

    case "thread/stop": {
      sessionRecoveries.get(request.params.threadId)?.abort();
      const session = sessionsByRoomThreadId.get(request.params.threadId);
      if (session) {
        if (request.params.intent === "release") {
          await releaseSession(session);
        } else {
          await stopSession(session);
        }
      }
      sendResult(request.id, { ok: true });
      return;
    }

    case "thread/discard":
      sendResult(request.id, { ok: true });
      return;

    case "skills/configure":
      readableSkillRootPaths = [
        ...new Set([
          ...readableSkillRootPaths,
          ...request.params.roots.map((root) => root.path),
        ]),
      ];
      configuredSkillRoots = request.params.roots.map((root) => ({
        id: root.id,
        skillDirectoryRootPath: root.path,
        skills: root.skills.map((skill) => ({
          name: skill.name,
          description: skill.description,
        })),
      }));
      sendResult(request.id, { ok: true });
      return;
  }
}

// Runtime notification: a Stop waits behind this thread's turn/start (#890).
const threadStopRequestedSchema = z.object({
  method: z.literal("thread/stopRequested"),
  params: z.object({ threadId: z.string().min(1) }),
});

function handleParsedMessage(parsed: unknown): void {
  const stopRequested = threadStopRequestedSchema.safeParse(parsed);
  if (stopRequested.success) {
    const { threadId } = stopRequested.data.params;
    sessionRecoveries.get(threadId)?.abort();
    const opening = sessionsByRoomThreadId.get(threadId);
    // Cut off from their servers, agents like Cursor and Antigravity never answer session/load, so Stop ends it.
    if (opening?.beforeTurnResume && opening.loading) void opening.connection.kill();
    return;
  }
  const response = decodeBridgeJsonRpcResponse(parsed);
  if (response && typeof response.id === "number") {
    const pending = pendingRuntimeRequests.get(response.id);
    if (pending) {
      pendingRuntimeRequests.delete(response.id);
      pending(response);
      return;
    }
  }

  const decoded = decodeAcpBridgeJsonRpcRequest(parsed);
  if (decoded.kind === "ignored") {
    return;
  }
  if (decoded.kind === "unknown-method") {
    sendError(
      decoded.id,
      BRIDGE_JSON_RPC_ERRORS.METHOD_NOT_FOUND,
      `Unknown method "${decoded.method}"`,
    );
    return;
  }
  if (decoded.kind === "invalid-params") {
    sendError(
      decoded.id,
      BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
      `Invalid params for "${decoded.method}": ${decoded.issues}`,
    );
    return;
  }
  runBridgeRequest({
    request: decoded.request,
    handleRequest: (request) =>
      handleRequest(request).catch((error: unknown) => {
        const recovered = withAcpAuthRequiredRecovery(error);
        // The code reaches the server, which lists the agent's models again (#1236).
        throw recovered instanceof AcpModelRejectedError
          ? Object.assign(new Error(recovered.message), {
              code: "model_rejected",
            })
          : recovered;
      }),
    sendError,
  });
}

export const handleLine = createBridgeLineHandler({ handleParsedMessage });

async function stopAllSessions(): Promise<void> {
  await Promise.all(
    Array.from(sessionsByRoomThreadId.values()).map((session) =>
      stopSession(session),
    ),
  );
  const dynamicToolBridge = dynamicToolBridgePromise
    ? await dynamicToolBridgePromise.catch(() => null)
    : null;
  await new Promise<void>((resolveClose) => {
    if (!dynamicToolBridge) {
      resolveClose();
      return;
    }
    dynamicToolBridge.server.close(() => resolveClose());
  });
}

if (process.argv.includes("--mcp-stdio")) {
  runAcpDynamicToolMcpServer();
}

export const experimental_providerBridge = experimental_defineProviderBridge({
  handleLine,
  onClose: () => {
    const stopped = [stopAllSessions(), endDiscoveries()];
    void Promise.allSettled(stopped).finally(() => {
      process.exit(0);
    });
  },
  // The runtime stops a bridge with SIGTERM. Exiting, not dying by it, still removes the bridge's temp folder.
  onSigterm: () => {
    void endDiscoveries().finally(() => {
      process.exit(0);
    });
  },
});
