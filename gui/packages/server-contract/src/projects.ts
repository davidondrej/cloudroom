import {
  getProjectPathValidationMessage,
  mcpScopeSchema,
  normalizeProjectPathInput,
  type ProjectExecutionDefaults,
  type ProjectMcpServerEntry,
  projectExecutionDefaultsSchema,
  projectSchema,
  type ProjectSource,
  type gitBranchOptionsSchema,
  type GitSourceInspection,
  projectSourceSchema,
  type PromptHistoryEntry,
  threadListEntrySchema,
} from "@cloudroom/domain";
import { count, flag, nonEmpty, num, text } from "@cloudroom/domain/shapes";
import { z } from "zod";
import {
  branchListQuerySchema,
  gitBranchNameSchema,
  pathListIncludeQueryValueSchema as include,
  rejectMultipleWorkspaceSelectors,
  type WorkspaceFileListResponse,
  type WorkspacePathListResponse,
} from "./shared.js";
import { del, get, patch, post } from "@cloudroom/host-daemon-contract/routes";
import type { ApiError } from "./errors.js";

const boolParam = z.enum(["true", "false"]);
const projectPath = nonEmpty
  .transform(normalizeProjectPathInput)
  .superRefine((path, context) => {
    const message = getProjectPathValidationMessage(path);
    if (message) context.addIssue({ code: "custom", message });
  });

const localSource = z.strictObject({
  hostId: nonEmpty,
  type: z.literal("local_path"),
  path: projectPath,
});

export const createProjectSourceRequestSchema = z.discriminatedUnion("type", [
  localSource,
  z.strictObject({
    hostId: nonEmpty,
    type: z.literal("clone"),
    targetPath: projectPath.optional(),
    remoteUrl: text.trim().min(1).optional(),
  }),
]);
export type CreateProjectSourceRequest = z.infer<
  typeof createProjectSourceRequestSchema
>;

const createProjectRequestSchema = z.object({
  name: nonEmpty,
  source: localSource,
});
export type CreateProjectRequest = z.infer<typeof createProjectRequestSchema>;

const updateProjectRequestSchema = z
  .object({
    name: nonEmpty.optional(),
    hidden: flag.optional(),
    gitRemoteUrl: text.trim().min(1).optional(),
    mcpConfig: mcpScopeSchema.nullable().optional(),
  })
  .refine(
    (changes) => Object.values(changes).some((value) => value !== undefined),
    "At least one field must be provided",
  );
export type UpdateProjectRequest = z.infer<typeof updateProjectRequestSchema>;
export const updateProjectSourceRequestSchema = z
  .strictObject({
    type: z.literal("local_path"),
    path: projectPath.optional(),
    isDefault: z.literal(true).optional(),
  })
  .refine(
    ({ path, isDefault }) => path !== undefined || isDefault !== undefined,
    "At least one field besides type must be provided",
  );
export type UpdateProjectSourceRequest = z.infer<
  typeof updateProjectSourceRequestSchema
>;

const reorderProjectRequestSchema = z.object({
  previousProjectId: nonEmpty.nullable(),
  nextProjectId: nonEmpty.nullable(),
});
export type ReorderProjectRequest = z.infer<typeof reorderProjectRequestSchema>;

export const threadSectionSchema = z.strictObject({
  id: text,
  name: nonEmpty,
  createdAt: num,
  updatedAt: num,
});
export type ThreadSectionResponse = z.infer<typeof threadSectionSchema>;
const createThreadSectionRequestSchema = z.strictObject({ name: nonEmpty });
export type CreateThreadSectionRequest = z.infer<
  typeof createThreadSectionRequestSchema
>;
const updateThreadSectionRequestSchema = z.strictObject({
  id: nonEmpty,
  name: nonEmpty,
});
export type UpdateThreadSectionRequest = z.infer<
  typeof updateThreadSectionRequestSchema
>;
const deleteThreadSectionRequestSchema = z.strictObject({ id: nonEmpty });
export type DeleteThreadSectionRequest = z.infer<
  typeof deleteThreadSectionRequestSchema
