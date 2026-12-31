import { setTimeout as delay } from "node:timers/promises";
import { SERVER_DIRECT_AI_SERVICE_IDS } from "@cloudroom/plugin-sdk/internal/host-policy";
import type { ExperimentalAiInferenceCompleteInput } from "@cloudroom/plugin-sdk/ai-services";
import { getAppSettings } from "@cloudroom/db";
import { jsonObjectSchema, type JsonObject, type JsonValue } from "@cloudroom/domain";
import {
  parseProviderModelConfig,
  type ProviderModelInfo,
} from "@cloudroom/config/inference-model";
import type { Static, TSchema, Tool, ToolCall } from "@earendil-works/pi-ai";
import type { builtinModels as BuiltinModelsFn } from "@earendil-works/pi-ai/providers/all";
import { loadPiAiRuntime } from "../../pi-ai-loader.js";
import type { AppDeps, LoggedWorkSessionDeps } from "../../types.js";
import { ApiError } from "../../errors.js";
import { providerLoginEnv } from "../hosts/host-environment.js";
import { requireConnectedPrimaryHostId } from "../hosts/primary-host.js";
import { runtimeErrorLogFields } from "../lib/error-log-fields.js";
import {
  AI_SERVICE_ERROR_CODES,
  AiServiceCallError,
  isTransientAiServiceError,
} from "./ai-service-call.js";

type BaseInferenceDeps = Pick<AppDeps, "config" | "logger">;

type InferenceModels = ReturnType<typeof BuiltinModelsFn>;

let piAiRuntimePromise: ReturnType<typeof loadPiAiRuntime> | undefined;
let inferenceModelsPromise: Promise<InferenceModels> | undefined;

function getPiAiRuntime() {
  piAiRuntimePromise ??= loadPiAiRuntime();
  return piAiRuntimePromise;
}

async function getInferenceModels(): Promise<InferenceModels> {
  inferenceModelsPromise ??= getPiAiRuntime().then(({ builtinModels }) =>
    builtinModels(),
  );
  return inferenceModelsPromise;
}

async function getValidateToolCall() {
  return (await getPiAiRuntime()).validateToolCall;
}

export function isServerDirectAiServiceId(id: string): boolean {
  return SERVER_DIRECT_AI_SERVICE_IDS.includes(id);
}

async function getInferenceModel(
  deps: BaseInferenceDeps,
  modelInfo: ProviderModelInfo,
): Promise<ReturnType<InferenceModels["getModel"]> | null> {
  const models = await getInferenceModels();
  const model = models.getModel(
    modelInfo.provider,
    modelInfo.modelId,
  );
  if (!model) {
    deps.logger.warn(
      { provider: modelInfo.provider },
      "Unsupported inference provider",
    );
    return null;
  }
  return model;
}

const RESULT_TOOL_NAME = "result";
const DEFAULT_INFERENCE_TIMEOUT_MS = 30_000;

export const INFERENCE_POLICY = {
  hostRpcGraceMs: 1_000,
  commitMessage: { maxAttempts: 2, retryDelayMs: 0, timeoutMs: 5_000 },
  // Naming tries its model, the fallback, then its model again.
  threadMetadata: { maxAttempts: 3, retryDelayMs: 250, timeoutMs: 30_000 },
  threadPurpose: { maxAttempts: 2, retryDelayMs: 250, timeoutMs: 90_000 },
  // A suggestion that arrives late is useless; allow one fallback attempt.
  promptSuggestion: { maxAttempts: 2, retryDelayMs: 0, timeoutMs: 8_000 },
  // Someone waits for the link, which keeps its name for good.
  linkName: { maxAttempts: 2, retryDelayMs: 0, timeoutMs: 10_000 },
  skillSuggestion: { maxAttempts: 1, retryDelayMs: 0, timeoutMs: 30_000 },
  // Voice: the base timeout; voice-transcription.ts adds time per MB of audio.
  voiceTranscription: { maxAttempts: 2, retryDelayMs: 250, timeoutMs: 10_000 },
} as const;

type InferenceReasoningEffort =
  ExperimentalAiInferenceCompleteInput["reasoningEffort"];
type InferencePriority = "interactive" | "background";

const CLAUDE_HELPER_MAX_CONCURRENT = 2;
const CLAUDE_HELPER_MAX_BACKGROUND = 1;

const claudeHelperSlots = {
  active: 0,
  activeBackground: 0,
  waiters: [] as { background: boolean; wake: () => void }[],
};

