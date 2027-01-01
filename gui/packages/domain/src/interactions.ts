import { z } from "zod";
import {
  extensionKindSchema,
  isExtensionKind,
  threadEventItemPresentationSchema,
} from "./event-items.js";
import { jsonValueSchema } from "./json.js";
import {
  jsonByteLength,
  PLUGIN_INTERACTION_MAX_PAYLOAD_BYTES,
  PLUGIN_INTERACTION_MAX_TITLE_LENGTH,
} from "./plugin-basics.js";
import { count, flag, nonEmpty, text } from "./shapes.js";

export const pendingInteractionNetworkPermissionsSchema = z.object({
  enabled: flag.nullable(),
});
export const pendingInteractionFileSystemPermissionsSchema = z.object({
  read: z.array(text),
  write: z.array(text),
});

const access = z.enum(["none", "read_only", "read_write"]);
export const pendingInteractionMacOsPermissionsSchema = z.object({
  preferences: access,
  automations: z.union([
    z.literal("none"),
    z.literal("all"),
    z.object({ kind: z.literal("bundle_ids"), bundleIds: z.array(text) }),
  ]),
  launchServices: flag,
  accessibility: flag,
  calendar: flag,
  reminders: flag,
  contacts: access,
});
export type PendingInteractionMacOsPermissions = z.infer<
  typeof pendingInteractionMacOsPermissionsSchema
>;

const grantable = {
  network: pendingInteractionNetworkPermissionsSchema.nullable(),
  fileSystem: pendingInteractionFileSystemPermissionsSchema.nullable(),
};
const grantableProfile = z.strictObject(grantable);
export type PendingInteractionGrantablePermissionProfile = z.infer<
  typeof grantableProfile
>;
export type PendingInteractionGrantedPermissionProfile =
  PendingInteractionGrantablePermissionProfile;

export const pendingInteractionRequestedPermissionProfileSchema = z.object({
  ...grantable,
  macos: pendingInteractionMacOsPermissionsSchema.nullable(),
});
export type PendingInteractionRequestedPermissionProfile = z.infer<
  typeof pendingInteractionRequestedPermissionProfileSchema
>;

export const pendingInteractionCommandActionSchema = z.discriminatedUnion(
  "type",
  [
    z.object({
      type: z.literal("read"),
      command: text,
      name: text,
      path: text,
    }),
    z.object({
      type: z.literal("listFiles"),
      command: text,
      path: text.nullable(),
    }),
    z.object({
      type: z.literal("search"),
      command: text,
      query: text.nullable(),
      path: text.nullable(),
    }),
    z.object({ type: z.literal("unknown"), command: text }),
  ],
);
export type PendingInteractionCommandAction = z.infer<
  typeof pendingInteractionCommandActionSchema
>;

export const pendingInteractionPermissionGrantApprovalSubjectSchema = z.object({
  kind: z.literal("permission_grant"),
  itemId: nonEmpty,
  toolName: text.nullable(),
  permissions: grantableProfile,
});

const approvalSubject = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("command"),
    itemId: nonEmpty,
    command: nonEmpty,
    cwd: text.nullable(),
    actions: z.array(pendingInteractionCommandActionSchema),
    sessionGrant: grantableProfile.nullable(),
  }),
  z.object({
    kind: z.literal("file_change"),
    itemId: nonEmpty,
    writeScope: nonEmpty.nullable(),
    sessionGrant: grantableProfile.nullable(),
  }),
  pendingInteractionPermissionGrantApprovalSubjectSchema,
  z.object({
    kind: z.literal("plan"),
    itemId: nonEmpty,
    plan: nonEmpty,
    planFilePath: nonEmpty.nullable(),
  }),
  z.object({
    kind: z.literal("tool_use"),
    itemId: nonEmpty,
    tool: nonEmpty,
    presentation: threadEventItemPresentationSchema,
  }),
]);
export type PendingInteractionApprovalSubject = z.infer<typeof approvalSubject>;
export type PendingInteractionToolUseApprovalSubject = Extract<
  PendingInteractionApprovalSubject,
  { kind: "tool_use" }
