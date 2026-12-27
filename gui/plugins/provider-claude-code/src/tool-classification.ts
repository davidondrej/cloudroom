import {
  experimental_fileReadPresentation as fileReadPresentation,
  experimental_searchPresentation as searchPresentation,
  experimental_toolPresentation as toolPresentation,
  experimental_webFetchPresentation as webFetchPresentation,
  experimental_webSearchPresentation as webSearchPresentation,
  toOptionalRecord,
  toOptionalString,
  type DeltaItemShape,
  type DeltaPresentation,
  type ThreadEventPlanStep,
} from "@cloudroom/plugin-sdk/provider-bridge";
import {
  builtinToolPresentation,
  commandPresentation,
  delegationPresentation,
  fileChangePresentation,
  mcpToolPresentation,
  type ClaudeFileChangeVerb,
} from "./presentation.js";
import {
  claudeFileEditArgsSchema,
  claudeWebFetchArgsSchema,
  claudeWebSearchArgsSchema,
} from "./schemas.js";
import {
  decodeAgentToolInput,
  decodeMultiEditInput,
  decodeNotebookEditInput,
  decodeReadTarget,
  decodeSearchInput,
  getClaudeFileEditPath,
  parseClaudeBashCommand,
  parseClaudeMcpToolName,
  stripClaudeAgentOutputMetadata,
  todoWritePlanSteps,
} from "./tool-arg-parsers.js";

export {
  getClaudeFileEditPath,
  parseClaudeBashCommand,
  parseClaudeMcpToolName,
  stripClaudeAgentOutputMetadata,
  todoWritePlanSteps,
};

export interface ClaudeClassifiedTool {
  shape: DeltaItemShape;
  presentation: DeltaPresentation;
  planSteps?: ThreadEventPlanStep[];
}

export interface ClaudeInjectedTool {
  name: string;
  presentation?: DeltaPresentation;
}

export const ROOM_BRIDGE_MCP_SERVER_NAME = "room-bridge";
const LEGACY_BRIDGE_MCP_SERVER = "bb-bridge";
const ROOM_SERVER_ALIAS = "room";

function asGenericTool(toolName: string, input: unknown): ClaudeClassifiedTool {
  const args = toOptionalRecord(input);
  return {
    presentation: builtinToolPresentation(toolName, input),
    shape: { type: "tool", tool: toolName, ...(args ? { args } : {}) },
  };
}

function classifySingleFileEdit(
  toolName: string,
  verb: ClaudeFileChangeVerb,
  input: unknown,
): ClaudeClassifiedTool {
  const parsed = claudeFileEditArgsSchema.safeParse(input);
  if (!parsed.success) return asGenericTool(toolName, input);
  const target = getClaudeFileEditPath(parsed.data);
  if (!target) {
    return {
      presentation: fileChangePresentation({ path: null, verb }),
      shape: { args: parsed.data, tool: toolName, type: "tool" },
    };
  }
  const replacement = parsed.data.new_string ?? parsed.data.content;
  return {
    presentation: fileChangePresentation({ path: target, verb }),
    shape: {
      changes: [
        {
          path: target,
          kind: parsed.data.old_string === undefined ? "add" : "update",
          ...(parsed.data.old_string !== undefined
            ? { oldText: parsed.data.old_string }
            : {}),
          ...(replacement !== undefined ? { newText: replacement } : {}),
        },
      ],
      type: "fileChange",
    },
  };
}

type ToolClassifyContext = {
  input: unknown;
  sandboxEnabled: boolean;
  toolName: string;
  toolUseId: string;
};

type ToolClassifier = (ctx: ToolClassifyContext) => ClaudeClassifiedTool;

function classifySearchTool(
  ctx: ToolClassifyContext,
  mode: "content" | "path",
): ClaudeClassifiedTool {
  const decoded = decodeSearchInput(ctx.input);
  if (!decoded) return asGenericTool(ctx.toolName, ctx.input);
  return {
    presentation: searchPresentation({ mode, query: decoded.pattern }),
    shape: {
      mode,
      query: decoded.pattern,
      type: "search",
      ...(decoded.path ? { path: decoded.path } : {}),
    },
  };
}

function classifyAgentTool(ctx: ToolClassifyContext): ClaudeClassifiedTool {
  const decoded = decodeAgentToolInput(ctx.input);
  if (!decoded) return asGenericTool(ctx.toolName, ctx.input);
  const firstPromptLine = decoded.prompt?.split("\n", 1)[0]?.trim();
  const description =
    decoded.description ??
    firstPromptLine ??
    decoded.subagentType ??
    ctx.toolName;
  return {
    presentation: delegationPresentation({
      background: decoded.background,
      description,
      model: decoded.model ?? null,
      subagentType: decoded.subagentType ?? null,
    }),
    shape: {
      background: decoded.background,
      childRef: ctx.toolUseId,
      label: description,
      type: "delegation",
    },
  };
}

