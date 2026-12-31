import { getAppSettings, getHost, getProject } from "@cloudroom/db";
import {
  hostDaemonToolCallRequestSchema,
  typedRoutes,
  type HostDaemonInternalSchema,
} from "@cloudroom/host-daemon-contract";
import type { ToolCallResponse } from "@cloudroom/domain";
import type { Hono } from "hono";
import type { AppDeps } from "../types.js";
import { ApiError } from "../errors.js";
import {
  ASK_USER_QUESTION_PLUGIN_ID,
  ASK_USER_QUESTION_TOOL_NAME,
  isMachineAllowedPluginAgentTool,
  requireCallerMachineHostId,
} from "../machine-access-guard.js";
import { getGateAuthKind } from "../request-context.js";
import { isPrimaryHost } from "../services/hosts/primary-host.js";
import { requireThreadEnvironment } from "../services/lib/entity-lookup.js";
import {
  findPluginAgentTool,
  getPluginSkillRootContributions,
  invokePluginAgentTool,
  resolvePluginAgentConfiguration,
} from "../services/plugins/plugin-agent-contributions.js";
import { discoverPluginSkillIds } from "../services/skills/injected-skills.js";
import { rehydrateThreadJournalToSqlite } from "../services/threads/history-timeline.js";
import {
  handleUpdateEnvironmentDirectoryToolCall,
  UPDATE_ENVIRONMENT_DIRECTORY_TOOL_NAME,
} from "../services/threads/thread-environment-directory.js";
import {
  handleConnectorToolCall,
  isConnectorToolName,
} from "../services/threads/thread-connectors.js";
import { getLastExecutionOptions } from "../services/threads/thread-events.js";
import { buildPluginAgentConfigurationContext } from "../services/threads/thread-runtime-config.js";
import { requireAuthenticatedDaemonSession } from "./session-state.js";

const textEncoder = new TextEncoder();

async function isPluginAgentToolEnabledForThread(
  deps: AppDeps,
  args: ReturnType<typeof requireThreadEnvironment> & {
    pluginId: string;
    toolName: string;
  },
): Promise<boolean> {
  const project = getProject(deps.db, args.thread.projectId);
  const host = getHost(deps.db, args.environment.hostId);
  if (!project || !host) {
    return false;
  }
  const pluginSkillRoots = getPluginSkillRootContributions().filter(
    (entry) => entry.pluginId === args.pluginId,
  );
  const skillIdsByPlugin = discoverPluginSkillIds(deps.logger, {
    pluginSkillRoots,
    skillTreeRegistry: deps.skillTreeRegistry,
  });
  // Avoid replaying an entire thread journal on every tool call.
  let model = args.thread.lastTurnModel;
  if (model === null) {
    rehydrateThreadJournalToSqlite(deps.db, args.thread.id, deps.historyStore);
    model = getLastExecutionOptions(deps, args.thread.id)?.model ?? "";
  }
  const configuration = await resolvePluginAgentConfiguration({
    pluginId: args.pluginId,
    context: buildPluginAgentConfigurationContext({
      environment: args.environment,
      host,
      model,
      project,
      providerRegistry: deps.providerRegistry,
      thread: args.thread,
    }),
    skillIdsByPlugin,
  });
  return configuration.tools.some(
    (contribution) =>
      contribution.pluginId === args.pluginId &&
      contribution.tool.name === args.toolName,
  );
}

function streamToolCallResponse(
  result: Promise<ToolCallResponse>,
  abortController: AbortController,
  pluginId: string,
): Response {
  const question = pluginId === ASK_USER_QUESTION_PLUGIN_ID;
  let keepalive: ReturnType<typeof setInterval> | undefined;
  const body = new ReadableStream<Uint8Array>({
    cancel() {
      clearInterval(keepalive);
      abortController.abort();
    },
    start(controller) {
      // The question waits 10 minutes. JSON whitespace keeps undici's 5-minute body timeout from dismissing it.
      if (question) {
        keepalive = setInterval(
          () => controller.enqueue(textEncoder.encode("\n")),
          60_000,
        );
      }
      const sent = result.then(
        (response) => {
          try {
            controller.enqueue(textEncoder.encode(JSON.stringify(response)));
            controller.close();
          } catch (error) {
            controller.error(error);
          }
        },
        (error) => controller.error(error),
      );
      void sent.finally(() => clearInterval(keepalive));
    },
  });
  return new Response(body, {
    headers: {
      "content-type": "application/json; charset=UTF-8",
      // Compression would buffer the keepalives.
      ...(question ? { "cache-control": "no-transform" } : {}),
    },
  });
}

