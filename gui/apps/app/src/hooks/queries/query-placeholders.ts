import type { QueryKey } from "@tanstack/react-query";
import type {
  EnvironmentDiffBranchesResponse,
  EnvironmentDiffFilesResponse,
  EnvironmentStatusResponse,
  ProjectBranchesResponse,
  ThreadResponse,
  ThreadTimelineResponse,
} from "@cloudroom/server-contract";
import {
  ENVIRONMENT_DIFF_FILES_QUERY_KEY,
  ENVIRONMENT_MERGE_BASE_BRANCHES_QUERY_KEY,
  ENVIRONMENT_WORK_STATUS_QUERY_KEY,
  PROJECT_SOURCE_BRANCHES_QUERY_KEY,
  THREAD_QUERY_KEY,
  THREAD_TIMELINE_QUERY_KEY,
} from "./query-keys";

function matchSlots<TData>(
  previousData: TData | undefined,
  previousQueryKey: QueryKey | undefined,
  slots: ReadonlyArray<readonly [number, unknown]>,
): TData | undefined {
  if (previousData === undefined || previousQueryKey === undefined) {
    return undefined;
  }
  return slots.every(([pos, expected]) => previousQueryKey[pos] === expected)
    ? previousData
    : undefined;
}

function makeScopedIdPlaceholder<TData>(rootTag: string) {
  return (
    previousData: TData | undefined,
    previousQueryKey: QueryKey | undefined,
    entityId: string,
  ): TData | undefined =>
    matchSlots(previousData, previousQueryKey, [
      [0, rootTag],
      [1, entityId],
    ]);
}

export const resolveEnvironmentWorkStatusPlaceholder =
  makeScopedIdPlaceholder<EnvironmentStatusResponse>(
    ENVIRONMENT_WORK_STATUS_QUERY_KEY,
  );

export const resolveEnvironmentDiffFilesPlaceholder =
  makeScopedIdPlaceholder<EnvironmentDiffFilesResponse>(
    ENVIRONMENT_DIFF_FILES_QUERY_KEY,
  );

export const resolveThreadPlaceholder =
  makeScopedIdPlaceholder<ThreadResponse>(THREAD_QUERY_KEY);

export const resolveThreadTimelinePlaceholder =
  makeScopedIdPlaceholder<ThreadTimelineResponse>(THREAD_TIMELINE_QUERY_KEY);

export const resolveProjectSourceBranchesPlaceholder = (input: {
  hostId: string;
  limit: number;
  previousData: ProjectBranchesResponse | undefined;
  previousQueryKey: QueryKey | undefined;
  projectId: string;
  selectedBranch: string;
}): ProjectBranchesResponse | undefined =>
  matchSlots(input.previousData, input.previousQueryKey, [
    [0, PROJECT_SOURCE_BRANCHES_QUERY_KEY],
    [1, input.projectId],
    [2, input.hostId],
    [4, input.limit],
    [5, input.selectedBranch],
  ]);

export const resolveEnvironmentMergeBaseBranchesPlaceholder = (input: {
  environmentId: string;
  limit: number;
  previousData: EnvironmentDiffBranchesResponse | undefined;
  previousQueryKey: QueryKey | undefined;
  selectedBranch: string;
}): EnvironmentDiffBranchesResponse | undefined =>
  matchSlots(input.previousData, input.previousQueryKey, [
    [0, ENVIRONMENT_MERGE_BASE_BRANCHES_QUERY_KEY],
    [1, input.environmentId],
    [3, input.limit],
    [4, input.selectedBranch],
  ]);
