import type {
  PluginAgentToolContext,
  PluginAgentToolResult,
  PluginRowPresentation,
} from "../../backend-contract.js";
import { assertNoRecursiveJsonSchemaReferences } from "./json-schema-recursion.js";
import {
  agentToolIconRefusalMessage,
  isRecordObject,
  isZodSchemaLike,
  parsePluginRowPresentation,
  SETTING_KEY_PATTERN,
  summarizeParseIssues,
  undeclaredIconProblem,
  zodSchemaToJsonSchema,
} from "./primitives.js";

export const RESERVED_AGENT_TOOL_NAMES: readonly string[] = [
  "update_environment_directory",
];

const STATIC_INSTRUCTIONS_MAX_CHARS = 4096;
const DYNAMIC_INSTRUCTIONS_MAX_CHARS = 4096;
const SELECTION_MAX_IDS = 256;
const TOOL_PARAMETERS_MAX_BYTES = 128 * 1024;

const RENAMED_TOOL_FIELDS: ReadonlyMap<string, string> = new Map([
  [
    "experimental_presentation",
    '"experimental_presentation" was renamed to "presentation" in SDK 0.4.16',
  ],
  [
    "experimental_statusLabels",
    '"experimental_statusLabels" was folded into "presentation" (labels) in SDK 0.4.16',
  ],
]);

type AgentToolExecute = (
  params: unknown,
  ctx: PluginAgentToolContext,
) => PluginAgentToolResult | Promise<PluginAgentToolResult>;

type AgentToolParse = (
  input: unknown,
) => { ok: true; value: unknown } | { ok: false; error: string };

function checkStaleToolFields(toolName: string, tool: object): void {
  const unknown: string[] = [];
  for (const key of Object.keys(tool).sort()) {
    const renameHint = RENAMED_TOOL_FIELDS.get(key);
    if (renameHint !== undefined) {
      throw new Error(`registerTool: ${renameHint} (tool "${toolName}")`);
    }
    if (key.startsWith("experimental_")) {
      unknown.push(key);
    }
  }
  if (unknown.length > 0) {
    throw new Error(
      `registerTool: tool "${toolName}" contains unknown field${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`,
    );
  }
}

function resolveToolSchemaAndParser(
  toolName: string,
  parameters: unknown,
): { inputSchema: unknown; parse: AgentToolParse } {
  if (isZodSchemaLike(parameters)) {
    let inputSchema: unknown;
    try {
      inputSchema = zodSchemaToJsonSchema(parameters);
    } catch (err) {
      throw new Error(
        `tool "${toolName}" parameters look like a zod schema but could not be converted to JSON Schema (${
          err instanceof Error ? err.message : String(err)
        }) — use zod 4, or pass a plain JSON-schema object`,
      );
    }
    return {
      inputSchema,
      parse(input) {
        const check = parameters.safeParse(input);
        return check.success
          ? { ok: true, value: check.data }
          : { ok: false, error: summarizeParseIssues(check.error) };
      },
    };
  }
  if (isRecordObject(parameters)) {
    let inputSchema: unknown;
    try {
      inputSchema = JSON.parse(JSON.stringify(parameters));
    } catch {
      throw new Error(
        `tool "${toolName}" parameters JSON schema is not JSON-serializable`,
      );
    }
    return {
      inputSchema,
      parse: (input) => ({ ok: true, value: input }),
    };
  }
  throw new Error(
    `tool "${toolName}" parameters must be a zod schema or a JSON-schema object`,
  );
}

