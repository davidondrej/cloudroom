import {
  count,
  flag,
  nonEmpty,
  positive,
  text,
} from "@cloudroom/domain/shapes";
import { z } from "zod";
import { terminalCreateTargetSchema } from "./terminals.js";

const MAX_TABS_JSON_LENGTH = 8 * 1024 * 1024;

const shortText = nonEmpty.max(32_768);
const title = nonEmpty.max(1024);
const id = nonEmpty.max(4 * 1024 * 1024);
const idOrNull = nonEmpty.nullable();

const file = {
  lineRange: z
    .strictObject({ endLineNumber: positive, startLineNumber: positive })
    .refine((range) => range.endLineNumber >= range.startLineNumber)
    .nullable(),
  path: shortText,
};
const diffSide = {
  source: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("working-tree") }),
    z.strictObject({ kind: z.literal("head") }),
    z.strictObject({ kind: z.literal("merge-base"), ref: shortText }),
  ]),
  statusLabel: z.literal("deleted").nullable(),
};

const fileOpenerOwnerSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    environmentId: idOrNull,
    kind: z.literal("workspace-file-preview"),
    projectId: idOrNull,
    tab: z.strictObject({ ...file, ...diffSide }),
    threadId: idOrNull,
  }),
  z
    .strictObject({
      environmentId: idOrNull.default(null),
      hostId: idOrNull.default(null),
      kind: z.literal("host-file-preview"),
      tab: z.strictObject(file),
      threadId: idOrNull.default(null),
    })
    .refine(
      ({ hostId, threadId }) => hostId !== null || threadId !== null,
      "hostId or threadId is required",
    ),
  z.strictObject({
    environmentId: idOrNull,
    kind: z.literal("thread-storage-file-preview"),
    tab: z.strictObject(file),
    threadId: nonEmpty,
  }),
]);
export type ThreadTabFileOpenerOwner = z.infer<typeof fileOpenerOwnerSchema>;

const threadTabSchema = z.discriminatedUnion("kind", [
  z.strictObject({ id, kind: z.literal("thread-info") }),
  z.strictObject({ id, kind: z.literal("git-diff") }),
  z.strictObject({
    actionId: shortText,
    fileOpenerOwner: fileOpenerOwnerSchema.optional(),
    id,
    kind: z.literal("plugin-panel"),
    paramsJson: text.max(1024 * 1024).nullable(),
    pluginId: shortText,
    title,
  }),
  z.strictObject({
    environmentId: idOrNull,
    id,
    kind: z.literal("workspace-file-preview"),
    ...file,
    projectId: idOrNull,
    ...diffSide,
  }),
  z.strictObject({
    environmentId: idOrNull,
    hostId: idOrNull.default(null),
    id,
    kind: z.literal("host-file-preview"),
    ...file,
    threadId: idOrNull,
  }),
  z.strictObject({
    environmentId: idOrNull,
    id,
    isPinned: flag,
    kind: z.literal("thread-storage-file-preview"),
    ...file,
    threadId: idOrNull,
  }),
  z.strictObject({
    environmentId: idOrNull,
    id,
    kind: z.literal("browser"),
    desktopTarget: z
      .strictObject({
        hostId: nonEmpty,
        instanceId: nonEmpty,
        generation: nonEmpty,
      })
      .optional(),
    title: title.nullable(),
    url: text.max(4096),
  }),
  z.strictObject({ id, kind: z.literal("new-tab") }),
  z.strictObject({
    id,
    kind: z.literal("side-chat"),
    sourceMessageText: text.max(2 * 1024 * 1024),
    sourceSeqEnd: count.nullable(),
    threadId: idOrNull,
    title,
  }),
  z.strictObject({
    id,
    kind: z.literal("terminal"),
    target: terminalCreateTargetSchema.optional(),
    terminalId: shortText,
  }),
]);
export type ThreadTab = z.infer<typeof threadTabSchema>;

export const threadTabsSchema = z
  .array(threadTabSchema)
  .max(200)
  .refine(
    (tabs) => JSON.stringify(tabs).length <= MAX_TABS_JSON_LENGTH,
    "Thread tabs payload is too large",
  )
  .superRefine((tabs, context) => {
    const seen = new Set<string>();
    tabs.forEach((tab, index) => {
      if (seen.has(tab.id)) {
        context.addIssue({
          code: "custom",
          path: [index, "id"],
          message: `Duplicate tab id: ${tab.id}`,
        });
      }
      seen.add(tab.id);
    });
  });

export const threadTabsResponseSchema = z.strictObject({
  revision: count,
  tabs: threadTabsSchema,
});
export type ThreadTabsResponse = z.infer<typeof threadTabsResponseSchema>;
export type ThreadTabsWireResponse = z.input<typeof threadTabsResponseSchema>;

export const updateThreadTabsRequestSchema = z.strictObject({
  expectedRevision: count,
  tabs: threadTabsSchema,
});
export type UpdateThreadTabsRequest = z.infer<
  typeof updateThreadTabsRequestSchema
>;
