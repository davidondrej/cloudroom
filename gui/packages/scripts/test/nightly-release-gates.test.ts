import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished } from "vitest";

const testDir = dirname(fileURLToPath(import.meta.url));
const guiRoot = resolve(testDir, "..", "..", "..");
const repoRoot = resolve(guiRoot, "..");
const gatesScript = join(repoRoot, ".github/scripts/nightly-release-gates.sh");
const failureScript = join(
  repoRoot,
  ".github/scripts/nightly-failure-issue.sh",
);
const syncScript = join(repoRoot, ".github/scripts/sync-upstream.sh");
const publishWorkflow = join(repoRoot, ".github/workflows/publish-npx.yml");

function runGate(...args: string[]) {
  return spawnSync("bash", [gatesScript, ...args], { encoding: "utf8" });
}

function runGit(cwd: string, args: string[]) {
  const result = spawnSync(
    "git",
    [
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "tag.gpgsign=false",
      ...args,
    ],
    {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_AUTHOR_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
      },
    },
  );
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout.trim();
}

function makeGhStub(root: string) {
  const bin = join(root, "bin");
  mkdirSync(bin);
  const stub = join(bin, "gh");
  writeFileSync(
    stub,
    `#!/usr/bin/env bash
set -u
printf '%s\\n' "$*" >> "$GH_LOG"
prev=""
for arg in "$@"; do
  if [ "$prev" = "--body-file" ]; then cp "$arg" "$GH_BODY_LOG"; fi
  prev="$arg"
done
joined=" $* "
case "$joined" in
  *" workflow run "*) exit 0 ;;
  *" label create "*) exit 0 ;;
  *" issue list "*)
    if [ -n "\${GH_ISSUE_NUMBER:-}" ]; then printf '%s\\n' "$GH_ISSUE_NUMBER"; fi
    exit 0 ;;
  *" issue create "*) printf 'https://example.invalid/issues/1\\n'; exit 0 ;;
  *" issue comment "*|*" issue edit "*|*" issue reopen "*) exit 0 ;;
  *" issue view "*) printf '%s\\n' "\${GH_ISSUE_STATE:-OPEN}"; exit 0 ;;
  *" run view "*) printf '%s\\n' "\${GH_RUN_LOG:-}"; exit 0 ;;
  *" api "*"has_issues"*)
    printf '%s\\n' "\${GH_HAS_ISSUES:-true}"; exit 0 ;;
  *" api "*"git/ref/tags/nightly-latest"*)
    if [ -n "\${GH_TAG_SHA:-}" ]; then printf '%s\\n' "$GH_TAG_SHA"; exit 0; fi
    printf 'gh: Not Found (HTTP 404)\\n' >&2; exit 1 ;;
  *" api "*"compare/"*) printf '%s\\n' "\${GH_COMPARE_STATUS:-ahead}"; exit 0 ;;
  *) exit 0 ;;
esac
`,
  );
  chmodSync(stub, 0o755);
  return bin;
}

