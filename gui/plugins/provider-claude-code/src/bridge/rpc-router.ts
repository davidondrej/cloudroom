import {
  BRIDGE_JSON_RPC_ERRORS,
  PROVIDER_BRIDGE_PROTOCOL_VERSION,
  THREAD_DELTA_GRAMMAR_V3,
  decodeBridgeJsonRpcResponse,
  runBridgeRequest,
  type InitializeResult,
} from "@cloudroom/plugin-sdk/provider-bridge";
import { z } from "zod";
import {
  claudeThreadForkParamsSchema,
  claudeThreadResumeParamsSchema,
  claudeThreadStartParamsSchema,
  decodeClaudeCodeJsonRpcRequest,
  type ClaudeCodeJsonRpcRequest,
  type ThreadForkParams,
  type ThreadResumeParams,
  type ThreadStartParams,
  type ThreadStopParams,
} from "./commands.js";
import { listClaudeCodeBridgeModels } from "./model-list.js";
import {
  getClaudeProviderHealth,
  getClaudeProviderInstallationRun,
  getClaudeProviderInstallationStatus,
  getClaudeProviderUsage,
} from "./provider-maintenance.js";
import { logBridgeMessage } from "./sdk-message-helpers.js";
import { buildSessionEnv } from "./session-env.js";
import type {
  BridgeIoChannel,
  CanonicalTurnStartParams,
  CanonicalTurnSteerParams,
  ClaudeCodeThreadStopResult,
} from "./types.js";

const stopRequestedSchema = z.object({
  method: z.literal("thread/stopRequested"),
  params: z.object({
    stop: z.boolean().optional(),
    threadId: z.string().min(1),
  }),
});

export interface BridgeRpcHandlers {
  closeThreadForStop: (threadId: string) => Promise<ClaudeCodeThreadStopResult>;
  dispatchInteractiveResponse: (
    response: NonNullable<ReturnType<typeof decodeBridgeJsonRpcResponse>>,
  ) => boolean;
  handleSkillsConfigure: (
    id: string | number,
    roots: readonly { id: string; path: string }[],
  ) => void;
  handleStopRequested: (params: { stop?: boolean; threadId: string }) => void;
  handleThreadFork: (
    id: string | number,
    params: ThreadForkParams,
  ) => Promise<void>;
  handleThreadResume: (
    id: string | number,
    params: ThreadResumeParams,
  ) => Promise<void>;
  handleThreadStart: (
    id: string | number,
    params: ThreadStartParams,
  ) => Promise<void>;
  handleThreadStop: (
    id: string | number,
    params: ThreadStopParams,
  ) => Promise<void>;
  handleToolCallResponse: (
    response: NonNullable<ReturnType<typeof decodeBridgeJsonRpcResponse>>,
  ) => boolean;
  handleTurnStart: (
    id: string | number,
    params: CanonicalTurnStartParams,
  ) => Promise<void>;
  handleTurnSteer: (
    id: string | number,
    params: CanonicalTurnSteerParams,
  ) => Promise<void>;
  io: BridgeIoChannel;
  toClaudeSessionParams: (
    params: Extract<
      ClaudeCodeJsonRpcRequest,
      { method: "thread/start" }
    >["params"],
  ) => Record<string, unknown>;
}

function buildInitializeResult(): InitializeResult {
  return {
    capabilities: {
      approvalEnforcedBy: "provider",
      fork: "checkpoint",
      grammarVersions: [THREAD_DELTA_GRAMMAR_V3, THREAD_DELTA_GRAMMAR_V3],
      sessionRestore: true,
      skills: { configure: true },
      steerMode: "inject",
      stopsUnopenedTurns: process.platform !== "win32",
      threadArchive: false,
      threadGoalClear: false,
      threadGoalSet: false,
      threadRename: false,
    },
    protocolVersion: PROVIDER_BRIDGE_PROTOCOL_VERSION,
  };
}

