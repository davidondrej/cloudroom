import type { JsonValue } from "@cloudroom/plugin-sdk";
import type { ExperimentalAiServiceErrorCode } from "@cloudroom/plugin-sdk/ai-services";
import type { JsonObject } from "@cloudroom/plugin-sdk/provider-bridge";
import { isCloudflareChallenge } from "./chatgpt-fetch.js";
import {
  parseJsonValue,
  toJsonObject,
  type CodexChatGptAuthCredentials,
  type CodexOpenAiApiKeyCredentials,
} from "./codex-auth.js";
import { AiServiceFailure } from "./failure.js";

const ERROR_BODY_MAX_BYTES = 4 * 1024;
const ERROR_SUMMARY_MAX_CHARS = 400;
const TRANSIENT_STREAM_MESSAGE_RE =
  /\b(?:overloaded|temporarily unavailable|try again later)\b/iu;

const ROUTE_ENV_HINT: Record<CodexOperationKind, string> = {
  inference: "ROOM_INFERENCE",
  transcription: "ROOM_TRANSCRIPTION",
};

export type CodexOperationKind = "inference" | "transcription";

type ErrorCodePair = [code: ExperimentalAiServiceErrorCode, detailCode: string];

interface StreamFailureDetail {
  code: string | null;
  message: string;
}

function asString(value: JsonValue | undefined): string | null {
  return typeof value === "string" ? value : null;
}

function cancelledFailure(): AiServiceFailure {
  return new AiServiceFailure(
    "request_failed",
    "codex_request_cancelled",
    "Codex request was cancelled",
  );
}

function timeoutFailure(timeoutMs: number): AiServiceFailure {
  return new AiServiceFailure(
    "timeout",
    "codex_request_timeout",
    `Codex request timed out after ${timeoutMs}ms`,
  );
}

function oversizedFailure(): AiServiceFailure {
  return new AiServiceFailure(
    "invalid_response",
    "codex_response_too_large",
    "Codex response exceeded the maximum supported size.",
  );
}

export class RequestDeadline {
  private readonly expiresAt: number;
  readonly timeoutMs: number;
  readonly signal: AbortSignal | undefined;

  constructor(timeoutMs: number, signal?: AbortSignal) {
    this.timeoutMs = timeoutMs;
    this.signal = signal;
    this.expiresAt = performance.now() + timeoutMs;
  }

  remainingMs(): number {
    if (this.signal?.aborted) throw cancelledFailure();
    const left = Math.ceil(this.expiresAt - performance.now());
    if (left <= 0) throw timeoutFailure(this.timeoutMs);
    return left;
  }

  async run<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const budgetMs = this.remainingMs();
    const forwardAbort = () => controller.abort();
    this.signal?.addEventListener("abort", forwardAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), budgetMs);
    timer.unref();
    try {
      return await work(controller.signal);
    } catch (err) {
      if (this.signal?.aborted) throw cancelledFailure();
      if (controller.signal.aborted) throw timeoutFailure(this.timeoutMs);
      throw err;
    } finally {
      clearTimeout(timer);
      this.signal?.removeEventListener("abort", forwardAbort);
    }
  }

  async readChunk(
    reader: ReadableStreamDefaultReader<Uint8Array>,
  ): ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]> {
    const budgetMs = this.remainingMs();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let onAbort: (() => void) | null = null;
    try {
      return await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(timeoutFailure(this.timeoutMs)),
            budgetMs,
          );
          timer.unref();
          if (this.signal) {
            onAbort = () => reject(cancelledFailure());
            this.signal.addEventListener("abort", onAbort, { once: true });
          }
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) this.signal?.removeEventListener("abort", onAbort);
    }
  }
}

