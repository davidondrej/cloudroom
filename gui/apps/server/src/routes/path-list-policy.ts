const IGNORED_DIRECTORY_NAMES = Object.freeze([
  "node_modules",
  ".pnpm-store",
  ".claude/worktrees",
  ".venv",
  "venv",
  ".turbo",
  ".next",
  ".cache",
  "__pycache__",
  ".DS_Store",
] as const);

export const DEFAULT_PATH_LIST_EXCLUDE_NAMES: readonly string[] =
  IGNORED_DIRECTORY_NAMES;

export const PATH_LIST_HIDDEN_DEFAULTS = {
  skill: false,
  threadStorage: false,
  workspace: true,
} as const;

export const WORKSPACE_PATH_LIST_INCLUDE_HIDDEN =
  PATH_LIST_HIDDEN_DEFAULTS.workspace;
export const THREAD_STORAGE_PATH_LIST_INCLUDE_HIDDEN =
  PATH_LIST_HIDDEN_DEFAULTS.threadStorage;
export const SKILL_PATH_LIST_INCLUDE_HIDDEN = PATH_LIST_HIDDEN_DEFAULTS.skill;
