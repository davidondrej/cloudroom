import { z } from "zod";
import { threadEventTypeSchema, threadEventTypeValues } from "./events.js";
import { flag, nonEmpty, num, text } from "./shapes.js";
import { threadStatusSchema } from "./thread-basics.js";
import {
  threadActivityStateSchema,
  threadRuntimeStateSchema,
} from "./threads.js";

const changeKinds = {
  thread: [
    "thread-created",
    "thread-deleted",
    "events-appended",
    "history-rewritten",
    "interactions-changed",
    "status-changed",
    "title-changed",
    "purpose-changed",
    "queue-changed",
    "archived-changed",
    "pin-state-changed",
    "parent-changed",
    "environment-changed",
    "execution-options-changed",
    "read-state-changed",
    "order-changed",
    "tabs-changed",
    "terminals-changed",
  ],
  project: [
    "project-created",
    "project-updated",
    "project-deleted",
    "project-sources-changed",
    "threads-changed",
    "project-order-changed",
  ],
  environment: [
    "environment-created",
    "environment-deleted",
    "metadata-changed",
    "status-changed",
    "work-status-changed",
    "git-refs-changed",
    "thread-storage-changed",
  ],
  host: [
    "host-connected",
    "host-disconnected",
    "provider-model-catalog-changed",
    "provider-cli-status-changed",
  ],
  system: [
    "config-changed",
    "plugins-changed",
    "provider-registrations-changed",
    "ui-preferences-changed",
    "environment-availability-changed",
  ],
} as const;
export const THREAD_CHANGE_KINDS = changeKinds.thread;
export const PROJECT_CHANGE_KINDS = changeKinds.project;
export const ENVIRONMENT_CHANGE_KINDS = changeKinds.environment;
export const HOST_CHANGE_KINDS = changeKinds.host;
export const SYSTEM_CHANGE_KINDS = changeKinds.system;

type Kinds = typeof changeKinds;
export type ThreadChangeKind = Kinds["thread"][number];
export type ProjectChangeKind = Kinds["project"][number];
export type EnvironmentChangeKind = Kinds["environment"][number];
export type HostChangeKind = Kinds["host"][number];
export type SystemChangeKind = Kinds["system"][number];

const subscriptionTarget = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("thread-detail"), threadId: nonEmpty }),
  z.strictObject({ kind: z.literal("thread-list") }),
  z.strictObject({ kind: z.literal("project-detail"), projectId: nonEmpty }),
  z.strictObject({ kind: z.literal("project-list") }),
  z.strictObject({
    kind: z.literal("environment-detail"),
    environmentId: nonEmpty,
  }),
  z.strictObject({ kind: z.literal("environment-list") }),
  z.strictObject({ kind: z.literal("host-detail"), hostId: nonEmpty }),
  z.strictObject({ kind: z.literal("host-list") }),
  z.strictObject({ kind: z.literal("system") }),
]);
export type RealtimeSubscriptionTarget = z.infer<typeof subscriptionTarget>;

export const realtimeSubscriptionTargetKey = (
  target: RealtimeSubscriptionTarget,
): string => {
  switch (target.kind) {
    case "thread-list":
    case "project-list":
    case "environment-list":
    case "host-list":
    case "system":
      return target.kind;
    case "thread-detail":
      return `${target.kind}:${target.threadId}`;
    case "project-detail":
      return `${target.kind}:${target.projectId}`;
    case "environment-detail":
      return `${target.kind}:${target.environmentId}`;
    case "host-detail":
      return `${target.kind}:${target.hostId}`;
    default:
      throw new Error(
        `Unhandled realtime subscription target: ${String(target)}`,
      );
  }
};

export const pingMessageSchema = z.object({ type: z.literal("ping") });
export const pongMessageLenientSchema = z.object({ type: z.literal("pong") });
export type PongMessage = z.infer<typeof pongMessageLenientSchema>;

export const clientMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("subscribe"), target: subscriptionTarget }),
  z.object({ type: z.literal("unsubscribe"), target: subscriptionTarget }),
  pingMessageSchema,
]);
export type ClientMessage = z.infer<typeof clientMessageSchema>;

export const threadChangeMetadataSchema = z.strictObject({
  archived: flag.optional(),
  backgroundActivityChanged: flag.optional(),
  eventTypes: z.array(threadEventTypeSchema).readonly().optional(),
  hasPendingInteraction: flag.optional(),
  projectId: text.optional(),
  revealTabId: text.optional(),
  statusChange: z
    .strictObject({
      status: threadStatusSchema,
      runtime: threadRuntimeStateSchema,
      activity: threadActivityStateSchema,
      latestAttentionAt: num,
      updatedAt: num,
      /** Null when a person sent it. Missing from older servers. */
      lastSenderThreadId: text.nullish(),
    })
    .optional(),
});
export type ThreadChangeMetadata = z.infer<typeof threadChangeMetadataSchema>;
export type ThreadStatusChangeMetadata = NonNullable<
  ThreadChangeMetadata["statusChange"]
>;

const changed = <Entity extends string>(entity: Entity) => ({
  type: z.literal("changed"),
  entity: z.literal(entity),
});
const changedOne = <Entity extends string>(entity: Entity) => ({
  ...changed(entity),
  id: text.optional(),
});

const listOf = <const Kinds extends readonly string[]>(kinds: Kinds) =>
  z.array(z.enum(kinds)).readonly();

const changedThread = z.strictObject({
  ...changedOne("thread"),
  metadata: threadChangeMetadataSchema.optional(),
  changes: listOf(THREAD_CHANGE_KINDS),
});
export type ThreadChangedMessage = z.infer<typeof changedThread>;

export const changedMessageSchema = z.discriminatedUnion("entity", [
  changedThread,
  z.strictObject({
    ...changedOne("project"),
    changes: listOf(PROJECT_CHANGE_KINDS),
  }),
  z.strictObject({
    ...changedOne("environment"),
    changes: listOf(ENVIRONMENT_CHANGE_KINDS),
  }),
  z.strictObject({ ...changedOne("host"), changes: listOf(HOST_CHANGE_KINDS) }),
  z.strictObject({
    ...changed("system"),
    changes: listOf(SYSTEM_CHANGE_KINDS),
  }),
]);
export type ChangedMessage = z.infer<typeof changedMessageSchema>;

/** Drops the values a newer server knows and we do not. */
const knownOf = <Kind extends string>(kinds: readonly Kind[]) =>
  z
    .array(text)
    .transform((values) =>
      values.flatMap((value) => kinds.find((kind) => kind === value) ?? []),
    );

export const changedMessageLenientSchema = z.discriminatedUnion("entity", [
  z.object({
    ...changedOne("thread"),
    metadata: z
      .object({
        ...threadChangeMetadataSchema.shape,
        eventTypes: knownOf(threadEventTypeValues).optional(),
        statusChange:
          threadChangeMetadataSchema.shape.statusChange.catch(undefined),
      })
      .optional(),
    changes: knownOf(THREAD_CHANGE_KINDS),
  }),
  z.object({
    ...changedOne("project"),
    changes: knownOf(PROJECT_CHANGE_KINDS),
  }),
  z.object({
    ...changedOne("environment"),
    changes: knownOf(ENVIRONMENT_CHANGE_KINDS),
  }),
  z.object({ ...changedOne("host"), changes: knownOf(HOST_CHANGE_KINDS) }),
  z.object({ ...changed("system"), changes: knownOf(SYSTEM_CHANGE_KINDS) }),
]);
