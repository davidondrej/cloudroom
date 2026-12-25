import type { ChildProcess } from "node:child_process";
import type { Writable } from "node:stream";
import { isClosedPipeError } from "@cloudroom/process-utils";
import { z } from "zod";
import { bridgeErrorDataSchema, type ProviderRecoveryHint } from "../errors.js";
import type { ProviderRequestCommandPlan } from "./contracts.js";

export type JsonRpcObject = Record<string, unknown>;

export interface JsonRpcMessage extends JsonRpcObject {
  jsonrpc: "2.0";
  id?: string | number;
  method: string;
  params?: unknown;
}

export interface ProviderInboundRequest {
  id?: string | number;
  method: string;
  params?: unknown;
}

export type ProviderRuntimeEvent = JsonRpcObject;

export const JSON_RPC_INVALID_PARAMS_CODE = -32602;
const FALLBACK_ERROR_CODE = -32000;
const DEFAULT_RPC_TIMEOUT_MS = 30_000;

export class ProviderRequestDecodeError extends Error {
  readonly code = JSON_RPC_INVALID_PARAMS_CODE;

  constructor(message: string) {
    super(message);
    this.name = "ProviderRequestDecodeError";
  }
}

export class ProviderResponseEncodeError extends Error {
  readonly code = JSON_RPC_INVALID_PARAMS_CODE;

  constructor(message: string) {
    super(message);
    this.name = "ProviderResponseEncodeError";
  }
}

export class JsonRpcResponseError extends Error {
  readonly code: number;
  readonly recovery: ProviderRecoveryHint | null;
  /** Optional string reason code sent by the bridge (such as `cli_missing`). */
  readonly reason: string | null;

  constructor(
    code: number,
    message: string,
    recovery: ProviderRecoveryHint | null = null,
    reason: string | null = null,
  ) {
    super(message);
    this.name = "JsonRpcResponseError";
    this.code = code;
    this.recovery = recovery;
    this.reason = reason;
  }
}

export interface PendingJsonRpcRequest {
  resetTimeout?: (ms?: number) => void;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
}

export const ignoredJsonRpcResultSchema = z.unknown();

export interface ParsedJsonRpcNonJsonLine {
  kind: "non_json";
}

export interface ParsedJsonRpcInvalidLine {
  kind: "invalid_json_rpc";
}

export interface ParsedJsonRpcResponseLine {
  kind: "response";
  parsed: JsonRpcObject;
  parsedId: string | number;
}

export interface ParsedJsonRpcRequestLine {
  kind: "request";
  parsedId: string | number;
  parsedMethod: string;
  rawRequest: JsonRpcMessage;
}

export interface ParsedJsonRpcNotificationLine {
  kind: "notification";
  notificationMethod: string;
  parsed: JsonRpcObject;
}

export type ParsedJsonRpcLine =
  | ParsedJsonRpcNonJsonLine
  | ParsedJsonRpcInvalidLine
  | ParsedJsonRpcResponseLine
  | ParsedJsonRpcRequestLine
  | ParsedJsonRpcNotificationLine;

export interface SendJsonRpcRequestArgs<TResult> {
  child: ChildProcess;
  getNextId: () => number;
  message: JsonRpcMessage | ProviderRequestCommandPlan;
  pending: Map<string | number, PendingJsonRpcRequest>;
  resultSchema: z.ZodType<TResult>;
  timeoutMs?: number;
}

const protectedPipes = new WeakSet<Writable>();

function isObjectRecord(value: unknown): value is JsonRpcObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isValidRpcId(value: unknown): value is string | number {
  return typeof value === "string" || typeof value === "number";
}

function guardBrokenStdin(stream: Writable): void {
  if (protectedPipes.has(stream)) return;
  protectedPipes.add(stream);
  stream.on("error", (err: Error) => {
    if (isClosedPipeError(err)) return;
    throw err;
  });
}

function writeFramedPayload(child: ChildProcess, payload: unknown): void {
  const stdin = child.stdin;
  if (!stdin || stdin.destroyed || !stdin.writable) return;
  guardBrokenStdin(stdin);
  stdin.write(`${JSON.stringify(payload)}\n`);
}

function buildRpcTimeoutError(method: string): Error {
  const err = new Error(`JSON-RPC request timed out: ${method}`) as Error & {
    code: string;
  };
  err.code = "rpc_timeout";
  return err;
}

function decodeStructuredError(rawError: unknown): Error {
  if (!isObjectRecord(rawError)) {
    return new Error(JSON.stringify(rawError));
  }
  const { code, message, data } = rawError;
  if (typeof code === "number" && typeof message === "string") {
    const meta =
      data !== undefined ? bridgeErrorDataSchema.safeParse(data) : null;
    const recovery = meta?.success ? (meta.data.recovery ?? null) : null;
    const reason = meta?.success ? (meta.data.reason ?? null) : null;
    return new JsonRpcResponseError(code, message, recovery, reason);
  }
  return new Error(
    typeof message === "string" ? message : JSON.stringify(rawError),
  );
}

