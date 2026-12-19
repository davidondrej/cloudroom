import {
  experimental_compareVersions as compareVersions,
  isRecord,
  type ProviderRuntimeEvent,
} from "@cloudroom/plugin-sdk/provider-bridge";
import { z } from "zod";
import {
  codexMcpStartupReason,
  codexPluginMcpWarning,
} from "../delta-translation.js";
import type { CodexAppServerConnection } from "./app-server-connection.js";
import {
  ignoredResultSchema,
  OPTIONAL_CHECK_TIMEOUT_MS,
} from "./error-classification.js";
import {
  getLiveSession,
  sendThreadDeltas,
  type CodexBridgeSession,
  type CodexBridgeState,
} from "./session-state.js";

const MCP_RELOAD_COOLDOWN_MS = 60_000;
const PLUGIN_MCP_BATCH_DELAY_MS = 2_000;
// Reload keeps healthy servers from 0.146+, and stops stalling hung servers in 0.147+ (openai/codex #35204, #35213).
const MIN_VERSION_FOR_MCP_RELOAD = "0.147.0";
// Prior to 0.160.0, mcpServerStatus/list restarts the queried server.
const MIN_VERSION_FOR_PLUGIN_LOOKUP = "0.160.0";
const OPENAI_BUNDLED_PLUGIN_RE = /@openai-[a-z-]+$/;

const mcpServerLookupSchema = z.object({
  data: z.array(
    z
      .object({ name: z.string(), pluginId: z.string().nullish() })
      .passthrough(),
  ),
});

export function configureSessionMcpCapabilities(
  session: CodexBridgeSession,
  codexVersion: string | null,
): void {
  if (
    codexVersion === null ||
    compareVersions(codexVersion, MIN_VERSION_FOR_MCP_RELOAD) < 0
  ) {
    session.nextMcpReloadAt = Number.POSITIVE_INFINITY;
  }
  session.mcpPluginLookup =
    codexVersion !== null &&
    compareVersions(codexVersion, MIN_VERSION_FOR_PLUGIN_LOOKUP) >= 0;
}

async function lookupOwningPlugin(
  session: CodexBridgeSession,
  serverName: string,
  threadId: unknown,
): Promise<string | null> {
  if (!session.mcpPluginLookup || session.connection === null) return null;
  try {
    const result = await session.connection.request({
      method: "mcpServerStatus/list",
      params: { threadId, serverName, detail: "toolsAndAuthOnly" },
      resultSchema: mcpServerLookupSchema,
      timeoutMs: OPTIONAL_CHECK_TIMEOUT_MS,
    });
    return result.data.find((s) => s.name === serverName)?.pluginId ?? null;
  } catch {
    return null;
  }
}

function queuePluginMcpWarning(
  state: CodexBridgeState,
  session: CodexBridgeSession,
  pluginId: string,
): void {
  if (session.pluginMcpShown.has(pluginId)) return;
  if (session.pluginMcpPending === null) {
    session.pluginMcpPending = new Set();
    setTimeout(() => {
      const batch = Array.from(session.pluginMcpPending ?? []);
      session.pluginMcpPending = null;
      if (
        getLiveSession(state, session.bbThreadId, session.serial) !== session
      ) {
        return;
      }
      for (const id of batch) session.pluginMcpShown.add(id);
      sendThreadDeltas(state, session, [codexPluginMcpWarning(batch)]);
    }, PLUGIN_MCP_BATCH_DELAY_MS);
  }
  session.pluginMcpPending.add(pluginId);
}

/**
 * Intercept `mcpServer/startupStatus/updated` notifications (#1045).
 * Returns true when the failure path handled the notification asynchronously.
 */
export function handleMcpStartupStatus(
  state: CodexBridgeState,
  session: CodexBridgeSession,
  params: unknown,
): boolean {
  if (!isRecord(params) || typeof params.name !== "string") return false;
  const serverName = params.name;
  session.mcpLatestStatus.set(serverName, params);

  if (params.status === "ready") {
    session.mcpFailures.delete(serverName);
    return false;
  }
  if (params.status !== "failed") return false;

  void reportMcpFailure(state, session, serverName, params);
  return true;
}

async function reportMcpFailure(
  state: CodexBridgeState,
  session: CodexBridgeSession,
  serverName: string,
  params: Record<string, unknown>,
): Promise<void> {
  const reason = codexMcpStartupReason(params);
  const pluginId =
    reason === "It needs a sign-in."
      ? null
      : await lookupOwningPlugin(session, serverName, params.threadId);

  if (
    getLiveSession(state, session.bbThreadId, session.serial) !== session ||
    session.mcpLatestStatus.get(serverName) !== params
  ) {
    return;
  }

  if (pluginId && OPENAI_BUNDLED_PLUGIN_RE.test(pluginId)) {
    session.mcpFailures.set(serverName, "plugin");
    queuePluginMcpWarning(state, session, pluginId);
    return;
  }

  session.mcpRetryPending = true;
  if (session.mcpFailures.get(serverName) === reason) return;
  session.mcpFailures.set(serverName, reason);

  const event = {
    jsonrpc: "2.0",
    method: "mcpServer/startupStatus/updated",
    params,
  } as ProviderRuntimeEvent;
  sendThreadDeltas(state, session, session.translator.translateEvent(event));
}

export async function maybeReloadFailedMcpServers(
  session: CodexBridgeSession,
  connection: CodexAppServerConnection,
): Promise<void> {
  if (!session.mcpRetryPending || Date.now() < session.nextMcpReloadAt) return;
  session.mcpRetryPending = false;
  session.nextMcpReloadAt = Date.now() + MCP_RELOAD_COOLDOWN_MS;
  try {
    await connection.request({
      method: "config/mcpServer/reload",
      params: undefined,
      resultSchema: ignoredResultSchema,
      timeoutMs: OPTIONAL_CHECK_TIMEOUT_MS,
    });
  } catch {
    session.mcpRetryPending = true;
  }
}