export function normalizeAgentToolRegistration(args: {
  pluginId: string;
  declaredIconNames: ReadonlySet<string>;
  tool: {
    name: string;
    description: string;
    instructions?: string;
    presentation?: PluginRowPresentation;
    parameters: unknown;
    execute(
      params: never,
      ctx: PluginAgentToolContext,
    ): PluginAgentToolResult | Promise<PluginAgentToolResult>;
  };
}): {
  name: string;
  description: string;
  presentation: PluginRowPresentation | null;
  instructions: string | null;
  inputSchema: unknown;
  parse: AgentToolParse;
  execute: AgentToolExecute;
} {
  const { pluginId, declaredIconNames, tool } = args;
  const name = tool?.name;
  if (typeof name !== "string" || !SETTING_KEY_PATTERN.test(name)) {
    throw new Error(
      `invalid tool name ${JSON.stringify(name)} — use letters, digits, "-" and "_"`,
    );
  }
  if (RESERVED_AGENT_TOOL_NAMES.includes(name)) {
    throw new Error(
      `tool name "${name}" is a built-in bb tool — pick another name`,
    );
  }
  checkStaleToolFields(name, tool);
  if (
    typeof tool.description !== "string" ||
    tool.description.trim().length === 0
  ) {
    throw new Error(`tool "${name}" must provide a description`);
  }
  if (
    tool.instructions !== undefined &&
    typeof tool.instructions !== "string"
  ) {
    throw new Error(`tool "${name}" instructions must be a string`);
  }
  if (
    typeof tool.instructions === "string" &&
    tool.instructions.length > STATIC_INSTRUCTIONS_MAX_CHARS
  ) {
    throw new Error(
      `tool "${name}" instructions exceed the ${STATIC_INSTRUCTIONS_MAX_CHARS}-character limit`,
    );
  }
  const presentation = parsePluginRowPresentation(
    `tool "${name}"`,
    tool.presentation,
  );
  if (presentation?.icon !== undefined) {
    const problem = undeclaredIconProblem(
      pluginId,
      declaredIconNames,
      presentation.icon.glyph,
    );
    if (problem !== null) {
      throw new Error(agentToolIconRefusalMessage(name, problem));
    }
  }
  if (typeof tool.execute !== "function") {
    throw new Error(
      `tool "${name}" must provide an execute(params, ctx) function`,
    );
  }
  const { inputSchema, parse } = resolveToolSchemaAndParser(
    name,
    tool.parameters,
  );
  assertNoRecursiveJsonSchemaReferences(
    inputSchema,
    `tool "${name}" parameters`,
  );
  return {
    name,
    description: tool.description,
    presentation,
    instructions:
      tool.instructions !== undefined && tool.instructions.trim().length > 0
        ? tool.instructions
        : null,
    inputSchema,
    parse,
    execute: (tool.execute as AgentToolExecute).bind(tool),
  };
}

function validateDynamicToolParameters(
  index: number,
  value: unknown,
): Record<string, unknown> {
  const prefix = `configure() output.tools[${index}].parameters`;
  if (!isRecordObject(value)) {
    throw new Error(`${prefix} must be a JSON-schema object`);
  }
  let encoded: string | undefined;
  try {
    encoded = JSON.stringify(value);
  } catch {
    throw new Error(`${prefix} is not JSON-serializable`);
  }
  if (encoded === undefined) {
    throw new Error(`${prefix} is not JSON-serializable`);
  }
  if (Buffer.byteLength(encoded, "utf8") > TOOL_PARAMETERS_MAX_BYTES) {
    throw new Error(
      `${prefix} exceeds the ${TOOL_PARAMETERS_MAX_BYTES}-byte limit`,
    );
  }
  const cloned = JSON.parse(encoded) as Record<string, unknown>;
  if (cloned.type !== "object") {
    throw new Error(`${prefix} must have root type "object"`);
  }
  assertNoRecursiveJsonSchemaReferences(cloned, prefix);
  return cloned;
}

