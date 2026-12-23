const BUILTIN_PROVIDER_IDS = Object.freeze({
  gitWorktree: "git-worktree",
  personalWorkspace: "personal-workspace",
  projectCheckout: "project-checkout",
} as const);

export const DEFAULT_ENVIRONMENT_PROVIDER_ID = BUILTIN_PROVIDER_IDS;
export type DefaultEnvironmentProviderId =
  (typeof DEFAULT_ENVIRONMENT_PROVIDER_ID)[keyof typeof DEFAULT_ENVIRONMENT_PROVIDER_ID];
