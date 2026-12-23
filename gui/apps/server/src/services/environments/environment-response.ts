import type { EnvironmentRow } from "@cloudroom/db";
import type {
  Environment,
  EnvironmentWorkspaceDisplayKind,
  WorkspaceProvisionType,
} from "@cloudroom/domain";
import { DEFAULT_ENVIRONMENT_PROVIDER_ID } from "./environment-provider-ids.js";

const LEGACY_PROVISION_TYPES: Readonly<Record<string, WorkspaceProvisionType>> =
  {
    [DEFAULT_ENVIRONMENT_PROVIDER_ID.gitWorktree]: "managed-worktree",
    [DEFAULT_ENVIRONMENT_PROVIDER_ID.personalWorkspace]: "personal",
    [DEFAULT_ENVIRONMENT_PROVIDER_ID.projectCheckout]: "unmanaged",
  };

export interface EnvironmentWorkspaceDisplayKindSource {
  environmentProviderId: string | null;
  isWorktree: boolean | null;
}

/** Parked worktrees being rebuilt right now, by environment ID. */
export const worktreeRestores = new Map<string, Promise<void>>();

export function resolveDeprecatedWorkspaceProvisionType(
  providerId: string | null,
): WorkspaceProvisionType | null {
  return providerId && Object.hasOwn(LEGACY_PROVISION_TYPES, providerId)
    ? LEGACY_PROVISION_TYPES[providerId]!
    : null;
}

export function resolveEnvironmentWorkspaceDisplayKind(
  input: EnvironmentWorkspaceDisplayKindSource,
): EnvironmentWorkspaceDisplayKind {
  if (
    input.environmentProviderId === DEFAULT_ENVIRONMENT_PROVIDER_ID.gitWorktree
  ) {
    return "managed-worktree";
  }
  return input.isWorktree ? "unmanaged-worktree" : "other";
}

function derivePhase(env: EnvironmentRow): Environment["lifecycle"]["phase"] {
  if (env.status === "destroyed") {
    return "destroyed";
  }
  if (env.teardownStatus !== null) {
    return "teardown";
  }
  if (env.retireAt !== null) {
    return "retiring";
  }
  if (env.parkedAt !== null) {
    return worktreeRestores.has(env.id) ? "restoring" : "parked";
  }
  return "active";
}

function buildLifecycle(env: EnvironmentRow): Environment["lifecycle"] {
  const phase = derivePhase(env);
  const teardown =
    env.teardownStatus === null
      ? null
      : {
          attempt: env.teardownAttempt,
          status: env.teardownStatus,
          ...(env.teardownMessage === null
            ? {}
            : { message: env.teardownMessage }),
        };

  const result: Environment["lifecycle"] = {
    phase,
    retireAt: env.retireAt,
    teardown,
  };
  // A failed rebuild leaves the folder parked and saves why here.
  if (phase === "parked" && env.teardownMessage !== null) {
    result.restoreError = env.teardownMessage;
  }
  // A removal that kept the folder until its recheck saves why here (#3991).
  if (
    phase === "retiring" &&
    env.parkedAt === null &&
    env.teardownMessage !== null
  ) {
    result.keepReason = env.teardownMessage;
  }
  return result;
}

export function toEnvironmentResponse(env: EnvironmentRow): Environment {
  return {
    id: env.id,
    projectId: env.projectId,
    hostId: env.hostId,
    name: env.name,
    path: env.path,
    status: env.status,
    managed: env.providerOwnsPath,
    isGitRepo: env.isGitRepo,
    isWorktree: env.isWorktree,
    branchName: env.branchName,
    baseBranch: env.baseBranch,
    mergeBaseBranch: env.mergeBaseBranch,
    defaultBranch: env.defaultBranch,
    environmentProviderId: env.environmentProviderId,
    environmentProviderInstanceKey: env.environmentProviderInstanceKey,
    environmentProviderSelection: env.environmentProviderSelection,
    workspaceProvisionType: resolveDeprecatedWorkspaceProvisionType(
      env.environmentProviderId,
    ),
    lifecycle: buildLifecycle(env),
    createdAt: env.createdAt,
    updatedAt: env.updatedAt,
  };
}
