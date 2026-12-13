import { checkCommand } from "@cloudroom/plugin-sdk/internal/command-guard";

/** Uncensored takes at most 10 images and a 4.5 MiB body, but Pi resends every image a thread has read (#3829).
 *  Swaps the oldest images for a note until the request fits. Core's pi-context.ts does the same for Cloud. */
export function fitUncensoredRequest(payload: unknown): void {
  const messages = (payload as { messages?: unknown } | null)?.messages;
  if (!Array.isArray(messages)) return;
  const images: Record<string, unknown>[] = messages.flatMap((message) =>
    Array.isArray(message?.content) ? message.content.filter((part: { type?: unknown } | null) => part?.type === "image_url") : []);
  let left = images.length, bytes = Buffer.byteLength(JSON.stringify(payload));
  for (const part of images) {
    if (left-- <= 10 && bytes <= 4 * 1024 * 1024) return;
    bytes -= JSON.stringify(part).length;
    delete part.image_url;
    Object.assign(part, { type: "text", text: "[Earlier image omitted to fit Uncensored's request limit.]" });
    bytes += JSON.stringify(part).length;
  }
}

/** Pi's extension registerProvider() ignores top-level compat; each model must carry it. */
export function registerLocalProviders(
  pi: { registerProvider?: (name: string, config: Record<string, unknown>) => void },
  rawLocalProviders: string | undefined,
): void {
  if (!rawLocalProviders || typeof pi.registerProvider !== "function") return;
  try {
    const providers = JSON.parse(rawLocalProviders);
    if (!Array.isArray(providers)) return;
    const defaultCompat = {
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: false,
      supportsStrictMode: false,
      maxTokensField: "max_tokens",
    };
    for (const provider of providers) {
      if (
        provider &&
        typeof provider.id === "string" &&
        typeof provider.baseUrl === "string" &&
        Array.isArray(provider.models) &&
        provider.models.length > 0
      ) {
        pi.registerProvider(provider.id, {
          baseUrl: provider.baseUrl,
          apiKey: provider.apiKey || "local",
          api: "openai-completions",
          compat: defaultCompat,
          models: provider.models.map((model: unknown) => {
            if (!model || typeof model !== "object") return model;
            const own = (model as { compat?: unknown }).compat;
            return {
              ...model,
              compat: { ...defaultCompat, ...(own && typeof own === "object" ? own : {}) },
            };
          }),
        });
      }
    }
  } catch {
    // Malformed local provider env: ignore rather than failing Pi startup.
  }
}

/** Local GGUF/Ollama Jinja templates disagree on valid reasoning_effort strings (e.g. rejecting "medium").
 *  Omitting reasoning_effort lets each local model use its template's own default without HTTP 400s. */
export function isLocalPiModel(model: unknown): boolean {
  if (!model || typeof model !== "object") return false;
  const { provider, baseUrl } = model as { provider?: unknown; baseUrl?: unknown };
  if (typeof provider === "string") {
    const head = provider.trim().toLowerCase().replace(/^custom:/u, "").split(/[:/]/u)[0] ?? "";
    if (["ollama", "lmstudio", "lm-studio", "llamacpp", "llama.cpp", "vllm", "mlx", "localai", "local"].includes(head)) {
      return true;
    }
  }
  if (typeof baseUrl === "string" && baseUrl.trim().length > 0) {
    try {
      const host = new URL(baseUrl.includes("://") ? baseUrl : `http://${baseUrl}`).hostname.toLowerCase();
      return host === "localhost" || host === "0.0.0.0" || host === "::1" || host === "[::1]" || host.startsWith("127.") || host.endsWith(".localhost");
    } catch {
      return false;
    }
  }
  return false;
}

export function stripLocalReasoningEffort(payload: unknown): void {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
  delete (payload as Record<string, unknown>).reasoning_effort;
}

/** Pi keeps 4,096 tokens free for the reply, so a local server with an 8k context got max_tokens 1 (#3978).
 *  llama.cpp, LM Studio and Ollama stop or shift at their own context, so they get the model's cap back.
 *  vLLM fills exactly what is left when max_tokens is unset. MLX and custom servers keep Pi's value. */
