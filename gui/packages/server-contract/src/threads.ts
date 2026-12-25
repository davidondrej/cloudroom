import {
  activeThinkingSchema,
  type CallerExecutionInputSource,
  callerExecutionInputSourceSchema,
  clientTurnRequestIdSchema,
  completedTurnDisplaySchema,
  environmentSchema,
  FILE_LIST_QUERY_MAX_LENGTH,
  hostSchema,
  jsonValueSchema,
  neverStopBridgeSchema,
  neverStopSwitchInputSchema,
  type PendingInteraction,
  type PendingInteractionResolution,
  pendingInteractionResolutionSchema,
  pendingInteractionSchema,
  permissionModeInputSchema,
  pluginIdSchema,
  pluginMetadataSchema,
  type PromptInput,
  promptInputSchema,
  queuedMessageWaitHolderSchema,
  queuedMessageWaitingOnSchema,
  queuedMessageWaitReasonSchema,
  rawThreadIdSchema,
  reasoningLevelSchema,
  type ResolvedThreadExecutionOptions,
  serviceTierSchema,
  type SystemThreadInterruptedEventData,
  threadCreateOriginSchema,
  threadEventItemTypeValues,
  type ThreadEventRow,
  threadEventTypeValues,
  threadListEntrySchema,
  threadOriginKindSchema,
  type ThreadQueuedMessage,
  threadQueuedMessageSchema,
  threadSearchSourceKindSchema,
  threadStatusSchema,
  threadTimelineActivePromptModeSchema,
  threadTimelineGoalSchema,
  threadTimelineModelFallbackSchema,
  threadTimelinePendingTodosSchema,
  threadVisibilitySchema,
  threadWithRuntimeSchema,
} from "@cloudroom/domain";
import {
  count,
  flag,
  nonEmpty,
  positive,
  text,
} from "@cloudroom/domain/shapes";
import { z } from "zod";
import {
  createThreadEnvironmentArgsSchema,
  isCommaSeparatedIncludeQueryValue,
  pathListIncludeQueryValueSchema,
  THREAD_EVENT_LIST_PAGE_SIZE,
  type ThreadContextResponse,
  threadContextWindowUsageSchema,
  type WorkspaceFileListResponse,
  type WorkspacePathListResponse,
} from "./shared.js";
import {
  timelineDeltaSchema,
  timelineRowSchema,
  timelineWorkflowWorkRowSchema,
} from "./timeline.js";
import {
  del,
  get,
  patch,
  post,
  put,
} from "@cloudroom/host-daemon-contract/routes";
import {
  promptHistoryQuerySchema,
  type PromptHistoryResponse,
} from "./projects.js";
import {
  type ThreadTabsWireResponse,
  updateThreadTabsRequestSchema,
} from "./tabs.js";
import type { ApiError } from "./errors.js";
import type { HostFileMetadataResponse } from "./files.js";
import {
  hostPathsExistRequestSchema,
  type HostPathsExistResponse,
} from "./hosts.js";

export {
  type ThreadCreateOrigin,
  threadCreateOriginSchema,
} from "@cloudroom/domain";

export const DEFAULT_TURN_RETRY_REASON = "Retry";
export const THREAD_MENTION_RESOLVE_MAX_IDS = 32;
export const THREAD_COUNT_ROOT_PARENT = "none";
export const THREAD_COUNT_ANY_PARENT = "any";

const ok = z.literal(true);
const onlyTrue = z.literal(true).optional();
const optionalText = nonEmpty.optional();
const nonEmptyOrNull = nonEmpty.nullable();
const trimmed = text.trim().min(1);
const requestId = text.regex(/^[a-zA-Z0-9_-]{1,64}$/);
const executionTarget = z.enum(["local", "cloud"]).optional();
const input = z.array(promptInputSchema);
const someInput = input.min(1);

/** Query values arrive as text. */
const digits = text.regex(/^\d+$/);
const queryNumber = digits.optional();
const queryFlag = z.enum(["true", "false"]).optional();

const source = callerExecutionInputSourceSchema.optional();
const existingThreadSourcesSchema = z.strictObject({
  model: source,
  serviceTier: source,
  reasoningLevel: source,
  permissionMode: source,
});
const createSourcesSchema = z.strictObject({
  providerId: source,
  ...existingThreadSourcesSchema.shape,
});
export type ExecutionInputFieldSource = CallerExecutionInputSource;
export type ExistingThreadExecutionInputSources = z.infer<
  typeof existingThreadSourcesSchema
>;
export type CreateExecutionInputSources = z.infer<typeof createSourcesSchema>;

const execution = {
  model: text.optional(),
  serviceTier: serviceTierSchema.optional(),
  reasoningLevel: reasoningLevelSchema.optional(),
  permissionMode: permissionModeInputSchema.optional(),
  executionInputSources: existingThreadSourcesSchema.optional(),
};

/** Typed by a person in the app's message box: never held as a repeat (#264). */
const fromComposer = onlyTrue;

const pluginSubmission = z
  .object({ pluginId: pluginIdSchema, data: jsonValueSchema })
  .optional();

const at = (field: string, message: string) => ({ path: [field], message });
const emptyInput = "input must contain non-blank text or an attachment";
const hasContent = (input: PromptInput[]) =>
  input.some((item) => item.type !== "text" || /\S/.test(item.text));

const pluginOrigin = {
  originPluginId: optionalText,
  pluginMetadata: pluginMetadataSchema.optional(),
};

