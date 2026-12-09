import type { EnvironmentRow } from "@cloudroom/db";
import type {
  Environment,
  EnvironmentWorkspaceDisplayKind,
  WorkspaceProvisionType,
} from "@cloudroom/domain";
import { DEFAULT_ENVIRONMENT_PROVIDER_ID } from "./environment-provider-ids.js";

const DEPRECATED_WORKSPACE_PROVISION_TYPE_BY_PROVIDER_ID = new Map<
  string,
  WorkspaceProvisionType
>([
  [DEFAULT_ENVIRONMENT_PROVIDER_ID.gitWorktree, "managed-worktree"],
  [DEFAULT_ENVIRONMENT_PROVIDER_ID.personalWorkspace, "personal"],
  [DEFAULT_ENVIRONMENT_PROVIDER_ID.projectCheckout, "unmanaged"],
]);

export interface EnvironmentWorkspaceDisplayKindSource {
  environmentProviderId: string | null;
  isWorktree: boolean | null;
}

export function resolveDeprecatedWorkspaceProvisionType(
  environmentProviderId: string | null,
): WorkspaceProvisionType | null {
  if (environmentProviderId === null) {
    return null;
  }
  return (
    DEPRECATED_WORKSPACE_PROVISION_TYPE_BY_PROVIDER_ID.get(
      environmentProviderId,
    ) ?? null
  );
}

export function resolveEnvironmentWorkspaceDisplayKind(
  source: EnvironmentWorkspaceDisplayKindSource,
): EnvironmentWorkspaceDisplayKind {
  if (
    resolveDeprecatedWorkspaceProvisionType(source.environmentProviderId) ===
    "managed-worktree"
  ) {
    return "managed-worktree";
  }
  if (source.isWorktree) {
    return "unmanaged-worktree";
  }
  return "other";
}

/** Parked worktrees being rebuilt right now, by environment ID. */
export const worktreeRestores = new Map<string, Promise<void>>();

export function toEnvironmentResponse(row: EnvironmentRow): Environment {
  const phase =
    row.status === "destroyed"
      ? "destroyed"
      : row.teardownStatus !== null
        ? "teardown"
        : row.retireAt !== null
          ? "retiring"
          : row.parkedAt === null
            ? "active"
            : worktreeRestores.has(row.id)
              ? "restoring"
              : "parked";
  return {
    id: row.id,
    name: row.name,
    projectId: row.projectId,
    hostId: row.hostId,
    path: row.path,
    isGitRepo: row.isGitRepo,
    isWorktree: row.isWorktree,
    branchName: row.branchName,
    baseBranch: row.baseBranch,
    defaultBranch: row.defaultBranch,
    mergeBaseBranch: row.mergeBaseBranch,
    status: row.status,
    environmentProviderId: row.environmentProviderId,
    lifecycle: {
      phase,
      // A failed rebuild leaves the folder parked and saves why here.
      ...(phase === "parked" && row.teardownMessage !== null
        ? { restoreError: row.teardownMessage }
        : {}),
      // A removal that kept the folder until its recheck saves why here (#3991).
      ...(phase === "retiring" &&
      row.parkedAt === null &&
      row.teardownMessage !== null
        ? { keepReason: row.teardownMessage }
        : {}),
      retireAt: row.retireAt,
      teardown:
        row.teardownStatus === null
          ? null
          : {
              status: row.teardownStatus,
              attempt: row.teardownAttempt,
              ...(row.teardownMessage === null
                ? {}
                : { message: row.teardownMessage }),
            },
    },
    environmentProviderSelection: row.environmentProviderSelection,
    environmentProviderInstanceKey: row.environmentProviderInstanceKey,
    managed: row.providerOwnsPath,
    workspaceProvisionType: resolveDeprecatedWorkspaceProvisionType(
      row.environmentProviderId,
    ),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}
