import path from "node:path";
import { toOptionalString } from "@cloudroom/provider-bridge-protocol/bridge-kit";
import { z } from "zod";
import type { AcpToolCallContent } from "./wire.js";

export interface AcpToolCallOperationInput {
  title?: string | undefined;
  kind?: string | undefined;
  content?: readonly AcpToolCallContent[] | undefined;
  locations?: readonly { path: string }[] | undefined;
  rawInput?: unknown;
}

export type AcpToolCallOperation =
  | { kind: "command"; command: string }
  | {
      kind: "file_change";
      changeKind: "update" | "delete";
      paths: readonly string[];
    }
  | { kind: "generic" };

export interface AcpToolCallPathOptions {
  cwd?: string | undefined;
}

export interface AcpToolCallOperationOptions extends AcpToolCallPathOptions {
  commandTitleInCodeTicks?: boolean | undefined;
}

const rawCommandFieldSchema = z.object({ command: z.string() }).passthrough();
const rawPathFieldsSchema = z
  .object({
    path: z.string().optional(),
    filePath: z.string().optional(),
    file_path: z.string().optional(),
    target_file: z.string().optional(),
  })
  .passthrough();

function hasText(candidate: string | undefined): candidate is string {
  return typeof candidate === "string" && candidate.trim().length > 0;
}

export function resolveAcpToolCallPath(
  rawPath: string,
  options: AcpToolCallPathOptions | undefined,
): string {
  const baseDir = options?.cwd;
  if (!baseDir || path.isAbsolute(rawPath) || rawPath.startsWith("~")) {
    return rawPath;
  }
  return path.resolve(baseDir, rawPath);
}

function unwrapSingleBacktickPair(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length > 2 &&
    trimmed.startsWith("`") &&
    trimmed.endsWith("`") &&
    trimmed.indexOf("`", 1) === trimmed.length - 1
  ) {
    return trimmed.slice(1, -1);
  }
  return raw;
}

export function extractAcpCommand(
  input: Pick<AcpToolCallOperationInput, "rawInput" | "title">,
  stripTitleTicks = false,
): string | undefined {
  const parsed = rawCommandFieldSchema.safeParse(input.rawInput);
  if (parsed.success && hasText(parsed.data.command)) {
    return parsed.data.command;
  }
  const title = toOptionalString(input.title);
  if (title === undefined) {
    return undefined;
  }
  return stripTitleTicks ? unwrapSingleBacktickPair(title) : title;
}

export function extractAcpToolCallPaths(
  input: Pick<AcpToolCallOperationInput, "content" | "locations" | "rawInput">,
  options?: AcpToolCallPathOptions,
): string[] {
  const collected: string[] = [];
  if (input.content) {
    for (const block of input.content) {
      if (block.type === "diff" && hasText(block.path)) {
        collected.push(resolveAcpToolCallPath(block.path, options));
      }
    }
  }
  if (input.locations) {
    for (const loc of input.locations) {
      if (hasText(loc.path)) {
        collected.push(resolveAcpToolCallPath(loc.path, options));
      }
    }
  }
  if (collected.length > 0) {
    return collected;
  }
  const parsed = rawPathFieldsSchema.safeParse(input.rawInput);
  if (!parsed.success) {
    return [];
  }
  const fields = parsed.data;
  const fallback = [
    fields.path,
    fields.filePath,
    fields.file_path,
    fields.target_file,
  ].find(hasText);
  return fallback ? [resolveAcpToolCallPath(fallback, options)] : [];
}

export function classifyAcpToolCall(
  input: AcpToolCallOperationInput,
  options?: AcpToolCallOperationOptions,
): AcpToolCallOperation {
  if (input.kind === "execute") {
    const command = extractAcpCommand(
      input,
      options?.commandTitleInCodeTicks === true,
    );
    if (command !== undefined) {
      return { kind: "command", command };
    }
  }
  const paths = extractAcpToolCallPaths(input, options);
  const containsDiff =
    input.content?.some((entry) => entry.type === "diff") ?? false;
  if (containsDiff || input.kind === "edit") {
    return { kind: "file_change", changeKind: "update", paths };
  }
  if (input.kind === "delete") {
    return { kind: "file_change", changeKind: "delete", paths };
  }
  return { kind: "generic" };
}

function normalizeScopePath(raw: string): string {
  const normalized = path.normalize(raw);
  if (normalized.length > 1 && normalized.endsWith(path.sep)) {
    return normalized.slice(0, -1);
  }
  return normalized;
}

export function resolveAcpFileChangeWriteScope(
  paths: readonly string[],
): string | null {
  const clean = paths.filter(hasText).map(normalizeScopePath);
  if (clean.length === 0) {
    return null;
  }
  let shortest = clean[0]!;
  for (let i = 1; i < clean.length; i += 1) {
    const current = clean[i]!;
    if (current.length < shortest.length) {
      shortest = current;
    }
  }
  const dirPrefix = shortest.endsWith(path.sep)
    ? shortest
    : `${shortest}${path.sep}`;
  for (const entry of clean) {
    if (entry !== shortest && !entry.startsWith(dirPrefix)) {
      return null;
    }
  }
  return shortest;
}
