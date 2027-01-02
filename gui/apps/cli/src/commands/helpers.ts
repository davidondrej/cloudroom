import { readFileSync, statSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import type { Command } from "commander";
import { reasoningLevelSchema, reasoningLevelValues, type ReasoningLevel } from "@cloudroom/domain";
import type { ResolvedId } from "../context-env.js";

export { type ResolvedId, requireThreadId, requireThreadIdOrSelf } from "../context-env.js";

export interface JsonOutputOptions {
  json?: boolean;
}

export const FREE_THREAD_LIMIT =
  "You reached the Free plan's limit of 10 new Cloud threads. Upgrade or buy credits at cloudroom.dev/billing, or run on Local.";
export const CLOUD_CREDIT_LIMIT =
  "You're out of Cloud Credits. Upgrade or buy credits at cloudroom.dev/billing, or run on Local.";

export function cloudStartWait(
  status: {
    waiting?: string | null;
    launchCap?: boolean;
    usageLimit?: boolean;
    starting?: boolean;
    sessionId?: string | null;
    error?: string | null;
    reconnecting?: boolean;
  } | null | undefined,
): string | null {
  const waiting = status?.waiting?.trim();
  if (waiting) return waiting;
  if (status && "launchCap" in status && status.launchCap === true) return FREE_THREAD_LIMIT;
  if (status && "usageLimit" in status && status.usageLimit === true) return CLOUD_CREDIT_LIMIT;
  if (status?.starting && status.sessionId === null && (status.error || status.reconnecting)) {
    return "Cloud start is still pending. Cloudroom will retry automatically.";
  }
  return null;
}

const MAX_TEXT_BYTES = 1024 * 1024;

export function outputJson(opts: JsonOutputOptions, payload: unknown): boolean {
  if (!opts.json) return false;
  console.log(JSON.stringify(payload, null, 2));
  return true;
}

function decodeStrictUtf8(buf: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    throw new Error("not UTF-8 text; save it as UTF-8");
  }
}

function loadUtf8File(filePath: string): string {
  const info = statSync(filePath);
  if (!info.isFile()) throw new Error("not a regular file");
  if (info.size > MAX_TEXT_BYTES) throw new Error("larger than 1 MB");
  return decodeStrictUtf8(readFileSync(filePath));
}

// Support file/stdin text inputs to bypass shell quoting and Windows argv length limits (#1220).
export async function readTextFileOrStdin(pathOrDash: string): Promise<string> {
  if (pathOrDash !== "-") return loadUtf8File(pathOrDash);
  if (process.stdin.isTTY) throw new Error("pipe the text to stdin");
  const parts: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > MAX_TEXT_BYTES) throw new Error("larger than 1 MB");
    parts.push(buf);
  }
  return decodeStrictUtf8(Buffer.concat(parts)).replace(/\r?\n$/u, "");
}

// Preserve multiline prompts that Windows cmd wrappers truncate or mangle on the command line (#974).
export function addPromptFileOption(cmd: Command): Command {
  const conflictMsg = "error: choose only one of --prompt and --prompt-file";
  return cmd
    .option("--prompt-file <path>", "Read --prompt from a UTF-8 file (use it for multiline prompts on Windows)")
    .on("option:prompt", () => {
      if (cmd.getOptionValue("promptFile") !== undefined) cmd.error(conflictMsg);
    })
    .on("option:prompt-file", (filePath: string) => {
      if (cmd.getOptionValue("prompt") !== undefined) cmd.error(conflictMsg);
      let text: string;
      try {
        text = loadUtf8File(filePath);
      } catch (err) {
        cmd.error(`error: --prompt-file ${filePath}: ${getErrorMessage(err)}`);
      }
      cmd.setOptionValueWithSource("prompt", text, "cli");
    });
}

export function collectOption(next: string, acc: string[]): string[] {
  return [...acc, next];
}

export function printThreadContextLabel(resolved: ResolvedId): void {
  if (resolved.source === "env") console.error(`Thread ${resolved.id} (from ROOM_THREAD_ID)`);
}

export async function confirmDestructiveAction(prompt: string): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("Refusing destructive action without an interactive terminal. Re-run with --yes to confirm.");
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const reply = (await rl.question(`${prompt} [y/N] `)).trim().toLowerCase();
    return reply === "y" || reply === "yes";
  } finally {
    rl.close();
  }
}

export function getErrorMessage(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const visited = new Set<Error>();
  const parts: string[] = [];
  const stack: Error[] = [err];

  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (visited.has(cur)) continue;
    visited.add(cur);
    if (cur.message) parts.push(cur.message);

    const nested: Error[] = [];
    if (cur.cause instanceof Error) nested.push(cur.cause);
    if (cur instanceof AggregateError) {
      for (const item of cur.errors) {
        if (item instanceof Error) nested.push(item);
      }
    }
    for (let i = nested.length - 1; i >= 0; i -= 1) stack.push(nested[i]!);
  }
  return parts.join(": ");
}

export function joinValues(items: readonly string[]): string {
  return items.map((v) => `'${v}'`).join(" or ");
}

export function parseReasoningLevel(raw: string | undefined): ReasoningLevel | undefined {
  if (raw === undefined) return undefined;
  const parsed = reasoningLevelSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  throw new Error(`Invalid reasoning level '${raw}'. Expected ${joinValues(reasoningLevelValues)}.`);
}

export function prependErrorContext(prefix: string, err: unknown): Error {
  return new Error(`${prefix}: ${getErrorMessage(err)}`);
}
