#!/usr/bin/env node

import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { prepareCodexGuard } from "@cloudroom/plugin-sdk/internal/command-guard";
import {
  isRecord,
  isStandaloneBuiltinCompactCommand,
  removeCommandMentionsFromPromptInput,
  backgroundTaskItemStatus,
  LOCAL_BASH_TASK_TYPE,
  approvalInteractionOutcomeSchema,
  type DynamicTool,
  type PromptInput,
  type ThreadDelta,
  sanitizeInheritedChildProcessEnv,
  BRIDGE_INBOUND_REQUEST_METHODS,
  BRIDGE_JSON_RPC_ERRORS,
  BRIDGE_NOTIFICATION_METHODS,
  PROVIDER_BRIDGE_PROTOCOL_VERSION,
  THREAD_DELTA_GRAMMAR_V3,
  THREAD_DELTA_NOTIFICATION_METHOD,
  initializeParamsSchema,
  modelListParamsSchema,
  providerInstallationRunParamsSchema,
  providerInstallationStatusParamsSchema,
  providerMaintenanceParamsSchema,
  skillsConfigureParamsSchema,
  threadArchiveParamsSchema,
  threadDiscardParamsSchema,
  threadForkParamsSchema,
  threadGoalClearParamsSchema,
  threadGoalSetParamsSchema,
  threadNameSetParamsSchema,
  threadResumeParamsSchema,
  threadStartParamsSchema,
  threadStopParamsSchema,
  threadUnarchiveParamsSchema,
  turnStartParamsSchema,
  turnSteerParamsSchema,
  type BridgeExecutionOptions,
  type InitializeResult,
  bridgeRequestEnvelopeSchema,
  createBridgeIo,
  createBridgeLineHandler,
  decodeBridgeJsonRpcResponse,
  runBridgeRequest,
  withoutBridgeRuntimeEnv,
  type BridgeJsonRpcResponse,
  type DecodedInteractiveRequest,
  type PreparedProviderCommandDispatch,
  type ProviderPostInitializeRequest,
  type ProviderRuntimeEvent,
  experimental_defineProviderBridge,
  experimental_findBrokenCliLink as findBrokenCliLink,
  experimental_findCliExecutable as findCliExecutable,
  experimental_compareVersions as compareVersions,
  experimental_versionFrom as versionFrom,
  experimental_describeProcessLimitHits as describeProcessLimitHits,
  experimental_readProcessLimitCounters as readProcessLimitCounters,
  type ProviderRecoveryHint,
} from "@cloudroom/plugin-sdk/provider-bridge";
import { z } from "zod";
import {
  CODEX_MACOS_PERMISSION_EXTENSION_KIND,
  summarizeCodexMacOsPermissions,
} from "../extension-kinds.js";
import {
  buildCodexInteractiveResponse,
  decodeCodexInteractiveRequest,
  extractCodexMacOsPermissionRequest,
  type CodexMacOsPermissionRequest,
} from "../interactive-requests.js";
import {
  codexMcpStartupReason,
  codexPluginMcpWarning,
} from "../delta-translation.js";
import { parseModelsResponse } from "../models.js";
import {
  BACKGROUND_COMMAND_LABEL,
  BACKGROUND_COMMAND_PRESENTATION,
  macOsPermissionPresentation,
} from "../presentation.js";
import {
  codexManagedPolicyError,
  keepShellEnvironmentSetKeys,
  shareThreadIdentityWithMcpServers,
  resolveCodexInstructionOverrides,
  toCodexDynamicTools,
  toCodexPermissionSettings,
  toCodexReasoningEffort,
  toCodexServiceTier,
  usesPrivateDataDenyProfile,
  toCodexThreadPermissionSettings,
  toCodexUserInput,
  type RoomThreadForkParams,
  type RoomThreadStartParams,
  type CodexSessionOptions,
} from "../session-params.js";
import type { ThreadResumeParams } from "../generated/codex-app-server/schema/v2/ThreadResumeParams.js";
import type { CollaborationMode } from "../generated/codex-app-server/schema/CollaborationMode.js";
import {
  createCodexEventTranslator,
  type CodexEventTranslator,
} from "../translator.js";
import {
  createCodexAppServerConnection,
  killAllCodexAppServers,
  CodexAppServerExitedError,
  type CodexAppServerConnection,
  type CodexAppServerExitInfo,
  type CodexAppServerRequestResponder,
} from "./app-server-connection.js";
import {
  codexLinuxSandboxError,
  codexLinuxThreadStartError,
} from "./linux-sandbox.js";
import {
  codexBrokenInstallHint,
  getCodexProviderHealth,
  getCodexProviderInstallationRun,
  getCodexProviderInstallationStatus,
  getCodexProviderUsage,
} from "./provider-maintenance.js";

type RoomThreadResumeParams = ThreadResumeParams & { excludeTurns: boolean };

const codexBridgeCommandSchema = z.discriminatedUnion("method", [
  z.object({
    method: z.literal("initialize"),
    params: initializeParamsSchema,
  }),
  z.object({ method: z.literal("model/list"), params: modelListParamsSchema }),
  z.object({
    method: z.literal("provider/health"),
    params: providerMaintenanceParamsSchema,
  }),
  z.object({
    method: z.literal("provider/usage"),
    params: providerMaintenanceParamsSchema,
  }),
  z.object({
    method: z.literal("provider/installation/status"),
    params: providerInstallationStatusParamsSchema,
  }),
  z.object({
    method: z.literal("provider/installation/run"),
    params: providerInstallationRunParamsSchema,
  }),
  z.object({
    method: z.literal("thread/start"),
    params: threadStartParamsSchema,
  }),
  z.object({
    method: z.literal("thread/resume"),
    params: threadResumeParamsSchema,
  }),
  z.object({
    method: z.literal("thread/fork"),
    params: threadForkParamsSchema,
  }),
  z.object({ method: z.literal("turn/start"), params: turnStartParamsSchema }),
  z.object({ method: z.literal("turn/steer"), params: turnSteerParamsSchema }),
  z.object({
    method: z.literal("thread/stop"),
    params: threadStopParamsSchema,
  }),
  z.object({
    method: z.literal("thread/discard"),
    params: threadDiscardParamsSchema,
  }),
  z.object({
    method: z.literal("thread/name/set"),
    params: threadNameSetParamsSchema,
  }),
  z.object({
    method: z.literal("thread/archive"),
    params: threadArchiveParamsSchema,
  }),
  z.object({
    method: z.literal("thread/unarchive"),
    params: threadUnarchiveParamsSchema,
  }),
  z.object({
    method: z.literal("thread/goal/clear"),
    params: threadGoalClearParamsSchema,
  }),
  z.object({
    method: z.literal("thread/goal/set"),
    params: threadGoalSetParamsSchema,
  }),
  z.object({
    method: z.literal("skills/configure"),
    params: skillsConfigureParamsSchema,
  }),
]);

type CodexBridgeCommand = z.infer<typeof codexBridgeCommandSchema>;

const codexBridgeCommandMethodValues = codexBridgeCommandSchema.options.map(
  (option) => option.shape.method.value,
);

type DecodedCodexBridgeRequest =
  | { kind: "request"; request: CodexBridgeCommand & { id: string | number } }
  | { kind: "unknown-method"; id: string | number; method: string }
  | {
      kind: "invalid-params";
      id: string | number;
      method: string;
      issues: string;
    }
  | { kind: "ignored" };

