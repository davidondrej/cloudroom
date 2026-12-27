import { z } from "zod";
import type { ThreadEventItemPresentation } from "./event-items.js";
import type {
  ThreadEventItemStatus,
  ThreadEventItemType,
  ThreadEventType,
} from "./events.js";
import { flag, text } from "./shapes.js";

type Fields = Record<string, unknown>;

export const LEGACY_CODEX_GOAL_EXTENSION_KIND = "provider-codex/goal";
/** What a stored `toolCall` can become in {@link upgradeLegacyToolItem}. */
export const LEGACY_TOOL_CALL_UPGRADE_ITEM_KINDS: readonly ThreadEventItemType[] =
  ["commandExecution", "fileRead", "search"];

export function formatToolCallCommand(
  tool: string,
  args: Fields | null | undefined,
): string {
  const shown = Object.entries(args ?? {}).flatMap(([key, value]) => {
    if (value === undefined) return [];
    const full =
      typeof value === "string" ? value.trim() : JSON.stringify(value);
    return `${key}: ${full.length > 40 ? `${full.slice(0, 37)}...` : full}`;
  });
  return shown.length > 0 ? `${tool} { ${shown.join(", ")} }` : tool;
}

/** `server:Read` -> `Read` */
const baseToolName = (tool: string) => tool.slice(tool.lastIndexOf(":") + 1);

const delegationTools = ["Agent", "Task", "spawnAgent", "resumeAgent"];

export const isLegacyDelegationToolCall = (call: {
  tool: string;
  presentation?: ThreadEventItemPresentation | undefined;
}): boolean =>
  !call.presentation && delegationTools.includes(baseToolName(call.tool));

const legacyToolCallSchema = z.object({
  id: text,
  tool: text,
  status: text,
  parentToolCallId: z.unknown().optional(),
  arguments: z.record(z.string(), z.unknown()).catch({}),
  result: z.unknown().optional(),
});

function firstText(args: Fields, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = args[name];
    if (typeof value === "string" && value !== "") return value;
  }
  return undefined;
}

/** Each returns the new item's own fields, or null to keep the old item. */
type Upgrade = (args: Fields, result: unknown) => Fields | null;

const read: Upgrade = (args) => {
  const path = firstText(args, "file_path", "file", "path");
  return path ? { type: "fileRead", path } : null;
};
const grep: Upgrade = (args) => {
  const query = firstText(args, "pattern", "query");
  const path = firstText(args, "path");
  return query
    ? { type: "search", mode: "content", query, ...(path && { path }) }
    : null;
};
const glob: Upgrade = (args) => {
  const query = firstText(args, "pattern");
  const path = firstText(args, "path");
  return query || path
    ? {
        type: "search",
        mode: "path",
        query: query ?? "",
        ...(path && { path }),
      }
    : null;
};
const ls: Upgrade = (args) => {
  const path = firstText(args, "path");
  return path ? { type: "search", mode: "list", query: "", path } : null;
};
// An end record has no arguments. It stays as it is and still closes the row by id.
const bash: Upgrade = (args, result) => {
  const command = firstText(args, "command");
  return command
    ? {
        type: "commandExecution",
        command,
        cwd: firstText(args, "cwd") ?? "",
        approvalStatus: null,
        ...(typeof result === "string" && { aggregatedOutput: result }),
      }
    : null;
};

const upgrades = new Map(
  Object.entries({
    Read: read,
    read,
    Grep: grep,
    grep,
    Glob: glob,
    glob,
    find: glob,
    ls,
    Bash: bash,
    bash,
  }),
);

const hiddenTools =
  /^(Task(Create|Get|List|Update)|Todo(Read|Write)|ToolSearch|AskUserQuestion)$/;

const withoutAgentMetadata = (result: string) =>
  result
    .split("\n")
    .flatMap((line) => (/^(agentId:|<usage>)/.test(line) ? [] : line.trimEnd()))
    .join("\n")
    .trim();

/** Turns old saved tool calls into today's item shapes. Runs on every stored item, so the others leave at once. */
export function upgradeLegacyToolItem(item: unknown): unknown {
  const { type, presentation } = (item ?? {}) as Fields;
  if (type !== "toolCall" || presentation !== undefined) return item;
  const parsed = legacyToolCallSchema.safeParse(item);
  if (!parsed.success) return item;
  const call = parsed.data;
  const { id, status, parentToolCallId, result } = call;
  const base = baseToolName(call.tool);

  const upgrade = upgrades.get(base);
  if (upgrade) {
    const upgraded = upgrade(call.arguments, result);
    if (!upgraded) return item;
    const { type: newType, ...fields } = upgraded;
    return {
      type: newType,
      id,
      status,
      ...(parentToolCallId !== undefined && { parentToolCallId }),
      ...fields,
      ...(newType !== "commandExecution" && {
        cmd: formatToolCallCommand(call.tool, call.arguments),
      }),
    };
  }
  if (hiddenTools.test(base) && ["pending", "completed"].includes(status))
    return {
      ...(item as Fields),
      presentation: {
        label: { pending: `Running ${base}`, completed: `Ran ${base}` },
        icon: { glyph: "Toolbox" },
        suppress: true,
      },
    };
  if ((base === "Agent" || base === "Task") && typeof result === "string") {
    const cleaned = withoutAgentMetadata(result);
    if (cleaned !== result) return { ...(item as Fields), result: cleaned };
  }
  return item;
}

