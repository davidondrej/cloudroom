import type { ThreadPullRequest } from "@cloudroom/domain";
import type { IconName } from "@cloudroom/shared-ui/icon";

interface PullRequestDisplay {
  label: string;
  icon: IconName;
  className: string;
}

export type GithubCheckStatus = "success" | "pending" | "failure";

const TONES = {
  good: "text-success",
  bad: "text-destructive",
  wait: "text-warning-text",
  quiet: "text-muted-foreground",
};

const show = (
  label: string,
  icon: IconName,
  tone: keyof typeof TONES,
): PullRequestDisplay => ({ label, icon, className: TONES[tone] });

export const PULL_REQUEST_STATE_DISPLAY: Record<
  ThreadPullRequest["state"],
  PullRequestDisplay & { dotClass: string }
> = {
  open: {
    ...show("Open", "GitPullRequestArrow", "good"),
    dotClass: "bg-success",
  },
  draft: {
    ...show("Draft", "GitPullRequestDraft", "quiet"),
    dotClass: "bg-muted-foreground",
  },
  merged: {
    label: "Merged",
    icon: "GitMerge",
    className: "text-pr-merged",
    dotClass: "bg-pr-merged",
  },
  closed: {
    ...show("Closed", "GitPullRequestClosed", "bad"),
    dotClass: "bg-destructive",
  },
};

const CHECKS: Record<ThreadPullRequest["checks"]["state"], PullRequestDisplay> =
  {
    passing: show("Checks passing", "CircleCheck", "good"),
    failing: show("Checks failing", "CircleX", "bad"),
    pending: show("Checks pending", "Clock", "wait"),
    no_checks: show("No checks", "Circle", "quiet"),
    unknown: show("Checks unknown", "AlertTriangle", "wait"),
  };

const REVIEWS: Record<
  ThreadPullRequest["review"]["state"],
  PullRequestDisplay
> = {
  approved: show("Approved", "CircleCheck", "good"),
  changes_requested: show("Changes requested", "CircleX", "bad"),
  review_required: show("Review required", "Clock", "bad"),
  review_requested: show("Review requested", "Clock", "bad"),
  none: show("No review", "Circle", "quiet"),
};

const MERGEABILITY: Record<
  ThreadPullRequest["mergeability"]["state"],
  PullRequestDisplay
> = {
  mergeable: show("Mergeable", "CircleCheck", "good"),
  conflicts: show("Conflicts", "AlertTriangle", "bad"),
  blocked: show("Blocked", "AlertTriangle", "bad"),
  draft: show("Draft", "Clock", "quiet"),
  unknown: show("Mergeability unknown", "AlertTriangle", "wait"),
};

const withArrow = (display: PullRequestDisplay): PullRequestDisplay => ({
  ...display,
  icon: "GitPullRequestArrow",
});

/** The one thing to look at, worded like the thing it points at. */
const ATTENTION: Record<ThreadPullRequest["attention"], PullRequestDisplay> = {
  ...PULL_REQUEST_STATE_DISPLAY,
  none: PULL_REQUEST_STATE_DISPLAY.open,
  checks_failed: withArrow(CHECKS.failing),
  checks_pending: withArrow(CHECKS.pending),
  changes_requested: withArrow(REVIEWS.changes_requested),
  review_requested: withArrow(REVIEWS.review_requested),
  conflicts: withArrow(MERGEABILITY.conflicts),
  blocked: withArrow(MERGEABILITY.blocked),
  ready_to_merge: show("Ready to merge", "GitPullRequestArrow", "good"),
};

export const getPullRequestChecksDisplay = (pullRequest: ThreadPullRequest) =>
  CHECKS[pullRequest.checks.state];

export const getPullRequestReviewDisplay = (pullRequest: ThreadPullRequest) =>
  REVIEWS[pullRequest.review.state];

export const getPullRequestMergeabilityDisplay = (
  pullRequest: ThreadPullRequest,
) => MERGEABILITY[pullRequest.mergeability.state];

export const getPullRequestAttentionDisplay = (
  pullRequest: ThreadPullRequest,
) => ATTENTION[pullRequest.attention];

const isActive = ({ state }: ThreadPullRequest) =>
  state === "open" || state === "draft";

const CHECK_STATUSES: Partial<
  Record<ThreadPullRequest["checks"]["state"], GithubCheckStatus>
> = { passing: "success", failing: "failure", pending: "pending" };

export const getPullRequestGithubCheckStatus = (
  pullRequest: ThreadPullRequest,
): GithubCheckStatus | null =>
  (isActive(pullRequest) && CHECK_STATUSES[pullRequest.checks.state]) || null;

/** One-click fix. The agent reads the logs and comments itself with `gh`, so the app fetches nothing. */
export function getPullRequestFix(
  pullRequest: ThreadPullRequest,
): { label: string; prompt: string } | null {
  if (!isActive(pullRequest)) return null;
  const { checks, number, review, url } = pullRequest;
  const name = `PR #${number} (${url})`;
  if (checks.state === "failing") {
    return {
      label: "Fix checks",
      prompt: `CI is failing on ${name}: ${checks.failedCount} of ${checks.totalCount} checks failed. Find the failed checks with \`gh pr checks ${number}\`, read their logs with \`gh run view <run-id> --log-failed\`, fix the cause, and push the fix to this PR's branch.`,
    };
  }
  if (review.state === "changes_requested") {
    return {
      label: "Address review",
      prompt: `A reviewer requested changes on ${name}. Read the reviews and every review comment with \`gh pr view ${number} --comments\` and \`gh api repos/{owner}/{repo}/pulls/${number}/comments\`, address each one, and push the changes to this PR's branch.`,
    };
  }
  return null;
}
