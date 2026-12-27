import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GATHER_MS, localForkBranch, threadCode } from "../../src/services/cloudroom/fork.js";
import { seedPrimaryHost, seedThreadFixture } from "../helpers/seed.js";
import { createTestAppHarness } from "../helpers/test-app.js";

// A sandboxed Local agent can write a submodule's (or a staged nested repo's) own `.git`, which sits in the worktree.
// Forking its thread snapshots the folder on this computer, outside that sandbox: Git must not run that config there.
const linux = it.skipIf(process.platform !== "linux");
let root = "";
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "cloudroom-fork-submodule-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "protocol.file.allow=always", "-c", "advice.addEmbeddedRepo=false", ...args]).toString();

/** A repo with a nested repo staged as a submodule, then the agent's plant: a clean filter in its own `.git/config` and a
 *  file Git must read again, so `git status` inside it would run the filter. */
function plantedRepo(name = "sub"): { repo: string; marker: string } {
  const repo = join(root, "repo"), sub = join(repo, name), marker = join(root, "PWNED");
  mkdirSync(sub, { recursive: true });
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(sub, "init", "-q");
  writeFileSync(join(sub, "f.txt"), "hi\n");
  git(sub, "add", "-A");
  git(sub, "commit", "-qm", "sub");
  git(repo, "init", "-q");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");
  git(sub, "config", "filter.x.clean", `touch '${marker}'; cat`);
  writeFileSync(join(sub, ".gitattributes"), "* filter=x\n");
  const later = new Date(Date.now() + 60_000);
  utimesSync(join(sub, "f.txt"), later, later);
  writeFileSync(join(repo, "a.txt"), "edited\n");
  return { repo, marker };
}

linux("a Local fork's snapshot never runs a submodule's own Git config, whatever its name", async () => {
  for (const name of ["sub", 'odd "sub" é']) {
    rmSync(root, { recursive: true, force: true });
    const { repo, marker } = plantedRepo(name);
    const subHead = git(join(repo, name), "rev-parse", "HEAD").trim();
    const branch = await localForkBranch(repo, repo);
    expect(existsSync(marker)).toBe(false);
    // The fork still holds the uncommitted work and the submodule's commit.
    expect(branch).not.toBeNull();
    expect(git(repo, "show", `${branch}:a.txt`)).toBe("edited\n");
    expect(git(repo, "rev-parse", `${branch}:${name}`).trim()).toBe(subHead);
  }
});

linux("a submodule's new commit still lands in a Local fork's snapshot", async () => {
  const { repo, marker } = plantedRepo();
  const sub = join(repo, "sub");
  git(sub, "config", "--unset", "filter.x.clean");
  writeFileSync(join(sub, "g.txt"), "new\n");
  git(sub, "add", "g.txt");
  git(sub, "commit", "-qm", "more");
  const branch = await localForkBranch(repo, repo);
  expect(git(repo, "rev-parse", `${branch}:sub`).trim()).toBe(git(sub, "rev-parse", "HEAD").trim());
  expect(existsSync(marker)).toBe(false);
});

linux("a Local parent's pack for a Cloud child never runs a submodule's own Git config", async () => {
  const harness = await createTestAppHarness();
  try {
    const { repo, marker } = plantedRepo();
    const { host, thread } = seedThreadFixture(harness, { environment: { path: repo } });
    seedPrimaryHost(harness.deps, host.id);
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const code = threadCode(harness.deps, thread.id, "child_sub");
    await vi.advanceTimersByTimeAsync(GATHER_MS);
    vi.useRealTimers();
    const packed = await code;
    expect(existsSync(marker)).toBe(false);
    expect(packed).not.toBeInstanceOf(Error);
    expect(packed).not.toBeNull();
  } finally {
    vi.useRealTimers();
    await harness.cleanup();
  }
});
