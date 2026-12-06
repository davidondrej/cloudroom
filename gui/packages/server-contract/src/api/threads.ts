import { z } from "zod";
import {
  activeThinkingSchema,
  callerExecutionInputSourceSchema,
  completedTurnDisplaySchema,
  environmentSchema,
  hostSchema,
  jsonValueSchema,
  pluginIdSchema,
  pluginMetadataSchema,
  pendingInteractionResolutionSchema,
  pendingInteractionSchema,
  permissionModeInputSchema,
  promptInputSchema,
  clientTurnRequestIdSchema,
  queuedMessageWaitHolderSchema,
  queuedMessageWaitingOnSchema,
  queuedMessageWaitReasonSchema,
  reasoningLevelSchema,
  rawThreadIdSchema,
  serviceTierSchema,
  threadOriginKindSchema,
  threadListEntrySchema,
  threadQueuedMessageSchema,
  threadSearchSourceKindSchema,
  threadStatusSchema,
  threadTimelineActivePromptModeSchema,
  threadTimelineGoalSchema,
  threadTimelineModelFallbackSchema,
  threadTimelinePendingTodosSchema,
  threadEventItemTypeValues,
  threadEventTypeValues,
  threadVisibilitySchema,
  threadWithRuntimeSchema,
} from "@cloudroom/domain";
import type {
  CallerExecutionInputSource,
  PromptInput,
} from "@cloudroom/domain";
import { THREAD_EVENT_LIST_PAGE_SIZE } from "../common.js";
import {
  timelineDeltaSchema,
  timelineRowSchema,
  timelineWorkflowWorkRowSchema,
} from "../thread-timeline.js";
import {
  createThreadEnvironmentArgsSchema,
  FILE_LIST_QUERY_MAX_LENGTH,
  isCommaSeparatedIncludeQueryValue,
  pathListIncludeQueryValueSchema,
  threadContextWindowUsageSchema,
  workspaceFileListResponseSchema,
  workspacePathListResponseSchema,
} from "./shared.js";

export const sendMessageModeSchema = z.enum([
  "queue-if-active",
  "steer-if-active",
  "auto",
  "start",
  "steer",
]);

export { threadCreateOriginSchema, type ThreadCreateOrigin } from "@cloudroom/domain";
import { threadCreateOriginSchema } from "@cloudroom/domain";

export const executionInputFieldSourceSchema = callerExecutionInputSourceSchema;
export type ExecutionInputFieldSource = CallerExecutionInputSource;

export const createExecutionInputSourcesSchema = z
  .object({
    providerId: executionInputFieldSourceSchema.optional(),
    model: executionInputFieldSourceSchema.optional(),
    serviceTier: executionInputFieldSourceSchema.optional(),
    reasoningLevel: executionInputFieldSourceSchema.optional(),
    permissionMode: executionInputFieldSourceSchema.optional(),
  })
  .strict();
export type CreateExecutionInputSources = z.infer<
  typeof createExecutionInputSourcesSchema
>;

export const existingThreadExecutionInputSourcesSchema = z
  .object({
    model: executionInputFieldSourceSchema.optional(),
    serviceTier: executionInputFieldSourceSchema.optional(),
    reasoningLevel: executionInputFieldSourceSchema.optional(),
    permissionMode: executionInputFieldSourceSchema.optional(),
  })
  .strict();
export type ExistingThreadExecutionInputSources = z.infer<
  typeof existingThreadExecutionInputSourcesSchema
>;

export const startedOnBehalfOfInitiatorSchema = z.enum(["agent", "system"]);

export const startedOnBehalfOfSchema = z.object({
  initiator: startedOnBehalfOfInitiatorSchema,
  senderThreadId: z.string().min(1),
});
export type StartedOnBehalfOf = z.infer<typeof startedOnBehalfOfSchema>;

const PROMPT_CONTENT_MESSAGE =
  "input must contain non-blank text or an attachment";

function hasPromptContent(input: readonly PromptInput[]): boolean {
  return input.some((item) => item.type !== "text" || item.text.trim() !== "");
}

