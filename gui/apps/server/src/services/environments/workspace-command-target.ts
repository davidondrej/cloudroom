import type { EnvironmentRow } from "@cloudroom/db";
import { parkedEnvironmentMessage } from "@cloudroom/domain";
import type { WorkspaceContext } from "@cloudroom/host-daemon-contract";
import { ApiError } from "../../errors.js";
import { throwEnvironmentNotReady } from "../lib/lifecycle-api-errors.js";
import { toEnvironmentResponse } from "./environment-response.js";

const PARKED_FALLBACK_TEXT =
  "Parked to save disk. Returns on your next message.";

export type WorkspaceCommandTarget = {
  environmentId: string;
  hostId: string;
  workspaceContext: WorkspaceContext;
};

/** Why a parked worktree's folder can't be read: parked, being rebuilt, or its rebuild failed. */
export function parkedWorktreeMessage(environment: EnvironmentRow): string {
  const response = toEnvironmentResponse(environment);
  return parkedEnvironmentMessage(response) ?? PARKED_FALLBACK_TEXT;
}

export function workspaceContextFromPath(input: {
  path: string;
}): WorkspaceContext {
  return { workspacePath: input.path };
}

export function requireWorkspaceCommandTarget(
  environment: EnvironmentRow,
): WorkspaceCommandTarget {
  const workspacePath = environment.path;
  if (environment.status !== "ready" || !workspacePath) {
    throwEnvironmentNotReady(environment);
  }
  // Its folder is gone until the thread's next message rebuilds it.
  if (environment.parkedAt !== null) {
    throw new ApiError(
      409,
      "environment_parked",
      parkedWorktreeMessage(environment),
    );
  }
  return {
    environmentId: environment.id,
    hostId: environment.hostId,
    workspaceContext: { workspacePath },
  };
}