function checkPluginOrigin(
  request: { origin: string; originPluginId?: string; pluginMetadata?: object },
  context: z.RefinementCtx,
): void {
  const { origin, originPluginId, pluginMetadata } = request;
  const refuse = (field: string, message: string) =>
    context.addIssue({ code: "custom", ...at(field, message) });

  if (origin === "plugin" && originPluginId === undefined) {
    refuse(
      "originPluginId",
      'originPluginId is required when origin is "plugin"',
    );
  }
  if (origin !== "plugin" && originPluginId !== undefined) {
    refuse("originPluginId", 'originPluginId requires origin "plugin"');
  }
  if (pluginMetadata === undefined) return;
  if (origin !== "plugin") {
    refuse("pluginMetadata", 'pluginMetadata requires origin "plugin"');
  }
  if (!pluginIdSchema.optional().safeParse(originPluginId).success) {
    refuse(
      "originPluginId",
      "pluginMetadata requires originPluginId to be a valid plugin id",
    );
  }
}

export const startedOnBehalfOfSchema = z.object({
  initiator: z.enum(["agent", "system"]),
  senderThreadId: nonEmpty,
});
export type StartedOnBehalfOf = z.infer<typeof startedOnBehalfOfSchema>;

export const createThreadRequestSchema = z
  .object({
    projectId: nonEmpty,
    executionTarget,
    requestId: requestId.optional(),
    /** Cloud only: the GitHub branch to start from, else the default branch. */
    baseBranch: text.regex(/^(?!-)[\w./-]{1,255}$/).optional(),
    /** Cloud only (ADR 0319). Omitted: the account's VPS setting decides. */
    cloudTarget: z.enum(["vps", "cloud"]).optional(),
    /** Cloud only (ADR 20261201-163000). Omitted: matched by repo or org. */
    cloudEnvironmentId: text
      .regex(/^(default|cenv_[a-z0-9]{12,32})$/)
      .nullable()
      .optional(),
    /**
     * Cloud only: the only API keys and `.env` files it gets, like `KEY,.env`
     * or `none` (ADR 20261219-172157). They also keep it off this computer,
     * unless `cloudAllowMac`. Omitted: what the thread that starts it has.
     */
    cloudSecrets: text.max(13_000).optional(),
    cloudAllowMac: onlyTrue,
    providerId: optionalText,
    origin: threadCreateOriginSchema,
    ...pluginOrigin,
    visibility: threadVisibilitySchema.optional(),
    title: optionalText,
    input,
    ...execution,
    model: optionalText,
    executionInputSources: createSourcesSchema.optional(),
    environment: createThreadEnvironmentArgsSchema,
    parentThreadId: optionalText,
    pinned: flag.optional(),
    sectionId: nonEmptyOrNull.optional(),
    sourceThreadId: optionalText,
    sourceSeqEnd: count.optional(),
    startedOnBehalfOf: startedOnBehalfOfSchema.nullable().default(null),
    /** The agent thread whose `room-cli` call made this one, for the logs (docs/scopes/credit-burn.md). */
    launcherThreadId: text.regex(/^thr_[a-z0-9]{1,40}$/).optional(),
    originKind: threadOriginKindSchema.nullable().default(null),
    /** Waits in the queue until then. */
    sendAt: count.optional(),
    pluginSubmission,
  })
  .superRefine(checkPluginOrigin)
  .refine(
    ({ originKind, input }) => originKind !== null || hasContent(input),
    at("input", emptyInput),
  )
  .refine(
    ({ originKind, sourceSeqEnd }) =>
      originKind !== null || sourceSeqEnd === undefined,
    at("sourceSeqEnd", "sourceSeqEnd requires an originKind"),
  );
export type CreateThreadRequest = z.infer<typeof createThreadRequestSchema>;

const agentOnlyInput = promptInputSchema.and(
  z.object({ visibility: z.literal("agent-only") }),
);

export const forkThreadRequestSchema = z
  .strictObject({
    sourceThreadId: nonEmpty,
    sourceSeqEnd: count.optional(),
    fresh: onlyTrue,
    providerId: trimmed.optional(),
    model: trimmed.optional(),
    reasoningLevel: reasoningLevelSchema.optional(),
    input: someInput.optional(),
    agentContextSeed: z.array(agentOnlyInput).min(1).optional(),
    title: optionalText,
    permissionMode: permissionModeInputSchema.optional(),
    visibility: threadVisibilitySchema.default("visible"),
    environment: createThreadEnvironmentArgsSchema.optional(),
    executionTarget,
    origin: threadCreateOriginSchema.default("sdk"),
    ...pluginOrigin,
  })
  .superRefine((request, context) => {
    const freshOnly = (["providerId", "model", "reasoningLevel"] as const).find(
      (field) => request[field] !== undefined,
    );
    if (freshOnly && !request.fresh) {
      context.addIssue({
        code: "custom",
        path: [freshOnly],
        message:
          "providerId, model, and reasoningLevel require fresh: true when forking",
      });
    }
  })
  .superRefine(checkPluginOrigin);
export type ForkThreadRequest = z.infer<typeof forkThreadRequestSchema>;

export const sendMessageRequestSchema = z
  .object({
    input: someInput,
    requestId: requestId.optional(),
    ...execution,
    mode: z.enum([
      "queue-if-active",
      "steer-if-active",
      "auto",
      "start",
      "steer",
    ]),
    senderThreadId: optionalText,
    fromComposer,
    pluginSubmission,
    /** Waits in the queue until then. */
    sendAt: count.optional(),
  })
  .refine(({ input }) => hasContent(input), at("input", emptyInput));
export type SendMessageRequest = z.infer<typeof sendMessageRequestSchema>;

export const sendMessageResponseSchema = z.discriminatedUnion("delivery", [
  z.object({
    ok,
    delivery: z.literal("sent"),
    /** The turn request this send created, when it created one. */
    requestId: text.optional(),
  }),
  z.object({
    ok,
    delivery: z.literal("queued"),
    queuedMessage: threadQueuedMessageSchema,
  }),
]);
export type SendMessageResponse = z.infer<typeof sendMessageResponseSchema>;
export type SendQueuedMessageResponse = SendMessageResponse;
export type SendMessageDelivery = SendMessageResponse["delivery"];

