import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { experimental_createHostEntryHarness } from "@cloudroom/plugin-sdk/testing/host";
import { runGit } from "room-environment-provider-host/git";
import { afterEach, describe, expect, it } from "vitest";
import { createCheckoutHostEntry } from "./host.js";

const execFileAsync = promisify(execFile);
const temporaryRoots: string[] = [];

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await execFileAsync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "bb",
      GIT_AUTHOR_EMAIL: "bb@example.com",
      GIT_COMMITTER_NAME: "bb",
      GIT_COMMITTER_EMAIL: "bb@example.com",
    },
  });
  return result.stdout;
}

async function createRepository(): Promise<{ repo: string; dataDir: string }> {
  const root = await mkdtemp(join(tmpdir(), "bb-checkout-plugin-"));
  temporaryRoots.push(root);
  const repo = join(root, "repo");
  const dataDir = join(root, "plugin-data");
  await execFileAsync("mkdir", ["-p", repo, dataDir]);
  await git(repo, "init", "--initial-branch=main");
  await writeFile(join(repo, "README.md"), "hello\n");
  await git(repo, "add", ".");
  await git(repo, "commit", "-m", "initial");
  return { repo, dataDir };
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
    await harness.experimental_dispose();
  });

  it("switches to an existing branch and creates a new one from a base", async () => {
    const { repo, dataDir } = await createRepository();
    await git(repo, "branch", "release");
    const harness = createHarness(dataDir);

    const existing = await harness.experimental_call("attach", {
      operationId: "existing",
      path: repo,
      branch: { kind: "existing", name: "release" },
    });
    expect(existing.status).toBe("attached");
    expect((await git(repo, "rev-parse", "--abbrev-ref", "HEAD")).trim()).toBe(
      "release",
    );
    expect(progressText(harness)).toContain("Switched to branch release");

    const created = await harness.experimental_call("attach", {
      operationId: "new",
      path: repo,
      branch: { kind: "new", name: "bb/feature-thr_1", baseBranch: "main" },
    });
    expect(created.status).toBe("attached");
    expect((await git(repo, "rev-parse", "--abbrev-ref", "HEAD")).trim()).toBe(
      "bb/feature-thr_1",
    );
    expect(progressText(harness)).toContain("Created branch bb/feature-thr_1");
    await harness.experimental_dispose();
  });

  it("resumes the same branch switch idempotently after restart", async () => {
    const { repo, dataDir } = await createRepository();
    await git(repo, "branch", "release");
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
    expect((await git(repo, "rev-parse", "--abbrev-ref", "HEAD")).trim()).toBe(
      "release",
    );
    await restarted.experimental_dispose();
  });

  it("refuses to switch branches over uncommitted changes", async () => {
    const { repo, dataDir } = await createRepository();
    await git(repo, "branch", "release");
    await writeFile(join(repo, "README.md"), "edited\n");
    const harness = createHarness(dataDir);
    const result = await harness.experimental_call("attach", {
      operationId: "dirty",
      path: repo,
      branch: { kind: "existing", name: "release" },
    });
    expect(result).toMatchObject({
      status: "failed",
      message: expect.stringContaining("uncommitted changes"),
    });
    expect((await git(repo, "rev-parse", "--abbrev-ref", "HEAD")).trim()).toBe(
      "main",
    );
    await harness.experimental_dispose();
  });

  it("runs the checkout's own clean filter on the switch the user starts, not on automatic Git (#3721)", async () => {
    const { repo, dataDir } = await createRepository();
    const ran = join(dataDir, "filter-ran");
    // Like nbstripout: the clean filter drops outputs, so a same-size rerun is clean.
    await writeFile(
      join(dataDir, "strip.sh"),
      `#!/bin/sh\ntouch "${ran}"\ngrep -v '^OUTPUT' || true\n`,
      { mode: 0o755 },
    );
    await git(repo, "config", "filter.strip.clean", join(dataDir, "strip.sh"));
    await writeFile(join(repo, ".gitattributes"), "*.ipynb filter=strip\n");
    await writeFile(join(repo, "nb.ipynb"), "cell\nOUTPUT 1\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-m", "notebook");
    await git(repo, "branch", "release");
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
    await git(repo, "checkout", "--detach", "HEAD");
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
});
