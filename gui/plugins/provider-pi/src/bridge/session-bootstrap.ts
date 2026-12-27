import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { experimental_buildBridgeToolCallContent as buildBridgeToolCallContent } from "@cloudroom/plugin-sdk/provider-bridge";
import type { SequencedRpcEvent } from "./session-event-sequencer.js";

export interface DynamicToolDefinition {
  name: string;
  description: string;
  inputSchema: unknown;
}

export interface PiRpcSessionOptions {
  commandGuardEnabled?: boolean;
  cwd: string;
  model?: { provider: string; id: string };
  thinkingLevel?: string;
  additionalSkillPaths?: readonly string[];
  shellEnvOverrides?: Record<string, string>;
  dynamicTools?: readonly DynamicToolDefinition[];
  sessionFilePath: string;
  sessionDir: string;
  systemPrompt?: string;
  appendSystemPrompt?: string;
  scratchDir: string;
  extensionPath: string;
  recordThreadId: string;
  noSession?: boolean;
  /** Local models to register instead of discovering them at spawn. */
  localProvidersEnv?: string;
  onExtensionUiRequest?: (request: Record<string, unknown>) => void;
}

export type ToolCallForwarder = (
  toolName: string,
  args: Record<string, unknown>,
) => Promise<
  Parameters<typeof buildBridgeToolCallContent>[0] & { isError?: boolean }
>;

export type PiRpcEvent = SequencedRpcEvent;

export interface PiPromptRunOutcome {
  error?: unknown;
}

export interface PiInputDispatch {
  consumed: Promise<void>;
  settled: Promise<PiPromptRunOutcome | null>;
}

export interface PiRpcSessionState {
  model?: { provider?: string; id?: string; contextWindow?: number };
  thinkingLevel?: string;
  isStreaming: boolean;
  isCompacting: boolean;
  sessionFile?: string;
}

export type ConstructionAttemptResult =
  | { ok: true }
  | { ok: false; error: Error };

export interface DeferredSignal {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
}

export const TRANSIENT_RETRY_LIMIT = 8;
const TRANSIENT_RETRY_DELAY_MS = 250;

export function makeDeferred(): DeferredSignal {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  void promise.catch(() => undefined);
  return { promise, resolve, reject };
}

export function sleepJitteredRetry(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new Error("Pi session stopped"));
  }
  const delayMs = TRANSIENT_RETRY_DELAY_MS * (1 + Math.random());
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Pi session stopped"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Pi crashes at startup if another child holds the shared agent-dir lock (#2154).
 * Colored stderr (FORCE_COLOR) can wrap `'ELOCKED'` in ANSI escape sequences.
 */
export function isPiLockContention(stderr: string): boolean {
  const plain = stderr.replace(/\u001b\[[\d;]*m/gu, "");
  return (
    plain.includes("Lock file is already being held") ||
    plain.includes("code: 'ELOCKED'")
  );
}

export async function runPiTransientAuthConstruction(args: {
  attempt: (isLastAttempt: boolean) => Promise<ConstructionAttemptResult>;
  discardFailedAttempt: () => void;
  isClosed: () => boolean;
  waitBeforeRetry: () => Promise<void>;
}): Promise<void> {
  for (let idx = 0; ; idx += 1) {
    const finalTry = idx >= TRANSIENT_RETRY_LIMIT;
    const outcome = await args.attempt(finalTry);
    if (outcome.ok) return;
    if (finalTry || args.isClosed()) throw outcome.error;
    args.discardFailedAttempt();
    await args.waitBeforeRetry();
    if (args.isClosed()) throw outcome.error;
  }
}

export interface StagedSessionFiles {
  readonly toolsFile: string;
  readonly promptArgs: string[];
  cleanup(): void;
}

export function stageSessionScratchFiles(
  options: PiRpcSessionOptions,
): StagedSessionFiles {
  const stamp = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const toolsFile = join(options.scratchDir, `pi-tools-${stamp}.json`);
  mkdirSync(dirname(toolsFile), { recursive: true, mode: 0o700 });
  writeFileSync(
    toolsFile,
    JSON.stringify({
      tools: options.dynamicTools ?? [],
      commandGuardEnabled: options.commandGuardEnabled !== false,
    }),
    "utf8",
  );

  const promptArgs: string[] = [];
  const files: string[] = [toolsFile];
  if (options.systemPrompt !== undefined) {
    const sysPath = join(options.scratchDir, `pi-system-${stamp}.md`);
    writeFileSync(sysPath, options.systemPrompt, "utf8");
    promptArgs.push("--system-prompt", sysPath);
    files.push(sysPath);
  }
  if (options.appendSystemPrompt !== undefined) {
    const appendPath = join(options.scratchDir, `pi-append-${stamp}.md`);
    writeFileSync(appendPath, options.appendSystemPrompt, "utf8");
    promptArgs.push("--append-system-prompt", appendPath);
    files.push(appendPath);
  }

  return {
    toolsFile,
    promptArgs,
    cleanup: () => {
      for (const file of files) rmSync(file, { force: true });
    },
  };
}

export function buildSessionSpawnArgs(
  options: PiRpcSessionOptions,
  promptArgs: readonly string[],
): string[] {
  const args: string[] = ["--mode", "rpc"];
  if (options.noSession) {
    args.push("--no-session");
  } else {
    mkdirSync(dirname(options.sessionFilePath), { recursive: true });
    args.push("--session", options.sessionFilePath);
  }
  args.push(
    "--session-dir",
    options.sessionDir,
    "--extension",
    options.extensionPath,
    ...promptArgs,
  );
  for (const skillPath of options.additionalSkillPaths ?? []) {
    args.push("--skill", skillPath);
  }
  if (options.model) {
    args.push("--model", `${options.model.provider}/${options.model.id}`);
  }
  if (options.thinkingLevel) {
    args.push("--thinking", options.thinkingLevel);
  }
  return args;
}

export function verifySessionModel(
  desired: PiRpcSessionOptions["model"],
  state: PiRpcSessionState,
): ConstructionAttemptResult {
  if (state.model?.provider === "unknown") {
    return {
      ok: false,
      error: new Error("Pi has no authenticated model provider available."),
    };
  }
  if (
    desired &&
    (state.model?.provider !== desired.provider ||
      state.model?.id !== desired.id)
  ) {
    const chosen = state.model?.id
      ? ` (it chose "${String(state.model.provider)}/${String(state.model.id)}")`
      : "";
    return {
      ok: false,
      error: new Error(
        `Pi did not start with model "${desired.provider}/${desired.id}"${chosen}. Check that the provider is authenticated.`,
      ),
    };
  }
  return { ok: true };
}

export function extractRunOutcome(event: PiRpcEvent): PiPromptRunOutcome {
  if (typeof event["recoveryError"] === "string") {
    return { error: new Error(event["recoveryError"]) };
  }
  const messages = Array.isArray(event["messages"]) ? event["messages"] : [];
  const last = messages[messages.length - 1] as
    | { role?: unknown; stopReason?: unknown; errorMessage?: unknown }
    | undefined;
  if (
    last?.role === "assistant" &&
    last.stopReason === "error" &&
    typeof last.errorMessage === "string"
  ) {
    return { error: new Error(last.errorMessage) };
  }
  return {};
}
