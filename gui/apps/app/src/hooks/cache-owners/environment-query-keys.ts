import type { QueryClient, QueryKey } from "@tanstack/react-query";
import {
  ENVIRONMENT_WORK_STATUS_QUERY_KEY,
  environmentDiffFilesQueryKeyPrefix,
  environmentDiffPatchQueryKeyPrefix,
  environmentWorkStatusQueryKey,
  environmentWorkStatusQueryKeyPrefix,
  threadsQueryKey,
} from "../queries/query-keys";
import { bumpDiffPatchEvictionGeneration } from "./environment-diff-patch-cache-owner";

const WORKSPACE_ROOTS = [
  "environmentWorkStatus",
  "environmentPullRequest",
  "environmentDiffFiles",
  "environmentFilePreview",
] as const;

const keysForRoots = (
  environmentId: string,
  roots: readonly string[],
): QueryKey[] => roots.map((root) => [root, environmentId] as const);

export const getEnvironmentRecordInvalidationQueryKeys = (arg: {
  environmentId: string;
}): QueryKey[] => [["environment", arg.environmentId]];

export const getEnvironmentWorkspaceStateInvalidationQueryKeys = (arg: {
  environmentId: string;
}): QueryKey[] => keysForRoots(arg.environmentId, WORKSPACE_ROOTS);

export const getEnvironmentBranchListInvalidationQueryKeys = (arg: {
  environmentId: string;
}): QueryKey[] => [["environmentMergeBaseBranches", arg.environmentId]];

export const getEnvironmentActionInvalidationQueryKeys = (arg: {
  environmentId: string;
}): QueryKey[] => [
  ...keysForRoots(arg.environmentId, [
    ...WORKSPACE_ROOTS,
    "environmentMergeBaseBranches",
  ]),
  threadsQueryKey(),
];

export function removeEnvironmentDiffPatchQueries(arg: {
  environmentId: string;
  queryClient: QueryClient;
}): void {
  bumpDiffPatchEvictionGeneration(arg.environmentId);
  arg.queryClient.removeQueries({
    queryKey: environmentDiffPatchQueryKeyPrefix(arg.environmentId),
  });
}

export function getCachedEnvironmentRefWorkspaceStateInvalidationQueryKeys(
  queryClient: QueryClient,
  arg: { environmentId: string },
): QueryKey[] {
  const { environmentId } = arg;
  const cachedEntries = queryClient.getQueriesData({
    queryKey: environmentWorkStatusQueryKeyPrefix(environmentId),
  });
  const branchWorkKeys: QueryKey[] = [];
  for (const [key] of cachedEntries) {
    if (
      key[0] === ENVIRONMENT_WORK_STATUS_QUERY_KEY &&
      key[1] === environmentId &&
      typeof key[2] === "string"
    ) {
      branchWorkKeys.push(environmentWorkStatusQueryKey(environmentId, key[2]));
    }
  }
  return [...branchWorkKeys, environmentDiffFilesQueryKeyPrefix(environmentId)];
}
