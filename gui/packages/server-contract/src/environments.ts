import {
  type Environment,
  environmentStatusSchema,
  type gitBranchOptionsSchema,
  rawDiffFileStatSchema,
  threadGitDiffResponseSchema,
  type ThreadPullRequest,
  workspaceDiffTargetSchema,
  workspaceStatusSchema,
} from "@cloudroom/domain";
import { flag, nonEmpty, text } from "@cloudroom/domain/shapes";
import { workspaceResolutionFailureSchema } from "@cloudroom/host-daemon-contract";
import { z } from "zod";
import {
  branchListQuerySchema,
  environmentProviderInstanceKeySchema,
  gitBranchNameSchema,
  pathListIncludeQueryValueSchema as include,
  type WorkspacePathListResponse,
} from "./shared.js";
import { del, get, patch, post } from "@cloudroom/host-daemon-contract/routes";
import type { ApiError } from "./errors.js";

export { gitBranchOptionsSchema as environmentDiffBranchesResponseSchema } from "@cloudroom/domain";

export const DIFF_PATCH_MAX_PATHS_PER_REQUEST = 50;

const ok = z.literal(true);
const mergeBaseBranch = z
  .string("A merge base branch is required")
  .pipe(gitBranchNameSchema);
const digits = text.regex(/^\d+$/).optional();
const sha = text.regex(/^[0-9a-f]{4,40}$/iu);

const listEnvironmentsQuerySchema = z.object({
  projectId: nonEmpty.optional(),
  environmentProviderId: nonEmpty.optional(),
  hostId: nonEmpty.optional(),
  instanceKey: environmentProviderInstanceKeySchema.optional(),
  path: nonEmpty.optional(),
  status: environmentStatusSchema.optional(),
  limit: digits,
  offset: digits,
});
export const updateEnvironmentRequestSchema = z
  .object({
    mergeBaseBranch: gitBranchNameSchema.nullable().optional(),
    name: text.trim().min(1).max(80).nullable().optional(),
  })
  .refine(
    (changes) => Object.values(changes).some((value) => value !== undefined),
    "At least one field must be provided",
  );
export type UpdateEnvironmentRequest = z.infer<
  typeof updateEnvironmentRequestSchema
>;

export type EnvironmentDiffBranchesResponse = z.infer<
  typeof gitBranchOptionsSchema
>;
export const environmentDiffBranchesQuerySchema = z.object({
  ...branchListQuerySchema.shape,
  selectedBranch: gitBranchNameSchema.optional(),
});
export type EnvironmentDiffBranchesQuery = z.infer<
  typeof environmentDiffBranchesQuerySchema
>;
const environmentPathsQuerySchema = branchListQuerySchema.extend({
  includeFiles: include,
  includeDirectories: include,
});
export type EnvironmentPathsQuery = z.infer<typeof environmentPathsQuerySchema>;
export const environmentDiffQuerySchema = z.discriminatedUnion("target", [
  z.object({ target: z.literal("uncommitted") }),
  z.object({ target: z.literal("branch_committed"), mergeBaseBranch }),
  z.object({ target: z.literal("all"), mergeBaseBranch }),
  z.object({ target: z.literal("commit"), sha }),
]);
export type EnvironmentDiffQuery = z.infer<typeof environmentDiffQuerySchema>;

const file = { path: nonEmpty, side: z.enum(["old", "new"]) };
const mergeBaseRef = sha;

export const environmentDiffFileQuerySchema = z.discriminatedUnion("target", [
  z.object({ target: z.literal("uncommitted"), ...file }),
  z.object({ target: z.literal("branch_committed"), mergeBaseRef, ...file }),
  z.object({ target: z.literal("all"), mergeBaseRef, ...file }),
  z.object({ target: z.literal("commit"), sha, ...file }),
]);
export type EnvironmentDiffFileQuery = z.infer<
  typeof environmentDiffFileQuerySchema
>;
export type EnvironmentDiffFileResponse = {
  path: string;
  content: string;
  contentEncoding: "base64" | "utf8";
  mimeType?: string | undefined;
  sizeBytes: number;
};

export type EnvironmentArchiveThreadsResponse = {
  ok: true;
  archivedThreadIds: string[];
};

