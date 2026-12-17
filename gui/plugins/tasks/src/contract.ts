import { defineRpcContract } from "@cloudroom/plugin-sdk";
import { z } from "zod";

export const TASKS_VERSION = "0.2.0";
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
export const DEFAULT_PAGE_LIMIT = 100;
export const MAX_PAGE_LIMIT = 500;

export const TASK_STATUSES = ["backlog", "todo", "in_progress", "in_review", "done", "canceled"] as const;
export const TASK_PRIORITIES = ["urgent", "high", "medium", "low", "none"] as const;
export const TASK_SORTS = ["manual", "priority", "due"] as const;
export const THREAD_LIVE_STATUSES = ["starting", "working", "idle", "completed", "failed"] as const;
export const PRESET_ENV_KINDS = ["project-default", "new-worktree"] as const;
export const PRESET_PERMISSIONS = ["accept-edits", "auto", "full"] as const;
export const PRESET_REASONING = ["none", "low", "medium", "high", "xhigh", "ultracode", "max", "ultra", "persistent"] as const;
export const PRESET_SERVICE_TIERS = ["default", "fast"] as const;

export const ULID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
export const PREFIX_RE = /^[A-Z][A-Z0-9]{0,9}$/;
export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const TASK_KEY_RE = /^([A-Za-z][A-Za-z0-9]{0,9})-(\d+)$/;

export const COLOR_SWATCHES = ["gray", "blue", "green", "amber", "red", "purple", "pink", "teal"] as const;

export const STATUS_LABEL: Record<TaskStatus, string> = {
  backlog: "Backlog",
  todo: "Todo",
  in_progress: "In Progress",
  in_review: "In Review",
  done: "Done",
  canceled: "Canceled",
};

export const PRIORITY_LABEL: Record<TaskPriority, string> = {
  urgent: "Urgent",
  high: "High",
  medium: "Medium",
  low: "Low",
  none: "None",
};

export const LIVE_STATUS_LABEL: Record<TaskThreadLiveStatus, string> = {
  starting: "Starting",
  working: "Working",
  idle: "Idle",
  completed: "Completed",
  failed: "Failed",
};

export function humanizeToken(token: string): string {
  if (token in STATUS_LABEL) return STATUS_LABEL[token as TaskStatus];
  if (token in PRIORITY_LABEL) return PRIORITY_LABEL[token as TaskPriority];
  if (token in LIVE_STATUS_LABEL) return LIVE_STATUS_LABEL[token as TaskThreadLiveStatus];
  return token
    .split(/[_-]+/)
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1))
    .join(" ");
}

export function attachmentUrl(attachmentId: string): string {
  return `/api/v1/plugins/tasks/http/attachments/download?attachmentId=${encodeURIComponent(attachmentId)}`;
}

export function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function isHiddenSideChat(thread: { originKind: string | null; originPluginId: string | null; visibility: string }): boolean {
  return thread.originKind === "fork" && thread.originPluginId === "side-chat" && thread.visibility === "hidden";
}

export const ulidSchema = z.string().regex(ULID_RE, "Expected a valid ULID");
const nonBlank = z.string().trim().min(1, "Value must not be empty");
const threadIdSchema = z.string().startsWith("thr_");
const prefixSchema = z.string().regex(PREFIX_RE, "Prefix must start with A-Z and be 1-10 uppercase alphanumeric chars");
const dueDateSchema = z
  .string()
  .regex(DATE_RE, "Due date must be YYYY-MM-DD")
  .refine((v) => {
    const d = new Date(`${v}T00:00:00.000Z`);
    return !Number.isNaN(d.valueOf()) && d.toISOString().slice(0, 10) === v;
  }, "Invalid calendar date");

export const taskStatusSchema = z.enum(TASK_STATUSES);
export const taskPrioritySchema = z.enum(TASK_PRIORITIES);
export const taskSortSchema = z.enum(TASK_SORTS);
export const presetReasoningSchema = z.enum(PRESET_REASONING);
export const presetServiceTierSchema = z.enum(PRESET_SERVICE_TIERS);
export const presetPermissionSchema = z.enum(PRESET_PERMISSIONS);
export const presetEnvKindSchema = z.enum(PRESET_ENV_KINDS);