interface StoredThreadEventShape {
  type: ThreadEventType;
  data: Fields;
}

function planEvent(
  { plan, explanation, ...data }: Fields,
  turnId: string | null,
): StoredThreadEventShape {
  const steps = Array.isArray(plan) ? plan : [];
  // The id must stay the same on every read, so it hashes the content.
  const content = JSON.stringify({ steps, explanation });
  let hash = 5381;
  for (let at = 0; at < content.length; at++)
    hash = (hash * 33) ^ content.charCodeAt(at);
  const item = {
    type: "planSteps",
    id: `legacy-plan:${turnId ?? "thread"}:${(hash >>> 0).toString(36)}`,
    steps,
    ...(typeof explanation === "string" && { explanation }),
    status: "completed",
  };
  return { type: "item/completed", data: { ...data, item } };
}

const interactionEvent = (
  data: Fields,
  payload: unknown,
): StoredThreadEventShape => ({
  type: "system/interaction/lifecycle",
  data: {
    interaction: {
      id: data.interactionId,
      status: data.status,
      statusReason: data.statusReason ?? null,
      origin: {
        kind: "provider",
        providerId: data.providerId,
        providerRequestId: data.providerRequestId,
      },
      payload,
      resolution: data.resolution ?? null,
    },
  },
});

const goalEvent = (
  data: Fields,
  payload: Fields | null,
): StoredThreadEventShape => ({
  type: "thread/extensionState/updated",
  data: { ...data, kind: LEGACY_CODEX_GOAL_EXTENSION_KIND, payload },
});

/** Turns an old saved event into today's type and data. */
export function convertLegacyStoredThreadEvent(
  stored: StoredThreadEventShape,
  scope: { turnId: string | null } = { turnId: null },
): StoredThreadEventShape {
  const { type, data } = stored;
  switch (type) {
    case "item/started":
    case "item/completed": {
      const item = upgradeLegacyToolItem(data.item);
      return item === data.item ? stored : { type, data: { ...data, item } };
    }
    case "turn/plan/updated":
      return planEvent(data, scope.turnId);
    case "thread/goal/updated": {
      const {
        objective,
        status,
        tokenBudget,
        tokensUsed,
        timeUsedSeconds,
        ...rest
      } = data;
      const goal = {
        objective,
        status,
        tokenBudget,
        tokensUsed,
        timeUsedSeconds,
      };
      return goalEvent(rest, goal);
    }
    case "thread/goal/cleared":
      return goalEvent(data, null);
    case "system/permissionGrant/lifecycle":
      return interactionEvent(data, {
        kind: "approval",
        subject: data.subject,
        reason: null,
      });
    case "system/userQuestion/lifecycle":
      return interactionEvent(data, data.payload);
    default:
      return stored;
  }
}

const statusByCodexStatus = {
  inProgress: "pending",
  completed: "completed",
  failed: "failed",
  declined: "interrupted",
} as const satisfies Record<string, ThreadEventItemStatus>;

const legacyImageRecordSchema = z.object({
  rawType: z.literal("item/completed"),
  rawEvent: z.object({
    method: z.literal("item/completed"),
    params: z.object({
      item: z.looseObject({
        type: z.literal("imageGeneration"),
        id: text,
        status: z.enum(["inProgress", "completed", "failed", "declined"]),
        revisedPrompt: text.nullable(),
        failure: z.looseObject({}).nullable(),
        savedPath: text.optional(),
        transparentBackground: flag.nullish(),
      }),
    }),
  }),
});

type LegacyImageRecord = z.infer<typeof legacyImageRecordSchema>;

/** Reads an old raw Codex image record. */
export function parseLegacyImageGenerationCompletion(value: unknown) {
  if (!legacyImageRecordSchema.safeParse(value).success) return null;
  const { item } = (value as LegacyImageRecord).rawEvent.params;
  return {
    callId: item.id,
    error: item.failure ? "Image generation failed" : null,
    item: item as Fields,
    path: item.savedPath ?? null,
    prompt: item.revisedPrompt,
    status: statusByCodexStatus[item.status],
    transparentBackground: item.transparentBackground ?? false,
  };
}
