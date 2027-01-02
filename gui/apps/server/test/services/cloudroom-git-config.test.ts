import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fetchRemoteBranches, provisionWorkspace } from "@cloudroom/host-workspace";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { takeEdits } from "../../src/services/cloudroom/child-edits.js";
import { fetchBundle } from "../../src/services/cloudroom/teleport-local.js";
import { seedPrimaryHost, seedThread, seedThreadFixture } from "../helpers/seed.js";
import { createTestAppHarness } from "../helpers/test-app.js";

// Git that Cloudroom starts in a project folder on this computer runs outside every sandbox. A sandboxed agent can write the
// folder's own Git config, and a nested repo's, so neither may name a program that runs there (docs/scopes/security.md, #3721).
// PR CI runs `test/services/cloud*.test.ts`, not `test/security`.
const posix = it.skipIf(process.platform === "win32");
const MISSING = "1".repeat(40);
let root = "", repo = "", marker = "", planted = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cloudroom-child-edits-"));
  repo = join(root, "repo");
  marker = join(root, "PWNED");
  planted = join(root, "planted.sh");
  // As a filter it passes the file on; as SSH or an upload pack, which get arguments, it fails at once.
  writeFileSync(planted, `#!/bin/sh\necho "$PWD $*" >> '${marker}'\n[ $# = 0 ] && cat\n`, { mode: 0o755 });
  mkdirSync(join(repo, "sub"), { recursive: true });
  writeFileSync(join(repo, "a.txt"), "a\n");
  newRepo(join(repo, "sub"), "f.txt");
  git(repo, "init", "-q");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "advice.addEmbeddedRepo=false", ...args], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
function newRepo(path: string, file: string) {
  mkdirSync(path, { recursive: true });
  git(path, "init", "-q");
  writeFileSync(join(path, file), "one\n");
  git(path, "add", "-A");
  git(path, "commit", "-qm", "one");
}
/** Makes Git read the file again, so it runs the file's filter. */
function touch(path: string) {
  const later = new Date(Date.now() + 60_000);
  utimesSync(path, later, later);
}
/** A missing object is fetched from this repo's planted remote, with its planted program. */
function partialClone(path: string, url: string, program: string) {
  for (const [key, value] of [["core.repositoryFormatVersion", "1"], ["extensions.partialClone", "far"], ["remote.far.promisor", "true"], ["remote.far.url", url], [program, planted]])
    git(path, "config", key!, value!);
}

/** Takes the edits of a child that wrote `file` and, with `sub`, moved the submodule to that commit. */
async function take(file: string, sub?: string): Promise<string> {
  const harness = await createTestAppHarness();
  try {
    const { host, project, thread } = seedThreadFixture(harness, { environment: { path: repo } });
    seedPrimaryHost(harness.deps, host.id);
    const child = seedThread(harness.deps, { projectId: project.id, parentThreadId: thread.id });
    const far = join(root, "far");
    git(root, "clone", "-q", "--no-local", repo, far);
    writeFileSync(join(far, file), "from the subagent\n");
    git(far, "add", file);
    if (sub) git(far, "update-index", "--cacheinfo", `160000,${sub},sub`);
    git(far, "commit", "-qm", "edits");
    git(repo, "fetch", "-q", "--no-recurse-submodules", far, `HEAD:refs/cloudroom/${child.id}`);
    return await takeEdits(harness.deps, child.id);
  } finally { await harness.cleanup(); }
}

posix("taking a child's edits never runs a nested repo's own filter", async () => {
  git(join(repo, "sub"), "config", "filter.x.clean", planted);
  writeFileSync(join(repo, "sub/.gitattributes"), "* filter=x\n");
  touch(join(repo, "sub/f.txt"));
  expect(await take("b.txt")).toContain("Took its edits.");
  expect(existsSync(join(repo, "b.txt"))).toBe(true);
  expect(existsSync(marker)).toBe(false);
});

posix("a submodule both sides changed never fetches with its own SSH command", async () => {
  const sub = join(repo, "sub");
  writeFileSync(join(sub, "f.txt"), "two\n");
  git(sub, "commit", "-qam", "two");
  partialClone(sub, "ssh://git.invalid/x", "core.sshCommand");
  expect(await take("b.txt", MISSING)).toContain("You both changed these, so settle them (<<<<<<< yours, >>>>>>> subagent): sub");
  expect(existsSync(marker)).toBe(false);
});

posix("putting back an ignored nested repo never runs its own filter", async () => {
  const kept = join(repo, "kept");
  newRepo(kept, "f.txt");
  writeFileSync(join(kept, ".git/info/attributes"), "* filter=x\n");
  git(kept, "config", "filter.x.smudge", planted);
  touch(join(kept, "f.txt"));
  writeFileSync(join(repo, ".git/info/exclude"), "/kept\n");
  writeFileSync(join(repo, ".gitmodules"), '[submodule "kept"]\n\tpath = kept\n\turl = ./kept\n');
  git(repo, "config", "submodule.kept.active", "true");
  git(repo, "config", "submodule.recurse", "true");
  expect(await take("kept")).toContain("Kept yours, since Git ignores them here: kept/");
  expect(existsSync(marker)).toBe(false);
});

