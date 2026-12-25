import type { JsonValue } from "@cloudroom/plugin-sdk";
import type {
  ExperimentalAiInferenceCompleteInput,
  ExperimentalAiInferenceCompleteOutput,
  ExperimentalAiVoiceTranscribeInput,
  ExperimentalAiVoiceTranscribeOutput,
} from "@cloudroom/plugin-sdk/ai-services";
import type { JsonObject } from "@cloudroom/plugin-sdk/provider-bridge";
import { fetchChatGpt } from "./chatgpt-fetch.js";
import {
  parseJsonValue,
  readCodexAuthCredentials,
  toJsonObject,
  type CodexAuthCredentials,
} from "./codex-auth.js";
import {
  buildChatGptHeaders,
  buildHttpFailure,
  buildOpenAiHeaders,
  isHtmlContentType,
  readBoundedText,
  readSseOutputText,
  readTruncatedErrorBody,
  RequestDeadline,
} from "./codex-http.js";
import { AiServiceFailure } from "./failure.js";

const CHATGPT_RESPONSES_ENDPOINT =
  "https://chatgpt.com/backend-api/codex/responses";
const CHATGPT_TRANSCRIBE_ENDPOINT =
  "https://chatgpt.com/backend-api/transcribe";
const OPENAI_RESPONSES_ENDPOINT = "https://api.openai.com/v1/responses";
const OPENAI_TRANSCRIBE_ENDPOINT =
  "https://api.openai.com/v1/audio/transcriptions";

const SSE_MAX_BYTES = 2 * 1024 * 1024;
const SSE_MAX_EVENT_CHARS = 1024 * 1024;
const TRANSCRIPTION_MAX_BYTES = 1024 * 1024;
const AUDIO_DOWNLOAD_MAX_BYTES = 25 * 1024 * 1024;

interface ResponsesRequestBody {
  model: string;
  instructions: string;
  reasoning: {
    effort: ExperimentalAiInferenceCompleteInput["reasoningEffort"];
  };
  store: boolean;
  stream: boolean;
  input: Array<{
    role: "user";
    content: Array<{ type: "input_text"; text: string }>;
  }>;
  text: {
    format: {
      type: "json_schema";
      name: string;
      strict: boolean;
      schema: JsonValue;
    };
  };
}

function enforceStrictObjectSchemas(schema: JsonValue): JsonValue {
  if (Array.isArray(schema)) return schema.map(enforceStrictObjectSchemas);
  const obj = toJsonObject(schema);
  if (!obj) return schema;

  const normalized: JsonObject = {};
  for (const [k, v] of Object.entries(obj)) {
    normalized[k] = enforceStrictObjectSchemas(v);
  }
  if (normalized.type === "object") {
    if (normalized.additionalProperties === undefined) {
      normalized.additionalProperties = false;
    }
    normalized.required = Object.keys(
      toJsonObject(normalized.properties) ?? {},
    );
  }
  return normalized;
}

function buildResponsesBody(
  command: ExperimentalAiInferenceCompleteInput,
): ResponsesRequestBody {
  return {
    model: command.model,
    instructions:
      "Follow the user prompt and respond with structured JSON that matches the requested schema.",
    // Cap xhigh to high so models without xhigh support still succeed.
    reasoning: {
      effort:
        command.reasoningEffort === "xhigh" ? "high" : command.reasoningEffort,
    },
    store: false,
    stream: true,
    input: [
      { role: "user", content: [{ type: "input_text", text: command.prompt }] },
    ],
    text: {
      format: {
        type: "json_schema",
        name: "result",
        strict: true,
        schema: enforceStrictObjectSchemas(command.outputSchema),
      },
    },
  };
}

function sendResponsesRequest(
  auth: CodexAuthCredentials,
  body: ResponsesRequestBody,
  deadline: RequestDeadline,
): Promise<Response> {
  const payload = JSON.stringify(body);
  return deadline.run((signal) =>
    auth.type === "chatgpt"
      ? fetchChatGpt({
          url: CHATGPT_RESPONSES_ENDPOINT,
          init: (cfHeaders) => ({
            method: "POST",
            headers: buildChatGptHeaders(auth, cfHeaders, true),
            body: payload,
            signal,
          }),
        })
      : fetch(OPENAI_RESPONSES_ENDPOINT, {
          method: "POST",
          headers: buildOpenAiHeaders(auth, true),
          body: payload,
          signal,
        }),
  );
}

function isUnsupportedReasoningEffortError(bodyText: string): boolean {
  try {
    const err = toJsonObject(toJsonObject(parseJsonValue(bodyText))?.error);
    return (
      err?.param === "reasoning.effort" && err.code === "unsupported_value"
    );
  } catch {
    return false;
  }
}

function parseJsonObjectOutput(raw: string): JsonObject {
  let value: JsonValue;
  try {
    value = parseJsonValue(raw);
  } catch {
    throw new AiServiceFailure(
      "invalid_response",
      "codex_response_invalid",
      "Codex structured output was not valid JSON.",
    );
  }
  const obj = toJsonObject(value);
  if (!obj) {
    throw new AiServiceFailure(
      "invalid_response",
      "codex_response_invalid",
      "Codex structured output was not a JSON object.",
    );
  }
  return obj;
}