function decodeCodexBridgeJsonRpcRequest(
  raw: unknown,
): DecodedCodexBridgeRequest {
  const envelope = bridgeRequestEnvelopeSchema.safeParse(raw);
  if (!envelope.success) {
    return { kind: "ignored" };
  }

  const command = codexBridgeCommandSchema.safeParse({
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
    !(codexBridgeCommandMethodValues as readonly string[]).includes(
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

function sendNotification(
  method: string,
  params: Record<string, unknown>,
): void {
  send({ jsonrpc: "2.0", method, params });
}

const pendingRuntimeRequests = new Map<
  number,
  (response: BridgeJsonRpcResponse) => void
>();
let runtimeRequestIdCounter = 0;

function sendRuntimeRequest(
  method: string,
  params: Record<string, unknown>,
): Promise<unknown> {
  runtimeRequestIdCounter += 1;
  const requestId = runtimeRequestIdCounter;
  const responsePromise = new Promise<unknown>(
    (resolveResponse, rejectResponse) => {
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
  send({ jsonrpc: "2.0", id: requestId, method, params });
  return responsePromise;
}

const CODEX_APP_SERVER_COMMAND_ENV = "ROOM_CODEX_BRIDGE_APP_SERVER_COMMAND";
const CODEX_APP_SERVER_ARGS_ENV = "ROOM_CODEX_BRIDGE_APP_SERVER_ARGS";
const CLOUDROOM_CODEX_ACCESS_TOKEN_ENV = "CLOUDROOM_CODEX_ACCESS_TOKEN";
const CLOUDROOM_CODEX_ACCOUNT_ID_ENV = "CLOUDROOM_CODEX_ACCOUNT_ID";
const CLOUDROOM_CODEX_PLAN_TYPE_ENV = "CLOUDROOM_CODEX_PLAN_TYPE";

async function signInCloudroomAccount(
  connection: CodexAppServerConnection,
  envVars: Readonly<Record<string, string>> | undefined,
): Promise<void> {
  const accessToken = envVars?.[CLOUDROOM_CODEX_ACCESS_TOKEN_ENV];
  if (!accessToken) return;
  await connection.request({
    method: "account/login/start",
    params: {
      type: "chatgptAuthTokens",
      accessToken,
      chatgptAccountId: envVars?.[CLOUDROOM_CODEX_ACCOUNT_ID_ENV] ?? "",
      chatgptPlanType: envVars?.[CLOUDROOM_CODEX_PLAN_TYPE_ENV] || null,
    },
    resultSchema: ignoredChildResultSchema,
    timeoutMs: CHILD_REQUEST_TIMEOUT_MS,
  });
}

const CODEX_INITIALIZE_PARAMS = {
  clientInfo: { name: "bb", version: "1.0.0", title: null },
  capabilities: { experimentalApi: true },
};

const CHILD_REQUEST_TIMEOUT_MS = 60_000;
// A new session gets the runtime's 2-minute creation budget, since on a busy
// Mac thread/start alone can pass 60 s (#1618). Ending 10 s early lets this
// error, which names the step that hung, beat the runtime's generic timeout.
const THREAD_CREATION_BUDGET_MS = 110_000;
const MANAGED_REQUIREMENTS_TIMEOUT_MS = 3_000;
// Optional startup reads (rate limits) go to the network. When it is slow they
// must not hold thread/resume past the runtime's timeout (#1816).
const OPTIONAL_POST_INITIALIZE_WAIT_MS = 5_000;
// A broken MCP server slows each retry, so retry it at most once a minute.
const MCP_RELOAD_INTERVAL_MS = 60_000;
// Codex starts every MCP server at once, so one wait gathers their failures.
const PLUGIN_MCP_WARNING_DELAY_MS = 2_000;
const mcpServerPluginResultSchema = z.object({
  data: z.array(
    z
      .object({ name: z.string(), pluginId: z.string().nullish() })
      .passthrough(),
  ),
});
// Before 0.146.0, config/mcpServer/reload sent Op::RefreshMcpServers, which
// reconnects every MCP server. From 0.146.0 it keeps healthy connections and
// restarts only failed or changed ones (openai/codex #35204, #35213). On
// 0.146.x the next turn still waits a hung server's full startup timeout.
const CODEX_MCP_RELOAD_MINIMUM_VERSION = "0.147.0";
// From 0.136.0, the oldest Codex Cloudroom starts, turn/start takes a
// collaborationMode and fills a null developer_instructions with Codex's own
// Plan or Default prompt (#3077).
const CODEX_PLAN_MODE_MINIMUM_VERSION = "0.136.0";
// Before 0.160.0, mcpServerStatus/list restarts the server it looks up.
const CODEX_MCP_PLUGIN_LOOKUP_MINIMUM_VERSION = "0.160.0";
// OpenAI's own plugins, which come with the user's ChatGPT account.
const OPENAI_PLUGIN_ID = /@openai-[a-z-]+$/;
const INTERRUPT_SETTLEMENT_TIMEOUT_MS = 5_000;
const NON_STEERABLE_SETTLEMENT_TIMEOUT_MS = 115_000;
const CODEX_ARCHIVED_SESSION_ERROR_PATTERN =
  /\b(?:session|thread)\s+(\S+)\s+is archived\b/i;
const CODEX_ALREADY_ARCHIVED_ERROR_PATTERN =
  /\bno rollout found for thread id\b/i;
const CODEX_NOT_ARCHIVED_ERROR_PATTERN =
  /\bno archived rollout found for thread id\b/i;
const CODEX_EMPTY_ROLLOUT_RENAME_ERROR_PATTERN = /\brollout at .+ is empty\b/i;
const CODEX_NO_ACTIVE_TURN_ERROR_PATTERN = /\bno active turn to steer\b/i;
const CODEX_NON_STEERABLE_TURN_ERROR_PATTERN =
  /\bcannot steer a (?:compact|review) turn\b|activeTurnNotSteerable/i;
const CODEX_RENAME_RETRY_DELAYS_MS = [50, 200] as const;
// Codex lets one app-server write a thread. Another holder (often another
// Codex app on the same ~/.codex) may let go soon, so retry for ~10 s.
const CODEX_ACTIVE_WRITER_ERROR_PATTERN = /\balready has an active writer\b/i;
const CODEX_ACTIVE_WRITER_RETRY_DELAYS_MS = [
  250, 500, 1_000, 2_000, 3_000, 3_000,
] as const;
const CODEX_ACTIVE_WRITER_GUIDANCE =
  "Another Codex app (ChatGPT, the Codex app, VS Code or a terminal) has this thread open. Close it there, wait a minute, then retry.";
const CODEX_AUTH_REQUIRED_TEXT_PATTERN =
  /\b(?:40[13]|auth(?:entication|orization)?|unauthori[sz]ed)\b/i;
const CODEX_RATE_LIMITED_TEXT_PATTERN =
  /\b(?:429|credits?|quota|rate[-\s]?limit(?:ed)?|usage limit)\b/i;
// A Codex keeps the code-mode host path it found at startup. An update that deletes
// that install (brew upgrade, the installer's prune) fails every tool call of each
// session it opens after, turn after turn. A fresh Codex finds the current one (#4331).
const CODEX_CODE_MODE_HOST_MISSING_PATTERN =
  /\bfailed to spawn code-mode host .+: host executable was not found\b/i;
const CODEX_CODE_MODE_HOST_RESTART_REASON =
  "codex session restarted because Codex could not find its code-mode host, usually after a Codex update.";

function classifyTerminalAccountError(
  delta: Extract<ThreadDelta, { kind: "provider.error" }>,
): "authRequired" | "rateLimited" | null {
  const category = delta.errorInfo?.category;
  if (category === "unauthorized") {
    return "authRequired";
  }
  if (category === "rate-limit") {
    return "rateLimited";
  }
  if (category !== undefined && category !== "unknown") {
    return null;
  }
  const text = [delta.message, delta.detail]
    .filter((part) => part !== undefined)
    .join("\n");
  if (CODEX_AUTH_REQUIRED_TEXT_PATTERN.test(text)) {
    return "authRequired";
  }
  if (CODEX_RATE_LIMITED_TEXT_PATTERN.test(text)) {
    return "rateLimited";
  }
  return null;
}

/** Codex thread ids Codex refused as archived; unarchive repairs them (#1808). */
const codexArchivedRefusals = new Set<string>();

function archivedSessionHint(message: string): ProviderRecoveryHint | null {
  const archived = CODEX_ARCHIVED_SESSION_ERROR_PATTERN.exec(message);
  if (archived?.[1] === undefined) {
    return null;
  }
  codexArchivedRefusals.add(archived[1]);
  return { kind: "sessionArchived", message, retryable: true };
}

/**
 * Resends a request while Codex fails it with `pattern`, waiting each delay in
 * turn. Once `signal` aborts, it stops at once with the last error, even if
 * the attempt in flight succeeds, so a waiting Stop never gets a turn first.
 */
async function retryOnCodexError<T>(
  sendOnce: () => Promise<T>,
  pattern: RegExp,
  delaysMs: readonly number[],
  describeRetry: (delayMs: number) => string,
  signal?: AbortSignal,
): Promise<T> {
  const stopped = (): boolean => signal?.aborted === true;
  let lastError: Error | null = null;
  for (let attempt = 0; ; attempt += 1) {
    try {
      const result = await sendOnce();
      if (lastError === null || !stopped()) return result;
    } catch (error) {
      if (!(error instanceof Error) || !pattern.test(error.message)) {
        throw error;
      }
      lastError = error;
    }
    const delayMs = delaysMs[attempt];
    if (delayMs === undefined || stopped()) throw lastError;
    process.stderr.write(`${describeRetry(delayMs)}\n`);
    await sleep(delayMs, undefined, { signal }).catch(() => undefined);
    if (stopped()) throw lastError;
  }
}

function missingCodexCliGuidance(): string {
  const brokenLink = findBrokenCliLink("codex");
  const cause =
    brokenLink === null
      ? ""
      : ` \`${brokenLink}\` points to a file that no longer exists.`;
  return `Cloudroom could not find the Codex CLI on this machine.${cause} Install Codex (https://developers.openai.com/codex/cli) or put \`codex\` on PATH, then retry. Cloudroom never runs the copy inside Codex.app or ChatGPT.app.`;
}

export function resolveAppServerLaunch(env: NodeJS.ProcessEnv = process.env): {
  command: string;
  args: string[];
} {
  const override = env[CODEX_APP_SERVER_COMMAND_ENV];
  const rawArgs = env[CODEX_APP_SERVER_ARGS_ENV];
  const command = override || findCliExecutable("codex", env);
  if (!command) {
    // describeCodexLaunchError shows the install guidance, as for a failed spawn.
    throw new CodexAppServerExitedError("codex is not installed", {
      spawnFailed: true,
    });
  }
  const args = override
    ? rawArgs
      ? z.array(z.string()).parse(JSON.parse(rawArgs))
      : []
    : ["app-server"];
  return { command, args };
}

function buildAppServerEnv(): NodeJS.ProcessEnv {
  return withoutBridgeRuntimeEnv(
    sanitizeInheritedChildProcessEnv({
      env: process.env,
    }),
  );
}

function describeCodexLaunchError(error: unknown): string {
  if (error instanceof CodexAppServerExitedError && error.spawnFailed) {
    return missingCodexCliGuidance();
  }
  const brokenHint =
    error instanceof CodexAppServerExitedError
      ? codexBrokenInstallHint(error.message)
      : null;
  if (brokenHint !== null && error instanceof Error) {
    // "spawn" and "ENOENT" make the host daemon report missing_executable, so
    // the server and CLI say "reinstall" instead of "retry" or "sign in" (#907).
    return `Codex is installed but broken: it could not spawn its native binary (ENOENT). ${brokenHint}\n\n${error.message}`;
  }
  const message = error instanceof Error ? error.message : String(error);
  return CODEX_ACTIVE_WRITER_ERROR_PATTERN.test(message)
    ? `${message}. ${CODEX_ACTIVE_WRITER_GUIDANCE}`
    : message;
}

interface CodexSessionConstruction {
  cwd: string;
  instructionMode: "append" | "replace";
  dynamicTools: DynamicTool[] | undefined;
}

/** Codex's collaboration mode for a thread, and whether it runs Plan mode (#3077). */
interface CodexCollaborationState {
  planSupported: boolean;
  /** The mode Codex reported or a turn set; null when unknown, like a resume on older Codex. */
  mode: string | null;
  /** The model and effort Codex reported, for a mode's settings. */
  model: string | null;
  effort: string | null;
}

function unknownCollaboration(): CodexCollaborationState {
  return { planSupported: false, mode: null, model: null, effort: null };
}

interface CodexBridgeSession {
  bbThreadId: string;
  codexThreadId: string | null;
  serial: number;
  connection: CodexAppServerConnection | null;
  translator: CodexEventTranslator;
  construction: CodexSessionConstruction;
  constructionSignature: string;
  openCodexTurnIds: Set<string>;
  turnSettledWaiters: Map<string, Array<() => void>>;
  awaitingReplayedUsage: boolean;
  identityAnnounced: boolean;
  pendingPreIdentityDeltas: ThreadDelta[];
  rebuildBeforeNextTurnReason: string | null;
  /** Rebuilt because its code-mode host was missing: it is not rebuilt for that again. */
  codeModeHostRestarted: boolean;
  collaboration: CodexCollaborationState;
  /** Failed MCP servers and the reason last shown for each (#1045). */
  mcpFailures: Map<string, string>;
  /** Codex reported a failed MCP server since the last reload. */
  mcpRetryPending: boolean;
  /** Infinity when this Codex's reload would reset healthy MCP servers. */
  nextMcpReloadAt: number;
  /** Codex can say which plugin owns an MCP server without restarting it. */
  mcpPluginLookup: boolean;
  /** The last startup status per MCP server, so a late lookup is dropped. */
  mcpLatestStatus: Map<string, unknown>;
  /** OpenAI plugins waiting for the shared warning, and those already in one. */
  pluginMcpPending: Set<string> | null;
  pluginMcpShown: Set<string>;
  closing: boolean;
  previousChildExit: Promise<void> | null;
  releasePromise: Promise<void> | null;
  /** Aborted when a Stop or Archive waits for this thread or it is released. */
  stopRequested: AbortController;
  /** Running exec commands by Codex item ID; `shown` once their turn ended. */
  runningExecs: Map<
    string,
    {
      turnId: string | undefined;
      /** Started with a processId, or polled: not waiting for approval. */
      spawned: boolean;
      shown: boolean;
    }
  >;
}

const sessionsByRoomThreadId = new Map<string, CodexBridgeSession>();
let sessionSerialCounter = 0;
let configuredSkillExtraRoots: string[] | null = null;
let bridgeTempDir: string | null = null;

// The worker entry's start() supplies a temp folder that nothing less trusted
// can write (createPluginProcessTempDir). Tests that import this module
// directly get their own folder.
function commandGuardDir(): string {
  bridgeTempDir ??= mkdtempSync(join(tmpdir(), "bb-codex-bridge-"));
  return join(bridgeTempDir, "command-guard");
}

const LEGACY_BRIDGE_MINTED_ID_PATTERN = /^bt[0-9a-f]{8}-\d+-/;

function stripLegacyBridgeIdPrefix(id: string): string {
  const match = LEGACY_BRIDGE_MINTED_ID_PATTERN.exec(id);
  return match ? id.slice(match[0].length) : id;
}

function currentSession(
  roomThreadId: string,
  serial: number,
): CodexBridgeSession | undefined {
  const session = sessionsByRoomThreadId.get(roomThreadId);
  if (!session || session.serial !== serial || session.closing) {
    return undefined;
  }
  return session;
}

function releaseSession(session: CodexBridgeSession): Promise<void> {
  if (session.releasePromise !== null) {
    return session.releasePromise;
  }
  session.closing = true;
  session.stopRequested.abort();
  endShownExecs(
    session,
    "stopped",
    "Cloudroom ended this Codex session, which stopped the command.",
  );
  // Its subagents end with it, and the next Codex can't see them (#4194).
  if (session.codexThreadId !== null) {
    sendThreadDeltas(
      session,
      session.translator.clearExitedChildThreadState({
        providerThreadId: session.codexThreadId,
      }),
    );
  }
  if (sessionsByRoomThreadId.get(session.bbThreadId) === session) {
    sessionsByRoomThreadId.delete(session.bbThreadId);
  }
  const previousChildExit = session.previousChildExit;
  session.previousChildExit = null;
  const currentChildExit = session.connection?.kill() ?? Promise.resolve();
  session.connection = null;
  const releasePromise =
    previousChildExit === null
      ? currentChildExit
      : Promise.all([previousChildExit, currentChildExit]).then(
          () => undefined,
        );
  session.releasePromise = releasePromise;
  return releasePromise;
}

const codexProviderOptionsSchema = z
  .object({
    memoryEnabled: z.boolean().optional(),
    providerSubagentsEnabled: z.boolean().optional(),
    contextWindow: z.number().int().min(100_000).max(872_000).optional(),
    additionalWorkspaceWriteRoots: z.array(z.string()).optional(),
  })
  .passthrough();

interface DecodedCodexOptions {
  sessionOptions: CodexSessionOptions;
  additionalWorkspaceWriteRoots: string[];
}

function decodeCodexOptions(
  options: BridgeExecutionOptions,
): DecodedCodexOptions {
  const decoded = codexProviderOptionsSchema.parse(
    options.providerOptions ?? {},
  );
  return {
    sessionOptions: {
      ...options,
      ...(decoded.memoryEnabled !== undefined
        ? { memoryEnabled: decoded.memoryEnabled }
        : {}),
      ...(decoded.providerSubagentsEnabled !== undefined
        ? { providerSubagentsEnabled: decoded.providerSubagentsEnabled }
        : {}),
      ...(decoded.contextWindow !== undefined
        ? { contextWindow: decoded.contextWindow }
        : {}),
    },
    additionalWorkspaceWriteRoots: decoded.additionalWorkspaceWriteRoots ?? [],
  };
}

function constructionSignature(
  cwd: string,
  sessionOptions: CodexSessionOptions,
): string {
  const permissionSettings = toCodexThreadPermissionSettings(sessionOptions);
  const hash = (value: string | undefined) =>
    value === undefined
      ? null
      : createHash("sha256").update(value).digest("hex");
  return JSON.stringify({
    account: hash(sessionOptions.envVars?.[CLOUDROOM_CODEX_ACCESS_TOKEN_ENV]),
    // Codex sets agent shells' env only at session start, but enrolled hosts get the account's DeepAPI key with
    // each turn, so the key arriving, changing, or going (the switch) rebuilds the session (#3119).
    deepapi: hash(sessionOptions.envVars?.DEEPAPI_API_KEY),
    deepapiBaseUrl: sessionOptions.envVars?.DEEPAPI_API_BASE_URL ?? null,
    cwd,
    reasoningLevel: sessionOptions.reasoningLevel ?? null,
    memoryEnabled: sessionOptions.memoryEnabled ?? null,
    providerSubagentsEnabled: sessionOptions.providerSubagentsEnabled ?? null,
    contextWindow: sessionOptions.contextWindow ?? null,
    approvalPolicy: permissionSettings.approvalPolicy,
    approvalsReviewer: permissionSettings.approvalsReviewer,
    sandbox: permissionSettings.sandbox,
  });
}

function sendThreadDeltas(
  session: CodexBridgeSession,
  deltas: readonly ThreadDelta[],
): void {
  if (deltas.length === 0) {
    return;
  }
  const outDeltas: ThreadDelta[] = [];
  for (const delta of deltas) {
    if (delta.kind === "turn.open") {
      session.awaitingReplayedUsage = false;
      if (delta.providerTurnId !== undefined) {
        session.openCodexTurnIds.add(delta.providerTurnId);
      }
    }
    if (delta.kind === "turn.boundary" && delta.providerTurnId !== undefined) {
      session.openCodexTurnIds.delete(delta.providerTurnId);
      const waiters = session.turnSettledWaiters.get(delta.providerTurnId);
      if (waiters !== undefined) {
        session.turnSettledWaiters.delete(delta.providerTurnId);
        for (const resolve of waiters) {
          resolve();
        }
      }
    }
    if (session.awaitingReplayedUsage) {
      if (delta.kind === "usage") {
        continue;
      }
      if (delta.kind === "contextWindow") {
        const { providerTurnId: _replayedTurnId, ...threadScoped } = delta;
        outDeltas.push(threadScoped);
        continue;
      }
    }
    outDeltas.push(delta);
  }
  if (!session.identityAnnounced) {
    session.pendingPreIdentityDeltas.push(...outDeltas);
    return;
  }
  sendNotification(THREAD_DELTA_NOTIFICATION_METHOD, {
    threadId: session.bbThreadId,
    deltas: outDeltas,
  });
}

function announceSessionIdentity(
  session: CodexBridgeSession,
  codexThreadId: string,
): void {
  if (session.codexThreadId === null) {
    session.codexThreadId = codexThreadId;
  }
  if (session.identityAnnounced) {
    return;
  }
  session.identityAnnounced = true;
  sendNotification(BRIDGE_NOTIFICATION_METHODS.threadIdentity, {
    threadId: session.bbThreadId,
    providerThreadId: codexThreadId,
    sessionRestorable: true,
  });
  const buffered = session.pendingPreIdentityDeltas;
  session.pendingPreIdentityDeltas = [];
  sendThreadDeltas(session, buffered);
}

const codexThreadStartedNotificationSchema = z
  .object({ thread: z.object({ id: z.string().min(1) }).passthrough() })
  .passthrough();

function toProviderRuntimeEvent(
  method: string,
  params: unknown,
): ProviderRuntimeEvent {
  return {
    jsonrpc: "2.0",
    method,
    ...(params !== undefined ? { params } : {}),
  } as ProviderRuntimeEvent;
}

// Codex keeps an exec_command process running after its turn ends and sends
// item/completed when it exits, even between turns. Shown as a background
// command, it keeps idle cleanup from ending its app-server, and its exit or
// loss is recorded instead of a later "Unknown process id" (#1774).
const codexExecEventSchema = z
  .object({
    threadId: z.string().optional(),
    turnId: z.string().optional(),
    itemId: z.string().optional(),
    turn: z
      .object({ id: z.string().min(1), status: z.string().optional() })
      .passthrough()
      .optional(),
    item: z
      .object({
        type: z.literal("commandExecution"),
        id: z.string().min(1),
        processId: z.string().nullish(),
        exitCode: z.number().nullish(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

function backgroundExecDelta(
  itemId: string,
  taskStatus: "running" | "completed" | "failed" | "stopped",
  end: { providerTurnId: string } | { summary?: string; error?: string },
): ThreadDelta {
  const key = { providerItemId: `${itemId}:background` };
  const item = {
    type: "backgroundTask" as const,
    familyId: itemId,
    taskType: LOCAL_BASH_TASK_TYPE,
    description: BACKGROUND_COMMAND_LABEL,
    status: backgroundTaskItemStatus(taskStatus),
    taskStatus,
    skipTranscript: false,
  };
  const presentation = BACKGROUND_COMMAND_PRESENTATION;
  return "providerTurnId" in end
    ? { kind: "item.open", key, item, presentation, ...end }
    : {
        kind: "item.close",
        key,
        status: item.status,
        item: { ...item, ...end },
        presentation,
      };
}

function trackCodexExecs(
  session: CodexBridgeSession,
  method: string,
  params: unknown,
): ThreadDelta[] {
  const methods = [
    "turn/completed",
    "item/started",
    "item/completed",
    "item/commandExecution/terminalInteraction",
  ];
  if (!methods.includes(method)) return [];
  const parsed = codexExecEventSchema.safeParse(params);
  // Subagents share this app-server; only this thread's turns show its commands.
  if (!parsed.success || parsed.data.threadId !== session.codexThreadId) {
    return [];
  }
  const { turnId, turn, item } = parsed.data;
  if (method === "item/commandExecution/terminalInteraction") {
    // A poll means Codex started it: shown at its turn end without waiting
    // for the list, which Codex may not answer.
    const exec = session.runningExecs.get(parsed.data.itemId ?? "");
    if (exec !== undefined) exec.spawned = true;
    return [];
  }
  if (method === "turn/completed" && turn !== undefined) {
    // Stop interrupts first, then cleans up its commands: nothing to show. One
    // still waiting for approval never sends item/completed, so drop it here.
    if (turn.status === "interrupted") {
      for (const [itemId, exec] of session.runningExecs) {
        if (!exec.shown && exec.turnId === turn.id) {
          session.runningExecs.delete(itemId);
        }
      }
      return [];
    }
    const shown: ThreadDelta[] = [];
    const tracked = [...session.runningExecs.keys()];
    for (const [itemId, exec] of session.runningExecs) {
      if (exec.shown || !exec.spawned) continue;
      exec.shown = true;
      shown.push(
        backgroundExecDelta(itemId, "running", {
          providerTurnId: turn.id,
        }),
      );
    }
    if (tracked.length > 0) void syncListedExecs(session, tracked, turn.id);
    return shown;
  }
  if (item === undefined) return [];
  if (method === "item/started") {
    // An approval-gated exec starts without a processId and gets no second
    // item/started once approved: checked when its turn ends.
    session.runningExecs.set(item.id, {
      turnId,
      spawned: Boolean(item.processId),
      shown: false,
    });
    return [];
  }
  const exec = session.runningExecs.get(item.id);
  if (exec === undefined) return [];
  session.runningExecs.delete(item.id);
  if (!exec.shown) return [];
  const exitCode = item.exitCode ?? null;
  return [
    backgroundExecDelta(item.id, exitCode === 0 ? "completed" : "failed", {
      summary: `Exited with code ${exitCode ?? "unknown"}`,
    }),
  ];
}

const backgroundTerminalsListResultSchema = z
  .object({
    data: z.array(z.object({ itemId: z.string() }).passthrough()),
    nextCursor: z.string().nullish(),
  })
  .passthrough();

/**
 * An approved exec never reports its processId, and one that then failed to
 * start (say, a missing cwd) never sends item/completed. One check per turn
 * end shows those Codex still runs and drops the rest. Codex before 0.140.0
 * can't list them, so they're dropped too: unprotected, as before this fix,
 * but never a row that stays open forever. Codex can also lose a parallel
 * command's item/completed (#3905): a shown row it no longer lists ends here.
 */
async function syncListedExecs(
  session: CodexBridgeSession,
  itemIds: readonly string[],
  providerTurnId: string,
): Promise<void> {
  let listed = new Set<string>();
  // Only a full answer proves a shown command ended.
  let complete = false;
  if (session.connection !== null && session.codexThreadId !== null) {
    try {
      const { data, nextCursor } = await session.connection.request({
        method: "thread/backgroundTerminals/list",
        params: { threadId: session.codexThreadId },
        resultSchema: backgroundTerminalsListResultSchema,
        timeoutMs: INTERRUPT_SETTLEMENT_TIMEOUT_MS,
      });
      listed = new Set(data.map((terminal) => terminal.itemId));
      complete = nextCursor == null;
    } catch {
      // Unknown method on an older Codex, or Codex went away.
    }
  }
  const deltas: ThreadDelta[] = [];
  for (const itemId of itemIds) {
    const exec = session.runningExecs.get(itemId);
    if (exec === undefined) continue;
    if (exec.shown) {
      if (!complete || listed.has(itemId)) continue;
      session.runningExecs.delete(itemId);
      deltas.push(
        backgroundExecDelta(itemId, "completed", {
          summary: "Ended; Codex sent no exit code",
        }),
      );
      continue;
    }
    if (!listed.has(itemId)) {
      // Polled meanwhile: its own turn end shows it.
      if (!exec.spawned) session.runningExecs.delete(itemId);
      continue;
    }
    exec.shown = true;
    deltas.push(backgroundExecDelta(itemId, "running", { providerTurnId }));
  }
  sendThreadDeltas(session, deltas);
}

/** Records shown commands as ended when their app-server goes away. */
function endShownExecs(
  session: CodexBridgeSession,
  taskStatus: "failed" | "stopped",
  error: string,
): void {
  const ended: ThreadDelta[] = [];
  for (const [itemId, exec] of session.runningExecs) {
    if (exec.shown) {
      ended.push(backgroundExecDelta(itemId, taskStatus, { error }));
    }
  }
  session.runningExecs.clear();
  sendThreadDeltas(session, ended);
}

function handleChildNotification(
  roomThreadId: string,
  serial: number,
  method: string,
  params: unknown,
): void {
  const session = currentSession(roomThreadId, serial);
  if (!session) {
    return;
  }
  const execDeltas = trackCodexExecs(session, method, params);
  if (
    method === "warning" &&
    !session.codeModeHostRestarted &&
    isRecord(params) &&
    typeof params.message === "string" &&
    CODEX_CODE_MODE_HOST_MISSING_PATTERN.test(params.message)
  ) {
    session.rebuildBeforeNextTurnReason = CODEX_CODE_MODE_HOST_RESTART_REASON;
    params = {
      ...params,
      message: `Codex can't find its code-mode host, usually because Codex was updated while this thread ran, so tools fail in this turn. Cloudroom starts a fresh Codex for the next message. ${params.message}`,
    };
  }
  if (method === "thread/started") {
    const parsed = codexThreadStartedNotificationSchema.safeParse(params);
    if (parsed.success) {
      announceSessionIdentity(session, parsed.data.thread.id);
    }
  }
  if (
    method === "mcpServer/startupStatus/updated" &&
    isRecord(params) &&
    typeof params.name === "string"
  ) {
    session.mcpLatestStatus.set(params.name, params);
    if (params.status === "ready") session.mcpFailures.delete(params.name);
    if (params.status === "failed") {
      void reportMcpFailure(session, params.name, params);
      return;
    }
  }
  if (
    method === "thread/tokenUsage/updated" &&
    session.codexThreadId !== null &&
    isRecord(params) &&
    typeof params.threadId === "string" &&
    params.threadId !== session.codexThreadId
  ) {
    return;
  }
  const deltas = session.translator.translateEvent(
    toProviderRuntimeEvent(method, params),
  );
  // Shown before its turn's boundary: a new item needs an open turn.
  sendThreadDeltas(session, [...execDeltas, ...deltas]);
  for (const delta of deltas) {
    if (delta.kind === "provider.error" && delta.willRetry !== true) {
      emitTerminalAccountErrorHint(session, delta);
    }
  }
}

// An OpenAI plugin's MCP server (Codex Security, Data, ...) comes with the
// user's ChatGPT account, not their Cloudroom setup, so a retry rarely helps.
// Those share one quiet warning per plugin and session, and never ask for a retry.
// A reload for another server still restarts them, then they fail quietly.
// Other servers keep their own warning, again only if the reason changes.
async function reportMcpFailure(
  session: CodexBridgeSession,
  name: string,
  params: Record<string, unknown>,
): Promise<void> {
  const reason = codexMcpStartupReason(params);
  const plugin =
    reason === "It needs a sign-in." ||
    !session.mcpPluginLookup ||
    session.connection === null
      ? null
      : await session.connection
          .request({
            method: "mcpServerStatus/list",
            params: {
              threadId: params.threadId,
              serverName: name,
              detail: "toolsAndAuthOnly",
            },
            resultSchema: mcpServerPluginResultSchema,
            timeoutMs: MANAGED_REQUIREMENTS_TIMEOUT_MS,
          })
          .then(
            ({ data }) =>
              data.find((server) => server.name === name)?.pluginId ?? null,
          )
          .catch(() => null);
  if (
    currentSession(session.bbThreadId, session.serial) !== session ||
    session.mcpLatestStatus.get(name) !== params
  ) {
    return;
  }
  if (plugin && OPENAI_PLUGIN_ID.test(plugin)) {
    session.mcpFailures.set(name, "plugin");
    if (session.pluginMcpShown.has(plugin)) return;
    if (session.pluginMcpPending === null) {
      session.pluginMcpPending = new Set();
      setTimeout(() => {
        const plugins = [...(session.pluginMcpPending ?? [])];
        session.pluginMcpPending = null;
        if (currentSession(session.bbThreadId, session.serial) !== session) {
          return;
        }
        for (const id of plugins) session.pluginMcpShown.add(id);
        sendThreadDeltas(session, [codexPluginMcpWarning(plugins)]);
      }, PLUGIN_MCP_WARNING_DELAY_MS);
    }
    session.pluginMcpPending.add(plugin);
    return;
  }
  session.mcpRetryPending = true;
  if (session.mcpFailures.get(name) === reason) return;
  session.mcpFailures.set(name, reason);
  sendThreadDeltas(
    session,
    session.translator.translateEvent(
      toProviderRuntimeEvent("mcpServer/startupStatus/updated", params),
    ),
  );
}

function emitTerminalAccountErrorHint(
  session: CodexBridgeSession,
  delta: Extract<ThreadDelta, { kind: "provider.error" }>,
): void {
  const kind = classifyTerminalAccountError(delta);
  if (kind === null) {
    return;
  }
  const message = delta.detail ?? delta.message;
  session.rebuildBeforeNextTurnReason =
    kind === "authRequired"
      ? "codex session restarted after an authentication failure so a new login can take effect."
      : "codex session restarted after a rate limit so a refreshed account state can take effect.";
  sendNotification(BRIDGE_NOTIFICATION_METHODS.providerRecovery, {
    threadId: session.bbThreadId,
    kind,
    message,
    retryable: false,
  });
}

const codexChildToolCallParamsSchema = z.object({
  threadId: z.string().min(1),
  turnId: z.union([z.string().min(1), z.null()]),
  callId: z.string().min(1),
  tool: z.string().min(1),
  arguments: z.unknown(),
});

function handleChildRequest(
  roomThreadId: string,
  serial: number,
  method: string,
  params: unknown,
  responder: CodexAppServerRequestResponder,
): void {
  const session = currentSession(roomThreadId, serial);
  if (!session) {
    responder.error(
      BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
      "codex session is no longer current",
    );
    return;
  }

  if (method === "account/chatgptAuthTokens/refresh") {
    responder.error(
      BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
      "Cloudroom renews this account's sign-in before the next turn.",
    );
    return;
  }

  if (method === BRIDGE_INBOUND_REQUEST_METHODS.toolCall) {
    const parsed = codexChildToolCallParamsSchema.safeParse(params);
    if (!parsed.success) {
      responder.error(
        BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
        `Invalid codex tool call params: ${parsed.error.message}`,
      );
      return;
    }
    void sendRuntimeRequest(BRIDGE_INBOUND_REQUEST_METHODS.toolCall, {
      providerThreadId: session.codexThreadId ?? parsed.data.threadId,
      threadId: session.bbThreadId,
      turnId: parsed.data.turnId,
      callId: parsed.data.callId,
      tool: parsed.data.tool,
      arguments: parsed.data.arguments ?? {},
      providerNativeIds: true,
    })
      .then((result) => {
        responder.result(result);
      })
      .catch((error: unknown) => {
        responder.error(
          BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
          error instanceof Error ? error.message : String(error),
        );
      });
    return;
  }

  const macOsPermission = extractCodexMacOsPermissionRequest({
    id: 0,
    method,
    params,
  });
  if (macOsPermission !== null) {
    sendThreadDeltas(session, [buildMacOsPermissionItemDelta(macOsPermission)]);
  }

  let decoded: DecodedInteractiveRequest | null;
  try {
    decoded = decodeCodexInteractiveRequest({ id: 0, method, params });
  } catch (error) {
    responder.error(
      BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
      error instanceof Error ? error.message : String(error),
    );
    return;
  }
  if (decoded === null) {
    responder.error(
      BRIDGE_JSON_RPC_ERRORS.METHOD_NOT_FOUND,
      `Unhandled codex request "${method}"`,
    );
    return;
  }
  const request = decoded;

  void sendRuntimeRequest(BRIDGE_INBOUND_REQUEST_METHODS.interactionRequest, {
    providerThreadId: session.codexThreadId ?? request.providerThreadId,
    threadId: session.bbThreadId,
    turnId: request.turnId,
    payload: request.payload,
    providerNativeIds: true,
  })
    .then((result) => {
      const outcome = approvalInteractionOutcomeSchema.parse({
        payload: request.payload,
        resolution: result,
      });
      responder.result(buildCodexInteractiveResponse(outcome));
    })
    .catch((error: unknown) => {
      responder.error(
        BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
        error instanceof Error ? error.message : String(error),
      );
    });
}

function buildMacOsPermissionItemDelta(
  request: CodexMacOsPermissionRequest,
): ThreadDelta {
  return {
    kind: "item.close",
    key: {
      providerItemId: `${request.item.approvalItemId}:macos-permission`,
    },
    status: "completed",
    item: {
      type: "extension",
      kind: CODEX_MACOS_PERMISSION_EXTENSION_KIND,
      payload: request.item,
    },
    presentation: macOsPermissionPresentation(
      summarizeCodexMacOsPermissions(request.item.permissions),
    ),
    providerTurnId: request.turnId,
  };
}

function handleChildExit(
  roomThreadId: string,
  serial: number,
  info: CodexAppServerExitInfo,
  limitsAtStart: ReturnType<typeof readProcessLimitCounters>,
): void {
  const session = currentSession(roomThreadId, serial);
  if (!session) {
    return;
  }
  session.connection = null;

  const openTurnIds = [...session.openCodexTurnIds];
  endShownExecs(
    session,
    "failed",
    `Codex exited unexpectedly (code ${info.code ?? "null"}, signal ${info.signal ?? "null"}), which stopped the command.`,
  );
  // Killed by a signal, directly or behind a shell (128 + n): name a process
  // or memory limit that stopped processes since Codex started (#2432).
  const limitHits =
    info.signal !== null || (info.code ?? 0) > 128
      ? describeProcessLimitHits(limitsAtStart, readProcessLimitCounters())
      : null;
  const message = `codex app-server exited unexpectedly (code ${info.code ?? "null"}, signal ${info.signal ?? "null"})${info.stderrTail ? `: ${info.stderrTail}` : ""}${limitHits ? `\n\n${limitHits}` : ""}`;
  sendThreadDeltas(
    session,
    openTurnIds.map((codexTurnId) => ({
      kind: "turn.boundary",
      providerTurnId: codexTurnId,
      status: "failed",
      error: { message },
    })),
  );
  session.openCodexTurnIds.clear();
  sendNotification(BRIDGE_NOTIFICATION_METHODS.error, {
    threadId: session.bbThreadId,
    ...(session.codexThreadId !== null
      ? { providerThreadId: session.codexThreadId }
      : {}),
    message,
  });
  if (session.codexThreadId !== null) {
    sendThreadDeltas(
      session,
      session.translator.clearExitedChildThreadState({
        providerThreadId: session.codexThreadId,
      }),
    );
  }
}

function spawnChildConnection(callbacks: {
  recordThreadId: string | null;
  onNotification: (method: string, params: unknown) => void;
  onRequest: (
    method: string,
    params: unknown,
    responder: CodexAppServerRequestResponder,
  ) => void;
  onExit: (info: CodexAppServerExitInfo) => void;
  /** The thread's env; its identity tags mark this Codex as the thread's own. */
  threadEnv?: Readonly<Record<string, string>> | undefined;
}): CodexAppServerConnection {
  const { threadEnv, ...connectionCallbacks } = callbacks;
  const launch = resolveAppServerLaunch();
  // Tagged like the thread's commands, so Stop and the daemon's stale-writer
  // recovery can find a Codex Cloudroom lost track of (#607, #1717).
  const tags: Record<string, string> = {};
  for (const key of ["ROOM_THREAD_ID", "ROOM_SERVER_URL"]) {
    const value = threadEnv?.[key];
    if (value !== undefined) tags[key] = value;
  }
  return createCodexAppServerConnection({
    command: launch.command,
    args: launch.args,
    cwd: process.cwd(),
    env: { ...buildAppServerEnv(), ...tags },
    ...connectionCallbacks,
  });
}

const ignoredChildResultSchema = z.unknown();

/** Returns the running Codex version from its user agent, e.g. "bb/0.167.1 (...)". */
async function initializeChild(
  connection: CodexAppServerConnection,
  postInitializeRequests?: readonly ProviderPostInitializeRequest[],
  onLateResult?: () => void,
): Promise<string | null> {
  const initialized = await connection.request({
    method: "initialize",
    params: CODEX_INITIALIZE_PARAMS,
    resultSchema: ignoredChildResultSchema,
    timeoutMs: CHILD_REQUEST_TIMEOUT_MS,
  });
  for (const request of postInitializeRequests ?? []) {
    let late = false;
    const applied = connection
      .request({
        method: request.plan.method,
        ...("params" in request.plan && request.plan.params !== undefined
          ? { params: request.plan.params }
          : {}),
        resultSchema: ignoredChildResultSchema,
        timeoutMs: CHILD_REQUEST_TIMEOUT_MS,
      })
      .then((result) => {
        request.onResult(result);
        if (late) onLateResult?.();
      });
    if (request.required) {
      await applied;
      continue;
    }
    // Stop waiting, not reading: a later reply still applies (#1816).
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      applied.catch(() => undefined),
      new Promise((resolve) => {
        timer = setTimeout(resolve, OPTIONAL_POST_INITIALIZE_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
    late = true;
  }
  if (configuredSkillExtraRoots !== null) {
    await connection.request({
      method: "skills/extraRoots/set",
      params: { extraRoots: configuredSkillExtraRoots },
      resultSchema: ignoredChildResultSchema,
      timeoutMs: CHILD_REQUEST_TIMEOUT_MS,
    });
  }
  return isRecord(initialized) && typeof initialized.userAgent === "string"
    ? versionFrom(initialized.userAgent)
    : null;
}

const codexThreadIdentityResultSchema = z
  .object({
    thread: z
      .object({
        id: z.string().min(1),
        path: z.string().nullish().catch(null),
      })
      .passthrough(),
    model: z.string().min(1).nullish().catch(null),
    reasoningEffort: z.string().nullish().catch(null),
    collaborationMode: z
      .object({ mode: z.string() })
      .passthrough()
      .nullish()
      .catch(null),
  })
  .passthrough();

const codexRolloutMetaSchema = z.object({
  type: z.literal("session_meta"),
  payload: z.object({
    dynamic_tools: z.array(z.object({ name: z.string() })).nullish(),
  }),
});

// Cloudroom's built-in tools (RESERVED_AGENT_TOOL_NAMES in the plugin SDK's
// host-policy). Core starts Cloud threads without them, so a Teleported thread
// never has them; only plugin tools are worth a notice.
const CLOUDROOM_BUILT_IN_TOOL_NAMES = new Set(["update_environment_directory"]);

// Last notice per native thread, so a rebuild doesn't repeat it.
const missingToolNotices = new Map<string, string>();

// Codex keeps the tools thread/start gave a thread: resume and fork ignore
// new ones, and no request adds them (#2097). The rollout's first line lists
// the kept ones; Core drops that list when it uploads a Cloud thread.
async function toolsMissingFromCodexThread(
  rolloutPath: string | null | undefined,
  dynamicTools: readonly DynamicTool[] | undefined,
): Promise<string[]> {
  const wanted = (dynamicTools ?? [])
    .map((tool) => tool.name)
    .filter((name) => !CLOUDROOM_BUILT_IN_TOOL_NAMES.has(name));
  if (!rolloutPath || wanted.length === 0) return [];
  try {
    const file = await open(rolloutPath, "r");
    try {
      const { buffer, bytesRead } = await file.read({
        buffer: Buffer.alloc(1024 * 1024),
        position: 0,
      });
      const firstLine = buffer.toString("utf8", 0, bytesRead).split("\n", 1)[0];
      const meta = codexRolloutMetaSchema.safeParse(
        JSON.parse(firstLine ?? ""),
      );
      if (!meta.success) return [];
      const kept = new Set(
        (meta.data.payload.dynamic_tools ?? []).map((tool) => tool.name),
      );
      return wanted.filter((name) => !kept.has(name));
    } finally {
      await file.close();
    }
  } catch {
    return [];
  }
}

const codexConfigReadResultSchema = z
  .object({
    config: z
      .object({
        model: z.string().nullish().catch(null),
        features: z.object({ hooks: z.boolean().optional() }).nullish(),
        shell_environment_policy: z
          .object({
            include_only: z.array(z.string()).nullish(),
            filters: z.record(z.string(), z.string()).nullish(),
          })
          .nullish()
          .catch(null),
        mcp_servers: z
          .record(
            z.string(),
            z
              .object({
                command: z.string().nullish(),
                env: z.record(z.string(), z.string()).nullish(),
              })
              .passthrough(),
          )
          .nullish()
          .catch(null),
      })
      .optional(),
  })
  .passthrough();
const codexConfigRequirementsReadResultSchema = z
  .object({
    requirements: z
      .object({
        allowedApprovalPolicies: z.array(z.unknown()).nullish(),
        allowedApprovalsReviewers: z.array(z.unknown()).nullish(),
        allowedSandboxModes: z.array(z.unknown()).nullish(),
        autoReview: z
          .object({ requiredOnModels: z.array(z.string()).nullish() })
          .nullish(),
      })
      .nullish(),
  })
  .catch({ requirements: null });

type CodexSessionConstructionRequest =
  | { kind: "start"; replacesProviderThreadId?: string }
  | { kind: "resume"; providerThreadId: string }
  | {
      kind: "fork";
      sourceProviderThreadId: string;
      sourceProviderCheckpointId?: string;
      replacesProviderThreadId?: string;
    };

interface ConstructThreadSessionArgs {
  threadId: string;
  cwd: string;
  options: BridgeExecutionOptions;
  instructionMode: "append" | "replace";
  dynamicTools?: DynamicTool[];
  request: CodexSessionConstructionRequest;
}

interface ConstructedCodexSession {
  session: CodexBridgeSession;
  codexThreadId: string;
}

async function constructThreadSession(
  args: ConstructThreadSessionArgs,
): Promise<ConstructedCodexSession> {
  const creationDeadline = Date.now() + THREAD_CREATION_BUDGET_MS;
  // Seconds per startup step, appended to a new thread's startup timeout so a
  // report shows which step stalled (#2881). Timings only: this text reaches
  // telemetry. Resume is left out: the privacy policy names new threads only.
  const steps: string[] = [];
  let step = "spawn";
  let stepStartedAt = Date.now();
  const nextStep = (name: string) => {
    steps.push(`${step} ${((Date.now() - stepStartedAt) / 1000).toFixed(1)}s`);
    step = name;
    stepStartedAt = Date.now();
  };
  const existing = sessionsByRoomThreadId.get(args.threadId);
  const decoded = decodeCodexOptions(args.options);
  sessionSerialCounter += 1;
  const serial = sessionSerialCounter;
  const translator = createCodexEventTranslator({
    additionalWorkspaceWriteRoots: decoded.additionalWorkspaceWriteRoots,
    onDeferredCommandClose(providerTurnId, providerItemId) {
      sendNotification(THREAD_DELTA_NOTIFICATION_METHOD, {
        threadId: args.threadId,
        deltas: [],
        completedCommand: { providerTurnId, providerItemId },
      });
    },
  });
  translator.configureInjectedTools(
    (args.dynamicTools ?? []).map((tool) => ({
      name: tool.name,
      ...(tool.presentation === undefined
        ? {}
        : { presentation: tool.presentation }),
    })),
  );
  const session: CodexBridgeSession = {
    bbThreadId: args.threadId,
    codexThreadId:
      args.request.kind === "resume" ? args.request.providerThreadId : null,
    serial,
    connection: null,
    translator,
    construction: {
      cwd: args.cwd,
      instructionMode: args.instructionMode,
      dynamicTools: args.dynamicTools,
    },
    constructionSignature: constructionSignature(
      args.cwd,
      decoded.sessionOptions,
    ),
    openCodexTurnIds: new Set(),
    turnSettledWaiters: new Map(),
    awaitingReplayedUsage: args.request.kind !== "start",
    identityAnnounced: false,
    pendingPreIdentityDeltas: [],
    rebuildBeforeNextTurnReason: null,
    codeModeHostRestarted: false,
    collaboration: unknownCollaboration(),
    mcpFailures: new Map(),
    mcpRetryPending: false,
    nextMcpReloadAt: 0,
    mcpPluginLookup: false,
    mcpLatestStatus: new Map(),
    pluginMcpPending: null,
    pluginMcpShown: new Set(),
    closing: false,
    previousChildExit: null,
    releasePromise: null,
    stopRequested: new AbortController(),
    runningExecs: new Map(),
  };
  sessionsByRoomThreadId.set(args.threadId, session);
  if (existing) {
    const previousChildExit = releaseSession(existing);
    session.previousChildExit = previousChildExit;
    await previousChildExit;
    if (session.previousChildExit === previousChildExit) {
      session.previousChildExit = null;
    }
    if (session.closing) {
      throw new CodexSessionReleasedError(
        new Error(
          "codex session was released while waiting for the previous app-server to exit",
        ),
      );
    }
  }
  if (args.request.kind === "resume") {
    announceSessionIdentity(session, args.request.providerThreadId);
  }
  sendThreadDeltas(session, [{ kind: "session.reset" }]);

  let spawned: CodexAppServerConnection | null = null;
  try {
    const limitsAtStart = readProcessLimitCounters();
    const connection = spawnChildConnection({
      recordThreadId: args.threadId,
      threadEnv: decoded.sessionOptions.envVars,
      onNotification: (method, params) =>
        handleChildNotification(args.threadId, serial, method, params),
      onRequest: (method, params, responder) =>
        handleChildRequest(args.threadId, serial, method, params, responder),
      onExit: (info) =>
        handleChildExit(args.threadId, serial, info, limitsAtStart),
    });
    spawned = connection;
    session.connection = connection;
    nextStep("initialize");

    const codexVersion = await initializeChild(
      connection,
      translator.buildPostInitializeRequests(),
      () => {
        if (currentSession(args.threadId, serial) !== session) return;
        sendThreadDeltas(session, translator.takeLateSeedDeltas());
      },
    );
    nextStep("setup");
    if (
      codexVersion === null ||
      compareVersions(codexVersion, CODEX_MCP_RELOAD_MINIMUM_VERSION) < 0
    ) {
      session.nextMcpReloadAt = Number.POSITIVE_INFINITY;
    }
    session.mcpPluginLookup =
      codexVersion !== null &&
      compareVersions(codexVersion, CODEX_MCP_PLUGIN_LOOKUP_MINIMUM_VERSION) >=
        0;
    await signInCloudroomAccount(connection, decoded.sessionOptions.envVars);
    const commandGuardEnabled =
      args.options.providerOptions?.commandGuardEnabled !== false;
    const settings = await connection
      .request({
        method: "config/read",
        params: { cwd: args.cwd, includeLayers: false },
        resultSchema: codexConfigReadResultSchema,
        timeoutMs: CHILD_REQUEST_TIMEOUT_MS,
      })
      .catch((error: unknown) => {
        if (commandGuardEnabled) throw error;
        return null;
      });
    if (commandGuardEnabled && settings?.config?.features?.hooks === false) {
      throw new Error(
        "Codex hooks are disabled. Enable them in Codex or disable Cloudroom Command Guard before starting a new session.",
      );
    }
    const managed = await connection
      .request({
        method: "configRequirements/read",
        params: undefined,
        resultSchema: codexConfigRequirementsReadResultSchema,
        // Optional check: stay well under the caller's resume deadline.
        timeoutMs: MANAGED_REQUIREMENTS_TIMEOUT_MS,
      })
      .catch(() => null);
    const policyError = codexManagedPolicyError(
      decoded.sessionOptions,
      managed?.requirements,
      // Resume and fork keep the saved thread model, which we do not know.
      decoded.sessionOptions.model ??
        (args.request.kind === "start"
          ? (settings?.config?.model ?? null)
          : null),
    );
    if (policyError !== null) throw new Error(policyError);
    if (
      process.platform === "linux" &&
      decoded.sessionOptions.permissionScope === "workspace"
    ) {
      const sandboxError = await codexLinuxSandboxError({
        codexCommand: findCliExecutable("codex", process.env) ?? "codex",
        cwd: args.cwd,
        env: buildAppServerEnv(),
      });
      if (sandboxError !== null) throw new Error(sandboxError);
    }

    const preparedGitRoots = translator.prepareWorkspaceWriteGitRoots({
      command: {
        threadId: args.threadId,
        cwd: args.cwd,
        options: decoded.sessionOptions,
      },
    });
    const dynamicTools = toCodexDynamicTools(args.dynamicTools);
    const instructionOverrides = resolveCodexInstructionOverrides({
      approvalPolicy: preparedGitRoots.permissionSettings.approvalPolicy,
      instructionMode: args.instructionMode,
      options: decoded.sessionOptions,
    });
    const sharedConstructionParams = {
      approvalPolicy: preparedGitRoots.permissionSettings.approvalPolicy,
      approvalsReviewer: preparedGitRoots.permissionSettings.approvalsReviewer,
      // Each turn sets the sandbox; a thread-level mode would drop the deny profile.
      ...(usesPrivateDataDenyProfile(preparedGitRoots.config)
        ? {}
        : { sandbox: preparedGitRoots.permissionSettings.sandbox }),
      cwd: args.cwd,
      ...instructionOverrides,
      model: decoded.sessionOptions.model ?? undefined,
      serviceTier: toCodexServiceTier(decoded.sessionOptions.serviceTier),
      config: {
        ...preparedGitRoots.config,
        ...keepShellEnvironmentSetKeys(
          preparedGitRoots.config ?? {},
          settings?.config?.shell_environment_policy,
        ),
        ...shareThreadIdentityWithMcpServers(
          preparedGitRoots.config ?? {},
          settings?.config?.mcp_servers,
        ),
        ...(commandGuardEnabled ? prepareCodexGuard(commandGuardDir()) : {}),
      },
      ...(dynamicTools && dynamicTools.length > 0 ? { dynamicTools } : {}),
    };

    let method: string;
    let params:
      | RoomThreadStartParams
      | RoomThreadResumeParams
      | RoomThreadForkParams;
    switch (args.request.kind) {
      case "start": {
        method = "thread/start";
        const startParams: RoomThreadStartParams = {
          ...sharedConstructionParams,
          ephemeral: false,
          experimentalRawEvents: true,
        };
        params = startParams;
        break;
      }
      case "resume": {
        method = "thread/resume";
        const resumeParams: RoomThreadResumeParams = {
          threadId: args.request.providerThreadId,
          excludeTurns: true,
          ...sharedConstructionParams,
        };
        params = resumeParams;
        break;
      }
      case "fork": {
        method = "thread/fork";
        const forkParams: RoomThreadForkParams = {
          threadId: args.request.sourceProviderThreadId,
          excludeTurns: true,
          ...(args.request.sourceProviderCheckpointId !== undefined
            ? {
                lastTurnId: stripLegacyBridgeIdPrefix(
                  args.request.sourceProviderCheckpointId,
                ),
              }
            : {}),
          ...sharedConstructionParams,
        };
        params = forkParams;
        break;
      }
    }

    nextStep(method);
    const result = await retryOnCodexError(
      () =>
        connection.request({
          method,
          params,
          resultSchema: codexThreadIdentityResultSchema,
          timeoutMs:
            args.request.kind === "resume"
              ? CHILD_REQUEST_TIMEOUT_MS
              : Math.max(
                  CHILD_REQUEST_TIMEOUT_MS,
                  creationDeadline - Date.now(),
                ),
        }),
      CODEX_ACTIVE_WRITER_ERROR_PATTERN,
      args.request.kind === "resume" ? CODEX_ACTIVE_WRITER_RETRY_DELAYS_MS : [],
      (delayMs) =>
        `codex thread has another active writer; retrying ${method} in ${delayMs}ms.`,
      session.stopRequested.signal,
    ).catch((error: unknown) => {
      const guidance =
        error instanceof Error
          ? codexLinuxThreadStartError(error.message)
          : null;
      throw guidance === null ? error : new Error(guidance);
    });
    nextStep("finish");
    const codexThreadId = result.thread.id;
    session.codexThreadId = codexThreadId;
    session.collaboration = {
      planSupported:
        codexVersion !== null &&
        compareVersions(codexVersion, CODEX_PLAN_MODE_MINIMUM_VERSION) >= 0,
      // A new thread starts in Default; a resumed one keeps its saved mode.
      mode:
        result.collaborationMode?.mode ??
        (args.request.kind === "start" ? "default" : null),
      model: result.model ?? null,
      effort: result.reasoningEffort ?? null,
    };
    if (args.request.kind !== "start") {
      const missing = await toolsMissingFromCodexThread(
        result.thread.path,
        args.dynamicTools,
      );
      const summary = `This Codex thread started without ${missing.join(", ")}, and Codex can't add tools to an existing thread. Start a new thread to use ${missing.length === 1 ? "it" : "them"}.`;
      if (
        missing.length > 0 &&
        missingToolNotices.get(codexThreadId) !== summary
      ) {
        missingToolNotices.set(codexThreadId, summary);
        sendThreadDeltas(session, [
          { kind: "provider.warning", category: "general", summary },
        ]);
      }
    }
    // A message edit's start or fork replaces the thread's current native
    // session and keeps its Goal. A fork into a new Cloudroom thread starts
    // without one.
    if (
      args.request.kind !== "resume" &&
      args.request.replacesProviderThreadId !== undefined
    ) {
      const replaced = args.request.replacesProviderThreadId;
      if (await carryGoalIntoEdit(connection, replaced, codexThreadId)) {
        // Drops a Goal the kept history still shows.
        handleChildNotification(args.threadId, serial, "thread/goal/cleared", {
          threadId: codexThreadId,
        });
      }
    }
    translator.activateThreadGitWritableRoots({
      providerThreadId: codexThreadId,
      threadId: args.threadId,
    });
    announceSessionIdentity(session, codexThreadId);
    return { session, codexThreadId };
  } catch (error) {
    const released = session.closing;
    if (sessionsByRoomThreadId.get(args.threadId) === session) {
      sessionsByRoomThreadId.delete(args.threadId);
    }
    session.closing = true;
    if (
      args.request.kind === "start" &&
      error instanceof Error &&
      error.message.startsWith("codex app-server did not answer ")
    ) {
      nextStep("");
      error = new Error(
        `${error.message} (startup steps: ${steps.join(", ")})`,
      );
    }
    await spawned?.kill();
    throw released ? new CodexSessionReleasedError(error) : error;
  }
}

class CodexSessionReleasedError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "CodexSessionReleasedError";
  }
}

function registerResumableSession(session: CodexBridgeSession): void {
  if (
    session.codexThreadId === null ||
    sessionsByRoomThreadId.has(session.bbThreadId)
  ) {
    return;
  }
  sessionSerialCounter += 1;
  sessionsByRoomThreadId.set(session.bbThreadId, {
    bbThreadId: session.bbThreadId,
    codexThreadId: session.codexThreadId,
    serial: sessionSerialCounter,
    connection: null,
    translator: session.translator,
    construction: session.construction,
    constructionSignature: session.constructionSignature,
    openCodexTurnIds: new Set(),
    turnSettledWaiters: new Map(),
    awaitingReplayedUsage: true,
    identityAnnounced: session.identityAnnounced,
    pendingPreIdentityDeltas: [],
    rebuildBeforeNextTurnReason: null,
    codeModeHostRestarted: false,
    collaboration: unknownCollaboration(),
    mcpFailures: new Map(),
    mcpRetryPending: false,
    nextMcpReloadAt: 0,
    mcpPluginLookup: false,
    mcpLatestStatus: new Map(),
    pluginMcpPending: null,
    pluginMcpShown: new Set(),
    closing: false,
    previousChildExit: null,
    releasePromise: null,
    stopRequested: new AbortController(),
    runningExecs: new Map(),
  });
}

async function rebuildThreadSession(
  session: CodexBridgeSession,
  options: BridgeExecutionOptions,
  reason: string,
): Promise<CodexBridgeSession> {
  const codexThreadId = session.codexThreadId;
  if (codexThreadId === null) {
    throw new Error(
      "codex session has no provider thread id to restore from its rollout",
    );
  }
  let replacement: ConstructedCodexSession;
  try {
    replacement = await constructThreadSession({
      threadId: session.bbThreadId,
      cwd: session.construction.cwd,
      options,
      instructionMode: session.construction.instructionMode,
      ...(session.construction.dynamicTools !== undefined
        ? { dynamicTools: session.construction.dynamicTools }
        : {}),
      request: { kind: "resume", providerThreadId: codexThreadId },
    });
  } catch (error) {
    if (!(error instanceof CodexSessionReleasedError)) {
      registerResumableSession(session);
    }
    throw error;
  }
  sendNotification(BRIDGE_NOTIFICATION_METHODS.sessionReplaced, {
    threadId: replacement.session.bbThreadId,
    providerThreadId: replacement.codexThreadId,
    reason,
    contextLost: false,
  });
  return replacement.session;
}

async function withMaintenanceChild<T>(
  fn: (connection: CodexAppServerConnection) => Promise<T>,
): Promise<T> {
  const connection = spawnChildConnection({
    recordThreadId: null,
    onNotification: () => {},
    onRequest: (_method, _params, responder) => {
      responder.error(
        BRIDGE_JSON_RPC_ERRORS.METHOD_NOT_FOUND,
        "maintenance codex app-server does not serve requests",
      );
    },
    onExit: () => {},
  });
  try {
    await initializeChild(connection);
    return await fn(connection);
  } finally {
    await connection.kill();
  }
}

async function withChildForThread<T>(
  roomThreadId: string,
  fn: (connection: CodexAppServerConnection) => Promise<T>,
): Promise<T> {
  const session = sessionsByRoomThreadId.get(roomThreadId);
  if (
    session &&
    !session.closing &&
    session.connection !== null &&
    !session.connection.exited
  ) {
    return fn(session.connection);
  }
  return withMaintenanceChild(fn);
}

type ThreadStartParamsShape = z.infer<typeof threadStartParamsSchema>;
type TurnStartParamsShape = z.infer<typeof turnStartParamsSchema>;
type TurnSteerParamsShape = z.infer<typeof turnSteerParamsSchema>;
type ThreadStopParamsShape = z.infer<typeof threadStopParamsSchema>;

function handleInitialize(id: string | number): void {
  const result: InitializeResult = {
    protocolVersion: PROVIDER_BRIDGE_PROTOCOL_VERSION,
    capabilities: {
      sessionRestore: true,
      threadArchive: true,
      threadRename: true,
      threadGoalClear: true,
      threadGoalSet: true,
      fork: "checkpoint",
      approvalEnforcedBy: "runtime",
      grammarVersions: [THREAD_DELTA_GRAMMAR_V3, THREAD_DELTA_GRAMMAR_V3],
      steerMode: "inject",
      stopsUnopenedTurns: false,
      skills: { configure: true },
    },
  };
  sendResult(id, result);
}

async function handleModelList(
  id: string | number,
  env: Record<string, string> | undefined,
): Promise<void> {
  try {
    const result = await withMaintenanceChild(async (connection) => {
      await signInCloudroomAccount(connection, env);
      return connection.request({
        method: "model/list",
        params: {},
        resultSchema: ignoredChildResultSchema,
        timeoutMs: CHILD_REQUEST_TIMEOUT_MS,
      });
    });
    sendResult(id, {
      models: parseModelsResponse(result),
      selectedOnlyModels: [],
    });
  } catch (error) {
    sendError(
      id,
      BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
      describeCodexLaunchError(error),
    );
  }
}

function sendConstructionError(
  id: string | number,
  error: unknown,
  resumable: boolean,
): void {
  const message = describeCodexLaunchError(error);
  const recovery = archivedSessionHint(message);
  sendError(
    id,
    resumable && recovery !== null
      ? BRIDGE_JSON_RPC_ERRORS.SESSION_NOT_RESTORABLE
      : BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
    message,
    recovery === null ? undefined : { recovery },
  );
}

async function handleThreadConstruction(
  id: string | number,
  params: ThreadStartParamsShape,
  request: CodexSessionConstructionRequest,
): Promise<void> {
  try {
    const constructed = await constructThreadSession({
      threadId: params.threadId,
      cwd: params.cwd,
      options: params.options,
      instructionMode: params.instructionMode,
      ...(params.dynamicTools !== undefined
        ? { dynamicTools: params.dynamicTools }
        : {}),
      request,
    });
    sendResult(id, {
      providerThreadId: constructed.codexThreadId,
      sessionRestorable: true,
    });
  } catch (error) {
    sendConstructionError(id, error, request.kind === "resume");
  }
}

interface LiveSessionForTurn {
  session: CodexBridgeSession;
  connection: CodexAppServerConnection;
}

async function requireLiveSessionForTurn(
  params: TurnStartParamsShape,
): Promise<LiveSessionForTurn> {
  let session = sessionsByRoomThreadId.get(params.threadId);
  if (!session || session.closing) {
    throw new Error(`No active codex session for thread "${params.threadId}"`);
  }

  const decoded = decodeCodexOptions(params.options);
  const signature = constructionSignature(
    session.construction.cwd,
    decoded.sessionOptions,
  );
  if (session.connection === null || session.connection.exited) {
    session = await rebuildThreadSession(
      session,
      params.options,
      "codex app-server exited; the session was restored from its rollout.",
    );
  } else if (session.rebuildBeforeNextTurnReason !== null) {
    const reason = session.rebuildBeforeNextTurnReason;
    session = await rebuildThreadSession(session, params.options, reason);
    // A fresh Codex that still can't find it has none installed: restart once.
    session.codeModeHostRestarted =
      reason === CODEX_CODE_MODE_HOST_RESTART_REASON;
  } else if (signature !== session.constructionSignature) {
    session = await rebuildThreadSession(
      session,
      params.options,
      "Execution settings changed; the codex session was rebuilt to apply them.",
    );
  }
  if (session.connection === null) {
    throw new Error(`No active codex session for thread "${params.threadId}"`);
  }
  return { session, connection: session.connection };
}

const ZERO_WORK_SETTLEMENT_GRACE_MS = 250;

const turnStartResultSchema = z.object({
  turn: z.object({ id: z.string() }).optional(),
});

let syntheticZeroWorkTurnCounter = 0;

function scheduleZeroWorkTurnSettlement(args: {
  clientRequestId: TurnStartParamsShape["clientRequestId"];
  prepared: PreparedProviderCommandDispatch | null;
  session: CodexBridgeSession;
}): void {
  const { clientRequestId, prepared, session } = args;
  if (prepared === null) {
    return;
  }
  const serial = session.serial;
  const timer = setTimeout(() => {
    const live = currentSession(session.bbThreadId, serial);
    if (!live || live.openCodexTurnIds.size > 0) {
      return;
    }
    if (!prepared.claim()) {
      return;
    }
    syntheticZeroWorkTurnCounter += 1;
    const providerTurnId = `zero-work-${syntheticZeroWorkTurnCounter}`;
    sendThreadDeltas(live, [
      { kind: "turn.open", providerTurnId },
      { kind: "input.accepted", clientRequestId, providerTurnId },
      { kind: "turn.boundary", providerTurnId, status: "completed" },
    ]);
  }, ZERO_WORK_SETTLEMENT_GRACE_MS);
  timer.unref?.();
}

const PLAN_COMMAND = { trigger: "/", name: "plan" } as const;
const CODEX_PLAN_STEER_ERROR =
  "Codex can't switch a running turn to Plan mode, so this /plan message was not sent. Send it again after the turn ends.";

/**
 * The built-in /plan runs in Codex's own Plan mode: Codex explores without
 * editing and ends with a proposed plan. The server keeps sending Plan until
 * the user exits it, then the first turn without it switches Codex back to
 * Default (#3077). A turn on a thread already in Default sends none.
 */
function collaborationModeForTurn(
  state: CodexCollaborationState,
  options: BridgeExecutionOptions,
): CollaborationMode | undefined {
  const plan = options.promptMode === "plan";
  if (!plan && state.mode === "default") return undefined;
  // Codex names the thread's model in every thread/start|resume|fork reply.
  const model = options.model ?? state.model;
  if (plan && (!state.planSupported || model === null)) {
    throw new Error(
      `This Codex can't run /plan in its Plan mode, so the message was not sent. Update Codex to ${CODEX_PLAN_MODE_MINIMUM_VERSION} or newer, or send it without /plan.`,
    );
  }
  if (model === null) return undefined;
  return {
    mode: plan ? "plan" : "default",
    settings: {
      model,
      reasoning_effort:
        options.reasoningLevel === undefined
          ? state.effort
          : toCodexReasoningEffort(options.reasoningLevel),
      developer_instructions: null,
    },
  };
}

async function handleTurnStart(
  id: string | number,
  params: TurnStartParamsShape,
): Promise<void> {
  let live: LiveSessionForTurn;
  try {
    live = await requireLiveSessionForTurn(params);
  } catch (error) {
    rejectWithCodexError(id, error);
    return;
  }
  const { session, connection } = live;
  const codexThreadId = session.codexThreadId;
  if (codexThreadId === null) {
    sendError(
      id,
      BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
      `No provider thread identity for thread "${params.threadId}"`,
    );
    return;
  }

  const input: PromptInput[] = params.input;
  const decoded = decodeCodexOptions(params.options);

  const prepared = session.translator.prepareTurnStart({
    clientRequestId: params.clientRequestId,
    providerThreadId: codexThreadId,
  });

  try {
    let startedCodexTurnId: string | null = null;
    if (isStandaloneBuiltinCompactCommand(input)) {
      await connection.request({
        method: "thread/compact/start",
        params: { threadId: codexThreadId },
        resultSchema: ignoredChildResultSchema,
        timeoutMs: CHILD_REQUEST_TIMEOUT_MS,
      });
    } else {
      const permissionSettings = toCodexPermissionSettings({
        additionalWorkspaceWriteRoots: decoded.additionalWorkspaceWriteRoots,
        gitWritableRoots: session.translator.getThreadGitWritableRoots(
          params.threadId,
        ),
        options: decoded.sessionOptions,
      });
      const collaborationMode = collaborationModeForTurn(
        session.collaboration,
        params.options,
      );
      if (session.mcpRetryPending && Date.now() >= session.nextMcpReloadAt) {
        // Codex keeps a failed MCP server down for the thread. Reloading makes
        // this turn retry it, so a sign-in or config fix takes effect. A server
        // that is gone after the reload reports nothing, so retries stop.
        session.mcpRetryPending = false;
        session.nextMcpReloadAt = Date.now() + MCP_RELOAD_INTERVAL_MS;
        await connection
          .request({
            method: "config/mcpServer/reload",
            params: undefined,
            resultSchema: ignoredChildResultSchema,
            timeoutMs: MANAGED_REQUIREMENTS_TIMEOUT_MS,
          })
          .catch(() => {
            session.mcpRetryPending = true;
          });
      }
      // A failed turn/start may still have switched the mode.
      if (collaborationMode) session.collaboration.mode = null;
      const result = await connection.request({
        method: "turn/start",
        params: {
          threadId: codexThreadId,
          input: toCodexUserInput(
            collaborationMode?.mode === "plan"
              ? removeCommandMentionsFromPromptInput(input, PLAN_COMMAND)
              : input,
          ),
          approvalPolicy: permissionSettings.approvalPolicy,
          approvalsReviewer: permissionSettings.approvalsReviewer,
          sandboxPolicy: permissionSettings.sandboxPolicy,
          model: decoded.sessionOptions.model ?? undefined,
          serviceTier: toCodexServiceTier(decoded.sessionOptions.serviceTier),
          ...(collaborationMode ? { collaborationMode } : {}),
        },
        resultSchema: turnStartResultSchema,
        timeoutMs: CHILD_REQUEST_TIMEOUT_MS,
      });
      if (collaborationMode) {
        session.collaboration.mode = collaborationMode.mode;
      }
      startedCodexTurnId = result.turn?.id ?? null;
    }
    sendResult(id, { threadId: params.threadId });
    if (startedCodexTurnId === null) {
      scheduleZeroWorkTurnSettlement({
        clientRequestId: params.clientRequestId,
        prepared,
        session,
      });
    }
  } catch (error) {
    prepared?.rollback();
    sendError(
      id,
      BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
      error instanceof Error ? error.message : String(error),
    );
  }
}

async function handleTurnSteer(
  id: string | number,
  params: TurnSteerParamsShape,
): Promise<void> {
  const session = sessionsByRoomThreadId.get(params.threadId);
  if (
    !session ||
    session.closing ||
    session.connection === null ||
    session.connection.exited ||
    session.codexThreadId === null
  ) {
    sendError(
      id,
      BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
      `No active codex session for thread "${params.threadId}"`,
    );
    return;
  }
  // A message to a turn already in Plan mode joins it; another can't switch.
  if (
    params.options.promptMode === "plan" &&
    session.collaboration.mode !== "plan"
  ) {
    sendError(id, BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR, CODEX_PLAN_STEER_ERROR);
    return;
  }
  try {
    await session.connection.request({
      method: "turn/steer",
      params: {
        threadId: session.codexThreadId,
        expectedTurnId: params.expectedTurnId,
        input: toCodexUserInput(params.input),
      },
      resultSchema: ignoredChildResultSchema,
      timeoutMs: CHILD_REQUEST_TIMEOUT_MS,
    });
    sendThreadDeltas(session, [
      {
        kind: "input.accepted",
        clientRequestId: params.clientRequestId,
        providerTurnId: params.expectedTurnId,
      },
    ]);
    sendResult(id, { threadId: params.threadId });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (CODEX_NON_STEERABLE_TURN_ERROR_PATTERN.test(message)) {
      // Codex refuses steers while a compact/review turn runs. Wait for that
      // turn to finish cleanly, then return staleTurn so host-daemon starts
      // this message as the next turn instead of failing it.
      const stop = session.stopRequested.signal;
      const settled = await waitForCodexTurnSettlement(
        session,
        params.expectedTurnId,
        NON_STEERABLE_SETTLEMENT_TIMEOUT_MS,
        stop,
      );
      if (settled && !stop.aborted && !session.closing) {
        sendError(id, BRIDGE_JSON_RPC_ERRORS.NO_ACTIVE_TURN, message, {
          recovery: { kind: "staleTurn", message, retryable: false },
        });
        return;
      }
      rejectWithCodexError(id, error);
      return;
    }
    if (!CODEX_NO_ACTIVE_TURN_ERROR_PATTERN.test(message)) {
      rejectWithCodexError(id, error);
      return;
    }
    // Codex already ended the turn Cloudroom still shows open (#986). It
    // refuses steers before its end-of-turn steps send turn/completed, so wait
    // as long as Stop does for that, then end the turn as failed. The
    // stale-turn reply starts this input as a new turn; the ended turn's work
    // is not replayed. A Stop meanwhile ends it as interrupted and starts
    // nothing, like a resume retry (#104).
    const providerTurnId = params.expectedTurnId;
    const stop = session.stopRequested.signal;
    const settled = await waitForCodexTurnSettlement(
      session,
      providerTurnId,
      INTERRUPT_SETTLEMENT_TIMEOUT_MS,
      stop,
    );
    if (!settled && !session.closing) {
      const ended = "Codex ended this turn without reporting its result";
      sendThreadDeltas(
        session,
        stop.aborted
          ? [{ kind: "turn.boundary", providerTurnId, status: "interrupted" }]
          : [
              {
                kind: "provider.error",
                message: ended,
                detail:
                  "Its work may be incomplete. New messages start a new turn.",
                willRetry: false,
                providerTurnId,
              },
              {
                kind: "turn.boundary",
                providerTurnId,
                status: "failed",
                error: { message: ended },
              },
            ],
      );
    }
    if (stop.aborted) {
      rejectWithCodexError(id, error);
      return;
    }
    sendError(id, BRIDGE_JSON_RPC_ERRORS.NO_ACTIVE_TURN, message, {
      recovery: { kind: "staleTurn", message, retryable: false },
    });
  }
}

async function handleThreadStop(
  id: string | number,
  params: ThreadStopParamsShape,
): Promise<void> {
  const session = sessionsByRoomThreadId.get(params.threadId);

  if (params.intent === "release") {
    if (session) {
      await releaseSession(session);
    }
    sendResult(id, { ok: true });
    return;
  }

  if (
    !session ||
    session.closing ||
    session.connection === null ||
    session.connection.exited ||
    session.codexThreadId === null ||
    params.activeTurnId === null
  ) {
    sendResult(id, { ok: true });
    return;
  }

  try {
    await pauseActiveGoal(session.connection, session.codexThreadId);
    await session.connection.request({
      method: "turn/interrupt",
      params: {
        threadId: session.codexThreadId,
        turnId: params.activeTurnId,
      },
      resultSchema: ignoredChildResultSchema,
      timeoutMs: CHILD_REQUEST_TIMEOUT_MS,
    });
  } catch (error) {
    sendError(
      id,
      BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
      error instanceof Error ? error.message : String(error),
    );
    return;
  }
  const settled = await waitForCodexTurnSettlement(
    session,
    params.activeTurnId,
    INTERRUPT_SETTLEMENT_TIMEOUT_MS,
  );
  if (!settled) {
    sendThreadDeltas(session, [
      {
        kind: "turn.boundary",
        providerTurnId: params.activeTurnId,
        status: "interrupted",
      },
    ]);
  }
  const openSubAgents = session.translator.clearExitedChildThreadState({
    providerThreadId: session.codexThreadId,
  });
  sendThreadDeltas(session, openSubAgents);
  // Codex stays up for the next turn once nothing of this thread still runs.
  // Sub-agents only end with Codex itself.
  if (params.keepSession === true && settled && openSubAgents.length === 0) {
    // The cleanup ends every command: record them as stopped before this
    // result, so the server's settle finds them closed and their late exits
    // can't close them again as failed.
    endShownExecs(session, "stopped", "Stop ended the command.");
    if (
      await endBackgroundTerminals(session.connection, session.codexThreadId)
    ) {
      session.stopRequested = new AbortController();
      sendResult(id, { ok: true, sessionKept: true });
      return;
    }
  }
  await releaseSession(session);
  sendResult(id, { ok: true });
}

/**
 * Ends the commands a stopped turn left running in the background. False when
 * Codex can't (an older CLI), so the caller ends Codex instead.
 */
async function endBackgroundTerminals(
  connection: CodexAppServerConnection,
  codexThreadId: string,
): Promise<boolean> {
  try {
    await connection.request({
      method: "thread/backgroundTerminals/clean",
      params: { threadId: codexThreadId },
      resultSchema: ignoredChildResultSchema,
      timeoutMs: INTERRUPT_SETTLEMENT_TIMEOUT_MS,
    });
    return true;
  } catch {
    return false;
  }
}

const goalClearResultSchema = z.object({ cleared: z.boolean() }).passthrough();
const goalGetResultSchema = z
  .object({ goal: z.object({ status: z.string() }).passthrough().nullable() })
  .passthrough();
const carriedGoalResultSchema = z
  .object({
    goal: z
      .object({
        status: z.string(),
        objective: z.string(),
        tokenBudget: z.number().nullish(),
        tokensUsed: z.number(),
      })
      .passthrough()
      .nullable(),
  })
  .passthrough();

/** User goal changes carry `origin: "user"` so Codex treats them as the user's instruction. */
async function handleThreadGoal(
  request: Extract<
    CodexBridgeCommand,
    { method: "thread/goal/clear" | "thread/goal/set" }
  > & { id: string | number },
): Promise<void> {
  const { threadId, providerThreadId } = request.params;
  try {
    const result = await withChildForThread(threadId, (connection) =>
      request.method === "thread/goal/clear"
        ? connection.request({
            method: "thread/goal/clear",
            params: { threadId: providerThreadId, origin: "user" },
            resultSchema: goalClearResultSchema,
            timeoutMs: CHILD_REQUEST_TIMEOUT_MS,
          })
        : connection
            .request({
              method: "thread/goal/set",
              params: {
                threadId: providerThreadId,
                origin: "user",
                ...(request.params.status
                  ? { status: request.params.status }
                  : {}),
                ...(request.params.objective
                  ? { objective: request.params.objective }
                  : {}),
              },
              resultSchema: ignoredChildResultSchema,
              timeoutMs: CHILD_REQUEST_TIMEOUT_MS,
            })
            .then(() => ({})),
    );
    sendResult(
      request.id,
      "cleared" in result ? { cleared: result.cleared } : {},
    );
  } catch (error) {
    rejectWithCodexError(request.id, error);
  }
}

/** Codex's own UI pauses an active Goal before Stop; otherwise the Goal starts its next turn at once. */
async function pauseActiveGoal(
  connection: CodexAppServerConnection,
  codexThreadId: string,
): Promise<void> {
  try {
    const { goal } = await connection.request({
      method: "thread/goal/get",
      params: { threadId: codexThreadId },
      resultSchema: goalGetResultSchema,
      timeoutMs: CHILD_REQUEST_TIMEOUT_MS,
    });
    if (goal?.status !== "active") return;
    await connection.request({
      method: "thread/goal/set",
      params: { threadId: codexThreadId, status: "paused", origin: "user" },
      resultSchema: ignoredChildResultSchema,
      timeoutMs: CHILD_REQUEST_TIMEOUT_MS,
    });
  } catch (error) {
    process.stderr.write(
      `could not pause the Goal before Stop: ${String(error)}\n`,
    );
  }
}

/**
 * Codex keeps a Goal per native thread, and a message edit forks a new one
 * (#857). Never active, or it would start a Goal turn at once. Codex cannot
 * set the usage counters, so the budget becomes what was left (at least 1,
 * Codex's minimum). Resolves true when the replaced session has no Goal.
 */
async function carryGoalIntoEdit(
  connection: CodexAppServerConnection,
  replacedCodexThreadId: string,
  codexThreadId: string,
): Promise<boolean> {
  try {
    const { goal } = await connection.request({
      method: "thread/goal/get",
      params: { threadId: replacedCodexThreadId },
      resultSchema: carriedGoalResultSchema,
      timeoutMs: CHILD_REQUEST_TIMEOUT_MS,
    });
    if (goal === null) return true;
    await connection.request({
      method: "thread/goal/set",
      params: {
        threadId: codexThreadId,
        objective: goal.objective,
        status: goal.status === "active" ? "paused" : goal.status,
        tokenBudget:
          goal.tokenBudget == null
            ? null
            : Math.max(1, goal.tokenBudget - goal.tokensUsed),
        origin: "user",
      },
      resultSchema: ignoredChildResultSchema,
      timeoutMs: CHILD_REQUEST_TIMEOUT_MS,
    });
  } catch (error) {
    process.stderr.write(
      `could not carry the Goal into the edit: ${String(error)}\n`,
    );
  }
  return false;
}

/** Resolves false on timeout, or at once when `signal` aborts. */
function waitForCodexTurnSettlement(
  session: CodexBridgeSession,
  codexTurnId: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  if (!session.openCodexTurnIds.has(codexTurnId)) {
    return Promise.resolve(true);
  }
  if (signal?.aborted) {
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    const giveUp = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", giveUp);
      const waiters = session.turnSettledWaiters.get(codexTurnId);
      if (waiters !== undefined) {
        session.turnSettledWaiters.set(
          codexTurnId,
          waiters.filter((waiter) => waiter !== onSettled),
        );
      }
      resolve(false);
    };
    const timer = setTimeout(giveUp, timeoutMs);
    timer.unref?.();
    signal?.addEventListener("abort", giveUp, { once: true });
    const onSettled = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", giveUp);
      resolve(true);
    };
    const waiters = session.turnSettledWaiters.get(codexTurnId) ?? [];
    waiters.push(onSettled);
    session.turnSettledWaiters.set(codexTurnId, waiters);
  });
}

interface ThreadRefParamsShape {
  threadId: string;
  providerThreadId: string;
}

async function handleThreadMaintenance(
  id: string | number,
  params: ThreadRefParamsShape,
  request: { method: string; params: Record<string, unknown> },
  options?: {
    releaseAfter?: boolean;
    alreadyInRequestedState?: RegExp;
  },
): Promise<void> {
  const settle = async (): Promise<void> => {
    if (options?.releaseAfter) {
      const session = sessionsByRoomThreadId.get(params.threadId);
      if (session) {
        await releaseSession(session);
      }
    }
    sendResult(id, { ok: true });
  };
  try {
    await withChildForThread(params.threadId, (connection) =>
      sendMaintenanceRequestWithRetries(connection, request),
    );
    await settle();
  } catch (error) {
    if (
      error instanceof Error &&
      options?.alreadyInRequestedState?.test(error.message) === true
    ) {
      await settle();
      return;
    }
    rejectWithCodexError(id, error);
  }
}

function rejectWithCodexError(id: string | number, error: unknown): void {
  const message = describeCodexLaunchError(error);
  const recovery = archivedSessionHint(message);
  if (recovery !== null) {
    sendError(id, BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR, message, { recovery });
    return;
  }
  sendError(id, BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR, message);
}

async function sendMaintenanceRequestWithRetries(
  connection: CodexAppServerConnection,
  request: { method: string; params: Record<string, unknown> },
): Promise<void> {
  const sendOnce = (method = request.method): Promise<unknown> =>
    connection.request({
      method,
      params: request.params,
      resultSchema: ignoredChildResultSchema,
      timeoutMs: CHILD_REQUEST_TIMEOUT_MS,
    });
  if (request.method === "thread/unarchive") {
    const threadId = String(request.params.threadId);
    try {
      await sendOnce();
    } catch (error) {
      // Codex refused this thread as archived, yet finds no archived rollout:
      // its state DB still marks the active rollout archived, so even
      // `codex unarchive` fails (#1808). Archiving it first puts both in step.
      if (
        !codexArchivedRefusals.has(threadId) ||
        !(error instanceof Error) ||
        !CODEX_NOT_ARCHIVED_ERROR_PATTERN.test(error.message)
      ) {
        throw error;
      }
      await sendOnce("thread/archive");
      await sendOnce();
    }
    codexArchivedRefusals.delete(threadId);
    return;
  }
  if (request.method !== "thread/name/set") {
    await sendOnce();
    return;
  }
  await retryOnCodexError(
    sendOnce,
    CODEX_EMPTY_ROLLOUT_RENAME_ERROR_PATTERN,
    CODEX_RENAME_RETRY_DELAYS_MS,
    (delayMs) => `codex rollout is not ready; retrying rename in ${delayMs}ms.`,
  );
}

async function handleSkillsConfigure(
  id: string | number,
  params: z.infer<typeof skillsConfigureParamsSchema>,
): Promise<void> {
  configuredSkillExtraRoots = params.roots.map((root) => root.path);
  try {
    for (const session of sessionsByRoomThreadId.values()) {
      if (
        session.closing ||
        session.connection === null ||
        session.connection.exited
      ) {
        continue;
      }
      await session.connection.request({
        method: "skills/extraRoots/set",
        params: { extraRoots: configuredSkillExtraRoots },
        resultSchema: ignoredChildResultSchema,
        timeoutMs: CHILD_REQUEST_TIMEOUT_MS,
      });
    }
    sendResult(id, { ok: true });
  } catch (error) {
    sendError(
      id,
      BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
      error instanceof Error ? error.message : String(error),
    );
  }
}

async function handleRequest(
  request: CodexBridgeCommand & { id: string | number },
): Promise<void> {
  switch (request.method) {
    case "initialize":
      handleInitialize(request.id);
      break;
    case "model/list":
      await handleModelList(request.id, request.params.env);
      break;
    case "provider/health":
      sendResult(request.id, await getCodexProviderHealth());
      break;
    case "provider/usage":
      sendResult(request.id, await getCodexProviderUsage());
      break;
    case "provider/installation/status":
      sendResult(
        request.id,
        await getCodexProviderInstallationStatus(request.params.requirement),
      );
      break;
    case "provider/installation/run":
      sendResult(
        request.id,
        await getCodexProviderInstallationRun(request.params.action),
      );
      break;
    case "thread/start":
      await handleThreadConstruction(request.id, request.params, {
        kind: "start",
        ...(request.params.replacesProviderThreadId !== undefined
          ? {
              replacesProviderThreadId: request.params.replacesProviderThreadId,
            }
          : {}),
      });
      break;
    case "thread/resume":
      await handleThreadConstruction(request.id, request.params, {
        kind: "resume",
        providerThreadId: request.params.providerThreadId,
      });
      break;
    case "thread/fork":
      await handleThreadConstruction(request.id, request.params, {
        kind: "fork",
        sourceProviderThreadId: request.params.sourceProviderThreadId,
        ...(request.params.sourceProviderCheckpointId !== undefined
          ? {
              sourceProviderCheckpointId:
                request.params.sourceProviderCheckpointId,
            }
          : {}),
        ...(request.params.replacesProviderThreadId !== undefined
          ? {
              replacesProviderThreadId: request.params.replacesProviderThreadId,
            }
          : {}),
      });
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
      await handleThreadMaintenance(
        request.id,
        request.params,
        {
          method: "thread/archive",
          params: { threadId: request.params.providerThreadId },
        },
        { releaseAfter: true },
      );
      break;
    case "thread/name/set":
      await handleThreadMaintenance(request.id, request.params, {
        method: "thread/name/set",
        params: {
          threadId: request.params.providerThreadId,
          name: request.params.title,
        },
      });
      break;
    case "thread/archive":
      await handleThreadMaintenance(
        request.id,
        request.params,
        {
          method: "thread/archive",
          params: { threadId: request.params.providerThreadId },
        },
        {
          releaseAfter: true,
          alreadyInRequestedState: CODEX_ALREADY_ARCHIVED_ERROR_PATTERN,
        },
      );
      break;
    case "thread/unarchive":
      await handleThreadMaintenance(
        request.id,
        request.params,
        {
          method: "thread/unarchive",
          params: { threadId: request.params.providerThreadId },
        },
        { alreadyInRequestedState: CODEX_NOT_ARCHIVED_ERROR_PATTERN },
      );
      break;
    case "thread/goal/clear":
    case "thread/goal/set":
      await handleThreadGoal(request);
      break;
    case "skills/configure":
      await handleSkillsConfigure(request.id, request.params);
      break;
  }
}

// Runtime notification (no id): a Stop or Archive waits for this thread.
// Mirrors THREAD_STOP_REQUESTED_METHOD in @cloudroom/agent-runtime.
const threadStopRequestedNotificationSchema = z.object({
  method: z.literal("thread/stopRequested"),
  params: z.object({ threadId: z.string().min(1) }),
});

function handleParsedMessage(parsed: unknown): void {
  const stopRequested = threadStopRequestedNotificationSchema.safeParse(parsed);
  if (stopRequested.success) {
    const { threadId } = stopRequested.data.params;
    sessionsByRoomThreadId.get(threadId)?.stopRequested.abort();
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

  const decoded = decodeCodexBridgeJsonRpcRequest(parsed);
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
  runBridgeRequest({ request: decoded.request, handleRequest, sendError });
}

export const handleLine = createBridgeLineHandler({ handleParsedMessage });

// Also the app-servers a release, a failed start or a model list still stops.
function killAllChildren(): Promise<void> {
  for (const session of sessionsByRoomThreadId.values()) {
    session.closing = true;
    session.connection = null;
  }
  sessionsByRoomThreadId.clear();
  return killAllCodexAppServers();
}

// Exits once every app-server is gone, so its SIGKILL fallback still runs (#607).
let stoppingAll: Promise<void> | null = null;
function exitAfterChildren(): void {
  stoppingAll ??= killAllChildren();
  void stoppingAll.finally(() => process.exit(0));
}

/** @internal Test cleanup for bridge tests that create a persistent child. */
export const experimental_killAllChildrenForTests = killAllChildren;

export const experimental_providerBridge = experimental_defineProviderBridge({
  handleLine,
  start: (context) => {
    bridgeTempDir = context.tempDir;
  },
  onClose: exitAfterChildren,
  onSigterm: exitAfterChildren,
  onSigint: exitAfterChildren,
});