const pullRequestMergeMethodSchema = z.enum(["merge", "squash", "rebase"]);

export const environmentActionRequestSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("commit") }),
  z.strictObject({ action: z.literal("pull_request_ready") }),
  z.strictObject({
    action: z.literal("pull_request_merge"),
    options: z.strictObject({ method: pullRequestMergeMethodSchema }),
  }),
  z.strictObject({ action: z.literal("pull_request_draft") }),
]);
export type EnvironmentActionRequest = z.infer<
  typeof environmentActionRequestSchema
>;

const done = <Action extends string>(action: Action) =>
  z.object({ ok, action: z.literal(action), message: nonEmpty });

export const commitActionResponseSchema = z.object({
  ok,
  action: z.literal("commit"),
  message: nonEmpty,
  commitSha: nonEmpty,
  commitSubject: nonEmpty,
});
export type CommitActionResponse = z.infer<typeof commitActionResponseSchema>;
export const pullRequestReadyActionResponseSchema = done("pull_request_ready");
export type PullRequestReadyActionResponse = z.infer<
  typeof pullRequestReadyActionResponseSchema
>;
export const pullRequestMergeActionResponseSchema = z.object({
  ok,
  action: z.literal("pull_request_merge"),
  method: pullRequestMergeMethodSchema,
  message: nonEmpty,
});
export type PullRequestMergeActionResponse = z.infer<
  typeof pullRequestMergeActionResponseSchema
>;
export type PullRequestMergeMethod = PullRequestMergeActionResponse["method"];
export const pullRequestDraftActionResponseSchema = done("pull_request_draft");
export type PullRequestDraftActionResponse = z.infer<
  typeof pullRequestDraftActionResponseSchema
>;

export const environmentActionResponseSchema = z.discriminatedUnion("action", [
  commitActionResponseSchema,
  pullRequestReadyActionResponseSchema,
  pullRequestMergeActionResponseSchema,
  pullRequestDraftActionResponseSchema,
]);
export type EnvironmentActionResponse = z.infer<
  typeof environmentActionResponseSchema
>;

export const environmentActionApiErrorSchema = z.object({
  code: nonEmpty,
  message: text,
  details: z
    .object({
      kind: z.literal("workspace_unavailable"),
      failure: workspaceResolutionFailureSchema,
    })
    .optional(),
  retryable: flag.optional(),
});
type EnvironmentActionApiError = z.infer<
  typeof environmentActionApiErrorSchema
>;

/** Any answer about a workspace says why when it has nothing to show. */
const workspaceAnswer = <Shape extends z.ZodRawShape>(shape: Shape) =>
  z.discriminatedUnion("outcome", [
    z.strictObject({ outcome: z.literal("available"), ...shape }),
    z.strictObject({
      outcome: z.literal("not_applicable"),
      reason: z.enum(["non_git_environment"]),
      message: nonEmpty,
    }),
    z.strictObject({
      outcome: z.literal("unavailable"),
      failure: workspaceResolutionFailureSchema,
    }),
  ]);

export const environmentStatusQuerySchema = z
  .object({ mergeBaseBranch })
  .partial();
export type EnvironmentStatusQuery = z.infer<
  typeof environmentStatusQuerySchema
>;
export const environmentStatusResponseSchema = workspaceAnswer({
  workspace: workspaceStatusSchema,
});
export type EnvironmentStatusResponse = z.infer<
  typeof environmentStatusResponseSchema
>;

export type EnvironmentPullRequestResponse =
  | { outcome: "available"; pullRequest: ThreadPullRequest }
  | { outcome: "absent" }
  | { outcome: "unavailable"; message: string };

export const environmentDiffResponseSchema = workspaceAnswer({
  diff: threadGitDiffResponseSchema,
});
export type EnvironmentDiffResponse = z.infer<
  typeof environmentDiffResponseSchema
>;

const changeKinds = {
  A: "added",
  M: "modified",
  D: "deleted",
  R: "renamed",
  C: "copied",
  T: "type_changed",
} as const;
export type GitDiffFileChangeKind =
  (typeof changeKinds)[keyof typeof changeKinds];

