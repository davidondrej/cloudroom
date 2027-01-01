import { z } from "zod";
import {
  environmentSchema,
  type Environment,
  type EnvironmentStatus,
  type ProjectExecutionDefaults,
  type ProjectMcpServerEntry,
  type ProjectSource,
} from "@cloudroom/domain";
import {
  commitActionResponseSchema,
  pullRequestDraftActionResponseSchema,
  pullRequestMergeActionResponseSchema,
  pullRequestReadyActionResponseSchema,
  updateEnvironmentRequestSchema,
  uploadedPromptAttachmentSchema,
  type CommandListResponse,
  type CommitActionResponse,
  type CopyProjectAttachmentsRequest,
  type CreateFilePreviewResponse,
  type CreateProjectRequest,
  type CreateProjectSourceRequest,
  type CreateTerminalRequest,
  type EnvironmentArchiveThreadsResponse,
  type EnvironmentDiffBranchesQuery,
  type EnvironmentDiffBranchesResponse,
  type EnvironmentDiffFileQuery,
  type EnvironmentDiffFileResponse,
  type EnvironmentDiffFilesResponse,
  type EnvironmentDiffPatchRequest,
  type EnvironmentDiffPatchResponse,
  type EnvironmentDiffQuery,
  type EnvironmentDiffResponse,
  type EnvironmentPathsQuery,
  type EnvironmentPullRequestResponse,
  type EnvironmentStatusQuery,
  type EnvironmentStatusResponse,
  type HostFileListResponse,
  type HostFileReadResponse,
  type HostFileWriteResponse,
  type HostMkdirResponse,
  type HostMovePathResponse,
  type HostPathListResponse,
  type HostRemovePathResponse,
  type ProjectBranchesQuery,
  type ProjectBranchesResponse,
  type ProjectCommandsQuery,
  type ProjectFileContentQuery,
  type ProjectFilesQuery,
  type ProjectListQuery,
  type ProjectPathsQuery,
  type ProjectResponse,
  type ProjectWithThreadsResponse,
  type PromptHistoryQuery,
  type PromptHistoryResponse,
  type PullRequestDraftActionResponse,
  type PullRequestMergeActionResponse,
  type PullRequestMergeMethod,
  type PullRequestReadyActionResponse,
  type ReorderProjectRequest,
  type SidebarBootstrapResponse,
  type SystemEnvironmentProvider,
  type TerminalInputRequest,
  type TerminalListQuery,
  type TerminalListResponse,
  type TerminalOutputQuery,
  type TerminalOutputResponse,
  type TerminalResizeRequest,
  type TerminalSession,
  type UpdateEnvironmentRequest,
  type UpdateProjectRequest,
  type UpdateProjectSourceRequest,
  type UpdateTerminalRequest,
  type UploadedPromptAttachment,
  type WorkspaceFileListResponse,
  type WorkspacePathListResponse,
} from "@cloudroom/server-contract";
import { encodeBase64 } from "../http.js";
import { stripUndefined, withSignal, type CreateSdkAreaArgs } from "./common.js";

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

export interface ProjectListArgs {
  include?: ProjectListQuery["include"];
  includePersonal?: boolean;
  hidden?: boolean;
  signal?: AbortSignal;
}

export interface ProjectCreateArgs extends CreateProjectRequest {}
export interface ProjectGetArgs {
  projectId: string;
  signal?: AbortSignal;
}
export interface ProjectUpdateArgs extends UpdateProjectRequest {
  projectId: string;
}
export interface ProjectDeleteArgs {
  projectId: string;
}
export interface ProjectReorderArgs extends ReorderProjectRequest {
  projectId: string;
}
export interface ProjectPromptHistoryArgs extends PromptHistoryQuery {
  projectId: string;
  signal?: AbortSignal;
}

export type ProjectWorkspaceRoutingArgs =
  | { environmentId: string; hostId?: never }
  | { environmentId?: never; hostId: string }
  | { environmentId?: never; hostId?: never };

export type ProjectFilesArgs = ProjectWorkspaceRoutingArgs &
  Omit<ProjectFilesQuery, "environmentId" | "hostId"> & { projectId: string; signal?: AbortSignal };
export type ProjectPathsArgs = ProjectWorkspaceRoutingArgs &
  Omit<ProjectPathsQuery, "environmentId" | "hostId"> & { projectId: string; signal?: AbortSignal };
export type ProjectCommandsArgs = ProjectWorkspaceRoutingArgs &
  Omit<ProjectCommandsQuery, "environmentId" | "hostId"> & { projectId: string; signal?: AbortSignal };
export type ProjectFileContentArgs = ProjectWorkspaceRoutingArgs &
  Omit<ProjectFileContentQuery, "environmentId" | "hostId"> & { projectId: string; signal?: AbortSignal };

