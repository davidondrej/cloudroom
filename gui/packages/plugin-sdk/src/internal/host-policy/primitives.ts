import { z } from "zod";
import { parseNamespacedGlyph } from "@cloudroom/domain/plugin-icon";
import type { PluginRowPresentation } from "../../backend-contract.js";
import type { JsonValue } from "../../json-value.js";
import type {
  StandardSchemaV1,
  StandardSchemaV1Issue,
} from "../../rpc-contract.js";

/** Shared identifier pattern for setting keys, background services, schedules, tool names, mention providers, and interaction renderer IDs. */
export const SETTING_KEY_PATTERN = /^[a-zA-Z0-9_-]+$/;

/** Stable lowercase provider identifier pattern (2-64 chars, starts with alphanumeric). */
export const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,63}$/;

/** Environment variable name pattern shared by provider env contributions and passthrough allowlists. */
export const PLUGIN_PROVIDER_ENV_NAME_PATTERN = /^[A-Z_][A-Z0-9_]*$/;

/** Dot-separated RPC method name segments. */
export const RPC_METHOD_PATTERN = /^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/;

/** Lowercase CLI command name pattern. */
export const CLI_COMMAND_NAME_PATTERN = /^[a-z0-9-]+$/;

/** Matches POSIX or Windows path separators. */
export const PATH_SEPARATOR_PATTERN = /[/\\]/u;

export const PLUGIN_AGENT_STATUS_LABEL_MAX_CHARS = 80;
export const PLUGIN_PROVIDER_BRIDGE_OPTIONS_MAX_BYTES = 64 * 1024;

export function isNonNullObject(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

export function isRecordObject(
  value: unknown,
): value is Record<string, unknown> {
  return isNonNullObject(value) && !Array.isArray(value);
}

export function isStandardSchema(value: unknown): value is StandardSchemaV1 {
  if (!isNonNullObject(value)) return false;
  const standard = Reflect.get(value, "~standard");
  return (
    isNonNullObject(standard) &&
    Reflect.get(standard, "version") === 1 &&
    typeof Reflect.get(standard, "vendor") === "string" &&
    typeof Reflect.get(standard, "validate") === "function"
  );
}

export type ZodSchemaLike = {
  safeParse: z.ZodType["safeParse"];
  toJSONSchema?: z.ZodType["toJSONSchema"];
};

export function isZodSchemaLike(value: unknown): value is ZodSchemaLike {
  return (
    isNonNullObject(value) &&
    typeof (value as { safeParse?: unknown }).safeParse === "function"
  );
}

export function zodSchemaToJsonSchema(schema: ZodSchemaLike): unknown {
  if (typeof schema.toJSONSchema === "function") {
    return schema.toJSONSchema({ io: "input" });
  }
  return z.toJSONSchema(schema as z.ZodType, { io: "input" });
}

export function standardSchemaToJsonSchema(schema: StandardSchemaV1): unknown {
  if (isZodSchemaLike(schema)) {
    return zodSchemaToJsonSchema(schema);
  }
  const withJsonSchema = schema as { toJSONSchema?: unknown };
  if (typeof withJsonSchema.toJSONSchema === "function") {
    return (withJsonSchema.toJSONSchema as () => unknown)();
  }
  throw new Error("the validator exposes no JSON Schema conversion");
}

export function validateProviderRelativePath(
  value: unknown,
  label: string,
): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`provider ${label} must be a non-blank relative path`);
  }
  if (value.includes("\\")) {
    throw new Error(
      `provider ${label} must use "/" separators, got ${JSON.stringify(value)}`,
    );
  }
  if (value.startsWith("/")) {
    throw new Error(
      `provider ${label} must be relative, got ${JSON.stringify(value)}`,
    );
  }
  if (value.split("/").some((part) => part === "..")) {
    throw new Error(
      `provider ${label} must not escape the plugin directory, got ${JSON.stringify(value)}`,
    );
  }
  return value;
}

export function normalizeProviderBridgeOptions(
  providerId: string,
  value: Readonly<Record<string, JsonValue>>,
  label = "experimental_bridgeOptions",
): Readonly<Record<string, JsonValue>> {
  const stack = new Set<object>();

  function cloneAndFreeze(node: unknown, pointer: string): JsonValue {
    if (
      node === null ||
      typeof node === "string" ||
      typeof node === "boolean"
    ) {
      return node;
    }
    if (typeof node === "number") {
      if (!Number.isFinite(node)) {
        throw new Error(
          `provider "${providerId}" ${label}${pointer} must be finite JSON`,
        );
      }
      return node;
    }
    if (typeof node !== "object") {
      throw new Error(
        `provider "${providerId}" ${label}${pointer} must be JSON`,
      );
    }
    if (stack.has(node)) {
      throw new Error(
        `provider "${providerId}" experimental_bridgeOptions must not contain cycles`,
      );
    }
    stack.add(node);
    try {
      if (Array.isArray(node)) {
        const items = node.map((item, idx) =>
          cloneAndFreeze(item, `${pointer}[${idx}]`),
        );
        Object.freeze(items);
        return items;
      }
      const proto = Object.getPrototypeOf(node);
      if (proto !== Object.prototype && proto !== null) {
        throw new Error(
          `provider "${providerId}" ${label}${pointer} must contain only plain JSON objects`,
        );
      }
      const entries = Object.entries(node).map(([k, v]) => [
        k,
        cloneAndFreeze(v, `${pointer}.${k}`),
      ]);
      return Object.freeze(
        Object.fromEntries(entries) as Record<string, JsonValue>,
      );
    } finally {
      stack.delete(node);
    }
  }

  const frozen = cloneAndFreeze(value, "");
  if (!isRecordObject(frozen)) {
    throw new Error(`provider "${providerId}" ${label} must be an object`);
  }
  const encodedBytes = Buffer.byteLength(JSON.stringify(frozen), "utf8");
  if (encodedBytes > PLUGIN_PROVIDER_BRIDGE_OPTIONS_MAX_BYTES) {
    throw new Error(
      `provider "${providerId}" ${label} exceeds ${PLUGIN_PROVIDER_BRIDGE_OPTIONS_MAX_BYTES} bytes`,
    );
  }
  return frozen as Readonly<Record<string, JsonValue>>;
}