export const createThreadRequestSchema = z
  .object({
    projectId: z.string().min(1),
    executionTarget: z.enum(["local", "cloud"]).optional(),
    requestId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).optional(),
    /** Cloud only: the GitHub branch the sandbox starts from. Omitted means the default branch. */
    baseBranch: z.string().regex(/^(?!-)[\w./-]{1,255}$/).optional(),
    /** Cloud only: the user picked their own VPS or Cloud (ADR 0319). Omitted lets the account's VPS setting decide. */
    cloudTarget: z.enum(["vps", "cloud"]).optional(),
    /** Cloud only: optional named Cloud environment override (ADR 20261201-163000). Omitted auto-matches by repo/org. */
    cloudEnvironmentId: z.string().regex(/^cenv_[a-z0-9]{12,32}$/).nullable().optional(),
    providerId: z.string().min(1).optional(),
    origin: threadCreateOriginSchema,
    originPluginId: z.string().min(1).optional(),
    pluginMetadata: pluginMetadataSchema.optional(),
    visibility: threadVisibilitySchema.optional(),
    title: z.string().min(1).optional(),
    input: z.array(promptInputSchema),
    model: z.string().min(1).optional(),
    serviceTier: serviceTierSchema.optional(),
    reasoningLevel: reasoningLevelSchema.optional(),
    permissionMode: permissionModeInputSchema.optional(),
    executionInputSources: createExecutionInputSourcesSchema.optional(),
    environment: createThreadEnvironmentArgsSchema,
    parentThreadId: z.string().min(1).optional(),
    pinned: z.boolean().optional(),
    sectionId: z.string().min(1).nullable().optional(),
    sourceThreadId: z.string().min(1).optional(),
    sourceSeqEnd: z.number().int().nonnegative().optional(),
    startedOnBehalfOf: startedOnBehalfOfSchema.nullable().default(null),
    /** The agent thread whose `room-cli` call made this thread, logged with a Cloud thread's first start (docs/scopes/credit-burn.md). */
    launcherThreadId: z.string().regex(/^thr_[a-z0-9]{1,40}$/).optional(),
    originKind: threadOriginKindSchema.nullable().default(null),
    /**
     * Epoch ms at which this thread's first message should dispatch. Present ⇒
     * the thread is created `pending` with no turn and no environment work,
     * and the first message is queued as a row waiting on the clock. Absent
     * ⇒ attempt the dispatch now; when nothing blocks it no queued row is ever
     * created and creation runs exactly as it did before the queue existed.
     */
    sendAt: z.number().int().nonnegative().optional(),
    pluginSubmission: z
      .object({ pluginId: pluginIdSchema, data: jsonValueSchema })
      .optional(),
  })
  .superRefine((value, ctx) => {
    if (value.origin === "plugin" && value.originPluginId === undefined) {
      ctx.addIssue({
        code: "custom",
        message: 'originPluginId is required when origin is "plugin"',
        path: ["originPluginId"],
      });
    }
    if (value.origin !== "plugin" && value.originPluginId !== undefined) {
      ctx.addIssue({
        code: "custom",
        message: 'originPluginId requires origin "plugin"',
        path: ["originPluginId"],
      });
    }
    if (value.pluginMetadata !== undefined && value.origin !== "plugin") {
      ctx.addIssue({
        code: "custom",
        message: 'pluginMetadata requires origin "plugin"',
        path: ["pluginMetadata"],
      });
    }
    if (
      value.pluginMetadata !== undefined &&
      value.originPluginId !== undefined &&
      !pluginIdSchema.safeParse(value.originPluginId).success
    ) {
      ctx.addIssue({
        code: "custom",
        message:
          "pluginMetadata requires originPluginId to be a valid plugin id",
        path: ["originPluginId"],
      });
    }
    if (value.originKind === null && !hasPromptContent(value.input)) {
      ctx.addIssue({
        code: "custom",
        message: PROMPT_CONTENT_MESSAGE,
        path: ["input"],
      });
    }
    if (value.originKind === null && value.sourceSeqEnd !== undefined) {
      ctx.addIssue({
        code: "custom",
        message: "sourceSeqEnd requires an originKind",
        path: ["sourceSeqEnd"],
      });
    }
  });
export type CreateThreadRequest = z.infer<typeof createThreadRequestSchema>;

const agentOnlyPromptInputSchema = promptInputSchema.and(
  z.object({ visibility: z.literal("agent-only") }),
);

export const forkThreadRequestSchema = z
  .object({
    sourceThreadId: z.string().min(1),
    sourceSeqEnd: z.number().int().nonnegative().optional(),
    fresh: z.literal(true).optional(),
    providerId: z.string().trim().min(1).optional(),
    model: z.string().trim().min(1).optional(),
    reasoningLevel: reasoningLevelSchema.optional(),
    input: z.array(promptInputSchema).min(1).optional(),
    agentContextSeed: z.array(agentOnlyPromptInputSchema).min(1).optional(),
    title: z.string().min(1).optional(),
    permissionMode: permissionModeInputSchema.optional(),
    visibility: threadVisibilitySchema.default("visible"),
    environment: createThreadEnvironmentArgsSchema.optional(),
    executionTarget: z.enum(["local", "cloud"]).optional(),
    origin: threadCreateOriginSchema.default("sdk"),
    originPluginId: z.string().min(1).optional(),
    pluginMetadata: pluginMetadataSchema.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      value.fresh !== true &&
      (value.providerId !== undefined ||
        value.model !== undefined ||
        value.reasoningLevel !== undefined)
    ) {
      ctx.addIssue({
        code: "custom",
        message:
          "providerId, model, and reasoningLevel require fresh: true when forking",
        path: [
          value.providerId !== undefined
            ? "providerId"
            : value.model !== undefined
              ? "model"
              : "reasoningLevel",
        ],
      });
    }
    if (value.origin === "plugin" && value.originPluginId === undefined) {
      ctx.addIssue({
        code: "custom",
        message: 'originPluginId is required when origin is "plugin"',
        path: ["originPluginId"],
      });
    }
    if (value.origin !== "plugin" && value.originPluginId !== undefined) {
      ctx.addIssue({
        code: "custom",
        message: 'originPluginId requires origin "plugin"',
        path: ["originPluginId"],
      });
    }
    if (value.pluginMetadata !== undefined && value.origin !== "plugin") {
      ctx.addIssue({
        code: "custom",
        message: 'pluginMetadata requires origin "plugin"',
        path: ["pluginMetadata"],
      });
    }
    if (
      value.pluginMetadata !== undefined &&
      value.originPluginId !== undefined &&
      !pluginIdSchema.safeParse(value.originPluginId).success
    ) {
      ctx.addIssue({
        code: "custom",
        message:
          "pluginMetadata requires originPluginId to be a valid plugin id",
        path: ["originPluginId"],
      });
    }
  });
export type ForkThreadRequest = z.infer<typeof forkThreadRequestSchema>;

const sendMessageRequestFieldsSchema = z.object({
  input: z.array(promptInputSchema).min(1),
  requestId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).optional(),
  model: z.string().optional(),
  serviceTier: serviceTierSchema.optional(),
  reasoningLevel: reasoningLevelSchema.optional(),
  permissionMode: permissionModeInputSchema.optional(),
  executionInputSources: existingThreadExecutionInputSourcesSchema.optional(),
  mode: sendMessageModeSchema,
  senderThreadId: z.string().min(1).optional(),
  /** Typed by a person in the app's message box: never held as a repeat (#264). */
  fromComposer: z.literal(true).optional(),
  pluginSubmission: z
    .object({ pluginId: pluginIdSchema, data: jsonValueSchema })
    .optional(),
  /**
   * Epoch ms at which this message should dispatch. Present ⇒ nothing is sent
   * now; the message is queued as a row waiting on the clock, and the due
   * sweep re-attempts it then. Absent ⇒ attempt the dispatch now.
   */
  sendAt: z.number().int().nonnegative().optional(),
});

