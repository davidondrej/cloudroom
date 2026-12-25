export { provisionWorkspace } from "./provision.js";
export { coreGitTarget, coreWith } from "./core-git.js";
export type { HostWorkspace, ProvisionWorkspaceArgs } from "./provision.js";

export type { PullRequestActionOptions } from "./provision.js";
export { withGitRefMutationLock } from "room-environment-provider-host/process-local-lock";
export {
  GIT_NO_FETCH_ENV,
  gitSafetyArgs,
  repoConfigSafety,
  withConfigHooksOff,
} from "room-environment-provider-host/git";

export {
  WorkspaceError,
  detectGitRepo,
  detectLinkedWorktree,
  detectGitRepoKind,
  inspectGitRepoKind,
  fetchRemoteBranches,
  getCheckoutRef,
  getWorkspaceGitOperation,
  readWorkspaceGitState,
  getGitCommonDir,
  hasUncommittedChanges,
  listBranchRefsWithDefaults,
  parsePorcelainEntries,
  readDefaultBranchRefs,
  readGitBlob,
  runGit,
} from "./git.js";
export type { GitProcessOptions } from "./git.js";
