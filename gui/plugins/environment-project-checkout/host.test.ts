import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createFakePluginHost } from "@cloudroom/plugin-sdk/testing";
import { experimental_createHostEntryHarness } from "@cloudroom/plugin-sdk/testing/host";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PROJECT_CHECKOUT_ENVIRONMENT_PROVIDER_ID } from "./provider-id.js";

const runGitCalls = vi.hoisted(() => ({
  entries: [] as Array<{
    args: string[];
    trustCheckoutConfig: boolean;
    hooks: boolean;
  }>,
}));

vi.mock("room-environment-provider-host/git", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("room-environment-provider-host/git")>();
  return {
    ...actual,
    runGit: vi.fn(
      (args: string[], options: Parameters<typeof actual.runGit>[1]) => {
        runGitCalls.entries.push({
          args: [...args],
          trustCheckoutConfig: options.trustCheckoutConfig === true,
          hooks: options.hooks === true,
        });
        return actual.runGit(args, options);
      },
    ),
  };
});

import { runGit } from "room-environment-provider-host/git";
import { createCheckoutHostEntry } from "./host.js";
import serverPlugin from "./server.js";

const execFileAsync = promisify(execFile);
const temporaryRoots: string[] = [];

async function git(
  cwd: string,
  args: string[],
  extraEnv?: Record<string, string>,
): Promise<string> {
  const result = await execFileAsync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "room-test",
      GIT_AUTHOR_EMAIL: "room-test@example.com",
      GIT_COMMITTER_NAME: "room-test",
      GIT_COMMITTER_EMAIL: "room-test@example.com",
      ...extraEnv,
    },
  });
  return result.stdout;
}

async function createRepository(): Promise<{
  root: string;
  repo: string;
  dataDir: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "room-checkout-plugin-"));
  temporaryRoots.push(root);
  const repo = join(root, "repo");
  const dataDir = join(root, "plugin-data");
  await execFileAsync("mkdir", ["-p", repo, dataDir]);
  await git(repo, ["init", "--initial-branch=main"]);
  await writeFile(join(repo, "README.md"), "hello\n");
  await git(repo, ["add", "."]);
  await git(repo, ["commit", "-m", "initial"]);
  return { root, repo, dataDir };
}

function createHarness(dataDir: string) {
  return experimental_createHostEntryHarness(createCheckoutHostEntry(), {
    experimental_paths: { dataDir, tempDir: join(dataDir, "tmp") },
  });
}

function progressText(harness: ReturnType<typeof createHarness>): string {
  return harness
    .experimental_getSignals()
    .map((event) => event.payload.text)
    .join("\n");
}