>;

const approvalPayload = z.object({
  kind: z.literal("approval"),
  subject: approvalSubject,
  reason: text.nullable(),
  availableDecisions: z
    .array(z.enum(["allow_once", "allow_for_session", "deny"]))
    .min(1),
  /** What "Allow for session" really grants, when the summary understates it. */
  sessionGrantLabel: nonEmpty.optional(),
});
export type ApprovalPendingInteractionPayload = z.infer<typeof approvalPayload>;
export type PendingInteractionApprovalDecision =
  ApprovalPendingInteractionPayload["availableDecisions"][number];

const grantedPermissions = grantableProfile.nullable();
const unknownDecision =
  "Invalid discriminator value. Expected 'allow_once' | 'allow_for_session' | 'deny'";
export const approvalPendingInteractionResolutionSchema = z.discriminatedUnion(
  "decision",
  [
    z.object({ decision: z.literal("allow_once"), grantedPermissions }),
    z.object({ decision: z.literal("allow_for_session"), grantedPermissions }),
    z.object({ decision: z.literal("deny") }),
  ],
  unknownDecision,
);
export type ApprovalPendingInteractionResolution = z.infer<
  typeof approvalPendingInteractionResolutionSchema
>;

export const USER_QUESTION_MAX_QUESTIONS = 4;
export const USER_QUESTION_MAX_OPTIONS = 4;
export const USER_QUESTION_MAX_SELECTED = 4;
export const USER_QUESTION_MAX_FREE_TEXT_LENGTH = 4096;

const notBlank = (what: string, schema = nonEmpty) =>
  schema.refine(
    (value) => value.trim() !== "",
    `User question ${what} cannot be blank`,
  );

function refuseRepeats(
  context: z.RefinementCtx,
  what: string,
  values: string[],
  path: (index: number) => (string | number)[],
) {
  for (const [index, value] of values.entries()) {
    if (values.indexOf(value) === index) continue;
    const message = `User question ${what} must be unique`;
    context.addIssue({ code: "custom", path: path(index), message });
  }
}

export const pendingInteractionUserQuestionQuestionSchema = z
  .object({
    id: notBlank("ids"),
    prompt: notBlank("prompts"),
    shortLabel: notBlank("short labels").optional(),
    multiSelect: flag,
    options: z
      .array(
        z.object({
          value: notBlank("option values"),
          label: notBlank("option labels"),
          description: notBlank("option descriptions").optional(),
        }),
      )
      .max(
        USER_QUESTION_MAX_OPTIONS,
        `User questions cannot include more than ${USER_QUESTION_MAX_OPTIONS} options`,
      )
      .optional(),
    allowFreeText: flag,
  })
  .superRefine(({ options = [] }, context) => {
    const values = options.map((option) => option.value);
    refuseRepeats(context, "option values", values, (index) => [
      "options",
      index,
      "value",
    ]);
  })
  .refine(({ allowFreeText, options }) => allowFreeText || options?.length, {
    path: ["options"],
    message:
      "User questions must allow free text or provide at least one option",
  });
export type PendingInteractionUserQuestionQuestion = z.infer<
  typeof pendingInteractionUserQuestionQuestionSchema
>;

export const userQuestionPendingInteractionPayloadSchema = z
  .object({
    kind: z.literal("user_question"),
    questions: z
      .array(pendingInteractionUserQuestionQuestionSchema)
      .min(1)
      .max(
        USER_QUESTION_MAX_QUESTIONS,
        `User questions cannot include more than ${USER_QUESTION_MAX_QUESTIONS} questions`,
      ),
  })
  .superRefine(({ questions }, context) => {
    const ids = questions.map((question) => question.id);
    refuseRepeats(context, "ids", ids, (index) => ["questions", index, "id"]);
  });
export type UserQuestionPendingInteractionPayload = z.infer<
  typeof userQuestionPendingInteractionPayloadSchema
>;