export interface ProjectBranchesArgs extends ProjectBranchesQuery {
  projectId: string;
  signal?: AbortSignal;
}
export interface ProjectDefaultExecutionOptionsArgs {
  projectId: string;
  signal?: AbortSignal;
}
export interface ProjectSidebarBootstrapArgs {
  signal?: AbortSignal;
}

export interface ProjectAttachmentFileLike {
  arrayBuffer(): Promise<ArrayBuffer>;
  readonly name: string;
  readonly type?: string;
}
export type ProjectAttachmentUploadFile = ArrayBuffer | Blob | ProjectAttachmentFileLike | Uint8Array;

export type ProjectAttachmentUploadArgs = { mimeType?: string; projectId: string } & (
  | { clientFile: ProjectAttachmentFileLike; filename?: string }
  | { clientFile: ArrayBuffer | Blob | Uint8Array; filename: string }
);

export interface ProjectAttachmentReadArgs {
  path: string;
  projectId: string;
  signal?: AbortSignal;
}
export interface ProjectAttachmentCopyArgs extends CopyProjectAttachmentsRequest {
  projectId: string;
}
export type ProjectSourceAddArgs = CreateProjectSourceRequest & { projectId: string };
export interface ProjectSourceUpdateArgs extends UpdateProjectSourceRequest {
  projectId: string;
  sourceId: string;
}
export interface ProjectSourceDeleteArgs {
  projectId: string;
  sourceId: string;
}

export type ProjectBranchesResult = ProjectBranchesResponse;
export interface ProjectAttachmentReadResult {
  bytes: Uint8Array;
  mimeType: string;
  sizeBytes: number;
}
export type ProjectAttachmentUploadResult = UploadedPromptAttachment;
export type ProjectCommandsResult = CommandListResponse;
export type ProjectCreateResult = ProjectResponse;
export type ProjectDefaultExecutionOptionsResult = ProjectExecutionDefaults | null;
export type ProjectDeleteResult = { ok: true };
export interface ProjectFileContentResult {
  content: string;
  contentEncoding: "utf8" | "base64";
  mimeType: string;
  sizeBytes: number;
}
export type ProjectFilesResult = WorkspaceFileListResponse;
export type ProjectGetResult = ProjectResponse;
export type ProjectListResult = ProjectResponse[] | ProjectWithThreadsResponse[];
export type ProjectPathsResult = WorkspacePathListResponse;
export type ProjectPromptHistoryResult = PromptHistoryResponse;
export type ProjectReorderResult = ProjectResponse[];
export type ProjectSidebarBootstrapResult = SidebarBootstrapResponse;
export type ProjectSourceAddResult = ProjectSource;
export type ProjectSourceDeleteResult = { ok: true };
export type ProjectSourceUpdateResult = ProjectSource;
export type ProjectUpdateResult = ProjectResponse;

export interface ProjectSourcesArea {
  add(args: ProjectSourceAddArgs): Promise<ProjectSourceAddResult>;
  delete(args: ProjectSourceDeleteArgs): Promise<ProjectSourceDeleteResult>;
  update(args: ProjectSourceUpdateArgs): Promise<ProjectSourceUpdateResult>;
}
export interface ProjectAttachmentsArea {
  copy(args: ProjectAttachmentCopyArgs): Promise<void>;
  read(args: ProjectAttachmentReadArgs): Promise<ProjectAttachmentReadResult>;
  upload(args: ProjectAttachmentUploadArgs): Promise<ProjectAttachmentUploadResult>;
}
export interface ProjectsArea {
  attachments: ProjectAttachmentsArea;
  branches(args: ProjectBranchesArgs): Promise<ProjectBranchesResult>;
  commands(args: ProjectCommandsArgs): Promise<ProjectCommandsResult>;
  create(args: ProjectCreateArgs): Promise<ProjectCreateResult>;
  defaultExecutionOptions(args: ProjectDefaultExecutionOptionsArgs): Promise<ProjectDefaultExecutionOptionsResult>;
  delete(args: ProjectDeleteArgs): Promise<ProjectDeleteResult>;
  fileContent(args: ProjectFileContentArgs): Promise<ProjectFileContentResult>;
  files(args: ProjectFilesArgs): Promise<ProjectFilesResult>;
  get(args: ProjectGetArgs): Promise<ProjectGetResult>;
  list(args?: ProjectListArgs): Promise<ProjectListResult>;
  mcpServers(args: ProjectGetArgs): Promise<{ servers: ProjectMcpServerEntry[] }>;
  paths(args: ProjectPathsArgs): Promise<ProjectPathsResult>;
  promptHistory(args: ProjectPromptHistoryArgs): Promise<ProjectPromptHistoryResult>;
  reorder(args: ProjectReorderArgs): Promise<ProjectReorderResult>;
  sidebarBootstrap(args?: ProjectSidebarBootstrapArgs): Promise<ProjectSidebarBootstrapResult>;
  sources: ProjectSourcesArea;
  update(args: ProjectUpdateArgs): Promise<ProjectUpdateResult>;
}

