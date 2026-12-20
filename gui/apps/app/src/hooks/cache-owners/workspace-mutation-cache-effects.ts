import type { QueryClient, QueryKey } from "@tanstack/react-query";
import type { ProjectArg, QueryClientArg } from "../cache-effect-types";
import {
  hostsQueryKey,
  projectPathsQueryKeyPrefix,
  threadsQueryKey,
} from "../queries/query-keys";
import { invalidateQueryKeys } from "./cache-effect-utils";
import {
  getProjectListInvalidationQueryKeys,
  getProjectPromptHistoryInvalidationQueryKeys,
  getProjectSourceDependentInvalidationQueryKeys,
} from "./cache-invalidation-groups";

function invalidateMany(queryClient: QueryClient, keys: QueryKey[]): void {
  invalidateQueryKeys({ queryClient, queryKeys: keys });
}

export const invalidateHostListQueries = (arg: QueryClientArg): void =>
  invalidateMany(arg.queryClient, [hostsQueryKey()]);

export const invalidateProjectListQueries = (arg: QueryClientArg): void =>
  invalidateMany(arg.queryClient, getProjectListInvalidationQueryKeys());

export const invalidateProjectUpdateQueries = (arg: ProjectArg): void =>
  invalidateMany(arg.queryClient, [
    ...getProjectListInvalidationQueryKeys(),
    projectPathsQueryKeyPrefix(arg.projectId),
    threadsQueryKey(),
  ]);

export const invalidateProjectDeleteQueries = (arg: QueryClientArg): void =>
  invalidateMany(arg.queryClient, [
    ...getProjectListInvalidationQueryKeys(),
    threadsQueryKey(),
  ]);

export const invalidateProjectSourceQueries = (
  arg: QueryClientArg & { projectId: string | undefined },
): void =>
  invalidateMany(
    arg.queryClient,
    getProjectSourceDependentInvalidationQueryKeys({
      projectId: arg.projectId,
    }),
  );

export const invalidateProjectPromptHistoryQueries = (arg: ProjectArg): void =>
  invalidateMany(
    arg.queryClient,
    getProjectPromptHistoryInvalidationQueryKeys({ projectId: arg.projectId }),
  );