function classifyWireRecord(record: JsonRpcObject): ParsedJsonRpcLine {
  const id = record.id;
  const method = record.method;
  const hasId = isValidRpcId(id);

  // An id with no non-empty method string is always treated as a response.
  if (hasId && !method) {
    return { kind: "response", parsed: record, parsedId: id };
  }

  if (typeof method !== "string") {
    return { kind: "invalid_json_rpc" };
  }

  if (hasId) {
    const rawRequest: JsonRpcMessage = {
      jsonrpc: "2.0",
      id,
      method,
      ...(Object.hasOwn(record, "params") ? { params: record.params } : {}),
    };
    return {
      kind: "request",
      parsedId: id,
      parsedMethod: method,
      rawRequest,
    };
  }

  return {
    kind: "notification",
    notificationMethod: method,
    parsed: record,
  };
}

export function parseJsonRpcLine(line: string): ParsedJsonRpcLine {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return { kind: "non_json" };
  }
  return isObjectRecord(value)
    ? classifyWireRecord(value)
    : { kind: "invalid_json_rpc" };
}

export function getJsonRpcStringParam(
  message: JsonRpcObject,
  key: string,
): string | undefined {
  const params = message.params;
  if (!isObjectRecord(params)) return undefined;
  const field = params[key];
  return typeof field === "string" ? field : undefined;
}

export function settleJsonRpcResponse(args: {
  id: string | number;
  pending: Map<string | number, PendingJsonRpcRequest>;
  response: JsonRpcObject;
}): void {
  const { id, pending, response } = args;
  const inflight = pending.get(id);
  if (inflight === undefined) return;
  pending.delete(id);

  if (response.error) {
    inflight.reject(decodeStructuredError(response.error));
  } else {
    inflight.resolve(response.result);
  }
}

export function toJsonRpcMessage(
  message: JsonRpcMessage | ProviderRequestCommandPlan,
): JsonRpcMessage {
  if ("jsonrpc" in message) return message;
  const frame: JsonRpcMessage = { jsonrpc: "2.0", method: message.method };
  if (message.params !== undefined) {
    frame.params = message.params;
  }
  return frame;
}

export function sendJsonRpc(
  child: ChildProcess,
  message: JsonRpcMessage | ProviderRequestCommandPlan,
): void {
  writeFramedPayload(child, toJsonRpcMessage(message));
}

function formatSchemaFailure(method: string, error: z.ZodError): Error {
  const details = error.issues
    .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
    .join("; ");
  return new Error(`Invalid JSON-RPC result for ${method}: ${details}`);
}

export function sendJsonRpcRequest<TResult>(
  args: SendJsonRpcRequestArgs<TResult>,
): Promise<TResult> {
  const requestId = args.getNextId();
  const frame = toJsonRpcMessage(args.message);
  const defaultWindowMs = args.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;

  return new Promise<TResult>((resolvePromise, rejectPromise) => {
    const expire = (): void => {
      args.pending.delete(requestId);
      rejectPromise(buildRpcTimeoutError(frame.method));
    };

    let deadlineHandle = setTimeout(expire, defaultWindowMs);

    const record: PendingJsonRpcRequest = {
      resetTimeout(windowMs = defaultWindowMs) {
        clearTimeout(deadlineHandle);
        deadlineHandle = setTimeout(expire, windowMs);
      },
      resolve(payload) {
        clearTimeout(deadlineHandle);
        const check = args.resultSchema.safeParse(payload);
        if (check.success) {
          resolvePromise(check.data);
        } else {
          rejectPromise(formatSchemaFailure(frame.method, check.error));
        }
      },
      reject(error) {
        clearTimeout(deadlineHandle);
        rejectPromise(error);
      },
    };

    args.pending.set(requestId, record);
    writeFramedPayload(args.child, { ...frame, id: requestId });
  });
}

export function sendJsonRpcResult(args: {
  child: ChildProcess;
  id: string | number;
  result: unknown;
}): void {
  writeFramedPayload(args.child, {
    jsonrpc: "2.0",
    id: args.id,
    result: args.result,
  });
}

export function sendJsonRpcError(args: {
  child: ChildProcess;
  code?: number;
  id: string | number;
  message: string;
}): void {
  writeFramedPayload(args.child, {
    jsonrpc: "2.0",
    id: args.id,
    error: {
      code: args.code ?? FALLBACK_ERROR_CODE,
      message: args.message,
    },
  });
}

export function sendProviderResponseEncodeErrorIfKnown(args: {
  child: ChildProcess;
  error: unknown;
  id: string | number;
}): boolean {
  if (!(args.error instanceof ProviderResponseEncodeError)) return false;
  sendJsonRpcError({
    child: args.child,
    id: args.id,
    code: args.error.code,
    message: args.error.message,
  });
  return true;
}
