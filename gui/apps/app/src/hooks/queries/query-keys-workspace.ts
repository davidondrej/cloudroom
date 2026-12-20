import type { EnvironmentFilePreviewSource } from "@cloudroom/client-core";
import type { WorkspaceDiffTarget } from "@cloudroom/domain";

type OptionalId = string | null | undefined;

const tagPrefix =
  <T extends string>(tag: T) =>
  (): readonly [T] =>
    [tag] as const;

const tagKey =
  <T extends string, Id = string>(tag: T) =>
  (id: Id): readonly [T, Id] =>
    [tag, id] as const;

export const PROJECT_SOURCE_BRANCHES_QUERY_KEY = "projectSourceBranches";
export const ENVIRONMENT_WORK_STATUS_QUERY_KEY = "environmentWorkStatus";
export const ENVIRONMENT_MERGE_BASE_BRANCHES_QUERY_KEY =
  "environmentMergeBaseBranches";
export const ENVIRONMENT_DIFF_FILES_QUERY_KEY = "environmentDiffFiles";
export const SKILL_CONTENT_QUERY_KEY = "skillContent";
export const SKILL_FILES_QUERY_KEY = "skillFiles";

// Hosts
export const hostsQueryKey = (includeCreating = false) =>
  includeCreating ? (["hosts", true] as const) : (["hosts"] as const);
export const hostQueryKey = tagKey<"host", OptionalId>("host");
export const allHostQueryKeyPrefix = tagPrefix("host");
export const hostDirectoryQueryKey = (
  hostId: OptionalId,
  path: string | null,
) => ["hostDirectory", hostId, path] as const;
export const hostCloneDefaultPathQueryKey = (
  hostId: OptionalId,
  projectId: string | null,
) => ["hostCloneDefaultPath", hostId, projectId] as const;
export const hostFilePreviewQueryKey = (
  hostId: string | null,
  path: string | null,
) => ["hostFilePreview", hostId, path] as const;
export const hostProviderCliStatusQueryKey = tagKey<
  "hostProviderCliStatus",
  string | null
>("hostProviderCliStatus");
export const hostPathExistenceQueryKey = (
  hostId: string | null,
  paths: readonly string[],
) => ["hostPathExistence", hostId, paths] as const;
export const hostPathExistenceQueryKeyPrefix = tagPrefix("hostPathExistence");

// Projects
export const projectsQueryKey = tagPrefix("projects");
export const hiddenProjectsQueryKey = () => ["projects", "hidden"] as const;
export const projectPathsQueryKey = (
  projectId: string | undefined,
  environmentId: string | null,
  hostId: string | null,
  query: string,
  limit: number,
  includeFiles: boolean,
  includeDirectories: boolean,
) =>
  [
    "projectPaths",
    projectId,
    environmentId,
    hostId,
    query,
    limit,
    includeFiles,
    includeDirectories,
  ] as const;
export const allProjectPathsQueryKeyPrefix = tagPrefix("projectPaths");
export const projectPathsQueryKeyPrefix = tagKey("projectPaths");
export const projectFilePreviewQueryKey = (
  projectId: string | undefined,
  environmentId: string | null,
  hostId: string | null,
  path: string | null,
) => ["projectFilePreview", projectId, environmentId, hostId, path] as const;
export const projectPromptHistoryQueryKey = tagKey<
  "projectPromptHistory",
  OptionalId
>("projectPromptHistory");
export const projectPromptHistoryQueryKeyPrefix = tagPrefix(
  "projectPromptHistory",
);
export const projectDefaultExecutionOptionsQueryKey = ({
  projectId,
}: {
  projectId: string;
}) => ["projectDefaultExecutionOptions", projectId] as const;
export const projectSourceBranchesQueryKey = (
  projectId: string,
  hostId: string,
  query = "",
  limit = 50,
  selectedBranch = "",
) =>
  [
    PROJECT_SOURCE_BRANCHES_QUERY_KEY,
    projectId,
    hostId,
    query,
    limit,
    selectedBranch,
  ] as const;
export const allProjectSourceBranchesQueryKeyPrefix = tagPrefix(
  PROJECT_SOURCE_BRANCHES_QUERY_KEY,
);
export const projectSourceBranchesQueryKeyPrefix = tagKey(
  PROJECT_SOURCE_BRANCHES_QUERY_KEY,
);
export const projectCommandsQueryKey = (
  projectId: string | undefined,
  providerId: string | undefined,
  environmentId: string | null,
  hostId: string | null,
  threadId: string | null = null,
) =>
  [
    "projectCommands",
    projectId,
    providerId,
    environmentId,
    hostId,
    threadId,
  ] as const;
