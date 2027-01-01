import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  experimental_findBrokenCliLink as findBrokenCliLink,
  experimental_findCliExecutable as findCliExecutable,
  sanitizeInheritedChildProcessEnv,
  withoutBridgeRuntimeEnv,
  type BridgeExecutionOptions,
  type ProviderRecoveryHint,
  type ThreadDelta,
} from "@cloudroom/plugin-sdk/provider-bridge";
import { z } from "zod";
import {
  toCodexThreadPermissionSettings,
  type CodexSessionOptions,
} from "../session-params.js";
import {
  CodexAppServerExitedError,
  type CodexAppServerConnection,
} from "./app-server-connection.js";
import { codexBrokenInstallHint } from "./provider-maintenance.js";

export const APP_SERVER_COMMAND_ENV = "ROOM_CODEX_BRIDGE_APP_SERVER_COMMAND";
export const APP_SERVER_ARGS_ENV = "ROOM_CODEX_BRIDGE_APP_SERVER_ARGS";
export const CLOUDROOM_ACCESS_TOKEN_ENV = "CLOUDROOM_CODEX_ACCESS_TOKEN";
export const CLOUDROOM_ACCOUNT_ID_ENV = "CLOUDROOM_CODEX_ACCOUNT_ID";
export const CLOUDROOM_PLAN_TYPE_ENV = "CLOUDROOM_CODEX_PLAN_TYPE";

export const THREAD_CREATION_BUDGET_MS = 110_000;
/** A busy Windows PC can take over a minute just to boot Codex. */
export const CHILD_REQUEST_TIMEOUT_MS =
  process.platform === "win32" ? THREAD_CREATION_BUDGET_MS : 60_000;
export const OPTIONAL_CHECK_TIMEOUT_MS = 3_000;
export const OPTIONAL_POST_INIT_WAIT_MS = 5_000;
export const INTERRUPT_SETTLE_TIMEOUT_MS = 5_000;
export const NON_STEERABLE_SETTLE_TIMEOUT_MS = 115_000;

export const ARCHIVED_SESSION_RE =
  /\b(?:session|thread)\s+(\S+)\s+is archived\b/i;
export const ALREADY_ARCHIVED_RE = /\bno rollout found for thread id\b/i;
export const NOT_ARCHIVED_RE = /\bno archived rollout found for thread id\b/i;
export const EMPTY_ROLLOUT_RENAME_RE = /\brollout at .+ is empty\b/i;
export const NO_ACTIVE_TURN_RE = /\bno active turn to steer\b/i;
export const NON_STEERABLE_TURN_RE =
  /\bcannot steer a (?:compact|review) turn\b|activeTurnNotSteerable/i;
export const ACTIVE_WRITER_RE = /\balready has an active writer\b/i;
// Only "will fail closed" kills commands: after "Falling back to direct tools" they still work.
export const CODE_MODE_HOST_MISSING_RE =
  /\bfailed to spawn code-mode host .+: host executable was not found\b.*\bfail closed\b/is;

export const RENAME_RETRY_DELAYS_MS = [50, 200] as const;
export const ACTIVE_WRITER_RETRY_DELAYS_MS = [
  250, 500, 1_000, 2_000, 3_000, 3_000,
] as const;

export const CODE_MODE_RESTART_REASON =
  "codex session restarted because Codex could not find its code-mode host, usually after a Codex update.";

const ACTIVE_WRITER_GUIDANCE =
  "Another Codex app (ChatGPT, the Codex app, VS Code or a terminal) has this thread open. Close it there, wait a minute, then retry.";

const AUTH_REQUIRED_TEXT_RE =
  /\b(?:40[13]|auth(?:entication|orization)?|unauthori[sz]ed)\b/i;
const RATE_LIMITED_TEXT_RE =
  /\b(?:429|credits?|quota|rate[-\s]?limit(?:ed)?|usage limit)\b/i;

const LEGACY_MINTED_ID_RE = /^bt[0-9a-f]{8}-\d+-/;

export const ignoredResultSchema = z.unknown();

export function stripLegacyBridgeIdPrefix(id: string): string {
  const matched = LEGACY_MINTED_ID_RE.exec(id);
  return matched ? id.slice(matched[0].length) : id;
}