export function registerInternalToolCallRoutes(app: Hono, deps: AppDeps): void {
  const { post } = typedRoutes<HostDaemonInternalSchema>(app, {
    onValidationError: (msg) => new ApiError(400, "invalid_request", msg),
  });

  post(
    "/session/tool-call",
    hostDaemonToolCallRequestSchema,
    async (context, payload) => {
      const session = requireAuthenticatedDaemonSession({
        context,
        db: deps.db,
        sessionId: payload.sessionId,
      });
      const { environment, thread } = requireThreadEnvironment(
        deps.db,
        payload.threadId,
      );
      if (environment.hostId !== session.hostId) {
        throw new ApiError(
          403,
          "invalid_request",
          "Thread does not belong to the session host",
        );
      }
      const isMachineRequest = getGateAuthKind(context) === "machine";
      if (isMachineRequest) {
        const callerHostId = requireCallerMachineHostId(deps, context);
        if (callerHostId !== session.hostId) {
          throw new ApiError(
            403,
            "machine_host_scope_forbidden",
            "Remote hosts can only call tools for sessions on their own host",
          );
        }
      }
      const isRemoteHost =
        isMachineRequest || !isPrimaryHost(deps, session.hostId);

      if (payload.tool === UPDATE_ENVIRONMENT_DIRECTORY_TOOL_NAME) {
        return context.json(
          await handleUpdateEnvironmentDirectoryToolCall(deps, {
            currentEnvironment: environment,
            input: payload.arguments,
            thread,
            turnId: payload.turnId,
          }),
        );
      }

      if (isConnectorToolName(payload.tool)) {
        if (isRemoteHost) {
          throw new ApiError(
            403,
            "machine_host_scope_forbidden",
            "Remote hosts cannot invoke Cloudroom Connectors tools",
          );
        }
        return context.json(
          await handleConnectorToolCall(deps, {
            tool: payload.tool,
            input: payload.arguments,
            thread,
            signal: context.req.raw.signal,
          }),
        );
      }

      const pluginTool = findPluginAgentTool(payload.tool);
      if (pluginTool) {
        if (
          isRemoteHost &&
          !isMachineAllowedPluginAgentTool(
            pluginTool.pluginId,
            pluginTool.record.name,
          )
        ) {
          throw new ApiError(
            403,
            "machine_host_scope_forbidden",
            "Remote hosts cannot invoke this plugin tool",
          );
        }
        if (
          pluginTool.record.name === ASK_USER_QUESTION_TOOL_NAME &&
          !getAppSettings(deps.db).agentQuestionsEnabled
        ) {
          throw new ApiError(
            403,
            "tool_not_allowed",
            `Tool "${payload.tool}" is disabled`,
          );
        }
        const enabled = await isPluginAgentToolEnabledForThread(deps, {
          environment,
          pluginId: pluginTool.pluginId,
          thread,
          toolName: pluginTool.record.name,
        });
        if (!enabled) {
          throw new ApiError(
            403,
            "tool_not_allowed",
            `Tool "${payload.tool}" is not enabled for this thread`,
          );
        }
        const controller = new AbortController();
        const signal = AbortSignal.any([
          context.req.raw.signal,
          controller.signal,
        ]);
        return streamToolCallResponse(
          invokePluginAgentTool(pluginTool, {
            input: payload.arguments,
            ctx: {
              threadId: thread.id,
              projectId: thread.projectId,
              signal,
            },
          }),
          controller,
          pluginTool.pluginId,
        );
      }

      return context.json({
        success: false,
        contentItems: [
          { type: "inputText", text: `Unsupported tool: ${payload.tool}` },
        ],
      });
    },
  );
}