>;
export const threadSectionMutationResponseSchema = z.strictObject({
  id: nonEmpty,
  name: nonEmpty,
  updatedThreadCount: count,
});
export type ThreadSectionMutationResponse = z.infer<
  typeof threadSectionMutationResponseSchema
>;

export const projectListIncludeOptionSchema = z.enum(["threads"]);
export type ProjectListIncludeOption = z.infer<
  typeof projectListIncludeOptionSchema
>;
const projectListQuerySchema = z.object({
  include: nonEmpty
    .refine(
      (list) =>
        list
          .split(",")
          .every(
            (part) => projectListIncludeOptionSchema.safeParse(part).success,
          ),
      "Invalid include",
    )
    .optional(),
  includePersonal: boolParam.optional(),
  hidden: boolParam.optional(),
});
export type ProjectListQuery = z.infer<typeof projectListQuerySchema>;

const emptyAs =
  <T>(missing: T) =>
  (value: unknown) =>
    value === "" ? missing : value;

const workspaceQuery = z
  .object({
    hostId: nonEmpty.optional(),
    environmentId: z.preprocess(emptyAs(undefined), nonEmpty.optional()),
  })
  .superRefine(rejectMultipleWorkspaceSelectors);

export const projectFilesQuerySchema = workspaceQuery.safeExtend(
  branchListQuerySchema.shape,
);
export type ProjectFilesQuery = z.infer<typeof projectFilesQuerySchema>;
export type ProjectWorkspaceRoutingQuery = Pick<
  ProjectFilesQuery,
  "hostId" | "environmentId"
>;

const projectPathsQuerySchema = projectFilesQuerySchema.safeExtend({
  includeFiles: include,
  includeDirectories: include,
});
export type ProjectPathsQuery = z.infer<typeof projectPathsQuerySchema>;

const projectFileContentQuerySchema = workspaceQuery.safeExtend({
  path: nonEmpty,
});
export type ProjectFileContentQuery = z.infer<
  typeof projectFileContentQuerySchema
>;

export const projectBranchesQuerySchema = z.strictObject({
  ...branchListQuerySchema.shape,
  hostId: nonEmpty,
  selectedBranch: gitBranchNameSchema.optional(),
});
export type ProjectBranchesQuery = z.infer<typeof projectBranchesQuerySchema>;
export type ProjectBranchesResponse = GitSourceInspection &
  z.infer<typeof gitBranchOptionsSchema> & {
    defaultWorktreeBaseBranch: string | null;
  };

type ProjectAttachmentUploadForm = Record<"file", Blob>;

export const uploadedPromptAttachmentSchema = z.object({
  type: z.enum(["localImage", "localFile"]),
  path: text,
  name: text,
  mimeType: text.optional(),
  sizeBytes: num,
});
export type UploadedPromptAttachment = z.infer<
  typeof uploadedPromptAttachmentSchema
>;

const copyProjectAttachmentsRequestSchema = z.strictObject({
  sourceProjectId: nonEmpty,
  paths: z.array(nonEmpty).min(1).max(100),
});
export type CopyProjectAttachmentsRequest = z.infer<
  typeof copyProjectAttachmentsRequestSchema
>;

export const promptHistoryQuerySchema = branchListQuerySchema.pick({
  limit: true,
});
export type PromptHistoryQuery = z.infer<typeof promptHistoryQuerySchema>;
export type PromptHistoryResponse = PromptHistoryEntry[];

const providerCommand = z.object({
  name: text,
  source: z.enum(["skill", "command"]),
  origin: z.enum(["builtin", "project", "user"]),
  description: text.nullable(),
  argumentHint: text.nullable(),
  pluginId: nonEmpty.optional(),
  /** Recency-weighted uses in sent prompts. Breaks ranking ties in the slash menu. */
  usage: num.nonnegative().optional(),
  /** The provider that runs its own command, like Antigravity's `/swarm`. */
  harness: nonEmpty.optional(),
});
export const commandListResponseSchema = z.object({
  commands: z.array(providerCommand),
});
export type CommandListResponse = z.infer<typeof commandListResponseSchema>;
export type ProviderCommand = CommandListResponse["commands"][number];

