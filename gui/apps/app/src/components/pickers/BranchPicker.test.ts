import { describe, expect, it } from "vitest";
import {
  buildBranchPickerOptionGroups,
  getMergeBaseBranchCandidateGroups,
  orderBranchPickerOptions,
} from "./BranchPicker";

describe("getMergeBaseBranchCandidateGroups", () => {
  it("prepends an unlisted local or unclassified branch to options", () => {
    expect(
      getMergeBaseBranchCandidateGroups({
        mergeBaseBranch: "release",
        mergeBaseBranchOptions: ["main"],
        remoteMergeBaseBranchOptions: ["origin/main"],
      }),
    ).toEqual({
      options: ["release", "main"],
      remoteOptions: ["origin/main"],
    });
  });

  it("prepends an unlisted remote branch to remoteOptions and skips missing refs", () => {
    expect(
      getMergeBaseBranchCandidateGroups({
        mergeBaseBranch: "origin/release",
        mergeBaseBranchRef: { name: "origin/release", kind: "remote" },
        mergeBaseBranchOptions: ["main"],
        remoteMergeBaseBranchOptions: ["origin/main"],
      }),
    ).toEqual({
      options: ["main"],
      remoteOptions: ["origin/release", "origin/main"],
    });

    expect(
      getMergeBaseBranchCandidateGroups({
        mergeBaseBranch: "deleted-branch",
        mergeBaseBranchRef: { name: "deleted-branch", kind: "missing" },
        mergeBaseBranchOptions: ["main"],
        remoteMergeBaseBranchOptions: ["origin/main"],
      }),
    ).toEqual({
      options: ["main"],
      remoteOptions: ["origin/main"],
    });
  });
});

describe("buildBranchPickerOptionGroups", () => {
  it("deduplicates exact remote refs without collapsing local and origin refs", () => {
    expect(
      buildBranchPickerOptionGroups({
        options: ["main", "develop"],
        remoteOptions: ["origin/main", "develop", "origin/develop"],
      }),
    ).toEqual({
      local: ["main", "develop"],
      remote: ["origin/main", "origin/develop"],
    });
  });
});

describe("orderBranchPickerOptions", () => {
  it("pins the selected branch before the remaining options", () => {
    expect(
      orderBranchPickerOptions({
        options: [
          "develop",
          "main",
          "feature/login",
          "origin/main",
          "origin/feature/login",
        ],
        selectedValue: "origin/feature/login",
      }),
    ).toEqual([
      "origin/feature/login",
      "develop",
      "main",
      "feature/login",
      "origin/main",
    ]);
  });
});