async function toBlob(clientFile: ProjectAttachmentUploadFile, mimeType: string): Promise<Blob> {
  if (clientFile instanceof Blob && clientFile.type === mimeType) return clientFile;
  if ("arrayBuffer" in clientFile) return new Blob([await clientFile.arrayBuffer()], { type: mimeType });
  if (ArrayBuffer.isView(clientFile)) return new Blob([Uint8Array.from(clientFile).buffer], { type: mimeType });
  return new Blob([clientFile.slice(0)], { type: mimeType });
}

export function createProjectsArea({ transport }: CreateSdkAreaArgs): ProjectsArea {
  const proj = () => transport.api.v1.projects;

  const attachments: ProjectAttachmentsArea = {
    async copy({ projectId, ...json }) {
      await transport.readVoid(proj()[":id"].attachments.copy.$post({ param: { id: projectId }, json }));
    },
    async read({ projectId, path, signal }) {
      const res = await transport.resolve(
        proj()[":id"].attachments.content.$get({ param: { id: projectId }, query: { path } }, ...withSignal(signal)),
      );
      const bytes = new Uint8Array(await res.arrayBuffer());
      return {
        bytes,
        mimeType: res.headers.get("content-type") ?? "application/octet-stream",
        sizeBytes: bytes.byteLength,
      };
    },
    async upload(input) {
      const rawName = input.filename ?? ("name" in input.clientFile && typeof input.clientFile.name === "string" ? input.clientFile.name : undefined);
      if (!rawName || !rawName.trim()) throw new Error("Project attachment filename must not be empty");
      const mime =
        input.mimeType ??
        ("type" in input.clientFile && typeof input.clientFile.type === "string" ? input.clientFile.type : "");
      const form = new FormData();
      form.set("file", await toBlob(input.clientFile, mime), rawName);
      const base = transport.baseUrl.replace(/\/$/u, "");
      const res = await transport.resolve(
        transport.fetch(`${base}/api/v1/projects/${encodeURIComponent(input.projectId)}/attachments`, {
          method: "POST",
          body: form,
        }),
      );
      return uploadedPromptAttachmentSchema.parse(await res.json());
    },
  };

  const sources: ProjectSourcesArea = {
    async add(input) {
      const json: CreateProjectSourceRequest =
        input.type === "local_path"
          ? { hostId: input.hostId, path: input.path, type: "local_path" }
          : {
              hostId: input.hostId,
              type: input.type,
              ...(input.remoteUrl !== undefined ? { remoteUrl: input.remoteUrl } : {}),
              ...(input.targetPath !== undefined ? { targetPath: input.targetPath } : {}),
            };
      return transport.readJson(proj()[":id"].sources.$post({ param: { id: input.projectId }, json }));
    },
    async delete({ projectId, sourceId }) {
      await transport.readVoid(proj()[":id"].sources[":sourceId"].$delete({ param: { id: projectId, sourceId } }));
      return { ok: true };
    },
    async update({ projectId, sourceId, isDefault, path, type }) {
      return transport.readJson(
        proj()[":id"].sources[":sourceId"].$patch({
          param: { id: projectId, sourceId },
          json: { isDefault, path, type },
        }),
      );
    },
  };

  return {
    attachments,
    sources,
    branches: async ({ projectId, signal, ...query }) =>
      transport.readJson(proj()[":id"].branches.$get({ param: { id: projectId }, query }, ...withSignal(signal))),
    commands: async ({ projectId, signal, ...query }) =>
      transport.readJson(proj()[":id"].commands.$get({ param: { id: projectId }, query }, ...withSignal(signal))),
    create: async (json) => transport.readJson(proj().$post({ json })),
    async delete({ projectId }) {
      await transport.readVoid(proj()[":id"].$delete({ param: { id: projectId } }));
      return { ok: true };
    },
    defaultExecutionOptions: async ({ projectId, signal }) =>
      transport.readJson(
        proj()[":id"]["default-execution-options"].$get({ param: { id: projectId }, query: {} }, ...withSignal(signal)),
      ),
    async fileContent({ projectId, signal, ...query }) {
      const res = await transport.resolve(
        proj()[":id"].files.content.$get({ param: { id: projectId }, query }, ...withSignal(signal)),
      );
      const bytes = new Uint8Array(await res.arrayBuffer());
      const enc =
        res.headers.get("x-room-content-encoding") ??
        res.headers.get("x-bb-content-encoding");
      if (enc !== "utf8" && enc !== "base64") {
        throw new Error("Project file response is missing its content encoding");
      }
      return {
        content: enc === "utf8" ? new TextDecoder().decode(bytes) : encodeBase64(bytes),
        contentEncoding: enc,
        mimeType: res.headers.get("content-type") ?? "application/octet-stream",
        sizeBytes: bytes.byteLength,
      };
    },
    files: async ({ projectId, signal, ...query }) =>
      transport.readJson(proj()[":id"].files.$get({ param: { id: projectId }, query }, ...withSignal(signal))),
    get: async ({ projectId, signal }) =>
      transport.readJson(proj()[":id"].$get({ param: { id: projectId } }, ...withSignal(signal))),
    list: async ({ signal, include, includePersonal, hidden } = {}) => {
      const query: ProjectListQuery = {
        ...(include !== undefined ? { include } : {}),
        ...(includePersonal !== undefined ? { includePersonal: includePersonal ? "true" : "false" } : {}),
        ...(hidden !== undefined ? { hidden: hidden ? "true" : "false" } : {}),
      };
      return transport.readJson(proj().$get({ query }, ...withSignal(signal)));
    },
    mcpServers: async ({ projectId, signal }) =>
      transport.readJson(proj()[":id"]["mcp-servers"].$get({ param: { id: projectId } }, ...withSignal(signal))),
    paths: async ({ projectId, signal, ...query }) =>
      transport.readJson(proj()[":id"].paths.$get({ param: { id: projectId }, query }, ...withSignal(signal))),
    promptHistory: async ({ projectId, limit, signal }) =>
      transport.readJson(
        proj()[":id"]["prompt-history"].$get({ param: { id: projectId }, query: { limit } }, ...withSignal(signal)),
      ),
    reorder: async ({ projectId, previousProjectId, nextProjectId }) =>
      transport.readJson(
        proj()[":id"].order.$patch({
          param: { id: projectId },
          json: { previousProjectId, nextProjectId },
        }),
      ),
    sidebarBootstrap: async ({ signal } = {}) =>
      transport.readJson(transport.api.v1["sidebar-bootstrap"].$get({}, ...withSignal(signal))),
    update: async ({ projectId, name, hidden, gitRemoteUrl, mcpConfig }) =>
      transport.readJson(proj()[":id"].$patch({ param: { id: projectId }, json: { name, hidden, gitRemoteUrl, mcpConfig } })),
  };
}