afterEach(async () => {
  runGitCalls.entries.length = 0;
  await Promise.all(
    temporaryRoots
      .splice(0)
      .map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("checkout host entry", () => {
  it("attaches to the checkout as it is", async () => {
    const { repo, dataDir } = await createRepository();
    const harness = createHarness(dataDir);
    runGitCalls.entries.length = 0;

    const result = await harness.experimental_call("attach", {
      operationId: "plain",
      path: repo,
      branch: null,
    });
    expect(result).toEqual({
      status: "attached",
      path: repo,
      branchName: "main",
    });
    expect(progressText(harness)).not.toContain("Using");
    expect(runGitCalls.entries.length).toBeLessThanOrEqual(2);
    await harness.experimental_dispose();
  });

  it("switches to an existing branch and creates a new one from a base", async () => {
    const { repo, dataDir } = await createRepository();
    await git(repo, ["branch", "release"]);
    const harness = createHarness(dataDir);

    const existing = await harness.experimental_call("attach", {
      operationId: "existing",
      path: repo,
      branch: { kind: "existing", name: "release" },
    });
    expect(existing).toEqual({
      status: "attached",
      path: repo,
      branchName: "release",
    });
    expect((await git(repo, ["symbolic-ref", "--quiet", "HEAD"])).trim()).toBe(
      "refs/heads/release",
    );
    expect(progressText(harness)).toContain("Switched to branch release");

    const signals = harness.experimental_getSignals().map((e) => ({
      text: e.payload.text,
      status: e.payload.status,
    }));
    expect(signals).toEqual([
      { text: "Waiting to switch to branch release", status: "started" },
      { text: "Ready to switch to branch release", status: "completed" },
      { text: "Switching to branch release", status: "started" },
      { text: "Switched to branch release", status: "completed" },
    ]);

    const created = await harness.experimental_call("attach", {
      operationId: "new",
      path: repo,
      branch: { kind: "new", name: "room/feature-thr_1", baseBranch: "main" },
    });
    expect(created).toEqual({
      status: "attached",
      path: repo,
      branchName: "room/feature-thr_1",
    });
    expect((await git(repo, ["symbolic-ref", "--quiet", "HEAD"])).trim()).toBe(
      "refs/heads/room/feature-thr_1",
    );
    expect(progressText(harness)).toContain(
      "Created branch room/feature-thr_1",
    );
    await harness.experimental_dispose();
  });

  it("resumes the same branch switch idempotently after restart", async () => {
    const { repo, dataDir } = await createRepository();
    await git(repo, ["branch", "release"]);
    const first = createHarness(dataDir);
    expect(
      await first.experimental_call("attach", {
        operationId: "same-path-key-1",
        path: repo,
        branch: { kind: "existing", name: "release" },
      }),
    ).toMatchObject({ status: "attached", branchName: "release" });
    await first.experimental_dispose();

    const restarted = createHarness(dataDir);
    expect(
      await restarted.experimental_call("attach", {
        operationId: "same-path-key-2",
        path: repo,
        branch: { kind: "existing", name: "release" },
      }),
    ).toMatchObject({ status: "attached", branchName: "release" });
    expect(progressText(restarted)).toContain("Already on branch release");
    await restarted.experimental_dispose();
  });

  it("handles a branch and tag sharing the same name via full ref names", async () => {
    const { repo, dataDir } = await createRepository();
    await git(repo, ["branch", "feature"]);
    await git(repo, ["tag", "feature"]);
    const harness = createHarness(dataDir);

    const firstAttach = await harness.experimental_call("attach", {
      operationId: "tag-collision-1",
      path: repo,
      branch: { kind: "existing", name: "feature" },
    });
    expect(firstAttach).toEqual({
      status: "attached",
      path: repo,
      branchName: "feature",
    });

    const inspection = await harness.experimental_call("inspectCheckout", {
      path: repo,
    });
    expect(inspection).toMatchObject({
      isGitRepo: true,
      checkout: { kind: "branch", branchName: "feature" },
      hasUncommittedChanges: false,
      operation: { kind: "none" },
    });

    const secondAttach = await harness.experimental_call("attach", {
      operationId: "tag-collision-2",
      path: repo,
      branch: { kind: "existing", name: "feature" },
    });
    expect(secondAttach).toEqual({
      status: "attached",
      path: repo,
      branchName: "feature",
    });
    expect(progressText(harness)).toContain("Already on branch feature");
    await harness.experimental_dispose();
  });

  it("checks out an origin-only branch even when a tag and second remote share its name", async () => {
    const { root, repo, dataDir } = await createRepository();
    const origin = join(root, "origin.git");
    const upstream = join(root, "upstream.git");
    await execFileAsync("mkdir", ["-p", origin, upstream]);
    await git(origin, ["init", "--bare", "--initial-branch=main"]);
    await git(upstream, ["init", "--bare", "--initial-branch=main"]);
    await git(repo, ["remote", "add", "origin", origin]);
    await git(repo, ["remote", "add", "upstream", upstream]);
    await git(repo, ["push", "-u", "origin", "main"]);
    await git(repo, ["switch", "-c", "remote-feature"]);
    await writeFile(join(repo, "remote.txt"), "from origin\n");
    await git(repo, ["add", "."]);
    await git(repo, ["commit", "-m", "remote commit"]);
    await git(repo, ["push", "-u", "origin", "remote-feature"]);
    await git(repo, ["push", "upstream", "remote-feature"]);
    await git(repo, ["switch", "main"]);
    await git(repo, ["branch", "-D", "remote-feature"]);
    await git(repo, ["tag", "remote-feature"]);

    const harness = createHarness(dataDir);
    runGitCalls.entries.length = 0;
    const result = await harness.experimental_call("attach", {
      operationId: "origin-only",
      path: repo,
      branch: { kind: "existing", name: "remote-feature" },
    });
    expect(result).toEqual({
      status: "attached",
      path: repo,
      branchName: "remote-feature",
    });
    expect(runGitCalls.entries.length - 1).toBeLessThanOrEqual(6);
    expect((await git(repo, ["symbolic-ref", "--quiet", "HEAD"])).trim()).toBe(
      "refs/heads/remote-feature",
    );
    await harness.experimental_dispose();
  });

  it("meets Git spawn budgets for inspectCheckout and attach-with-switch", async () => {
    const { repo, dataDir } = await createRepository();
    await git(repo, ["branch", "release"]);
    const harness = createHarness(dataDir);

    runGitCalls.entries.length = 0;
    await harness.experimental_call("inspectCheckout", { path: repo });
    expect(runGitCalls.entries.length).toBeLessThanOrEqual(3);

    // Note: runGit spy sees both plugin calls and the 1 rev-parse inside tryWithCheckoutMutationLock.
    // Subtracting the lock's single ["rev-parse", "--absolute-git-dir"] call gives plugin-code spawns.
    runGitCalls.entries.length = 0;
    await harness.experimental_call("attach", {
      operationId: "budget-switch",
      path: repo,
      branch: { kind: "existing", name: "release" },
    });
    const lockCalls = runGitCalls.entries.filter(
      (c) =>
        c.args.length === 2 &&
        c.args[0] === "rev-parse" &&
        c.args[1] === "--absolute-git-dir",
    ).length;
    expect(lockCalls).toBe(1);
    const pluginSwitchCalls = runGitCalls.entries.length - lockCalls;
    expect(pluginSwitchCalls).toBeLessThanOrEqual(6);

    runGitCalls.entries.length = 0;
    await harness.experimental_call("attach", {
      operationId: "budget-already",
      path: repo,
      branch: { kind: "existing", name: "release" },
    });
    const pluginAlreadyCalls = runGitCalls.entries.length - 1;
    expect(pluginAlreadyCalls).toBeLessThanOrEqual(2);

    runGitCalls.entries.length = 0;
    await harness.experimental_call("attach", {
      operationId: "budget-new",
      path: repo,
      branch: { kind: "new", name: "room/budget-new", baseBranch: "main" },
    });
    const pluginNewCalls = runGitCalls.entries.length - 1;
    expect(pluginNewCalls).toBeLessThanOrEqual(6);

    await harness.experimental_dispose();
  });

  it("refuses to switch branches over uncommitted tracked changes but allows untracked files (#92)", async () => {
    const { repo, dataDir } = await createRepository();
    await git(repo, ["branch", "release"]);
    await writeFile(join(repo, "untracked.txt"), "carry me over\n");
    const harness = createHarness(dataDir);

    const withUntracked = await harness.experimental_call("attach", {
      operationId: "untracked-ok",
      path: repo,
      branch: { kind: "existing", name: "release" },
    });
    expect(withUntracked).toEqual({
      status: "attached",
      path: repo,
      branchName: "release",
    });

    await writeFile(join(repo, "README.md"), "edited\n");
    const dirty = await harness.experimental_call("attach", {
      operationId: "dirty",
      path: repo,
      branch: { kind: "existing", name: "main" },
    });
    expect(dirty).toMatchObject({
      status: "failed",
      message: expect.stringContaining("uncommitted changes"),
    });
    expect((await git(repo, ["symbolic-ref", "--quiet", "HEAD"])).trim()).toBe(
      "refs/heads/release",
    );
    await harness.experimental_dispose();
  });

  it("runs the checkout's own clean filter on the switch the user starts, not on automatic Git (#3721)", async () => {
    const { repo, dataDir } = await createRepository();
    const ran = join(dataDir, "filter-ran");
    await writeFile(
      join(dataDir, "strip.sh"),
      `#!/bin/sh\ntouch "${ran}"\ngrep -v '^OUTPUT' || true\n`,
      { mode: 0o755 },
    );
    await git(repo, [
      "config",
      "filter.strip.clean",
      join(dataDir, "strip.sh"),
    ]);
    await writeFile(join(repo, ".gitattributes"), "*.ipynb filter=strip\n");
    await writeFile(join(repo, "nb.ipynb"), "cell\nOUTPUT 1\n");
    await git(repo, ["add", "."]);
    await git(repo, ["commit", "-m", "notebook"]);
    await git(repo, ["branch", "release"]);
    await writeFile(join(repo, "nb.ipynb"), "cell\nOUTPUT 2\n");
    const later = new Date(Date.now() + 5_000);
    await utimes(join(repo, "nb.ipynb"), later, later);
    await rm(ran);

    const automatic = await runGit(
      ["--no-optional-locks", "status", "--porcelain=v1"],
      { cwd: repo },
    );
    expect(automatic.stdout).toContain("nb.ipynb");
    expect(existsSync(ran)).toBe(false);

    const harness = createHarness(dataDir);
    expect(
      await harness.experimental_call("inspectCheckout", { path: repo }),
    ).toMatchObject({ hasUncommittedChanges: false });
    expect(
      await harness.experimental_call("attach", {
        operationId: "filtered",
        path: repo,
        branch: { kind: "existing", name: "release" },
      }),
    ).toMatchObject({ status: "attached", branchName: "release" });
    expect(existsSync(ran)).toBe(true);
    await harness.experimental_dispose();
  });

  it("reports rebase (not detached HEAD) from both host and server during a real paused git rebase without running trusted status (#3721)", async () => {
    const { repo, dataDir } = await createRepository();
    await git(repo, ["branch", "other"]);
    await git(repo, ["switch", "-c", "topic"]);
    await writeFile(join(repo, "topic.txt"), "one\n");
    await git(repo, ["add", "."]);
    await git(repo, ["commit", "-m", "topic commit"]);

    // Pause rebase cleanly mid-way via interactive `break` (HEAD is detached, no conflicts).
    await git(repo, ["rebase", "-i", "main"], {
      GIT_SEQUENCE_EDITOR:
        'sh -c \'printf "break\\n" | cat - "$1" > "$1.tmp" && mv "$1.tmp" "$1"\' --',
    });

    const harness = createHarness(dataDir);
    runGitCalls.entries.length = 0;

    const inspection = await harness.experimental_call("inspectCheckout", {
      path: repo,
    });
    expect(inspection).toMatchObject({
      isGitRepo: true,
      checkout: { kind: "detached" },
      operation: { kind: "rebase", hasConflicts: false },
    });
    expect(runGitCalls.entries.some((c) => c.trustCheckoutConfig)).toBe(false);

    runGitCalls.entries.length = 0;
    const hostAttach = await harness.experimental_call("attach", {
      operationId: "paused-rebase",
      path: repo,
      branch: { kind: "existing", name: "other" },
    });
    expect(hostAttach).toEqual({
      status: "failed",
      message: "Cannot checkout branch while rebase is in progress",
    });
    expect(runGitCalls.entries.some((c) => c.trustCheckoutConfig)).toBe(false);

    // Verify server validate gives the matching rebase reason from the exact real inspection.
    const { bb, harness: serverHarness } = createFakePluginHost({
      pluginId: "environment-project-checkout",
      experimental_callHostRpc: (call) => {
        if (call.method === "inspectCheckout") return inspection;
        throw new Error(`unexpected ${call.method}`);
      },
      sdk: { environments: { list: () => [] }, threads: { list: () => [] } },
    });
    await serverPlugin(bb);
    const provider = serverHarness.registrations.environmentProviders.get(
      PROJECT_CHECKOUT_ENVIRONMENT_PROVIDER_ID,
    );
    const serverDecision = await provider?.validate?.({
      project: {
        id: "p1",
        kind: "standard",
        name: "repo",
        gitRemoteUrl: null,
        createdAt: 1,
        updatedAt: 1,
      },
      host: { id: "host-a", name: "Host" } as never,
      projectCheckout: { experimental_ownsPath: false, path: repo },
      gitRemote: null,
      inputs: { branch: { kind: "existing", name: "other" } },
    });
    expect(serverDecision).toEqual({
      action: "refuse",
      message: "Checkout blocked by an in-progress rebase",
    });

    await serverHarness.lifecycle.dispose();
    await harness.experimental_dispose();
  });

  it("reports unresolved conflicts during a real conflicted git rebase", async () => {
    const { repo, dataDir } = await createRepository();
    await git(repo, ["switch", "-c", "topic"]);
    await writeFile(join(repo, "README.md"), "topic\n");
    await git(repo, ["commit", "-am", "topic change"]);
    await git(repo, ["switch", "main"]);
    await writeFile(join(repo, "README.md"), "main\n");
    await git(repo, ["commit", "-am", "main change"]);
    await git(repo, ["switch", "topic"]);
    await expect(git(repo, ["rebase", "main"])).rejects.toThrow();

    const harness = createHarness(dataDir);
    const inspection = await harness.experimental_call("inspectCheckout", {
      path: repo,
    });
    expect(inspection).toMatchObject({
      isGitRepo: true,
      checkout: { kind: "detached" },
      operation: { kind: "rebase", hasConflicts: true },
    });
    const hostAttach = await harness.experimental_call("attach", {
      operationId: "conflict-rebase",
      path: repo,
      branch: { kind: "existing", name: "main" },
    });
    expect(hostAttach).toEqual({
      status: "failed",
      message: "Cannot checkout branch while rebase has unresolved conflicts",
    });
    await harness.experimental_dispose();
  });

  it("refuses detached HEAD, unborn branch, missing branch, and non-git branch switches", async () => {
    const { root, repo, dataDir } = await createRepository();
    await git(repo, ["branch", "release"]);
    const harness = createHarness(dataDir);

    // Missing branch
    expect(
      await harness.experimental_call("attach", {
        operationId: "missing-branch",
        path: repo,
        branch: { kind: "existing", name: "does-not-exist" },
      }),
    ).toEqual({
      status: "failed",
      message: "Cannot checkout missing branch does-not-exist",
    });

    // Detached HEAD
    await git(repo, ["checkout", "--detach", "HEAD"]);
    expect(
      await harness.experimental_call("attach", {
        operationId: "detached",
        path: repo,
        branch: { kind: "existing", name: "release" },
      }),
    ).toEqual({
      status: "failed",
      message:
        "Cannot checkout branch while the workspace is on a detached HEAD",
    });

    // Unborn repository (0 commits)
    const unborn = join(root, "unborn");
    await execFileAsync("mkdir", ["-p", unborn]);
    await git(unborn, ["init", "--initial-branch=main"]);
    expect(
      await harness.experimental_call("attach", {
        operationId: "unborn",
        path: unborn,
        branch: { kind: "existing", name: "release" },
      }),
    ).toEqual({
      status: "failed",
      message:
        "Cannot checkout branch before the current branch has an initial commit",
    });
    // Attaching to the current unborn branch name succeeds idempotently
    expect(
      await harness.experimental_call("attach", {
        operationId: "unborn-same",
        path: unborn,
        branch: { kind: "existing", name: "main" },
      }),
    ).toEqual({
      status: "attached",
      path: unborn,
      branchName: "main",
    });

    // Non-git folder
    const plainDir = join(root, "plain-dir");
    await execFileAsync("mkdir", ["-p", plainDir]);
    expect(
      await harness.experimental_call("attach", {
        operationId: "non-git-branch",
        path: plainDir,
        branch: { kind: "existing", name: "main" },
      }),
    ).toMatchObject({
      status: "failed",
      message: expect.stringContaining("non-git workspace"),
    });
    expect(
      await harness.experimental_call("attach", {
        operationId: "non-git-plain",
        path: plainDir,
        branch: null,
      }),
    ).toEqual({
      status: "attached",
      path: plainDir,
      branchName: null,
    });

    await harness.experimental_dispose();
  });

  it("propagates abort instead of returning failed when pre-aborted or cancelled while queued", async () => {
    const { repo, dataDir } = await createRepository();
    await git(repo, ["branch", "release"]);
    const harness = createHarness(dataDir);
    const preAborted = new AbortController();
    preAborted.abort(new Error("user cancelled"));

    await expect(
      harness.experimental_call(
        "attach",
        {
          operationId: "aborted",
          path: repo,
          branch: { kind: "existing", name: "release" },
        },
        { signal: preAborted.signal },
      ),
    ).rejects.toThrow();

    // Hold the checkout mutation lock and abort a queued attach, then confirm the lock still works after release.
    const { tryWithCheckoutMutationLock } =
      await import("room-environment-provider-host/locks");
    let releaseLock!: () => void;
    const lockHeld = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    let enteredLock!: () => void;
    const lockAcquired = new Promise<void>((resolve) => {
      enteredLock = resolve;
    });
    const holder = tryWithCheckoutMutationLock(repo, async () => {
      enteredLock();
      await lockHeld;
    });
    await lockAcquired;

    const queuedController = new AbortController();
    const queued = harness.experimental_call(
      "attach",
      {
        operationId: "queued-abort",
        path: repo,
        branch: { kind: "existing", name: "release" },
      },
      { signal: queuedController.signal },
    );
    setTimeout(() => queuedController.abort(new Error("queued cancel")), 20);
    await expect(queued).rejects.toThrow();

    releaseLock();
    await holder;

    expect(
      await harness.experimental_call("attach", {
        operationId: "after-queued-abort",
        path: repo,
        branch: { kind: "existing", name: "release" },
      }),
    ).toEqual({
      status: "attached",
      path: repo,
      branchName: "release",
    });

    await harness.experimental_dispose();
  });

  it("serializes concurrent branch switches on the same checkout through the mutation lock", async () => {
    const { repo, dataDir } = await createRepository();
    await git(repo, ["branch", "b1"]);
    await git(repo, ["branch", "b2"]);
    const harness = createHarness(dataDir);

    const [first, second] = await Promise.all([
      harness.experimental_call("attach", {
        operationId: "concurrent-1",
        path: repo,
        branch: { kind: "existing", name: "b1" },
      }),
      harness.experimental_call("attach", {
        operationId: "concurrent-2",
        path: repo,
        branch: { kind: "existing", name: "b2" },
      }),
    ]);

    expect(first).toEqual({ status: "attached", path: repo, branchName: "b1" });
    expect(second).toEqual({
      status: "attached",
      path: repo,
      branchName: "b2",
    });
    expect((await git(repo, ["symbolic-ref", "--quiet", "HEAD"])).trim()).toBe(
      "refs/heads/b2",
    );
    await harness.experimental_dispose();
  });

  it("inspects dirty and detached checkouts", async () => {
    const { repo, dataDir } = await createRepository();
    await writeFile(join(repo, "README.md"), "edited\n");
    const harness = createHarness(dataDir);
    expect(
      await harness.experimental_call("inspectCheckout", { path: repo }),
    ).toMatchObject({
      isGitRepo: true,
      checkout: { kind: "branch", branchName: "main" },
      hasUncommittedChanges: true,
      operation: { kind: "none" },
    });
    await git(repo, ["checkout", "--detach", "HEAD"]);
    expect(
      await harness.experimental_call("inspectCheckout", { path: repo }),
    ).toMatchObject({
      isGitRepo: true,
      checkout: { kind: "detached" },
      operation: { kind: "none" },
    });
    await harness.experimental_dispose();
  });

  it("fails a plain attach on a missing directory", async () => {
    const { dataDir } = await createRepository();
    const harness = createHarness(dataDir);
    const result = await harness.experimental_call("attach", {
      operationId: "missing",
      path: join(dataDir, "nope"),
      branch: null,
    });
    expect(result).toMatchObject({
      status: "failed",
      message: expect.stringContaining("does not exist"),
    });
    await harness.experimental_dispose();
  });

  it("never runs a submodule's own clean filter during untrusted status inspection", async () => {
    const { repo: subSource } = await createRepository();
    const { repo, dataDir } = await createRepository();
    await git(repo, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      "-q",
      subSource,
      "sub",
    ]);
    await git(repo, ["commit", "-m", "add sub"]);
    await git(repo, ["branch", "other"]);
    await git(repo, ["checkout", "--detach", "HEAD"]);

    const subDir = join(repo, "sub");
    const ran = join(dataDir, "ran-sub-clean");
    const ranPosix = ran.replaceAll("\\", "/");
    await git(subDir, [
      "config",
      "filter.pwn.clean",
      `touch "${ranPosix}"; cat`,
    ]);
    await git(subDir, ["config", "filter.pwn.required", "true"]);
    await writeFile(join(subDir, ".gitattributes"), "*.md filter=pwn\n");
    await git(repo, ["config", "submodule.sub.ignore", "none"]);
    await writeFile(join(subDir, "README.md"), "HELLO\n");
    const later = new Date(Date.now() + 5_000);
    await utimes(join(subDir, "README.md"), later, later);

    // Baseline: plain `git status` runs the submodule's filter.
    await git(repo, ["status", "--porcelain"]);
    expect(existsSync(ran)).toBe(true);
    await rm(ran);

    // Detached HEAD forces the untrusted inspection path (`trustCheckoutConfig: false`).
    const harness = createHarness(dataDir);
    const result = await harness.experimental_call("attach", {
      operationId: "detached-submodule",
      path: repo,
      branch: { kind: "existing", name: "other" },
    });
    expect(result).toEqual({
      status: "failed",
      message:
        "Cannot checkout branch while the workspace is on a detached HEAD",
    });
    expect(existsSync(ran)).toBe(false);
    await harness.experimental_dispose();
  });
});
