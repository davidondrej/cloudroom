import {
  extractResultText,
  normalizeProviderCommandOutput,
  toOptionalString,
  type DeltaItemShape,
} from "@cloudroom/plugin-sdk/provider-bridge";

const NO_OUTPUT_PLACEHOLDERS = ["(no output)"] as const;

type ToolAdapter = (
  toolName: string,
  args: unknown,
  sessionCwd: string | undefined,
) => DeltaItemShape;

function asArgMap(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readOptionalText(
  map: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = map[key];
  return typeof value === "string" ? value : undefined;
}

function adaptBashTool(
  toolName: string,
  args: unknown,
  sessionCwd: string | undefined,
): DeltaItemShape {
  const fields = asArgMap(args);
  const command = fields ? toOptionalString(fields["command"]) : undefined;
  const workdir =
    (fields ? toOptionalString(fields["cwd"]) : undefined) ??
    toOptionalString(sessionCwd);
  if (!command || !workdir) {
    return { type: "tool", tool: toolName, args };
  }
  return { type: "command", command, cwd: workdir };
}

function adaptFilePatchTool(toolName: string, args: unknown): DeltaItemShape {
  const fields = asArgMap(args);
  if (!fields) return { type: "tool", tool: toolName, args };

  const targetPath = readOptionalText(fields, "path");
  const priorText = readOptionalText(fields, "oldText");
  const updatedText =
    readOptionalText(fields, "newText") ?? readOptionalText(fields, "content");
  if (!targetPath) {
    return { type: "tool", tool: toolName, args: fields };
  }

  const change: {
    path: string;
    kind: "add" | "update";
    oldText?: string;
    newText?: string;
  } = {
    path: targetPath,
    kind: toolName === "edit" || priorText !== undefined ? "update" : "add",
  };
  if (priorText !== undefined) change.oldText = priorText;
  if (updatedText !== undefined) change.newText = updatedText;

  return { type: "fileChange", changes: [change] };
}

const TOOL_SHAPE_REGISTRY: Readonly<Record<string, ToolAdapter>> = {
  bash: adaptBashTool,
  edit: adaptFilePatchTool,
  write: adaptFilePatchTool,
};

export function isShellCommandTool(toolName: string): boolean {
  return toolName === "bash";
}

export function describeToolStartShape(
  toolName: string,
  args: unknown,
  sessionCwd: string | undefined,
): DeltaItemShape {
  const adapter = Object.prototype.hasOwnProperty.call(
    TOOL_SHAPE_REGISTRY,
    toolName,
  )
    ? TOOL_SHAPE_REGISTRY[toolName]
    : undefined;
  return adapter
    ? adapter(toolName, args, sessionCwd)
    : { type: "tool", tool: toolName, args };
}

export function describeToolFallbackShape(toolName: string): DeltaItemShape {
  if (toolName === "edit" || toolName === "write") {
    return { type: "fileChange", changes: [] };
  }
  return { type: "tool", tool: toolName };
}

export function extractCommandOutputText(payload: unknown): string | undefined {
  return normalizeProviderCommandOutput({
    text: extractResultText(payload),
    emptyPlaceholders: NO_OUTPUT_PLACEHOLDERS,
  });
}

export function formatToolProgressMessage(
  toolName: string,
  partialResult: unknown,
): string {
  const text = extractResultText(partialResult).trim();
  return text.length > 0 ? text : `${toolName} progress update`;
}