const editMessageRequestSchema = z.strictObject({
  input: someInput,
  requestId: requestId.optional(),
  ...execution,
  senderThreadId: optionalText,
  operationId: nonEmpty,
  expectedRequestSequence: count.optional(),
});
export type EditMessageRequest = z.infer<typeof editMessageRequestSchema>;
export type EditMessageResponse = {
  ok: true;
  operationId: string;
  requestSequence: number;
};

const retryTurnRequestSchema = z.strictObject({
  /** Null: the thread's latest turn. */
  turnRequestId: clientTurnRequestIdSchema.nullable().default(null),
  sendAt: count.nullable().default(null),
  reason: queuedMessageWaitReasonSchema.default(DEFAULT_TURN_RETRY_REASON),
  /** Continues on another account of the same agent; the plan-limit row says so. */
  accountSwitch: z
    .strictObject({ provider: nonEmpty, from: nonEmpty, to: nonEmpty })
    .optional(),
  /** The user clicked Retry for this exact model after the provider rejected it. */
  confirmedModel: optionalText,
  /** A new session that gets the conversation so far, for one the agent can't reopen (#335). */
  freshSession: onlyTrue,
});
export type RetryTurnRequest = z.infer<typeof retryTurnRequestSchema>;

/** `turnRequestId` stays the original request; the first retry is attempt 2. */
type RetryAttempt = { ok: true; turnRequestId: string; attempt: number };
export type RetryTurnResponse =
  | (RetryAttempt & { delivery: "sent" })
  | (RetryAttempt & {
      delivery: "queued";
      queuedMessageId: string;
      waitingOn: z.infer<typeof queuedMessageWaitingOnSchema>;
      sendAt: number | null;
    });

export const createQueuedMessageRequestSchema = z.object({
  input: someInput,
  ...execution,
  senderThreadId: optionalText,
  hardQueue: flag.optional(),
  fromComposer,
});
export type CreateQueuedMessageRequest = z.infer<
  typeof createQueuedMessageRequestSchema
>;

export const updateQueuedMessageRequestSchema = z.object({
  expectedUpdatedAt: count,
  input: someInput,
});
export type UpdateQueuedMessageRequest = z.infer<
  typeof updateQueuedMessageRequestSchema
>;

export const sendQueuedMessageRequestSchema = z.object({
  mode: z.enum(["auto", "steer"]),
});
export type SendQueuedMessageRequest = z.infer<
  typeof sendQueuedMessageRequestSchema
>;
export type SendQueuedMessageMode = SendQueuedMessageRequest["mode"];

export const reorderQueuedMessageRequestSchema = z.object({
  previousQueuedMessageId: nonEmptyOrNull,
  nextQueuedMessageId: nonEmptyOrNull,
});
export type ReorderQueuedMessageRequest = z.infer<
  typeof reorderQueuedMessageRequestSchema
>;

const queuedMessageListQuerySchema = z.object({
  threadId: optionalText,
  waitHolder: queuedMessageWaitHolderSchema.optional(),
});
export type QueuedMessageListQuery = z.infer<
  typeof queuedMessageListQuerySchema
>;

export const threadQueuedMessageListResponseSchema = z.array(
  threadQueuedMessageSchema,
);
export type ThreadQueuedMessageListResponse = ThreadQueuedMessage[];

export const threadListResponseSchema = z.array(threadListEntrySchema);
export type ThreadListResponse = z.infer<typeof threadListResponseSchema>;

export const resolveThreadMentionsRequestSchema = z.strictObject({
  threadIds: z.array(rawThreadIdSchema).max(THREAD_MENTION_RESOLVE_MAX_IDS),
});
export type ResolveThreadMentionsRequest = z.infer<
  typeof resolveThreadMentionsRequestSchema
>;

export const resolveThreadMentionsResponseSchema = z.array(
  z.strictObject({
    threadId: rawThreadIdSchema,
    projectId: nonEmpty,
    label: nonEmpty,
  }),
);
export type ResolveThreadMentionsResponse = z.infer<
  typeof resolveThreadMentionsResponseSchema
>;

const threadSearchMatchSchema = z.strictObject({
  sourceKind: threadSearchSourceKindSchema,
  text,
  highlightRanges: z.array(
    z
      .strictObject({ start: count, end: positive })
      .refine(
        ({ start, end }) => start < end,
        "highlight range end must be greater than start",
      ),
  ),
  sourceSeq: count.nullable(),
});
export type ThreadSearchMatch = z.infer<typeof threadSearchMatchSchema>;

const searchGroup = z.strictObject({
  total: count,
  results: z.array(
    z.strictObject({
      thread: threadListEntrySchema,
      matches: z.array(threadSearchMatchSchema),
    }),
  ),
});
export const threadSearchResponseSchema = z.strictObject({
  active: searchGroup,
  archived: searchGroup,
});
export type ThreadSearchResponse = z.infer<typeof threadSearchResponseSchema>;

export const threadResponseSchema = z.object({
  ...threadWithRuntimeSchema.shape,
  activeBackgroundAgentCount: count,
  /** Still running. They wake an idle Claude thread when they finish (#1371). */
  activeBackgroundCommandCount: count.optional(),
  activeWorkflowCount: count.optional(),
  canSpawnChild: flag,
  queuedMessageCount: count,
  /** Claimed but not yet sent. Only on GET /threads/:id, for `thread wait` (#1111). */
  dispatchingMessageCount: count.optional(),
  /** Its Cloud sandbox sleeps since then, as this computer first saw it (#237). */
  asleepSince: text.optional(),
  /** Only on create. A VM is shared and has no virtual desktop (#3106). */
  cloudDestination: z.enum(["sandbox", "vm"]).optional(),
  /** Only on GET /threads/:id, while Never Stop runs it on Cloudroom Agent. */
  neverStopBridge: neverStopBridgeSchema.nullable().optional(),
});
export type ThreadResponse = z.infer<typeof threadResponseSchema>;