export const projectCommandsQuerySchema = workspaceQuery
  .safeExtend({
    provider: nonEmpty,
    /** A Cloud thread: its sandbox's repo skills join the list (#2629). */
    threadId: nonEmpty.optional(),
  })
  .strict();
export type ProjectCommandsQuery = z.infer<typeof projectCommandsQuerySchema>;

/** Cloudroom's own slash commands. A built-in plugin holds each one's rules (docs/scopes/swarm.md), except
 *  `/experiment`'s: it locks its thread, so it can't be switched off (docs/scopes/experiments.md). */
export const CLOUDROOM_COMMANDS = [
  {
    name: "swarm",
    source: "command",
    origin: "builtin",
    description: "Run a team of agents on one task",
    argumentHint: "<task>",
    pluginId: "swarm",
  },
  {
    name: "experiment",
    source: "command",
    origin: "builtin",
    description: "Reads your code. Can’t push. No API keys.",
    argumentHint: "<task>",
  },
] as const satisfies readonly ProviderCommand[];

/** Says no to a skill, the user's own command, and a harness's own command of the same name. */
export function isCloudroomCommand(resource: {
  kind: string;
  source?: string;
  origin?: string;
  name?: string;
  harness?: string;
}): boolean {
  const { kind, source, origin, name, harness = "cloudroom" } = resource;
  return (
    kind === "command" &&
    source === "command" &&
    origin === "builtin" &&
    harness === "cloudroom" &&
    CLOUDROOM_COMMANDS.some((command) => command.name === name)
  );
}