const folderSchema = z
  .object({
    id: ulidSchema,
    name: z.string(),
    parentFolderId: ulidSchema.nullable(),
    createdAt: z.string(),
  })
  .strict();

const projectSchema = z
  .object({
    id: ulidSchema,
    name: z.string(),
    prefix: prefixSchema,
    nextTaskNumber: z.number().int().positive(),
    color: z.string(),
    folderId: ulidSchema.nullable(),
    linkedRoomProjectId: z.string().startsWith("proj_").nullable(),
    createdAt: z.string(),
  })
  .strict();

const taskSchema = z
  .object({
    id: ulidSchema,
    projectId: ulidSchema,
    number: z.number().int().positive(),
    key: z.string(),
    title: z.string(),
    description: z.string(),
    status: taskStatusSchema,
    priority: taskPrioritySchema,
    dueDate: dueDateSchema.nullable(),
    parentTaskId: ulidSchema.nullable(),
    position: z.number(),
    createdAt: z.string(),
    updatedAt: z.string(),
    labelIds: z.array(ulidSchema),
  })
  .strict();

const labelSchema = z
  .object({
    id: ulidSchema,
    projectId: ulidSchema,
    name: z.string(),
    color: z.string(),
  })
  .strict();

const commentSchema = z
  .object({
    id: ulidSchema,
    taskId: ulidSchema,
    kind: z.enum(["user", "agent", "system"]),
    authorName: z.string(),
    presetName: z.string().nullable(),
    threadId: threadIdSchema.nullable(),
    body: z.string(),
    notifiedCount: z.number().int().nonnegative(),
    createdAt: z.string(),
  })
  .strict();

const commentProviderSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    logoUrl: z.string().nullable(),
    icon: z.object({ glyph: z.string() }).strict().nullable(),
    strings: z
      .object({
        iconTint: z.object({ light: z.string(), dark: z.string() }).strict().nullable(),
      })
      .strict(),
  })
  .strict();

const displayCommentSchema = commentSchema
  .extend({
    threadTitle: z.string().nullable(),
    provider: commentProviderSchema.nullable(),
  })
  .strict();

const attachmentSchema = z
  .object({
    id: ulidSchema,
    taskId: ulidSchema.nullable(),
    commentId: ulidSchema.nullable(),
    fileName: z.string(),
    mime: z.string(),
    sizeBytes: z.number().int().nonnegative(),
    isImage: z.boolean(),
    createdAt: z.string(),
  })
  .strict();

const taskThreadSchema = z
  .object({
    id: ulidSchema,
    taskId: ulidSchema,
    threadId: threadIdSchema,
    presetName: z.string(),
    title: z.string(),
    liveStatus: z.enum(THREAD_LIVE_STATUSES),
    attachedAt: z.string(),
    updatedAt: z.string(),
  })
  .strict();

const pullRequestSchema = z
  .object({
    url: z.string().url(),
    number: z.number().int().positive(),
    title: z.string(),
    state: z.enum(["open", "draft", "merged", "closed"]),
    updatedAt: z.string(),
    threadIds: z.array(threadIdSchema).min(1),
  })
  .strict();

const taskMetadataSchema = z
  .object({
    taskId: ulidSchema,
    activeThreads: z.array(taskThreadSchema),
    attachmentCount: z.number().int().nonnegative(),
  })
  .strict();

const presetSchema = z
  .object({
    id: ulidSchema,
    name: z.string(),
    providerId: z.string(),
    modelId: z.string(),
    reasoningLevel: presetReasoningSchema,
    serviceTier: presetServiceTierSchema.nullable(),
    permissionMode: presetPermissionSchema,
    environmentKind: presetEnvKindSchema,
    baseBranch: nonBlank.nullable(),
    machineId: nonBlank.nullable(),
    instructions: z.string(),
    builtin: z.boolean(),
    createdAt: z.string(),
  })
  .strict();

