import { Buffer } from "node:buffer";
import { jsonValueSchema, type JsonObject, type JsonValue } from "@cloudroom/domain";
import type { SystemVoiceTranscriptionResponse } from "@cloudroom/server-contract";
import {
  parseProviderModelConfig,
  type ProviderModelInfo,
} from "@cloudroom/config/inference-model";
import type { LoggedWorkSessionDeps } from "../../types.js";
import { ApiError } from "../../errors.js";
import { requireConnectedPrimaryHostId } from "../hosts/primary-host.js";
import { CloudroomError } from "../cloudroom/client.js";
import { cloudroom } from "../cloudroom/commands.js";
import { runtimeErrorLogFields } from "../lib/error-log-fields.js";
import {
  AI_SERVICE_ERROR_CODES,
  AiServiceCallError,
} from "./ai-service-call.js";
import type { AiServiceRegistration } from "./ai-service-registry.js";
import { issueVoiceAudioToken } from "./voice-audio-store.js";
import {
  INFERENCE_POLICY,
  inferenceCompleteWithFallback,
} from "./inference.js";
import { Type } from "@earendil-works/pi-ai";

interface TranscribeVoiceInputArgs {
  file: File;
  prompt?: string;
  /** Came through the Connect relay (phone), which gives the Mac only 30 s to answer. */
  relayed?: boolean;
}

type OptionalJsonValue = JsonValue | null | undefined;

const OPENAI_TRANSCRIPTION_PROVIDER = "openai";
const VOICE_TRANSCRIPTION_MAX_BYTES = 25 * 1024 * 1024;
// Above 5 MB, base64-encoded JSON nears the 8 MiB host RPC cap, so larger clips pull over a one-time internal URL.
const AI_SERVICE_INLINE_AUDIO_MAX_BYTES = 5 * 1024 * 1024;
const BACKUP_VOICE_MAX_BYTES = VOICE_TRANSCRIPTION_MAX_BYTES;
// Per attempt: 10 s plus 90 s per MB, at most 3 minutes. At 24 kbps, a 7-minute (~1.2 MB) recording gets ~2 minutes (#1338).
// Relayed requests keep 10 s per attempt, as before, so a fast backup still answers inside the relay's 30 s.
const VOICE_TIMEOUT_MS_PER_MB = 90_000;
const VOICE_MAX_TIMEOUT_MS = 180_000;
const voiceTranscriptionSchema = Type.Object({ text: Type.String() });

function baseAudioMimeType(raw: string | undefined, fallback: string): string {
  const base = raw?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return base.length > 0 ? base : fallback;
}

function voiceTimeoutMs(args: TranscribeVoiceInputArgs): number {
  const baseMs = INFERENCE_POLICY.voiceTranscription.timeoutMs;
  if (args.relayed === true) return baseMs;
  const perMb = (VOICE_TIMEOUT_MS_PER_MB * args.file.size) / (1024 * 1024);
  return Math.min(VOICE_MAX_TIMEOUT_MS, Math.round(baseMs + perMb));
}

function parseTranscriptionModel(model: string): ProviderModelInfo {
  return parseProviderModelConfig({
    name: "ROOM_TRANSCRIPTION",
    value: model,
  });
}

function voiceService(
  deps: LoggedWorkSessionDeps,
  modelInfo: ProviderModelInfo,
): AiServiceRegistration | null {
  const service = deps.aiServices.get(modelInfo.provider);
  return service !== null && service.kinds?.includes("voice") === true ? service : null;
}

function isPrimaryHostConnected(deps: LoggedWorkSessionDeps): boolean {
  try {
    requireConnectedPrimaryHostId(deps);
    return true;
  } catch {
    return false;
  }
}

export function resolveVoiceTranscriptionEnabled(
  deps: LoggedWorkSessionDeps,
): boolean {
  const modelInfo = parseTranscriptionModel(deps.config.transcriptionModel);
  if (modelInfo.provider === OPENAI_TRANSCRIPTION_PROVIDER) {
    return deps.config.openAiApiKey.length > 0;
  }
  if (voiceService(deps, modelInfo) !== null) {
    return isPrimaryHostConnected(deps);
  }
  return false;
}

