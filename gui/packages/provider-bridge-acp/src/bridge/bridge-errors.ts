import { BridgeRecoveryError } from "@cloudroom/provider-bridge-protocol/bridge-kit";
import { z } from "zod";
import type { AcpDialect } from "../dialect.js";
import {
  AcpAgentResponseError,
  type AcpAgentConnection,
} from "./agent-connection.js";

export const ACP_NATIVE_MODEL_LIST_BUDGET_MS = 29_500;
export const MODEL_LIST_TIMEOUT_MS = 30_000;
export const AUTH_REQUIRED_MODEL_LIST_ERROR_MESSAGE =
  "ACP agent is not authenticated.";
export const SIGNED_OUT_MODEL_LIST_LINE = "You are not authenticated.";

const ACP_AUTH_REQUIRED_CODE = -32000;
const ACP_AUTH_REQUIRED_PREFIX = "Authentication required";
const AUTH_HINT_FRAGMENTS = [
  "agent login",
  "CURSOR_API_KEY",
  "CURSOR_AUTH_TOKEN",
  "auth token",
  "api key",
  "login",
] as const;

export class AcpModelRejectedError extends AcpAgentResponseError {
  readonly rejectedModelId: string;

  constructor(modelId: string, message: string, cause: AcpAgentResponseError) {
    super(message, cause.code, cause.data);
    this.name = "AcpModelRejectedError";
    this.rejectedModelId = modelId;
  }
}

export class AcpAuthRequiredError extends BridgeRecoveryError {
  constructor(message: string) {
    super({
      code: ACP_AUTH_REQUIRED_CODE,
      message,
      recovery: { kind: "authRequired", message, retryable: false },
    });
    this.name = "AcpAuthRequiredError";
  }
}

export class AcpModelListAuthRequiredError extends AcpAuthRequiredError {
  constructor() {
    super(AUTH_REQUIRED_MODEL_LIST_ERROR_MESSAGE);
    this.name = "AcpModelListAuthRequiredError";
  }
}

export class AcpStartAbortedError extends Error {
  constructor(message = "Stopped before the agent restarted") {
    super(message);
    this.name = "AcpStartAbortedError";
  }
}

export function acpModelListTimeoutError(
  dialect: AcpDialect | undefined,
): Error {
  const detail =
    dialect?.modelListTimeoutError ??
    `The agent did not list its models within ${ACP_NATIVE_MODEL_LIST_BUDGET_MS / 1000} s.`;
  return Object.assign(new Error(detail), { code: "command_timeout" });
}

export function isMissingExecutableError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const candidate = error as NodeJS.ErrnoException;
  return (
    candidate.code === "ENOENT" &&
    typeof candidate.syscall === "string" &&
    candidate.syscall.startsWith("spawn")
  );
}

export function isAcpAuthRequiredText(...parts: readonly string[]): boolean {
  const combined = parts.join("\n");
  if (!combined.includes(ACP_AUTH_REQUIRED_PREFIX)) return false;
  return AUTH_HINT_FRAGMENTS.some((fragment) => combined.includes(fragment));
}

export function isAuthRequiredModelListError(
  error: unknown,
  stdout: string,
  stderr: string,
): boolean {
  return isAcpAuthRequiredText(
    error instanceof Error ? error.message : String(error),
    stdout,
    stderr,
  );
}

export function isAcpAuthRequiredResponse(error: unknown): boolean {
  return (
    error instanceof AcpAgentResponseError &&
    error.code === ACP_AUTH_REQUIRED_CODE &&
    error.message.startsWith(ACP_AUTH_REQUIRED_PREFIX)
  );
}

/** Handles both standard JSON-RPC -32601 and omp's -32603 ext-method phrasing. */
export function isAcpMethodNotFound(error: unknown): boolean {
  return (
    error instanceof AcpAgentResponseError &&
    (error.code === -32601 || /unknown acp ext method/i.test(error.message))
  );
}

export function withAcpAuthRequiredRecovery(error: unknown): unknown {
  if (error instanceof AcpAuthRequiredError) return error;
  if (
    error instanceof Error &&
    (isAcpAuthRequiredResponse(error) || isAcpAuthRequiredText(error.message))
  ) {
    return new AcpAuthRequiredError(error.message);
  }
  return error;
}

/** Tags transient backend outage errors so the host retries instead of dropping session state. */
export function throwIfAgentUnreachable(
  dialect: AcpDialect,
  error: unknown,
): void {
  const marker = dialect.unreachableError;
  if (
    marker === undefined ||
    !(error instanceof AcpAgentResponseError) ||
    !error.message.includes(marker)
  ) {
    return;
  }
  throw Object.assign(
    new Error(`The agent couldn't reach its servers: ${error.message}`, {
      cause: error,
    }),
    { code: "agent_unreachable" },
  );
}

export function pickAcpAuthMethodId(
  authMethods: readonly { id: string }[] | undefined,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  if (!authMethods || authMethods.length === 0) return undefined;
  const available = new Set(authMethods.map((entry) => entry.id));
  if (env.XAI_API_KEY && available.has("xai.api_key")) {
    return "xai.api_key";
  }
  if (available.has("cached_token")) {
    return "cached_token";
  }
  return undefined;
}

export async function authenticateAcpAgent(args: {
  connection: AcpAgentConnection;
  env: Readonly<Record<string, string | undefined>>;
  initializeResult: { authMethods?: readonly { id: string }[] };
}): Promise<void> {
  const methodId = pickAcpAuthMethodId(
    args.initializeResult.authMethods,
    args.env,
  );
  if (methodId === undefined) return;
  try {
    await args.connection.request({
      method: "authenticate",
      params: { methodId, _meta: { headless: true } },
      resultSchema: z.unknown(),
    });
  } catch (error) {
    throw new AcpAuthRequiredError(
      error instanceof Error ? error.message : String(error),
    );
  }
}