export const pendingInteractionUserAnswerSchema = z.object({
  selected: z
    .array(nonEmpty)
    .max(
      USER_QUESTION_MAX_SELECTED,
      `User question selected choices cannot exceed ${USER_QUESTION_MAX_SELECTED}`,
    ),
  freeText: notBlank(
    "free text",
    nonEmpty.max(
      USER_QUESTION_MAX_FREE_TEXT_LENGTH,
      `User question free text cannot exceed ${USER_QUESTION_MAX_FREE_TEXT_LENGTH} characters`,
    ),
  ).optional(),
});
export type PendingInteractionUserAnswer = z.infer<
  typeof pendingInteractionUserAnswerSchema
>;

export const userQuestionPendingInteractionResolutionSchema = z.object({
  kind: z.literal("user_answer"),
  answers: z.record(nonEmpty, pendingInteractionUserAnswerSchema),
});
export type UserQuestionPendingInteractionResolution = z.infer<
  typeof userQuestionPendingInteractionResolutionSchema
>;

const title = z.string().trim().min(1).max(PLUGIN_INTERACTION_MAX_TITLE_LENGTH);
const pluginPayload = z.object({
  kind: z.literal("plugin"),
  title,
  data: jsonValueSchema,
});
const pluginResolution = z.object({ kind: z.literal("plugin_submitted") });
const extensionPayload = z.object({
  kind: extensionKindSchema,
  title,
  data: jsonValueSchema.refine(
    (data) => jsonByteLength(data) <= PLUGIN_INTERACTION_MAX_PAYLOAD_BYTES,
    "Plugin request data exceeds 64 KiB",
  ),
});
const extensionResolution = z.object({
  kind: z.literal("request_answer"),
  value: jsonValueSchema,
});

export const interactionRequestPayloadSchema = z.union([
  userQuestionPendingInteractionPayloadSchema,
  extensionPayload,
]);
export type InteractionRequestPayload = z.infer<
  typeof interactionRequestPayloadSchema
>;

export const pendingInteractionPayloadSchema = z.union([
  approvalPayload,
  userQuestionPendingInteractionPayloadSchema,
  extensionPayload,
]);
export type PendingInteractionPayload = z.infer<
  typeof pendingInteractionPayloadSchema
>;

export const pendingInteractionResolutionSchema = z.union(
  [
    approvalPendingInteractionResolutionSchema,
    userQuestionPendingInteractionResolutionSchema,
    pluginResolution,
    extensionResolution,
  ],
  {
    // Zod reports no branch when several fail. One that fails on size limits
    // alone is the branch that was meant, so show its message.
    error: (issue) => {
      if (issue.code !== "invalid_union") return unknownDecision;
      const meant = issue.errors.find((branch) =>
        branch.every(({ code }) => code === "too_big"),
      );
      return meant?.[0]?.message ?? unknownDecision;
    },
  },
);
export type PendingInteractionResolution = z.infer<
  typeof pendingInteractionResolutionSchema
>;

type AnyPayload = PendingInteractionPayload | z.infer<typeof pluginPayload>;

export const isApprovalPendingInteractionPayload = (payload: AnyPayload) =>
  payload.kind === "approval";
export const isUserQuestionPendingInteractionPayload = (payload: AnyPayload) =>
  payload.kind === "user_question";
export const isPluginPendingInteractionPayload = (payload: AnyPayload) =>
  payload.kind === "plugin";
export const isPluginExtensionInteractionRequestPayload = (
  payload: AnyPayload,
): payload is z.infer<typeof extensionPayload> => isExtensionKind(payload.kind);

export const isApprovalPendingInteractionResolution = (
  resolution: PendingInteractionResolution,
) => "decision" in resolution;
export const isUserQuestionPendingInteractionResolution = (
  resolution: PendingInteractionResolution,
) => "kind" in resolution && resolution.kind === "user_answer";
export const isPluginPendingInteractionResolution = (
  resolution: PendingInteractionResolution,
) => "kind" in resolution && resolution.kind === "plugin_submitted";
export const isPluginExtensionInteractionResolution = (
  resolution: PendingInteractionResolution,
) => "kind" in resolution && resolution.kind === "request_answer";

