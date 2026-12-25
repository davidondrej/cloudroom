import type { McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import {
  experimental_buildBridgeToolCallContent,
  type DynamicTool,
} from "@cloudroom/plugin-sdk/provider-bridge";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { ROOM_BRIDGE_MCP_SERVER_NAME } from "../tool-classification.js";

type ForwardedContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export type ToolCallForwarder = (
  toolName: string,
  args: Record<string, unknown>,
) => Promise<{
  content: string;
  contentBlocks?: ForwardedContentBlock[];
  isError?: boolean;
}>;

type McpObjectSchema = Record<string, unknown> & { type: "object" };

function formatBridgeMcpToolName(toolName: string): string {
  return `mcp__${ROOM_BRIDGE_MCP_SERVER_NAME}__${toolName}`;
}

function normalizeObjectInputSchema(schema: unknown): McpObjectSchema {
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) {
    return { type: "object" };
  }
  return (schema as { type?: unknown }).type === "object"
    ? (schema as McpObjectSchema)
    : { type: "object" };
}

class BridgeToolCatalog {
  private readonly toolsByName = new Map<string, DynamicTool>();
  private readonly manifest: Array<{
    description: string;
    inputSchema: McpObjectSchema;
    name: string;
  }>;

  constructor(tools: readonly DynamicTool[]) {
    this.manifest = tools.map((tool) => {
      this.toolsByName.set(tool.name, tool);
      return {
        description: tool.description,
        inputSchema: normalizeObjectInputSchema(tool.inputSchema),
        name: tool.name,
      };
    });
  }

  listTools() {
    return { tools: this.manifest };
  }

  async dispatchCall(
    toolName: string,
    rawArguments: Record<string, unknown> | undefined,
    forwardToolCall: ToolCallForwarder,
  ) {
    const descriptor = this.toolsByName.get(toolName);
    if (descriptor === undefined) {
      return {
        content: [{ type: "text" as const, text: `Unknown tool: ${toolName}` }],
        isError: true,
      };
    }
    const outcome = await forwardToolCall(descriptor.name, rawArguments ?? {});
    const content = experimental_buildBridgeToolCallContent(outcome);
    return outcome.isError ? { content, isError: true } : { content };
  }
}

export function getAllowedToolNames(dynamicTools: DynamicTool[]): string[] {
  return dynamicTools.map((tool) => formatBridgeMcpToolName(tool.name));
}

export function buildBridgeMcpServer(
  dynamicTools: DynamicTool[],
  forwardToolCall: ToolCallForwarder,
): McpSdkServerConfigWithInstance {
  const catalog = new BridgeToolCatalog(dynamicTools);
  const instance = new McpServer(
    { name: ROOM_BRIDGE_MCP_SERVER_NAME, version: "1.0.0" },
    { capabilities: { tools: {} } },
  );

  instance.server.setRequestHandler(ListToolsRequestSchema, () =>
    catalog.listTools(),
  );
  instance.server.setRequestHandler(CallToolRequestSchema, (request) =>
    catalog.dispatchCall(
      request.params.name,
      request.params.arguments,
      forwardToolCall,
    ),
  );

  return { type: "sdk", name: ROOM_BRIDGE_MCP_SERVER_NAME, instance };
}