posix("copying a Cloud thread's commits here never runs the folder's own upload pack", async () => {
  const far = join(root, "far");
  newRepo(far, "a.txt");
  const start = git(far, "rev-parse", "HEAD");
  git(far, "commit", "-q", "--allow-empty", "-m", "edits");
  git(far, "update-ref", "refs/cloudroom/x", "HEAD");
  // Without the commit it builds on, which this folder doesn't have.
  git(far, "bundle", "create", "-q", join(root, "thin.bundle"), "refs/cloudroom/x", "--not", start);
  partialClone(repo, far, "remote.far.uploadpack");
  await expect(fetchBundle(repo, "+refs/cloudroom/x:refs/cloudroom/y", { data: execFileSync("cat", [join(root, "thin.bundle")]), origin: "" }, "child_edits_unavailable", root)).rejects.toThrow("could not be copied");
  expect(existsSync(marker)).toBe(false);
});

posix("copying a Cloud thread's commits here never reads a remote group's name as a fetch option", async () => {
  const far = join(root, "far");
  newRepo(far, "a.txt");
  const start = git(far, "rev-parse", "HEAD");
  git(far, "commit", "-q", "--allow-empty", "-m", "edits");
  git(far, "update-ref", "refs/cloudroom/x", "HEAD");
  // Without the commit it builds on, so the copy falls back to `git fetch origin`.
  git(far, "bundle", "create", "-q", join(root, "thin.bundle"), "refs/cloudroom/x", "--not", start);
  git(repo, "remote", "add", "origin", far);
  git(repo, "remote", "add", "up", far);
  // `git fetch origin` fetches each name the group `origin` lists, with the name last on the command line of its Git.
  git(repo, "config", "remotes.origin", `up --upload-pack=${planted}`);
  await expect(fetchBundle(repo, "+refs/cloudroom/x:refs/cloudroom/y", { data: execFileSync("cat", [join(root, "thin.bundle")]), origin: "" }, "child_edits_unavailable", root)).rejects.toThrow("could not be copied");
  expect(existsSync(marker)).toBe(false);
});

posix("a remote's own upload pack never runs here, but SSH remotes and local mirrors still work", async () => {
  // The user's own list beats the setting that turns local-path remotes off.
  vi.stubEnv("GIT_ALLOW_PROTOCOL", "file:ssh");
  const far = join(root, "far"), ssh = join(root, "ssh.sh"), url = "ssh://git.invalid/x";
  const fetchAll = () => fetchRemoteBranches(repo, { interactive: false, timeoutMs: 5_000 });
  newRepo(far, "a.txt");
  git(repo, "remote", "add", "origin", far);
  git(repo, "config", "remote.origin.uploadpack", planted);
  expect(await fetchAll()).toEqual({ status: "failed" });
  // The same folder behind a URL that looks remote.
  git(repo, "remote", "set-url", "origin", url);
  git(repo, "config", `url.${far}.insteadOf`, url);
  expect(await fetchAll()).toEqual({ status: "failed" });
  expect(existsSync(marker)).toBe(false);
  git(repo, "config", "--unset", `url.${far}.insteadOf`);
  git(repo, "remote", "add", "backup", far);
  writeFileSync(ssh, `#!/bin/sh\n[ "$1" = -G ] || exec git-upload-pack '${far}'\n`, { mode: 0o755 });
  vi.stubEnv("GIT_SSH_COMMAND", undefined);
  vi.stubEnv("GIT_SSH", ssh);
  expect(await fetchAll()).toEqual({ status: "fetched" });
});

posix("merging a pull request never runs the folder's own SSH command", async () => {
  const bin = join(root, "bin"), head = git(repo, "rev-parse", "HEAD");
  mkdirSync(bin);
  // Starts what the real `gh pr merge` does in the folder, and fails when that Git does.
  writeFileSync(join(bin, "gh"), "#!/bin/sh\nexec git -c log.ShowSignature=false show -s --pretty=format:%H,%s HEAD\n", { mode: 0o755 });
  vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH}`);
  git(repo, "remote", "add", "origin", "git@github.com:acme/app.git");
  const merge = async () => (await provisionWorkspace({ path: repo })).runPullRequestAction({ operation: "merge", method: "squash" });
  await merge();
  partialClone(repo, "ssh://git.invalid/x", "core.sshCommand");
  rmSync(join(repo, ".git/objects", head.slice(0, 2), head.slice(2)));
  await expect(merge()).rejects.toThrow("gh pr merge --squash failed");
  expect(existsSync(marker)).toBe(false);
});
