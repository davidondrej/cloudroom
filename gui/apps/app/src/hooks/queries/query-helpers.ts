import { toRecord } from "@cloudroom/core-ui";
import { HttpError } from "@/lib/net/http";
import { RoomHttpError } from "@/lib/net/sdk";

export const PROMPT_HISTORY_STALE_TIME_MS = 10_000;
export const TRANSIENT_READ_RETRY_DELAY_MS = 250;

const MAX_TRANSIENT_RETRIES = 2;
const TRANSIENT_MESSAGE_PATTERN = /failed to fetch|load failed|networkerror/i;

export interface QueryOptions {
  enabled?: boolean;
}

export function requireEnabledQueryArg<T>(params: {
  argName: string;
  hookName: string;
  value: T | null | undefined;
}): T {
  const { argName, hookName, value } = params;
  if (value === null || value === undefined || value === "") {
    throw new Error(
      `${hookName}: ${argName} is required when query is enabled`,
    );
  }
  return value;
}

export function requireProjectId(
  projectId: string | undefined,
  hookName: string,
): string {
  return requireEnabledQueryArg({
    argName: "projectId",
    hookName,
    value: projectId,
  });
}

export function requireThreadId(id: string, hookName: string): string {
  return requireEnabledQueryArg({
    argName: "thread id",
    hookName,
    value: id,
  });
}

export function isTransientReadError(error: unknown): boolean {
  const fields = toRecord(error);
  if (fields?.name === "AbortError") {
    return true;
  }
  if (error instanceof HttpError || error instanceof RoomHttpError) {
    return false;
  }
  if (typeof fields?.message !== "string") {
    return false;
  }
  const collapsed = fields.message.replace(/\s+/g, " ").trim();
  return TRANSIENT_MESSAGE_PATTERN.test(collapsed);
}

export function shouldRetryTransientReadQuery(
  failureCount: number,
  error: unknown,
): boolean {
  return failureCount < MAX_TRANSIENT_RETRIES && isTransientReadError(error);
}
