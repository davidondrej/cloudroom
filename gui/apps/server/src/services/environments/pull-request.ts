import type {
  GitHostPullRequest,
  GitHostPullRequestCheck,
  ThreadPullRequest,
  ThreadPullRequestAttentionState,
  ThreadPullRequestChecks,
  ThreadPullRequestChecksState,
  ThreadPullRequestMergeability,
  ThreadPullRequestMergeabilityState,
  ThreadPullRequestReview,
  ThreadPullRequestReviewState,
} from "@cloudroom/domain";

type OutcomeKind = "failed" | "passed" | "pending" | "unknown";

const CHECK_OUTCOME_MAP: Readonly<Record<string, OutcomeKind>> = {
  action_required: "failed",
  cancelled: "failed",
  failure: "failed",
  neutral: "passed",
  skipped: "passed",
  stale: "failed",
  startup_failure: "failed",
  success: "passed",
  timed_out: "failed",
};

const BLOCKING_MERGE_STATES: ReadonlySet<string> = new Set([
  "BEHIND",
  "BLOCKED",
  "HAS_HOOKS",
]);

function firstMatch<T>(
  table: ReadonlyArray<readonly [boolean, T]>,
  fallback: T,
): T {
  for (const [condition, value] of table) {
    if (condition) {
      return value;
    }
  }
  return fallback;
}

function classifyCheck(item: GitHostPullRequestCheck): OutcomeKind {
  if (item.status === "queued" || item.status === "in_progress") {
    return "pending";
  }
  return item.conclusion !== null &&
    Object.hasOwn(CHECK_OUTCOME_MAP, item.conclusion)
    ? CHECK_OUTCOME_MAP[item.conclusion]!
    : "unknown";
}

function keepMostRecentPerCheckName(
  list: readonly GitHostPullRequestCheck[],
): GitHostPullRequestCheck[] {
  const latestByName = new Map<string, GitHostPullRequestCheck>();
  for (const check of list) {
    const existing = latestByName.get(check.name);
    if (existing === undefined) {
      latestByName.set(check.name, check);
      continue;
    }
    const existingTs =
      existing.startedAt === null ? null : Date.parse(existing.startedAt);
    const incomingTs =
      check.startedAt === null ? null : Date.parse(check.startedAt);
    const replace =
      incomingTs === null
        ? existingTs === null
        : existingTs === null || incomingTs >= existingTs;
    if (replace) {
      latestByName.set(check.name, check);
    }
  }
  return Array.from(latestByName.values());
}

function summarizeChecks(
  rawChecks: readonly GitHostPullRequestCheck[],
): ThreadPullRequestChecks {
  const unique = keepMostRecentPerCheckName(rawChecks);
  const counts: Record<OutcomeKind, number> = {
    failed: 0,
    passed: 0,
    pending: 0,
    unknown: 0,
  };
  for (const item of unique) {
    counts[classifyCheck(item)] += 1;
  }

  const checkState: ThreadPullRequestChecksState = firstMatch(
    [
      [unique.length === 0, "no_checks"],
      [counts.failed > 0, "failing"],
      [counts.pending > 0, "pending"],
      [counts.unknown > 0, "unknown"],
    ],
    "passing",
  );

  return {
    failedCount: counts.failed,
    passedCount: counts.passed,
    pendingCount: counts.pending,
    state: checkState,
    totalCount: unique.length,
  };
}

function summarizeReview(pr: GitHostPullRequest): ThreadPullRequestReview {
  const requested = pr.reviewRequestCount > 0;
  const reviewState: ThreadPullRequestReviewState = firstMatch(
    [
      [pr.reviewDecision === "APPROVED", "approved"],
      [pr.reviewDecision === "CHANGES_REQUESTED", "changes_requested"],
      [
        pr.reviewDecision === "REVIEW_REQUIRED",
        requested ? "review_requested" : "review_required",
      ],
      [requested, "review_requested"],
    ],
    "none",
  );
  return { reviewRequestCount: pr.reviewRequestCount, state: reviewState };
}

function summarizeMergeability(
  pr: GitHostPullRequest,
): ThreadPullRequestMergeability {
  const mergeState: ThreadPullRequestMergeabilityState = firstMatch(
    [
      [pr.state === "OPEN" && pr.isDraft, "draft"],
      [
        pr.mergeable === "CONFLICTING" || pr.mergeStateStatus === "DIRTY",
        "conflicts",
      ],
      [
        pr.mergeStateStatus !== null &&
          BLOCKING_MERGE_STATES.has(pr.mergeStateStatus),
        "blocked",
      ],
      [
        pr.mergeable === "MERGEABLE" || pr.mergeStateStatus === "CLEAN",
        "mergeable",
      ],
    ],
    "unknown",
  );
  return {
    mergeStateStatus: pr.mergeStateStatus,
    mergeable: pr.mergeable,
    state: mergeState,
  };
}

function deriveAttention(
  prState: ThreadPullRequest["state"],
  checks: ThreadPullRequestChecks,
  review: ThreadPullRequestReview,
  mergeability: ThreadPullRequestMergeability,
): ThreadPullRequestAttentionState {
  return firstMatch(
    [
      [prState === "merged", "merged"],
      [prState === "closed", "closed"],
      [mergeability.state === "conflicts", "conflicts"],
      [checks.state === "failing", "checks_failed"],
      [review.state === "changes_requested", "changes_requested"],
      [mergeability.state === "blocked", "blocked"],
      [prState === "draft", "draft"],
      [
        review.state === "review_requested" ||
          review.state === "review_required",
        "review_requested",
      ],
      [checks.state === "pending", "checks_pending"],
      [
        mergeability.state === "mergeable" && checks.state === "passing",
        "ready_to_merge",
      ],
    ],
    "none",
  );
}

export function assembleThreadPullRequest(
  pr: GitHostPullRequest,
): ThreadPullRequest {
  const prState: ThreadPullRequest["state"] = firstMatch(
    [
      [pr.state === "MERGED", "merged"],
      [pr.state === "CLOSED", "closed"],
      [pr.isDraft, "draft"],
    ],
    "open",
  );
  const checks = summarizeChecks(pr.checks);
  const review = summarizeReview(pr);
  const mergeability = summarizeMergeability(pr);

  return {
    attention: deriveAttention(prState, checks, review, mergeability),
    baseRefName: pr.baseRefName,
    checks,
    headRefName: pr.headRefName,
    mergeability,
    number: pr.number,
    review,
    state: prState,
    title: pr.title,
    updatedAt: pr.updatedAt,
    url: pr.url,
  };
}
