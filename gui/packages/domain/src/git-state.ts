import { z } from "zod";
import { count, flag, nonEmpty, text } from "./shapes.js";

export const PLAIN_NON_GIT_DIRECTORY_REASON = "Path is not a git repository";
export const GIT_LAUNCH_FAILED_REASON = "Git could not start";

const RESERVED_BRANCH_NAME =
  /^(?:@|HEAD|AUTO_MERGE|(?:BISECT|CHERRY_PICK|FETCH|MERGE|ORIG|REVERT)_HEAD)$/u;

/** Git's own rules (`git check-ref-format --branch`). */
export function isValidGitBranchName(name: string): boolean {
  if (!name.trim() || RESERVED_BRANCH_NAME.test(name)) return false;
  if (/^-|\.\.|@\{|\.$|[\u0000- \u007f\\:~^?*[]/u.test(name)) return false;
  return !name.split("/").some((part) => /^$|^\.|\.lock$/u.test(part));
}

export const gitBranchNameSchema = text.refine(
  isValidGitBranchName,
  "Invalid git branch name",
);

export const gitBranchSelectionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("named"), name: gitBranchNameSchema }),
  z.object({ kind: z.literal("default") }),
]);
export type GitBranchSelection = z.infer<typeof gitBranchSelectionSchema>;

const headSha = nonEmpty.nullable();

export const gitCheckoutRefSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("branch"), branchName: nonEmpty, headSha }),
  z.object({ kind: z.literal("detached"), headSha }),
  z.object({ kind: z.literal("unborn"), branchName: nonEmpty.nullable() }),
  z.object({ kind: z.literal("unknown"), reason: nonEmpty }),
]);
export type GitCheckoutRef = z.infer<typeof gitCheckoutRefSchema>;

export const gitSourceInspectionSchema = z.object({
  checkout: gitCheckoutRefSchema,
  defaultBranch: nonEmpty.nullable(),
  isWorktree: flag,
  defaultBranchRelation: z
    .enum(["equal", "local-behind", "local-ahead", "diverged", "unknown"])
    .nullable(),
  hasUncommittedChanges: flag,
  operation: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("none") }),
    z.object({ kind: z.literal("merge"), hasConflicts: flag }),
    z.object({ kind: z.literal("rebase"), hasConflicts: flag }),
    z.object({ kind: z.literal("cherry-pick"), hasConflicts: flag }),
    z.object({ kind: z.literal("revert"), hasConflicts: flag }),
    z.object({
      kind: z.literal("unknown"),
      reason: nonEmpty,
      hasConflicts: flag,
    }),
  ]),
  originDefaultBranch: nonEmpty.nullable(),
});
export type GitSourceInspection = z.infer<typeof gitSourceInspectionSchema>;
export type WorkspaceGitOperation = GitSourceInspection["operation"];
export type DefaultBranchRelation = NonNullable<
  GitSourceInspection["defaultBranchRelation"]
>;

export const gitBranchOptionsSchema = z.object({
  branches: z.array(text),
  branchesTruncated: flag,
  remoteBranches: z.array(text),
  remoteBranchesTruncated: flag,
  selectedBranch: z
    .object({ name: nonEmpty, kind: z.enum(["local", "remote", "missing"]) })
    .nullable(),
});
export type GitBranchRefClassification = NonNullable<
  z.infer<typeof gitBranchOptionsSchema>["selectedBranch"]
>;

export const workspaceDiffTargetSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("uncommitted") }),
  z.object({ type: z.literal("branch_committed"), mergeBaseBranch: nonEmpty }),
  z.object({ type: z.literal("all"), mergeBaseBranch: nonEmpty }),
  z.object({
    type: z.literal("commit"),
    sha: text.regex(/^[0-9a-f]{4,40}$/iu),
  }),
]);
export type WorkspaceDiffTarget = z.infer<typeof workspaceDiffTargetSchema>;

export const rawDiffFileStatSchema = z.object({
  path: text,
  previousPath: text.nullable(),
  statusLetter: z.enum(["A", "M", "D", "R", "C", "T"]),
  additions: count,
  deletions: count,
  binary: flag,
  origin: z.enum(["tracked", "untracked"]),
});
export type RawDiffFileStat = z.infer<typeof rawDiffFileStatSchema>;

export const threadGitDiffResponseSchema = z.object({
  diff: text,
  truncated: flag,
  shortstat: text,
  files: text,
  mergeBaseRef: text.nullable(),
});
export type ThreadGitDiffResponse = z.infer<typeof threadGitDiffResponseSchema>;

const CLOUD_GIT_PREFIX = "cloudgit_";

export function cloudGitEnvironmentId(threadId: string): string {
  return CLOUD_GIT_PREFIX + threadId;
}

export function cloudGitThreadId(environmentId: string): string | null {
  if (!environmentId.startsWith(CLOUD_GIT_PREFIX)) return null;
  return environmentId.slice(CLOUD_GIT_PREFIX.length) || null;
}