export const threadIncludeOptionSchema = z.enum(["environment", "host"]);
export type ThreadIncludeOption = z.infer<typeof threadIncludeOptionSchema>;

/** Passes a comma-separated list of allowed values. */
const isListOf = (allowedValues: readonly string[]) => (value: string) =>
  isCommaSeparatedIncludeQueryValue({ allowedValues, value });

const threadGetQuerySchema = z.object({
  include: nonEmpty
    .refine(isListOf(threadIncludeOptionSchema.options), "Invalid include")
    .optional(),
});
export type ThreadGetQuery = z.infer<typeof threadGetQuerySchema>;

export const threadWithIncludesResponseSchema = threadResponseSchema.extend({
  environment: environmentSchema.nullable().optional(),
  host: hostSchema.nullable().optional(),
});
export type ThreadWithIncludesResponse = z.infer<
  typeof threadWithIncludesResponseSchema
>;

export type ThreadPluginMetadataResponse = z.infer<typeof pluginMetadataSchema>;
export const threadPluginMetadataQuerySchema = z.strictObject({
  pluginId: pluginIdSchema,
});
export const updateThreadPluginMetadataRequestSchema = z
  .strictObject({
    pluginId: pluginIdSchema,
    set: pluginMetadataSchema.optional(),
    remove: z.array(text).optional(),
  })
  .refine(
    ({ remove = [] }) => new Set(remove).size === remove.length,
    at("remove", "remove contains duplicate keys"),
  )
  .refine(
    ({ set = {}, remove = [] }) =>
      remove.every((key) => !Object.hasOwn(set, key)),
    at("remove", "set and remove overlap"),
  );
export const threadPendingInteractionsResponseSchema = z.array(
  pendingInteractionSchema,
);
export type ThreadPendingInteractionsResponse = PendingInteraction[];

export const resolvePendingInteractionRequestSchema =
  pendingInteractionResolutionSchema;
export type ResolvePendingInteractionRequest = PendingInteractionResolution;

export const threadChildSummaryResponseSchema = z.object({
  nonDeletedChildCount: count,
  runningThreadCount: count,
});
export type ThreadChildSummaryResponse = z.infer<
  typeof threadChildSummaryResponseSchema
>;

export type ThreadUnarchiveResponse = {
  ok: true;
  /** The thread itself first. */
  unarchivedThreadIds: string[];
};

const deleteThreadRequestSchema = z.object({ childThreadsConfirmed: flag });
export type DeleteThreadRequest = z.infer<typeof deleteThreadRequestSchema>;

export const updateThreadRequestSchema = z
  .object({
    title: nonEmptyOrNull.optional(),
    sectionId: nonEmptyOrNull.optional(),
    parentThreadId: nonEmptyOrNull.optional(),
    /** Another harness for this thread (ADR 0211). */
    providerId: optionalText,
    model: nonEmptyOrNull.optional(),
    /** Model shortcut: the named harness must still own this stopped session. */
    idleSessionOnly: onlyTrue,
    reasoningLevel: reasoningLevelSchema.nullable().optional(),
    serviceTier: serviceTierSchema.optional(),
    visibility: threadVisibilitySchema.optional(),
    /** After a harness switch, the new agent continues right away. */
    resend: flag.optional(),
    /** Opts in from the limit card, or swaps models in the bridge popover. */
    neverStop: neverStopSwitchInputSchema.optional(),
  })
  .refine(
    ({ idleSessionOnly, providerId, model, resend }) =>
      !idleSessionOnly ||
      (!!providerId && typeof model === "string" && !resend),
    "An idle-session model pick needs a harness and model and cannot resend.",
  )
  .refine(
    ({ providerId, model }) =>
      providerId === undefined || typeof model === "string",
    "providerId needs a model",
  )
  .refine(
    ({ resend, providerId }) => !resend || providerId !== undefined,
    "resend needs a providerId",
  )
  .refine(
    ({ idleSessionOnly, resend, neverStop, ...changes }) =>
      Object.values(changes).some((value) => value !== undefined),
    "At least one field must be provided",
  );
export type UpdateThreadRequest = z.infer<typeof updateThreadRequestSchema>;
export type UpdateThreadResponse = ThreadResponse & {
  /** With `resend`: how the new agent's turn began. A refused start is an error. */
  resend?: "started" | "starting" | "queued";
};

export const reorderPinnedThreadRequestSchema = z.object({
  previousThreadId: nonEmptyOrNull,
  nextThreadId: nonEmptyOrNull,
});
export type ReorderPinnedThreadRequest = z.infer<
  typeof reorderPinnedThreadRequestSchema
>;

const pinThreadRequestSchema = z
  .object({
    detachFromParentId: nonEmpty.optional(),
    position: reorderPinnedThreadRequestSchema.optional(),
  })
  .default({});
export type PinThreadRequest = z.infer<typeof pinThreadRequestSchema>;
export type PinThreadResponse = ThreadResponse & { pinSortKey: string | null };

const moveThreadRequestSchema = z.object({ projectId: nonEmpty });
export type MoveThreadRequest = z.infer<typeof moveThreadRequestSchema>;
export interface MoveThreadResponse {
  thread: ThreadResponse;
  moved: boolean;
  previousPath: string | null;
}

const moveThreadToWorktreeRequestSchema = z.object({
  /** Uncommitted files to bring along, relative to the thread's folder. */
  carry: z.array(nonEmpty).max(10_000).optional(),
  self: flag.optional(),
});
export type MoveThreadToWorktreeRequest = z.infer<
  typeof moveThreadToWorktreeRequestSchema
>;
export interface MoveThreadToWorktreeResponse {
  previousPath: string;
  deferred: boolean;
}

export const panelFileSourceSchema = z.enum(["workspace", "thread-storage"]);
export type PanelFileSource = z.infer<typeof panelFileSourceSchema>;