const CLASSIFIERS = new Map<string, ToolClassifier>([
  ["Agent", classifyAgentTool],
  [
    "Bash",
    ({ input, sandboxEnabled, toolName }) => {
      const parsed = parseClaudeBashCommand(input);
      if (!parsed) return asGenericTool(toolName, input);
      return {
        presentation: commandPresentation({
          background: parsed.background,
          command: parsed.command,
          sandboxEscaped: sandboxEnabled && parsed.sandboxOverridden,
        }),
        shape: {
          command: parsed.command,
          cwd: parsed.cwd ?? "",
          type: "command",
        },
      };
    },
  ],
  [
    "Edit",
    ({ input, toolName }) => classifySingleFileEdit(toolName, "edit", input),
  ],
  ["Glob", (ctx) => classifySearchTool(ctx, "path")],
  ["Grep", (ctx) => classifySearchTool(ctx, "content")],
  [
    "MultiEdit",
    ({ input, toolName }) => {
      const decoded = decodeMultiEditInput(input);
      if (!decoded) return classifySingleFileEdit(toolName, "edit", input);
      return {
        presentation: fileChangePresentation({
          path: decoded.file_path,
          verb: "edit",
        }),
        shape: {
          changes: decoded.edits.map((edit) => ({
            path: decoded.file_path,
            kind: "update" as const,
            oldText: edit.old_string,
            newText: edit.new_string,
          })),
          type: "fileChange",
        },
      };
    },
  ],
  [
    "NotebookEdit",
    ({ input, toolName }) => {
      const decoded = decodeNotebookEditInput(input);
      if (!decoded) return asGenericTool(toolName, input);
      return {
        presentation: fileChangePresentation({
          path: decoded.notebook_path,
          verb: "notebook",
        }),
        shape: {
          changes: [
            {
              path: decoded.notebook_path,
              kind: "update",
              ...(decoded.new_source !== undefined
                ? { newText: decoded.new_source }
                : {}),
            },
          ],
          type: "fileChange",
        },
      };
    },
  ],
  [
    "Read",
    ({ input, toolName }) => {
      const filePath = decodeReadTarget(input);
      if (!filePath) return asGenericTool(toolName, input);
      return {
        presentation: fileReadPresentation(filePath),
        shape: { path: filePath, type: "fileRead" },
      };
    },
  ],
  ["Task", classifyAgentTool],
  [
    "TodoWrite",
    ({ input, toolName }) => {
      const base = asGenericTool(toolName, input);
      const planSteps = todoWritePlanSteps(input);
      return planSteps === null ? base : { ...base, planSteps };
    },
  ],
  [
    "WebFetch",
    ({ input, toolName }) => {
      const parsed = claudeWebFetchArgsSchema.safeParse(input);
      const url = parsed.success
        ? toOptionalString(parsed.data.url)
        : undefined;
      if (!url) return asGenericTool(toolName, input);
      return {
        presentation: webFetchPresentation(url),
        shape: {
          pattern: null,
          prompt: parsed.success
            ? (toOptionalString(parsed.data.prompt) ?? null)
            : null,
          type: "webFetch",
          url,
        },
      };
    },
  ],
  [
    "WebSearch",
    ({ input, toolName }) => {
      const parsed = claudeWebSearchArgsSchema.safeParse(input);
      const query = parsed.success
        ? toOptionalString(parsed.data.query)
        : undefined;
      if (!query) return asGenericTool(toolName, input);
      return {
        presentation: webSearchPresentation(query),
        shape: { queries: [query], type: "webSearch" },
      };
    },
  ],
  [
    "Write",
    ({ input, toolName }) => classifySingleFileEdit(toolName, "write", input),
  ],
]);

export function classifyClaudeToolUse(args: {
  injectedTools: ReadonlyMap<string, ClaudeInjectedTool>;
  input: unknown;
  sandboxEnabled: boolean;
  toolName: string;
  toolUseId: string;
}): ClaudeClassifiedTool {
  const builtin = CLASSIFIERS.get(args.toolName);
  if (builtin) return builtin(args);

  const mcp = parseClaudeMcpToolName(args.toolName);
  if (!mcp) return asGenericTool(args.toolName, args.input);

  const toolArgs = toOptionalRecord(args.input);
  const isBridgeMcp =
    mcp.server === ROOM_BRIDGE_MCP_SERVER_NAME ||
    mcp.server === LEGACY_BRIDGE_MCP_SERVER;
  if (isBridgeMcp) {
    const injected = args.injectedTools.get(mcp.tool);
    return {
      presentation: injected?.presentation ?? toolPresentation(mcp.tool),
      shape: {
        server: ROOM_SERVER_ALIAS,
        tool: mcp.tool,
        type: "tool",
        ...(toolArgs ? { args: toolArgs } : {}),
      },
    };
  }
  return {
    presentation: mcpToolPresentation({ server: mcp.server, tool: mcp.tool }),
    shape: {
      server: mcp.server,
      tool: mcp.tool,
      type: "tool",
      ...(toolArgs ? { args: toolArgs } : {}),
    },
  };
}

const FALLBACK_FILE_VERBS = new Map<string, ClaudeFileChangeVerb>([
  ["Edit", "edit"],
  ["MultiEdit", "edit"],
  ["NotebookEdit", "notebook"],
  ["Write", "write"],
]);

export function classifyClaudeToolResultFallback(
  toolName: string | undefined,
  sessionCwd: string | undefined,
): ClaudeClassifiedTool {
  if (toolName === "Bash") {
    if (!sessionCwd) return asGenericTool(toolName, {});
    return {
      presentation: commandPresentation({
        background: false,
        command: "",
        sandboxEscaped: false,
      }),
      shape: { command: "", cwd: sessionCwd, type: "command" },
    };
  }
  const verb =
    toolName !== undefined ? FALLBACK_FILE_VERBS.get(toolName) : undefined;
  if (verb !== undefined) {
    return {
      presentation: fileChangePresentation({ path: null, verb }),
      shape: { changes: [], type: "fileChange" },
    };
  }
  return asGenericTool(toolName ?? "unknown", undefined);
}
