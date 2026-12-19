import {
  decodeToolCallResponsePayload,
  type BridgeToolCallContent,
  type BridgeToolCallImage,
} from "@cloudroom/provider-bridge-protocol/bridge-kit";
import { createServer, type Server, type Socket } from "node:net";
import type { AcpSessionParams } from "../session-params.js";
import type { AcpThreadSession, BridgeIoPort } from "./bridge-types.js";
import {
  ACP_BRIDGE_MCP_SERVER_NAME,
  buildAcpMcpServerConfig,
  dynamicToolBridgeRequestSchema,
  type AcpMcpServerConfig,
} from "./tool-proxy-mcp.js";

interface BoundTcpEndpoint {
  readonly host: string;
  readonly port: number;
  readonly server: Server;
}

type ToolCallForwardResult =
  | {
      ok: true;
      content: string;
      contentBlocks: BridgeToolCallContent[];
      images: BridgeToolCallImage[];
      isError?: boolean;
    }
  | { ok: false; error: string };

export interface DynamicToolSocketDeps {
  readonly io: BridgeIoPort;
  resolveMcpProcessArgs(): string[];
  issueToolToken(threadId: string, generation: number): string | undefined;
  validateToolToken(
    threadId: string,
    token: string,
  ): { generation: number } | undefined;
  getLiveSessionForGeneration(
    threadId: string,
    generation: number,
  ): AcpThreadSession | undefined;
}

export interface DynamicToolSocket {
  buildSessionMcpServers(
    params: AcpSessionParams,
    generation: number,
  ): Promise<AcpMcpServerConfig[]>;
  close(): Promise<void>;
}

function resolveMcpRuntimeEnv(): AcpMcpServerConfig["env"] {
  const electronRunAsNode = process.env.ELECTRON_RUN_AS_NODE;
  return electronRunAsNode === undefined
    ? []
    : [{ name: "ELECTRON_RUN_AS_NODE", value: electronRunAsNode }];
}

export function createDynamicToolSocket(
  deps: DynamicToolSocketDeps,
): DynamicToolSocket {
  let endpointPromise: Promise<BoundTcpEndpoint> | null = null;

  async function forwardToolCall(
    request: {
      arguments: Record<string, unknown>;
      callId: string;
      threadId: string;
      tool: string;
    },
    generation: number,
    socketSignal: AbortSignal,
  ): Promise<ToolCallForwardResult> {
    const session = deps.getLiveSessionForGeneration(
      request.threadId,
      generation,
    );
    if (!session) {
      return {
        ok: false,
        error: "No active ACP session for dynamic tool call.",
      };
    }

    const callAbort = new AbortController();
    session.pendingToolCalls.add(callAbort);
    session.translator.noteInjectedToolCall(session.threadId, request.tool);
    try {
      const response = await deps.io.sendRuntimeRequest(
        "item/tool/call",
        {
          providerThreadId: session.providerThreadId,
          threadId: session.threadId,
          turnId: null,
          callId: request.callId,
          tool: request.tool,
          arguments: request.arguments,
        },
        AbortSignal.any([socketSignal, callAbort.signal]),
      );
      // Generation fence after the async round-trip: never return stale results to a stopped or replaced session.
      if (!deps.getLiveSessionForGeneration(request.threadId, generation)) {
        return { ok: false, error: "ACP dynamic tool call cancelled" };
      }
      return { ok: true, ...decodeToolCallResponsePayload(response) };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      session.pendingToolCalls.delete(callAbort);
    }
  }

  function handleConnection(socket: Socket): void {
    const socketAbort = new AbortController();
    socket.once("close", () => socketAbort.abort());
    socket.on("error", () => {});
    socket.setEncoding("utf8");

    let buffer = "";
    let processed = false;
    socket.on("data", (chunk: string) => {
      if (processed) return;
      buffer += chunk;
      const newlineAt = buffer.indexOf("\n");
      if (newlineAt === -1) return;
      processed = true;

      let decoded: unknown;
      try {
        decoded = JSON.parse(buffer.slice(0, newlineAt));
      } catch {
        socket.end(`${JSON.stringify({ ok: false, error: "Invalid JSON" })}\n`);
        return;
      }

      const parsed = dynamicToolBridgeRequestSchema.safeParse(decoded);
      const bound = parsed.success
        ? deps.validateToolToken(parsed.data.threadId, parsed.data.token)
        : undefined;
      if (!parsed.success || bound === undefined) {
        socket.end(
          `${JSON.stringify({ ok: false, error: "Invalid dynamic tool request" })}\n`,
        );
        return;
      }

      if (parsed.data.kind === "initialized") {
        process.stderr.write(
          `acp bridge: "${ACP_BRIDGE_MCP_SERVER_NAME}" answered initialize for thread "${parsed.data.threadId}" (${parsed.data.toolCount} tools)\n`,
        );
        socket.end(`${JSON.stringify({ ok: true, content: "" })}\n`);
        return;
      }

      void forwardToolCall(
        parsed.data,
        bound.generation,
        socketAbort.signal,
      ).then((outcome) => {
        if (socketAbort.signal.aborted) return;
        socket.end(`${JSON.stringify(outcome)}\n`);
      });
    });
  }

  function ensureEndpoint(): Promise<BoundTcpEndpoint> {
    if (endpointPromise !== null) return endpointPromise;
    endpointPromise = new Promise<BoundTcpEndpoint>((resolve, reject) => {
      const host = "127.0.0.1";
      const server = createServer((socket) => handleConnection(socket));
      server.once("error", reject);
      server.listen(0, host, () => {
        const boundAddress = server.address();
        if (!boundAddress || typeof boundAddress === "string") {
          reject(new Error("ACP dynamic tool bridge did not bind a TCP port"));
          return;
        }
        resolve({ host, port: boundAddress.port, server });
      });
    });
    return endpointPromise;
  }

  return {
    async buildSessionMcpServers(params, generation) {
      const tools = params.dynamicTools ?? [];
      if (tools.length === 0) return [];
      const endpoint = await ensureEndpoint();
      const token = deps.issueToolToken(params.threadId, generation);
      if (token === undefined) {
        throw new Error(
          `ACP session for thread "${params.threadId}" was released during construction`,
        );
      }
      const config = buildAcpMcpServerConfig({
        bridgeArgs: deps.resolveMcpProcessArgs(),
        command: process.execPath,
        dynamicTools: tools,
        host: endpoint.host,
        port: endpoint.port,
        runtimeEnv: resolveMcpRuntimeEnv(),
        threadId: params.threadId,
        token,
      });
      process.stderr.write(
        `acp bridge: built "${config.name}" session MCP config for thread "${params.threadId}" (${tools.length} tools)\n`,
      );
      return [config];
    },

    async close() {
      const pending = endpointPromise;
      endpointPromise = null;
      const endpoint = pending ? await pending.catch(() => null) : null;
      if (!endpoint) return;
      await new Promise<void>((resolve) => {
        endpoint.server.close(() => resolve());
      });
    },
  };
}
