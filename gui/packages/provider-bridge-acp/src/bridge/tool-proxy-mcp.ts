import { dynamicToolSchema, type DynamicTool } from "@cloudroom/domain";
import {
  PROVIDER_TOOL_CALL_CANCELLED_METHOD,
  buildBridgeToolCallContent,
  providerToolCallCancellationSchema,
} from "@cloudroom/provider-bridge-protocol/bridge-kit";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { z } from "zod";

export const ACP_BRIDGE_MCP_SERVER_NAME = "room-bridge";

const ENV_BRIDGE_HOST = "ROOM_ACP_DYNAMIC_TOOL_HOST";
const ENV_BRIDGE_PORT = "ROOM_ACP_DYNAMIC_TOOL_PORT";
const ENV_BRIDGE_TOKEN = "ROOM_ACP_DYNAMIC_TOOL_TOKEN";
const ENV_BRIDGE_THREAD = "ROOM_ACP_DYNAMIC_TOOL_THREAD_ID";
const ENV_BRIDGE_TOOLS = "ROOM_ACP_DYNAMIC_TOOLS";
const ENV_HEARTBEAT_MS = "ROOM_ACP_DYNAMIC_TOOL_PROGRESS_INTERVAL_MS";

const DEFAULT_HEARTBEAT_MS = 15_000;
const FALLBACK_MCP_PROTOCOL_VERSION = "2024-11-05";

export interface AcpMcpServerConfig {
  name: string;
  command: string;
  args: string[];
  env: { name: string; value: string }[];
}

interface McpConfigInput {
  bridgeArgs: string[];
  command: string;
  dynamicTools: readonly DynamicTool[];
  host: string;
  port: number;
  runtimeEnv: { name: string; value: string }[];
  threadId: string;
  token: string;
}

export const dynamicToolBridgeRequestSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("initialized"),
    threadId: z.string().min(1),
    token: z.string().min(1),
    toolCount: z.number().int().nonnegative(),
  }),
  z.object({
    kind: z.literal("toolCall"),
    arguments: z.record(z.string(), z.unknown()).default({}),
    callId: z.string().min(1),
    threadId: z.string().min(1),
    token: z.string().min(1),
    tool: z.string().min(1),
  }),
]);

type OutboundBridgeFrame = z.input<typeof dynamicToolBridgeRequestSchema>;
type OutboundBridgeBody =
  | { kind: "initialized"; toolCount: number }
  | {
      kind: "toolCall";
      arguments: Record<string, unknown>;
      callId: string;
      tool: string;
    };