/** Text where a slash starts no command. */
const NOT_PLAIN_TEXT = new RegExp(
  [
    /<context(?:\s[^>]*)?>[^]*?(?:<\/context\s*>|(?![^]))/u, // a quoted reply
    /(?<![^\n])[ \t]*>[^\n]*/u, // a blockquote
    // A code block runs to its closing line, inline code to its closing ticks or a blank line.
    /(?<![^\n])[ \t]*(?<fence>`{3,})[^`\n]*(?![^\n])(?:[^]*?\n[ \t]*\k<fence>`*[ \t\r]*(?![^\n])|[^]*)/u,
    /(?<![^\n])[ \t]*(?<tildes>~{3,})[^\n]*(?:[^]*?\n[ \t]*\k<tildes>~*[ \t\r]*(?![^\n])|[^]*)/u,
    /(?<ticks>`+)(?!`)(?:[^]*?(?<!`)\k<ticks>(?!`)|[^]*?\n\r?\n|[^]*)/u,
    // Quotes end with their line. An apostrophe inside a word is no quote.
    /"(?:\\[^\n]|[^"\n])*"?|“(?:\\[^\n]|[^”\n])*”?|‘(?:\\[^\n]|[^’\n])*’?/u,
    /(?<![\p{L}\p{N}_])'(?:\\[^\n]|[^'\n]|(?<=[\p{L}\p{N}_])'(?=[\p{L}\p{N}_]))*'?/u,
  ]
    .map((pattern) => pattern.source)
    .join("|"),
  "giu",
);

/** The `/command` spans that stand alone in plain text. */
export function findStandaloneSlashCommands(
  text: string,
  pattern = /(?<!\S)\/([a-z][a-z0-9-]*)(?!\S)/g,
): Array<{ name: string; start: number; end: number }> {
  const plain = text
    // Rare letters like 𠮷 are two signs here, not a letter.
    .replace(/[\u{10000}-\u{10FFFF}]/gu, "##")
    .replace(NOT_PLAIN_TEXT, (part) => part.replace(/\S/g, "#"));
  return [...plain.matchAll(pattern)].map(
    ({ 0: command, 1: name = "", index }) => ({
      name,
      start: index,
      end: index + command.length,
    }),
  );
}

/** The slash menu's sections, in the order it shows them. */
const sectionRanks = {
  "agent-command": 0,
  skill: 1,
  "project-command": 2,
  "user-command": 3,
};
export type ProviderCommandSection = keyof typeof sectionRanks;

export function providerCommandSection({
  source,
  origin,
}: Pick<ProviderCommand, "source" | "origin">): ProviderCommandSection {
  if (origin === "builtin") return "agent-command";
  if (source === "skill") return "skill";
  return origin === "project" ? "project-command" : "user-command";
}

export const providerCommandSectionRank = (
  command: Pick<ProviderCommand, "source" | "origin">,
): number => sectionRanks[providerCommandSection(command)];

const skillId = text.regex(/^skill_[a-f0-9]{64}$/u);
const revision = text.regex(/^[a-f0-9]{64}$/u);
const skillEnvironment = z.preprocess(emptyAs(null), nonEmpty.nullable());

export const editableSkillScopeSchema = z.enum([
  "room-user",
  "room-project",
  "provider-user",
  "provider-project",
]);
export type EditableSkillScope = z.infer<typeof editableSkillScopeSchema>;

const skillSummary = z.object({
  id: skillId,
  name: text,
  description: text.nullable(),
  provider: nonEmpty.nullable(),
  scope: z.enum([
    "room-builtin",
    ...editableSkillScopeSchema.options,
    "shared-user",
    "shared-project",
    "plugin",
  ]),
  pluginId: nonEmpty.nullable(),
  filePath: text,
  manageable: flag,
  registrySkillId: nonEmpty.nullable(),
  /** Linked skills: the skill folder with symlinks resolved. */
  realDirectoryPath: text.optional(),
});
export type SkillSummary = z.infer<typeof skillSummary>;
export type SkillScope = SkillSummary["scope"];
export type SkillProvider = string;

export const skillListResponseSchema = z.object({
  skills: z.array(skillSummary),
});
export type SkillListResponse = z.infer<typeof skillListResponseSchema>;

const projectSkillFilesQuerySchema = z.object({
  skillId,
  environmentId: skillEnvironment,
});
export const skillFilesResponseSchema = z.object({
  files: z.array(nonEmpty),
  truncated: flag,
});
export type SkillFilesResponse = z.infer<typeof skillFilesResponseSchema>;

export const skillContentResponseSchema = z.object({ content: text, revision });
export type SkillContentResponse = z.infer<typeof skillContentResponseSchema>;

const deleteSkillRequestSchema = z.strictObject({
  skillId,
  environmentId: nonEmpty.nullable(),
});
export type DeleteSkillRequest = z.infer<typeof deleteSkillRequestSchema>;
export const projectResponseSchema = projectSchema.extend({
  sources: z.array(projectSourceSchema),
});
export type ProjectResponse = z.infer<typeof projectResponseSchema>;

const threads = z.array(threadListEntrySchema);
const projectWithThreads = z.object({
  ...projectResponseSchema.shape,
  threads,
  defaultExecutionOptions: projectExecutionDefaultsSchema.nullable(),
});

export const sidebarBootstrapResponseSchema = z.object({
  sections: z.array(threadSectionSchema),
  projects: z.array(projectWithThreads),
  personalProject: projectWithThreads,
  mentionableHiddenThreads: threads.optional(),
});
export type SidebarBootstrapResponse = z.infer<
  typeof sidebarBootstrapResponseSchema
>;
export type ProjectWithThreadsResponse =
  SidebarBootstrapResponse["personalProject"];

export const projectRoutes = {
  list: get("/projects", { query: projectListQuerySchema.optional() }).reply<
    ProjectResponse[] | ProjectWithThreadsResponse[]
  >(),
  create: post("/projects", { json: createProjectRequestSchema }).reply<
    ProjectResponse,
    201
  >(),
  sidebarBootstrap: get("/sidebar-bootstrap").reply<SidebarBootstrapResponse>(),
  get: get("/projects/:id").reply<ProjectResponse>(),
  update: patch("/projects/:id", {
    json: updateProjectRequestSchema,
  }).reply<ProjectResponse>(),
  delete: del("/projects/:id").reply<{ ok: true }>(),
  reorder: patch("/projects/:id/order", {
    json: reorderProjectRequestSchema,
  }).reply<ProjectResponse[]>(),
  defaultExecutionOptions: get("/projects/:id/default-execution-options", {
    query: z.object({}),
  }).reply<ProjectExecutionDefaults | null>(),
  mcpServers: get("/projects/:id/mcp-servers").reply<{
    servers: ProjectMcpServerEntry[];
  }>(),
  promptHistory: get("/projects/:id/prompt-history", {
    query: promptHistoryQuerySchema.optional(),
  }).reply<PromptHistoryResponse>(),
  createSource: post("/projects/:id/sources", {
    json: createProjectSourceRequestSchema,
  }).reply<ProjectSource, 201>(),
  updateSource: patch("/projects/:id/sources/:sourceId", {
    json: updateProjectSourceRequestSchema,
  }).reply<ProjectSource>(),
  deleteSource: del("/projects/:id/sources/:sourceId").reply<{ ok: true }>(),
  files: get("/projects/:id/files", {
    query: projectFilesQuerySchema,
  }).reply<WorkspaceFileListResponse>(),
  fileContent: get("/projects/:id/files/content", {
    query: projectFileContentQuerySchema,
  }).reply<Uint8Array, 200, "binary">(),
  logo: get("/projects/:id/logo").reply<Uint8Array, 200, "binary">(),
  paths: get("/projects/:id/paths", {
    query: projectPathsQuerySchema,
  }).reply<WorkspacePathListResponse>(),
  commands: get("/projects/:id/commands", {
    query: projectCommandsQuerySchema,
  }).reply<CommandListResponse>(),
  skills: get("/projects/:id/skills", {
    query: z.object({ environmentId: skillEnvironment }),
  }).reply<SkillListResponse>(),
  deleteSkill: del("/projects/:id/skills", {
    json: deleteSkillRequestSchema,
  }).reply<{ deletedPath: string }>(),
  skillContent: get("/projects/:id/skills/content", {
    query: projectSkillFilesQuerySchema.extend({ path: nonEmpty.max(4096) }),
  }).reply<SkillContentResponse>(),
  skillFiles: get("/projects/:id/skills/files", {
    query: projectSkillFilesQuerySchema,
  }).reply<SkillFilesResponse>(),
  updateSkill: patch("/projects/:id/skills/content", {
    json: deleteSkillRequestSchema.extend({
      content: nonEmpty.max(1_000_000),
      revision,
    }),
  }).reply<{ filePath: string; revision: string }>(),
  branches: get("/projects/:id/branches", {
    query: projectBranchesQuerySchema,
  }).reply<ProjectBranchesResponse>(),
  branchOptions: get("/projects/:id/branch-options", {
    query: projectBranchesQuerySchema,
  }).reply<ProjectBranchesResponse>(),
  uploadAttachment: post("/projects/:id/attachments", {
    form: {} as ProjectAttachmentUploadForm,
  }).reply<UploadedPromptAttachment, 201>(),
  copyAttachments: post("/projects/:id/attachments/copy", {
    json: copyProjectAttachmentsRequestSchema,
  }).reply<{ ok: true }>(),
  attachmentContent: get("/projects/:id/attachments/content", {
    query: z.object({ path: nonEmpty }),
  }).reply<Uint8Array, 200, "binary">(),
};

export const threadSectionRoutes = {
  create: post("/thread-sections", {
    json: createThreadSectionRequestSchema,
  }).replies<[ThreadSectionResponse, 201, "json"] | [ApiError, 409, "json"]>(),
  update: patch("/thread-sections", {
    json: updateThreadSectionRequestSchema,
  }).replies<
    | [ThreadSectionMutationResponse, 200, "json"]
    | [ApiError, 404, "json"]
    | [ApiError, 409, "json"]
  >(),
  delete: del("/thread-sections", {
    json: deleteThreadSectionRequestSchema,
  }).replies<
    [ThreadSectionMutationResponse, 200, "json"] | [ApiError, 404, "json"]
  >(),
};
