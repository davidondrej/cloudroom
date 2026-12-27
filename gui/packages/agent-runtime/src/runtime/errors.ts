import type { AgentRuntimeProviderRecoveryHint } from "../types.js";

export class AgentRuntimeRecoveryError extends Error {
  readonly code: "auth_required" | "rate_limited";
  readonly recovery: AgentRuntimeProviderRecoveryHint;

  constructor(params: {
    cause: unknown;
    code: "auth_required" | "rate_limited";
    message: string;
    recovery: AgentRuntimeProviderRecoveryHint;
  }) {
    super(params.message, { cause: params.cause });
    this.name = "AgentRuntimeRecoveryError";
    this.code = params.code;
    this.recovery = params.recovery;
  }
}

export class AgentRuntimeTurnBusyError extends Error {
  /** The host's error code, so the server knows the refusal changed nothing. */
  readonly code = "turn_busy";

  constructor(threadId: string) {
    super(
      `Refusing to start a competing turn for thread "${threadId}" while another turn is active or starting`,
    );
    this.name = "AgentRuntimeTurnBusyError";
  }
}

export function createTurnStartFailedError(message: string): Error {
  return Object.assign(new Error(message), {
    code: "provider_turn_start_failed",
  });
}

export function isTurnStartFailedError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "provider_turn_start_failed"
  );
}