export const threadOpenSplitSchema = z.enum([
  "right",
  "down",
  "left",
  "top",
  "replace",
]);
export type ThreadOpenSplit = z.infer<typeof threadOpenSplitSchema>;

export const threadOpenFileSchema = z
  .object({
    source: panelFileSourceSchema,
    path: z.string().min(1),
    lineNumber: z.number().int().positive().nullable(),
  })
  .strict();
export type ThreadOpenFile = z.infer<typeof threadOpenFileSchema>;

const threadOpenFileLenientSchema = z.object({
  source: panelFileSourceSchema,
  path: z.string().min(1),
  lineNumber: z.number().int().positive().nullable(),
});

export const threadOpenSignalSchema = z
  .object({
    type: z.literal("thread-open"),
    projectId: z.string().min(1),
    threadId: z.string().min(1),
    split: threadOpenSplitSchema,
    file: threadOpenFileSchema.nullable(),
  })
  .strict();
export type ThreadOpenSignal = z.infer<typeof threadOpenSignalSchema>;

export const threadOpenSignalLenientSchema = z.object({
  type: z.literal("thread-open"),
  projectId: z.string(),
  threadId: z.string(),
  split: threadOpenSplitSchema,
  file: threadOpenFileLenientSchema.nullable(),
});

export const threadOpenRequestSchema = z
  .object({
    split: threadOpenSplitSchema.optional(),
    file: threadOpenFileSchema.nullable(),
  })
  .strict();
export type ThreadOpenRequest = z.infer<typeof threadOpenRequestSchema>;

export const threadOpenResponseSchema = z.object({
  delivered: z.number().int().nonnegative(),
});
export type ThreadOpenResponse = z.infer<typeof threadOpenResponseSchema>;

/** Codex `/goal`: pause or resume the durable goal, or replace its objective. */
export const threadGoalSetRequestSchema = z
  .strictObject({
    status: z.enum(["active", "paused"]).optional(),
    objective: trimmed.max(4000).optional(),
  })
  .refine(
    (goal) => goal.status !== undefined || goal.objective !== undefined,
    "Set a status or an objective",
  );
export const threadPaneActionSchema = z.enum([
  "maximize",
  "restore",
  "toggle",
  "spotlight",
  "clear-spotlight",
]);
export type ThreadPaneAction = z.infer<typeof threadPaneActionSchema>;

export type ThreadPaneActionResponse = { delivered: number };

export const threadPaneActionSignalSchema = z.strictObject({
  type: z.literal("thread-pane-action"),
  projectId: nonEmpty,
  threadId: nonEmpty,
  action: threadPaneActionSchema,
});
export type ThreadPaneActionSignal = z.infer<
  typeof threadPaneActionSignalSchema
>;
export const threadPaneActionSignalLenientSchema = z.object({
  ...threadPaneActionSignalSchema.shape,
  projectId: text,
  threadId: text,
});

export const threadArchiveAllResponseSchema = z.object({
  ok,
  archivedThreadIds: z.array(nonEmpty),
  keptLiveThreadIds: z.array(nonEmpty).optional(),
});
export type ThreadArchiveAllResponse = z.infer<
  typeof threadArchiveAllResponseSchema
>;

const threadListQuerySchema = z.object({
  status: threadStatusSchema.optional(),
  providerId: optionalText,
  executionTarget,
  pinned: queryFlag,
  /** Newest first; `id` pages with `beforeId`. Omitted: project, pinned, created. */
  sort: z.enum(["updated", "created", "id"]).optional(),
  projectId: optionalText,
  environmentId: optionalText,
  parentThreadId: optionalText,
  sourceThreadId: optionalText,
  archived: queryFlag,
  sectionId: optionalText,
  unsectioned: queryFlag,
  hasParent: queryFlag,
  originKind: threadOriginKindSchema.optional(),
  originPluginId: optionalText,
  includeHidden: queryFlag,
  includeMentionableHidden: queryFlag,
  limit: queryNumber,
  offset: queryNumber,
  /** With `sort=id`: only IDs that sort before this one (#4656). */
  beforeId: optionalText,
});
export type ThreadListQuery = z.infer<typeof threadListQuerySchema>;

export const threadCountGroupBySchema = z.enum(["host", "provider", "project"]);
export type ThreadCountGroupBy = z.infer<typeof threadCountGroupBySchema>;

const threadCountQuerySchema = z.object({
  status: threadStatusSchema.optional(),
  hostId: optionalText,
  providerId: optionalText,
  projectId: optionalText,
  /** A thread's ID, "none" (root threads only) or "any" (child threads only). */
  parentThreadId: optionalText,
  groupBy: threadCountGroupBySchema.optional(),
  includeArchived: queryFlag,
  /** Wins over `includeArchived`. */
  archivedOnly: queryFlag,
  includeHidden: queryFlag,
  /** Also count mentionable hidden root threads (Director). */
  includeMentionableHidden: queryFlag,
});
export type ThreadCountQuery = z.infer<typeof threadCountQuerySchema>;

export const threadCountResponseSchema = z.object({
  total: count,
  /** Only with `groupBy`. Threads without a host yet count under the key null. */
  groups: z.array(z.object({ key: text.nullable(), count })).optional(),
});
export type ThreadCountResponse = z.infer<typeof threadCountResponseSchema>;

/** Finds a spawn whose answer was lost, without spawning again (#3556). */
const threadRequestLookupQuerySchema = z.object({
  projectId: nonEmpty,
  requestId,
});
export type ThreadRequestLookupQuery = z.infer<
  typeof threadRequestLookupQuerySchema
>;
export type ThreadRequestLookupResponse = {
  /**
   * `creating`: still runs, `threadId` once its row exists. `deleted`: a spawn
   * with this request is refused. `none`: nothing in this project has it.
   */
  state: "created" | "creating" | "deleted" | "none";
  threadId: string | null;
  thread: ThreadResponse | null;
};