// ---------------------------------------------------------------------------
// Environments
// ---------------------------------------------------------------------------

export interface EnvironmentActionArgs {
  environmentId: string;
}
export interface EnvironmentGetArgs extends EnvironmentActionArgs {
  signal?: AbortSignal;
}

type MergeBaseVal = Exclude<UpdateEnvironmentRequest["mergeBaseBranch"], undefined>;
type EnvNameVal = Exclude<UpdateEnvironmentRequest["name"], undefined>;
export type EnvironmentUpdateArgs = (
  | { mergeBaseBranch: MergeBaseVal; name?: EnvNameVal }
  | { mergeBaseBranch?: MergeBaseVal; name: EnvNameVal }
) & { environmentId: string };

export interface EnvironmentStatusArgs extends EnvironmentStatusQuery {
  environmentId: string;
  signal?: AbortSignal;
}
export type EnvironmentDiffArgs = EnvironmentDiffQuery & { environmentId: string; signal?: AbortSignal };
export type EnvironmentDiffFileArgs = EnvironmentDiffFileQuery & { environmentId: string; signal?: AbortSignal };
export interface EnvironmentDiffBranchesArgs extends EnvironmentDiffBranchesQuery {
  environmentId: string;
  signal?: AbortSignal;
}
export interface EnvironmentCommitArgs {
  environmentId: string;
}
export interface EnvironmentPullRequestMergeArgs {
  environmentId: string;
  method: PullRequestMergeMethod;
}
export type EnvironmentDiffPatchArgs = EnvironmentDiffPatchRequest & { environmentId: string; signal?: AbortSignal };
export interface EnvironmentPathsArgs extends EnvironmentPathsQuery {
  environmentId: string;
  signal?: AbortSignal;
}
export interface EnvironmentListArgs {
  environmentProviderId?: string;
  hostId?: string;
  instanceKey?: string;
  limit?: number;
  offset?: number;
  path?: string;
  projectId?: string;
  signal?: AbortSignal;
  status?: EnvironmentStatus;
}
export interface EnvironmentDeleteArgs {
  environmentId: string;
}
export interface EnvironmentListProvidersArgs {
  projectId?: string;
  hostId?: string;
  signal?: AbortSignal;
}