function createSyncFixture({
  alreadyMerged = false,
  conflict = false,
}: { alreadyMerged?: boolean; conflict?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "cloudroom-sync-gates-"));
  onTestFinished(() => rmSync(root, { force: true, recursive: true }));

  const origin = join(root, "origin.git");
  const upstream = join(root, "upstream.git");
  runGit(root, ["init", "-q", "--bare", origin]);
  runGit(root, ["init", "-q", "--bare", upstream]);

  const work = join(root, "work");
  mkdirSync(work);
  runGit(work, ["init", "-q", "-b", "npx"]);
  writeFileSync(join(work, "shared.txt"), "base\n");
  mkdirSync(join(work, ".github/workflows"), { recursive: true });
  writeFileSync(join(work, ".github/workflows/keep.yml"), "name: Fixture\n");
  runGit(work, ["add", "-A"]);
  runGit(work, ["commit", "-qm", "base"]);
  runGit(work, ["remote", "add", "origin", origin]);
  runGit(work, ["remote", "add", "upstream", upstream]);
  runGit(work, ["push", "-q", "-u", "origin", "npx"]);
  // Seed upstream with the same base commit so the fixture has a shared root.
  runGit(work, ["push", "-q", "upstream", "HEAD:main"]);
  if (conflict) {
    writeFileSync(join(work, "shared.txt"), "fork\n");
    runGit(work, ["add", "-A"]);
    runGit(work, ["commit", "-qm", "fork change"]);
  }

  const upstreamWork = join(root, "upstream-work");
  runGit(root, ["clone", "-q", upstream, upstreamWork]);
  runGit(upstreamWork, ["checkout", "-q", "main"]);
  if (conflict) {
    writeFileSync(join(upstreamWork, "shared.txt"), "upstream\n");
  } else {
    writeFileSync(join(upstreamWork, "upstream.txt"), "from upstream\n");
  }
  runGit(upstreamWork, ["add", "-A"]);
  runGit(upstreamWork, ["commit", "-qm", "upstream change"]);
  runGit(upstreamWork, ["push", "-q", "-u", "origin", "main"]);

  runGit(work, ["fetch", "-q", "upstream", "main"]);
  if (alreadyMerged) {
    runGit(work, ["merge", "-q", "--no-ff", "--no-edit", "upstream/main"]);
    runGit(work, ["push", "-q", "origin", "npx"]);
  }

  const bin = makeGhStub(root);
  const ghLog = join(root, "gh.log");
  const ghBodyLog = join(root, "gh-body.log");
  writeFileSync(ghLog, "");
  writeFileSync(ghBodyLog, "");

  return { bin, ghBodyLog, ghLog, origin, root, work };
}

type SyncFixture = ReturnType<typeof createSyncFixture>;

function runSync(fixture: SyncFixture, overrides: Record<string, string> = {}) {
  return spawnSync("bash", [syncScript], {
    cwd: fixture.work,
    encoding: "utf8",
    env: {
      ...process.env,
      DEFAULT_BRANCH: "npx",
      DRY_RUN: "false",
      ENABLE_NIGHTLY: "true",
      EVENT_NAME: "schedule",
      GH_BODY_LOG: fixture.ghBodyLog,
      GH_COMPARE_STATUS: "ahead",
      GH_LOG: fixture.ghLog,
      GH_REPO: "owner/repo",
      GH_TAG_SHA: "",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_AUTHOR_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      HOME: fixture.root,
      PATH: `${fixture.bin}:${process.env.PATH ?? ""}`,
      RUN_URL: "https://example.invalid/actions/runs/42",
      ...overrides,
    },
  });
}

function workflowSection(name: string) {
  const workflow = readFileSync(publishWorkflow, "utf8");
  const marker = `\n  ${name}:\n`;
  const start = workflow.indexOf(marker);
  if (start < 0) throw new Error(`workflow job ${name} is missing`);
  const rest = workflow.slice(start + marker.length);
  const next = /\n  [a-z][a-z0-9-]*:\n/.exec(rest);
  return next ? rest.slice(0, next.index) : rest;
}

describe("exact-SHA gate", () => {
  it("accepts a full lowercase 40-character commit SHA", () => {
    const result = runGate("exact-sha", "a".repeat(40));
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("exact SHA");
  });

  it.each([
    ["short", "a".repeat(39)],
    ["uppercase", "A".repeat(40)],
    ["ref", "refs/heads/npx"],
    ["non-hex", "g".repeat(40)],
  ])("rejects a %s commit reference", (_label, sha) => {
    const result = runGate("exact-sha", sha);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("40-character Git SHA");
  });
});