/**
 * The threads that hold a slot on a machine now, hidden ones too. Exact only
 * inside the `message.dispatch` hook. Elsewhere it races with new dispatches.
 */
export const threadRunningResponseSchema = z.array(
  z.object({ id: text, hostId: text.nullable() }),
);
export type ThreadRunningResponse = z.infer<typeof threadRunningResponseSchema>;

const threadSearchQuerySchema = z.object({
  query: text.trim().min(2),
  /** Applied after `projectId` and `hasParent`. */
  limitPerGroup: queryNumber,
  projectId: optionalText,
  /** "true": child threads only. "false": root threads only. */
  hasParent: queryFlag,
});
export type ThreadSearchQuery = z.infer<typeof threadSearchQuerySchema>;

export const timelinePaginationCursorSchema = z.strictObject({
  anchorSeq: positive,
  anchorId: nonEmpty,
});
export type TimelinePaginationCursor = z.infer<
  typeof timelinePaginationCursorSchema
>;

export const timelinePageMetadataSchema = z.strictObject({
  kind: z.enum(["latest", "older"]),
  segmentLimit: positive,
  returnedSegmentCount: count,
  hasOlderRows: flag,
  olderCursor: timelinePaginationCursorSchema.nullable(),
  historySnapshot: text.optional(),
  olderRowsSourceSeqEnd: count.nullable().optional(),
  contentPage: z
    .object({ anchorSeq: positive, start: count, end: count, total: count })
    .optional(),
});

export const threadTimelineQuerySchema = z
  .object({
    includeNestedRows: queryFlag,
    segmentLimit: queryNumber,
    beforeAnchorSeq: text.regex(/^[1-9]\d*$/).optional(),
    beforeAnchorId: optionalText,
    summaryOnly: queryFlag,
    afterSequence: queryNumber,
  })
  .superRefine((query, context) => {
    const missing = (["beforeAnchorSeq", "beforeAnchorId"] as const).filter(
      (field) => query[field] === undefined,
    );
    if (missing.length !== 1) return;
    context.addIssue({
      code: "custom",
      path: missing,
      message: "beforeAnchorSeq and beforeAnchorId must be provided together",
    });
  });
export type ThreadTimelineQuery = z.infer<typeof threadTimelineQuerySchema>;

const timelineTurnSummaryDetailsQuerySchema = z.object({
  beforeCursor: optionalText,
  turnId: nonEmpty,
  sourceSeqStart: digits,
  sourceSeqEnd: digits,
});
export type TimelineTurnSummaryDetailsQuery = z.infer<
  typeof timelineTurnSummaryDetailsQuerySchema
>;

const threadEventsQuerySchema = z.object({
  afterSeq: queryNumber,
  beforeSeq: queryNumber,
  limit: digits
    .refine(
      (limit) => Number(limit) <= THREAD_EVENT_LIST_PAGE_SIZE,
      `Thread event limit cannot exceed ${THREAD_EVENT_LIST_PAGE_SIZE}`,
    )
    .optional(),
  order: z.enum(["asc", "desc"]).optional(),
  types: text
    .refine(isListOf(threadEventTypeValues), "Invalid thread event types")
    .optional(),
  itemKinds: text
    .refine(
      isListOf(threadEventItemTypeValues),
      "Invalid thread event item kinds",
    )
    .optional(),
  compact: queryFlag,
});
export type ThreadEventsQuery = z.infer<typeof threadEventsQuerySchema>;

const threadEventWaitQuerySchema = z.object({
  type: nonEmpty,
  afterSeq: queryNumber,
  waitMs: queryNumber,
});
export type ThreadEventWaitQuery = z.infer<typeof threadEventWaitQuerySchema>;

export const threadStorageFilesQuerySchema = z.object({
  query: nonEmpty.max(FILE_LIST_QUERY_MAX_LENGTH).optional(),
  limit: queryNumber,
});
export type ThreadStorageFilesQuery = z.infer<
  typeof threadStorageFilesQuerySchema
>;

const threadStoragePathsQuerySchema = threadStorageFilesQuerySchema.extend({
  includeFiles: pathListIncludeQueryValueSchema,
  includeDirectories: pathListIncludeQueryValueSchema,
});
export type ThreadStoragePathsQuery = z.infer<
  typeof threadStoragePathsQuerySchema
>;

const threadStorageContentQuerySchema = z.object({ path: nonEmpty });
export const threadHostFileContentQuerySchema = threadStorageContentQuerySchema;
export const threadStorageLocationResponseSchema = z.strictObject({
  hostId: nonEmpty,
  storageRootPath: nonEmpty,
});
export type ThreadStorageLocationResponse = z.infer<
  typeof threadStorageLocationResponseSchema
>;

type StorageRoot = { storageRootPath: string };
export type ThreadStorageFileListResponse = WorkspaceFileListResponse &
  StorageRoot;
export type ThreadStoragePathListResponse = WorkspacePathListResponse &
  StorageRoot;

export const timelineTurnSummaryDetailsResponseSchema = z.object({
  olderCursor: text.nullable().optional(),
  historySnapshot: text.optional(),
  rows: z.array(timelineRowSchema),
});
export type TimelineTurnSummaryDetailsResponse = z.infer<
  typeof timelineTurnSummaryDetailsResponseSchema
>;

