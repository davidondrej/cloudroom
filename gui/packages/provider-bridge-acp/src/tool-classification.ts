import type {
  DeltaFileChange,
  DeltaItemShape,
  DeltaPresentation,
} from "@cloudroom/provider-bridge-protocol";
import {
  REASONING_PRESENTATION,
  extractResultText,
  fileReadPresentation,
  searchPresentation,
  toOptionalString,
  toolPresentation,
  webFetchPresentation,
} from "@cloudroom/provider-bridge-protocol/bridge-kit";
import { z } from "zod";
import {
  commandPresentation,
  fileChangePresentation,
  toolKindPresentation,
  type AcpFileChangeVerb,
} from "./presentation.js";
import {
  classifyAcpToolCall as classifyOperation,
  extractAcpToolCallPaths,
  resolveAcpToolCallPath,
  type AcpToolCallOperation,
  type AcpToolCallPathOptions,
} from "./tool-call-operation.js";
import { extractAcpContentText, type AcpToolCallUpdateEvent } from "./wire.js";

export interface AcpClassifiedToolCall {
  item: DeltaItemShape;
  presentation: DeltaPresentation;
}

export interface AcpInjectedTool {
  name: string;
  presentation?: DeltaPresentation;
}

export interface AcpCommandResult {
  exitCode?: number;
  output?: string;
}

export const ACP_TOOL_PAYLOAD_MAX_CHARS = 64 * 1024;

const INJECTED_SERVER_NAME = "room";
const BASE64_IMAGE_DATA_URI =
  /data:image\/[a-z0-9.+-]+(?:;[^,]*)?;base64,[a-z0-9+/_=-]+/giu;