export function classifyTerminalAccountError(
  delta: Extract<ThreadDelta, { kind: "provider.error" }>,
): "authRequired" | "rateLimited" | null {
  const cat = delta.errorInfo?.category;
  if (cat === "unauthorized") return "authRequired";
  if (cat === "rate-limit") return "rateLimited";
  if (cat !== undefined && cat !== "unknown") return null;

  const combined = [delta.message, delta.detail].filter(Boolean).join("\n");
  if (AUTH_REQUIRED_TEXT_RE.test(combined)) return "authRequired";
  if (RATE_LIMITED_TEXT_RE.test(combined)) return "rateLimited";
  return null;
}

export function resolveAppServerLaunch(env: NodeJS.ProcessEnv = process.env): {
  command: string;
  args: string[];
} {
  const overrideCmd = env[APP_SERVER_COMMAND_ENV];
  const command = overrideCmd || findCliExecutable("codex", env);
  if (!command) {
    throw new CodexAppServerExitedError("codex is not installed", {
      spawnFailed: true,
      spawnErrorCode: "ENOENT",
    });
  }
  if (!overrideCmd) return { command, args: ["app-server"] };

  const rawArgs = env[APP_SERVER_ARGS_ENV];
  const args = rawArgs ? z.array(z.string()).parse(JSON.parse(rawArgs)) : [];
  return { command, args };
}

export function buildAppServerEnv(): NodeJS.ProcessEnv {
  return withoutBridgeRuntimeEnv(
    sanitizeInheritedChildProcessEnv({ env: process.env }),
  );
}

export interface ClassifiedCodexLaunchError {
  readonly message: string;
  readonly reason?: "missing_executable";
}

export function classifyCodexLaunchError(
  error: unknown,
  platform: NodeJS.Platform = process.platform,
): ClassifiedCodexLaunchError {
  if (
    error instanceof CodexAppServerExitedError &&
    error.spawnFailed &&
    error.spawnErrorCode === "ENOENT"
  ) {
    const brokenLink = findBrokenCliLink("codex");
    const linkNote = brokenLink
      ? ` \`${brokenLink}\` points to a file that no longer exists.`
      : "";
    const macAppNote =
      platform === "darwin"
        ? " Cloudroom never runs the copy inside Codex.app or ChatGPT.app."
        : "";
    return {
      message: `Cloudroom could not find the Codex CLI on this machine.${linkNote} Install Codex (https://developers.openai.com/codex/cli) or put \`codex\` on PATH, then retry.${macAppNote}`,
      reason: "missing_executable",
    };
  }

  if (error instanceof CodexAppServerExitedError && error.spawnFailed) {
    const codeTag = error.spawnErrorCode ? ` (${error.spawnErrorCode})` : "";
    return {
      message: `Cloudroom could not start the Codex CLI${codeTag}: ${error.message}`,
    };
  }

  if (error instanceof CodexAppServerExitedError) {
    const broken = codexBrokenInstallHint(error.message);
    if (broken !== null) {
      // Keep "spawn" and "ENOENT" so host-daemon maps this to missing_executable (#907).
      return {
        message: `Codex is installed but broken: it could not spawn its native binary (ENOENT). ${broken}\n\n${error.message}`,
        reason: "missing_executable",
      };
    }
  }

  const text = error instanceof Error ? error.message : String(error);
  return {
    message: ACTIVE_WRITER_RE.test(text)
      ? `${text}. ${ACTIVE_WRITER_GUIDANCE}`
      : text,
  };
}

export function buildCodexErrorData(
  classified: ClassifiedCodexLaunchError,
  recovery: ProviderRecoveryHint | null = null,
): Record<string, unknown> | undefined {
  if (recovery === null && classified.reason === undefined) return undefined;
  return {
    ...(recovery !== null ? { recovery } : {}),
    ...(classified.reason !== undefined ? { reason: classified.reason } : {}),
  };
}

export function describeCodexLaunchError(
  error: unknown,
  platform: NodeJS.Platform = process.platform,
): string {
  return classifyCodexLaunchError(error, platform).message;
}

