import type { ThreadGitDiffResponse, WorkspaceStatus } from "@cloudroom/domain";
import type {
  HostDaemonOnlineRpcResult,
  WorkspaceResolutionFailure,
} from "@cloudroom/host-daemon-contract";
import { ApiError } from "../../errors.js";

function unwrapAvailable<
  TResult extends
    | { outcome: "available" }
    | { failure: WorkspaceResolutionFailure; outcome: "unavailable" },
>(result: TResult): Extract<TResult, { outcome: "available" }> {
  if (result.outcome === "available") {
    return result as Extract<TResult, { outcome: "available" }>;
  }
  const { failure } = result;
  throw new ApiError(409, "workspace_unavailable", failure.message, {
    details: { failure, kind: "workspace_unavailable" },
  });
}

export function requireAvailableWorkspaceStatus(
  result: HostDaemonOnlineRpcResult<"workspace.status">,
): WorkspaceStatus {
  return unwrapAvailable(result).workspaceStatus;
}

export function requireAvailableWorkspaceDiff(
  result: HostDaemonOnlineRpcResult<"workspace.diff">,
): ThreadGitDiffResponse {
  return unwrapAvailable(result).diff;
}
