import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import type {
  ExperimentalAiInferenceCompleteInput,
  ExperimentalAiInferenceCompleteOutput,
  ExperimentalAiServiceErrorCode,
} from "@cloudroom/plugin-sdk/ai-services";
import {
  experimental_findCliExecutable,
  experimental_killPortableProcess,
  experimental_spawnPortableProcess,
  withoutBridgeRuntimeEnv,
} from "@cloudroom/plugin-sdk/provider-bridge";

type InferenceValue = Extract<
  ExperimentalAiInferenceCompleteOutput,
  { ok: true }
>["value"];

interface AgyResultPayload {
  conversation_id?: unknown;
  status?: unknown;
  response?: unknown;
  error?: unknown;
  structured_output?: unknown;
}

const AGY_NO_AUTO_UPDATE = { AGY_CLI_DISABLE_AUTO_UPDATE: "true" } as const;
const MIN_CLEAN_VERSION = [1, 5, 19] as const;
const VERSION_TIMEOUT_MS = 5_000;
const KILL_GRACE_MS = 2_000;
const supportedVersionCache = new Map<string, boolean>();

function failure(
  code: ExperimentalAiServiceErrorCode,
  message: string,
): ExperimentalAiInferenceCompleteOutput {
  return { ok: false, code, message };
}

function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform === "win32") {
    void experimental_killPortableProcess(child, signal);
    return;
  }
  if (child.pid && child.pid > 0) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {}
  }
  child.kill(signal);
}

function isSupportedVersion(raw: string): boolean {
  const match = /\b(\d+)\.(\d+)\.(\d+)\b/u.exec(raw);
  if (!match) return false;
  const [major, minor, patch] = [
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
  ];
  const [minMajor, minMinor, minPatch] = MIN_CLEAN_VERSION;
  return (
    major > minMajor ||
    (major === minMajor &&
      (minor > minMinor || (minor === minMinor && patch >= minPatch)))
  );
}

async function supportsConversationClean(
  command: string,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  const cached = supportedVersionCache.get(command);
  if (cached !== undefined) return cached;
  const output = await new Promise<string | null>((resolve) => {
    const child = experimental_spawnPortableProcess({
      command,
      args: ["--version"],
      cwd: os.tmpdir(),
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let text = "";
    let done = false;
    const finish = (value: string | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      void experimental_killPortableProcess(child, "SIGKILL");
      finish(null);
    }, VERSION_TIMEOUT_MS);
    timer.unref();
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      text += chunk;
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      text += chunk;
    });
    child.once("error", () => finish(null));
    child.once("close", (code) => finish(code === 0 ? text : null));
  });
  if (output === null) return false;
  const ok = isSupportedVersion(output);
  supportedVersionCache.set(command, ok);
  return ok;
}

function parseStreamEvents(stdout: string): {
  conversationId: string | null;
  result: AgyResultPayload | undefined;
} {
  let conversationId: string | null = null;
  let result: AgyResultPayload | undefined;
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(trimmed) as {
        event?: unknown;
        conversation_id?: unknown;
        result?: AgyResultPayload;
      };
      if (
        parsed.event === "init" &&
        typeof parsed.conversation_id === "string"
      ) {
        conversationId = parsed.conversation_id;
      } else if (parsed.event === "result" && parsed.result) {
        result = parsed.result;
        if (typeof parsed.result.conversation_id === "string") {
          conversationId = parsed.result.conversation_id;
        }
      }
    } catch {}
  }
  return { conversationId, result };
}