function trimPrompt(prompt: string | undefined): string | null {
  const trimmed = prompt?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

function jsonObjectFromValue(value: OptionalJsonValue): JsonObject | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value;
}

function jsonStringProperty(
  value: OptionalJsonValue,
  propertyName: string,
): string | null {
  const object = jsonObjectFromValue(value);
  const propertyValue = object?.[propertyName];
  return typeof propertyValue === "string" ? propertyValue : null;
}

function openAiErrorMessage(payload: OptionalJsonValue): string {
  const object = jsonObjectFromValue(payload);
  const error = object?.error;
  return jsonStringProperty(error, "message") ?? "Voice transcription failed";
}

async function readJsonValue(response: Response): Promise<JsonValue | null> {
  const text = await response.text();
  if (text.trim().length === 0) {
    return null;
  }
  try {
    return jsonValueSchema.parse(JSON.parse(text));
  } catch {
    return null;
  }
}

function buildTranscriptionTimeoutError(): ApiError {
  return new ApiError(
    504,
    "transcription_timeout",
    "Voice transcription timed out",
    true,
  );
}

function buildTranscriptionUnavailableError(): ApiError {
  return new ApiError(
    503,
    "transcription_unavailable",
    "Voice transcription is temporarily unavailable. Please try again in a moment.",
    true,
  );
}

async function transcribeWithAiService(
  deps: LoggedWorkSessionDeps,
  service: AiServiceRegistration,
  modelInfo: ProviderModelInfo,
  args: TranscribeVoiceInputArgs,
): Promise<string> {
  const hostId = requireConnectedPrimaryHostId(deps);
  const audioBytes = Buffer.from(await args.file.arrayBuffer());
  const mimeType = baseAudioMimeType(args.file.type, "application/octet-stream");
  const filename = args.file.name || "voice-input";
  const inlineBase64 =
    audioBytes.byteLength <= AI_SERVICE_INLINE_AUDIO_MAX_BYTES
      ? audioBytes.toString("base64")
      : null;
  const prompt = trimPrompt(args.prompt) ?? "";
  const transcriptionModel = `${modelInfo.provider}/${modelInfo.modelId}`;
  const transcription = await inferenceCompleteWithFallback(deps, {
    ...INFERENCE_POLICY.voiceTranscription,
    timeoutMs: voiceTimeoutMs(args),
    complete: async (model, attemptPrompt, timeoutMs) => {
      const attemptModel = parseTranscriptionModel(model);
      const rpcTimeoutMs = timeoutMs + INFERENCE_POLICY.hostRpcGraceMs;
      const audioLease =
        inlineBase64 === null
          ? issueVoiceAudioToken(deps.aiServices, {
              bytes: audioBytes,
              mimeType,
              ttlMs: rpcTimeoutMs,
            })
          : null;
      try {
        const result = await service.transcribeVoice(
          {
            serviceId: service.id,
            model: attemptModel.modelId,
            ...(inlineBase64 !== null
              ? { audioBase64: inlineBase64 }
              : { audioUrl: audioLease!.path }),
            mimeType,
            filename,
            prompt: trimPrompt(attemptPrompt),
            timeoutMs,
          },
          { hostId, timeoutMs: rpcTimeoutMs },
        );
        if (!result.ok) {
          throw new AiServiceCallError(service.id, result.code, result.message);
        }
        return { text: result.text };
      } finally {
        audioLease?.revoke();
      }
    },
    fallbackModel: transcriptionModel,
    label: "Voice transcription",
    primaryModel: transcriptionModel,
    prompt,
    schema: voiceTranscriptionSchema,
  }).catch((error: Error) => error);
  if (!(transcription instanceof Error) && transcription) {
    return transcription.text;
  }
  if (!(transcription instanceof Error)) {
    throw buildTranscriptionUnavailableError();
  }
  if (
    (transcription instanceof AiServiceCallError &&
      transcription.code === "timeout") ||
    (transcription instanceof ApiError &&
      transcription.body.code === "command_timeout")
  ) {
    throw buildTranscriptionTimeoutError();
  }
  if (
    transcription instanceof AiServiceCallError &&
    (transcription.code === "rate_limited" ||
      transcription.code === "service_unavailable")
  ) {
    throw buildTranscriptionUnavailableError();
  }
  throw transcription;
}

