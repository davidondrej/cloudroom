import { RESERVED_ROOM_CLI_COMMANDS } from "@cloudroom/domain/plugin-cli";
import {
  PLUGIN_INTERACTION_MAX_PAYLOAD_BYTES,
  PLUGIN_INTERACTION_MAX_TIMEOUT_MS,
  PLUGIN_INTERACTION_MAX_TITLE_LENGTH,
} from "@cloudroom/domain/plugin-interaction-limits";
import { PLUGIN_CLI_OUTPUT_MAX_BYTES } from "../../backend-contract.js";
import type {
  PluginCliCommandInfo,
  PluginCliExecutionResult,
  PluginCliOutputLimitError,
  PluginCliRegistration,
  PluginInteractionRequest,
  PluginMentionProviderRegistration,
  PluginMentionTrigger,
  PluginRowPresentation,
} from "../../backend-contract.js";
import type { JsonValue } from "../../json-value.js";
import {
  CLI_COMMAND_NAME_PATTERN,
  isNonNullObject,
  parsePluginRowPresentation,
  SETTING_KEY_PATTERN,
} from "./primitives.js";

export { RESERVED_ROOM_CLI_COMMANDS };

export const PLUGIN_MENTION_TRIGGER_VALUES = [
  "@",
  "#",
  "$",
  "!",
  "~",
] as const satisfies readonly PluginMentionTrigger[];

const DEFAULT_TRIGGERS: readonly PluginMentionTrigger[] = ["@"];
const MENTION_TRIGGER_SET: ReadonlySet<string> = new Set(
  PLUGIN_MENTION_TRIGGER_VALUES,
);
const DEFAULT_INTERACTION_TIMEOUT_MS = 600_000;

export function pluginCliCollisionWarning(
  pluginId: string,
  commandName: string,
): string | null {
  if (!RESERVED_ROOM_CLI_COMMANDS.includes(commandName)) return null;
  return (
    `CLI command "${commandName}" collides with core command "room-cli ${commandName}"; ` +
    `core keeps the short form. Use "room-cli plugin run ${pluginId}" to invoke this plugin.`
  );
}

export function enforcePluginCliOutputLimit(
  result: Omit<PluginCliExecutionResult, "error">,
  jsonOutput: boolean,
): PluginCliExecutionResult {
  const stdoutBytes = Buffer.byteLength(result.stdout, "utf8");
  const stderrBytes = Buffer.byteLength(result.stderr, "utf8");
  const totalBytes = stdoutBytes + stderrBytes;
  if (totalBytes <= PLUGIN_CLI_OUTPUT_MAX_BYTES) return result;

  const limitError: PluginCliOutputLimitError = {
    code: "plugin_cli_output_too_large",
    message:
      `Plugin CLI output is ${totalBytes} bytes (${stdoutBytes} stdout + ${stderrBytes} stderr), ` +
      `exceeding the ${PLUGIN_CLI_OUTPUT_MAX_BYTES}-byte limit. Narrow the query, request a smaller page, or use a file/streaming command.`,
    maxBytes: PLUGIN_CLI_OUTPUT_MAX_BYTES,
    stdoutBytes,
    stderrBytes,
    totalBytes,
  };
  if (jsonOutput) {
    return {
      exitCode: 1,
      stdout: JSON.stringify({ error: limitError }),
      stderr: "",
      error: limitError,
    };
  }
  return {
    exitCode: 1,
    stdout: "",
    stderr: limitError.message,
    error: limitError,
  };
}

function parseCliSubcommands(
  commandName: string,
  rawCommands: unknown,
): PluginCliCommandInfo[] {
  const entries = rawCommands ?? [];
  if (!Array.isArray(entries)) {
    throw new Error(`cli command "${commandName}" commands must be an array`);
  }
  const normalized: PluginCliCommandInfo[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const item = entries[index] as Partial<PluginCliCommandInfo> | undefined;
    const valid =
      typeof item?.name === "string" &&
      CLI_COMMAND_NAME_PATTERN.test(item.name) &&
      typeof item.summary === "string" &&
      typeof item.usage === "string";
    if (!valid) {
      throw new Error(
        `cli command "${commandName}" commands[${index}] must be { name: [a-z0-9-]+, summary, usage }`,
      );
    }
    normalized.push({
      name: item.name!,
      summary: item.summary!,
      usage: item.usage!,
    });
  }
  return normalized;
}

export function normalizeCliRegistration(
  registration: PluginCliRegistration,
  alreadyRegistered: boolean,
): {
  name: string;
  summary: string;
  commands: PluginCliCommandInfo[];
  rendersHelp: boolean;
  run: PluginCliRegistration["run"];
} {
  if (alreadyRegistered) {
    throw new Error("cli command is already registered");
  }
  const commandName = registration?.name;
  if (
    typeof commandName !== "string" ||
    !CLI_COMMAND_NAME_PATTERN.test(commandName)
  ) {
    throw new Error(
      `invalid cli command name ${JSON.stringify(commandName)} — use lowercase letters, digits, and "-"`,
    );
  }
  if (
    typeof registration.summary !== "string" ||
    registration.summary.trim().length === 0
  ) {
    throw new Error(`cli command "${commandName}" must provide a summary`);
  }
  const commands = parseCliSubcommands(commandName, registration.commands);
  if (typeof registration.run !== "function") {
    throw new Error(
      `cli command "${commandName}" must provide a run(argv, ctx) function`,
    );
  }
  return {
    name: commandName,
    summary: registration.summary,
    commands,
    rendersHelp: registration.rendersHelp === true,
    run: registration.run.bind(registration),
  };
}

