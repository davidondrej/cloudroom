import type { JsonRpcMessage } from "./runtime-json-rpc.js";

export interface StringRecord {
  [key: string]: unknown;
}

export function isRecord(value: unknown): value is StringRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function getRecordProperty(
  value: StringRecord,
  key: string,
): StringRecord | null {
  const candidate = value[key];
  return isRecord(candidate) ? candidate : null;
}

export function getStringProperty(
  value: StringRecord,
  key: string,
): string | undefined {
  const candidate = value[key];
  return typeof candidate === "string" ? candidate : undefined;
}

export function getRawSdkMessage(event: JsonRpcMessage): StringRecord | null {
  if (event.method !== "sdk/message" || !isRecord(event.params)) {
    return null;
  }
  return getRecordProperty(event.params, "message");
}