async function transcribeWithOpenAi(
  deps: LoggedWorkSessionDeps,
  modelInfo: ProviderModelInfo,
  args: TranscribeVoiceInputArgs,
): Promise<string> {
  if (!deps.config.openAiApiKey) {
    throw new ApiError(
      501,
      "not_configured",
      "Voice transcription requires OPENAI_API_KEY for openai/* transcription",
    );
  }

  const formData = new FormData();
  formData.set("model", modelInfo.modelId);
  const cleanType = baseAudioMimeType(args.file.type, "");
  const uploadFile =
    cleanType && cleanType !== args.file.type
      ? new File([args.file], args.file.name || "recording.webm", {
          type: cleanType,
        })
      : args.file;
  formData.set("file", uploadFile, uploadFile.name);
  const prompt = trimPrompt(args.prompt);
  if (prompt) {
    formData.set("prompt", prompt);
  }

  const abortController = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    abortController.abort();
  }, voiceTimeoutMs(args));
  timer.unref();

  let response: Response;
  try {
    response = await fetch("https://api.openai.com/v1/audio/transcriptions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${deps.config.openAiApiKey}`,
      },
      body: formData,
      signal: abortController.signal,
    });
  } catch (error) {
    if (timedOut) {
      throw buildTranscriptionTimeoutError();
    }
    deps.logger.warn(
      runtimeErrorLogFields(deps.config, error),
      "OpenAI voice transcription request failed",
    );
    throw new ApiError(
      502,
      "provider_rpc_error",
      "Voice transcription request failed",
    );
  } finally {
    clearTimeout(timer);
  }

  const payload = await readJsonValue(response);
  if (!response.ok) {
    // A bad key is "not set up", the same as a Codex 401 (#2896).
    throw new ApiError(
      502,
      response.status === 401
        ? AI_SERVICE_ERROR_CODES.auth_required
        : "provider_rpc_error",
      openAiErrorMessage(payload),
    );
  }

  const text = jsonStringProperty(payload, "text");
  if (!text) {
    throw new ApiError(502, "provider_rpc_error", "Voice transcription failed");
  }

  return text;
}

export function assertValidVoiceAudioFile(file: File): void {
  if (file.size === 0) {
    throw new ApiError(400, "invalid_request", "Audio file must not be empty");
  }
  if (file.size > VOICE_TRANSCRIPTION_MAX_BYTES) {
    throw new ApiError(400, "invalid_request", "Audio file exceeds 25MB limit");
  }
}

function isPrimaryUnconfigured(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (error.body.code === "not_configured" ||
      error.body.code === AI_SERVICE_ERROR_CODES.auth_required)
  );
}

/** The backup's real failure instead of a Codex login error (ADR 20261201-000830, #3604): the website's own 4xx
 *  message (limits, plan, no speech), and a retryable error for its 5xx, network failures and timeouts. */
function userFacingBackupError(error: unknown): ApiError | null {
  if (error instanceof CloudroomError) {
    // A 401 here means this computer's Cloudroom login is broken, and a 401 answer over the relay would ask the
    // viewer to sign in to the remote Mac instead (#3604). Handled as a 502 guidance error below when Codex isn't set up.
    if (error.status === 401) return null;
    if (
      error.status !== null &&
      error.status >= 400 &&
      error.status < 500 &&
      error.code !== "r2_upload_failed" &&
      error.message.trim().length > 0
    ) {
      return new ApiError(
        error.status as 400,
        error.code ??
          (error.status === 429
            ? "rate_limited"
            : error.status === 403
              ? "forbidden"
              : "invalid_request"),
        error.message,
        false,
      );
    }
    return buildTranscriptionUnavailableError();
  }
  // The backup's own fetch timeouts (AbortSignal.timeout) and network failures ("fetch failed").
  if (error instanceof DOMException && error.name === "TimeoutError") {
    return buildTranscriptionTimeoutError();
  }
  if (error instanceof TypeError) return buildTranscriptionUnavailableError();
  return null;
}