export const threadTimelineResponseSchema = z.object({
  rows: z.array(timelineRowSchema),
  contextBoundarySeq: count.nullable(),
  completedTurnDisplay: completedTurnDisplaySchema,
  activePromptMode: threadTimelineActivePromptModeSchema.nullable(),
  activeThinking: activeThinkingSchema.nullable(),
  activeWorkflows: z.array(timelineWorkflowWorkRowSchema),
  activeBackgroundCommands: z.array(timelineWorkflowWorkRowSchema),
  pendingTodos: threadTimelinePendingTodosSchema.nullable(),
  goal: threadTimelineGoalSchema.nullable(),
  modelFallback: threadTimelineModelFallbackSchema.nullable(),
  contextWindowUsage: threadContextWindowUsageSchema.optional(),
  timelinePage: timelinePageMetadataSchema,
  maxSeq: count,
  delta: timelineDeltaSchema.optional(),
});
export type ThreadTimelineResponse = z.infer<
  typeof threadTimelineResponseSchema
>;

export const threadConversationOutlineItemSchema = z.strictObject({
  id: nonEmpty,
  role: z.enum(["user", "assistant"]),
  preview: text,
  attachmentSummary: z
    .strictObject({ imageCount: count, fileCount: count })
    .nullable(),
});
export type ThreadConversationOutlineItem = z.infer<
  typeof threadConversationOutlineItemSchema
>;
export type ThreadConversationOutlineAttachmentSummary = NonNullable<
  ThreadConversationOutlineItem["attachmentSummary"]
>;

export const threadConversationOutlineResponseSchema = z.strictObject({
  items: z.array(threadConversationOutlineItemSchema),
  maxSeq: count,
  senderTitles: z.record(text, text).optional(),
});
export type ThreadConversationOutlineResponse = z.infer<
  typeof threadConversationOutlineResponseSchema
>;

