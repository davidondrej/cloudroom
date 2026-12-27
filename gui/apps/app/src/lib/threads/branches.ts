import type {
  ProjectBranchesArgs,
  ProjectBranchesResult,
} from "@cloudroom/sdk";
import { apiClient } from "@/lib/net/api-client";
import { request, requestOptions } from "@/lib/net/http";

/** Answers at once and refreshes from the remote later. `sdk.projects.branches` waits for it. */
export const readProjectBranchOptions = (args: ProjectBranchesArgs) => {
  const { projectId: id, signal, ...query } = args;
  const route = apiClient.projects[":id"]["branch-options"];
  const response = route.$get({ param: { id }, query }, requestOptions(signal));
  return request<ProjectBranchesResult>(response);
};