export const domainErrorSchema = z
  .object({
    code: z.enum([
      "task_parent_invalid",
      "subtask_depth_exceeded",
      "subtask_project_mismatch",
      "label_project_mismatch",
      "project_not_empty",
      "project_prefix_conflict",
      "attachment_referenced",
    ]),
    message: z.string(),
  })
  .strict();

const taskResultSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), task: taskSchema }).strict(),
  z.object({ ok: z.literal(false), error: domainErrorSchema }).strict(),
]);

const projectResultSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), project: projectSchema }).strict(),
  z.object({ ok: z.literal(false), error: domainErrorSchema }).strict(),
]);

const projectDeleteSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), deleted: z.boolean() }).strict(),
  z.object({ ok: z.literal(false), error: domainErrorSchema }).strict(),
]);

const attachmentDeleteSchema = z.union([
  z.object({ ok: z.literal(true), deleted: z.literal(true), attachment: attachmentSchema }).strict(),
  z.object({ ok: z.literal(true), deleted: z.literal(false), attachment: z.null() }).strict(),
  z.object({ ok: z.literal(false), error: domainErrorSchema }).strict(),
]);

const uniqueLabelIds = z
  .array(ulidSchema)
  .max(100)
  .refine((ids) => new Set(ids).size === ids.length, "Duplicate label IDs are not allowed");

function checkWorktreeTarget(
  input: { environmentKind?: string; baseBranch?: string | null; machineId?: string | null },
  ctx: z.RefinementCtx,
) {
  if (input.environmentKind !== "project-default") return;
  if (input.baseBranch !== undefined && input.baseBranch !== null) {
    ctx.addIssue({ code: "custom", path: ["baseBranch"], message: "baseBranch requires environmentKind new-worktree" });
  }
  if (input.machineId !== undefined && input.machineId !== null) {
    ctx.addIssue({ code: "custom", path: ["machineId"], message: "machineId requires environmentKind new-worktree" });
  }
}

export const pingRpcContract = defineRpcContract({
  ping: {
    input: z.null(),
    output: z.object({ ok: z.literal(true), version: z.string() }),
  },
});

export const delegationRpcContract = defineRpcContract({
  delegate: {
    input: z.object({ taskId: ulidSchema, presetId: ulidSchema, extraInstructions: z.string().optional() }).strict(),
    output: z.object({ threadId: threadIdSchema }).strict(),
  },
  taskThreadsAttach: {
    input: z.object({ taskId: ulidSchema, threadId: threadIdSchema }).strict(),
    output: z.object({ threadId: threadIdSchema }).strict(),
  },
  taskThreadsDetach: {
    input: z.object({ taskId: ulidSchema, threadId: threadIdSchema }).strict(),
    output: z.object({ threadId: threadIdSchema }).strict(),
  },
});