function createAbortError(): Error {
  return Object.assign(new Error("Inference request was cancelled"), {
    name: "AbortError",
  });
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function canAcquireClaudeSlot(background: boolean): boolean {
  return (
    claudeHelperSlots.active < CLAUDE_HELPER_MAX_CONCURRENT &&
    (!background ||
      claudeHelperSlots.activeBackground < CLAUDE_HELPER_MAX_BACKGROUND)
  );
}

function wakeNextClaudeWaiter(): void {
  const nextIndex = claudeHelperSlots.waiters.findIndex((waiter) =>
    canAcquireClaudeSlot(waiter.background),
  );
  if (nextIndex !== -1) {
    claudeHelperSlots.waiters.splice(nextIndex, 1)[0]?.wake();
  }
}

async function withClaudeHelperSlot<T>(
  background: boolean,
  signal: AbortSignal | undefined,
  run: () => Promise<T>,
): Promise<T> {
  if (signal?.aborted) throw createAbortError();
  while (!canAcquireClaudeSlot(background)) {
    await new Promise<void>((resolve, reject) => {
      const waiter = {
        background,
        wake: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        },
      };
      const onAbort = () => {
        const index = claudeHelperSlots.waiters.indexOf(waiter);
        if (index !== -1) claudeHelperSlots.waiters.splice(index, 1);
        reject(createAbortError());
      };
      claudeHelperSlots.waiters.push(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    if (signal?.aborted) {
      wakeNextClaudeWaiter();
      throw createAbortError();
    }
  }
  claudeHelperSlots.active += 1;
  if (background) claudeHelperSlots.activeBackground += 1;
  try {
    return await run();
  } finally {
    claudeHelperSlots.active -= 1;
    if (background) claudeHelperSlots.activeBackground -= 1;
    wakeNextClaudeWaiter();
  }
}

interface InferenceCompleteArgs<T extends TSchema> {
  /** A folder the model may read with read-only tools, where the service supports it. */
  folder?: string;
  model?: string;
  priority?: InferencePriority;
  prompt: string;
  reasoningEffort?: InferenceReasoningEffort;
  schema: T;
  signal?: AbortSignal;
  timeoutMs?: number;
}

interface InferenceTimeoutErrorArgs {
  timeoutMs: number;
}

export class InferenceTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(args: InferenceTimeoutErrorArgs) {
    super(`Inference request timed out after ${args.timeoutMs}ms`);
    this.name = "InferenceTimeoutError";
    this.timeoutMs = args.timeoutMs;
  }
}

function toToolCallArguments(value: JsonValue): JsonObject {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Structured inference result must be a JSON object");
  }
  return value;
}

async function validateStructuredResult<T extends TSchema>(
  schema: T,
  value: JsonValue,
): Promise<Static<T>> {
  const tools: Tool<T>[] = [
    {
      name: RESULT_TOOL_NAME,
      description: "Return the result as structured JSON.",
      parameters: schema,
    },
  ];
  const toolCall: ToolCall = {
    type: "toolCall",
    id: "codex_result",
    name: RESULT_TOOL_NAME,
    arguments: toToolCallArguments(value),
  };

  const validateToolCall = await getValidateToolCall();
  return validateToolCall(tools, toolCall) as Static<T>;
}

function isTransientInferenceError(error: Error): boolean {
  return (
    error instanceof InferenceTimeoutError || isTransientAiServiceError(error)
  );
}

interface InferenceCompleteWithFallbackArgs<T extends TSchema> {
  complete?: (
    model: string,
    prompt: string,
    timeoutMs: number,
  ) => Promise<Static<T> | null>;
  fallbackModel?: string;
  folder?: string;
  /** Also try a different fallback model after non-transient failures. */
  fallbackOnAnyError?: boolean;
  label: string;
  logContext?: JsonObject;
  maxAttempts: number;
  primaryModel?: string;
  priority?: InferencePriority;
  prompt: string;
  reasoningEffort?: InferenceReasoningEffort;
  retryDelayMs: number;
  schema: T;
  signal?: AbortSignal;
  timeoutMs: number;
}

export async function inferenceCompleteWithFallback<T extends TSchema>(
  deps: LoggedWorkSessionDeps,
  args: InferenceCompleteWithFallbackArgs<T>,
): Promise<Static<T> | null> {
  const startedAt = Date.now();
  const maxAttempts = Math.max(1, args.maxAttempts);
  const primaryModel = args.primaryModel ?? deps.config.inferenceModel;
  const fallbackModel =
    args.fallbackModel ?? deps.config.inferenceFallbackModel;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (args.signal?.aborted) throw createAbortError();
    // Attempts alternate, so a third attempt retries the primary after the fallback fails.
    const model = attempt % 2 === 1 ? primaryModel : fallbackModel;
    try {
      const value = args.complete
        ? await args.complete(model, args.prompt, args.timeoutMs)
        : await inferenceComplete(deps, {
            ...(args.folder ? { folder: args.folder } : {}),
            model,
            ...(args.priority ? { priority: args.priority } : {}),
            prompt: args.prompt,
            ...(args.reasoningEffort
              ? { reasoningEffort: args.reasoningEffort }
              : {}),
            schema: args.schema,
            ...(args.signal ? { signal: args.signal } : {}),
            timeoutMs: args.timeoutMs,
          });
      if (
        value === null &&
        args.fallbackOnAnyError &&
        fallbackModel !== primaryModel &&
        attempt < maxAttempts
      ) {
        throw new AiServiceCallError(
          "inference",
          "invalid_response",
          "Inference returned no structured result.",
        );
      }
      if (attempt > 1) {
        deps.logger.info(
          {
            attempts: attempt,
            durationMs: Date.now() - startedAt,
            maxAttempts,
            model,
            reason: "transient-failure",
            timeoutMs: args.timeoutMs,
            ...args.logContext,
          },
          `${args.label} completed with fallback model`,
        );
      }
      if (value === null) {
        deps.logger.warn(
          {
            attempts: attempt,
            durationMs: Date.now() - startedAt,
            reason: "no-result",
            ...args.logContext,
          },
          `${args.label} returned no result`,
        );
      }
      return value;
    } catch (error) {
      if (args.signal?.aborted || isAbortError(error)) {
        throw isAbortError(error) ? error : createAbortError();
      }
      const err =
        error instanceof Error
          ? error
          : new Error(`Non-Error thrown during ${args.label.toLowerCase()}`);
      const transient = isTransientInferenceError(err);
      const switchModel =
        args.fallbackOnAnyError === true && fallbackModel !== primaryModel;
      if ((transient || switchModel) && attempt < maxAttempts) {
        deps.logger.info(
          {
            attempt,
            errorCode:
              err instanceof ApiError
                ? err.body.code
                : err instanceof AiServiceCallError
                  ? AI_SERVICE_ERROR_CODES[err.code]
                  : "timeout",
            errorMessage: err.message.slice(0, 300),
            fallbackModel,
            maxAttempts,
            model,
            reason: transient ? "transient-failure" : "failure",
            ...(err instanceof InferenceTimeoutError
              ? { timeoutMs: err.timeoutMs }
              : {}),
            ...args.logContext,
          },
          `${args.label} failed${transient ? " transiently" : ""}; using fallback model`,
        );
        if (args.retryDelayMs > 0) {
          await delay(args.retryDelayMs);
        }
        continue;
      }
      const fields = {
        attempts: attempt,
        durationMs: Date.now() - startedAt,
        maxAttempts,
        model,
        ...args.logContext,
      };
      if (err instanceof InferenceTimeoutError) {
        deps.logger.info(
          { ...fields, reason: "timeout", timeoutMs: err.timeoutMs },
          `${args.label} timed out`,
        );
      } else {
        deps.logger.warn(
          {
            ...fields,
            ...runtimeErrorLogFields(deps.config, err),
            reason: "failed",
          },
          `${args.label} failed`,
        );
      }
      throw err;
    }
  }

  throw new Error("Inference fallback loop completed without an outcome");
}