const approval = {
  payload: approvalPayload,
  resolution: approvalPendingInteractionResolutionSchema,
};
const extension = {
  payload: extensionPayload,
  resolution: extensionResolution,
};
const question = {
  payload: userQuestionPendingInteractionPayloadSchema,
  resolution: userQuestionPendingInteractionResolutionSchema,
};

export const approvalInteractionOutcomeSchema = z.object(approval);
export type ApprovalInteractionOutcome = z.infer<
  typeof approvalInteractionOutcomeSchema
>;
export const userQuestionInteractionOutcomeSchema = z.object(question);
export type UserQuestionInteractionOutcome = z.infer<
  typeof userQuestionInteractionOutcomeSchema
>;
export const providerInteractionOutcomeSchema = z.union([
  approvalInteractionOutcomeSchema,
  userQuestionInteractionOutcomeSchema,
  z.object(extension),
]);
export type ProviderInteractionOutcome = z.infer<
  typeof providerInteractionOutcomeSchema
>;

export const isApprovalInteractionOutcome = (
  outcome: ProviderInteractionOutcome,
): outcome is ApprovalInteractionOutcome => outcome.payload.kind === "approval";

const providerTurn = {
  turnId: nonEmpty,
  providerId: nonEmpty,
  providerThreadId: nonEmpty,
  providerRequestId: nonEmpty,
};
export const pendingInteractionCreateSchema = z.object({
  threadId: nonEmpty,
  ...providerTurn,
  payload: pendingInteractionPayloadSchema,
});
export type PendingInteractionCreate = z.infer<
  typeof pendingInteractionCreateSchema
>;

export const pendingInteractionStatusSchema = z.enum([
  "pending",
  "resolving",
  "resolved",
  "interrupted",
]);
export type PendingInteractionStatus = z.infer<
  typeof pendingInteractionStatusSchema
>;

const pluginOrigin = z.object({
  kind: z.literal("plugin"),
  pluginId: nonEmpty,
  rendererId: nonEmpty,
});
const state = {
  status: pendingInteractionStatusSchema,
  statusReason: text.nullable(),
};

const stage = <
  Fields extends z.ZodRawShape,
  Payload extends z.ZodType,
  Resolution extends z.ZodType,
>(
  fields: Fields,
  { payload, resolution }: { payload: Payload; resolution: Resolution },
) => z.object({ ...fields, payload, resolution: resolution.nullable() });

const pending = {
  id: nonEmpty,
  threadId: nonEmpty,
  ...state,
  createdAt: count,
  expiresAt: count.nullish(),
  resolvedAt: count.nullable(),
};
const providerPending = {
  ...pending,
  ...providerTurn,
  origin: z
    .object({
      kind: z.literal("provider"),
      providerId: nonEmpty,
      providerThreadId: nonEmpty,
      providerRequestId: nonEmpty,
    })
    .optional(),
};
const approvalPending = stage(providerPending, approval);
const questionPending = stage(providerPending, question);
const extensionPending = stage(providerPending, extension);
const pluginPending = stage(
  { ...pending, turnId: nonEmpty.nullable(), origin: pluginOrigin },
  { payload: pluginPayload, resolution: pluginResolution },
);
export type ApprovalPendingInteraction = z.infer<typeof approvalPending>;
export type UserQuestionPendingInteraction = z.infer<typeof questionPending>;
export type PluginExtensionPendingInteraction = z.infer<
  typeof extensionPending
>;
export type PluginPendingInteraction = z.infer<typeof pluginPending>;
export type ProviderPendingInteraction =
  | ApprovalPendingInteraction
  | UserQuestionPendingInteraction
  | PluginExtensionPendingInteraction;

export const pendingInteractionSchema = z.union([
  z.union([approvalPending, questionPending, extensionPending]),
  pluginPending,
]);
export type PendingInteraction = z.infer<typeof pendingInteractionSchema>;