function parsePresentationLabel(
  subject: string,
  rawLabel: unknown,
): NonNullable<PluginRowPresentation["label"]> {
  if (
    !isNonNullObject(rawLabel) ||
    typeof (rawLabel as { pending?: unknown }).pending !== "string" ||
    typeof (rawLabel as { completed?: unknown }).completed !== "string"
  ) {
    throw new Error(
      `${subject} presentation.label must provide pending and completed strings`,
    );
  }
  const { pending, completed } = rawLabel as {
    pending: string;
    completed: string;
  };
  if (
    pending.trim().length === 0 ||
    completed.trim().length === 0 ||
    pending.length > PLUGIN_AGENT_STATUS_LABEL_MAX_CHARS ||
    completed.length > PLUGIN_AGENT_STATUS_LABEL_MAX_CHARS
  ) {
    throw new Error(
      `${subject} presentation.label strings must be non-empty and at most ${PLUGIN_AGENT_STATUS_LABEL_MAX_CHARS} characters`,
    );
  }
  return { pending, completed };
}

export function parsePluginRowPresentation(
  subject: string,
  value: unknown,
): PluginRowPresentation | null {
  if (value === undefined) return null;
  if (!isRecordObject(value)) {
    throw new Error(`${subject} presentation must be an object`);
  }
  const out: PluginRowPresentation = {};
  if (value.label !== undefined) {
    out.label = parsePresentationLabel(subject, value.label);
  }
  if (value.icon !== undefined) {
    const rawIcon = value.icon;
    if (
      !isNonNullObject(rawIcon) ||
      typeof (rawIcon as { glyph?: unknown }).glyph !== "string" ||
      (rawIcon as { glyph: string }).glyph.trim().length === 0
    ) {
      throw new Error(`${subject} presentation.icon must be { glyph: string }`);
    }
    out.icon = { glyph: (rawIcon as { glyph: string }).glyph };
  }
  if (value.suppress !== undefined) {
    if (typeof value.suppress !== "boolean") {
      throw new Error(`${subject} presentation.suppress must be a boolean`);
    }
    out.suppress = value.suppress;
  }
  if (value.tint !== undefined) {
    const rawTint = value.tint;
    if (
      !isNonNullObject(rawTint) ||
      typeof (rawTint as { light?: unknown }).light !== "string" ||
      typeof (rawTint as { dark?: unknown }).dark !== "string"
    ) {
      throw new Error(
        `${subject} presentation.tint must provide light and dark strings`,
      );
    }
    out.tint = {
      light: (rawTint as { light: string }).light,
      dark: (rawTint as { dark: string }).dark,
    };
  }
  return out;
}

/** @deprecated Renamed to `parsePluginRowPresentation`. */
export const parsePluginAgentToolPresentation = parsePluginRowPresentation;

export function summarizeStandardIssues(
  issues: readonly StandardSchemaV1Issue[],
): string {
  if (issues.length === 0) return "invalid";
  return issues
    .map((issue) => {
      let pathText = "(input)";
      if (issue.path !== undefined) {
        const rawSegments = Array.isArray(issue.path)
          ? issue.path
          : [issue.path];
        if (rawSegments.length > 0) {
          pathText = rawSegments
            .map((seg) =>
              isNonNullObject(seg)
                ? String(Reflect.get(seg, "key"))
                : String(seg),
            )
            .join(".");
        }
      }
      return `${pathText}: ${issue.message}`;
    })
    .join("; ");
}

export function summarizeParseIssues(error: unknown): string {
  const issues = (
    error as { issues?: Array<{ path?: PropertyKey[]; message?: string }> }
  )?.issues;
  if (Array.isArray(issues) && issues.length > 0) {
    return issues
      .map((issue) => {
        const loc =
          Array.isArray(issue.path) && issue.path.length > 0
            ? issue.path.join(".")
            : "(input)";
        return `${loc}: ${issue.message ?? "invalid"}`;
      })
      .join("; ");
  }
  return error instanceof Error ? error.message : String(error);
}

export function undeclaredIconProblem(
  pluginId: string,
  declaredIconNames: ReadonlySet<string>,
  glyph: string,
): string | null {
  const parsed = parseNamespacedGlyph(glyph);
  if (parsed === null) return null;
  if (parsed.pluginId !== pluginId || !declaredIconNames.has(parsed.name)) {
    return `"${glyph}" is not an icon declared by plugin "${pluginId}"`;
  }
  return null;
}

export function providerIconRefusalMessage(
  providerId: string,
  problem: string,
): string {
  return `provider "${providerId}" icon ${problem}`;
}

export function agentToolIconRefusalMessage(
  toolName: string,
  problem: string,
): string {
  return `tool "${toolName}" presentation.icon ${problem}`;
}

export function providerWithoutBridgeMessage(providerId: string): string {
  return `provider "${providerId}" has no bridge to run on: this plugin declares no "bb.host" entry in its manifest`;
}
