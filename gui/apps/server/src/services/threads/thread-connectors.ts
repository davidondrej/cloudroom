import { z } from "zod";
import type { DynamicTool, Thread, ToolCallResponse } from "@cloudroom/domain";
import type { AppDeps, LoggedWorkSessionDeps } from "../../types.js";
import { cloudroom } from "../cloudroom/commands.js";

export const CONNECTORS_SEARCH_TOOL = "connectors_search";
export const CONNECTORS_DESCRIBE_TOOL = "connectors_describe";
export const CONNECTORS_CALL_TOOL = "connectors_call";

const CONNECTOR_TOOLS_SET = new Set<string>([
  CONNECTORS_SEARCH_TOOL,
  CONNECTORS_DESCRIBE_TOOL,
  CONNECTORS_CALL_TOOL,
]);

export const isConnectorToolName = (name: string): boolean => CONNECTOR_TOOLS_SET.has(name);

const CACHE_TTL_MS = 60_000;
const LIST_TIMEOUT_MS = 1_500;
let cachedNames: { accountKey: string; names: string[]; at: number } | null = null;
let inflight: Promise<string[]> | null = null;

export function invalidateConnectorNamesCache(): void {
  cachedNames = null;
}

export async function resolveConnectedConnectorNames(deps: LoggedWorkSessionDeps): Promise<string[]> {
  const sandboxes = cloudroom(deps).sandboxes;
  const account = await sandboxes.account().catch(() => null);
  if (!account) {
    cachedNames = null;
    return [];
  }
  const accountKey = `${account.website} ${account.userId}`;
  if (cachedNames && cachedNames.accountKey === accountKey && Date.now() - cachedNames.at < CACHE_TTL_MS) {
    return cachedNames.names;
  }
  if (inflight) return inflight;
  inflight = sandboxes
    .connectors({ action: "list" }, LIST_TIMEOUT_MS)
    .then((res) => {
      const list = (res as { connectors?: Array<{ name?: unknown; status?: unknown }> } | null)?.connectors;
      const names = Array.isArray(list)
        ? list
            .filter((item) => item?.status === "connected" && typeof item.name === "string")
            .map((item) => item.name as string)
        : [];
      cachedNames = { accountKey, names, at: Date.now() };
      return names;
    })
    .catch(() => (cachedNames?.accountKey === accountKey ? cachedNames.names : []))
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

const SEARCH_TOOL: DynamicTool = {
  name: CONNECTORS_SEARCH_TOOL,
  description:
    "Search tools across the user's connected Cloudroom Connectors (authenticated MCP servers). Pass an empty query to list available tools, or keywords like 'issue' or 'calendar'.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", description: "Search keywords (optional; empty lists tools)." },
      connector: { type: "string", description: "Optional connector name to filter by." },
      limit: { type: "number", description: "Max tools to return (default 40)." },
    },
    additionalProperties: false,
  },
  presentation: {
    label: { pending: "Searching Connectors", completed: "Searched Connectors" },
    icon: { glyph: "ElectricPlugs" },
  },
};

const DESCRIBE_TOOL: DynamicTool = {
  name: CONNECTORS_DESCRIBE_TOOL,
  description:
    "Get the full description and JSON input schema for one tool on a connected Cloudroom Connector before calling it.",
  inputSchema: {
    type: "object",
    properties: {
      connector: { type: "string", description: "Connector name." },
      tool: { type: "string", description: "Exact tool name from connectors_search." },
    },
    required: ["connector", "tool"],
    additionalProperties: false,
  },
  presentation: {
    label: { pending: "Inspecting Connector tool", completed: "Inspected Connector tool" },
    icon: { glyph: "ElectricPlugs" },
  },
};

const CALL_TOOL: DynamicTool = {
  name: CONNECTORS_CALL_TOOL,
  description:
    "Invoke a tool on a connected Cloudroom Connector through Cloudroom's authenticated gateway. Use connectors_describe first if you need its input schema.",
  inputSchema: {
    type: "object",
    properties: {
      connector: { type: "string", description: "Connector name." },
      tool: { type: "string", description: "Exact tool name." },
      arguments: { type: "object", description: "JSON arguments matching the tool's inputSchema." },
    },
    required: ["connector", "tool"],
    additionalProperties: false,
  },
  presentation: {
    label: { pending: "Calling Connector", completed: "Called Connector" },
    icon: { glyph: "ElectricPlugs" },
  },
};

