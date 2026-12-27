import { extractErrorMessage } from "@cloudroom/core-ui";
import { createApiClient, type ApiClient } from "@cloudroom/server-contract";

export const DEFAULT_ROOM_REQUEST_TIMEOUT_MS = 75_000;

export type FetchImplementation = typeof fetch;
export type RoomSdkRuntime = "node" | "browser";

export interface SdkRequestInit extends RequestInit {
  timeoutMs?: number;
}

export interface RequestTimeoutFetchOptions {
  timeoutMs: number;
}

export type SdkResponseLike = Pick<
  Response,
  "arrayBuffer" | "headers" | "json" | "ok" | "status" | "statusText" | "text"
>;

export type JsonBodyOf<TResponse> = TResponse extends { json(): Promise<infer TBody> } ? TBody : never;

export interface RoomRealtimeSocketMessageEvent {
  data: unknown;
}

export interface RoomRealtimeSocket {
  close(): void;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
  onmessage: ((event: RoomRealtimeSocketMessageEvent) => void) | null;
  onopen: (() => void) | null;
  readyState: number;
  send(data: string): void;
}

export type RoomRealtimeSocketFactory = (url: string) => RoomRealtimeSocket;

export interface RoomSdkContext {}

export interface CreateHttpTransportArgs {
  baseUrl?: string;
  fetch?: FetchImplementation;
  realtimeUrl?: string;
  runtime: RoomSdkRuntime;
  websocket?: RoomRealtimeSocketFactory;
}

export interface RoomSdkTransport {
  api: ApiClient["api"];
  baseUrl: string;
  fetch: FetchImplementation;
  realtimeUrl?: string;
  runtime: RoomSdkRuntime;
  readJson<TResponse extends SdkResponseLike>(response: Promise<TResponse>): Promise<JsonBodyOf<TResponse>>;
  readVoid<TResponse extends SdkResponseLike>(response: Promise<TResponse>): Promise<void>;
  resolve<TResponse extends SdkResponseLike>(response: Promise<TResponse>): Promise<TResponse>;
  websocket?: RoomRealtimeSocketFactory;
}

export interface RoomHttpErrorArgs {
  body: unknown;
  code: string | null;
  message: string;
  status: number;
  /** Connect's marked 503: the computer running Cloudroom is asleep or closed. */
  tunnelOffline?: boolean;
}

function formatDuration(ms: number): string {
  const sec = ms / 1000;
  if (!Number.isInteger(sec)) return `${ms} ms`;
  return sec === 1 ? "1 second" : `${sec} seconds`;
}