export async function signInCloudroomAccount(
  connection: CodexAppServerConnection,
  envVars: Readonly<Record<string, string>> | undefined,
): Promise<void> {
  const accessToken = envVars?.[CLOUDROOM_ACCESS_TOKEN_ENV];
  if (!accessToken) return;
  await connection.request({
    method: "account/login/start",
    params: {
      type: "chatgptAuthTokens",
      accessToken,
      chatgptAccountId: envVars?.[CLOUDROOM_ACCOUNT_ID_ENV] ?? "",
      chatgptPlanType: envVars?.[CLOUDROOM_PLAN_TYPE_ENV] || null,
    },
    resultSchema: ignoredResultSchema,
    timeoutMs: CHILD_REQUEST_TIMEOUT_MS,
  });
}

/** Retry `runAttempt` on matching error messages, aborting promptly when `signal` fires. */
export async function retryOnCodexError<T>(
  runAttempt: () => Promise<T>,
  pattern: RegExp,
  delaysMs: readonly number[],
  formatNotice: (waitMs: number) => string,
  signal?: AbortSignal,
): Promise<T> {
  const isStopped = (): boolean => signal?.aborted === true;
  let lastError: Error | null = null;
  for (let i = 0; ; i += 1) {
    try {
      const value = await runAttempt();
      if (lastError === null || !isStopped()) return value;
    } catch (err) {
      if (!(err instanceof Error) || !pattern.test(err.message)) throw err;
      lastError = err;
    }
    const waitMs = delaysMs[i];
    if (waitMs === undefined || isStopped()) throw lastError;
    process.stderr.write(`${formatNotice(waitMs)}\n`);
    await delay(waitMs, undefined, { signal }).catch(() => undefined);
    if (isStopped()) throw lastError;
  }
}

const providerOptionsSchema = z
  .object({
    mcpAllow: z.array(z.string()).optional(),
    memoryEnabled: z.boolean().optional(),
    providerSubagentsEnabled: z.boolean().optional(),
    contextWindow: z.number().int().min(100_000).max(872_000).optional(),
    additionalWorkspaceWriteRoots: z.array(z.string()).optional(),
  })
  .passthrough();

export interface DecodedCodexOptions {
  readonly sessionOptions: CodexSessionOptions;
  readonly additionalWorkspaceWriteRoots: string[];
}

export function decodeCodexOptions(
  options: BridgeExecutionOptions,
): DecodedCodexOptions {
  const parsed = providerOptionsSchema.parse(options.providerOptions ?? {});
  return {
    sessionOptions: {
      ...options,
      ...(parsed.mcpAllow !== undefined ? { mcpAllow: parsed.mcpAllow } : {}),
      ...(parsed.memoryEnabled !== undefined
        ? { memoryEnabled: parsed.memoryEnabled }
        : {}),
      ...(parsed.providerSubagentsEnabled !== undefined
        ? { providerSubagentsEnabled: parsed.providerSubagentsEnabled }
        : {}),
      ...(parsed.contextWindow !== undefined
        ? { contextWindow: parsed.contextWindow }
        : {}),
    },
    additionalWorkspaceWriteRoots: parsed.additionalWorkspaceWriteRoots ?? [],
  };
}

function sha256OrNull(value: string | undefined): string | null {
  return value === undefined
    ? null
    : createHash("sha256").update(value).digest("hex");
}

export function computeConstructionSignature(
  cwd: string,
  options: CodexSessionOptions,
): string {
  const perms = toCodexThreadPermissionSettings(options);
  return JSON.stringify({
    account: sha256OrNull(options.envVars?.[CLOUDROOM_ACCESS_TOKEN_ENV]),
    // Rebuild session if DeepAPI credentials arrive, change, or disappear (#3119).
    deepapi: sha256OrNull(options.envVars?.DEEPAPI_API_KEY),
    deepapiBaseUrl: options.envVars?.DEEPAPI_API_BASE_URL ?? null,
    cwd,
    reasoningLevel: options.reasoningLevel ?? null,
    mcpAllow: options.mcpAllow ?? null,
    memoryEnabled: options.memoryEnabled ?? null,
    providerSubagentsEnabled: options.providerSubagentsEnabled ?? null,
    contextWindow: options.contextWindow ?? null,
    approvalPolicy: perms.approvalPolicy,
    approvalsReviewer: perms.approvalsReviewer,
    sandbox: perms.sandbox,
  });
}