const bridgeReplySchema = z.union([
  z.object({
    ok: z.literal(true),
    content: z.string(),
    contentBlocks: z
      .array(
        z.discriminatedUnion("type", [
          z.object({ type: z.literal("text"), text: z.string() }),
          z.object({
            type: z.literal("image"),
            data: z.string(),
            mimeType: z.string(),
          }),
        ]),
      )
      .optional(),
    images: z
      .array(z.object({ data: z.string(), mimeType: z.string() }))
      .default([]),
    isError: z.boolean().optional(),
  }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);
type BridgeReply = z.infer<typeof bridgeReplySchema>;

const inboundMcpFrameSchema = z.object({
  id: z.union([z.string(), z.number().int()]).optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
});
type InboundMcpFrame = z.infer<typeof inboundMcpFrameSchema>;

interface ProxyRuntimeConfig {
  host: string;
  port: number;
  heartbeatMs: number | undefined;
  threadId: string;
  token: string;
  tools: DynamicTool[];
}

export function buildAcpMcpServerConfig(
  args: McpConfigInput,
): AcpMcpServerConfig {
  return {
    name: ACP_BRIDGE_MCP_SERVER_NAME,
    command: args.command,
    args: args.bridgeArgs,
    env: [
      ...args.runtimeEnv,
      { name: ENV_BRIDGE_HOST, value: args.host },
      { name: ENV_BRIDGE_PORT, value: String(args.port) },
      { name: ENV_BRIDGE_TOKEN, value: args.token },
      { name: ENV_BRIDGE_THREAD, value: args.threadId },
      { name: ENV_BRIDGE_TOOLS, value: JSON.stringify(args.dynamicTools) },
    ],
  };
}

function loadProxyConfig(): ProxyRuntimeConfig {
  const port = Number(process.env[ENV_BRIDGE_PORT]);
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error(`${ENV_BRIDGE_PORT} must be a positive integer`);
  }
  const host = process.env[ENV_BRIDGE_HOST];
  const token = process.env[ENV_BRIDGE_TOKEN];
  const threadId = process.env[ENV_BRIDGE_THREAD];
  const rawTools = process.env[ENV_BRIDGE_TOOLS];
  if (!host || !token || !threadId || !rawTools) {
    throw new Error("Missing ACP dynamic tool MCP server environment");
  }
  const tools = dynamicToolSchema
    .array()
    .parse(JSON.parse(rawTools) as unknown);
  const rawInterval = process.env[ENV_HEARTBEAT_MS];
  const parsedInterval = rawInterval !== undefined ? Number(rawInterval) : NaN;
  return {
    host,
    port,
    heartbeatMs:
      Number.isFinite(parsedInterval) && parsedInterval > 0
        ? parsedInterval
        : undefined,
    threadId,
    token,
    tools,
  };
}

function emitStdoutJson(payload: unknown): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function replyResult(id: string | number, result: unknown): void {
  emitStdoutJson({ jsonrpc: "2.0", id, result });
}

function replyError(id: string | number, code: number, message: string): void {
  emitStdoutJson({ jsonrpc: "2.0", id, error: { code, message } });
}

function asObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function extractProgressToken(params: unknown): string | number | null {
  const meta = asObject(asObject(params)["_meta"]);
  const token = meta["progressToken"];
  return typeof token === "string" || typeof token === "number" ? token : null;
}

function sendBridgeRequest(
  cfg: ProxyRuntimeConfig,
  body: OutboundBridgeBody,
  signal?: AbortSignal,
): Promise<BridgeReply> {
  return new Promise((resolve, reject) => {
    const conn = createConnection({ host: cfg.host, port: cfg.port });
    let finished = false;
    let chunkBuf = "";

    const settle = (fn: () => void) => {
      if (finished) {
        return;
      }
      finished = true;
      signal?.removeEventListener("abort", onAbort);
      fn();
    };

    const onAbort = () => {
      conn.destroy();
      settle(() => reject(new Error("ACP dynamic tool call cancelled")));
    };

    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
      return;
    }

    conn.setEncoding("utf8");
    conn.on("connect", () => {
      const frame: OutboundBridgeFrame = {
        ...body,
        threadId: cfg.threadId,
        token: cfg.token,
      };
      conn.write(`${JSON.stringify(frame)}\n`);
    });

    conn.on("data", (chunk: string) => {
      chunkBuf += chunk;
      const nl = chunkBuf.indexOf("\n");
      if (nl === -1) {
        return;
      }
      const line = chunkBuf.slice(0, nl);
      conn.end();
      settle(() => {
        try {
          resolve(bridgeReplySchema.parse(JSON.parse(line)));
        } catch (err) {
          reject(err);
        }
      });
    });

    conn.on("error", (err) => settle(() => reject(err)));
    conn.on("end", () => {
      if (!chunkBuf.includes("\n")) {
        settle(() =>
          reject(
            new Error("ACP dynamic tool bridge closed without a response"),
          ),
        );
      }
    });
    conn.once("close", () => signal?.removeEventListener("abort", onAbort));
  });
}

function beginHeartbeat(
  token: string | number,
  intervalMs: number | undefined,
): () => void {
  let tick = 0;
  const handle = setInterval(() => {
    tick += 1;
    emitStdoutJson({
      jsonrpc: "2.0",
      method: "notifications/progress",
      params: { progressToken: token, progress: tick },
    });
  }, intervalMs ?? DEFAULT_HEARTBEAT_MS);
  return () => clearInterval(handle);
}