describe("nightly-latest direction gate", () => {
  it.each(["ahead", "identical"])("allows %s", (status) => {
    expect(
      runGate("tag-direction", status, "a".repeat(40), "b".repeat(40)).status,
    ).toBe(0);
  });

  it.each(["behind", "diverged"])("refuses %s", (status) => {
    const result = runGate(
      "tag-direction",
      status,
      "a".repeat(40),
      "b".repeat(40),
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("refusing to move nightly backwards");
  });

  it("refuses an unknown comparison status", () => {
    const result = runGate(
      "tag-direction",
      "unknown",
      "a".repeat(40),
      "b".repeat(40),
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Unknown nightly-latest comparison");
  });
});

describe("channel and stable approval gates", () => {
  it("forces scheduled runs to nightly even when latest is requested", () => {
    const result = runGate("scheduled-tag", "schedule", "latest");
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("nightly");
  });

  it("keeps the requested tag for manual runs", () => {
    const result = runGate("scheduled-tag", "workflow_dispatch", "latest");
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("latest");
  });

  it.each([
    ["scheduled nightly", "schedule", "nightly", "true"],
    ["manual nightly", "workflow_dispatch", "nightly", "false"],
    ["manual latest", "workflow_dispatch", "latest", "false"],
  ])("accepts %s", (_label, event, tag, automated) => {
    expect(runGate("channel", event, tag, automated).status).toBe(0);
  });

  it("refuses a scheduled latest publish", () => {
    const result = runGate("channel", "schedule", "latest", "true");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "Scheduled runs may only publish the nightly channel",
    );
  });

  it("refuses an automated latest publish", () => {
    const result = runGate("channel", "workflow_dispatch", "latest", "true");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "Automated runs may only publish the nightly channel",
    );
  });

  it("refuses stable latest without explicit approval", () => {
    const result = runGate(
      "stable-approval",
      "workflow_dispatch",
      "latest",
      "false",
      "false",
      "false",
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("approve_latest=true");
  });

  it("refuses stable latest when the run is not a manual dispatch", () => {
    const result = runGate(
      "stable-approval",
      "schedule",
      "latest",
      "false",
      "true",
      "false",
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("manual workflow_dispatch");
  });

  it("refuses stable latest on a dry run", () => {
    const result = runGate(
      "stable-approval",
      "workflow_dispatch",
      "latest",
      "true",
      "true",
      "false",
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("dry_run=false");
  });

  it("allows stable latest only with manual dispatch, dry_run=false, and approval", () => {
    expect(
      runGate(
        "stable-approval",
        "workflow_dispatch",
        "latest",
        "false",
        "true",
        "false",
      ).status,
    ).toBe(0);
  });

  it("refuses an automated stable latest publish even with approval", () => {
    const result = runGate(
      "stable-approval",
      "workflow_dispatch",
      "latest",
      "false",
      "true",
      "true",
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "Automated runs may not publish stable latest",
    );
  });
});

describe("publish gate", () => {
  it("refuses every dry run", () => {
    const result = runGate(
      "publish",
      "workflow_dispatch",
      "nightly",
      "true",
      "false",
      "false",
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("dry_run=true");
  });

  it("allows a scheduled nightly publish", () => {
    expect(
      runGate("publish", "schedule", "nightly", "false", "false", "true")
        .status,
    ).toBe(0);
  });

  it("refuses a scheduled stable latest publish", () => {
    const result = runGate(
      "publish",
      "schedule",
      "latest",
      "false",
      "true",
      "true",
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "Scheduled runs may only publish the nightly channel",
    );
  });

  it("refuses a stable latest publish without approval", () => {
    const result = runGate(
      "publish",
      "workflow_dispatch",
      "latest",
      "false",
      "false",
      "false",
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("approve_latest=true");
  });
});

describe("sync-upstream conflict fixture", () => {
  it("aborts the merge, pushes nothing, opens the issue, and never dispatches publish", () => {
    const fixture = createSyncFixture({ conflict: true });
    const before = runGit(fixture.work, ["rev-parse", "HEAD"]);
    const originBefore = runGit(fixture.root, [
      "--git-dir",
      fixture.origin,
      "rev-parse",
      "npx",
    ]);

    const result = runSync(fixture);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Merge failed; aborted");
    expect(runGit(fixture.work, ["status", "--porcelain"])).toBe("");
    expect(runGit(fixture.work, ["rev-parse", "HEAD"])).toBe(before);
    expect(
      runGit(fixture.root, ["--git-dir", fixture.origin, "rev-parse", "npx"]),
    ).toBe(originBefore);

    const ghLog = readFileSync(fixture.ghLog, "utf8");
    expect(ghLog).not.toContain("workflow run");
    expect(ghLog).toContain("issue create");

    const body = readFileSync(fixture.ghBodyLog, "utf8");
    expect(body).toContain("https://example.invalid/actions/runs/42");
    expect(body).toContain("shared.txt");
    expect(body).toContain("nothing was pushed");
  });

  it("updates and reopens the existing upstream-sync issue", () => {
    const fixture = createSyncFixture({ conflict: true });

    const result = runSync(fixture, {
      GH_ISSUE_NUMBER: "7",
      GH_ISSUE_STATE: "CLOSED",
    });

    expect(result.status).toBe(1);
    const ghLog = readFileSync(fixture.ghLog, "utf8");
    expect(ghLog).toContain("issue edit 7");
    expect(ghLog).toContain("issue reopen 7");
    expect(ghLog).not.toContain("workflow run");
    expect(ghLog).not.toContain("issue create");

    const body = readFileSync(fixture.ghBodyLog, "utf8");
    expect(body).toContain("https://example.invalid/actions/runs/42");
    expect(body).toContain("shared.txt");
  });
});

describe("sync-upstream dispatch fixture", () => {
  it("dispatches the exact merge SHA after a clean merge", () => {
    const fixture = createSyncFixture();
    const before = runGit(fixture.work, ["rev-parse", "HEAD"]);

    const result = runSync(fixture);

    expect(result.status).toBe(0);
    const after = runGit(fixture.work, ["rev-parse", "HEAD"]);
    expect(after).not.toBe(before);
    expect(
      runGit(fixture.root, ["--git-dir", fixture.origin, "rev-parse", "npx"]),
    ).toBe(after);

    const ghLog = readFileSync(fixture.ghLog, "utf8");
    expect(ghLog).toContain(
      `workflow run publish-npx.yml --ref npx -f npm_tag=nightly -f dry_run=false -f commit_sha=${after} -f automated=true`,
    );
    expect(ghLog).not.toContain("issue create");
  });

  it("does not dispatch when nightly-latest already points at HEAD", () => {
    const fixture = createSyncFixture({ alreadyMerged: true });
    const before = runGit(fixture.work, ["rev-parse", "HEAD"]);

    const result = runSync(fixture, { GH_TAG_SHA: before });

    expect(result.status).toBe(0);
    expect(runGit(fixture.work, ["rev-parse", "HEAD"])).toBe(before);
    const ghLog = readFileSync(fixture.ghLog, "utf8");
    expect(ghLog).toContain("git/ref/tags/nightly-latest");
    expect(ghLog).not.toContain("workflow run");
  });
});

describe("nightly failure issue fixture", () => {
  it("comments on and reopens the existing nightly-failure issue with run logs", () => {
    const root = mkdtempSync(join(tmpdir(), "cloudroom-failure-issue-"));
    onTestFinished(() => rmSync(root, { force: true, recursive: true }));
    const bin = makeGhStub(root);
    const ghLog = join(root, "gh.log");
    const ghBodyLog = join(root, "gh-body.log");
    writeFileSync(ghLog, "");
    writeFileSync(ghBodyLog, "");

    const result = spawnSync("bash", [failureScript], {
      encoding: "utf8",
      env: {
        ...process.env,
        GH_BODY_LOG: ghBodyLog,
        GH_ISSUE_NUMBER: "7",
        GH_ISSUE_STATE: "CLOSED",
        GH_LOG: ghLog,
        GH_REPO: "owner/repo",
        GH_RUN_LOG: "logs from the failed build\n",
        NEEDS_RESULTS: "prepare=success build-and-smoke=failure",
        PACKAGE_VERSION: "0.1.1-nightly.42.1",
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        RUN_ID: "42",
        RUN_URL: "https://example.invalid/actions/runs/42",
        TARGET_SHA: "a".repeat(40),
      },
    });

    expect(result.status).toBe(0);
    const ghLogText = readFileSync(ghLog, "utf8");
    expect(ghLogText).toContain("run view 42");
    expect(ghLogText).toContain("--log-failed");
    expect(ghLogText).toContain("label create nightly-failure");
    expect(ghLogText).toContain(
      "issue list --repo owner/repo --label nightly-failure --state all",
    );
    expect(ghLogText).toContain("issue comment 7");
    expect(ghLogText).toContain("issue reopen 7");

    const body = readFileSync(ghBodyLog, "utf8");
    expect(body).toContain("https://example.invalid/actions/runs/42");
    expect(body).toContain("logs from the failed build");
  });

  it("skips reporting when the repository disabled Issues", () => {
    const root = mkdtempSync(join(tmpdir(), "cloudroom-failure-issue-"));
    onTestFinished(() => rmSync(root, { force: true, recursive: true }));
    const bin = makeGhStub(root);
    const ghLog = join(root, "gh.log");
    const ghBodyLog = join(root, "gh-body.log");
    writeFileSync(ghLog, "");
    writeFileSync(ghBodyLog, "");

    const result = spawnSync("bash", [failureScript], {
      encoding: "utf8",
      env: {
        ...process.env,
        GH_BODY_LOG: ghBodyLog,
        GH_HAS_ISSUES: "false",
        GH_ISSUE_NUMBER: "7",
        GH_ISSUE_STATE: "CLOSED",
        GH_LOG: ghLog,
        GH_REPO: "owner/repo",
        GH_RUN_LOG: "logs from the failed build\n",
        NEEDS_RESULTS: "prepare=success build-and-smoke=failure",
        PACKAGE_VERSION: "0.1.1-nightly.42.1",
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        RUN_ID: "42",
        RUN_URL: "https://example.invalid/actions/runs/42",
        TARGET_SHA: "a".repeat(40),
      },
    });

    expect(result.status).toBe(0);
    const ghLogText = readFileSync(ghLog, "utf8");
    expect(ghLogText).toContain("api repos/owner/repo --jq .has_issues");
    expect(ghLogText).not.toContain("run view 42");
    expect(ghLogText).not.toContain("issue create");
    expect(ghLogText).not.toContain("issue comment");
  });
});

describe("publish workflow release gates", () => {
  it("moves nightly-latest only after npm version and dist-tag verification", () => {
    const verify = workflowSection("verify-publish");
    expect(
      verify.indexOf("Verify the version and dist-tag on npm"),
    ).toBeGreaterThanOrEqual(0);
    expect(
      verify.indexOf("Verify the version and dist-tag on npm"),
    ).toBeLessThan(verify.indexOf("Move the nightly-latest tag"));
    const move = verify.slice(verify.indexOf("Move the nightly-latest tag"));
    expect(move).toContain("RELEASE_NPM_TAG == 'nightly'");
    expect(move).toContain("RELEASE_DRY_RUN == 'false'");
    expect(move).toContain("nightly-release-gates.sh tag-direction");
    expect(move).toContain("nothing to move");
  });

  it("requires explicit manual approval for stable latest", () => {
    const workflow = readFileSync(publishWorkflow, "utf8");
    expect(workflow).toContain("approve_latest:");
    const publish = workflowSection("publish");
    expect(publish).toContain("inputs.npm_tag != 'latest'");
    expect(publish).toContain("inputs.approve_latest == true");
    expect(publish).toContain("inputs.automated == false");
    expect(publish).toContain("nightly-release-gates.sh publish");
    const prepare = workflowSection("prepare");
    expect(prepare).toContain("nightly-release-gates.sh channel");
    expect(prepare).toContain("nightly-release-gates.sh stable-approval");
  });

  it("keeps the lifecycle smoke on both Node versions before publish", () => {
    expect(workflowSection("publish")).toContain(
      "needs: [prepare, build-and-smoke, smoke-nightly]",
    );
    const smoke = workflowSection("smoke-nightly");
    expect(smoke).toContain("node: [22, 24]");
    expect(smoke).toContain("smoke-nightly.mjs");
  });

  it("opens one deduped nightly-failure issue without any automatic rollback", () => {
    const failure = workflowSection("nightly-failure");
    expect(failure).toContain("always()");
    expect(failure).toContain("contains(needs.*.result, 'failure')");
    expect(failure).toContain("inputs.npm_tag == 'nightly'");
    expect(failure).toContain("issues: write");
    expect(failure).toContain("actions: read");
    expect(failure).toContain("nightly-failure-issue.sh");
    expect(failure).toContain("Cloudroom nightly pipeline failed");
    expect(failure).not.toContain("npm publish");
    expect(failure).not.toContain("npm dist-tag");
    expect(failure).not.toContain("refs/tags");
  });

  it("keeps the post-publish health job after verification and tag-free", () => {
    const health = workflowSection("post-publish-health");
    expect(health).toContain("needs: [prepare, publish, verify-publish]");
    expect(health).toContain("inputs.npm_tag == 'nightly'");
    expect(health).toContain("smoke-nightly.mjs");
    expect(health).not.toContain("npm dist-tag");
    expect(health).not.toContain("refs/tags");
  });
});