export const sendMessageRequestSchema = sendMessageRequestFieldsSchema.refine(
  (value) => hasPromptContent(value.input),
  { message: PROMPT_CONTENT_MESSAGE, path: ["input"] },
);
export type SendMessageRequest = z.infer<typeof sendMessageRequestSchema>;

/**
 * How a `send` request was taken.
 *
 * Two outcomes, because there are two: the attempt cleared and dispatched, or
 * something blocked it and it queued. The four-way `sent`/`queued`/`deferred`/
 * `held` split this replaces described WHICH queueing mechanism took the
 * message, and there is only one now — so the useful half of that answer, WHY
 * it is waiting, moved onto the queued arm where it can be typed.
 */
export const sendMessageDeliverySchema = z.enum(["sent", "queued"]);
export type SendMessageDelivery = z.infer<typeof sendMessageDeliverySchema>;

/**
 * A discriminated union rather than a flat record with nullable extras: a
 * `sent` message has no queued row and no wait, and modelling those as "null
 * for now" would invite every caller to check fields that cannot exist.
 */
export const sendMessageResponseSchema = z.discriminatedUnion("delivery", [
  z.object({
    ok: z.literal(true),
    delivery: z.literal("sent"),
    /** The turn request this send created, when it created one. */
    requestId: z.string().optional(),
  }),
  z.object({
    ok: z.literal(true),
    delivery: z.literal("queued"),
    queuedMessage: threadQueuedMessageSchema,
  }),
]);
export type SendMessageResponse = z.infer<typeof sendMessageResponseSchema>;

// `sendAt` is deliberately dropped: an edit rewrites a message that has
// already been dispatched, so there is nothing left to schedule.
export const editMessageRequestSchema = sendMessageRequestFieldsSchema
  .omit({ mode: true, sendAt: true, pluginSubmission: true, fromComposer: true })
  .extend({
    operationId: z.string().min(1),
    expectedRequestSequence: z.number().int().nonnegative().optional(),
  })
  .strict();
export type EditMessageRequest = z.infer<typeof editMessageRequestSchema>;

export const editMessageResponseSchema = z
  .object({
    ok: z.literal(true),
    operationId: z.string().min(1),
    requestSequence: z.number().int().nonnegative(),
  })
  .strict();
export type EditMessageResponse = z.infer<typeof editMessageResponseSchema>;

/**
 * The reason a retry carries when the caller names none. Filled here at the
 * boundary so the queued row, its card and `bb thread queue list` all read the
 * same word whether the retry came from a plugin, the CLI or the app.
 */
export const DEFAULT_TURN_RETRY_REASON = "Retry";

export const retryTurnRequestSchema = z
  .object({
    /**
     * The failed turn to re-submit. Null means the thread's own most recent
     * turn, which is the one whose failure put it in `error` — the only turn a
     * caller who did not watch the failure happen can mean.
     */
    turnRequestId: clientTurnRequestIdSchema.nullable().default(null),
    /**
     * Epoch ms to retry at. Null attempts the retry now (it may still queue
     * behind a busy thread or a plugin wait, like any other dispatch); a future
     * instant queues the row on the clock, which is what a rate-limit window
     * wants.
     */
    sendAt: z.number().int().nonnegative().nullable().default(null),
    /** Why the turn is being retried, shown verbatim on the queued row. */
    reason: queuedMessageWaitReasonSchema.default(DEFAULT_TURN_RETRY_REASON),
    /** The retry continues on another account of the same agent; the plan-limit row then says so in one line. */
    accountSwitch: z
      .object({
        provider: z.string().min(1),
        from: z.string().min(1),
        to: z.string().min(1),
      })
      .strict()
      .optional(),
    /** Run it in a new session of the same agent that gets the conversation so far, for one the agent can't reopen (#335). */
    freshSession: z.literal(true).optional(),
  })
  .strict();
export type RetryTurnRequest = z.infer<typeof retryTurnRequestSchema>;

/**
 * What a retry did, mirroring `sendMessageResponseSchema`: a retry is a
 * dispatch of a turn that already exists, so it is delivered or queued on
 * exactly the same terms as a send. The two retry-specific facts ride along,
 * because a caller that let the server pick the turn has no other way to learn
 * which one it picked.
 */
export const retryTurnResponseSchema = z.discriminatedUnion("delivery", [
  z.object({
    ok: z.literal(true),
    delivery: z.literal("sent"),
    /** The ORIGINAL request of the retry chain, which the retry re-submits. */
    turnRequestId: clientTurnRequestIdSchema,
    /** Which attempt this retry is: 2 is the first retry. */
    attempt: z.number().int().min(2),
  }),
  z.object({
    ok: z.literal(true),
    delivery: z.literal("queued"),
    turnRequestId: clientTurnRequestIdSchema,
    attempt: z.number().int().min(2),
    /** The row now carrying the retry; addressable for send-now or cancel. */
    queuedMessageId: z.string().min(1),
    waitingOn: queuedMessageWaitingOnSchema,
    sendAt: z.number().int().nonnegative().nullable(),
  }),
]);
export type RetryTurnResponse = z.infer<typeof retryTurnResponseSchema>;

export const sendQueuedMessageModeSchema = z.enum(["auto", "steer"]);
export type SendQueuedMessageMode = z.infer<typeof sendQueuedMessageModeSchema>;

export const createQueuedMessageRequestSchema = z.object({
  input: z.array(promptInputSchema).min(1),
  model: z.string().optional(),
  serviceTier: serviceTierSchema.optional(),
  reasoningLevel: reasoningLevelSchema.optional(),
  permissionMode: permissionModeInputSchema.optional(),
  executionInputSources: existingThreadExecutionInputSourcesSchema.optional(),
  senderThreadId: z.string().min(1).optional(),
  hardQueue: z.boolean().optional(),
  /** Typed by a person in the app's message box: never held as a repeat (#264). */
  fromComposer: z.literal(true).optional(),
});
export type CreateQueuedMessageRequest = z.infer<
  typeof createQueuedMessageRequestSchema
