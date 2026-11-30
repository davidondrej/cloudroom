import type { EnvironmentRow } from "@cloudroom/db";
import { parkedEnvironmentMessage } from "@cloudroom/domain";
import type { WorkspaceContext } from "@cloudroom/host-daemon-contract";
import { ApiError } from "../../errors.js";
import { throwEnvironmentNotReady } from "../lib/lifecycle-api-errors.js";
import { toEnvironmentResponse } from "./environment-response.js";

const WORKTREE_PARKED_MESSAGE =
  "Parked to save disk. Returns on your next message.";

/** Why a parked worktree's folder can't be read: parked, being rebuilt, or its rebuild failed. */
export function parkedWorktreeMessage(environment: EnvironmentRow): string {
  return (
    parkedEnvironmentMessage(toEnvironmentResponse(environment)) ??
    WORKTREE_PARKED_MESSAGE
  );
}

interface WorkspaceCommandTargetPath {
  path: string;
}

export interface WorkspaceCommandTarget {
  environmentId: string;
  hostId: string;
  workspaceContext: WorkspaceContext;
}

export function workspaceContextFromPath(
  target: WorkspaceCommandTargetPath,
): WorkspaceContext {
  return {
    workspacePath: target.path,
  };
}

export function requireWorkspaceCommandTarget(
  environment: EnvironmentRow,
): WorkspaceCommandTarget {
  if (environment.status !== "ready" || !environment.path) {
    throwEnvironmentNotReady(environment);
  }
  // Its folder is gone until the thread's next message rebuilds it.
  if (environment.parkedAt !== null)
    throw new ApiError(
      409,
      "environment_parked",
      parkedWorktreeMessage(environment),
    );

  return {
    environmentId: environment.id,
    hostId: environment.hostId,
    workspaceContext: workspaceContextFromPath({ path: environment.path }),
  };
}