function routeMaintenanceOrDiscovery(
  req: ClaudeCodeJsonRpcRequest,
  io: BridgeIoChannel,
): Promise<void> | null {
  switch (req.method) {
    case "initialize":
      io.sendResult(req.id, buildInitializeResult());
      return Promise.resolve();
    case "model/list":
      return listClaudeCodeBridgeModels(
        buildSessionEnv(req.params.env ?? {}, true),
      ).then((result) => io.sendResult(req.id, result));
    case "provider/health":
      return getClaudeProviderHealth().then((result) =>
        io.sendResult(req.id, result),
      );
    case "provider/usage":
      return getClaudeProviderUsage().then((result) =>
        io.sendResult(req.id, result),
      );
    case "provider/installation/status":
      return getClaudeProviderInstallationStatus().then((result) =>
        io.sendResult(req.id, result),
      );
    case "provider/installation/run":
      return getClaudeProviderInstallationRun(req.params.action).then(
        (result) => io.sendResult(req.id, result),
      );
    default:
      return null;
  }
}

async function routeBridgeRequest(
  req: ClaudeCodeJsonRpcRequest,
  handlers: BridgeRpcHandlers,
): Promise<void> {
  const maintenance = routeMaintenanceOrDiscovery(req, handlers.io);
  if (maintenance !== null) {
    await maintenance;
    return;
  }

  switch (req.method) {
    case "thread/start":
      await handlers.handleThreadStart(
        req.id,
        claudeThreadStartParamsSchema.parse(
          handlers.toClaudeSessionParams(req.params),
        ),
      );
      return;
    case "thread/resume":
      await handlers.handleThreadResume(
        req.id,
        claudeThreadResumeParamsSchema.parse({
          ...handlers.toClaudeSessionParams(req.params),
          providerThreadId: req.params.providerThreadId,
        }),
      );
      return;
    case "thread/fork":
      await handlers.handleThreadFork(
        req.id,
        claudeThreadForkParamsSchema.parse({
          ...handlers.toClaudeSessionParams(req.params),
          sourceProviderThreadId: req.params.sourceProviderThreadId,
          ...(req.params.sourceProviderCheckpointId !== undefined
            ? {
                sourceProviderCheckpointId:
                  req.params.sourceProviderCheckpointId,
              }
            : {}),
        }),
      );
      return;
    case "turn/start":
      await handlers.handleTurnStart(req.id, req.params);
      return;
    case "turn/steer":
      await handlers.handleTurnSteer(req.id, req.params);
      return;
    case "thread/stop":
      await handlers.handleThreadStop(req.id, req.params);
      return;
    case "thread/discard":
      handlers.io.sendResult(
        req.id,
        await handlers.closeThreadForStop(req.params.threadId),
      );
      return;
    case "skills/configure":
      handlers.handleSkillsConfigure(req.id, req.params.roots);
      return;
  }
}

export function dispatchParsedBridgeMessage(
  parsed: unknown,
  handlers: BridgeRpcHandlers,
): void {
  const stopNotice = stopRequestedSchema.safeParse(parsed);
  if (stopNotice.success) {
    handlers.handleStopRequested(stopNotice.data.params);
    return;
  }

  const response = decodeBridgeJsonRpcResponse(parsed);
  if (response && handlers.handleToolCallResponse(response)) return;
  if (response && handlers.dispatchInteractiveResponse(response)) return;

  const decoded = decodeClaudeCodeJsonRpcRequest(parsed);
  if (decoded.kind === "not_a_request") return;
  if (decoded.kind === "unknown_method") {
    logBridgeMessage(`Unknown method: ${decoded.method}`);
    handlers.io.sendError(
      decoded.id,
      BRIDGE_JSON_RPC_ERRORS.METHOD_NOT_FOUND,
      `Unknown method: ${decoded.method}`,
    );
    return;
  }
  if (decoded.kind === "invalid_params") {
    const msg = `Invalid params for ${decoded.method}: ${decoded.issues}`;
    logBridgeMessage(msg);
    handlers.io.sendError(
      decoded.id,
      BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
      msg,
    );
    return;
  }

  runBridgeRequest({
    handleRequest: (req) => routeBridgeRequest(req, handlers),
    request: decoded.request,
    sendError: handlers.io.sendError,
  });
}
