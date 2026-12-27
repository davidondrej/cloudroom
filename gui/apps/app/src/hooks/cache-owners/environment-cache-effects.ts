import type { QueryKey } from "@tanstack/react-query";
import type {
  EnvironmentArg,
  OptionalEnvironmentArg,
} from "../cache-effect-types";
import {
  environmentDiffFilesQueryKeyPrefix,
  environmentFilePreviewQueryKeyPrefix,
  environmentMergeBaseBranchesQueryKeyPrefix,
  environmentPathsQueryKeyPrefix,
  environmentWorkStatusQueryKeyPrefix,
  systemExecutionOptionsEnvironmentQueryKeyPrefix,
} from "../queries/query-keys";
import { invalidateQueryKeys, removeQueryKeys } from "./cache-effect-utils";
import {
  getEnvironmentActionInvalidationQueryKeys,
  getEnvironmentWorkspaceStateInvalidationQueryKeys,
  removeEnvironmentDiffPatchQueries,
} from "./query-cache";

function invalidateAndDropDiffPatches(
  args: EnvironmentArg,
  buildKeys: (arg: { environmentId: string }) => QueryKey[],
): void {
  invalidateQueryKeys({
    queryClient: args.queryClient,
    queryKeys: buildKeys({ environmentId: args.environmentId }),
  });
  removeEnvironmentDiffPatchQueries(args);
}

export function removeEnvironmentScopedQueries({
  environmentId,
  queryClient,
}: OptionalEnvironmentArg): void {
  if (!environmentId) {
    return;
  }
  removeQueryKeys({
    queryClient,
    queryKeys: [
      environmentWorkStatusQueryKeyPrefix(environmentId),
      environmentDiffFilesQueryKeyPrefix(environmentId),
      environmentFilePreviewQueryKeyPrefix(environmentId),
      environmentPathsQueryKeyPrefix(environmentId),
      environmentMergeBaseBranchesQueryKeyPrefix(environmentId),
      systemExecutionOptionsEnvironmentQueryKeyPrefix(environmentId),
    ],
  });
  removeEnvironmentDiffPatchQueries({ environmentId, queryClient });
}

export function invalidateEnvironmentActionQueries(args: EnvironmentArg): void {
  invalidateAndDropDiffPatches(args, getEnvironmentActionInvalidationQueryKeys);
}

export function invalidateEnvironmentWorkspaceStateQueries(
  args: EnvironmentArg,
): void {
  invalidateAndDropDiffPatches(
    args,
    getEnvironmentWorkspaceStateInvalidationQueryKeys,
  );
}
