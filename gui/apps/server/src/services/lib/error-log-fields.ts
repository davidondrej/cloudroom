import { ApiError } from "../../errors.js";
import type { ServerRuntimeConfig } from "../../types.js";

interface ScrubbedLogFields {
  errorCode?: string;
  errorMessage: string;
  errorName: string;
  errorStatus?: number;
}

interface FallbackLogFields {
  errorCode: string;
  errorDetails?: unknown;
  errorMessage: string;
  errorRetryable?: boolean;
  errorStatus: number;
}

export function expectedFallbackErrorLogFields(
  error: ApiError,
): FallbackLogFields {
  const { code, details, message, retryable } = error.body;
  return {
    errorCode: code,
    ...(details !== undefined ? { errorDetails: details } : {}),
    errorMessage: message,
    ...(retryable !== undefined ? { errorRetryable: retryable } : {}),
    errorStatus: error.status,
  };
}

export function productionErrorLogFields(error: unknown): ScrubbedLogFields {
  if (error instanceof ApiError) {
    return {
      errorCode: error.body.code,
      errorMessage: error.body.message,
      errorName: error.name,
      errorStatus: error.status,
    };
  }
  return error instanceof Error
    ? { errorMessage: error.message, errorName: error.name }
    : { errorMessage: String(error), errorName: "NonError" };
}

export function runtimeErrorLogFields(
  config: Pick<ServerRuntimeConfig, "isDevelopment">,
  error: unknown,
): { err: unknown } | ScrubbedLogFields {
  return config.isDevelopment
    ? { err: error }
    : productionErrorLogFields(error);
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isCommandTimeoutError(error: unknown): boolean {
  return error instanceof ApiError && error.body.code === "command_timeout";
}