export function runAcpDynamicToolMcpServer(): void {
  const cfg = loadProxyConfig();
  const inflightById = new Map<string | number, AbortController>();
  let callCounter = 0;

  async function dispatch(frame: InboundMcpFrame): Promise<void> {
    if (frame.method === PROVIDER_TOOL_CALL_CANCELLED_METHOD) {
      const parsed = providerToolCallCancellationSchema.safeParse(frame.params);
      if (parsed.success) {
        inflightById.get(parsed.data.requestId)?.abort();
      }
      return;
    }
    if (frame.id === undefined || frame.method === undefined) {
      return;
    }

    if (frame.method === "initialize") {
      const clientVersion = asObject(frame.params)["protocolVersion"];
      replyResult(frame.id, {
        protocolVersion:
          typeof clientVersion === "string"
            ? clientVersion
            : FALLBACK_MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: ACP_BRIDGE_MCP_SERVER_NAME, version: "1.0.0" },
      });
      void sendBridgeRequest(cfg, {
        kind: "initialized",
        toolCount: cfg.tools.length,
      }).catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(
          `room-bridge MCP: failed to report initialize: ${msg}\n`,
        );
      });
      return;
    }

    if (frame.method === "tools/list") {
      replyResult(frame.id, {
        tools: cfg.tools.map(({ name, description, inputSchema }) => ({
          name,
          description,
          inputSchema,
        })),
      });
      return;
    }

    if (frame.method === "tools/call") {
      if (inflightById.has(frame.id)) {
        return;
      }
      const params = asObject(frame.params);
      const toolName = typeof params["name"] === "string" ? params["name"] : "";
      const spec = cfg.tools.find((item) => item.name === toolName);
      if (!spec) {
        replyError(frame.id, -32602, `Unknown tool: ${toolName}`);
        return;
      }
      const toolArgs = asObject(params["arguments"]);
      const controller = new AbortController();
      inflightById.set(frame.id, controller);

      const progressToken = extractProgressToken(frame.params);
      const stopHeartbeat =
        progressToken !== null
          ? beginHeartbeat(progressToken, cfg.heartbeatMs)
          : undefined;
      if (stopHeartbeat) {
        controller.signal.addEventListener("abort", stopHeartbeat, {
          once: true,
        });
      }

      try {
        callCounter += 1;
        const reply = await sendBridgeRequest(
          cfg,
          {
            kind: "toolCall",
            arguments: toolArgs,
            callId: `acp-mcp-${spec.name}-${Date.now()}-${callCounter}`,
            tool: spec.name,
          },
          controller.signal,
        );
        if (controller.signal.aborted) {
          return;
        }
        if (!reply.ok) {
          replyResult(frame.id, {
            content: [{ type: "text", text: reply.error }],
            isError: true,
          });
          return;
        }
        replyResult(frame.id, {
          content: buildBridgeToolCallContent(reply),
          ...(reply.isError ? { isError: true } : {}),
        });
      } catch (err) {
        if (controller.signal.aborted) {
          return;
        }
        replyResult(frame.id, {
          content: [
            {
              type: "text",
              text: err instanceof Error ? err.message : String(err),
            },
          ],
          isError: true,
        });
      } finally {
        stopHeartbeat?.();
        if (stopHeartbeat) {
          controller.signal.removeEventListener("abort", stopHeartbeat);
        }
        inflightById.delete(frame.id);
      }
      return;
    }

    replyError(frame.id, -32601, `Unsupported MCP method: ${frame.method}`);
  }

  const reader = createInterface({ input: process.stdin, terminal: false });
  reader.on("close", () => {
    for (const ctrl of inflightById.values()) {
      ctrl.abort();
    }
  });
  reader.on("line", (rawLine) => {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      return;
    }
    try {
      const parsed = inboundMcpFrameSchema.parse(JSON.parse(trimmed));
      void dispatch(parsed);
    } catch {
      // Ignore malformed lines on stdin.
    }
  });
}