>;

export const updateQueuedMessageRequestSchema = z.object({
  expectedUpdatedAt: z.number().int().nonnegative(),
  input: z.array(promptInputSchema).min(1),
});
export type UpdateQueuedMessageRequest = z.infer<
  typeof updateQueuedMessageRequestSchema
>;

export const sendQueuedMessageRequestSchema = z.object({
  mode: sendQueuedMessageModeSchema,
});
export type SendQueuedMessageRequest = z.infer<
  typeof sendQueuedMessageRequestSchema
>;

export const reorderQueuedMessageRequestSchema = z.object({
  previousQueuedMessageId: z.string().min(1).nullable(),
  nextQueuedMessageId: z.string().min(1).nullable(),
});
export type ReorderQueuedMessageRequest = z.infer<
  typeof reorderQueuedMessageRequestSchema
>;

export const sendQueuedMessageResponseSchema = sendMessageResponseSchema;
export type SendQueuedMessageResponse = z.infer<
  typeof sendQueuedMessageResponseSchema
>;

export const threadListResponseSchema = z.array(threadListEntrySchema);
export type ThreadListResponse = z.infer<typeof threadListResponseSchema>;

export const THREAD_MENTION_RESOLVE_MAX_IDS = 32;

export const resolveThreadMentionsRequestSchema = z
  .object({
    threadIds: z.array(rawThreadIdSchema).max(THREAD_MENTION_RESOLVE_MAX_IDS),
  })
  .strict();
export type ResolveThreadMentionsRequest = z.infer<
  typeof resolveThreadMentionsRequestSchema
>;

export const threadMentionResolutionSchema = z
  .object({
    threadId: rawThreadIdSchema,
    projectId: z.string().min(1),
    label: z.string().min(1),
  })
  .strict();

export const resolveThreadMentionsResponseSchema = z.array(
  threadMentionResolutionSchema,
);
export type ResolveThreadMentionsResponse = z.infer<
  typeof resolveThreadMentionsResponseSchema
>;

export const threadSearchHighlightRangeSchema = z
  .object({
    start: z.number().int().nonnegative(),
    end: z.number().int().positive(),
  })
  .strict()
  .refine((range) => range.end > range.start, {
    message: "highlight range end must be greater than start",
  });

export const threadSearchMatchSchema = z
  .object({
    sourceKind: threadSearchSourceKindSchema,
    text: z.string(),
    highlightRanges: z.array(threadSearchHighlightRangeSchema),
    sourceSeq: z.number().int().nonnegative().nullable(),
  })
  .strict();
export type ThreadSearchMatch = z.infer<typeof threadSearchMatchSchema>;

export const threadSearchResultSchema = z
  .object({
    thread: threadListEntrySchema,
    matches: z.array(threadSearchMatchSchema),
  })
  .strict();

export const threadSearchResultGroupSchema = z
  .object({
    total: z.number().int().nonnegative(),
    results: z.array(threadSearchResultSchema),
  })
  .strict();

export const threadSearchResponseSchema = z
  .object({
    active: threadSearchResultGroupSchema,
    archived: threadSearchResultGroupSchema,
  })
  .strict();
export type ThreadSearchResponse = z.infer<typeof threadSearchResponseSchema>;

export const threadResponseSchema = threadWithRuntimeSchema.extend({
  activeBackgroundAgentCount: z.number().int().nonnegative(),
  // Background commands and workflows still running; an idle Claude thread
  // wakes itself when they finish, so its turn's text isn't final (#1371).
  activeBackgroundCommandCount: z.number().int().nonnegative().optional(),
  activeWorkflowCount: z.number().int().nonnegative().optional(),
  canSpawnChild: z.boolean(),
  // How many messages are waiting on this thread's queue right now — waiting on
  // the clock, on the running turn, on provisioning, on an interaction, or on
  // a plugin. The count alone drives the pending-region and thread-row badges;
  // `GET /threads/:id/queued-messages` supplies the reasons once a surface
  // actually renders them.
  queuedMessageCount: z.number().int().nonnegative(),
  // Queued messages a drain has claimed but not yet sent; only GET /threads/:id
  // sets it, so `thread wait` can tell a turn's end from its follow-up (#1111).
  dispatchingMessageCount: z.number().int().nonnegative().optional(),
  // A Cloud thread's sandbox has slept since then, as this computer first saw it (#237). Thread cleanup archives Cloud
  // threads only after a day of it: another computer may be using one.
  asleepSince: z.string().optional(),
  // Set only on a new Cloud thread's create (spawn) response: where it runs, a Cloudroom sandbox of its own or a VM such
  // as the user's own Core server, which every Cloud thread shares and which has no virtual desktop (#3106).
  cloudDestination: z.enum(["sandbox", "vm"]).optional(),
});
export type ThreadResponse = z.infer<typeof threadResponseSchema>;

export const threadIncludeOptionSchema = z.enum(["environment", "host"]);
export type ThreadIncludeOption = z.infer<typeof threadIncludeOptionSchema>;

export const threadGetQuerySchema = z.object({
  include: z
    .string()
    .min(1)
    .refine(
      (value) =>
        isCommaSeparatedIncludeQueryValue({
          allowedValues: threadIncludeOptionSchema.options,
          value,
        }),
      { message: "Invalid include" },
    )
    .optional(),
});
export type ThreadGetQuery = z.infer<typeof threadGetQuerySchema>;

export type ThreadPluginMetadataResponse = z.infer<typeof pluginMetadataSchema>;
export const threadPluginMetadataQuerySchema = z
  .object({ pluginId: pluginIdSchema })
  .strict();
export type ThreadPluginMetadataQuery = z.infer<
  typeof threadPluginMetadataQuerySchema