export class RoomRequestTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Cloudroom request timed out after ${formatDuration(timeoutMs)}.`);
    this.name = "RoomRequestTimeoutError";
  }
}

export class RoomHttpError extends Error {
  readonly body: unknown;
  readonly code: string | null;
  readonly status: number;
  readonly tunnelOffline: boolean;

  constructor(args: RoomHttpErrorArgs) {
    super(`HTTP ${args.status}: ${args.message}`);
    this.name = "RoomHttpError";
    this.body = args.body;
    this.code = args.code;
    this.status = args.status;
    this.tunnelOffline = args.tunnelOffline ?? false;
  }
}

// Linux Claude Code sandbox runs with --unshare-net, hiding Cloudroom's 127.0.0.1 (#2508).
export function linuxSandboxRefusedMessage(): string | undefined {
  return typeof process !== "undefined" && process.platform === "linux" && process.env.SANDBOX_RUNTIME === "1"
    ? "Cloudroom can't be reached from inside Claude Code's Linux sandbox. Run this command outside the sandbox (the user must approve it), or with the sandbox disabled for this command."
    : undefined;
}

interface TimeoutState {
  deadlineSignal: AbortSignal;
  combinedSignal: AbortSignal;
  ms: number;
}

const BODY_READERS = new Set<PropertyKey>(["arrayBuffer", "blob", "bytes", "formData", "json", "text"]);
const LEGACY_ERR_KEYS = { legacyKeys: ["detail", "error"] as const };

function timedOut(state: TimeoutState, err: unknown): boolean {
  if (!state.deadlineSignal.aborted) return false;
  if (err === state.deadlineSignal.reason) return true;
  return (
    state.combinedSignal.reason === state.deadlineSignal.reason &&
    err instanceof Error &&
    (err.name === "AbortError" || err.name === "TimeoutError")
  );
}

function wrapBodyStream(stream: ReadableStream<Uint8Array>, state: TimeoutState): ReadableStream<Uint8Array> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  const get = () => (reader ??= stream.getReader());
  return new ReadableStream<Uint8Array>({
    async pull(ctrl) {
      try {
        const chunk = await get().read();
        if (chunk.done) ctrl.close();
        else ctrl.enqueue(chunk.value);
      } catch (err) {
        ctrl.error(timedOut(state, err) ? new RoomRequestTimeoutError(state.ms) : err);
      }
    },
    cancel(reason) {
      return get().cancel(reason);
    },
  });
}

function wrapResponseForTimeout(res: Response, state: TimeoutState): Response {
  let wrappedStream: ReadableStream<Uint8Array> | null | undefined;
  return new Proxy(res, {
    get(target, prop) {
      if (BODY_READERS.has(prop)) {
        const fn = Reflect.get(target, prop, target);
        if (typeof fn === "function") {
          return async () => {
            try {
              return await fn.call(target);
            } catch (err) {
              if (timedOut(state, err)) throw new RoomRequestTimeoutError(state.ms);
              throw err;
            }
          };
        }
      }
      if (prop === "body") {
        if (target.body === null) return null;
        return (wrappedStream ??= wrapBodyStream(target.body, state));
      }
      if (prop === "clone") {
        return () => wrapResponseForTimeout(target.clone(), state);
      }
      const val = Reflect.get(target, prop, target);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });
}

export function createRequestTimeoutFetch(options: RequestTimeoutFetchOptions): FetchImplementation {
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs < 0) {
    throw new RangeError("Cloudroom request timeout must be a non-negative finite number.");
  }

  return async (input, init?: SdkRequestInit) => {
    const ms = Math.max(options.timeoutMs, init?.timeoutMs ?? 0);
    const deadlineSignal = AbortSignal.timeout(ms);
    const combinedSignal = init?.signal ? AbortSignal.any([init.signal, deadlineSignal]) : deadlineSignal;
    const state: TimeoutState = { deadlineSignal, combinedSignal, ms };

    try {
      const response = await fetch(input, { ...init, signal: combinedSignal });
      return wrapResponseForTimeout(response, state);
    } catch (err) {
      if (timedOut(state, err)) throw new RoomRequestTimeoutError(ms);
      throw err;
    }
  };
}

/** No answer from Cloudroom: the socket failed (a sandbox's EPERM, nothing listening), a machine proxy or relay
 *  answered 502/504 for it (#2446), or Connect marked its 503 as the computer being offline. `room-cli status`
 *  fails on this instead of printing an empty status (#3461). */
export function isRoomUnreachableError(
  err: unknown,
  seen = new Set<unknown>(),
): boolean {
  if (err instanceof RoomHttpError)
    return err.status === 502 || err.status === 504 || err.tunnelOffline;
  if (typeof err !== "object" || err === null || seen.has(err)) return false;
  seen.add(err);
  const { code, cause, errors } = err as {
    code?: unknown;
    cause?: unknown;
    errors?: unknown;
  };
  if (typeof code === "string") return true;
  return [cause, ...(Array.isArray(errors) ? errors : [])].some((e) =>
    isRoomUnreachableError(e, seen),
  );
}

function hasCauseCode(err: unknown, code: string): boolean {
  if (!(err instanceof TypeError)) return false;
  const cause = err.cause as { code?: unknown } | null | undefined;
  return Boolean(cause && typeof cause === "object" && cause.code === code);
}

async function parseHttpFailure(res: SdkResponseLike): Promise<{ body: unknown; code: string | null; message: string }> {
  let raw = "";
  try {
    raw = await res.text();
  } catch (err) {
    if (err instanceof RoomRequestTimeoutError) throw err;
  }
  const compact = raw.replace(/\s+/g, " ").trim();
  if (!compact) return { body: null, code: null, message: res.statusText };

  const ct = res.headers.get("content-type") ?? "";
  const looksJson = ct.includes("application/json") || compact.startsWith("{") || compact.startsWith("[");
  if (!looksJson) {
    const message = compact.startsWith("<") ? res.statusText || `Request failed with status ${res.status}` : compact;
    return { body: null, code: null, message };
  }

  try {
    const parsed: unknown = JSON.parse(compact);
    const code =
      parsed && typeof parsed === "object" && !Array.isArray(parsed) && typeof (parsed as Record<string, unknown>).code === "string"
        ? ((parsed as Record<string, unknown>).code as string)
        : null;
    const message = extractErrorMessage(parsed, LEGACY_ERR_KEYS) ?? compact;
    return { body: parsed, code, message };
  } catch {
    return { body: null, code: null, message: compact };
  }
}

export async function resolveResponse<TResponse extends SdkResponseLike>(promise: Promise<TResponse>): Promise<TResponse> {
  let res: TResponse;
  try {
    res = await promise;
  } catch (err) {
    if (hasCauseCode(err, "ECONNREFUSED")) {
      throw new Error(
        linuxSandboxRefusedMessage() ??
          "Cannot connect to Cloudroom server. Ensure it is running and ROOM_SERVER_URL is correct.",
        { cause: err },
      );
    }
    throw err;
  }
  if (!res.ok) {
    const info = await parseHttpFailure(res);
    const tunnelOffline =
      res.status === 503 && res.headers.get("x-room-tunnel-offline") === "1";
    throw new RoomHttpError({ ...info, status: res.status, tunnelOffline });
  }
  return res;
}

export async function readJsonResponse<TResponse extends SdkResponseLike>(
  promise: Promise<TResponse>,
): Promise<JsonBodyOf<TResponse>> {
  const res = await resolveResponse(promise);
  return res.json();
}

export async function readVoidResponse<TResponse extends SdkResponseLike>(promise: Promise<TResponse>): Promise<void> {
  await resolveResponse(promise);
}

export function createHttpTransport(args: CreateHttpTransportArgs): RoomSdkTransport {
  const baseUrl = args.baseUrl ?? "";
  const fetchImpl = args.fetch ?? fetch;
  const api = createApiClient(baseUrl, { fetch: fetchImpl }).api;
  return {
    api,
    baseUrl,
    fetch: fetchImpl,
    ...(args.realtimeUrl ? { realtimeUrl: args.realtimeUrl } : {}),
    runtime: args.runtime,
    websocket: args.websocket,
    readJson: readJsonResponse,
    readVoid: readVoidResponse,
    resolve: resolveResponse,
  };
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function encodeBase64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i] ?? 0;
    const b = bytes[i + 1];
    const c = bytes[i + 2];
    const n = (a << 16) | ((b ?? 0) << 8) | (c ?? 0);
    out += B64[(n >> 18) & 63]! + B64[(n >> 12) & 63]! + (b === undefined ? "=" : B64[(n >> 6) & 63]!) + (c === undefined ? "=" : B64[n & 63]!);
  }
  return out;
}
