import { assertNever } from "@cloudroom/core-ui";
import type { Environment } from "@cloudroom/domain";
import type {
  EnvironmentActionResponse,
  UpdateEnvironmentRequest,
} from "@cloudroom/server-contract";
import { sdk } from "@/lib/net/sdk";
import { invalidateEnvironmentActionQueries } from "../cache-owners/environment-cache-effects";
import { applyEnvironmentUpdateResult } from "../cache-owners/environment-workspace-cache-owner";
import { useScopedMutation } from "./mutation-helpers";
import type { RequestEnvironmentActionMutationRequest } from "./mutation-request-types";

type EnvironmentUpdateInput = UpdateEnvironmentRequest & { id: string };

function dispatchEnvironmentAction(
  payload: RequestEnvironmentActionMutationRequest,
): Promise<EnvironmentActionResponse> {
  const { id } = payload;
  switch (payload.action) {
    case "commit":
      return sdk.environments.commit({ environmentId: id });
    case "pull_request_ready":
      return sdk.environments.markPullRequestReady({ environmentId: id });
    case "pull_request_draft":
      return sdk.environments.markPullRequestDraft({ environmentId: id });
    case "pull_request_merge":
      return sdk.environments.mergePullRequest({
        environmentId: id,
        method: payload.options.method,
      });
    default:
      return assertNever(payload);
  }
}

function submitEnvironmentPatch({
  id,
  mergeBaseBranch,
  name,
}: EnvironmentUpdateInput): Promise<Environment> {
  if (name === undefined && mergeBaseBranch === undefined) {
    throw new Error("Environment update requires at least one field");
  }
  if (name !== undefined && mergeBaseBranch !== undefined) {
    return sdk.environments.update({
      environmentId: id,
      mergeBaseBranch,
      name,
    });
  }
  if (name !== undefined) {
    return sdk.environments.update({ environmentId: id, name });
  }
  return sdk.environments.update({
    environmentId: id,
    mergeBaseBranch: mergeBaseBranch!,
  });
}

export function useRequestEnvironmentAction() {
  return useScopedMutation<
    EnvironmentActionResponse,
    RequestEnvironmentActionMutationRequest
  >({
    meta: {
      errorMessage: "Failed to run environment action.",
      showErrorToast: false,
    },
    mutationFn: (payload) => dispatchEnvironmentAction(payload),
    onSuccess: (_response, payload, _context, queryClient) => {
      invalidateEnvironmentActionQueries({
        environmentId: payload.id,
        queryClient,
      });
    },
  });
}

export function useUpdateEnvironment() {
  return useScopedMutation<Environment, EnvironmentUpdateInput>({
    meta: {
      errorMessage: "Failed to update environment.",
      showErrorToast: false,
    },
    mutationFn: (payload) => submitEnvironmentPatch(payload),
    onSuccess: (environment, _variables, _context, queryClient) => {
      applyEnvironmentUpdateResult({ environment, queryClient });
    },
  });
}