export function fitLocalMaxTokens(payload: unknown, model: unknown): void {
  const body = payload as { max_tokens?: unknown } | null;
  const { provider, maxTokens } = (model ?? {}) as {
    provider?: unknown;
    maxTokens?: unknown;
  };
  if (
    typeof body?.max_tokens !== "number" ||
    typeof maxTokens !== "number" ||
    body.max_tokens >= maxTokens
  ) {
    return;
  }
  if (provider === "vllm") {
    delete body.max_tokens;
  } else if (["llamacpp", "lmstudio", "ollama"].includes(String(provider))) {
    body.max_tokens = maxTokens;
  }
}

/** Small-context local models (e.g. 32k llama.cpp/Ollama) can overflow on turn 1 when a user has
 *  many skills or symlink-duplicated AGENTS.md files. Deduplicates identical context files and
 *  trims the skill list to keep the system prompt under ~45% of the model's context window. */
export function fitLocalSystemPrompt(systemPromptOptions: unknown, model: unknown): void {
  if (!systemPromptOptions || typeof systemPromptOptions !== "object") return;
  const opts = systemPromptOptions as {
    cwd?: unknown;
    appendSystemPrompt?: unknown;
    contextFiles?: unknown;
    skills?: unknown;
  };
  const contextWindow = (model as { contextWindow?: unknown } | null)?.contextWindow;
  if (typeof contextWindow !== "number" || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return;
  }
  if (Array.isArray(opts.contextFiles) && opts.contextFiles.length > 1) {
    const seen = new Set<string>();
    opts.contextFiles = opts.contextFiles.filter((file) => {
      const content =
        typeof (file as { content?: unknown } | null)?.content === "string"
          ? (file as { content: string }).content.trim()
          : "";
      if (!content) return true;
      if (seen.has(content)) return false;
      seen.add(content);
      return true;
    });
  }
  if (!Array.isArray(opts.skills) || opts.skills.length === 0) return;

  const skillChars = (skill: unknown): number => {
    const s = skill as { name?: unknown; description?: unknown; filePath?: unknown } | null;
    const nameLen = typeof s?.name === "string" ? s.name.length : 0;
    const descLen = typeof s?.description === "string" ? s.description.length : 0;
    const pathLen = typeof s?.filePath === "string" ? s.filePath.length : 0;
    return nameLen + descLen + pathLen + 100;
  };
  const maxSystemChars = Math.floor(contextWindow * 1.8);
  let nonSkillChars = 3_000 + (typeof opts.appendSystemPrompt === "string" ? opts.appendSystemPrompt.length : 0);
  if (Array.isArray(opts.contextFiles)) {
    for (const file of opts.contextFiles) {
      const f = file as { path?: unknown; content?: unknown } | null;
      nonSkillChars +=
        (typeof f?.path === "string" ? f.path.length : 0) +
        (typeof f?.content === "string" ? f.content.length : 0) +
        60;
    }
  }
  const skillBudgetChars = Math.max(0, maxSystemChars - nonSkillChars);
  let totalSkillChars = 0;
  for (const skill of opts.skills) totalSkillChars += skillChars(skill);
  if (totalSkillChars <= skillBudgetChars) return;

  const cwdPrefix =
    typeof opts.cwd === "string" && opts.cwd.length > 0
      ? opts.cwd.replace(/[\\/]+$/u, "").replace(/\\/gu, "/") + "/"
      : "";
  const priority = (skill: unknown): number => {
    const raw = (skill as { filePath?: unknown } | null)?.filePath;
    if (typeof raw !== "string") return 2;
    const norm = raw.replace(/\\/gu, "/");
    if (norm.includes("/global-skills/") || norm.includes("/shared-skills/")) return 0;
    if (cwdPrefix && norm.startsWith(cwdPrefix)) return 1;
    return 2;
  };
  const ordered = [
    ...opts.skills.filter((s) => priority(s) === 0),
    ...opts.skills.filter((s) => priority(s) === 1),
    ...opts.skills.filter((s) => priority(s) === 2),
  ];
  const kept: unknown[] = [];
  let used = 0;
  for (const skill of ordered) {
    const size = skillChars(skill);
    if (used + size > skillBudgetChars) continue;
    kept.push(skill);
    used += size;
  }
  opts.skills = kept;
}

