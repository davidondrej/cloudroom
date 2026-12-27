import { recordEnvironmentCurrentBranch } from "@cloudroom/db/internal-environment-lifecycle";
import type { Environment } from "@cloudroom/domain";
import type {
  HostDaemonOnlineRpcResult,
  HostDaemonRetryableOnlineRpcCommand,
} from "@cloudroom/host-daemon-contract";
import {
  COMMAND_TIMEOUT_MS,
  WORKSPACE_STATUS_MAX_UNTRACKED_LINE_STAT_BYTES,
  WORKSPACE_STATUS_MAX_UNTRACKED_LINE_STAT_FILES,
} from "../../constants.js";
import type { AppDeps } from "../../types.js";
import {
  callHostRetryableOnlineRpc,
  callHostRetryableOnlineRpcForWork,
} from "../hosts/online-rpc.js";
import type { WorkspaceCommandTarget } from "./workspace-command-target.js";

type WorkspaceStatusRpcReply = HostDaemonOnlineRpcResult<"workspace.status">;
type WorkspaceStatusCommand = Extract<
  HostDaemonRetryableOnlineRpcCommand,
  { type: "workspace.status" }
>;

interface WorkspaceStatusArgs {
  environment: Pick<Environment, "id">;
  mergeBaseBranch?: string;
  target: WorkspaceCommandTarget;
}

function buildStatusCommand(req: WorkspaceStatusArgs): WorkspaceStatusCommand {
  const cmd: WorkspaceStatusCommand = {
    environmentId: req.target.environmentId,
    maxUntrackedLineStatBytes: WORKSPACE_STATUS_MAX_UNTRACKED_LINE_STAT_BYTES,
    maxUntrackedLineStatFiles: WORKSPACE_STATUS_MAX_UNTRACKED_LINE_STAT_FILES,
    type: "workspace.status",
    workspaceContext: req.target.workspaceContext,
  };
  if (req.mergeBaseBranch) {
    cmd.mergeBaseBranch = req.mergeBaseBranch;
  }
  return cmd;
}

async function fetchStatusAndSyncBranch(
  deps: AppDeps,
  req: WorkspaceStatusArgs,
  allowWake: boolean,
): Promise<WorkspaceStatusRpcReply> {
  const rpc = allowWake
    ? callHostRetryableOnlineRpcForWork
    : callHostRetryableOnlineRpc;
  const reply = await rpc(deps, {
    command: buildStatusCommand(req),
    hostId: req.target.hostId,
    timeoutMs: COMMAND_TIMEOUT_MS,
  });

  if (reply.outcome === "available") {
    const { currentBranch, defaultBranch } = reply.workspaceStatus.branch;
    recordEnvironmentCurrentBranch(deps.db, deps.hub, req.environment.id, {
      branchName: currentBranch,
      defaultBranch: defaultBranch || null,
    });
  }
  return reply;
}

export function callEnvironmentWorkspaceStatus(
  deps: AppDeps,
  args: WorkspaceStatusArgs,
): Promise<WorkspaceStatusRpcReply> {
  return fetchStatusAndSyncBranch(deps, args, false);
}

export function callEnvironmentWorkspaceStatusForWork(
  deps: AppDeps,
  args: WorkspaceStatusArgs,
): Promise<WorkspaceStatusRpcReply> {
  return fetchStatusAndSyncBranch(deps, args, true);
}