export async function completeCodexInference(
  command: ExperimentalAiInferenceCompleteInput,
  signal?: AbortSignal,
): Promise<Extract<ExperimentalAiInferenceCompleteOutput, { ok: true }>> {
  const deadline = new RequestDeadline(command.timeoutMs, signal);
  const auth = await readCodexAuthCredentials();
  const body = buildResponsesBody(command);

  let response = await sendResponsesRequest(auth, body, deadline);
  let errorText: string | undefined;

  // Retry once at "low" if a model rejects reasoning.effort "none".
  if (
    body.reasoning.effort === "none" &&
    response.status === 400 &&
    !isHtmlContentType(response)
  ) {
    errorText = await readTruncatedErrorBody(response, deadline);
    if (isUnsupportedReasoningEffortError(errorText)) {
      errorText = undefined;
      response = await sendResponsesRequest(
        auth,
        { ...body, reasoning: { effort: "low" } },
        deadline,
      );
    }
  }

  if (!response.ok) {
    throw await buildHttpFailure({
      deadline,
      errorText,
      operation: "inference",
      response,
    });
  }

  const rawText = await readSseOutputText(response, deadline, {
    maxBytes: SSE_MAX_BYTES,
    maxEventChars: SSE_MAX_EVENT_CHARS,
  });
  return {
    ok: true,
    model: command.model,
    value: parseJsonObjectOutput(rawText),
  };
}

function resolveAudioDownloadUrl(audioUrl: string): string {
  if (!audioUrl.startsWith("/")) return audioUrl;
  const baseUrl = process.env.ROOM_SERVER_URL;
  if (!baseUrl) {
    throw new AiServiceFailure(
      "request_failed",
      "codex_audio_url_unresolved",
      "Server URL is unavailable to fetch voice audio.",
    );
  }
  return new URL(audioUrl, baseUrl).href;
}

async function loadAudioBlob(
  command: ExperimentalAiVoiceTranscribeInput,
  deadline: RequestDeadline,
): Promise<Blob> {
  if (command.audioBase64 !== undefined) {
    return new Blob([Buffer.from(command.audioBase64, "base64")], {
      type: command.mimeType,
    });
  }
  if (command.audioUrl === undefined) {
    throw new AiServiceFailure(
      "request_failed",
      "codex_audio_missing",
      "Voice transcription request did not include audio.",
    );
  }

  const targetUrl = resolveAudioDownloadUrl(command.audioUrl);
  const bytes = await deadline.run(async (signal) => {
    const res = await fetch(targetUrl, {
      method: "GET",
      redirect: "error",
      signal,
    });
    if (!res.ok) {
      throw new AiServiceFailure(
        "service_unavailable",
        "codex_audio_fetch_failed",
        `Failed to load voice audio (HTTP ${res.status}).`,
      );
    }
    const declared = Number(res.headers.get("content-length"));
    if (declared > AUDIO_DOWNLOAD_MAX_BYTES) {
      throw new AiServiceFailure(
        "request_failed",
        "codex_audio_too_large",
        "Voice audio exceeds the 25MB limit.",
      );
    }
    const payload = new Uint8Array(await res.arrayBuffer());
    if (
      payload.byteLength === 0 ||
      payload.byteLength > AUDIO_DOWNLOAD_MAX_BYTES
    ) {
      throw new AiServiceFailure(
        "request_failed",
        "codex_audio_invalid",
        "Voice audio payload was empty or exceeded 25MB.",
      );
    }
    return payload;
  });

  return new Blob([bytes], { type: command.mimeType });
}

function buildAudioForm(
  command: ExperimentalAiVoiceTranscribeInput,
  audioBlob: Blob,
): FormData {
  const form = new FormData();
  form.set("file", audioBlob, command.filename);
  form.set("model", command.model);
  if (command.prompt !== null) form.set("prompt", command.prompt);
  return form;
}

function parseTranscriptJson(rawText: string): string {
  let value: JsonValue;
  try {
    value = parseJsonValue(rawText);
  } catch {
    throw new AiServiceFailure(
      "invalid_response",
      "codex_response_invalid",
      "Codex transcription response was not valid JSON.",
    );
  }
  const obj = toJsonObject(value);
  const text = obj && typeof obj.text === "string" ? obj.text : null;
  if (text === null) {
    throw new AiServiceFailure(
      "invalid_response",
      "codex_response_invalid",
      "Codex transcription response did not include transcript text.",
    );
  }
  return text;
}

export async function transcribeCodexVoice(
  command: ExperimentalAiVoiceTranscribeInput,
): Promise<Extract<ExperimentalAiVoiceTranscribeOutput, { ok: true }>> {
  const deadline = new RequestDeadline(command.timeoutMs);
  const auth = await readCodexAuthCredentials();
  const audioBlob = await loadAudioBlob(command, deadline);

  const response = await deadline.run((signal) =>
    auth.type === "chatgpt"
      ? fetchChatGpt({
          url: CHATGPT_TRANSCRIBE_ENDPOINT,
          init: (cfHeaders) => ({
            method: "POST",
            headers: buildChatGptHeaders(auth, cfHeaders, false),
            body: buildAudioForm(command, audioBlob),
            signal,
          }),
        })
      : fetch(OPENAI_TRANSCRIBE_ENDPOINT, {
          method: "POST",
          headers: buildOpenAiHeaders(auth, false),
          body: buildAudioForm(command, audioBlob),
          signal,
        }),
  );

  if (!response.ok) {
    throw await buildHttpFailure({
      deadline,
      operation: "transcription",
      response,
    });
  }

  const text = await readBoundedText(
    response,
    deadline,
    TRANSCRIPTION_MAX_BYTES,
    "throw",
  );
  return { ok: true, model: command.model, text: parseTranscriptJson(text) };
}