async function cancelReaderQuietly(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<void> {
  try {
    await reader.cancel();
  } catch {
    // Best-effort cleanup.
  }
}

export function buildChatGptHeaders(
  auth: CodexChatGptAuthCredentials,
  extra?: Headers,
  jsonSse = false,
): Headers {
  const headers = new Headers();
  headers.set("Authorization", `Bearer ${auth.accessToken}`);
  headers.set("chatgpt-account-id", auth.accountId);
  headers.set("originator", "bb");
  headers.set("User-Agent", "cloudroom-host-daemon");
  if (auth.isFedrampAccount) headers.set("X-OpenAI-Fedramp", "true");
  if (jsonSse) {
    headers.set("OpenAI-Beta", "responses=experimental");
    headers.set("Accept", "text/event-stream");
    headers.set("Content-Type", "application/json");
  }
  if (extra) {
    for (const [k, v] of extra) headers.set(k, v);
  }
  return headers;
}

export function buildOpenAiHeaders(
  auth: CodexOpenAiApiKeyCredentials,
  jsonSse = false,
): Headers {
  const headers = new Headers();
  headers.set("Authorization", `Bearer ${auth.apiKey}`);
  headers.set("User-Agent", "cloudroom-host-daemon");
  if (jsonSse) {
    headers.set("Accept", "text/event-stream");
    headers.set("Content-Type", "application/json");
  }
  return headers;
}

export function isHtmlContentType(response: Response): boolean {
  return (
    response.headers
      .get("content-type")
      ?.toLowerCase()
      .startsWith("text/html") ?? false
  );
}

export async function readBoundedText(
  response: Response,
  deadline: RequestDeadline,
  maxBytes: number,
  overflow: "throw" | "truncate",
): Promise<string> {
  if (!response.body) return "";

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const parts: string[] = [];
  let bytesSeen = 0;
  let truncated = false;

  try {
    while (true) {
      const next = await deadline.readChunk(reader);
      if (next.done) break;

      bytesSeen += next.value.byteLength;
      if (bytesSeen > maxBytes) {
        if (overflow === "throw") {
          await cancelReaderQuietly(reader);
          throw oversizedFailure();
        }
        const keep = next.value.byteLength - (bytesSeen - maxBytes);
        if (keep > 0) {
          parts.push(
            decoder.decode(next.value.slice(0, keep), { stream: true }),
          );
        }
        truncated = true;
        await cancelReaderQuietly(reader);
        break;
      }

      parts.push(decoder.decode(next.value, { stream: true }));
    }
    parts.push(decoder.decode());
    return `${parts.join("")}${truncated ? "..." : ""}`;
  } catch (err) {
    await cancelReaderQuietly(reader);
    throw err;
  }
}

export async function readTruncatedErrorBody(
  response: Response,
  deadline: RequestDeadline,
): Promise<string> {
  return readBoundedText(
    response,
    deadline,
    ERROR_BODY_MAX_BYTES,
    "truncate",
  ).catch(() => "");
}

function classifyHttpStatus(status: number): ErrorCodePair {
  if (status === 401) return ["auth_required", "codex_auth_failed"];
  if (status === 429) return ["rate_limited", "codex_rate_limited"];
  if (status >= 500)
    return ["service_unavailable", "codex_service_unavailable"];
  return ["request_failed", "codex_request_failed"];
}

function classifyStreamFailure(failure: StreamFailureDetail): ErrorCodePair {
  if (failure.code === "server_error") {
    return ["service_unavailable", "codex_service_unavailable"];
  }
  if (failure.code === "rate_limit_exceeded") {
    return ["rate_limited", "codex_rate_limited"];
  }
  return TRANSIENT_STREAM_MESSAGE_RE.test(failure.message)
    ? ["service_unavailable", "codex_service_unavailable"]
    : ["request_failed", "codex_request_failed"];
}

function findNestedErrorMessage(value: JsonValue): string | null {
  if (typeof value === "string") {
    const clean = value.replace(/\s+/g, " ").trim();
    return clean.length > 0 ? clean : null;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = findNestedErrorMessage(entry);
      if (found) return found;
    }
    return null;
  }
  const obj = toJsonObject(value);
  if (!obj) return null;
  for (const field of ["message", "detail", "error"]) {
    const child = obj[field];
    if (child === undefined) continue;
    const found = findNestedErrorMessage(child);
    if (found) return found;
  }
  return null;
}

export async function buildHttpFailure(args: {
  deadline: RequestDeadline;
  errorText?: string;
  operation: CodexOperationKind;
  response: Response;
}): Promise<AiServiceFailure> {
  const { deadline, errorText, operation, response } = args;
  const prefix = `Codex ${operation} request failed with HTTP ${response.status}`;

  if (isCloudflareChallenge(response)) {
    return new AiServiceFailure(
      "service_unavailable",
      "codex_service_unavailable",
      `${prefix}: chatgpt.com answered with a Cloudflare challenge that bb cannot solve. Retry, or set ${ROUTE_ENV_HINT[operation]} to an openai/ model with OPENAI_API_KEY.`,
    );
  }

  const rawBody = isHtmlContentType(response)
    ? ""
    : (errorText ?? (await readTruncatedErrorBody(response, deadline)));
  const clipped =
    rawBody.length > ERROR_SUMMARY_MAX_CHARS
      ? `${rawBody.slice(0, ERROR_SUMMARY_MAX_CHARS)}...`
      : rawBody;
  const collapsed = clipped.replace(/\s+/g, " ").trim();

  let detail = "";
  if (collapsed.length > 0) {
    let extracted = collapsed;
    try {
      extracted =
        findNestedErrorMessage(parseJsonValue(collapsed)) ?? collapsed;
    } catch {
      // Plain text error body.
    }
    detail = `: ${extracted}`;
  }

  const [code, detailCode] = classifyHttpStatus(response.status);
  return new AiServiceFailure(code, detailCode, `${prefix}${detail}`);
}

