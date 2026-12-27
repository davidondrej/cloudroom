import { describe, expect, it } from "vitest";
import {
  evaluateSwitchPolicy,
  type SwitchPolicyDecision,
  type SwitchPolicyFacts,
} from "./switch-policy.js";

function facts(overrides: Partial<SwitchPolicyFacts> = {}): SwitchPolicyFacts {
  return {
    repoState: "git",
    head: { kind: "branch", branchName: "main" },
    operation: { kind: "none" },
    dirty: false,
    targetBranchName: "release",
    ...overrides,
  };
}

describe("evaluateSwitchPolicy", () => {
  it.each<{
    name: string;
    input: SwitchPolicyFacts;
    expected: SwitchPolicyDecision;
  }>([
    {
      name: "checking repo state takes precedence over everything",
      input: facts({
        repoState: "checking",
        head: { kind: "detached" },
        operation: { kind: "rebase", hasConflicts: true },
        dirty: true,
      }),
      expected: { kind: "checking" },
    },
    {
      name: "non-git repo state returns not-git",
      input: facts({
        repoState: "not-git",
        head: { kind: "unknown" },
        dirty: true,
      }),
      expected: { kind: "not-git" },
    },
    {
      name: "already on target branch short-circuits even when dirty or mid-operation",
      input: facts({
        head: { kind: "branch", branchName: "main" },
        targetBranchName: "main",
        operation: { kind: "merge", hasConflicts: true },
        dirty: true,
      }),
      expected: { kind: "already-current" },
    },
    {
      name: "already on unborn target branch short-circuits",
      input: facts({
        head: { kind: "unborn", branchName: "main" },
        targetBranchName: "main",
        dirty: true,
      }),
      expected: { kind: "already-current" },
    },
    {
      name: "conflicts take precedence over detached HEAD during a real rebase",
      input: facts({
        head: { kind: "detached" },
        operation: { kind: "rebase", hasConflicts: true },
        dirty: true,
      }),
      expected: { kind: "conflicts", operation: "rebase" },
    },
    {
      name: "in-progress rebase takes precedence over detached HEAD and dirty state",
      input: facts({
        head: { kind: "detached" },
        operation: { kind: "rebase", hasConflicts: false },
        dirty: true,
      }),
      expected: { kind: "in-progress-operation", operation: "rebase" },
    },
    {
      name: "in-progress merge/cherry-pick/revert without conflicts reports operation",
      input: facts({
        operation: { kind: "cherry-pick", hasConflicts: false },
        dirty: true,
      }),
      expected: { kind: "in-progress-operation", operation: "cherry-pick" },
    },
    {
      name: "detached HEAD takes precedence over dirty and missing-branch",
      input: facts({
        head: { kind: "detached" },
        dirty: true,
        targetBranchExists: false,
      }),
      expected: { kind: "detached" },
    },
    {
      name: "unborn HEAD takes precedence over dirty and missing-branch",
      input: facts({
        head: { kind: "unborn", branchName: "main" },
        dirty: true,
        targetBranchExists: false,
      }),
      expected: { kind: "unborn" },
    },
    {
      name: "unknown HEAD preserves reason",
      input: facts({
        head: { kind: "unknown", reason: "corrupt HEAD" },
        dirty: true,
      }),
      expected: { kind: "unknown-head", reason: "corrupt HEAD" },
    },
    {
      name: "missing target branch takes precedence over dirty",
      input: facts({
        targetBranchName: "ghost",
        targetBranchExists: false,
        dirty: true,
      }),
      expected: { kind: "missing-branch", branchName: "ghost" },
    },
    {
      name: "dirty working tree blocks switch when target exists",
      input: facts({
        targetBranchExists: true,
        dirty: true,
      }),
      expected: { kind: "dirty" },
    },
    {
      name: "clean branch with existing target is ready",
      input: facts({
        targetBranchExists: true,
        dirty: false,
      }),
      expected: { kind: "ready" },
    },
    {
      name: "clean branch with null target (UI general check) is ready",
      input: facts({
        targetBranchName: null,
        dirty: false,
      }),
      expected: { kind: "ready" },
    },
  ])("$name", ({ input, expected }) => {
    expect(evaluateSwitchPolicy(input)).toEqual(expected);
  });
});