export const tasksRpcContract = defineRpcContract({
  createFolder: {
    input: z.object({ name: nonBlank, parentFolderId: ulidSchema.nullable().default(null) }).strict(),
    output: z.object({ folder: folderSchema }).strict(),
  },
  renameFolder: {
    input: z.object({ folderId: ulidSchema, name: nonBlank }).strict(),
    output: z.object({ folder: folderSchema }).strict(),
  },
  moveFolder: {
    input: z.object({ folderId: ulidSchema, parentFolderId: ulidSchema.nullable() }).strict(),
    output: z.object({ folder: folderSchema }).strict(),
  },
  deleteFolder: {
    input: z.object({ folderId: ulidSchema }).strict(),
    output: z.object({ deleted: z.boolean(), movedProjectIds: z.array(ulidSchema), movedFolderIds: z.array(ulidSchema) }).strict(),
  },
  listFolders: {
    input: z.null(),
    output: z.object({ folders: z.array(folderSchema) }).strict(),
  },
  createProject: {
    input: z
      .object({
        name: nonBlank,
        prefix: prefixSchema,
        color: nonBlank,
        folderId: ulidSchema.nullable().default(null),
        linkedRoomProjectId: z.string().startsWith("proj_").nullable().default(null),
      })
      .strict(),
    output: z.object({ project: projectSchema }).strict(),
  },
  updateProject: {
    input: z
      .object({
        projectId: ulidSchema,
        name: nonBlank.optional(),
        color: nonBlank.optional(),
        folderId: ulidSchema.nullable().optional(),
        linkedRoomProjectId: z.string().startsWith("proj_").nullable().optional(),
      })
      .strict()
      .refine((v) => v.name !== undefined || v.color !== undefined || v.folderId !== undefined || v.linkedRoomProjectId !== undefined, {
        message: "Provide at least one project field to update",
      }),
    output: z.object({ project: projectSchema }).strict(),
  },
  renameProjectPrefix: {
    input: z.object({ projectId: ulidSchema, prefix: prefixSchema }).strict(),
    output: projectResultSchema,
  },
  deleteProject: {
    input: z.object({ projectId: ulidSchema, force: z.boolean().default(false) }).strict(),
    output: projectDeleteSchema,
  },
  listProjects: {
    input: z.object({ folderId: ulidSchema.nullable().optional() }).strict(),
    output: z.object({ projects: z.array(projectSchema) }).strict(),
  },
  createTask: {
    input: z
      .object({
        projectId: ulidSchema,
        title: nonBlank,
        description: z.string().default(""),
        status: taskStatusSchema.default("backlog"),
        priority: taskPrioritySchema.default("none"),
        dueDate: dueDateSchema.nullable().default(null),
        parentTaskId: ulidSchema.nullable().default(null),
        labelIds: uniqueLabelIds.default([]),
      })
      .strict(),
    output: taskResultSchema,
  },
  getTask: {
    input: z.object({ taskId: ulidSchema }).strict(),
    output: z.object({ task: taskSchema.nullable() }).strict(),
  },
  getTaskByKey: {
    input: z.object({ taskKey: nonBlank }).strict(),
    output: z.object({ task: taskSchema.nullable() }).strict(),
  },
  updateTask: {
    input: z
      .object({
        taskId: ulidSchema,
        title: nonBlank.optional(),
        description: z.string().optional(),
        status: taskStatusSchema.optional(),
        priority: taskPrioritySchema.optional(),
        dueDate: dueDateSchema.nullable().optional(),
        parentTaskId: ulidSchema.nullable().optional(),
        labelIds: uniqueLabelIds.optional(),
        authorName: nonBlank.default("You"),
      })
      .strict()
      .refine(
        (v) =>
          v.title !== undefined ||
          v.description !== undefined ||
          v.status !== undefined ||
          v.priority !== undefined ||
          v.dueDate !== undefined ||
          v.parentTaskId !== undefined ||
          v.labelIds !== undefined,
        { message: "Provide at least one task field to update" },
      ),
    output: taskResultSchema,
  },
  deleteTask: {
    input: z.object({ taskId: ulidSchema }).strict(),
    output: z.object({ deleted: z.boolean() }).strict(),
  },
  listTasks: {
    input: z
      .object({
        projectId: ulidSchema.optional(),
        statuses: z.array(taskStatusSchema).max(TASK_STATUSES.length).optional(),
        priorities: z.array(taskPrioritySchema).max(TASK_PRIORITIES.length).optional(),
        labelIds: z.array(ulidSchema).max(1000).optional(),
        activeOnly: z.boolean().default(false),
        parentTaskId: ulidSchema.nullable().optional(),
        search: z.string().optional(),
        sort: taskSortSchema.default("manual"),
        limit: z.number().int().min(1).max(MAX_PAGE_LIMIT).default(DEFAULT_PAGE_LIMIT),
        cursor: nonBlank.optional(),
      })
      .strict(),
    output: z.object({ tasks: z.array(taskSchema), nextCursor: z.string().nullable() }).strict(),
  },
  boardMove: {
    input: z
      .object({
        taskId: ulidSchema,
        status: taskStatusSchema,
        beforeTaskId: ulidSchema.nullable().optional(),
        afterTaskId: ulidSchema.nullable().optional(),
        authorName: nonBlank.default("You"),
      })
      .strict(),
    output: taskResultSchema,
  },
  createLabel: {
    input: z.object({ projectId: ulidSchema, name: nonBlank, color: nonBlank }).strict(),
    output: z.object({ label: labelSchema }).strict(),
  },
  updateLabel: {
    input: z
      .object({ labelId: ulidSchema, name: nonBlank.optional(), color: nonBlank.optional() })
      .strict()
      .refine((v) => v.name !== undefined || v.color !== undefined, { message: "Provide name or color" }),
    output: z.object({ label: labelSchema }).strict(),
  },
  deleteLabel: {
    input: z.object({ labelId: ulidSchema }).strict(),
    output: z.object({ deleted: z.boolean() }).strict(),
  },
  listLabels: {
    input: z.object({ projectId: ulidSchema }).strict(),
    output: z.object({ labels: z.array(labelSchema) }).strict(),
  },
  createComment: {
    input: z
      .object({
        taskId: ulidSchema,
        body: z.string(),
        notify: z.boolean(),
        allowEmptyBody: z.boolean().default(false),
      })
      .strict()
      .refine((v) => v.allowEmptyBody || v.body.trim().length > 0, { path: ["body"], message: "Comment body cannot be empty" }),
    output: z.object({ comment: commentSchema }).strict(),
  },
  listComments: {
    input: z.object({ taskId: ulidSchema }).strict(),
    output: z.object({ comments: z.array(displayCommentSchema) }).strict(),
  },
  listAttachments: {
    input: z.union([z.object({ taskId: ulidSchema }).strict(), z.object({ commentId: ulidSchema }).strict()]),
    output: z.object({ attachments: z.array(attachmentSchema) }).strict(),
  },
  deleteAttachment: {
    input: z.object({ attachmentId: ulidSchema, removeDescriptionReferences: z.boolean().default(false) }).strict(),
    output: attachmentDeleteSchema,
  },
  listTaskThreads: {
    input: z.object({ taskId: ulidSchema }).strict(),
    output: z.object({ taskThreads: z.array(taskThreadSchema) }).strict(),
  },
  getTaskMetadata: {
    input: z.object({ taskIds: z.array(ulidSchema).max(MAX_PAGE_LIMIT) }).strict(),
    output: z.object({ metadata: z.array(taskMetadataSchema) }).strict(),
  },
  listTaskPullRequests: {
    input: z.object({ taskId: ulidSchema }).strict(),
    output: z.object({ pullRequests: z.array(pullRequestSchema), unavailableThreadIds: z.array(threadIdSchema) }).strict(),
  },
  createPreset: {
    input: z
      .object({
        name: nonBlank,
        providerId: nonBlank,
        modelId: nonBlank,
        reasoningLevel: presetReasoningSchema,
        serviceTier: presetServiceTierSchema.nullable().default(null),
        permissionMode: presetPermissionSchema,
        environmentKind: presetEnvKindSchema.default("project-default"),
        baseBranch: nonBlank.nullable().default(null),
        machineId: nonBlank.nullable().default(null),
        instructions: z.string().default(""),
      })
      .strict()
      .superRefine(checkWorktreeTarget),
    output: z.object({ preset: presetSchema }).strict(),
  },
  updatePreset: {
    input: z
      .object({
        presetId: ulidSchema,
        name: nonBlank.optional(),
        providerId: nonBlank.optional(),
        modelId: nonBlank.optional(),
        reasoningLevel: presetReasoningSchema.optional(),
        serviceTier: presetServiceTierSchema.nullable().optional(),
        permissionMode: presetPermissionSchema.optional(),
        environmentKind: presetEnvKindSchema.optional(),
        baseBranch: nonBlank.nullable().optional(),
        machineId: nonBlank.nullable().optional(),
        instructions: z.string().optional(),
      })
      .strict()
      .refine(
        (v) =>
          v.name !== undefined ||
          v.providerId !== undefined ||
          v.modelId !== undefined ||
          v.reasoningLevel !== undefined ||
          v.serviceTier !== undefined ||
          v.permissionMode !== undefined ||
          v.environmentKind !== undefined ||
          v.baseBranch !== undefined ||
          v.machineId !== undefined ||
          v.instructions !== undefined,
        { message: "Provide at least one preset field to update" },
      )
      .superRefine(checkWorktreeTarget),
    output: z.object({ preset: presetSchema }).strict(),
  },
  deletePreset: {
    input: z.object({ presetId: ulidSchema }).strict(),
    output: z.object({ deleted: z.boolean() }).strict(),
  },
  listPresets: {
    input: z.null(),
    output: z.object({ presets: z.array(presetSchema) }).strict(),
  },
  listMachines: {
    input: z.object({}).strict(),
    output: z.object({ machines: z.array(z.object({ id: z.string(), name: z.string() }).strict()) }).strict(),
  },
  searchThreads: {
    input: z.object({ query: z.string(), limit: z.number().int().positive().optional() }).strict(),
    output: z
      .object({
        threads: z.array(
          z
            .object({
              id: z.string(),
              title: z.string(),
              status: z.enum(["pending", "idle", "starting", "active", "stopping", "error"]),
            })
            .strict(),
        ),
      })
      .strict(),
  },
  listRoomProjects: {
    input: z.null(),
    output: z.object({ roomProjects: z.array(z.object({ id: z.string().startsWith("proj_"), name: z.string() }).strict()) }).strict(),
  },
  sidebarOpenTaskCount: {
    input: z.null(),
    output: z.object({ openTaskCount: z.number().int().nonnegative() }).strict(),
  },
  sidebarSummary: {
    input: z.null(),
    output: z
      .object({
        projects: z.array(
          z
            .object({
              projectId: ulidSchema,
              taskCount: z.number().int().nonnegative(),
              activeAgentCount: z.number().int().nonnegative(),
            })
            .strict(),
        ),
      })
      .strict(),
  },
});

