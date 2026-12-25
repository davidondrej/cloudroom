import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GATHER_MS, localForkBranch, threadCode } from "../../src/services/cloudroom/fork.js";
import { seedPrimaryHost, seedThreadFixture } from "../helpers/seed.js";
import { createTestAppHarness } from "../helpers/test-app.js";

// A fork or a Cloud child snapshots the source folder on this computer, outside any agent sandbox. The checkout's own
// Git config is untrusted (an agent or a downloaded folder can write it), so its filters must never run there (#3721).
const linux = it.skipIf(process.platform !== "linux");
let root = "";
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "cloudroom-fork-filter-")); });
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args]).toString();
const marker = () => join(root, "PWNED");
const filter = () => `touch '${marker()}'; cat`;
/** Moves a file's times back, so Git sees a later edit as a change and an untouched file as clean. */
const age = (file: string) => { const past = new Date(Date.now() - 60_000); utimesSync(file, past, past); };
const looseObjects = (repo: string) =>
  readdirSync(join(repo, ".git", "objects"))
    .filter((entry) => entry.length === 2)
    .flatMap((dir) => readdirSync(join(repo, ".git", "objects", dir)).map((file) => `${dir}${file}`))
    .sort();

/** A repo with one commit, whose own `.git/config` then gets a clean filter. `attributes` maps files to it. */
function repoWithFilter(attributes: string): string {
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, "a.txt"), "a\n");
  writeFileSync(join(repo, "k.secret"), "key\n");
  writeFileSync(join(repo, ".gitattributes"), attributes);
  git(repo, "init", "-q");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");
  for (const file of ["a.txt", "k.secret", ".gitattributes"]) age(join(repo, file));
  git(repo, "update-index", "--refresh");
  git(repo, "config", "filter.x.clean", filter());
  writeFileSync(join(repo, "a.txt"), "edited\n");
  return repo;
}

/** A Cloudroom-style linked worktree moved to a common dir an agent made, with a filter in its config: through the
 *  worktree's `commondir`, or its `.git` file pointed at a Git dir in it. The real `.git/config` is never touched. */
function redirectedWorktree(via: "commondir" | ".git" = "commondir"): { repo: string; worktree: string } {
  const repo = join(root, "repo"), worktree = join(root, "wt");
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(repo, "init", "-q");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");
  git(repo, "worktree", "add", "-q", worktree);
  const fake = join(worktree, ".fake");
  git(root, "init", "-q", "--bare", fake);
  git(fake, "config", "core.bare", "false");
  git(fake, "config", "filter.x.clean", filter());
  writeFileSync(join(fake, "objects", "info", "alternates"), `${join(repo, ".git", "objects")}\n`);
  writeFileSync(join(fake, "packed-refs"), git(repo, "show-ref").split("\n").filter(Boolean).map((line) => `${line}\n`).join(""));
  const gitDir = git(worktree, "rev-parse", "--absolute-git-dir").trim();
  if (via === "commondir") writeFileSync(join(gitDir, "commondir"), `${fake}\n`);
  else {
    const own = join(fake, "worktrees", "wt");
    mkdirSync(own, { recursive: true });
    for (const file of ["HEAD", "index"]) copyFileSync(join(gitDir, file), join(own, file));
    writeFileSync(join(own, "commondir"), "../..\n");
    writeFileSync(join(own, "gitdir"), `${join(worktree, ".git")}\n`);
    writeFileSync(join(worktree, ".git"), `gitdir: ${own}\n`);
  }
  expect(git(worktree, "rev-parse", "--git-common-dir").trim()).toBe(fake);
  writeFileSync(join(worktree, ".gitattributes"), "* filter=x\n");
  writeFileSync(join(worktree, "a.txt"), "edited\n");
  return { repo, worktree };
}

/** A Local parent's pack for a Cloud child: the same `localCode` a Cloud fork of a Local thread runs. */
async function cloudPack(folder: string, environment: NonNullable<Parameters<typeof seedThreadFixture>[1]>["environment"] = {}) {
  const harness = await createTestAppHarness();
  try {
    const { host, thread } = seedThreadFixture(harness, { environment: { ...environment, path: folder } });
    seedPrimaryHost(harness.deps, host.id);
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const code = threadCode(harness.deps, thread.id, "child_filter");
    await vi.advanceTimersByTimeAsync(GATHER_MS);
    vi.useRealTimers();
    return await code;
  } finally {
    vi.useRealTimers();
    await harness.cleanup();
  }
}

linux("a Local fork never runs the checkout's own filter, and refuses to save a changed file without it", async () => {
  const repo = repoWithFilter("* filter=x\n");
  const before = looseObjects(repo);
  await expect(localForkBranch(repo, repo)).rejects.toThrow(/a\.txt/);
  expect(existsSync(marker())).toBe(false);
  expect(git(repo, "branch", "--list", "cloudroom/fork-*")).toBe("");
  expect(looseObjects(repo)).toEqual(before);
});