function validateSelectedTools(
  knownToolIds: ReadonlySet<string>,
  pluginId: string,
  rawTools: unknown,
): {
  toolIds: string[];
  parameterOverrides: Map<string, Record<string, unknown>>;
} {
  if (!Array.isArray(rawTools)) {
    throw new Error("configure() output.tools must be an array");
  }
  if (rawTools.length > SELECTION_MAX_IDS) {
    throw new Error(
      `configure() output.tools exceeds the ${SELECTION_MAX_IDS}-id limit`,
    );
  }
  const toolIds: string[] = [];
  const parameterOverrides = new Map<string, Record<string, unknown>>();
  const seen = new Set<string>();

  for (let idx = 0; idx < rawTools.length; idx += 1) {
    const entry = rawTools[idx];
    let name: unknown;
    let params: Record<string, unknown> | null = null;
    if (typeof entry === "string") {
      name = entry;
    } else if (isRecordObject(entry)) {
      const extras = Object.keys(entry)
        .filter((k) => k !== "name" && k !== "parameters")
        .sort();
      if (extras.length > 0) {
        throw new Error(
          `configure() output.tools[${idx}] contains unknown field${extras.length === 1 ? "" : "s"}: ${extras.join(", ")}`,
        );
      }
      name = entry.name;
      params = validateDynamicToolParameters(idx, entry.parameters);
    } else {
      throw new Error(
        `configure() output.tools[${idx}] must be a tool name or { name, parameters }`,
      );
    }
    if (typeof name !== "string" || name.length === 0) {
      throw new Error(
        `configure() output.tools[${idx}] must ${typeof entry === "string" ? "be" : "name"} a non-empty string`,
      );
    }
    if (seen.has(name)) {
      throw new Error(
        `configure() output.tools contains duplicate id ${JSON.stringify(name)}`,
      );
    }
    if (!knownToolIds.has(name)) {
      throw new Error(
        `configure() selected unknown tool id ${JSON.stringify(name)} owned by plugin ${JSON.stringify(pluginId)}`,
      );
    }
    seen.add(name);
    toolIds.push(name);
    if (params !== null) parameterOverrides.set(name, params);
  }
  return { toolIds, parameterOverrides };
}

function validateSelectedSkills(
  knownSkillIds: ReadonlySet<string>,
  pluginId: string,
  rawSkills: unknown,
): string[] {
  if (!Array.isArray(rawSkills)) {
    throw new Error("configure() output.skills must be an array");
  }
  if (rawSkills.length > SELECTION_MAX_IDS) {
    throw new Error(
      `configure() output.skills exceeds the ${SELECTION_MAX_IDS}-id limit`,
    );
  }
  const ids: string[] = [];
  const seen = new Set<string>();
  for (let idx = 0; idx < rawSkills.length; idx += 1) {
    const id = rawSkills[idx];
    if (typeof id !== "string" || id.length === 0) {
      throw new Error(
        `configure() output.skills[${idx}] must be a non-empty string`,
      );
    }
    if (seen.has(id)) {
      throw new Error(
        `configure() output.skills contains duplicate id ${JSON.stringify(id)}`,
      );
    }
    if (!knownSkillIds.has(id)) {
      throw new Error(
        `configure() selected unknown skill id ${JSON.stringify(id)} owned by plugin ${JSON.stringify(pluginId)}`,
      );
    }
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

export function normalizePluginAgentConfiguration(args: {
  knownSkillIds: ReadonlySet<string>;
  knownToolIds: ReadonlySet<string>;
  pluginId: string;
  value: unknown;
}): {
  toolIds: string[];
  toolParameterOverrides: Map<string, Record<string, unknown>>;
  skillIds: string[];
  instructions: string | null;
} {
  if (!isRecordObject(args.value)) {
    throw new Error(
      "configure() must return { tools: string[], skills: string[], instructions?: string }",
    );
  }
  const output = args.value;
  const extras = Object.keys(output)
    .filter((k) => k !== "tools" && k !== "skills" && k !== "instructions")
    .sort();
  if (extras.length > 0) {
    throw new Error(
      `configure() output contains unknown field${extras.length === 1 ? "" : "s"}: ${extras.join(", ")}`,
    );
  }
  if (
    output.instructions !== undefined &&
    typeof output.instructions !== "string"
  ) {
    throw new Error("configure() output.instructions must be a string");
  }
  const instructions =
    typeof output.instructions === "string" &&
    output.instructions.trim().length > 0
      ? output.instructions.slice(0, DYNAMIC_INSTRUCTIONS_MAX_CHARS)
      : null;

  const tools = validateSelectedTools(
    args.knownToolIds,
    args.pluginId,
    output.tools,
  );
  const skillIds = validateSelectedSkills(
    args.knownSkillIds,
    args.pluginId,
    output.skills,
  );

  return {
    toolIds: tools.toolIds,
    toolParameterOverrides: tools.parameterOverrides,
    skillIds,
    instructions,
  };
}
