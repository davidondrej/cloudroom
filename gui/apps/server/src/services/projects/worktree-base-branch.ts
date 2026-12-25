import type { GitSourceInspection } from "@cloudroom/domain";

interface WorktreeBaseBranchInput {
  defaultBranch: GitSourceInspection["defaultBranch"];
  defaultBranchRelation: GitSourceInspection["defaultBranchRelation"];
  originDefaultBranch: GitSourceInspection["originDefaultBranch"];
}

const ORIGIN_PREFERRED_RELATIONS = new Set<
  GitSourceInspection["defaultBranchRelation"]
>(["equal", "local-behind"]);

export function resolveDefaultWorktreeBaseBranch(
  args: WorktreeBaseBranchInput,
): string | null {
  const { defaultBranch, defaultBranchRelation, originDefaultBranch } = args;
  if (!originDefaultBranch) {
    return defaultBranch;
  }
  if (!defaultBranch || ORIGIN_PREFERRED_RELATIONS.has(defaultBranchRelation)) {
    return originDefaultBranch;
  }
  return defaultBranch;
}