/**
 * High-trust plugin cards (GPU spend per ADR 0331, computer-use approvals, the
 * Connect Mac-command host picker per #232, and Accounts) need a verified
 * desktop human click or signed-in Connect phone session, never a remote
 * machine, CLI, or forged call.
 */
export const USER_ONLY_INTERACTION_PLUGINS: ReadonlySet<string> = new Set([
  "gpu",
  "computer-use",
  "connect",
  "accounts",
]);

export const isPluginPendingInteraction = (
  interaction: PendingInteraction,
): interaction is PluginPendingInteraction =>
  interaction.payload.kind === "plugin";
export const isApprovalPendingInteraction = (
  interaction: PendingInteraction,
): interaction is ApprovalPendingInteraction =>
  interaction.payload.kind === "approval";
export const isUserQuestionPendingInteraction = (
  interaction: PendingInteraction,
): interaction is UserQuestionPendingInteraction =>
  interaction.payload.kind === "user_question";
export const isPluginExtensionPendingInteraction = (
  interaction: PendingInteraction,
): interaction is PluginExtensionPendingInteraction =>
  isExtensionKind(interaction.payload.kind);

const lifecycle = { id: nonEmpty, ...state };
const providerLifecycle = {
  ...lifecycle,
  origin: z.object({
    kind: z.literal("provider"),
    providerId: nonEmpty,
    providerRequestId: nonEmpty,
  }),
};
const approvalLifecycle = stage(providerLifecycle, {
  payload: approvalPayload.omit({ availableDecisions: true }),
  resolution: approval.resolution,
});
const questionLifecycle = stage(providerLifecycle, question);
export type ApprovalInteractionLifecycle = z.infer<typeof approvalLifecycle>;
export type UserQuestionInteractionLifecycle = z.infer<
  typeof questionLifecycle
>;

export const interactionLifecycleSchema = z.union([
  approvalLifecycle,
  questionLifecycle,
  stage(
    { ...lifecycle, origin: pluginOrigin },
    {
      payload: pluginPayload.omit({ data: true }),
      resolution: pluginResolution,
    },
  ),
  stage(providerLifecycle, {
    payload: extensionPayload.omit({ data: true }),
    resolution: extensionResolution.omit({ value: true }),
  }),
]);
type InteractionLifecycle = z.infer<typeof interactionLifecycleSchema>;

export const isApprovalInteractionLifecycle = (
  lifecycle: InteractionLifecycle,
): lifecycle is ApprovalInteractionLifecycle =>
  lifecycle.payload.kind === "approval";
export const isUserQuestionInteractionLifecycle = (
  lifecycle: InteractionLifecycle,
): lifecycle is UserQuestionInteractionLifecycle =>
  lifecycle.payload.kind === "user_question";

/** The copy that goes into thread history. Answers to plugins stay private. */
export function toInteractionLifecycle(
  interaction: PendingInteraction,
): InteractionLifecycle {
  const { id, status, statusReason } = interaction;
  const base = { id, status, statusReason };
  if (isPluginPendingInteraction(interaction)) {
    const { origin, payload, resolution } = interaction;
    return {
      ...base,
      origin,
      payload: { kind: payload.kind, title: payload.title },
      resolution,
    };
  }

  const { providerId, providerRequestId } = interaction;
  const shared = {
    ...base,
    origin: { kind: "provider" as const, providerId, providerRequestId },
  };
  if (isApprovalPendingInteraction(interaction)) {
    const { availableDecisions: _, ...shown } = interaction.payload;
    return { ...shared, payload: shown, resolution: interaction.resolution };
  }
  if (isUserQuestionPendingInteraction(interaction)) {
    const { payload, resolution } = interaction;
    return { ...shared, payload, resolution };
  }
  const { payload, resolution } = interaction;
  return {
    ...shared,
    payload: { kind: payload.kind, title: payload.title },
    resolution: resolution && { kind: resolution.kind },
  };
}