function extractOutcome(
  result: AgyResultPayload | undefined,
  model: string,
): ExperimentalAiInferenceCompleteOutput {
  if (!result) {
    return failure("invalid_response", "Antigravity returned no JSON result.");
  }
  if (result.status !== "SUCCESS") {
    const message =
      typeof result.error === "string" && result.error.trim()
        ? result.error.trim()
        : `Antigravity returned status ${String(result.status ?? "unknown")}.`;
    return failure("request_failed", message);
  }
  let value = result.structured_output;
  if (!value && typeof result.response === "string") {
    const start = result.response.indexOf("{");
    const end = result.response.lastIndexOf("}");
    if (start !== -1 && end > start) {
      try {
        value = JSON.parse(result.response.slice(start, end + 1));
      } catch {}
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return failure(
      "invalid_response",
      "Antigravity returned no structured result.",
    );
  }
  return { ok: true, model, value: value as InferenceValue };
}

function cleanConversation(
  command: string,
  conversationId: string | null,
  env: NodeJS.ProcessEnv,
): void {
  if (!conversationId || !/^[\w-]{8,128}$/u.test(conversationId)) return;
  try {
    const cleaner = experimental_spawnPortableProcess({
      command,
      args: ["conversations", "clean", "--yes", conversationId],
      cwd: os.tmpdir(),
      env,
      stdio: "ignore",
      windowsHide: true,
    });
    cleaner.once("error", () => {});
    cleaner.unref();
  } catch {}
}

/** One-shot structured inference through the signed-in `agy` CLI. */
export async function completeAntigravityInference(
  input: ExperimentalAiInferenceCompleteInput,
  signal?: AbortSignal,
  tempDir?: string,
): Promise<ExperimentalAiInferenceCompleteOutput> {
  if (signal?.aborted) {
    return failure("request_failed", "Antigravity request was cancelled.");
  }
  const command = experimental_findCliExecutable("agy");
  if (!command) {
    return failure(
      "service_unavailable",
      "Antigravity CLI (`agy`) is not installed.",
    );
  }
  const env: NodeJS.ProcessEnv = {
    ...withoutBridgeRuntimeEnv(process.env),
    ...input.env,
    ...AGY_NO_AUTO_UPDATE,
  };
  // `agy conversations clean` landed in 1.5.19; older CLIs would accumulate helper chats.
  if (!(await supportsConversationClean(command, env))) {
    return failure(
      "service_unavailable",
      "Antigravity CLI 1.5.19+ is required for helper inference.",
    );
  }
  if (signal?.aborted) {
    return failure("request_failed", "Antigravity request was cancelled.");
  }

  const workDir = tempDir ?? os.tmpdir();
  const schema = JSON.stringify(input.outputSchema);
  // `--json-schema` adds a second model round (~2-3s). Without a folder, asking for JSON in the prompt avoids it.
  const schemaPath = input.folder
    ? path.join(workDir, `agy-schema-${randomUUID()}.json`)
    : null;
  if (schemaPath) await writeFile(schemaPath, schema, "utf8");
  const prompt = schemaPath
    ? input.prompt
    : `Answer with only a JSON object that matches this JSON schema. No other text, no code fence.\n${schema}\n\n${input.prompt}`;

  const deny = [
    ...(input.folder ? [] : ["read_file(*)"]),
    "write_file(*)",
    "command(*)",
    "read_url(*)",
    "execute_url(*)",
    "mcp(*)",
  ];

  try {
    return await new Promise<ExperimentalAiInferenceCompleteOutput>(
      (resolve) => {
        const hasEffortSuffix =
          /(?:-(?:none|low|medium|high|xhigh|max))$/u.test(input.model);
        const args = [
          "--input-format",
          "stream-json",
          "--output-format",
          "stream-json",
          "--model",
          input.model,
          ...(hasEffortSuffix || input.reasoningEffort === "none"
            ? []
            : ["--effort", input.reasoningEffort]),
          ...(schemaPath ? ["--json-schema", schemaPath] : []),
          "--disable-slash-commands",
          "--settings",
          JSON.stringify({
            toolPermission: "strict",
            permissions: { deny },
          }),
        ];
        const child = experimental_spawnPortableProcess({
          command,
          args,
          cwd: input.folder ?? workDir,
          env,
          stdio: ["pipe", "pipe", "pipe"],
          detached: process.platform !== "win32",
          windowsHide: true,
        });

        let stdout = "";
        let stderr = "";
        let conversationId: string | null = null;
        let settled = false;
        let cleaned = false;
        let killGraceTimer: ReturnType<typeof setTimeout> | null = null;
        const cleanup = () => {
          if (cleaned || !conversationId) return;
          cleaned = true;
          cleanConversation(command, conversationId, env);
        };
        const finish = (outcome: ExperimentalAiInferenceCompleteOutput) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          resolve(outcome);
        };
        const onAbort = () => {
          killGroup(child, "SIGKILL");
          finish(
            failure("request_failed", "Antigravity request was cancelled."),
          );
        };
        const timer = setTimeout(() => {
          killGroup(child, "SIGKILL");
          finish(
            failure(
              "timeout",
              `Antigravity did not answer within ${input.timeoutMs}ms.`,
            ),
          );
        }, input.timeoutMs);
        timer.unref();
        signal?.addEventListener("abort", onAbort, { once: true });

        child.stdout?.setEncoding("utf8");
        child.stdout?.on("data", (chunk: string) => {
          stdout += chunk;
          const parsed = parseStreamEvents(stdout);
          if (parsed.conversationId) conversationId = parsed.conversationId;
          if (!settled && parsed.result) {
            finish(extractOutcome(parsed.result, input.model));
            killGroup(child, "SIGTERM");
            killGraceTimer = setTimeout(
              () => killGroup(child, "SIGKILL"),
              KILL_GRACE_MS,
            );
            killGraceTimer.unref();
          }
        });
        child.stderr?.setEncoding("utf8");
        child.stderr?.on("data", (chunk: string) => {
          stderr = (stderr + chunk).slice(-2_000);
        });
        child.once("error", (error) => {
          finish(
            failure(
              "request_failed",
              `Could not run Antigravity: ${error.message}`,
            ),
          );
        });
        child.once("close", (code) => {
          if (killGraceTimer) clearTimeout(killGraceTimer);
          const parsed = parseStreamEvents(stdout);
          if (parsed.conversationId) conversationId = parsed.conversationId;
          cleanup();
          const result = extractOutcome(parsed.result, input.model);
          finish(
            code !== 0 && !result.ok
              ? failure(
                  "request_failed",
                  stderr.trim() ||
                    (result.code === "request_failed"
                      ? result.message
                      : `Antigravity exited with code ${code}.`),
                )
              : result,
          );
        });
        child.stdin?.once("error", () => {});
        child.stdin?.end(
          `${JSON.stringify({ event: "user", message: { content: prompt } })}\n`,
        );
      },
    );
  } finally {
    if (schemaPath) await rm(schemaPath, { force: true }).catch(() => {});
  }
}