/** Guidance when default Codex voice auth isn't set up and Cloudroom backup couldn't run because the user is signed
 *  out or their Cloudroom login was rejected (401 or 403 desktop_signed_out) (#4092). Keeps HTTP 502 so the relay
 *  never treats it as a remote-host 401. */
function buildVoiceAuthGuidanceError(
  primaryError: unknown,
  backupAttempted: boolean,
  backupError: unknown,
): ApiError | null {
  if (
    !(primaryError instanceof AiServiceCallError) ||
    primaryError.serviceId !== "codex" ||
    primaryError.code !== "auth_required"
  ) {
    return null;
  }
  if (
    backupError instanceof CloudroomError &&
    backupError.code !== "r2_upload_failed" &&
    (backupError.status === 401 || backupError.code === "desktop_signed_out")
  ) {
    return new ApiError(
      502,
      AI_SERVICE_ERROR_CODES.auth_required,
      "Sign in to Cloudroom again for built-in voice transcription, or connect Codex in Settings → Agents → Harness.",
      false,
    );
  }
  if (backupAttempted && backupError === null) {
    return new ApiError(
      502,
      AI_SERVICE_ERROR_CODES.auth_required,
      "Sign in to Cloudroom for built-in voice transcription, or connect Codex in Settings → Agents → Harness.",
      false,
    );
  }
  return null;
}

export async function transcribeVoiceInput(
  deps: LoggedWorkSessionDeps,
  args: TranscribeVoiceInputArgs,
): Promise<SystemVoiceTranscriptionResponse> {
  assertValidVoiceAudioFile(args.file);

  try {
    const text = await transcribeWithConfiguredModel(deps, args);
    if (text.trim()) return { text, source: "primary" };
    throw new ApiError(
      422,
      "empty_transcript",
      "Voice transcription returned an empty result.",
    );
  } catch (error) {
    const backupAttempted = args.file.size <= BACKUP_VOICE_MAX_BYTES;
    let backupError: unknown = null;
    const backup = backupAttempted
      ? await cloudroom(deps)
          .sandboxes.transcribe(args.file)
          .catch((err: unknown) => {
            backupError = err;
            deps.logger.warn(
              runtimeErrorLogFields(deps.config, err),
              "Backup voice transcription failed",
            );
            return null;
          })
      : null;
    if (backup === null) {
      if (isPrimaryUnconfigured(error)) {
        const surfaced =
          buildVoiceAuthGuidanceError(error, backupAttempted, backupError) ??
          userFacingBackupError(backupError);
        if (surfaced) throw surfaced;
      }
      throw error;
    }
    deps.logger.info(
      runtimeErrorLogFields(deps.config, error),
      "Voice transcription used the Cloudroom backup",
    );
    // Warn only when the main service is set up and failed: signed out or off, the backup is the normal route.
    const mainSetUp = !isPrimaryUnconfigured(error);
    return {
      text: backup,
      source: "backup",
      ...(mainSetUp ? { warn: true as const } : {}),
    };
  }
}

async function transcribeWithConfiguredModel(
  deps: LoggedWorkSessionDeps,
  args: TranscribeVoiceInputArgs,
): Promise<string> {
  const modelInfo = parseTranscriptionModel(deps.config.transcriptionModel);
  if (modelInfo.provider === OPENAI_TRANSCRIPTION_PROVIDER) {
    return transcribeWithOpenAi(deps, modelInfo, args);
  }
  const service = voiceService(deps, modelInfo);
  if (service !== null) {
    return transcribeWithAiService(deps, service, modelInfo, args);
  }

  // Off, uninstalled, or failed to load: a retry alone can't fix it, so say where to look (#2665).
  const plugin =
    modelInfo.provider.charAt(0).toUpperCase() + modelInfo.provider.slice(1);
  throw new ApiError(
    501,
    "not_configured",
    `Voice input uses the ${plugin} plugin, which isn't loaded. Turn it on in Settings → Plugins, then press Retry.`,
  );
}
