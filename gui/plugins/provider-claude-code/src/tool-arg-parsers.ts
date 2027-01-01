import {
  bashArgsSchema,
  toOptionalRecord,
  toOptionalString,
  type ThreadEventPlanStep,
} from "@cloudroom/plugin-sdk/provider-bridge";
import type { ClaudeFileEditArgs } from "./schemas.js";

export interface ParsedBashCommand {
  background: boolean;
  command: string;
  cwd: string | null;
  sandboxOverridden: boolean;
}

export interface DecodedSearchInput {
  path: string | undefined;
  pattern: string;
}

export interface DecodedMultiEditInput {
  edits: Array<{ new_string: string; old_string: string }>;
  file_path: string;
}

export interface DecodedNotebookEditInput {
  new_source: string | undefined;
  notebook_path: string;
}

export interface DecodedAgentInput {
  background: boolean;
  description: string | undefined;
  model: string | undefined;
  prompt: string | undefined;
  subagentType: string | undefined;
}

function readOptionalStringField(
  record: Record<string, unknown>,
  key: string,
): { ok: true; value: string | undefined } | { ok: false } {
  const raw = record[key];
  if (raw === undefined) return { ok: true, value: undefined };
  return typeof raw === "string" ? { ok: true, value: raw } : { ok: false };
}

function readOptionalBooleanField(
  record: Record<string, unknown>,
  key: string,
): { ok: true; value: boolean | undefined } | { ok: false } {
  const raw = record[key];
  if (raw === undefined) return { ok: true, value: undefined };
  return typeof raw === "boolean" ? { ok: true, value: raw } : { ok: false };
}

export function decodeReadTarget(input: unknown): string | undefined {
  const rec = toOptionalRecord(input);
  if (!rec) return undefined;
  const filePath = readOptionalStringField(rec, "file_path");
  const path = readOptionalStringField(rec, "path");
  if (!filePath.ok || !path.ok) return undefined;
  return toOptionalString(filePath.value) ?? toOptionalString(path.value);
}

export function decodeSearchInput(input: unknown): DecodedSearchInput | null {
  const rec = toOptionalRecord(input);
  if (!rec) return null;
  const pattern = readOptionalStringField(rec, "pattern");
  const path = readOptionalStringField(rec, "path");
  if (!pattern.ok || !path.ok) return null;
  const query = toOptionalString(pattern.value);
  if (!query) return null;
  return { path: toOptionalString(path.value), pattern: query };
}

export function decodeMultiEditInput(
  input: unknown,
): DecodedMultiEditInput | null {
  const rec = toOptionalRecord(input);
  if (!rec || typeof rec.file_path !== "string" || !Array.isArray(rec.edits)) {
    return null;
  }
  const edits: Array<{ new_string: string; old_string: string }> = [];
  for (const entry of rec.edits) {
    const item = toOptionalRecord(entry);
    if (
      !item ||
      typeof item.old_string !== "string" ||
      typeof item.new_string !== "string"
    ) {
      return null;
    }
    edits.push({ new_string: item.new_string, old_string: item.old_string });
  }
  return { edits, file_path: rec.file_path };
}

export function decodeNotebookEditInput(
  input: unknown,
): DecodedNotebookEditInput | null {
  const rec = toOptionalRecord(input);
  if (!rec || typeof rec.notebook_path !== "string") return null;
  const newSource = readOptionalStringField(rec, "new_source");
  if (!newSource.ok) return null;
  return { new_source: newSource.value, notebook_path: rec.notebook_path };
}

export function decodeAgentToolInput(input: unknown): DecodedAgentInput | null {
  const rec = toOptionalRecord(input);
  if (!rec) return null;
  const description = readOptionalStringField(rec, "description");
  const model = readOptionalStringField(rec, "model");
  const prompt = readOptionalStringField(rec, "prompt");
  const subagentType = readOptionalStringField(rec, "subagent_type");
  const runInBg = readOptionalBooleanField(rec, "run_in_background");
  if (
    !description.ok ||
    !model.ok ||
    !prompt.ok ||
    !subagentType.ok ||
    !runInBg.ok
  ) {
    return null;
  }
  return {
    background: runInBg.value === true,
    description: toOptionalString(description.value),
    model: toOptionalString(model.value),
    prompt: toOptionalString(prompt.value),
    subagentType: toOptionalString(subagentType.value),
  };
}

export function parseClaudeBashCommand(
  input: unknown,
): ParsedBashCommand | null {
  const base = bashArgsSchema.safeParse(input);
  if (!base.success) return null;
  const command = toOptionalString(base.data.command);
  if (!command) return null;
  const rec = toOptionalRecord(input);
  const bg = rec ? readOptionalBooleanField(rec, "run_in_background") : null;
  const unsandbox = rec
    ? readOptionalBooleanField(rec, "dangerouslyDisableSandbox")
    : null;
  const extrasValid = bg?.ok === true && unsandbox?.ok === true;
  return {
    background: extrasValid && bg.value === true,
    command,
    cwd: toOptionalString(base.data.cwd) ?? null,
    sandboxOverridden: extrasValid && unsandbox.value === true,
  };
}

export function getClaudeFileEditPath(args: ClaudeFileEditArgs): string | null {
  return args.file_path ?? args.path ?? null;
}

const MCP_TOOL_NAME_PREFIX = "mcp__";
const LINE_TERMINATOR_RE = /[\n\r\u2028\u2029]/;

export function parseClaudeMcpToolName(
  toolName: string,
): { server: string; tool: string } | null {
  if (
    !toolName.startsWith(MCP_TOOL_NAME_PREFIX) ||
    LINE_TERMINATOR_RE.test(toolName)
  ) {
    return null;
  }
  const separator = toolName.indexOf("__", MCP_TOOL_NAME_PREFIX.length + 1);
  if (separator < 0 || separator + 2 >= toolName.length) return null;
  return {
    server: toolName.slice(MCP_TOOL_NAME_PREFIX.length, separator),
    tool: toolName.slice(separator + 2),
  };
}

const TODO_STATUS_BY_RAW = new Map<
  string,
  NonNullable<ThreadEventPlanStep["status"]>
>([
  ["completed", "completed"],
  ["in_progress", "active"],
  ["pending", "pending"],
]);

export function todoWritePlanSteps(
  args: unknown,
): ThreadEventPlanStep[] | null {
  const rec = toOptionalRecord(args);
  if (!rec || !Array.isArray(rec.todos)) return null;

  const steps: ThreadEventPlanStep[] = [];
  for (const raw of rec.todos) {
    const item = toOptionalRecord(raw);
    if (
      !item ||
      typeof item.content !== "string" ||
      typeof item.status !== "string"
    ) {
      return null;
    }
    const activeForm = readOptionalStringField(item, "activeForm");
    if (!activeForm.ok) return null;

    const status = TODO_STATUS_BY_RAW.get(item.status);
    if (status === undefined) continue;
    const text = (
      status === "active" && activeForm.value !== undefined
        ? activeForm.value
        : item.content
    ).trim();
    if (text.length > 0) steps.push({ step: text, status });
  }
  return steps;
}

export function stripClaudeAgentOutputMetadata(output: string): string {
  const kept: string[] = [];
  for (const rawLine of output.split("\n")) {
    const line = rawLine.trimEnd();
    if (line.startsWith("agentId:") || line.startsWith("<usage>")) continue;
    kept.push(line);
  }
  return kept.join("\n").trim();
}
