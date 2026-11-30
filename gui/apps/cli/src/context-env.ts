import { loadCliConfig, type CliConfig } from "@cloudroom/config/cli";
import { toOptionalString } from "@cloudroom/config/strings";

const SAFE_ID_RE = /^[a-zA-Z0-9_-]+$/;

export interface CliRuntimeContext {
  cliConfig: CliConfig;
}

export interface ResolvedId {
  id: string;
  source: "arg" | "env";
}

export interface ContextSnapshot {
  projectId?: string;
  threadId?: string;
  serverUrl: string;
}

function assertSafeId(raw: string, label: string): string {
  if (!SAFE_ID_RE.test(raw)) {
    throw new Error(
      `Invalid ID from ${label}: "${raw}". IDs must contain only letters, digits, hyphens, and underscores.`,
    );
  }
  return raw;
}

export function createCliRuntimeContext(opts: { cliConfig?: CliConfig } = {}): CliRuntimeContext {
  return { cliConfig: opts.cliConfig ?? loadCliConfig() };
}

export function resolveServerUrl(ctx: CliRuntimeContext): string {
  return ctx.cliConfig.ROOM_SERVER_URL;
}

export function resolveContextProjectId(): string | undefined {
  const val = toOptionalString(process.env.ROOM_PROJECT_ID);
  return val ? assertSafeId(val, "ROOM_PROJECT_ID") : undefined;
}

export function resolveContextThreadId(): string | undefined {
  const val = toOptionalString(process.env.ROOM_THREAD_ID);
  return val ? assertSafeId(val, "ROOM_THREAD_ID") : undefined;
}

export function resolveExplicitIdFlag(opts: { flagName: string; value?: string }): string | undefined {
  const val = toOptionalString(opts.value);
  return val ? assertSafeId(val, opts.flagName) : undefined;
}

export function requireThreadId(positional?: string): string {
  const id = resolveExplicitIdFlag({ flagName: "<threadId> argument", value: positional });
  if (!id) throw new Error("Missing thread ID. Pass <threadId>.");
  return id;
}

export function requireThreadIdOrSelf(positional: string | undefined, opts: { self?: boolean }): string {
  if (opts.self && positional) throw new Error("Cannot combine a thread ID argument with --self.");
  if (opts.self) {
    const fromEnv = resolveContextThreadId();
    if (!fromEnv) throw new Error("--self requires ROOM_THREAD_ID to be set.");
    return fromEnv;
  }
  if (positional) return assertSafeId(positional, "<threadId> argument");
  throw new Error("Missing thread ID. Pass <threadId> or use --self.");
}

export function resolveContextSnapshot(ctx: CliRuntimeContext = createCliRuntimeContext()): ContextSnapshot {
  return {
    projectId: resolveContextProjectId(),
    threadId: resolveContextThreadId(),
    serverUrl: ctx.cliConfig.ROOM_SERVER_URL,
  };
}