>;
export const updateThreadPluginMetadataRequestSchema = z
  .object({
    pluginId: pluginIdSchema,
    set: pluginMetadataSchema.optional(),
    remove: z.array(z.string()).optional(),
  })
  .strict()
  .superRefine(({ set, remove }, ctx) => {
    if (remove && new Set(remove).size !== remove.length) {
      ctx.addIssue({
        code: "custom",
        message: "remove contains duplicate keys",
        path: ["remove"],
      });
    }
    if (set && remove?.some((key) => Object.hasOwn(set, key))) {
      ctx.addIssue({
        code: "custom",
        message: "set and remove overlap",
        path: ["remove"],
      });
    }
  });
export type UpdateThreadPluginMetadataRequest = z.infer<
  typeof updateThreadPluginMetadataRequestSchema
>;

export const threadWithIncludesResponseSchema = threadResponseSchema.extend({
  environment: environmentSchema.nullable().optional(),
  host: hostSchema.nullable().optional(),
});
export type ThreadWithIncludesResponse = z.infer<
  typeof threadWithIncludesResponseSchema
>;

export const threadPendingInteractionsResponseSchema = z.array(
  pendingInteractionSchema,
);
export type ThreadPendingInteractionsResponse = z.infer<
  typeof threadPendingInteractionsResponseSchema
>;

export const resolvePendingInteractionRequestSchema =
  pendingInteractionResolutionSchema;
export type ResolvePendingInteractionRequest = z.infer<
  typeof resolvePendingInteractionRequestSchema
>;

export const respondPluginInteractionRequestSchema = z.object({
  value: jsonValueSchema,
});
export type RespondPluginInteractionRequest = z.infer<
  typeof respondPluginInteractionRequestSchema
>;

/**
 * Filters for the cross-thread queue list — the replacement for the hold
 * list, and cross-thread for the same reason it was: "what is queued right
 * now" is a whole-workspace question (`bb thread queue list` with no thread, a
 * limiter plugin's own bookkeeping, a router recovering its rows after a
 * restart) that no single thread's list can answer.
 *
 * `waitHolder` is the indexed one. It answers "every row this plugin is
 * holding", which is exactly what a plugin needs on restart and what the
 * orphan sweep needs per uninstalled plugin.
 */
export const queuedMessageListQuerySchema = z.object({
  threadId: z.string().min(1).optional(),
  waitHolder: queuedMessageWaitHolderSchema.optional(),
});
export type QueuedMessageListQuery = z.infer<
  typeof queuedMessageListQuerySchema
>;

export const threadQueuedMessageListResponseSchema = z.array(
  threadQueuedMessageSchema,
);
export type ThreadQueuedMessageListResponse = z.infer<
  typeof threadQueuedMessageListResponseSchema
>;

export const threadChildSummaryResponseSchema = z.object({
  nonDeletedChildCount: z.number().int().nonnegative(),
  runningThreadCount: z.number().int().nonnegative(),
});
export type ThreadChildSummaryResponse = z.infer<
  typeof threadChildSummaryResponseSchema
>;

export const threadUnarchiveQuerySchema = z.object({
  keepParent: z.enum(["true", "false"]).optional(),
  /** Also restore the threads under it that were archived with it, still under it. */
  withChildren: z.enum(["true", "false"]).optional(),
});
export type ThreadUnarchiveQuery = z.infer<typeof threadUnarchiveQuerySchema>;

export const threadUnarchiveResponseSchema = z.object({
  ok: z.literal(true),
  /** The thread itself first, then any threads restored with it. */
  unarchivedThreadIds: z.array(z.string()),
});
export type ThreadUnarchiveResponse = z.infer<
  typeof threadUnarchiveResponseSchema
>;

export const deleteThreadRequestSchema = z.object({
  childThreadsConfirmed: z.boolean(),
});
export type DeleteThreadRequest = z.infer<typeof deleteThreadRequestSchema>;

export const updateThreadRequestSchema = z
  .object({
    title: z.string().min(1).nullable(),
    sectionId: z.string().min(1).nullable(),
    parentThreadId: z.string().min(1).nullable(),
    /** Another harness for this thread (ADR 0211); needs `model`. */
    providerId: z.string().min(1),
    model: z.string().min(1).nullable(),
    /** Model shortcut: the named harness must still own this stopped session. */
    idleSessionOnly: z.literal(true),
    reasoningLevel: reasoningLevelSchema.nullable(),
    visibility: threadVisibilitySchema,
    /** After a harness switch, the new agent continues the conversation right away. */
    resend: z.boolean(),
  })
  .partial()
  .refine(
    (value) => !value.idleSessionOnly || (value.providerId && typeof value.model === "string" && !value.resend),
    "An idle-session model pick needs a harness and model and cannot resend.",
  )
  .refine(
    (value) => value.providerId === undefined || typeof value.model === "string",
    "providerId needs a model",
  )
  .refine(
    (value) => value.resend !== true || value.providerId !== undefined,
    "resend needs a providerId",
  )
  .refine(
    (value) =>
      value.title !== undefined ||
      value.sectionId !== undefined ||
      value.parentThreadId !== undefined ||
      value.providerId !== undefined ||
      value.model !== undefined ||
      value.reasoningLevel !== undefined ||
      value.visibility !== undefined,
    "At least one field must be provided",
  );
export type UpdateThreadRequest = z.infer<typeof updateThreadRequestSchema>;
/** With `resend`: the new agent's turn started, is still starting, or waits in the queue. A refused start is an error. */
export type UpdateThreadResponse = ThreadResponse & {
  resend?: "started" | "starting" | "queued";
};

export const reorderPinnedThreadRequestSchema = z.object({
  previousThreadId: z.string().min(1).nullable(),
  nextThreadId: z.string().min(1).nullable(),
});
export type ReorderPinnedThreadRequest = z.infer<
  typeof reorderPinnedThreadRequestSchema
>;

export const moveThreadRequestSchema = z.object({
  projectId: z.string().min(1),
});
export type MoveThreadRequest = z.infer<typeof moveThreadRequestSchema>;