export function letterToChangeKind(status: {
  letter: string;
}): GitDiffFileChangeKind {
  const { letter } = status;
  const found = Object.entries(changeKinds).find(([key]) => key === letter);
  if (!found) throw new Error(`Unrecognized git name-status letter: ${letter}`);
  return found[1];
}

export const diffPatchEntrySchema = z.object({
  path: text,
  patch: text,
  truncated: flag,
  /** Why the file has no patch, as when a partial clone lacks its content. */
  error: text.optional(),
});
export type DiffPatchEntry = z.infer<typeof diffPatchEntrySchema>;

const { additions, deletions, binary, origin } = rawDiffFileStatSchema.shape;
const loadMode = z.enum(["auto", "on_demand", "too_large"]);
const diffFile = z.object({
  path: text,
  previousPath: text.nullable(),
  changeKind: z.enum(Object.values(changeKinds)),
  additions,
  deletions,
  binary,
  origin,
  loadMode,
});
export type DiffFileEntry = z.infer<typeof diffFile>;

export const environmentDiffFilesResponseSchema = workspaceAnswer({
  files: z.array(diffFile),
  truncated: flag,
  shortstat: text,
  mergeBaseRef: text.nullable(),
  initialPatches: z.array(diffPatchEntrySchema),
});
export type EnvironmentDiffFilesResponse = z.infer<
  typeof environmentDiffFilesResponseSchema
>;

export const environmentDiffPatchRequestSchema = z.strictObject({
  target: workspaceDiffTargetSchema,
  paths: z.array(nonEmpty).min(1).max(DIFF_PATCH_MAX_PATHS_PER_REQUEST),
});
export type EnvironmentDiffPatchRequest = z.infer<
  typeof environmentDiffPatchRequestSchema
>;
export const environmentDiffPatchResponseSchema = workspaceAnswer({
  patches: z.array(diffPatchEntrySchema),
});
export type EnvironmentDiffPatchResponse = z.infer<
  typeof environmentDiffPatchResponseSchema
>;

export const environmentRoutes = {
  list: get("/environments", {
    query: listEnvironmentsQuerySchema.optional(),
  }).reply<Environment[]>(),
  delete: del("/environments/:id").replies<
    | [{ ok: true }, 200, "json"]
    | [ApiError, 404, "json"]
    | [ApiError, 409, "json"]
  >(),
  get: get("/environments/:id").replies<
    [Environment, 200, "json"] | [ApiError, 404, "json"]
  >(),
  update: patch("/environments/:id", {
    json: updateEnvironmentRequestSchema,
  }).reply<Environment>(),
  status: get("/environments/:id/status", {
    query: environmentStatusQuerySchema,
  }).reply<EnvironmentStatusResponse>(),
  pullRequest: get(
    "/environments/:id/pull-request",
  ).reply<EnvironmentPullRequestResponse>(),
  diff: get("/environments/:id/diff", {
    query: environmentDiffQuerySchema,
  }).reply<EnvironmentDiffResponse>(),
  diffFiles: get("/environments/:id/diff/files", {
    query: environmentDiffQuerySchema,
  }).reply<EnvironmentDiffFilesResponse>(),
  diffPatch: post("/environments/:id/diff/patch", {
    json: environmentDiffPatchRequestSchema,
  }).reply<EnvironmentDiffPatchResponse>(),
  diffFile: get("/environments/:id/diff/file", {
    query: environmentDiffFileQuerySchema,
  }).reply<EnvironmentDiffFileResponse>(),
  diffBranches: get("/environments/:id/diff/branches", {
    query: environmentDiffBranchesQuerySchema,
  }).reply<EnvironmentDiffBranchesResponse>(),
  paths: get("/environments/:id/paths", {
    query: environmentPathsQuerySchema,
  }).reply<WorkspacePathListResponse>(),
  actions: post("/environments/:id/actions", {
    json: environmentActionRequestSchema,
  }).replies<
    | [EnvironmentActionResponse, 200, "json"]
    | [EnvironmentActionApiError, 409, "json"]
    | [ApiError, 404, "json"]
  >(),
  archiveThreads: post(
    "/environments/:id/archive-threads",
  ).reply<EnvironmentArchiveThreadsResponse>(),
};