export type EnvironmentArchiveThreadsResult = EnvironmentArchiveThreadsResponse;
export type EnvironmentCommitResult = CommitActionResponse;
export type EnvironmentDiffResult = EnvironmentDiffResponse;
export type EnvironmentDiffBranchesResult = EnvironmentDiffBranchesResponse;
export type EnvironmentDiffFileResult = EnvironmentDiffFileResponse;
export type EnvironmentDiffFilesResult = EnvironmentDiffFilesResponse;
export type EnvironmentDiffPatchResult = EnvironmentDiffPatchResponse;
export type EnvironmentGetResult = Environment;
export type EnvironmentMarkPullRequestDraftResult = PullRequestDraftActionResponse;
export type EnvironmentMarkPullRequestReadyResult = PullRequestReadyActionResponse;
export type EnvironmentMergePullRequestResult = PullRequestMergeActionResponse;
export type EnvironmentPathsResult = WorkspacePathListResponse;
export type EnvironmentPullRequestResult = EnvironmentPullRequestResponse;
export type EnvironmentStatusResult = EnvironmentStatusResponse;
export type EnvironmentUpdateResult = Environment;
export type EnvironmentListResult = Environment[];
export type EnvironmentDeleteResult = { ok: true };
export type EnvironmentListProvidersResult = SystemEnvironmentProvider[];

export interface EnvironmentsArea {
  archiveThreads(args: EnvironmentActionArgs): Promise<EnvironmentArchiveThreadsResult>;
  commit(args: EnvironmentCommitArgs): Promise<EnvironmentCommitResult>;
  diff(args: EnvironmentDiffArgs): Promise<EnvironmentDiffResult>;
  diffBranches(args: EnvironmentDiffBranchesArgs): Promise<EnvironmentDiffBranchesResult>;
  diffFile(args: EnvironmentDiffFileArgs): Promise<EnvironmentDiffFileResult>;
  diffFiles(args: EnvironmentDiffArgs): Promise<EnvironmentDiffFilesResult>;
  diffPatch(args: EnvironmentDiffPatchArgs): Promise<EnvironmentDiffPatchResult>;
  get(args: EnvironmentGetArgs): Promise<EnvironmentGetResult>;
  list(args?: EnvironmentListArgs): Promise<EnvironmentListResult>;
  listProviders(args?: EnvironmentListProvidersArgs): Promise<EnvironmentListProvidersResult>;
  delete(args: EnvironmentDeleteArgs): Promise<EnvironmentDeleteResult>;
  pullRequest(args: EnvironmentGetArgs): Promise<EnvironmentPullRequestResult>;
  markPullRequestDraft(args: EnvironmentActionArgs): Promise<EnvironmentMarkPullRequestDraftResult>;
  markPullRequestReady(args: EnvironmentActionArgs): Promise<EnvironmentMarkPullRequestReadyResult>;
  mergePullRequest(args: EnvironmentPullRequestMergeArgs): Promise<EnvironmentMergePullRequestResult>;
  paths(args: EnvironmentPathsArgs): Promise<EnvironmentPathsResult>;
  status(args: EnvironmentStatusArgs): Promise<EnvironmentStatusResult>;
  update(args: EnvironmentUpdateArgs): Promise<EnvironmentUpdateResult>;
}

const okSchema = z.object({ ok: z.literal(true) });

function buildDiffQuery(input: EnvironmentDiffArgs): EnvironmentDiffQuery {
  if (input.target === "uncommitted") return { target: "uncommitted" };
  if (input.target === "commit") return { target: "commit", sha: input.sha };
  return { target: input.target, mergeBaseBranch: input.mergeBaseBranch };
}

function buildDiffFileQuery(input: EnvironmentDiffFileArgs): EnvironmentDiffFileQuery {
  if (input.target === "uncommitted") return { path: input.path, side: input.side, target: "uncommitted" };
  if (input.target === "commit") return { path: input.path, sha: input.sha, side: input.side, target: "commit" };
  return { mergeBaseRef: input.mergeBaseRef, path: input.path, side: input.side, target: input.target };
}