async function completeWithAiService<T extends TSchema>(
  deps: LoggedWorkSessionDeps,
  modelInfo: ProviderModelInfo,
  args: InferenceCompleteArgs<T>,
): Promise<Static<T> | null> {
  const service = deps.aiServices.get(modelInfo.provider);
  if (service === null || !service.kinds?.includes("inference")) {
    throw new ApiError(
      501,
      "not_configured",
      `No loaded plugin registers AI service "${modelInfo.provider}" for inference`,
    );
  }
  // Remove signed the agent out (ADR 0327), so helpers skip it until Add back instead of retrying its missing login (#3179).
  if (getAppSettings(deps.db).hiddenProviderIds.includes(service.id)) {
    throw new ApiError(
      409,
      "agent_removed",
      `Agent "${service.id}" is removed from Cloudroom. Add it back in Settings → Agents to use it again.`,
    );
  }
  const hostId = requireConnectedPrimaryHostId(deps);
  const timeoutMs = args.timeoutMs ?? DEFAULT_INFERENCE_TIMEOUT_MS;
  const run = async (): Promise<Static<T> | null> => {
    if (args.signal?.aborted) throw createAbortError();
    // An AI service shares its provider's id, so helper calls run on the login that provider's threads use.
    const env = await providerLoginEnv(deps, {
      hostId,
      providerId: service.id,
    });
    if (args.signal?.aborted) throw createAbortError();
    const result = await service.completeInference(
      {
        serviceId: service.id,
        model: modelInfo.modelId,
        reasoningEffort: args.reasoningEffort ?? "none",
        prompt: args.prompt,
        // A JSON round trip drops TypeBox's hidden `~kind` keys, which Claude Code's strict schema check rejects.
        outputSchema: jsonObjectSchema.parse(
          JSON.parse(JSON.stringify(args.schema)),
        ),
        timeoutMs,
        ...(args.folder ? { folder: args.folder } : {}),
        ...(Object.keys(env).length > 0 ? { env } : {}),
      },
      {
        hostId,
        timeoutMs: timeoutMs + INFERENCE_POLICY.hostRpcGraceMs,
        ...(args.signal ? { signal: args.signal } : {}),
      },
    );
    if (!result.ok) {
      if (args.signal?.aborted) throw createAbortError();
      if (result.code === "timeout") {
        throw new InferenceTimeoutError({ timeoutMs });
      }
      throw new AiServiceCallError(service.id, result.code, result.message);
    }
    return validateStructuredResult(
      args.schema,
      jsonObjectSchema.parse(result.value),
    );
  };
  return service.id === "claude-code"
    ? withClaudeHelperSlot(args.priority === "background", args.signal, run)
    : run();
}