export function buildConnectorToolContributions(connectedNames: string[]): Array<{
  tool: DynamicTool;
  instructions: string | null;
  pluginId: null;
}> {
  if (connectedNames.length === 0) return [];
  const note = `Connected Cloudroom Connectors: ${connectedNames.join(", ")}. Use \`connectors_search\`, \`connectors_describe\`, and \`connectors_call\` (or \`room-cli connectors\`) to discover and call their authenticated MCP tools.`;
  return [
    { tool: SEARCH_TOOL, instructions: note, pluginId: null },
    { tool: DESCRIBE_TOOL, instructions: null, pluginId: null },
    { tool: CALL_TOOL, instructions: null, pluginId: null },
  ];
}

const searchSchema = z.object({
  query: z.string().optional(),
  connector: z.string().optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
const describeSchema = z.object({
  connector: z.string().min(1),
  tool: z.string().min(1),
});
const callSchema = z.object({
  connector: z.string().min(1),
  tool: z.string().min(1),
  arguments: z.record(z.string(), z.unknown()).optional(),
});

function formatCallOutput(reply: unknown): ToolCallResponse {
  const data = reply && typeof reply === "object" ? (reply as Record<string, unknown>) : {};
  const isError = data.isError === true;
  const content = Array.isArray(data.content) ? data.content : [];
  const parts: string[] = [];
  for (const item of content) {
    if (item && typeof item === "object" && (item as { type?: unknown }).type === "text" && typeof (item as { text?: unknown }).text === "string") {
      parts.push((item as { text: string }).text);
    } else {
      parts.push(JSON.stringify(item));
    }
  }
  if (!parts.length && data.structuredContent !== undefined) {
    parts.push(JSON.stringify(data.structuredContent, null, 2));
  }
  return {
    success: !isError,
    contentItems: [{ type: "inputText", text: parts.join("\n") || (isError ? "Tool call returned an error." : "OK") }],
  };
}

export async function handleConnectorToolCall(
  deps: AppDeps,
  args: { tool: string; input: unknown; thread: Thread; signal?: AbortSignal },
): Promise<ToolCallResponse> {
  const sandboxes = cloudroom(deps).sandboxes;
  try {
    if (args.signal?.aborted) {
      return { success: false, contentItems: [{ type: "inputText", text: "Connector request was cancelled." }] };
    }
    if (args.tool === CONNECTORS_SEARCH_TOOL) {
      const parsed = searchSchema.safeParse(args.input ?? {});
      if (!parsed.success) return { success: false, contentItems: [{ type: "inputText", text: "Invalid arguments for connectors_search." }] };
      const reply = await sandboxes.connectors(
        {
          action: "search",
          query: parsed.data.query ?? "",
          ...(parsed.data.connector ? { connector: parsed.data.connector } : {}),
          ...(parsed.data.limit ? { limit: parsed.data.limit } : {}),
          threadId: args.thread.id,
          projectId: args.thread.projectId,
        },
        30_000,
        args.signal,
      );
      return { success: true, contentItems: [{ type: "inputText", text: JSON.stringify(reply, null, 2) }] };
    }
    if (args.tool === CONNECTORS_DESCRIBE_TOOL) {
      const parsed = describeSchema.safeParse(args.input ?? {});
      if (!parsed.success) return { success: false, contentItems: [{ type: "inputText", text: "Provide connector and tool strings." }] };
      const reply = await sandboxes.connectors(
        {
          action: "describe",
          connector: parsed.data.connector,
          tool: parsed.data.tool,
          threadId: args.thread.id,
          projectId: args.thread.projectId,
        },
        30_000,
        args.signal,
      );
      return { success: true, contentItems: [{ type: "inputText", text: JSON.stringify(reply, null, 2) }] };
    }
    if (args.tool === CONNECTORS_CALL_TOOL) {
      const parsed = callSchema.safeParse(args.input ?? {});
      if (!parsed.success) return { success: false, contentItems: [{ type: "inputText", text: "Provide connector, tool, and optional arguments object." }] };
      const reply = await sandboxes.connectors(
        {
          action: "call",
          connector: parsed.data.connector,
          tool: parsed.data.tool,
          arguments: parsed.data.arguments ?? {},
          threadId: args.thread.id,
          projectId: args.thread.projectId,
        },
        55_000,
        args.signal,
      );
      return formatCallOutput(reply);
    }
    return { success: false, contentItems: [{ type: "inputText", text: `Unknown connector tool: ${args.tool}` }] };
  } catch (error) {
    return {
      success: false,
      contentItems: [{ type: "inputText", text: error instanceof Error ? error.message : String(error) }],
    };
  }
}
