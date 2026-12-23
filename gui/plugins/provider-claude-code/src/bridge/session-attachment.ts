import type { CanUseTool, OnElicitation } from "@anthropic-ai/claude-agent-sdk";
import type { createPendingToolCallTracker } from "@cloudroom/plugin-sdk/provider-bridge";
import { ROOM_BRIDGE_MCP_SERVER_NAME } from "../tool-classification.js";
import {
  buildSessionEnv,
  environmentSignature,
  readConfigEnvOverrides,
  settingsSignature,
} from "./session-env.js";
import { buildTrackedSessionOptions } from "./session-hooks.js";
import type { ClaudeSessionLifecycle } from "./session-lifecycle.js";
import type { SessionOptionRuntimeCache } from "./session-options.js";
import {
  toInitialLiveSessionSettings,
  toSessionConstructionConfig,
} from "./session-settings.js";
import {
  buildBridgeMcpServer,
  getAllowedToolNames,
  type ToolCallForwarder,
} from "./tool-proxy-mcp.js";
import type {
  SessionConstructionParams,
  ThreadAttachment,
  ThreadIdRef,
} from "./types.js";

function makeCanUseToolHandler(
  getResident: () => ClaudeSessionLifecycle | null,
): CanUseTool {
  return async (toolName, input, options) => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    const session = getResident();
    if (!session) {
      return {
        behavior: "deny",
        message: "Thread session not found",
        toolUseID: options.toolUseID,
      };
    }
    return session.evaluateCanUseTool(toolName, input, options);
  };
}

function makeElicitationHandler(
  getResident: () => ClaudeSessionLifecycle | null,
): OnElicitation {
  return async (request, options) => {
    const session = getResident();
    return session
      ? session.handleElicitation(request, options)
      : { action: "cancel" };
  };
}

function makeToolCallForwarder(
  attachments: ReadonlyMap<string, ThreadAttachment>,
  toolCalls: ReturnType<typeof createPendingToolCallTracker>,
  threadIdRef: ThreadIdRef,
): ToolCallForwarder {
  return (toolName, args) => {
    const threadId = threadIdRef.current;
    const attachment = attachments.get(threadId);
    const session = attachment?.residentSession;
    if (!attachment || attachment.closing || !session || session.closing) {
      return Promise.resolve({
        content: "Thread session not found",
        isError: true,
      });
    }
    return toolCalls.forwardToolCall({
      arguments: args,
      providerThreadId: attachment.providerThreadId ?? threadId,
      scope: session,
      threadId,
      toolName,
    });
  };
}

/** Builds a fresh `ThreadAttachment` wired to the bridge's live registries. */
export function buildThreadAttachment(args: {
  attachments: ReadonlyMap<string, ThreadAttachment>;
  optionCache: SessionOptionRuntimeCache;
  params: SessionConstructionParams;
  providerThreadId: string;
  resume: boolean;
  toolCalls: ReturnType<typeof createPendingToolCallTracker>;
}): ThreadAttachment {
  const {
    attachments,
    optionCache,
    params,
    providerThreadId,
    resume,
    toolCalls,
  } = args;
  const threadIdRef: ThreadIdRef = { current: params.threadId };
  const envOverrides = readConfigEnvOverrides(params.config);
  const env = buildSessionEnv(
    envOverrides,
    params.providerSubagentsEnabled ?? true,
  );
  const getResident = () =>
    attachments.get(threadIdRef.current)?.residentSession ?? null;

  const sessionOptions = buildTrackedSessionOptions({
    cache: optionCache,
    env,
    getSession: getResident,
    params,
    threadIdRef,
  });
  if (!resume) sessionOptions.sessionId = providerThreadId;
  sessionOptions.canUseTool = makeCanUseToolHandler(getResident);
  sessionOptions.onElicitation = makeElicitationHandler(getResident);
  if (params.dynamicTools && params.dynamicTools.length > 0) {
    const tools = params.dynamicTools;
    const forwarder = makeToolCallForwarder(
      attachments,
      toolCalls,
      threadIdRef,
    );
    sessionOptions.mcpServers = () => ({
      [ROOM_BRIDGE_MCP_SERVER_NAME]: buildBridgeMcpServer(tools, forwarder),
    });
    sessionOptions.allowedTools = getAllowedToolNames(tools);
  }

  return {
    approvedPlanPermissionMode: params.approvedPlanPermissionMode,
    closing: false,
    envSignature: environmentSignature(envOverrides),
    liveSettings: toInitialLiveSessionSettings(params),
    permissionEscalation: params.permissionEscalation,
    permissionMode: params.permissionMode,
    providerThreadId,
    residentSession: null,
    sandboxNetworkHosts: new Set(),
    sessionConstructionConfig: toSessionConstructionConfig(params),
    sessionOptions,
    settingsSignature: settingsSignature(envOverrides),
    threadIdRef,
  };
}