export const allProjectCommandsQueryKeyPrefix = tagPrefix("projectCommands");
export const projectSkillsQueryKey = tagKey("projectSkills");

// Skills
export const skillContentQueryKey = (
  projectId: string,
  skillId: string,
  path: string,
) => [SKILL_CONTENT_QUERY_KEY, projectId, skillId, path] as const;
export const skillFilesQueryKey = (projectId: string, skillId: string) =>
  [SKILL_FILES_QUERY_KEY, projectId, skillId] as const;

// Environments
export const environmentQueryKey = tagKey<"environment", OptionalId>(
  "environment",
);
export const allEnvironmentQueryKeyPrefix = tagPrefix("environment");
export const environmentPathsQueryKey = (
  environmentId: string | undefined,
  query: string,
  limit: number,
  includeFiles: boolean,
  includeDirectories: boolean,
) =>
  [
    "environmentPaths",
    environmentId,
    query,
    limit,
    includeFiles,
    includeDirectories,
  ] as const;
export const environmentPathsQueryKeyPrefix = tagKey("environmentPaths");
export const environmentWorkStatusQueryKey = (
  environmentId: OptionalId,
  mergeBaseBranch: string | null,
) =>
  [ENVIRONMENT_WORK_STATUS_QUERY_KEY, environmentId, mergeBaseBranch] as const;
export type EnvironmentWorkStatusQueryKey = ReturnType<
  typeof environmentWorkStatusQueryKey
>;
export const allEnvironmentWorkStatusQueryKeyPrefix = tagPrefix(
  ENVIRONMENT_WORK_STATUS_QUERY_KEY,
);
export const environmentWorkStatusQueryKeyPrefix = tagKey(
  ENVIRONMENT_WORK_STATUS_QUERY_KEY,
);
export const environmentPullRequestQueryKey = tagKey<
  "environmentPullRequest",
  OptionalId
>("environmentPullRequest");
export const environmentMergeBaseBranchesQueryKey = (
  environmentId: string,
  query = "",
  limit = 50,
  selectedBranch = "",
) =>
  [
    ENVIRONMENT_MERGE_BASE_BRANCHES_QUERY_KEY,
    environmentId,
    query,
    limit,
    selectedBranch,
  ] as const;
export const allEnvironmentMergeBaseBranchesQueryKeyPrefix = tagPrefix(
  ENVIRONMENT_MERGE_BASE_BRANCHES_QUERY_KEY,
);
export const environmentMergeBaseBranchesQueryKeyPrefix = tagKey(
  ENVIRONMENT_MERGE_BASE_BRANCHES_QUERY_KEY,
);

export function environmentDiffTargetKey(
  target: WorkspaceDiffTarget | null | undefined,
): string | null {
  if (!target) {
    return null;
  }
  if (target.type === "commit") {
    return target.sha;
  }
  if (target.type === "branch_committed" || target.type === "all") {
    return target.mergeBaseBranch;
  }
  return null;
}

export const environmentDiffFilesQueryKey = (
  environmentId: string,
  targetType: string | null,
  targetKey: string | null,
) =>
  [
    ENVIRONMENT_DIFF_FILES_QUERY_KEY,
    environmentId,
    targetType,
    targetKey,
  ] as const;
export const allEnvironmentDiffFilesQueryKeyPrefix = tagPrefix(
  ENVIRONMENT_DIFF_FILES_QUERY_KEY,
);
export const environmentDiffFilesQueryKeyPrefix = tagKey(
  ENVIRONMENT_DIFF_FILES_QUERY_KEY,
);
export const environmentDiffPatchQueryKey = (
  environmentId: string,
  targetType: string | null,
  targetKey: string | null,
  path: string,
) =>
  ["environmentDiffPatch", environmentId, targetType, targetKey, path] as const;
export const allEnvironmentDiffPatchQueryKeyPrefix = tagPrefix(
  "environmentDiffPatch",
);
export const environmentDiffPatchQueryKeyPrefix = tagKey(
  "environmentDiffPatch",
);
export const environmentDiffFileQueryKey = (
  environmentId: string,
  targetType: string,
  targetKey: string | null,
  path: string,
  side: "old" | "new",
) =>
  [
    "environmentDiffFile",
    environmentId,
    targetType,
    targetKey,
    path,
    side,
  ] as const;
export const environmentFilePreviewQueryKey = (
  environmentId: OptionalId,
  path: string | null,
  source: EnvironmentFilePreviewSource | null,
) => ["environmentFilePreview", environmentId, path, source] as const;
export const allEnvironmentFilePreviewQueryKeyPrefix = tagPrefix(
  "environmentFilePreview",
);
export const environmentFilePreviewQueryKeyPrefix = tagKey(
  "environmentFilePreview",
);