function extractOutputText(responseObj: JsonObject): string | null {
  const outputs = Array.isArray(responseObj.output) ? responseObj.output : null;
  if (!outputs) return null;

  for (const item of outputs) {
    const itemObj = toJsonObject(item);
    const content =
      itemObj && Array.isArray(itemObj.content) ? itemObj.content : null;
    if (!content) continue;
    for (const part of content) {
      const partObj = toJsonObject(part);
      if (!partObj) continue;
      const partType = asString(partObj.type);
      const text = asString(partObj.text) ?? asString(partObj.output_text);
      if (
        (partType === "output_text" || partType === "text") &&
        text !== null
      ) {
        return text;
      }
    }
  }
  return null;
}

function extractResponseError(
  responseObj: JsonObject,
): StreamFailureDetail | null {
  const errObj = responseObj.error ? toJsonObject(responseObj.error) : null;
  if (!errObj) return null;
  const code = asString(errObj.code);
  return {
    code,
    message: asString(errObj.message) ?? code ?? "Codex response failed",
  };
}

function inspectSseEvent(event: JsonObject): {
  failure: StreamFailureDetail | null;
  finalText: string | null;
  deltaText: string;
} {
  const kind = asString(event.type);
  if (kind === "error") {
    const code = asString(event.code);
    return {
      failure: {
        code,
        message: asString(event.message) ?? code ?? "Codex response failed",
      },
      finalText: null,
      deltaText: "",
    };
  }
  if (kind === "response.failed") {
    const respObj = event.response ? toJsonObject(event.response) : null;
    return {
      failure: (respObj && extractResponseError(respObj)) ?? {
        code: null,
        message: "Codex response failed",
      },
      finalText: null,
      deltaText: "",
    };
  }
  if (kind === "response.output_text.delta") {
    return {
      failure: null,
      finalText: null,
      deltaText: asString(event.delta) ?? "",
    };
  }
  if (kind === "response.completed" || kind === "response.done") {
    const respObj = event.response ? toJsonObject(event.response) : null;
    return {
      failure: respObj ? extractResponseError(respObj) : null,
      finalText: respObj ? extractOutputText(respObj) : null,
      deltaText: "",
    };
  }
  return { failure: null, finalText: null, deltaText: "" };
}

function parseSseDataJson(payload: string): JsonObject | null {
  let value: JsonValue;
  try {
    value = parseJsonValue(payload);
  } catch {
    throw new AiServiceFailure(
      "invalid_response",
      "codex_response_invalid",
      "Codex SSE event was not valid JSON.",
    );
  }
  return toJsonObject(value);
}

export async function readSseOutputText(
  response: Response,
  deadline: RequestDeadline,
  limits: { maxBytes: number; maxEventChars: number },
): Promise<string> {
  if (!response.body) {
    throw new AiServiceFailure(
      "invalid_response",
      "codex_response_invalid",
      "Codex response did not include a response body.",
    );
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  let streamedText = "";
  let completedText: string | null = null;
  let bytesSeen = 0;

  try {
    while (true) {
      const next = await deadline.readChunk(reader);
      if (next.done) break;

      bytesSeen += next.value.byteLength;
      if (bytesSeen > limits.maxBytes) throw oversizedFailure();

      pending += decoder.decode(next.value, { stream: true });
      if (pending.length > limits.maxEventChars) throw oversizedFailure();

      let boundary = pending.indexOf("\n\n");
      while (boundary !== -1) {
        const block = pending.slice(0, boundary);
        if (block.length > limits.maxEventChars) throw oversizedFailure();
        pending = pending.slice(boundary + 2);

        const dataPayload = block
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trim())
          .join("\n")
          .trim();

        if (dataPayload && dataPayload !== "[DONE]") {
          const event = parseSseDataJson(dataPayload);
          if (event) {
            const inspected = inspectSseEvent(event);
            if (inspected.failure) {
              const [code, detailCode] = classifyStreamFailure(
                inspected.failure,
              );
              throw new AiServiceFailure(
                code,
                detailCode,
                inspected.failure.message,
              );
            }
            if (inspected.finalText) completedText = inspected.finalText;
            if (inspected.deltaText) streamedText += inspected.deltaText;
          }
        }
        boundary = pending.indexOf("\n\n");
      }
    }
    pending += decoder.decode();
  } catch (err) {
    await cancelReaderQuietly(reader);
    throw err;
  }

  const output = completedText ?? streamedText;
  if (!output) {
    throw new AiServiceFailure(
      "invalid_response",
      "codex_response_invalid",
      "Codex response did not include structured output text.",
    );
  }
  return output;
}