export function isPluginMentionTrigger(
  value: unknown,
): value is PluginMentionTrigger {
  return typeof value === "string" && MENTION_TRIGGER_SET.has(value);
}

function parseMentionTriggers(
  providerId: string,
  raw: unknown,
): readonly PluginMentionTrigger[] {
  if (raw === undefined) return DEFAULT_TRIGGERS;
  if (!Array.isArray(raw)) {
    throw new Error(
      `mention provider "${providerId}" triggers must be an array`,
    );
  }
  const seen = new Set<PluginMentionTrigger>();
  const triggers: PluginMentionTrigger[] = [];
  for (const candidate of raw) {
    if (!isPluginMentionTrigger(candidate)) {
      throw new Error(
        `mention provider "${providerId}" trigger ${JSON.stringify(candidate)} is invalid; use one of ${PLUGIN_MENTION_TRIGGER_VALUES.join(" ")}`,
      );
    }
    if (seen.has(candidate)) {
      throw new Error(
        `mention provider "${providerId}" trigger ${JSON.stringify(candidate)} is duplicated`,
      );
    }
    seen.add(candidate);
    triggers.push(candidate);
  }
  return triggers;
}

export function normalizeMentionProviderRegistration(
  provider: PluginMentionProviderRegistration,
  existing: readonly { id: string }[],
): {
  id: string;
  label: string;
  triggers: readonly PluginMentionTrigger[];
  search: PluginMentionProviderRegistration["search"];
  resolve: PluginMentionProviderRegistration["resolve"];
} {
  const providerId = provider?.id;
  if (typeof providerId !== "string" || !SETTING_KEY_PATTERN.test(providerId)) {
    throw new Error(
      `invalid mention provider id ${JSON.stringify(providerId)} — use letters, digits, "-" and "_"`,
    );
  }
  if (existing.some((entry) => entry.id === providerId)) {
    throw new Error(`mention provider "${providerId}" is already registered`);
  }
  const trimmedLabel =
    typeof provider.label === "string" ? provider.label.trim() : "";
  if (trimmedLabel.length === 0) {
    throw new Error(`mention provider "${providerId}" must provide a label`);
  }
  if (typeof provider.search !== "function") {
    throw new Error(
      `mention provider "${providerId}" must provide a search({ query, projectId, threadId }) function`,
    );
  }
  if (typeof provider.resolve !== "function") {
    throw new Error(
      `mention provider "${providerId}" must provide a resolve(itemId) function`,
    );
  }
  return {
    id: providerId,
    label: trimmedLabel,
    triggers: parseMentionTriggers(providerId, provider.triggers),
    search: provider.search.bind(provider),
    resolve: provider.resolve.bind(provider),
  };
}

export interface NormalizedPluginInteractionRequest {
  threadId: string;
  rendererId: string;
  title: string;
  payload: JsonValue;
  timeoutMs: number;
  presentation: PluginRowPresentation | null;
  describeSubmission: NonNullable<
    PluginInteractionRequest["describeSubmission"]
  > | null;
}

function serializeInteractionPayload(raw: unknown): JsonValue {
  let encoded: string | undefined;
  try {
    encoded = JSON.stringify(raw);
  } catch {
    throw new Error("ui.requestInput payload must be JSON-serializable");
  }
  if (encoded === undefined) {
    throw new Error("ui.requestInput payload must be JSON-serializable");
  }
  if (
    Buffer.byteLength(encoded, "utf8") > PLUGIN_INTERACTION_MAX_PAYLOAD_BYTES
  ) {
    throw new Error("ui.requestInput payload exceeds 64 KiB");
  }
  return JSON.parse(encoded) as JsonValue;
}

export function normalizeInteractionRequest(
  request: PluginInteractionRequest,
): NormalizedPluginInteractionRequest {
  if (!isNonNullObject(request)) {
    throw new Error("ui.requestInput requires an options object");
  }
  const { threadId, rendererId } = request;
  if (typeof threadId !== "string" || threadId.length === 0) {
    throw new Error("ui.requestInput threadId must be a non-empty string");
  }
  if (typeof rendererId !== "string" || !SETTING_KEY_PATTERN.test(rendererId)) {
    throw new Error(
      "ui.requestInput rendererId must use letters, digits, '-' or '_'",
    );
  }
  const title = typeof request.title === "string" ? request.title.trim() : "";
  if (
    title.length === 0 ||
    title.length > PLUGIN_INTERACTION_MAX_TITLE_LENGTH
  ) {
    throw new Error(
      `ui.requestInput title must be 1-${PLUGIN_INTERACTION_MAX_TITLE_LENGTH} characters`,
    );
  }
  const payload = serializeInteractionPayload(request.payload);
  const timeoutMs = request.timeoutMs ?? DEFAULT_INTERACTION_TIMEOUT_MS;
  if (
    !Number.isInteger(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > PLUGIN_INTERACTION_MAX_TIMEOUT_MS
  ) {
    throw new Error(
      `ui.requestInput timeoutMs must be between 1 and ${PLUGIN_INTERACTION_MAX_TIMEOUT_MS}`,
    );
  }
  if (
    request.describeSubmission !== undefined &&
    typeof request.describeSubmission !== "function"
  ) {
    throw new Error("ui.requestInput describeSubmission must be a function");
  }
  return {
    threadId,
    rendererId,
    title,
    payload,
    timeoutMs,
    presentation: parsePluginRowPresentation(
      `ui.requestInput form "${rendererId}"`,
      request.presentation,
    ),
    describeSubmission: request.describeSubmission ?? null,
  };
}