export function createEnvironmentsArea({ transport }: CreateSdkAreaArgs): EnvironmentsArea {
  const envs = () => transport.api.v1.environments;
  return {
    archiveThreads: async ({ environmentId }) =>
      transport.readJson(envs()[":id"]["archive-threads"].$post({ param: { id: environmentId } })),
    async commit({ environmentId }) {
      const body = await transport.readJson(
        envs()[":id"].actions.$post({ param: { id: environmentId }, json: { action: "commit" } }),
      );
      return commitActionResponseSchema.parse(body);
    },
    diff: async (input) =>
      transport.readJson(
        envs()[":id"].diff.$get({ param: { id: input.environmentId }, query: buildDiffQuery(input) }, ...withSignal(input.signal)),
      ),
    diffBranches: async ({ environmentId, signal, query, limit, selectedBranch }) =>
      transport.readJson(
        envs()[":id"].diff.branches.$get(
          { param: { id: environmentId }, query: stripUndefined({ query, limit, selectedBranch }) },
          ...withSignal(signal),
        ),
      ),
    diffFile: async (input) =>
      transport.readJson(
        envs()[":id"].diff.file.$get({ param: { id: input.environmentId }, query: buildDiffFileQuery(input) }, ...withSignal(input.signal)),
      ),
    diffFiles: async (input) =>
      transport.readJson(
        envs()[":id"].diff.files.$get({ param: { id: input.environmentId }, query: buildDiffQuery(input) }, ...withSignal(input.signal)),
      ),
    diffPatch: async ({ environmentId, paths, target, signal }) =>
      transport.readJson(
        envs()[":id"].diff.patch.$post({ param: { id: environmentId }, json: { paths, target } }, ...withSignal(signal)),
      ),
    list: async (input) =>
      transport.readJson(
        envs().$get(
          {
            query: stripUndefined({
              projectId: input?.projectId,
              hostId: input?.hostId,
              environmentProviderId: input?.environmentProviderId,
              instanceKey: input?.instanceKey,
              status: input?.status,
              path: input?.path,
              limit: input?.limit === undefined ? undefined : String(input.limit),
              offset: input?.offset === undefined ? undefined : String(input.offset),
            }),
          },
          ...withSignal(input?.signal),
        ),
      ),
    async listProviders(input) {
      const res = await transport.readJson(
        transport.api.v1.system["environment-providers"].$get(
          { query: stripUndefined({ projectId: input?.projectId, hostId: input?.hostId }) },
          ...withSignal(input?.signal),
        ),
      );
      return res.providers;
    },
    async delete({ environmentId }) {
      const body = await transport.readJson(envs()[":id"].$delete({ param: { id: environmentId } }));
      return okSchema.parse(body);
    },
    async get({ environmentId, signal }) {
      const body = await transport.readJson(envs()[":id"].$get({ param: { id: environmentId } }, ...withSignal(signal)));
      return environmentSchema.parse(body);
    },
    pullRequest: async ({ environmentId, signal }) =>
      transport.readJson(envs()[":id"]["pull-request"].$get({ param: { id: environmentId } }, ...withSignal(signal))),
    async markPullRequestDraft({ environmentId }) {
      const body = await transport.readJson(
        envs()[":id"].actions.$post({ param: { id: environmentId }, json: { action: "pull_request_draft" } }),
      );
      return pullRequestDraftActionResponseSchema.parse(body);
    },
    async markPullRequestReady({ environmentId }) {
      const body = await transport.readJson(
        envs()[":id"].actions.$post({ param: { id: environmentId }, json: { action: "pull_request_ready" } }),
      );
      return pullRequestReadyActionResponseSchema.parse(body);
    },
    async mergePullRequest({ environmentId, method }) {
      const body = await transport.readJson(
        envs()[":id"].actions.$post({
          param: { id: environmentId },
          json: { action: "pull_request_merge", options: { method } },
        }),
      );
      return pullRequestMergeActionResponseSchema.parse(body);
    },
    paths: async ({ environmentId, includeDirectories, includeFiles, limit, query, signal }) =>
      transport.readJson(
        envs()[":id"].paths.$get(
          { param: { id: environmentId }, query: { includeDirectories, includeFiles, limit, query } },
          ...withSignal(signal),
        ),
      ),
    status: async ({ environmentId, mergeBaseBranch, signal }) =>
      transport.readJson(
        envs()[":id"].status.$get({ param: { id: environmentId }, query: { mergeBaseBranch } }, ...withSignal(signal)),
      ),
    update: async ({ environmentId, mergeBaseBranch, name }) =>
      transport.readJson(
        envs()[":id"].$patch({
          param: { id: environmentId },
          json: updateEnvironmentRequestSchema.parse(stripUndefined({ mergeBaseBranch, name })),
        }),
      ),
  };
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

export interface FileReadArgs {
  hostId?: string;
  path: string;
  rootPath?: string;
  signal?: AbortSignal;
}
export interface FileWriteArgs {
  hostId?: string;
  path: string;
  rootPath?: string;
  content: string;
  contentEncoding?: "utf8" | "base64";
  createParents?: boolean;
  expectedSha256?: string | null;
  mode?: number;
}
export interface FileListArgs {
  hostId?: string;
  path: string;
  query?: string;
  limit?: number;
  includeHidden?: boolean;
  excludeNames?: string[];
  signal?: AbortSignal;
}
export interface PathListArgs extends FileListArgs {
  includeFiles: boolean;
  includeDirectories: boolean;
}
export interface FileMkdirArgs {
  hostId?: string;
  path: string;
  rootPath?: string;
  recursive?: boolean;
}
export interface FileMoveArgs {
  hostId?: string;
  sourcePath: string;
  destinationPath: string;
  rootPath?: string;
}
export interface FileRemoveArgs {
  hostId?: string;
  path: string;
  rootPath?: string;
  recursive?: boolean;
}
export interface FilePreviewArgs {
  hostId?: string;
  rootPath: string;
  signal?: AbortSignal;
  ttlMs?: number;
}

export type FileReadResult = HostFileReadResponse;
export type FileWriteResult = HostFileWriteResponse;
export type FileListResult = HostFileListResponse;
export type PathListResult = HostPathListResponse;
export type FileMkdirResult = HostMkdirResponse;
export type FileMoveResult = HostMovePathResponse;
export type FileRemoveResult = HostRemovePathResponse;
export type FilePreviewResult = CreateFilePreviewResponse;

export interface FilesArea {
  read(args: FileReadArgs): Promise<FileReadResult>;
  write(args: FileWriteArgs): Promise<FileWriteResult>;
  list(args: FileListArgs): Promise<FileListResult>;
  listPaths(args: PathListArgs): Promise<PathListResult>;
  mkdir(args: FileMkdirArgs): Promise<FileMkdirResult>;
  move(args: FileMoveArgs): Promise<FileMoveResult>;
  remove(args: FileRemoveArgs): Promise<FileRemoveResult>;
  createPreview(args: FilePreviewArgs): Promise<FilePreviewResult>;
}

export function createFilesArea({ transport }: CreateSdkAreaArgs): FilesArea {
  const f = () => transport.api.v1.files;
  return {
    read: async ({ signal, hostId, path, rootPath }) =>
      transport.readJson(f().read.$post({ json: { hostId, path, rootPath } }, ...withSignal(signal))),
    write: async (json) => transport.readJson(f().write.$post({ json })),
    list: async ({ signal, excludeNames, hostId, includeHidden, limit, path, query }) =>
      transport.readJson(
        f().list.$post({ json: { excludeNames, hostId, includeHidden, limit, path, query } }, ...withSignal(signal)),
      ),
    listPaths: async ({ signal, excludeNames, hostId, includeDirectories, includeFiles, includeHidden, limit, path, query }) =>
      transport.readJson(
        f().paths.$post(
          { json: { excludeNames, hostId, includeDirectories, includeFiles, includeHidden, limit, path, query } },
          ...withSignal(signal),
        ),
      ),
    mkdir: async (json) => transport.readJson(f().mkdir.$post({ json })),
    move: async (json) => transport.readJson(f().move.$post({ json })),
    remove: async (json) => transport.readJson(f().remove.$post({ json })),
    createPreview: async ({ signal, hostId, rootPath, ttlMs }) =>
      transport.readJson(f().previews.$post({ json: { hostId, rootPath, ttlMs } }, ...withSignal(signal))),
  };
}

// ---------------------------------------------------------------------------
// Terminals
// ---------------------------------------------------------------------------

export interface TerminalThreadScope {
  cwd?: never;
  environmentId?: never;
  hostId?: never;
  kind: "thread";
  threadId: string;
}
export interface TerminalEnvironmentScope {
  environmentId: string;
  cwd?: never;
  hostId?: never;
  kind: "environment";
  threadId?: never;
}
export interface TerminalHostPathListScope {
  cwd?: string;
  environmentId?: never;
  hostId: string;
  kind: "host_path";
  threadId?: never;
}
export interface TerminalHostPathCreateScope {
  cwd: string | null;
  environmentId?: never;
  hostId: string;
  kind: "host_path";
  threadId?: never;
}
export type TerminalListScope = TerminalThreadScope | TerminalEnvironmentScope | TerminalHostPathListScope;
export type TerminalCreateScope = TerminalThreadScope | TerminalEnvironmentScope | TerminalHostPathCreateScope;

export interface TerminalListArgs {
  signal?: AbortSignal;
  scope: TerminalListScope;
}
export interface TerminalCreateArgs {
  cols: number;
  rows: number;
  scope: TerminalCreateScope;
  start?: CreateTerminalRequest["start"];
  title?: string;
}
export interface TerminalTargetArgs {
  terminalId: string;
}
export interface TerminalGetArgs extends TerminalTargetArgs {
  signal?: AbortSignal;
}
export interface TerminalRenameArgs extends TerminalTargetArgs {
  title: UpdateTerminalRequest["title"];
}
export interface TerminalCloseArgs extends TerminalTargetArgs {
  mode: "force" | "if-clean";
}
export interface TerminalInputArgs extends TerminalTargetArgs {
  dataBase64: TerminalInputRequest["dataBase64"];
}
export interface TerminalResizeArgs extends TerminalTargetArgs {
  cols: TerminalResizeRequest["cols"];
  rows: TerminalResizeRequest["rows"];
}
export interface TerminalOutputArgs extends TerminalTargetArgs {
  limitChunks?: TerminalOutputQuery["limitChunks"];
  signal?: AbortSignal;
  sinceSeq?: TerminalOutputQuery["sinceSeq"];
  tailBytes?: TerminalOutputQuery["tailBytes"];
}
export type TerminalRestartArgs = TerminalTargetArgs;

export type TerminalListResult = TerminalListResponse;
export type TerminalCreateResult = TerminalSession;
export type TerminalGetResult = TerminalSession;
export type TerminalRenameResult = TerminalSession;
export type TerminalCloseResult = TerminalSession;
export type TerminalInputResult = TerminalSession;
export type TerminalResizeResult = TerminalSession;
export type TerminalOutputResult = TerminalOutputResponse;
export type TerminalRestartResult = TerminalSession;

export interface TerminalsArea {
  close(args: TerminalCloseArgs): Promise<TerminalCloseResult>;
  create(args: TerminalCreateArgs): Promise<TerminalCreateResult>;
  get(args: TerminalGetArgs): Promise<TerminalGetResult>;
  input(args: TerminalInputArgs): Promise<TerminalInputResult>;
  list(args: TerminalListArgs): Promise<TerminalListResult>;
  output(args: TerminalOutputArgs): Promise<TerminalOutputResult>;
  rename(args: TerminalRenameArgs): Promise<TerminalRenameResult>;
  restart(args: TerminalRestartArgs): Promise<TerminalRestartResult>;
  resize(args: TerminalResizeArgs): Promise<TerminalResizeResult>;
}

function checkTerminalScope(scope: TerminalListScope | TerminalCreateScope): void {
  if (scope.kind === "thread" && ("environmentId" in scope || "hostId" in scope || "cwd" in scope)) {
    throw new Error("Thread terminal scope cannot include environment or host selectors.");
  }
  if (scope.kind === "environment" && ("threadId" in scope || "hostId" in scope || "cwd" in scope)) {
    throw new Error("Environment terminal scope cannot include thread or host selectors.");
  }
  if (scope.kind === "host_path" && ("threadId" in scope || "environmentId" in scope)) {
    throw new Error("Host terminal scope cannot include thread or environment selectors.");
  }
}

export function createTerminalsArea({ transport }: CreateSdkAreaArgs): TerminalsArea {
  const t = () => transport.api.v1.terminals;
  return {
    close: async ({ terminalId, mode }) =>
      transport.readJson(t()[":terminalId"].close.$post({ param: { terminalId }, json: { mode, reason: "user" } })),
    create: async ({ cols, rows, scope, start, title }) => {
      checkTerminalScope(scope);
      const target: CreateTerminalRequest["target"] =
        scope.kind === "thread"
          ? { kind: "thread", threadId: scope.threadId }
          : scope.kind === "environment"
            ? { kind: "environment", environmentId: scope.environmentId }
            : { kind: "host_path", hostId: scope.hostId, cwd: scope.cwd };
      return transport.readJson(t().$post({ json: { cols, rows, start, target, title } }));
    },
    get: async ({ terminalId, signal }) =>
      transport.readJson(t()[":terminalId"].$get({ param: { terminalId } }, ...withSignal(signal))),
    input: async ({ terminalId, dataBase64 }) =>
      transport.readJson(t()[":terminalId"].input.$post({ param: { terminalId }, json: { dataBase64 } })),
    list: async ({ scope, signal }) => {
      checkTerminalScope(scope);
      const query: TerminalListQuery =
        scope.kind === "thread"
          ? { threadId: scope.threadId }
          : scope.kind === "environment"
            ? { environmentId: scope.environmentId }
            : { hostId: scope.hostId, ...(scope.cwd === undefined ? {} : { cwd: scope.cwd }) };
      return transport.readJson(t().$get({ query }, ...withSignal(signal)));
    },
    output: async ({ terminalId, sinceSeq, tailBytes, limitChunks, signal }) =>
      transport.readJson(
        t()[":terminalId"].output.$get(
          { param: { terminalId }, query: stripUndefined({ sinceSeq, tailBytes, limitChunks }) },
          ...withSignal(signal),
        ),
      ),
    rename: async ({ terminalId, title }) =>
      transport.readJson(t()[":terminalId"].$patch({ param: { terminalId }, json: { title } })),
    restart: async ({ terminalId }) =>
      transport.readJson(t()[":terminalId"].restart.$post({ param: { terminalId }, json: {} })),
    resize: async ({ terminalId, cols, rows }) =>
      transport.readJson(t()[":terminalId"].resize.$post({ param: { terminalId }, json: { cols, rows } })),
  };
}