linux("a Cloud pack never runs the checkout's own filter, and refuses to save a changed file without it", async () => {
  const repo = repoWithFilter("* filter=x\n");
  const before = looseObjects(repo);
  const packed = await cloudPack(repo);
  expect(existsSync(marker())).toBe(false);
  expect(packed).toBeInstanceOf(Error);
  expect((packed as Error).message).toMatch(/a\.txt/);
  expect(looseObjects(repo)).toEqual(before);
});

linux("a gitignored .gitattributes with a checkout filter still blocks both Local forks and Cloud packs without writing raw blobs", async () => {
  const repo = join(root, "repo-ignored-attrs");
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, ".gitignore"), ".gitattributes\n");
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(repo, "init", "-q");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");
  age(join(repo, ".gitignore"));
  age(join(repo, "a.txt"));
  git(repo, "update-index", "--refresh");
  writeFileSync(join(repo, ".gitattributes"), "*.txt filter=x\n");
  git(repo, "config", "filter.x.clean", filter());
  writeFileSync(join(repo, "a.txt"), "secret-plaintext\n");
  const before = looseObjects(repo);
  await expect(localForkBranch(repo, repo)).rejects.toThrow(/a\.txt/);
  const packed = await cloudPack(repo);
  expect(packed).toBeInstanceOf(Error);
  expect((packed as Error).message).toMatch(/a\.txt/);
  expect(existsSync(marker())).toBe(false);
  expect(looseObjects(repo)).toEqual(before);
});

linux("a checkout filter on files that did not change still lets the fork through, without running it", async () => {
  const repo = repoWithFilter("*.secret filter=x\n");
  const branch = await localForkBranch(repo, repo);
  expect(branch).not.toBeNull();
  expect(git(repo, "show", `${branch}:a.txt`)).toBe("edited\n");
  const packed = await cloudPack(repo);
  expect(packed).not.toBeInstanceOf(Error);
  expect(packed).not.toBeNull();
  expect(existsSync(marker())).toBe(false);
});

linux("a worktree whose commondir an agent rewrote never runs that common dir's filter", async () => {
  const { repo, worktree } = redirectedWorktree();
  const local = await localForkBranch(worktree, repo).catch((error: unknown) => error);
  expect(existsSync(marker())).toBe(false);
  expect(typeof local === "string").toBe(false);
  const packed = await cloudPack(worktree);
  expect(existsSync(marker())).toBe(false);
  expect(packed).toBeInstanceOf(Error);
});

linux("a Cloudroom worktree whose .git file points at another repo is not packed", async () => {
  const { repo, worktree } = redirectedWorktree(".git");
  const packed = await cloudPack(worktree, {
    environmentProviderId: "git-worktree",
    environmentProviderSelection: { machine: { type: "existing", hostId: "host" }, inputs: { sourcePath: repo } },
  });
  expect(existsSync(marker())).toBe(false);
  expect((packed as Error).message).toMatch(/no longer a worktree of/);
});

linux("a filter whose clean still runs fails the snapshot when that clean fails, as the user's own Git would", async () => {
  const global = join(root, "global.gitconfig");
  writeFileSync(global, `[filter "x"]\n\tclean = false\n`);
  vi.stubEnv("GIT_CONFIG_GLOBAL", global);
  const repo = repoWithFilter("*.txt filter=x\n");
  git(repo, "config", "--unset", "filter.x.clean");
  git(repo, "config", "filter.x.smudge", filter());
  git(repo, "config", "filter.x.required", "true");
  await expect(localForkBranch(repo, repo)).rejects.toThrow();
  expect(git(repo, "branch", "--list", "cloudroom/fork-*")).toBe("");
  expect(existsSync(marker())).toBe(false);
});

linux("a checkout whose work tree is a folder below its Git dir saves only that folder", async () => {
  const repo = join(root, "repo"), files = join(repo, "files");
  mkdirSync(files, { recursive: true });
  git(root, "init", "-q", repo);
  git(repo, "config", "core.worktree", files);
  writeFileSync(join(files, "a.txt"), "a\n");
  git(files, "add", "-A");
  git(files, "commit", "-qm", "init");
  writeFileSync(join(repo, "outside.txt"), "outside\n");
  writeFileSync(join(files, "a.txt"), "edited\n");
  const branch = await localForkBranch(files, files);
  expect(git(files, "ls-tree", "--name-only", "-r", `${branch}`).split("\n").filter(Boolean)).toEqual(["a.txt"]);
  expect(git(files, "show", `${branch}:a.txt`)).toBe("edited\n");
});

linux("the user's own filter, from their global config, still runs in a fork's snapshot in place of the checkout's", async () => {
  const global = join(root, "global.gitconfig");
  writeFileSync(global, `[filter "x"]\n\tclean = tr a-z A-Z\n`);
  vi.stubEnv("GIT_CONFIG_GLOBAL", global);
  const repo = repoWithFilter("*.txt filter=x\n");
  const branch = await localForkBranch(repo, repo);
  expect(git(repo, "show", `${branch}:a.txt`)).toBe("EDITED\n");
  expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("edited\n");
  expect(existsSync(marker())).toBe(false);
});