export const ROOM_PI_EXTENSION_SOURCE = String.raw`
const inspectCloudroomCommand = (${checkCommand.toString()});
const fitUncensoredRequest = (${fitUncensoredRequest.toString()});
const registerLocalProviders = (${registerLocalProviders.toString()});
const isLocalPiModel = (${isLocalPiModel.toString()});
const stripLocalReasoningEffort = (${stripLocalReasoningEffort.toString()});
const fitLocalMaxTokens = (${fitLocalMaxTokens.toString()});
const fitLocalSystemPrompt = (${fitLocalSystemPrompt.toString()});
import { readFileSync, renameSync, writeSync } from "node:fs";
import { Socket } from "node:net";
import { StringDecoder } from "node:string_decoder";
import { isContextOverflow, isRetryableAssistantError } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const CHILD_TO_BRIDGE_FD = 3;
const BRIDGE_TO_CHILD_FD = 4;

function writeLine(fd, message) {
  const line = JSON.stringify(message) + "\n";
  try {
    // Synchronous: tool results and fork replies must never interleave.
    writeSyncAll(fd, line);
  } catch {
    // The bridge is gone; nothing to report to.
  }
}

function writeSyncAll(fd, text) {
  const buffer = Buffer.from(text, "utf8");
  let offset = 0;
  while (offset < buffer.length) {
    offset += writeSync(fd, buffer, offset, buffer.length - offset);
  }
}

/** Newline-only line reader (never readline: it splits on U+2028/U+2029). */
function readLines(input, onLine) {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  input.on("data", (chunk) => {
    const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
    let start = 0;
    for (;;) {
      const index = text.indexOf("\n", start);
      if (index === -1) {
        pending += text.slice(start);
        return;
      }
      const line = pending + text.slice(start, index);
      pending = "";
      start = index + 1;
      onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
    }
  });
}

// ---- JSON Schema → TypeBox (the Cloudroom tool definitions carry JSON Schema) ----

function toJsonSchemaObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

/**
 * Annotations and constraints TypeBox carries through to the schema the
 * model sees: descriptions, defaults, and the numeric/string keywords.
 */
const CARRIED_KEYWORDS = [
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minLength",
  "maxLength",
  "pattern",
  "format",
  "minItems",
  "maxItems",
];
function annotations(schema) {
  const out = {};
  if (typeof schema.description === "string") out.description = schema.description;
  if (typeof schema.title === "string") out.title = schema.title;
  if (schema.default !== undefined) out.default = schema.default;
  if (Array.isArray(schema.examples)) out.examples = schema.examples;
  for (const keyword of CARRIED_KEYWORDS) {
    if (schema[keyword] !== undefined) out[keyword] = schema[keyword];
  }
  return out;
}

function toLiteral(value) {
  return ["string", "number", "boolean"].includes(typeof value) ? Type.Literal(value) : null;
}

function toEnumSchema(schema) {
  if (!Array.isArray(schema.enum) || schema.enum.length === 0) return null;
  const literals = schema.enum.map(toLiteral).filter(Boolean);
  if (literals.length === 0) return null;
  return literals.length === 1
    ? Type.Unsafe({ ...literals[0], ...annotations(schema) })
    : Type.Union(literals, annotations(schema));
}

function toObjectSchema(schema) {
  const properties = toJsonSchemaObject(schema.properties) ?? {};
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const shape = {};
  for (const [key, value] of Object.entries(properties)) {
    const property = toJsonSchemaObject(value);
    if (!property) continue;
    const propertySchema = toTypeBoxSchema(property);
    shape[key] = required.has(key) ? propertySchema : Type.Optional(propertySchema);
  }
  const options = annotations(schema);
  if (schema.additionalProperties === false) options.additionalProperties = false;
  return Type.Object(shape, options);
}

function toTypedSchema(type, schema) {
  const options = annotations(schema);
  switch (type) {
    case "object":
      return toObjectSchema(schema);
    case "array": {
      const items = toJsonSchemaObject(schema.items);
      return Type.Array(items ? toTypeBoxSchema(items) : Type.Unknown(), options);
    }
    case "string":
      return Type.String(options);
    case "number":
      return Type.Number(options);
    case "integer":
      return Type.Integer(options);
    case "boolean":
      return Type.Boolean(options);
    case "null":
      return Type.Null(options);
    default:
      // JSON Schema is provider-owned here; unsupported shapes degrade.
      return Type.Unknown(options);
  }
}

function toTypeBoxSchema(schema) {
  const enumSchema = toEnumSchema(schema);
  if (enumSchema) return enumSchema;
  if (schema.const !== undefined) {
    const literal = toLiteral(schema.const);
    if (literal) return Type.Unsafe({ ...literal, ...annotations(schema) });
  }
  for (const key of ["anyOf", "oneOf"]) {
    if (Array.isArray(schema[key]) && schema[key].length > 0) {
      const variants = schema[key].map(toJsonSchemaObject).filter(Boolean).map(toTypeBoxSchema);
      if (variants.length > 0) return Type.Union(variants, annotations(schema));
    }
  }
  if (Array.isArray(schema.type)) {
    const variants = schema.type.map((type) => toTypedSchema(type, { ...schema, description: undefined }));
    return variants.length === 1 ? toTypedSchema(schema.type[0], schema) : Type.Union(variants, annotations(schema));
  }
  if (schema.type === undefined) {
    return schema.properties ? toObjectSchema(schema) : Type.Unknown(annotations(schema));
  }
  return toTypedSchema(schema.type, schema);
}

function buildParameters(inputSchema) {
  const schema = toJsonSchemaObject(inputSchema);
  return schema ? toTypeBoxSchema(schema) : Type.Object({});
}

// ---- the extension ----

export default function bbExtension(pi) {
  registerLocalProviders(pi, process.env.ROOM_PI_LOCAL_PROVIDERS);
  const toolsFile = process.env.PI_BB_TOOLS_FILE;
  const config = toolsFile ? JSON.parse(readFileSync(toolsFile, "utf8")) : { tools: [], commandGuardEnabled: true };
  const tools = config.tools;
  const guardEnabled = config.commandGuardEnabled !== false;
  // Pi repairs partial JSON as it streams. Never execute a local tool on a guessed argument.
  const argumentsByIndex = new Map();
  const incompleteCalls = new Set();
  pi.on("message_start", ({ message }) => {
    if (message.role === "assistant") {
      argumentsByIndex.clear();
      incompleteCalls.clear();
    }
  });
  pi.on("message_update", ({ assistantMessageEvent: part }, ctx) => {
    if (part.type !== "toolcall_delta" && part.type !== "toolcall_end") return;
    if (!isLocalPiModel(ctx.model)) return;
    if (part.type === "toolcall_delta") {
      argumentsByIndex.set(part.contentIndex, (argumentsByIndex.get(part.contentIndex) ?? "") + part.delta);
    } else {
      const raw = argumentsByIndex.get(part.contentIndex);
      argumentsByIndex.delete(part.contentIndex);
      if (!raw) return;
      try {
        const args = JSON.parse(raw);
        if (!args || typeof args !== "object" || Array.isArray(args)) incompleteCalls.add(part.toolCall.id);
      } catch {
        incompleteCalls.add(part.toolCall.id);
      }
    }
  });
  pi.on("tool_call", event => {
    if (incompleteCalls.has(event.toolCallId)) {
      return { block: true, reason: "The tool arguments were incomplete. This call did not run. Send a smaller, complete JSON object." };
    }
    if (!guardEnabled || event.toolName !== "bash") return;
    const reason = inspectCloudroomCommand(event.input.command);
    if (reason) return { block: true, reason };
  });
  // Pi decides whether to retry from the final error text. Classify permanent
  // local failures before the generic HTTP 500 retry policy sees them.
  pi.on("message_end", ({ message }, ctx) => {
    if (message.role !== "assistant" || message.stopReason !== "error" || !isLocalPiModel(ctx.model)) return;
    const error = message.errorMessage ?? "";
    let errorMessage;
    const overflow = /request \((\d+) tokens\) exceeds the available context size \((\d+) tokens\)/i.exec(error);
    if (overflow) {
      // Preserve Pi's overflow marker so it can still compact and retry once.
      errorMessage = "The input (" + overflow[1] + " tokens) exceeds the available context size (" + overflow[2] + " tokens). Shorten the message or remove large attachments.";
    } else if (/invalid tool call arguments|error parsing tool call|failed to parse tool call/i.test(error)) {
      errorMessage = "The local model returned invalid tool call arguments. Try a smaller operation or a different model.";
    } else if (/out of (?:device )?memory|outofdevicememory|cannot allocate memory|bad allocation|requires more system memory|insufficient memory/i.test(error)) {
      errorMessage = "The local model ran out of memory. Close other models or choose a smaller model.";
    } else if (/model name=.* failed to load|(?:failed|unable) to load (?:the )?model/i.test(error)) {
      errorMessage = "The local model failed to load. Check the model file and available memory.";
    } else if (/runner process has terminated|signal: killed/i.test(error)) {
      errorMessage = "The local model process stopped. Check available memory or choose a smaller model.";
    } else if (message.content?.length && isRetryableAssistantError(message) && !isContextOverflow(message, ctx.model.contextWindow)) {
      errorMessage = "The local model stopped mid-reply. Check the partial output before continuing.";
    }
    if (errorMessage) return { message: { ...message, errorMessage } };
  });
  pi.on("before_agent_start", (event, ctx) => {
    if (isLocalPiModel(ctx?.model)) {
      fitLocalSystemPrompt(event?.systemPromptOptions, ctx.model);
    }
  });
  pi.on("before_provider_request", (event, ctx) => {
    if (ctx?.model?.provider === "uncensored") fitUncensoredRequest(event.payload);
    if (isLocalPiModel(ctx?.model)) {
      stripLocalReasoningEffort(event.payload);
      fitLocalMaxTokens(event.payload, ctx.model);
    }
  });
  const pendingToolCalls = new Map();
  let nextId = 0;
  let sessionContext = null;

  const onBridgeLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (message.kind === "tool-result") {
      const pending = pendingToolCalls.get(message.id);
      if (!pending) return;
      pendingToolCalls.delete(message.id);
      if (message.isError) {
        pending.reject(new Error(toolErrorText(message.content) || "Tool call failed"));
      } else {
        pending.resolve({ content: message.content, details: {} });
      }
      return;
    }
    if (message.kind === "request") {
      void handleBridgeRequest(message);
    }
  };
  if (typeof Bun !== "undefined") {
    // pi ships as a Bun-compiled binary, and Bun's net.Socket cannot attach
    // to a borrowed stdio fd (the handle stays null and nothing is ever
    // read), so the bridge channel is read through Bun's file stream instead.
    void (async () => {
      const decoder = new StringDecoder("utf8");
      let pending = "";
      try {
        for await (const chunk of Bun.file(BRIDGE_TO_CHILD_FD).stream()) {
          const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
          let start = 0;
          for (;;) {
            const index = text.indexOf("\n", start);
            if (index === -1) {
              pending += text.slice(start);
              break;
            }
            const line = pending + text.slice(start, index);
            pending = "";
            start = index + 1;
            onBridgeLine(line.endsWith("\r") ? line.slice(0, -1) : line);
          }
        }
      } catch {
        // The bridge is gone; nothing to report to.
      }
    })();
  } else {
    // Non-blocking: libuv polls the pipe, so pi's process.exit is never held
    // up by an outstanding read; EOF (the bridge ended its writer) closes it.
    const bridgeIn = new Socket({ fd: BRIDGE_TO_CHILD_FD, readable: true, writable: false });
    bridgeIn.on("error", () => undefined);
    bridgeIn.unref();
    readLines(bridgeIn, onBridgeLine);
  }

  async function handleBridgeRequest(message) {
    try {
      const result = await runBridgeRequest(message);
      writeLine(CHILD_TO_BRIDGE_FD, { kind: "reply", id: message.id, result });
    } catch (error) {
      writeLine(CHILD_TO_BRIDGE_FD, {
        kind: "reply",
        id: message.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async function runBridgeRequest(message) {
    switch (message.method) {
      case "fork": {
        // Documented SessionManager API (docs/sdk.md, docs/session-format.md):
        // a full fork copies the source history, a checkpoint fork branches
        // at an entry. Both pick their own file name; the bridge names the
        // target, so the file is moved onto it. Both read the source file
        // and write only the new one.
        const forkedFile =
          message.checkpointId === undefined
            ? SessionManager.forkFrom(
                message.sourceFile,
                message.cwd,
                message.sessionDir,
              ).getSessionFile()
            : SessionManager.open(
                message.sourceFile,
                message.sessionDir,
                message.cwd,
              ).createBranchedSession(message.checkpointId);
        if (!forkedFile) {
          throw new Error("forked pi session was not persisted");
        }
        if (forkedFile !== message.targetFile) {
          renameSync(forkedFile, message.targetFile);
        }
        return { sessionFile: message.targetFile };
      }
      case "leaf":
        return { leafId: currentLeafId() };
      case "model-scope":
        return currentModelScope();
      default:
        throw new Error("unknown bridge request " + String(message.method));
    }
  }

  function currentLeafId() {
    return sessionContext?.sessionManager?.getLeafId?.() ?? null;
  }

  function currentModelScope() {
    return {
      scopedModelIds: (sessionContext?.scopedModels ?? []).map(
        ({ model }) => model.provider + "/" + model.id,
      ),
      defaultModelId: sessionContext?.model
        ? sessionContext.model.provider + "/" + sessionContext.model.id
        : null,
    };
  }

  for (const tool of tools) {
    pi.registerTool({
      name: tool.name,
      label: tool.name,
      description: tool.description,
      parameters: buildParameters(tool.inputSchema),
      async execute(_toolCallId, params, signal) {
        nextId += 1;
        const id = "tc-" + String(nextId);
        const result = new Promise((resolve, reject) => {
          pendingToolCalls.set(id, { resolve, reject });
        });
        if (signal) {
          signal.addEventListener(
            "abort",
            () => {
              const pending = pendingToolCalls.get(id);
              if (!pending) return;
              pendingToolCalls.delete(id);
              pending.reject(new Error("Tool call aborted"));
            },
            { once: true },
          );
        }
        writeLine(CHILD_TO_BRIDGE_FD, {
          kind: "tool-call",
          id,
          toolName: tool.name,
          arguments: params ?? {},
        });
        return result;
      },
    });
  }

  pi.on("session_start", async (_event, ctx) => {
    sessionContext = ctx;
    writeLine(CHILD_TO_BRIDGE_FD, {
      kind: "model-scope",
      ...currentModelScope(),
    });
    // Pi's active-tool set is session state; a resumed or forked session can
    // predate the Cloudroom tools, so make sure every injected tool is active.
    if (tools.length > 0 && typeof pi.setActiveTools === "function") {
      const active = new Set(pi.getActiveTools?.() ?? []);
      let missing = false;
      for (const tool of tools) {
        if (!active.has(tool.name)) {
          active.add(tool.name);
          missing = true;
        }
      }
      if (missing) pi.setActiveTools([...active]);
    }
    writeLine(CHILD_TO_BRIDGE_FD, { kind: "ready" });
  });

  // The run's checkpoint, read in-process the moment the run ends: pi emits
  // this to extensions before it writes its own agent_end to stdout, and
  // before any continuation or compaction can move the leaf.
  pi.on("agent_end", async (_event, ctx) => {
    sessionContext = ctx ?? sessionContext;
    writeLine(CHILD_TO_BRIDGE_FD, { kind: "agent-end-leaf", leafId: currentLeafId() });
  });
}

function toolErrorText(content) {
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}
`;