export interface MoveThreadResponse {
  thread: ThreadResponse;
  moved: boolean;
  previousPath: string | null;
}

/** `room-cli thread worktree`: the uncommitted files to bring along, relative to the thread's folder. */
export const moveThreadToWorktreeRequestSchema = z.object({
  carry: z.array(z.string().min(1)).max(10_000).optional(),
  self: z.boolean().optional(),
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

/** Pause or resume the durable Goal, or replace its objective (Codex `/goal`). */
export const threadGoalSetRequestSchema = z
  .object({
    status: z.enum(["active", "paused"]).optional(),
    objective: z.string().trim().min(1).max(4000).optional(),
  })
  .strict()
  .refine((goal) => goal.status !== undefined || goal.objective !== undefined, {
    message: "Set a status or an objective",
  });
export type ThreadGoalSetRequest = z.infer<typeof threadGoalSetRequestSchema>;

export const threadOpenResponseSchema = z.object({
  delivered: z.number().int().nonnegative(),
});
export type ThreadOpenResponse = z.infer<typeof threadOpenResponseSchema>;

export const threadPaneActionSchema = z.enum([
  "maximize",
  "restore",
  "toggle",
  "spotlight",
  "clear-spotlight",
]);
export type ThreadPaneAction = z.infer<typeof threadPaneActionSchema>;

export const threadPaneActionRequestSchema = z
  .object({ action: threadPaneActionSchema })
  .strict();
export type ThreadPaneActionRequest = z.infer<
  typeof threadPaneActionRequestSchema
>;

export const threadPaneActionSignalSchema = z
  .object({
    type: z.literal("thread-pane-action"),
    projectId: z.string().min(1),
    threadId: z.string().min(1),
    action: threadPaneActionSchema,
  })
  .strict();
export type ThreadPaneActionSignal = z.infer<
  typeof threadPaneActionSignalSchema
>;

export const threadPaneActionSignalLenientSchema = z.object({
  type: z.literal("thread-pane-action"),
  projectId: z.string(),
  threadId: z.string(),
  action: threadPaneActionSchema,
});

export const threadPaneActionResponseSchema = z.object({
  delivered: z.number().int().nonnegative(),
});
export type ThreadPaneActionResponse = z.infer<
  typeof threadPaneActionResponseSchema
>;

/** `room-cli thread compact`: a busy thread compacts once its turn ends; `then` is sent next, so the agent keeps going. */
export const threadCompactRequestSchema = z
  .object({ then: z.string().trim().min(1).max(262_144).optional() })
  .default({});
export type ThreadCompactRequest = z.infer<typeof threadCompactRequestSchema>;

/** `room-cli thread stop`: an idle thread's agent also ends what it left running (#607). */
export const threadStopQuerySchema = z.object({
  endProcesses: z.enum(["true", "false"]).optional(),
});
export type ThreadStopQuery = z.infer<typeof threadStopQuerySchema>;

export const threadArchiveAllQuerySchema = z.object({
  includeLive: z.enum(["true", "false"]).optional(),
});
export type ThreadArchiveAllQuery = z.infer<typeof threadArchiveAllQuerySchema>;

export const threadArchiveAllResponseSchema = z.object({
  ok: z.literal(true),
  archivedThreadIds: z.array(z.string().min(1)),
  keptLiveThreadIds: z.array(z.string().min(1)).optional(),
});
export type ThreadArchiveAllResponse = z.infer<
  typeof threadArchiveAllResponseSchema
>;

/** Newest first, by last update or by creation. Omitted keeps the app's order: project, pinned, created. */
export const threadListSortSchema = z.enum(["updated", "created"]);
export type ThreadListSort = z.infer<typeof threadListSortSchema>;

export const threadListQuerySchema = z.object({
  status: threadStatusSchema.optional(),
  providerId: z.string().min(1).optional(),
  executionTarget: z.enum(["local", "cloud"]).optional(),
  pinned: z.enum(["true", "false"]).optional(),
  sort: threadListSortSchema.optional(),
  projectId: z.string().min(1).optional(),
  environmentId: z.string().min(1).optional(),
  parentThreadId: z.string().min(1).optional(),
  sourceThreadId: z.string().min(1).optional(),
  archived: z.enum(["true", "false"]).optional(),
  sectionId: z.string().min(1).optional(),
  unsectioned: z.enum(["true", "false"]).optional(),
  hasParent: z.enum(["true", "false"]).optional(),
  originKind: threadOriginKindSchema.optional(),
  originPluginId: z.string().min(1).optional(),
  includeHidden: z.enum(["true", "false"]).optional(),
  includeMentionableHidden: z.enum(["true", "false"]).optional(),
  limit: z.string().regex(/^\d+$/).optional(),
  offset: z.string().regex(/^\d+$/).optional(),
});
export type ThreadListQuery = z.infer<typeof threadListQuerySchema>;

/**
 * Grouping for `GET /threads/count`. Omitted, the route answers one total.
 * `host` groups by the host the thread's environment lives on; a thread with
 * no environment yet counts under the `null` key.
 */
export const threadCountGroupBySchema = z.enum(["host", "provider", "project"]);
export type ThreadCountGroupBy = z.infer<typeof threadCountGroupBySchema>;

/**
 * Filters for `GET /threads/count`. Every value is a string because this is a
 * query string; the route parses them once at the boundary.
 *
 * `parentThreadId` is deliberately unambiguous: omitted means "do not filter on
 * parentage", the literal `"none"` means root threads only
 * (`parent_thread_id IS NULL`), the literal `"any"` means child threads only,
 * and any other value is that parent's id. An empty string would have been
 * ambiguous with an omitted parameter, and a thread id can never be `"none"`
 * or `"any"` (ids are prefixed `thr_`).
 */
export const THREAD_COUNT_ROOT_PARENT = "none";
export const THREAD_COUNT_ANY_PARENT = "any";

export const threadCountQuerySchema = z.object({
  status: threadStatusSchema.optional(),
  hostId: z.string().min(1).optional(),
  providerId: z.string().min(1).optional(),
  projectId: z.string().min(1).optional(),
  parentThreadId: z.string().min(1).optional(),
  groupBy: threadCountGroupBySchema.optional(),
  /** Count archived threads too; omitted/false excludes them (deleted always are). */
  includeArchived: z.enum(["true", "false"]).optional(),
  /** Count archived threads only; wins over `includeArchived`. */
  archivedOnly: z.enum(["true", "false"]).optional(),
  /** Count hidden threads too; omitted/false counts visible threads only. */
  includeHidden: z.enum(["true", "false"]).optional(),
  /** Also count mentionable hidden root threads (Director) alongside visible ones. */
  includeMentionableHidden: z.enum(["true", "false"]).optional(),
});
export type ThreadCountQuery = z.infer<typeof threadCountQuerySchema>;

/**
 * `total` is always the count of every matching thread. `groups` is present
 * exactly when `groupBy` was requested — an ungrouped count has no group list,
 * rather than one anonymous group.
 */
export const threadCountResponseSchema = z.object({
  total: z.number().int().nonnegative(),
  groups: z
    .array(
      z.object({
        /** The host/provider/project id, or null for threads with none. */
        key: z.string().nullable(),
        count: z.number().int().nonnegative(),
      }),
    )
    .optional(),
});
export type ThreadCountResponse = z.infer<typeof threadCountResponseSchema>;

/** A spawn's request ID, looked up without spawning, so a caller whose spawn answer was lost can tell (#3556). */
export const threadRequestLookupQuerySchema = z.object({
  projectId: z.string().min(1),
  requestId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
});
export type ThreadRequestLookupQuery = z.infer<
  typeof threadRequestLookupQuerySchema
>;

/**
 * `created`: the request made `thread` in this project. `creating`: a create with it still runs; `threadId` once its
 * row exists. `deleted`: it made `threadId`, since deleted; a spawn with it is refused. `none`: no thread in this
 * project has it and no create with it runs.
 */
export type ThreadRequestLookupResponse = {
  state: "created" | "creating" | "deleted" | "none";
  threadId: string | null;
  thread: ThreadResponse | null;
};

/**
 * One thread currently occupying capacity — canonical status `starting` or
 * `active`. Archived and deleted threads are excluded (neither runs); hidden
 * ones are not, because a hidden thread burns a real slot on a real machine.
 *
 * The row is an id and the machine that id is occupying, and nothing else.
 * `hostId` is here because a per-host pool cannot be derived from an id
 * without a query per row; every other question a caller might ask is
 * answerable by fetching the thread it names.
 *
 * **Exact inside the `message.dispatch` hook, a snapshot everywhere else.**
 * Hook passes run one at a time under a server-wide lock, and a cleared first
 * attempt commits its `pending → starting` flip before that lock releases — so
 * the next handler in line sees the admission the previous one granted. Read
 * anywhere else (a background service, an HTTP client, a `turn.failed`
 * listener) it is an ordinary query that races with every concurrent dispatch,
 * exactly like `threads.count`.
 * See {@link threadRunningResponseSchema}'s consumers in the plugin authoring
 * guide for the one boundary case: a warm follow-up's `idle → active` flip
 * commits just after the lock, so admissions of already-live threads can be
 * momentarily invisible.
 */
export const threadRunningEntrySchema = z.object({
  id: z.string(),
  /** The machine it runs on; null while no environment has been chosen. */
  hostId: z.string().nullable(),
});

export const threadRunningResponseSchema = z.array(threadRunningEntrySchema);
export type ThreadRunningResponse = z.infer<typeof threadRunningResponseSchema>;

export const threadSearchQuerySchema = z.object({
  query: z.string().trim().min(2),
  limitPerGroup: z.string().regex(/^\d+$/).optional(),
  /** Search one project only. Applied before `limitPerGroup`, like `hasParent`. */
  projectId: z.string().min(1).optional(),
  /** "true" for child threads only, "false" for root threads only. */
  hasParent: z.enum(["true", "false"]).optional(),
});
export type ThreadSearchQuery = z.infer<typeof threadSearchQuerySchema>;

export const timelinePaginationCursorSchema = z
  .object({
    anchorSeq: z.number().int().positive(),
    anchorId: z.string().min(1),
  })
  .strict();
export type TimelinePaginationCursor = z.infer<
  typeof timelinePaginationCursorSchema
>;

export const timelinePageMetadataSchema = z
  .object({
    kind: z.enum(["latest", "older"]),
    segmentLimit: z.number().int().positive(),
    returnedSegmentCount: z.number().int().nonnegative(),
    hasOlderRows: z.boolean(),
    olderCursor: timelinePaginationCursorSchema.nullable(),
    historySnapshot: z.string().optional(),
    olderRowsSourceSeqEnd: z.number().int().nonnegative().nullable().optional(),
    contentPage: z
      .object({
        anchorSeq: z.number().int().positive(),
        start: z.number().int().nonnegative(),
        end: z.number().int().nonnegative(),
        total: z.number().int().nonnegative(),
      })
      .optional(),
  })
  .strict();

export const threadTimelineQuerySchema = z
  .object({
    includeNestedRows: z.enum(["true", "false"]),
    segmentLimit: z.string().regex(/^\d+$/),
    beforeAnchorSeq: z.string().regex(/^[1-9]\d*$/),
    beforeAnchorId: z.string().min(1),
    summaryOnly: z.enum(["true", "false"]),
    afterSequence: z.string().regex(/^\d+$/),
  })
  .partial()
  .superRefine((query, context) => {
    const hasBeforeAnchorSeq = query.beforeAnchorSeq !== undefined;
    const hasBeforeAnchorId = query.beforeAnchorId !== undefined;

    if (hasBeforeAnchorSeq === hasBeforeAnchorId) {
      return;
    }

    context.addIssue({
      code: "custom",
      message: "beforeAnchorSeq and beforeAnchorId must be provided together",
      path: hasBeforeAnchorSeq ? ["beforeAnchorId"] : ["beforeAnchorSeq"],
    });
  });
export type ThreadTimelineQuery = z.infer<typeof threadTimelineQuerySchema>;

export const timelineTurnSummaryDetailsQuerySchema = z.object({
  beforeCursor: z.string().min(1).optional(),
  turnId: z.string().min(1),
  sourceSeqStart: z.string().regex(/^\d+$/),
  sourceSeqEnd: z.string().regex(/^\d+$/),
});
export type TimelineTurnSummaryDetailsQuery = z.infer<
  typeof timelineTurnSummaryDetailsQuerySchema
>;

export const threadEventsQuerySchema = z
  .object({
    afterSeq: z.string().regex(/^\d+$/),
    beforeSeq: z.string().regex(/^\d+$/),
    limit: z
      .string()
      .regex(/^\d+$/)
      .refine(
        (value) => Number(value) <= THREAD_EVENT_LIST_PAGE_SIZE,
        `Thread event limit cannot exceed ${THREAD_EVENT_LIST_PAGE_SIZE}`,
      ),
    order: z.enum(["asc", "desc"]),
    types: z.string().refine(
      (value) =>
        isCommaSeparatedIncludeQueryValue({
          allowedValues: threadEventTypeValues,
          value,
        }),
      "Invalid thread event types",
    ),
    itemKinds: z.string().refine(
      (value) =>
        isCommaSeparatedIncludeQueryValue({
          allowedValues: threadEventItemTypeValues,
          value,
        }),
      "Invalid thread event item kinds",
    ),
    compact: z.enum(["true", "false"]),
  })
  .partial();
export type ThreadEventsQuery = z.infer<typeof threadEventsQuerySchema>;

export const threadEventWaitQuerySchema = z.object({
  type: z.string().min(1),
  afterSeq: z.string().regex(/^\d+$/).optional(),
  waitMs: z.string().regex(/^\d+$/).optional(),
});
export type ThreadEventWaitQuery = z.infer<typeof threadEventWaitQuerySchema>;

export const threadStorageFilesQuerySchema = z
  .object({
    query: z.string().min(1).max(FILE_LIST_QUERY_MAX_LENGTH),
    limit: z.string().regex(/^\d+$/),
  })
  .partial();
export type ThreadStorageFilesQuery = z.infer<
  typeof threadStorageFilesQuerySchema
>;

export const threadStoragePathsQuerySchema =
  threadStorageFilesQuerySchema.extend({
    includeFiles: pathListIncludeQueryValueSchema,
    includeDirectories: pathListIncludeQueryValueSchema,
  });
export type ThreadStoragePathsQuery = z.infer<
  typeof threadStoragePathsQuerySchema
>;

export const threadStorageContentQuerySchema = z.object({
  path: z.string().min(1),
});
export type ThreadStorageContentQuery = z.infer<
  typeof threadStorageContentQuerySchema
>;

export const threadStorageLocationResponseSchema = z
  .object({
    hostId: z.string().min(1),
    storageRootPath: z.string().min(1),
  })
  .strict();
export type ThreadStorageLocationResponse = z.infer<
  typeof threadStorageLocationResponseSchema
>;

export const threadHostFileContentQuerySchema = z.object({
  path: z.string().min(1),
});
export type ThreadHostFileContentQuery = z.infer<
  typeof threadHostFileContentQuerySchema
>;

export const threadFilesRawQuerySchema = z.object({
  path: z.string().min(1),
});
export type ThreadFilesRawQuery = z.infer<typeof threadFilesRawQuerySchema>;

export const timelineTurnSummaryDetailsResponseSchema = z.object({
  olderCursor: z.string().nullable().optional(),
  historySnapshot: z.string().optional(),
  rows: z.array(timelineRowSchema),
});
export type TimelineTurnSummaryDetailsResponse = z.infer<
  typeof timelineTurnSummaryDetailsResponseSchema
>;

export const threadTimelineResponseSchema = z.object({
  rows: z.array(timelineRowSchema),
  contextBoundarySeq: z.number().int().nonnegative().nullable(),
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
  maxSeq: z.number().int().nonnegative(),
  delta: timelineDeltaSchema.optional(),
});
export type ThreadTimelineResponse = z.infer<
  typeof threadTimelineResponseSchema
>;

export const threadConversationOutlineAttachmentSummarySchema = z
  .object({
    imageCount: z.number().int().nonnegative(),
    fileCount: z.number().int().nonnegative(),
  })
  .strict();
export type ThreadConversationOutlineAttachmentSummary = z.infer<
  typeof threadConversationOutlineAttachmentSummarySchema
>;

export const threadConversationOutlineItemSchema = z
  .object({
    id: z.string().min(1),
    role: z.enum(["user", "assistant"]),
    preview: z.string(),
    attachmentSummary:
      threadConversationOutlineAttachmentSummarySchema.nullable(),
  })
  .strict();
export type ThreadConversationOutlineItem = z.infer<
  typeof threadConversationOutlineItemSchema
>;

export const threadConversationOutlineResponseSchema = z
  .object({
    items: z.array(threadConversationOutlineItemSchema),
    maxSeq: z.number().int().nonnegative(),
    senderTitles: z.record(z.string(), z.string()).optional(),
  })
  .strict();
export type ThreadConversationOutlineResponse = z.infer<
  typeof threadConversationOutlineResponseSchema
>;

export const threadStorageFileListResponseSchema =
  workspaceFileListResponseSchema.extend({
    storageRootPath: z.string(),
  });
export type ThreadStorageFileListResponse = z.infer<
  typeof threadStorageFileListResponseSchema
>;

export const threadStoragePathListResponseSchema =
  workspacePathListResponseSchema.extend({
    storageRootPath: z.string(),
  });
export type ThreadStoragePathListResponse = z.infer<
  typeof threadStoragePathListResponseSchema
>;