export const threadRoutes = {
  list: get("/threads", {
    query: threadListQuerySchema.optional(),
  }).reply<ThreadListResponse>(),
  count: get("/threads/count", {
    query: threadCountQuerySchema.optional(),
  }).reply<ThreadCountResponse>(),
  running: get("/threads/running").reply<ThreadRunningResponse>(),
  byRequestId: get("/threads/by-request-id", {
    query: threadRequestLookupQuerySchema,
  }).reply<ThreadRequestLookupResponse>(),
  search: get("/threads/search", {
    query: threadSearchQuerySchema,
  }).reply<ThreadSearchResponse>(),
  resolveMentions: post("/threads/resolve-mentions", {
    json: resolveThreadMentionsRequestSchema,
  }).reply<ResolveThreadMentionsResponse>(),
  create: post("/threads", { json: createThreadRequestSchema }).reply<
    ThreadResponse,
    201
  >(),
  fork: post("/threads/fork", { json: forkThreadRequestSchema }).reply<
    ThreadResponse,
    201
  >(),
  get: get("/threads/:id", { query: threadGetQuerySchema.optional() }).reply<
    ThreadResponse | ThreadWithIncludesResponse
  >(),
  update: patch("/threads/:id", {
    json: updateThreadRequestSchema,
  }).reply<UpdateThreadResponse>(),
  pluginMetadata: {
    get: get("/threads/:id/plugin-metadata", {
      query: threadPluginMetadataQuerySchema,
    }).reply<ThreadPluginMetadataResponse>(),
    update: patch("/threads/:id/plugin-metadata", {
      json: updateThreadPluginMetadataRequestSchema,
    }).reply<ThreadPluginMetadataResponse>(),
  },
  delete: del("/threads/:id", { json: deleteThreadRequestSchema }).reply<{
    ok: true;
  }>(),
  childSummary: get(
    "/threads/:id/child-summary",
  ).reply<ThreadChildSummaryResponse>(),
  send: post("/threads/:id/send", {
    json: sendMessageRequestSchema,
  }).reply<SendMessageResponse>(),
  editMessage: post("/threads/:id/edit-message", {
    json: editMessageRequestSchema,
  }).reply<EditMessageResponse>(),
  retry: post("/threads/:id/retry", {
    json: retryTurnRequestSchema,
  }).reply<RetryTurnResponse>(),
  queuedMessages: get(
    "/threads/:id/queued-messages",
  ).reply<ThreadQueuedMessageListResponse>(),
  createQueuedMessage: post("/threads/:id/queued-messages", {
    json: createQueuedMessageRequestSchema,
  }).reply<ThreadQueuedMessage, 201>(),
  updateQueuedMessage: patch("/threads/:id/queued-messages/:queuedMessageId", {
    json: updateQueuedMessageRequestSchema,
  }).reply<ThreadQueuedMessage>(),
  sendQueuedMessage: post(
    "/threads/:id/queued-messages/:queuedMessageId/send",
    { json: sendQueuedMessageRequestSchema },
  ).reply<SendQueuedMessageResponse>(),
  reorderQueuedMessage: patch(
    "/threads/:id/queued-messages/:queuedMessageId/order",
    { json: reorderQueuedMessageRequestSchema },
  ).reply<ThreadQueuedMessageListResponse>(),
  promptHistory: get("/threads/:id/prompt-history", {
    query: promptHistoryQuerySchema.optional(),
  }).reply<PromptHistoryResponse>(),
  deleteQueuedMessage: del(
    "/threads/:id/queued-messages/:queuedMessageId",
  ).reply<{ ok: true }>(),
  stop: post("/threads/:id/stop", {
    query: z
      .object({
        /** An idle thread's agent also ends what it left running (#607). */
        endProcesses: queryFlag,
      })
      .optional(),
  }).reply<{ ok: true; cancelledRetries: number }>(),
  compact: post("/threads/:id/compact", {
    json: z
      .object({
        /** Sent once the thread has compacted, so the agent keeps going. */
        then: trimmed.max(262_144).optional(),
      })
      .default({}),
  }).reply<{ ok: true }>(),
  clearContext: post("/threads/:id/context/clear").reply<{ ok: true }>(),
  cancelPlan: post("/threads/:id/plan/cancel").reply<{ ok: true }>(),
  clearGoal: post("/threads/:id/goal/clear").reply<{ ok: true }>(),
  setGoal: post("/threads/:id/goal", {
    json: threadGoalSetRequestSchema,
  }).reply<{ ok: true }>(),
  open: post("/threads/:id/open", {
    json: threadOpenRequestSchema,
  }).reply<ThreadOpenResponse>(),
  paneAction: post("/threads/:id/pane-action", {
    json: z.strictObject({ action: threadPaneActionSchema }),
  }).reply<ThreadPaneActionResponse>(),
  tabs: get("/threads/:id/tabs").reply<ThreadTabsWireResponse>(),
  updateTabs: put("/threads/:id/tabs", {
    json: updateThreadTabsRequestSchema,
  }).replies<[ThreadTabsWireResponse, 200, "json"] | [ApiError, 409, "json"]>(),
  pin: post("/threads/:id/pin", {
    json: pinThreadRequestSchema,
  }).reply<PinThreadResponse>(),
  unpin: post("/threads/:id/unpin").reply<ThreadResponse>(),
  pinOrder: patch("/threads/:id/pin-order", {
    json: reorderPinnedThreadRequestSchema,
  }).reply<ThreadListResponse>(),
  move: post("/threads/:id/move", {
    json: moveThreadRequestSchema,
  }).reply<MoveThreadResponse>(),
  worktree: post("/threads/:id/worktree", {
    json: moveThreadToWorktreeRequestSchema,
  }).reply<MoveThreadToWorktreeResponse>(),
  interactions: get(
    "/threads/:id/interactions",
  ).reply<ThreadPendingInteractionsResponse>(),
  interaction: get(
    "/threads/:id/interactions/:interactionId",
  ).reply<PendingInteraction>(),
  resolveInteraction: post("/threads/:id/interactions/:interactionId/resolve", {
    json: resolvePendingInteractionRequestSchema,
  }).reply<PendingInteraction>(),
  respondToInteraction: post(
    "/threads/:id/interactions/:interactionId/respond",
    { json: z.object({ value: jsonValueSchema }) },
  ).reply<PendingInteraction>(),
  cancelInteraction: post(
    "/threads/:id/interactions/:interactionId/cancel",
  ).reply<PendingInteraction>(),
  archiveAll: post("/threads/:id/archive-all", {
    query: z.object({ includeLive: queryFlag }).optional(),
  }).reply<ThreadArchiveAllResponse>(),
  unarchive: post("/threads/:id/unarchive", {
    query: z
      .object({
        keepParent: queryFlag,
        /** Also restore the threads under it that were archived with it. */
        withChildren: queryFlag,
      })
      .optional(),
  }).reply<ThreadUnarchiveResponse>(),
  read: post("/threads/:id/read").reply<ThreadResponse>(),
  unread: post("/threads/:id/unread").reply<ThreadResponse>(),
  timeline: get("/threads/:id/timeline", {
    query: threadTimelineQuerySchema.optional(),
  }).reply<ThreadTimelineResponse>(),
  context: get("/threads/:id/context").reply<ThreadContextResponse>(),
  conversationOutline: get(
    "/threads/:id/conversation-outline",
  ).reply<ThreadConversationOutlineResponse>(),
  timelineTurnSummaryDetails: get(
    "/threads/:id/timeline/turn-summary-details",
    { query: timelineTurnSummaryDetailsQuerySchema },
  ).reply<TimelineTurnSummaryDetailsResponse>(),
  output: get("/threads/:id/output").reply<{
    output: string | null;
    outputInProgress?: true;
    partialOutput?: string;
    error?: string | null;
    interruption?: SystemThreadInterruptedEventData | null;
  }>(),
  events: get("/threads/:id/events", {
    query: threadEventsQuerySchema.optional(),
  }).reply<ThreadEventRow[]>(),
  eventWait: get("/threads/:id/events/wait", {
    query: threadEventWaitQuerySchema,
  }).reply<ThreadEventRow | null>(),
  messageForkPoint: get("/threads/:id/fork-point/:sequence").reply<{
    exact: boolean;
    sequence: number | null;
  }>(),
  defaultExecutionOptions: get(
    "/threads/:id/default-execution-options",
  ).reply<ResolvedThreadExecutionOptions | null>(),
  storageFiles: get("/threads/:id/thread-storage/files", {
    query: threadStorageFilesQuerySchema.optional(),
  }).reply<ThreadStorageFileListResponse>(),
  storageLocation: get(
    "/threads/:id/thread-storage/location",
  ).reply<ThreadStorageLocationResponse>(),
  storageFile: get("/threads/:id/thread-storage/files/:filePath{.+}").reply<
    Uint8Array,
    200,
    "binary"
  >(),
  storagePaths: get("/threads/:id/thread-storage/paths", {
    query: threadStoragePathsQuerySchema,
  }).reply<ThreadStoragePathListResponse>(),
  storageContent: get("/threads/:id/thread-storage/content", {
    query: threadStorageContentQuerySchema,
  }).reply<Uint8Array, 200, "binary">(),
  hostFileContent: get("/threads/:id/host-files/content", {
    query: threadHostFileContentQuerySchema,
  }).reply<Uint8Array, 200, "binary">(),
  hostFileMetadata: get("/threads/:id/host-files/metadata", {
    query: threadHostFileContentQuerySchema,
  }).reply<HostFileMetadataResponse>(),
  hostFilesExist: post("/threads/:id/host-files/exist", {
    json: hostPathsExistRequestSchema,
  }).reply<HostPathsExistResponse>(),
  worktreeFile: get("/threads/:id/worktree/files/:filePath{.+}").reply<
    Uint8Array,
    200,
    "binary"
  >(),
  rawFile: get("/threads/:id/files/raw", {
    query: threadStorageContentQuerySchema,
  }).reply<Uint8Array, 200, "binary">(),
};

export const queueRoutes = {
  list: get("/queued-messages", {
    query: queuedMessageListQuerySchema.optional(),
  }).reply<ThreadQueuedMessageListResponse>(),
};
