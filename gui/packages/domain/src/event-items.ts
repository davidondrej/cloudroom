import { z } from "zod";
import { count, flag, nonEmpty, num, positive, text } from "./shapes.js";

export const THREAD_EVENT_ITEM_PRESENTATION_DETAIL_MAX_LENGTH = 280;

/** Plugins pick the tint and it ends up in CSS, so nothing that could break out of a value. */
const tintColor =
  /^(#[0-9a-f]{3,8}|[a-z]{3,20}|(rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\([-+.%\w\s,/]*\))$/iu;
export const isPresentationTintColor = (value: string): boolean =>
  tintColor.test(value.trim());

export const threadEventItemPresentationSchema = z.object({
  label: z.object({ pending: nonEmpty, completed: nonEmpty }),
  icon: z.object({ glyph: nonEmpty }),
  title: text.optional(),
  detail: text.max(THREAD_EVENT_ITEM_PRESENTATION_DETAIL_MAX_LENGTH).optional(),
  suppress: flag.optional(),
  tint: z.object({ light: nonEmpty, dark: nonEmpty }).optional(),
  badge: z
    .object({
      glyph: nonEmpty,
      label: nonEmpty.max(80),
      hint: nonEmpty.max(80),
      tone: z.enum(["neutral", "destructive"]),
    })
    .optional(),
});
export type ThreadEventItemPresentation = z.infer<
  typeof threadEventItemPresentationSchema
>;
export type ThreadEventItemPresentationLabel =
  ThreadEventItemPresentation["label"];
export type ThreadEventItemPresentationIcon =
  ThreadEventItemPresentation["icon"];
export type ThreadEventItemPresentationTint = NonNullable<
  ThreadEventItemPresentation["tint"]
>;

export const LOCAL_BASH_TASK_TYPE = "local_bash";
export const LOCAL_AGENT_TASK_TYPE = "local_agent";
export const LOCAL_SUBAGENT_TASK_TYPE = "local_subagent";
export const LOCAL_WORKFLOW_TASK_TYPE = "local_workflow";

const agentTaskTypes = [LOCAL_AGENT_TASK_TYPE, LOCAL_SUBAGENT_TASK_TYPE];

export const isBackgroundCommandTaskType = (taskType: string): boolean =>
  taskType === LOCAL_BASH_TASK_TYPE;
export const isBackgroundAgentTaskType = (taskType: string): boolean =>
  agentTaskTypes.includes(taskType);

const itemStatusByTaskStatus = {
  pending: "pending",
  running: "pending",
  paused: "pending",
  completed: "completed",
  failed: "failed",
  killed: "failed",
  stopped: "interrupted",
} as const;
export type BackgroundTaskStatus = keyof typeof itemStatusByTaskStatus;
export const backgroundTaskStatusSchema = z.enum(
  Object.keys(itemStatusByTaskStatus) as BackgroundTaskStatus[],
);

export const backgroundTaskItemStatus = (taskStatus: BackgroundTaskStatus) =>
  itemStatusByTaskStatus[taskStatus];
export const isSettledBackgroundTaskStatus = (
  taskStatus: BackgroundTaskStatus,
): boolean => itemStatusByTaskStatus[taskStatus] !== "pending";

export const workflowProgressSnapshotSchema = z.object({
  phases: z.array(
    z.object({ index: positive, title: text, kind: text.optional() }),
  ),
  agents: z.array(
    z.object({
      index: positive,
      label: text,
      state: z.enum(["queued", "running", "done", "failed", "skipped"]),
      model: text,
      attempt: positive,
      cached: flag,
      lastProgressAt: num,
      phaseIndex: positive.optional(),
      phaseTitle: text.optional(),
      agentType: text.optional(),
      isolation: text.optional(),
      queuedAt: num.optional(),
      startedAt: num.optional(),
      lastToolName: text.optional(),
      lastToolSummary: text.optional(),
      promptPreview: text.optional(),
      resultPreview: text.optional(),
      error: text.optional(),
      tokens: num.optional(),
      toolCalls: num.optional(),
      durationMs: num.optional(),
    }),
  ),
});
export type WorkflowProgressSnapshot = z.infer<
  typeof workflowProgressSnapshotSchema
>;
export type WorkflowPhaseSnapshot = WorkflowProgressSnapshot["phases"][number];
export type WorkflowAgentSnapshot = WorkflowProgressSnapshot["agents"][number];
export type WorkflowAgentState = WorkflowAgentSnapshot["state"];

export function isSettledWorkflowAgentState(
  state: WorkflowAgentState,
): boolean {
  return state !== "queued" && state !== "running";
}

export const backgroundTaskUsageSchema = z.object({
  totalTokens: num,
  toolUses: num,
  durationMs: num,
});
export type BackgroundTaskUsage = z.infer<typeof backgroundTaskUsageSchema>;

const contextEntry = { id: nonEmpty, label: nonEmpty };

export const contextSnapshotSchema = z.object({
  capturedAt: z.iso.datetime(),
  providerSessionId: nonEmpty,
  providerTurnId: nonEmpty.nullable(),
  model: nonEmpty,
  usedTokens: count,
  contextWindowTokens: positive,
  autoCompactAtTokens: positive.nullable(),
  estimated: flag,
  categories: z.array(
    z.object({
      ...contextEntry,
      kind: z.enum(["used", "free", "reserved", "deferred"]),
      tokens: count,
      entries: z.array(z.object({ ...contextEntry, tokens: count })),
    }),
  ),
});
export type ContextSnapshot = z.infer<typeof contextSnapshotSchema>;
export type ContextCategory = ContextSnapshot["categories"][number];
export type ContextEntry = ContextCategory["entries"][number];

/** `<pluginId>/<name>` */
export type ExtensionKind = `${string}/${string}`;
export const EXTENSION_KIND_PATTERN = /^[a-z0-9-]+\/[a-z0-9-]+$/u;

export const isExtensionKind = (value: string): value is ExtensionKind =>
  EXTENSION_KIND_PATTERN.test(value);

const extensionKindError = `extension kinds are "<pluginId>/<name>" (lowercase letters, digits, and "-")`;
export const extensionKindSchema = text.refine(
  isExtensionKind,
  extensionKindError,
);

export function parseExtensionKind(kind: ExtensionKind) {
  const slashAt = kind.indexOf("/");
  const name = kind.slice(slashAt + 1);
  return { pluginId: kind.slice(0, slashAt), name };
}

export const threadTimelineGoalStatusSchema = z.enum([
  "active",
  "paused",
  "blocked",
  "usageLimited",
  "budgetLimited",
  "complete",
]);

export const threadTimelineGoalSchema = z.object({
  sourceSeq: count,
  updatedAt: num,
  objective: text,
  status: threadTimelineGoalStatusSchema,
  tokenBudget: num.nullable(),
  tokensUsed: num,
  timeUsedSeconds: num,
});
export type ThreadTimelineGoal = z.infer<typeof threadTimelineGoalSchema>;

export const threadTimelinePendingTodosSchema = z.object({
  sourceSeq: count,
  updatedAt: num,
  items: z.array(
    z.object({
      id: text,
      text,
      status: z.enum(["pending", "in_progress", "completed"]),
    }),
  ),
});
export type ThreadTimelinePendingTodos = z.infer<
  typeof threadTimelinePendingTodosSchema
>;
export type ThreadTimelinePendingTodoItem =
  ThreadTimelinePendingTodos["items"][number];
export type ThreadTimelinePendingTodoItemStatus =
  ThreadTimelinePendingTodoItem["status"];

export const threadTimelineActivePromptModeSchema = z.strictObject({
  mode: z.literal("plan"),
  providerId: nonEmpty,
  prompt: text,
});
export type ThreadTimelineActivePromptMode = z.infer<
  typeof threadTimelineActivePromptModeSchema
>;

export const threadTimelineModelFallbackSchema = z.object({
  sourceSeq: count,
  detectedAt: num,
  originalModel: nonEmpty,
  fallbackModel: nonEmpty,
  reason: z.enum(["refusal", "provider"]),
  message: text,
});
export type ThreadTimelineModelFallback = z.infer<
  typeof threadTimelineModelFallbackSchema
>;

export const activeThinkingSchema = z.object({
  id: text,
  text,
  startedAt: num,
  updatedAt: num,
});
export type ActiveThinking = z.infer<typeof activeThinkingSchema>;
