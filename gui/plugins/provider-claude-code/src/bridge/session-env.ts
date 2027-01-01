import { withoutBridgeRuntimeEnv } from "@cloudroom/plugin-sdk/provider-bridge";
import { z } from "zod";
import { claudeTempDir } from "./session-options.js";

const AUTO_COMPACT_WINDOW_KEY = "CLAUDE_CODE_AUTO_COMPACT_WINDOW";

const ACCOUNT_SPECIFIC_ENV_KEYS: readonly string[] = [
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_SUBSCRIPTION_TYPE",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_SECURESTORAGE_CONFIG_DIR",
];

const envRecordSchema = z.record(z.string(), z.string());

const promptPartSchema = z.discriminatedUnion("type", [
  z.object({ text: z.string(), type: z.literal("text") }),
  z.object({ type: z.literal("image"), url: z.string() }),
  z.object({ path: z.string(), type: z.literal("localImage") }),
  z.object({
    mimeType: z.string().optional(),
    name: z.string().optional(),
    path: z.string(),
    sizeBytes: z.number().optional(),
    type: z.literal("localFile"),
  }),
]);

/** Clears blank account variables so they unset any value inherited from the host shell. */
export function withoutBlankAccountEnv(
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  for (const key of ACCOUNT_SPECIFIC_ENV_KEYS) {
    if (env[key] === "") delete env[key];
  }
  return env;
}

export function buildSessionEnv(
  envOverrides: Record<string, string>,
  providerSubagentsEnabled: boolean,
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = {
    ...withoutBridgeRuntimeEnv(process.env),
    ...envOverrides,
    CLAUDE_CODE_ENTRYPOINT: "cli",
  };
  // Keep direct WebFetch when provider subagents are disabled (#1489).
  if (!providerSubagentsEnabled) merged.CLAUDE_CODE_WEB_FETCH_AGENT ??= "0";
  merged.DISABLE_TELEMETRY ??= "1";
  merged.DISABLE_ERROR_REPORTING ??= "1";
  const tempDir = claudeTempDir(merged);
  if (tempDir) merged.CLAUDE_CODE_TMPDIR = tempDir;
  delete merged.CLAUDE_AGENT_SDK_CLIENT_APP;
  return withoutBlankAccountEnv(merged);
}

function readRawEnvOverrides(
  config: Record<string, unknown> | undefined,
): Record<string, string> {
  const parsed = envRecordSchema.safeParse(config?.["envVars"]);
  return parsed.success ? parsed.data : {};
}

export function readAutoCompactWindow(
  config: Record<string, unknown> | undefined,
): string | undefined {
  const raw = readRawEnvOverrides(config)[AUTO_COMPACT_WINDOW_KEY];
  return raw && raw.length > 0 ? raw : undefined;
}

/** Process-scoped env vars (excluding live-applied CLAUDE_CODE_AUTO_COMPACT_WINDOW). */
export function readConfigEnvOverrides(
  config: Record<string, unknown> | undefined,
): Record<string, string> {
  const all = readRawEnvOverrides(config);
  if (!Object.hasOwn(all, AUTO_COMPACT_WINDOW_KEY)) return all;
  const { [AUTO_COMPACT_WINDOW_KEY]: _ignored, ...processScoped } = all;
  return processScoped;
}

export function stripLiveFlagConfig(
  config: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!config) return undefined;
  const { envVars: _rawEnv, ...rest } = config;
  const envVars = readConfigEnvOverrides(config);
  const hasEnv = Object.keys(envVars).length > 0;
  if (!hasEnv && Object.keys(rest).length === 0) return undefined;
  return hasEnv ? { ...rest, envVars } : rest;
}

export function environmentSignature(
  env: Readonly<Record<string, string>>,
): string {
  return JSON.stringify(
    Object.entries(env).sort(([a], [b]) => a.localeCompare(b)),
  );
}

export function settingsSignature(
  env: Readonly<Record<string, string>>,
): string {
  const nonAccount = Object.entries(env).filter(
    ([key]) => !ACCOUNT_SPECIFIC_ENV_KEYS.includes(key),
  );
  return environmentSignature(Object.fromEntries(nonAccount));
}

function formatLocalAttachment(args: {
  kind: "image" | "file";
  mimeType?: string;
  name?: string;
  path: string;
  sizeBytes?: number;
}): string {
  const quotedName = args.name ? ` "${args.name}"` : "";
  const meta: string[] = [];
  if (args.mimeType) meta.push(args.mimeType);
  if (args.sizeBytes !== undefined) meta.push(`${args.sizeBytes} bytes`);
  const details = meta.length > 0 ? ` (${meta.join(", ")})` : "";
  return `[Attached ${args.kind}${quotedName}${details}. It is on disk at ${args.path} — use the Read tool to view it.]`;
}

export function buildPromptText(input: unknown): string | undefined {
  if (typeof input === "string") return input.length > 0 ? input : undefined;
  if (!Array.isArray(input)) return undefined;

  const lines: string[] = [];
  for (const raw of input) {
    const parsed = promptPartSchema.safeParse(raw);
    if (!parsed.success) continue;
    const item = parsed.data;
    if (item.type === "text") {
      if (item.text.length > 0) lines.push(item.text);
    } else if (item.type === "image") {
      lines.push(`[Attached image: ${item.url}]`);
    } else if (item.type === "localImage") {
      lines.push(formatLocalAttachment({ kind: "image", path: item.path }));
    } else {
      lines.push(
        formatLocalAttachment({
          kind: "file",
          mimeType: item.mimeType,
          name: item.name,
          path: item.path,
          sizeBytes: item.sizeBytes,
        }),
      );
    }
  }
  return lines.length > 0 ? lines.join("\n") : undefined;
}

/** Visible user text of a steer for undelivered-steer warnings (#2137). */
export function visibleSteerPreview(input: unknown): string {
  if (!Array.isArray(input)) return "";
  const parts: string[] = [];
  for (const raw of input) {
    if ((raw as { visibility?: unknown })?.visibility === "agent-only") {
      continue;
    }
    const parsed = promptPartSchema.safeParse(raw);
    if (parsed.success && parsed.data.type === "text") {
      parts.push(parsed.data.text);
    }
  }
  const joined = parts.join("\n");
  return joined.length > 500 ? `${joined.slice(0, 500)}…` : joined;
}
