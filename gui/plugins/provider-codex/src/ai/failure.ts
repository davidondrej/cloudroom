import type { ExperimentalAiServiceErrorCode } from "@cloudroom/plugin-sdk/ai-services";

export class AiServiceFailure extends Error {
  readonly code: ExperimentalAiServiceErrorCode;
  readonly detailCode: string;

  constructor(
    code: ExperimentalAiServiceErrorCode,
    detailCode: string,
    message: string,
  ) {
    super(message);
    this.name = "AiServiceFailure";
    this.code = code;
    this.detailCode = detailCode;
  }
}

export function toAiServiceFailure(error: unknown): {
  ok: false;
  code: ExperimentalAiServiceErrorCode;
  message: string;
} {
  if (error instanceof AiServiceFailure) {
    console.error(`codex ai service: ${error.detailCode}: ${error.message}`);
    return { ok: false, code: error.code, message: error.message };
  }
  const message = error instanceof Error ? error.message : String(error);
  const code: ExperimentalAiServiceErrorCode =
    error instanceof Error && error.name === "AbortError"
      ? "timeout"
      : "request_failed";
  return { ok: false, code, message };
}
