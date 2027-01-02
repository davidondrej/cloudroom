import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { open, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { prepareCodexGuard } from "@cloudroom/plugin-sdk/internal/command-guard";
import {
  BRIDGE_JSON_RPC_ERRORS,
  BRIDGE_NOTIFICATION_METHODS,
  experimental_compareVersions as compareVersions,
  experimental_findCliExecutable as findCliExecutable,
  experimental_isProviderBridgeRecording as isProviderBridgeRecording,
  experimental_readProcessLimitCounters as readProcessLimitCounters,
  experimental_versionFrom as versionFrom,
  isRecord,
  THREAD_DELTA_NOTIFICATION_METHOD,
  type BridgeExecutionOptions,
  type DynamicTool,
  type ProviderPostInitializeRequest,
} from "@cloudroom/plugin-sdk/provider-bridge";
import { z } from "zod";
import { resolveCodexHome } from "../codex-home.js";
import type { ThreadResumeParams } from "../generated/codex-app-server/schema/v2/ThreadResumeParams.js";
import { prepareSessionWorkspaceConfig } from "../git-root-staging.js";
import { resolveRealDirectory } from "../git-writable-roots.js";
import {
  codexManagedPolicyError,
  codexProjectSettingsError,
  codexProjectTrustArgs,
  disableMcpServersOutside,
  keepShellEnvironmentSetKeys,
  resolveCodexInstructionOverrides,
  shareThreadIdentityWithMcpServers,
  toCodexDynamicTools,
  toCodexServiceTier,
  usesPrivateDataDenyProfile,
  type CodexSessionOptions,
  type RoomThreadForkParams,
  type RoomThreadStartParams,
} from "../session-params.js";
import { createCodexEventTranslator } from "../translator.js";
import {
  connectPooledAppServer,
  createCodexAppServerConnection,
  type CodexAppServerConnection,
  type CodexAppServerExitInfo,
  type CodexAppServerRequestResponder,
} from "./app-server-connection.js";
import { endShownExecs } from "./background-commands.js";
import {
  onChildExit,
  onChildNotification,
  onChildRequest,
} from "./child-events.js";
import {
  ACTIVE_WRITER_RE,
  ACTIVE_WRITER_RETRY_DELAYS_MS,
  APP_SERVER_COMMAND_ENV,
  buildAppServerEnv,
  CHILD_REQUEST_TIMEOUT_MS,
  CLOUDROOM_ACCESS_TOKEN_ENV,
  computeConstructionSignature,
  decodeCodexOptions,
  ignoredResultSchema,
  OPTIONAL_CHECK_TIMEOUT_MS,
  OPTIONAL_POST_INIT_WAIT_MS,
  resolveAppServerLaunch,
  retryOnCodexError,
  signInCloudroomAccount,
  stripLegacyBridgeIdPrefix,
  THREAD_CREATION_BUDGET_MS,
} from "./error-classification.js";
import {
  codexLinuxSandboxError,
  codexLinuxThreadStartError,
} from "./linux-sandbox.js";
import { configureSessionMcpCapabilities } from "./mcp-reporting.js";
import {
  announceSessionIdentity,
  createSession,
  getLiveSession,
  sendThreadDeltas,
  type CodexBridgeSession,
  type CodexBridgeState,
} from "./session-state.js";

type RoomThreadResumeParams = ThreadResumeParams & {
  excludeTurns: boolean;
  runtimeWorkspaceRoots: string[];
};

// Product contract: Codex derives its user agent from clientInfo.name ("bb").
const CODEX_INITIALIZE_PARAMS = {
  clientInfo: { name: "bb", version: "1.0.0", title: null },
  capabilities: { experimentalApi: true },
};

// Codex 0.136+ supports collaborationMode with null developer_instructions (#3077).
export const MIN_VERSION_FOR_PLAN_MODE = "0.136.0";

const BUILTIN_ROOM_TOOL_NAMES = new Set(["update_environment_directory"]);

const threadIdentityResultSchema = z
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

const rolloutSessionMetaSchema = z.object({
  type: z.literal("session_meta"),
  payload: z.object({
    dynamic_tools: z.array(z.object({ name: z.string() })).nullish(),
  }),
});

const configReadResultSchema = z
  .object({
    config: z
      .object({
        model: z.string().nullish().catch(null),
        features: z.object({ hooks: z.boolean().optional() }).nullish(),
        project_root_markers: z.array(z.string()).nullish().catch(null),
        project_doc_fallback_filenames: z
          .array(z.string())
          .nullish()
          .catch(null),
        project_doc_max_bytes: z.number().int().min(0).nullish().catch(null),
        projects: z
          .record(
            z.string(),
            z.object({ trust_level: z.string().nullish() }).nullish(),
          )
          .nullish()
          .catch(null),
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
    layers: z
      .array(
        z.object({
          name: z.object({ type: z.string() }),
          disabledReason: z.string().nullish(),
        }),
      )
      .nullish()
      .catch(null),
  })
  .passthrough();

const configRequirementsResultSchema = z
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

const carriedGoalSchema = z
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

export type SessionConstructionRequest =
  | { kind: "start"; replacesProviderThreadId?: string }
  | { kind: "resume"; providerThreadId: string }
  | {
      kind: "fork";
      sourceProviderThreadId: string;
      sourceProviderCheckpointId?: string;
      replacesProviderThreadId?: string;
    };

export interface ConstructSessionArgs {
  threadId: string;
  cwd: string;
  options: BridgeExecutionOptions;
  instructionMode: "append" | "replace";
  dynamicTools?: DynamicTool[];
  request: SessionConstructionRequest;
  needsProjectDocs?: boolean;
}

export interface ConstructedSession {
  session: CodexBridgeSession;
  codexThreadId: string;
}

const POOL_LEAVE_TIMEOUT_MS = 2_000;

export class CodexSessionReleasedError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "CodexSessionReleasedError";
  }
}

/** The host's shared app-server, only for chats whose own one would start the same way. Null: start an own one. */
async function joinPooledAppServer(
  state: CodexBridgeState,
  threadEnv: Readonly<Record<string, string>> | undefined,
): Promise<ChildProcess | null> {
  const { ROOM_CODEX_POOL_URL: url, ROOM_CODEX_POOL_TOKEN: token } =
    process.env;
  if (
    !url ||
    !token ||
    process.env[APP_SERVER_COMMAND_ENV] ||
    isProviderBridgeRecording()
  )
    return null;
  const launch = resolveAppServerLaunch();
  const env = buildAppServerEnv();
  const authFile = join(
    resolveCodexHome(env.HOME || homedir(), env),
    "auth.json",
  );
  const sameStart = [
    launch,
    await stat(launch.command)
      .then((file) => file.mtimeMs)
      .catch(() => 0),
    threadEnv?.[CLOUDROOM_ACCESS_TOKEN_ENV] ??
      (await readFile(authFile, "utf8").catch(() => null)),
    threadEnv?.ROOM_SERVER_URL,
    Object.entries(env).sort(),
    state.configuredSkillExtraRoots ?? [],
  ];
  const key = createHash("sha256").update(JSON.stringify(sameStart));
  return connectPooledAppServer(`${url}/${key.digest("hex")}`, token);
}

export function spawnChildConnection(callbacks: {
  recordThreadId: string | null;
  pooledChild?: ChildProcess | null;
  onNotification: (method: string, params: unknown) => void;
  onRequest: (
    method: string,
    params: unknown,
    responder: CodexAppServerRequestResponder,
  ) => void;
  onExit: (info: CodexAppServerExitInfo) => void;
  threadEnv?: Readonly<Record<string, string>> | undefined;
  /** Appended to the launch args, e.g. the project trust flags. */
  extraArgs?: readonly string[];
}): CodexAppServerConnection {
  const { threadEnv, extraArgs = [], ...connectionCallbacks } = callbacks;
  const launch = resolveAppServerLaunch();
  // Propagate thread identity tags so Stop and stale-writer cleanup find orphaned Codex processes (#607, #1717).
  const identityTags: Record<string, string> = {};
  for (const key of ["ROOM_THREAD_ID", "ROOM_SERVER_URL"]) {
    const val = threadEnv?.[key];
    if (val !== undefined) identityTags[key] = val;
  }
  return createCodexAppServerConnection({
    command: launch.command,
    args: [...launch.args, ...extraArgs],
    cwd: process.cwd(),
    env: { ...buildAppServerEnv(), ...identityTags },
    ...connectionCallbacks,
  });
}

/** Initialize a child app-server and sequentially run post-init requests (#1816). */
export async function initializeChild(
  state: CodexBridgeState,
  connection: CodexAppServerConnection,
  postInitRequests?: readonly ProviderPostInitializeRequest[],
  onLateSeed?: () => void,
): Promise<string | null> {
  const initReply = await connection.request({
    method: "initialize",
    params: CODEX_INITIALIZE_PARAMS,
    resultSchema: ignoredResultSchema,
    timeoutMs: CHILD_REQUEST_TIMEOUT_MS,
  });

  for (const item of postInitRequests ?? []) {
    let arrivedLate = false;
    const pending = connection
      .request({
        method: item.plan.method,
        ...("params" in item.plan && item.plan.params !== undefined
          ? { params: item.plan.params }
          : {}),
        resultSchema: ignoredResultSchema,
        timeoutMs: CHILD_REQUEST_TIMEOUT_MS,
      })
      .then((result) => {
        item.onResult(result);
        if (arrivedLate) onLateSeed?.();
      });

    if (item.required) {
      await pending;
      continue;
    }

    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      pending.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, OPTIONAL_POST_INIT_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
    arrivedLate = true;
  }

  if (state.configuredSkillExtraRoots !== null) {
    await connection.request({
      method: "skills/extraRoots/set",
      params: { extraRoots: state.configuredSkillExtraRoots },
      resultSchema: ignoredResultSchema,
      timeoutMs: CHILD_REQUEST_TIMEOUT_MS,
    });
  }

  return isRecord(initReply) && typeof initReply.userAgent === "string"
    ? versionFrom(initReply.userAgent)
    : null;
}

/** Read rollout session_meta to detect plugin tools absent from a resumed/forked thread (#2097). */
async function detectMissingDynamicTools(
  rolloutPath: string | null | undefined,
  dynamicTools: readonly DynamicTool[] | undefined,
): Promise<string[]> {
  const desired = (dynamicTools ?? [])
    .map((t) => t.name)
    .filter((name) => !BUILTIN_ROOM_TOOL_NAMES.has(name));
  if (!rolloutPath || desired.length === 0) return [];

  try {
    const handle = await open(rolloutPath, "r");
    try {
      const { buffer, bytesRead } = await handle.read({
        buffer: Buffer.alloc(1024 * 1024),
        position: 0,
      });
      const headLine = buffer.toString("utf8", 0, bytesRead).split("\n", 1)[0];
      const parsed = rolloutSessionMetaSchema.safeParse(
        JSON.parse(headLine ?? ""),
      );
      if (!parsed.success) return [];
      const kept = new Set(
        (parsed.data.payload.dynamic_tools ?? []).map((t) => t.name),
      );
      return desired.filter((name) => !kept.has(name));
    } finally {
      await handle.close();
    }
  } catch {
    return [];
  }
}

/** Copy an existing Goal into an edit's replacement thread without auto-starting it (#857). */
async function carryGoalIntoReplacement(
  connection: CodexAppServerConnection,
  replacedCodexThreadId: string,
  targetCodexThreadId: string,
): Promise<boolean> {
  try {
    const { goal } = await connection.request({
      method: "thread/goal/get",
      params: { threadId: replacedCodexThreadId },
      resultSchema: carriedGoalSchema,
      timeoutMs: CHILD_REQUEST_TIMEOUT_MS,
    });
    if (goal === null) return true;

    await connection.request({
      method: "thread/goal/set",
      params: {
        threadId: targetCodexThreadId,
        objective: goal.objective,
        status: goal.status === "active" ? "paused" : goal.status,
        tokenBudget:
          goal.tokenBudget == null
            ? null
            : Math.max(1, goal.tokenBudget - goal.tokensUsed),
        origin: "user",
      },
      resultSchema: ignoredResultSchema,
      timeoutMs: CHILD_REQUEST_TIMEOUT_MS,
    });
  } catch (err) {
    process.stderr.write(
      `could not carry the Goal into the edit: ${String(err)}\n`,
    );
  }
  return false;
}

async function readAndValidateCodexSettings(
  connection: CodexAppServerConnection,
  args: ConstructSessionArgs,
  sessionOptions: CodexSessionOptions,
): Promise<{
  commandGuardEnabled: boolean;
  configData: z.infer<typeof configReadResultSchema>["config"];
  cwd: string;
}> {
  const commandGuardEnabled =
    args.options.providerOptions?.commandGuardEnabled !== false;
  const workspace = sessionOptions.permissionScope === "workspace";
  // Codex uses cwd as a writable root and refuses symlinks in it. Keep both spellings untrusted.
  // On Windows, native realpath can turn a mapped drive into a UNC path.
  const cwd =
    workspace && process.platform !== "win32"
      ? (resolveRealDirectory(args.cwd) ?? args.cwd)
      : args.cwd;
  const readResult = await connection
    .request({
      method: "config/read",
      params: { cwd, includeLayers: workspace },
      resultSchema: configReadResultSchema,
      timeoutMs: CHILD_REQUEST_TIMEOUT_MS,
    })
    .catch((err: unknown) => {
      if (commandGuardEnabled || workspace) throw err;
      return null;
    });

  if (workspace) {
    for (const dir of new Set([args.cwd, cwd])) {
      const settingsError = codexProjectSettingsError(dir, readResult);
      if (settingsError !== null) throw new Error(settingsError);
    }
  }

  if (commandGuardEnabled && readResult?.config?.features?.hooks === false) {
    throw new Error(
      "Codex hooks are disabled. Enable them in Codex or disable Cloudroom Command Guard before starting a new session.",
    );
  }

  const managed = await connection
    .request({
      method: "configRequirements/read",
      params: undefined,
      resultSchema: configRequirementsResultSchema,
      timeoutMs: OPTIONAL_CHECK_TIMEOUT_MS,
    })
    .catch(() => null);

  const policyError = codexManagedPolicyError(
    sessionOptions,
    managed?.requirements,
    sessionOptions.model ??
      (args.request.kind === "start"
        ? (readResult?.config?.model ?? null)
        : null),
  );
  if (policyError !== null) throw new Error(policyError);

  if (
    process.platform === "linux" &&
    sessionOptions.permissionScope === "workspace"
  ) {
    const linuxErr = await codexLinuxSandboxError({
      codexCommand: findCliExecutable("codex", process.env) ?? "codex",
      cwd,
      env: buildAppServerEnv(),
      extraArgs: codexProjectTrustArgs(args.cwd, sessionOptions),
    });
    if (linuxErr !== null) throw new Error(linuxErr);
  }

  return { commandGuardEnabled, configData: readResult?.config, cwd };
}

function buildThreadOpenRpc(args: {
  state: CodexBridgeState;
  construct: ConstructSessionArgs;
  sessionOptions: CodexSessionOptions;
  additionalWorkspaceWriteRoots: readonly string[];
  commandGuardEnabled: boolean;
  configData: z.infer<typeof configReadResultSchema>["config"];
}): {
  method: string;
  params: RoomThreadStartParams | RoomThreadResumeParams | RoomThreadForkParams;
  gitWritableRoots: string[];
} {
  const { state, construct, sessionOptions } = args;
  const workspace = prepareSessionWorkspaceConfig({
    additionalWorkspaceWriteRoots: args.additionalWorkspaceWriteRoots,
    cwd: construct.cwd,
    options: sessionOptions,
    threadId: construct.threadId,
  });

  const dynamicTools = toCodexDynamicTools(construct.dynamicTools);
  const instructionOverrides = resolveCodexInstructionOverrides({
    approvalPolicy: workspace.permissionSettings.approvalPolicy,
    instructionMode: construct.instructionMode,
    options: sessionOptions,
  });

  const shared = {
    approvalPolicy: workspace.permissionSettings.approvalPolicy,
    approvalsReviewer: workspace.permissionSettings.approvalsReviewer,
    ...(usesPrivateDataDenyProfile(workspace.config)
      ? {}
      : { sandbox: workspace.permissionSettings.sandbox }),
    cwd: construct.cwd,
    ...instructionOverrides,
    model: sessionOptions.model ?? undefined,
    serviceTier: toCodexServiceTier(sessionOptions.serviceTier),
    config: {
      ...workspace.config,
      ...keepShellEnvironmentSetKeys(
        workspace.config ?? {},
        args.configData?.shell_environment_policy,
      ),
      ...shareThreadIdentityWithMcpServers(
        workspace.config ?? {},
        args.configData?.mcp_servers,
      ),
      ...disableMcpServersOutside(
        sessionOptions.mcpAllow,
        args.configData?.mcp_servers,
      ),
      ...(args.commandGuardEnabled
        ? prepareCodexGuard(state.commandGuardDir())
        : {}),
    },
    ...(dynamicTools && dynamicTools.length > 0 ? { dynamicTools } : {}),
  };

  if (construct.request.kind === "start") {
    return {
      method: "thread/start",
      params: { ...shared, ephemeral: false, experimentalRawEvents: true },
      gitWritableRoots: workspace.gitWritableRoots,
    };
  }

  if (construct.request.kind === "resume") {
    return {
      method: "thread/resume",
      params: {
        threadId: construct.request.providerThreadId,
        excludeTurns: true,
        // Else Codex makes the folders saved in the chat file writable, and that file can come from a Cloud sandbox.
        runtimeWorkspaceRoots: [construct.cwd],
        ...shared,
      },
      gitWritableRoots: workspace.gitWritableRoots,
    };
  }

  return {
    method: "thread/fork",
    params: {
      threadId: construct.request.sourceProviderThreadId,
      excludeTurns: true,
      ...(construct.request.sourceProviderCheckpointId !== undefined
        ? {
            lastTurnId: stripLegacyBridgeIdPrefix(
              construct.request.sourceProviderCheckpointId,
            ),
          }
        : {}),
      ...shared,
    },
    gitWritableRoots: workspace.gitWritableRoots,
  };
}

/** A shared app-server outlives this chat, so end its subagents there and, on release, its own thread too. */
export async function leavePooledThreads(
  session: CodexBridgeSession,
  release: boolean,
): Promise<void> {
  const { codexThreadId, connection } = session;
  if (!connection?.pooled) return;
  const send = (method: string, params: object) =>
    connection
      .request({
        method,
        params,
        resultSchema: ignoredResultSchema,
        timeoutMs: POOL_LEAVE_TIMEOUT_MS,
      })
      .catch(() => undefined);
  const threads = session.translator.delegation.listActiveThreads();
  if (release && codexThreadId !== null)
    threads.push({
      threadId: codexThreadId,
      turnIds: [...session.openCodexTurnIds],
    });
  await Promise.all(
    threads.map(async ({ threadId, turnIds }) => {
      await Promise.all(
        turnIds.map((turnId) => send("turn/interrupt", { threadId, turnId })),
      );
      await send("thread/unsubscribe", { threadId });
    }),
  );
}

export function releaseSession(
  state: CodexBridgeState,
  session: CodexBridgeSession,
): Promise<void> {
  if (session.releasePromise !== null) return session.releasePromise;

  session.closing = true;
  session.stopRequested.abort();
  endShownExecs(
    state,
    session,
    "stopped",
    "Cloudroom ended this Codex session, which stopped the command.",
  );

  const { connection } = session;
  // Before the rows below are closed, which forgets the subagents.
  const left = connection?.pooled ? leavePooledThreads(session, true) : null;

  // Close open subagent rows when their owning app-server terminates (#4194).
  if (session.codexThreadId !== null) {
    sendThreadDeltas(
      state,
      session,
      session.translator.clearExitedChildThreadState({
        providerThreadId: session.codexThreadId,
      }),
    );
  }

  if (state.sessions.get(session.bbThreadId) === session) {
    state.sessions.delete(session.bbThreadId);
  }

  const priorExit = session.previousChildExit;
  session.previousChildExit = null;
  const currentExit =
    left?.then(() => connection?.kill()) ??
    connection?.kill() ??
    Promise.resolve();
  session.connection = null;

  const done =
    priorExit === null
      ? currentExit
      : Promise.all([priorExit, currentExit]).then(() => undefined);
  session.releasePromise = done;
  return done;
}

async function createAndRegisterSession(
  state: CodexBridgeState,
  args: ConstructSessionArgs,
  decoded: ReturnType<typeof decodeCodexOptions>,
): Promise<CodexBridgeSession> {
  const existing = state.sessions.get(args.threadId);
  const serial = state.nextSerial();
  const translator = createCodexEventTranslator({
    additionalWorkspaceWriteRoots: decoded.additionalWorkspaceWriteRoots,
    onDeferredCommandClose(providerTurnId, providerItemId) {
      state.io.sendNotification(THREAD_DELTA_NOTIFICATION_METHOD, {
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

  const session = createSession({
    bbThreadId: args.threadId,
    codexThreadId:
      args.request.kind === "resume" ? args.request.providerThreadId : null,
    serial,
    translator,
    construction: {
      cwd: args.cwd,
      instructionMode: args.instructionMode,
      dynamicTools: args.dynamicTools,
    },
    constructionSignature: computeConstructionSignature(
      args.cwd,
      decoded.sessionOptions,
    ),
    awaitingReplayedUsage: args.request.kind !== "start",
    needsProjectDocs: args.needsProjectDocs ?? args.request.kind === "start",
  });
  state.sessions.set(args.threadId, session);

  if (existing) {
    const priorExit = releaseSession(state, existing);
    session.previousChildExit = priorExit;
    await priorExit;
    if (session.previousChildExit === priorExit) {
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
    announceSessionIdentity(state, session, args.request.providerThreadId);
  }
  sendThreadDeltas(state, session, [{ kind: "session.reset" }]);
  return session;
}

async function finalizeOpenedSession(args: {
  state: CodexBridgeState;
  session: CodexBridgeSession;
  connection: CodexAppServerConnection;
  construct: ConstructSessionArgs;
  codexVersion: string | null;
  openResult: z.infer<typeof threadIdentityResultSchema>;
  gitWritableRoots: string[];
}): Promise<string> {
  const { state, session, connection, construct, codexVersion, openResult } =
    args;
  const codexThreadId = openResult.thread.id;
  session.codexThreadId = codexThreadId;
  session.gitWritableRoots = args.gitWritableRoots;
  session.collaboration = {
    planSupported:
      codexVersion !== null &&
      compareVersions(codexVersion, MIN_VERSION_FOR_PLAN_MODE) >= 0,
    mode:
      openResult.collaborationMode?.mode ??
      (construct.request.kind === "start" ? "default" : null),
    model: openResult.model ?? null,
    effort: openResult.reasoningEffort ?? null,
  };

  if (construct.request.kind !== "start") {
    const missing = await detectMissingDynamicTools(
      openResult.thread.path,
      construct.dynamicTools,
    );
    if (missing.length > 0) {
      const summary = `This Codex thread started without ${missing.join(", ")}, and Codex can't add tools to an existing thread. Start a new thread to use ${missing.length === 1 ? "it" : "them"}.`;
      if (state.recordMissingToolNotice(codexThreadId, summary)) {
        sendThreadDeltas(state, session, [
          { kind: "provider.warning", category: "general", summary },
        ]);
      }
    }
  }

  if (
    construct.request.kind !== "resume" &&
    construct.request.replacesProviderThreadId !== undefined
  ) {
    const cleared = await carryGoalIntoReplacement(
      connection,
      construct.request.replacesProviderThreadId,
      codexThreadId,
    );
    if (cleared) {
      onChildNotification(
        state,
        construct.threadId,
        session.serial,
        "thread/goal/cleared",
        { threadId: codexThreadId },
      );
    }
  }

  announceSessionIdentity(state, session, codexThreadId);
  return codexThreadId;
}

export async function constructThreadSession(
  state: CodexBridgeState,
  args: ConstructSessionArgs,
): Promise<ConstructedSession> {
  const creationDeadline = Date.now() + THREAD_CREATION_BUDGET_MS;
  // Record startup step durations for new-thread timeout diagnostics (#2881).
  const stepTimings: string[] = [];
  let activeStep = "spawn";
  let stepBeganAt = Date.now();
  const markStep = (nextName: string): void => {
    stepTimings.push(
      `${activeStep} ${((Date.now() - stepBeganAt) / 1000).toFixed(1)}s`,
    );
    activeStep = nextName;
    stepBeganAt = Date.now();
  };

  const decoded = decodeCodexOptions(args.options);
  const session = await createAndRegisterSession(state, args, decoded);
  let spawned: CodexAppServerConnection | null = null;

  try {
    const limitsAtStart = readProcessLimitCounters();
    const threadEnv = decoded.sessionOptions.envVars;
    const extraArgs = codexProjectTrustArgs(args.cwd, decoded.sessionOptions);
    const connection = spawnChildConnection({
      recordThreadId: args.threadId,
      // Workspace-scoped threads pass per-cwd `-c projects=...untrusted` flags, so keep a dedicated process.
      pooledChild:
        extraArgs.length > 0
          ? null
          : await joinPooledAppServer(state, threadEnv),
      threadEnv,
      extraArgs,
      onNotification: (method, params) =>
        onChildNotification(
          state,
          args.threadId,
          session.serial,
          method,
          params,
        ),
      onRequest: (method, params, responder) => {
        // While this chat leaves a shared app-server, another chat may be asking.
        if (session.closing && connection.pooled) return;
        onChildRequest(
          state,
          args.threadId,
          session.serial,
          method,
          params,
          responder,
        );
      },
      onExit: (info) =>
        onChildExit(state, args.threadId, session.serial, info, limitsAtStart),
    });
    spawned = connection;
    session.connection = connection;
    if (session.closing) throw new Error("codex session was released");
    markStep("initialize");

    const codexVersion = await initializeChild(
      state,
      connection,
      session.translator.buildPostInitializeRequests(),
      () => {
        if (getLiveSession(state, args.threadId, session.serial) !== session)
          return;
        sendThreadDeltas(
          state,
          session,
          session.translator.takeLateSeedDeltas(),
        );
      },
    );
    markStep("setup");
    configureSessionMcpCapabilities(session, codexVersion);

    await signInCloudroomAccount(connection, decoded.sessionOptions.envVars);
    const { commandGuardEnabled, configData, cwd } =
      await readAndValidateCodexSettings(
        connection,
        args,
        decoded.sessionOptions,
      );
    session.projectDocsSource =
      decoded.sessionOptions.permissionScope === "workspace"
        ? {
            settings: configData,
            dataDir: decoded.sessionOptions.envVars?.ROOM_DATA_DIR,
          }
        : null;
    const openRpc = buildThreadOpenRpc({
      state,
      construct: { ...args, cwd },
      sessionOptions: decoded.sessionOptions,
      additionalWorkspaceWriteRoots: decoded.additionalWorkspaceWriteRoots,
      commandGuardEnabled,
      configData,
    });

    markStep(openRpc.method);
    const openResult = await retryOnCodexError(
      () =>
        connection.request({
          method: openRpc.method,
          params: openRpc.params,
          resultSchema: threadIdentityResultSchema,
          // Keep full creation budget for start/fork on slow machines (#1618).
          timeoutMs:
            args.request.kind === "resume"
              ? CHILD_REQUEST_TIMEOUT_MS
              : Math.max(
                  CHILD_REQUEST_TIMEOUT_MS,
                  creationDeadline - Date.now(),
                ),
        }),
      ACTIVE_WRITER_RE,
      args.request.kind === "resume" ? ACTIVE_WRITER_RETRY_DELAYS_MS : [],
      (waitMs) =>
        `codex thread has another active writer; retrying ${openRpc.method} in ${waitMs}ms.`,
      session.stopRequested.signal,
    ).catch((err: unknown) => {
      const hint =
        err instanceof Error ? codexLinuxThreadStartError(err.message) : null;
      throw hint === null ? err : new Error(hint);
    });

    markStep("finish");
    const codexThreadId = await finalizeOpenedSession({
      state,
      session,
      connection,
      construct: args,
      codexVersion,
      openResult,
      gitWritableRoots: openRpc.gitWritableRoots,
    });
    return { session, codexThreadId };
  } catch (caught) {
    let error: unknown = caught;
    const wasReleased = session.closing;
    if (state.sessions.get(args.threadId) === session) {
      state.sessions.delete(args.threadId);
    }
    session.closing = true;
    if (
      args.request.kind === "start" &&
      error instanceof Error &&
      error.message.startsWith("codex app-server did not answer ")
    ) {
      markStep("");
      error = new Error(
        `${error.message} (startup steps: ${stepTimings.join(", ")})`,
      );
    }
    await spawned?.kill();
    throw wasReleased ? new CodexSessionReleasedError(error) : error;
  }
}

export function registerResumableSession(
  state: CodexBridgeState,
  prior: CodexBridgeSession,
): void {
  if (prior.codexThreadId === null || state.sessions.has(prior.bbThreadId))
    return;
  state.sessions.set(
    prior.bbThreadId,
    createSession({
      bbThreadId: prior.bbThreadId,
      codexThreadId: prior.codexThreadId,
      serial: state.nextSerial(),
      translator: prior.translator,
      construction: prior.construction,
      constructionSignature: prior.constructionSignature,
      awaitingReplayedUsage: true,
      identityAnnounced: prior.identityAnnounced,
      needsProjectDocs: prior.needsProjectDocs,
      projectDocsSource: prior.projectDocsSource,
    }),
  );
}

export async function rebuildThreadSession(
  state: CodexBridgeState,
  session: CodexBridgeSession,
  options: BridgeExecutionOptions,
  reason: string,
): Promise<CodexBridgeSession> {
  if (session.codexThreadId === null) {
    throw new Error(
      "codex session has no provider thread id to restore from its rollout",
    );
  }
  let replacement: ConstructedSession;
  try {
    replacement = await constructThreadSession(state, {
      threadId: session.bbThreadId,
      cwd: session.construction.cwd,
      options,
      instructionMode: session.construction.instructionMode,
      ...(session.construction.dynamicTools !== undefined
        ? { dynamicTools: session.construction.dynamicTools }
        : {}),
      request: { kind: "resume", providerThreadId: session.codexThreadId },
      needsProjectDocs: session.needsProjectDocs,
    });
  } catch (err) {
    if (!(err instanceof CodexSessionReleasedError)) {
      registerResumableSession(state, session);
    }
    throw err;
  }

  state.io.sendNotification(BRIDGE_NOTIFICATION_METHODS.sessionReplaced, {
    threadId: replacement.session.bbThreadId,
    providerThreadId: replacement.codexThreadId,
    reason,
    contextLost: false,
  });
  return replacement.session;
}

export async function withMaintenanceChild<T>(
  state: CodexBridgeState,
  work: (connection: CodexAppServerConnection) => Promise<T>,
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
    await initializeChild(state, connection);
    return await work(connection);
  } finally {
    await connection.kill();
  }
}

export async function withChildForThread<T>(
  state: CodexBridgeState,
  roomThreadId: string,
  work: (connection: CodexAppServerConnection) => Promise<T>,
): Promise<T> {
  const session = state.sessions.get(roomThreadId);
  if (
    session &&
    !session.closing &&
    session.connection !== null &&
    !session.connection.exited
  ) {
    return work(session.connection);
  }
  return withMaintenanceChild(state, work);
}