export async function inferenceComplete<T extends TSchema>(
  deps: LoggedWorkSessionDeps,
  args: InferenceCompleteArgs<T>,
): Promise<Static<T> | null> {
  const configuredModel = args.model ?? deps.config.inferenceModel;
  const modelInfo = parseProviderModelConfig({
    name:
      args.model === undefined ? "ROOM_INFERENCE" : "inference model override",
    value: configuredModel,
  });
  if (
    !isServerDirectAiServiceId(modelInfo.provider) &&
    deps.aiServices.get(modelInfo.provider) !== null
  ) {
    return completeWithAiService(deps, modelInfo, args);
  }

  const model = await getInferenceModel(deps, modelInfo);
  if (!model) {
    return null;
  }

  const tools: Tool<T>[] = [
    {
      name: RESULT_TOOL_NAME,
      description: "Return the result as structured JSON.",
      parameters: args.schema,
    },
  ];

  const timeoutMs = args.timeoutMs;
  const abortController = timeoutMs || args.signal ? new AbortController() : null;
  const onCallerAbort = () => abortController?.abort();
  if (args.signal?.aborted) throw createAbortError();
  args.signal?.addEventListener("abort", onCallerAbort, { once: true });
  const context = {
    messages: [
      {
        role: "user" as const,
        content: args.prompt,
        timestamp: Date.now(),
      },
    ],
    tools,
  };
  const options = abortController
    ? { signal: abortController.signal }
    : undefined;
  const reasoning =
    args.reasoningEffort && args.reasoningEffort !== "none"
      ? args.reasoningEffort
      : null;
  const inferenceModels = await getInferenceModels();
  const completionPromise = reasoning
    ? inferenceModels.completeSimple(model, context, {
        ...options,
        reasoning,
      })
    : inferenceModels.complete(model, context, options);

  let timer: ReturnType<typeof setTimeout> | null = null;
  let response;
  try {
    response = timeoutMs
      ? await Promise.race([
          completionPromise,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              reject(new InferenceTimeoutError({ timeoutMs }));
              abortController?.abort();
            }, timeoutMs);
            timer.unref();
          }),
        ])
      : await completionPromise;
  } finally {
    if (timer) clearTimeout(timer);
    args.signal?.removeEventListener("abort", onCallerAbort);
  }

  const toolCall = response.content.find(
    (item) => item.type === "toolCall" && item.name === RESULT_TOOL_NAME,
  );
  if (!toolCall || toolCall.type !== "toolCall") {
    return null;
  }

  const validateToolCall = await getValidateToolCall();
  return validateToolCall(tools, toolCall) as Static<T>;
}