export type TasksRpcContract = typeof tasksRpcContract;
export type DelegationRpcContract = typeof delegationRpcContract;
export type FullTasksRpcContract = TasksRpcContract & DelegationRpcContract;

export type Folder = z.infer<typeof folderSchema>;
export type Project = z.infer<typeof projectSchema>;
export type Task = z.infer<typeof taskSchema>;
export type TaskStatus = (typeof TASK_STATUSES)[number];
export type TaskPriority = (typeof TASK_PRIORITIES)[number];
export type TaskSort = (typeof TASK_SORTS)[number];
export type Label = z.infer<typeof labelSchema>;
export type Comment = z.infer<typeof commentSchema>;
export type CommentProvider = z.infer<typeof commentProviderSchema>;
export type DisplayComment = z.infer<typeof displayCommentSchema>;
export type Attachment = z.infer<typeof attachmentSchema>;
export type TaskThread = z.infer<typeof taskThreadSchema>;
export type TaskThreadLiveStatus = (typeof THREAD_LIVE_STATUSES)[number];
export type TaskMetadata = z.infer<typeof taskMetadataSchema>;
export type TaskPullRequest = z.infer<typeof pullRequestSchema>;
export type Preset = z.infer<typeof presetSchema>;
export type PresetReasoningLevel = (typeof PRESET_REASONING)[number];
export type PresetServiceTier = (typeof PRESET_SERVICE_TIERS)[number];
export type PresetPermissionMode = (typeof PRESET_PERMISSIONS)[number];
export type PresetEnvironmentKind = (typeof PRESET_ENV_KINDS)[number];
export type TasksDomainError = z.infer<typeof domainErrorSchema>;
export type TaskMutationResult = z.infer<typeof taskResultSchema>;
export type RoomProjectOption = { id: string; name: string };
export type SidebarProjectSummary = { projectId: string; taskCount: number; activeAgentCount: number };
