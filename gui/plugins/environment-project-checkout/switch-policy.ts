export type CheckoutOperationName =
  | "rebase"
  | "merge"
  | "cherry-pick"
  | "revert"
  | "unknown";

export type SwitchOperationFact =
  | { kind: "none" }
  | { kind: CheckoutOperationName; hasConflicts: boolean };

export type SwitchHeadFact =
  | { kind: "branch"; branchName: string }
  | { kind: "unborn"; branchName: string | null }
  | { kind: "detached" }
  | { kind: "unknown"; reason?: string };

export interface SwitchPolicyFacts {
  repoState: "checking" | "not-git" | "git";
  head: SwitchHeadFact;
  operation: SwitchOperationFact;
  dirty: boolean | null;
  targetBranchName: string | null;
  targetBranchExists?: boolean | null;
}

export type SwitchPolicyDecision =
  | { kind: "ready" }
  | { kind: "already-current" }
  | { kind: "checking" }
  | { kind: "not-git" }
  | { kind: "conflicts"; operation: CheckoutOperationName }
  | { kind: "in-progress-operation"; operation: CheckoutOperationName }
  | { kind: "detached" }
  | { kind: "unborn" }
  | { kind: "unknown-head"; reason?: string }
  | { kind: "missing-branch"; branchName: string }
  | { kind: "dirty" };

/**
 * Single switch-blocker policy shared by server, host, and UI.
 * Precedence: repoState -> already-current -> active operation (conflicts before
 * non-conflicted, both before detached/dirty since rebase detaches HEAD) ->
 * HEAD state (detached -> unborn -> unknown) -> missing target -> dirty.
 */
export function evaluateSwitchPolicy(
  facts: SwitchPolicyFacts,
): SwitchPolicyDecision {
  if (facts.repoState !== "git") return { kind: facts.repoState };

  const { head, operation, targetBranchName } = facts;
  if (
    targetBranchName !== null &&
    (head.kind === "branch" || head.kind === "unborn") &&
    head.branchName === targetBranchName
  ) {
    return { kind: "already-current" };
  }

  if (operation.kind !== "none") {
    return operation.hasConflicts
      ? { kind: "conflicts", operation: operation.kind }
      : { kind: "in-progress-operation", operation: operation.kind };
  }

  if (head.kind === "detached" || head.kind === "unborn") {
    return { kind: head.kind };
  }
  if (head.kind === "unknown") {
    return head.reason === undefined
      ? { kind: "unknown-head" }
      : { kind: "unknown-head", reason: head.reason };
  }

  if (facts.targetBranchExists === false && targetBranchName !== null) {
    return { kind: "missing-branch", branchName: targetBranchName };
  }

  return facts.dirty === true ? { kind: "dirty" } : { kind: "ready" };
}