const SINGLE_TICKED_SPAN = /^[^`]*`([^`\n]+)`[^`]*$/;
const HTTP_URL_MATCH = /https?:\/\/[^\s`'"<>]+/g;

export const commandRawOutputSchema = z
  .object({
    exitCode: z.number().int().nullable().optional(),
    exit_code: z.number().int().nullable().optional(),
    stdout: z.string().optional(),
    stderr: z.string().optional(),
    output_for_prompt: z.string().optional(),
    signal: z.string().nullable().optional(),
    timed_out: z.boolean().optional(),
  })
  .passthrough();

type ParsedCommandRawOutput = z.infer<typeof commandRawOutputSchema>;

const nonBlankOptionalString = z
  .string()
  .optional()
  .transform((v) => (v !== undefined && v.trim().length > 0 ? v : undefined));

const searchInputSchema = z
  .object({
    pattern: nonBlankOptionalString,
    query: nonBlankOptionalString,
    regex: nonBlankOptionalString,
    glob: nonBlankOptionalString,
    globPattern: nonBlankOptionalString,
    path: nonBlankOptionalString,
    directory: nonBlankOptionalString,
  })
  .passthrough();

const fetchInputSchema = z
  .object({
    url: nonBlankOptionalString,
    uri: nonBlankOptionalString,
  })
  .passthrough();

const thinkInputSchema = z
  .object({
    thought: nonBlankOptionalString,
    thinking: nonBlankOptionalString,
  })
  .passthrough();

function stripInlineImageUris(text: string): string {
  return text.replace(BASE64_IMAGE_DATA_URI, "[image]");
}

function scrubNestedPayload(input: unknown): unknown {
  if (typeof input === "string") {
    return stripInlineImageUris(input);
  }
  if (Array.isArray(input)) {
    return input.map(scrubNestedPayload);
  }
  if (input !== null && typeof input === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(input)) {
      out[key] = scrubNestedPayload(val);
    }
    return out;
  }
  return input;
}

function truncateOverBudget(text: string): string {
  if (text.length <= ACP_TOOL_PAYLOAD_MAX_CHARS) {
    return text;
  }
  const omitted = text.length - ACP_TOOL_PAYLOAD_MAX_CHARS;
  return `${text.slice(0, ACP_TOOL_PAYLOAD_MAX_CHARS)}\n…[${omitted.toLocaleString("en-US")} more characters truncated]`;
}

export function boundAcpToolPayload(value: unknown): unknown {
  if (value === undefined) {
    return undefined;
  }
  const clean = scrubNestedPayload(value);
  const encoded = JSON.stringify(clean);
  if (encoded === undefined) {
    return undefined;
  }
  if (encoded.length <= ACP_TOOL_PAYLOAD_MAX_CHARS) {
    return clean;
  }
  const textForm = typeof clean === "string" ? clean : extractResultText(clean);
  return truncateOverBudget(textForm);
}

function boundToolArgsObject(
  value: unknown,
): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const bounded = boundAcpToolPayload(value);
  if (typeof bounded === "string") {
    return { truncated: bounded };
  }
  if (
    bounded !== null &&
    typeof bounded === "object" &&
    !Array.isArray(bounded)
  ) {
    return bounded as Record<string, unknown>;
  }
  return undefined;
}

function readContentBlocksText(
  event: AcpToolCallUpdateEvent,
): string | undefined {
  if (!event.content) {
    return undefined;
  }
  const parts: string[] = [];
  for (const item of event.content) {
    if (item.type === "content") {
      const text = extractAcpContentText(item.content);
      if (text) {
        parts.push(text);
      }
    }
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

export function extractAcpToolCallOutputText(
  event: AcpToolCallUpdateEvent,
): string | undefined {
  const fromBlocks = readContentBlocksText(event);
  if (fromBlocks !== undefined) {
    return fromBlocks;
  }
  if (event.rawOutput === undefined) {
    return undefined;
  }
  const fallback = stripInlineImageUris(
    extractResultText(event.rawOutput),
  ).trim();
  return fallback.length > 0 ? fallback : undefined;
}

function nonEmpty(value: string | undefined): string | undefined {
  return value && value.length > 0 ? value : undefined;
}

function mergeStdStreams(stdout: string, stderr: string): string | undefined {
  if (!stdout && !stderr) {
    return undefined;
  }
  if (!stdout) {
    return stderr;
  }
  if (!stderr) {
    return stdout;
  }
  return stdout.endsWith("\n") ? `${stdout}${stderr}` : `${stdout}\n${stderr}`;
}

function resolveCommandOutputText(
  event: AcpToolCallUpdateEvent,
  raw: ParsedCommandRawOutput | undefined,
): { found: boolean; text: string | undefined } {
  const fromBlocks = readContentBlocksText(event);
  if (fromBlocks !== undefined) {
    return { found: true, text: fromBlocks };
  }
  if (typeof event.rawOutput === "string") {
    return {
      found: true,
      text: nonEmpty(stripInlineImageUris(event.rawOutput).trim()),
    };
  }
  if (!raw) {
    return { found: false, text: undefined };
  }
  if (raw.stdout !== undefined || raw.stderr !== undefined) {
    return {
      found: true,
      text: mergeStdStreams(raw.stdout ?? "", raw.stderr ?? ""),
    };
  }
  if (raw.output_for_prompt !== undefined) {
    return { found: true, text: nonEmpty(raw.output_for_prompt) };
  }
  return { found: false, text: undefined };
}

export function extractAcpStreamedCommandOutput(
  event: AcpToolCallUpdateEvent,
): string | undefined {
  const checked = commandRawOutputSchema.safeParse(event.rawOutput);
  const resolved = resolveCommandOutputText(
    event,
    checked.success ? checked.data : undefined,
  );
  return resolved.text !== undefined
    ? stripInlineImageUris(resolved.text)
    : undefined;
}

export function extractAcpCommandResult(
  event: AcpToolCallUpdateEvent,
): AcpCommandResult {
  const checked = commandRawOutputSchema.safeParse(event.rawOutput);
  const raw = checked.success ? checked.data : undefined;
  const exitCode = raw?.exitCode ?? raw?.exit_code ?? undefined;
  const resolved = resolveCommandOutputText(event, raw);
  let output = resolved.found
    ? resolved.text
    : extractAcpToolCallOutputText(event);

  const annotations: string[] = [];
  if (raw?.timed_out === true) {
    annotations.push("[timed out]");
  }
  if (raw?.signal) {
    annotations.push(`[signal ${raw.signal}]`);
  }
  if (annotations.length > 0) {
    const prefix = output ?? "";
    const sep = prefix.length > 0 && !prefix.endsWith("\n") ? "\n" : "";
    output = `${prefix}${sep}${annotations.join(" ")}`;
  }

  const result: AcpCommandResult = {};
  if (exitCode !== undefined) {
    result.exitCode = exitCode;
  }
  if (output !== undefined) {
    result.output = stripInlineImageUris(output);
  }
  return result;
}

export function isInjectedToolCandidate(
  event: AcpToolCallUpdateEvent,
): boolean {
  if (event.kind !== undefined && event.kind !== "other") {
    return false;
  }
  return classifyOperation(event).kind === "generic";
}

function summarizeFileChanges(
  event: AcpToolCallUpdateEvent,
  op: Extract<AcpToolCallOperation, { kind: "file_change" }>,
  options: AcpToolCallPathOptions | undefined,
): AcpClassifiedToolCall {
  const changes: DeltaFileChange[] = [];
  for (const entry of event.content ?? []) {
    if (entry.type !== "diff") {
      continue;
    }
    const oldText = entry.oldText ?? undefined;
    changes.push({
      path: resolveAcpToolCallPath(entry.path, options),
      kind: oldText === undefined ? "add" : "update",
      ...(oldText !== undefined ? { oldText } : {}),
      newText: entry.newText,
    });
  }
  if (changes.length === 0 && op.paths[0] !== undefined) {
    changes.push({ path: op.paths[0], kind: op.changeKind });
  }
  let verb: AcpFileChangeVerb = op.changeKind;
  if (changes.length > 0) {
    if (changes.every((c) => c.kind === "add")) {
      verb = "add";
    } else if (changes.every((c) => c.kind === "delete")) {
      verb = "delete";
    } else {
      verb = "update";
    }
  }
  return {
    item: { type: "fileChange", changes },
    presentation: fileChangePresentation({
      verb,
      paths: changes.map((c) => c.path),
    }),
  };
}

function extractSingleTickedPath(
  title: string | undefined,
): string | undefined {
  if (!title) {
    return undefined;
  }
  const match = SINGLE_TICKED_SPAN.exec(title);
  const candidate = match?.[1]?.trim();
  if (
    candidate &&
    (candidate.startsWith("/") ||
      candidate.startsWith("~") ||
      candidate.startsWith("."))
  ) {
    return candidate;
  }
  return undefined;
}

function extractSingleUrl(title: string | undefined): string | undefined {
  if (!title) {
    return undefined;
  }
  const matches = title.match(HTTP_URL_MATCH);
  return matches && matches.length === 1 ? matches[0] : undefined;
}

function buildToolFields(
  event: AcpToolCallUpdateEvent,
): Pick<
  Extract<DeltaItemShape, { type: "tool" }>,
  "args" | "result" | "error"
> {
  const fields: Pick<
    Extract<DeltaItemShape, { type: "tool" }>,
    "args" | "result" | "error"
  > = {};
  const args = boundToolArgsObject(event.rawInput);
  if (args !== undefined) {
    fields.args = args;
  }
  const result = boundAcpToolPayload(event.rawOutput);
  if (result !== undefined) {
    fields.result = result;
  }
  if (event.status === "failed") {
    const error = extractAcpToolCallOutputText(event);
    if (error !== undefined) {
      fields.error = error;
    }
  }
  return fields;
}

export function genericToolItem(
  event: AcpToolCallUpdateEvent,
  title: string | undefined,
): AcpClassifiedToolCall {
  const name = toOptionalString(event.name);
  return {
    item: {
      type: "tool",
      tool: name ?? event.rawKind ?? event.kind ?? "tool",
      ...buildToolFields(event),
    },
    presentation: toolKindPresentation({ kind: event.kind, name, title }),
  };
}

export function classifyAcpToolCall(
  event: AcpToolCallUpdateEvent,
  injected?: AcpInjectedTool,
  options?: AcpToolCallPathOptions,
): AcpClassifiedToolCall {
  if (injected !== undefined && isInjectedToolCandidate(event)) {
    return {
      item: {
        type: "tool",
        tool: injected.name,
        server: INJECTED_SERVER_NAME,
        ...buildToolFields(event),
      },
      presentation: injected.presentation ?? toolPresentation(injected.name),
    };
  }

  const operation = classifyOperation(event, options);
  if (operation.kind === "command") {
    const cwd = toOptionalString(options?.cwd);
    if (cwd !== undefined) {
      return {
        item: { type: "command", command: operation.command, cwd },
        presentation: commandPresentation(operation.command),
      };
    }
  }
  if (operation.kind === "file_change") {
    return summarizeFileChanges(event, operation, options);
  }

  const title = toOptionalString(event.title);
  if (event.kind === "read") {
    const targetPath =
      extractAcpToolCallPaths(event, options)[0] ??
      extractSingleTickedPath(title);
    if (targetPath !== undefined) {
      return {
        item: { type: "fileRead", path: targetPath },
        presentation: fileReadPresentation(targetPath),
      };
    }
    return genericToolItem(event, title);
  }

  if (event.kind === "search") {
    const parsed = searchInputSchema.safeParse(event.rawInput);
    if (parsed.success) {
      const data = parsed.data;
      const contentTerm = data.pattern ?? data.query ?? data.regex;
      const pathTerm = data.glob ?? data.globPattern;
      const query = contentTerm ?? pathTerm;
      if (query !== undefined) {
        const mode = contentTerm !== undefined ? "content" : "path";
        const root = data.path ?? data.directory;
        return {
          item: {
            type: "search",
            mode,
            query,
            ...(root !== undefined ? { path: root } : {}),
          },
          presentation: searchPresentation({ mode, query }),
        };
      }
    }
    return genericToolItem(event, title);
  }

  if (event.kind === "fetch") {
    const parsed = fetchInputSchema.safeParse(event.rawInput);
    const url =
      (parsed.success ? (parsed.data.url ?? parsed.data.uri) : undefined) ??
      extractSingleUrl(title);
    if (url !== undefined) {
      return {
        item: { type: "webFetch", url, pattern: null },
        presentation: webFetchPresentation(url),
      };
    }
    return genericToolItem(event, title);
  }

  if (event.kind === "think") {
    const parsed = thinkInputSchema.safeParse(event.rawInput);
    const thought =
      extractAcpToolCallOutputText(event) ??
      (parsed.success
        ? (parsed.data.thought ?? parsed.data.thinking)
        : undefined);
    return {
      item: {
        type: "reasoning",
        summary: [],
        content: thought !== undefined ? [thought] : [],
      },
      presentation: REASONING_PRESENTATION,
    };
  }

  return genericToolItem(event, title);
}
