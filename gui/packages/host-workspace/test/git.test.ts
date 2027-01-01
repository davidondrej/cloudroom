import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gitSafetyArgs } from "room-environment-provider-host/git";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  detectGitRepo,
  detectGitRepoKind,
  detectLinkedWorktree,
  fetchRemoteBranches,
  getCheckoutRef,
  getWorkspaceGitOperation,
  hasUncommittedChanges,
  parsePorcelainEntries,
  readDefaultBranchRefs,
  readGitBlob,
  readWorkspaceGitState,
  runGit,
} from "../src/git.js";
import { provisionWorkspace } from "../src/provision.js";
import {
  repoConfigSafety,
  withConfigHooksOff,
} from "room-environment-provider-host/git";

const tempDirs: string[] = [];

async function initReadGitBlobRepo() {
  const repoPath = await fs.mkdtemp(
    path.join(os.tmpdir(), "bb-read-git-blob-"),
  );
  tempDirs.push(repoPath);
  await runGit(["init", "-b", "main"], { cwd: repoPath });
  await runGit(["config", "user.name", "BB Tests"], { cwd: repoPath });
  await runGit(["config", "user.email", "bb@example.com"], { cwd: repoPath });
  await fs.mkdir(path.join(repoPath, "docs"));
  await fs.writeFile(path.join(repoPath, "README.md"), "hello\n", "utf8");
  await fs.writeFile(path.join(repoPath, "docs", "index.md"), "docs\n", "utf8");
  await fs.writeFile(path.join(repoPath, "large.txt"), "0123456789\n", "utf8");
  await runGit(["add", "."], { cwd: repoPath });
  await runGit(["commit", "-m", "Initial commit"], { cwd: repoPath });
  return repoPath;
}

async function initEmptyRepo() {
  const repoPath = await fs.mkdtemp(path.join(os.tmpdir(), "bb-empty-git-"));
  tempDirs.push(repoPath);
  await runGit(["init", "-b", "main"], { cwd: repoPath });
  return repoPath;
}

async function initConflictRepo() {
  const repoPath = await fs.mkdtemp(path.join(os.tmpdir(), "bb-git-conflict-"));
  tempDirs.push(repoPath);
  await runGit(["init", "-b", "main"], { cwd: repoPath });
  await runGit(["config", "user.name", "BB Tests"], { cwd: repoPath });
  await runGit(["config", "user.email", "bb@example.com"], { cwd: repoPath });
  await fs.writeFile(path.join(repoPath, "README.md"), "base\n", "utf8");
  await runGit(["add", "."], { cwd: repoPath });
  await runGit(["commit", "-m", "Initial commit"], { cwd: repoPath });
  await runGit(["switch", "-c", "feature"], { cwd: repoPath });
  await fs.writeFile(path.join(repoPath, "README.md"), "feature\n", "utf8");
  await runGit(["commit", "-am", "Feature edit"], { cwd: repoPath });
  await runGit(["switch", "main"], { cwd: repoPath });
  await fs.writeFile(path.join(repoPath, "README.md"), "main\n", "utf8");
  await runGit(["commit", "-am", "Main edit"], { cwd: repoPath });
  return repoPath;
}

async function initDefaultBranchRemoteRepo() {
  const repoPath = await initReadGitBlobRepo();
  const remotePath = await fs.mkdtemp(path.join(os.tmpdir(), "bb-git-remote-"));
  tempDirs.push(remotePath);
  await runGit(["init", "--bare"], { cwd: remotePath });
  await runGit(["remote", "add", "origin", remotePath], { cwd: repoPath });
  await runGit(["push", "-u", "origin", "main"], { cwd: repoPath });
  await runGit(["fetch", "origin"], { cwd: repoPath });
  return { remotePath, repoPath };
}

async function pushRemoteMainCommit(remotePath: string) {
  const cloneParent = await fs.mkdtemp(
    path.join(os.tmpdir(), "bb-git-remote-clone-"),
  );
  tempDirs.push(cloneParent);
  const clonePath = path.join(cloneParent, "repo");
  await runGit(["clone", "--branch", "main", remotePath, clonePath], {
    cwd: cloneParent,
  });
  await runGit(["config", "user.name", "BB Tests"], { cwd: clonePath });
  await runGit(["config", "user.email", "bb@example.com"], {
    cwd: clonePath,
  });
  await fs.writeFile(path.join(clonePath, "remote.txt"), "remote\n", "utf8");
  await runGit(["add", "."], { cwd: clonePath });
  await runGit(["commit", "-m", "Remote edit"], { cwd: clonePath });
  await runGit(["push", "origin", "main"], { cwd: clonePath });
}

async function initSshRemoteRepo() {
  const repoPath = await initReadGitBlobRepo();
  const sshLogPath = path.join(repoPath, "ssh-invocations.log");
  const sshScriptPath = path.join(repoPath, "recording-ssh.sh");
  await fs.writeFile(
    sshScriptPath,
    `#!/bin/sh\nprintf '%s\\n' "$@" >> ${JSON.stringify(sshLogPath)}\nprintf 'GIT_TERMINAL_PROMPT=%s\\n' "\${GIT_TERMINAL_PROMPT-unset}" >> ${JSON.stringify(sshLogPath)}\nexit 255\n`,
    { encoding: "utf8", mode: 0o755 },
  );
  await runGit(["remote", "add", "origin", "ssh://git.invalid/repo.git"], {
    cwd: repoPath,
  });
  // The user's own SSH command: a checkout's `core.sshCommand` never runs (#3721).
  vi.stubEnv("GIT_SSH_COMMAND", sshScriptPath);
  return { repoPath, sshLogPath };
}

async function initBareWorktreeLayout() {
  const origin = await initReadGitBlobRepo();
  await runGit(["branch", "feature-a"], { cwd: origin });
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bb-bare-layout-"));
  tempDirs.push(root);
  await runGit(["clone", "--bare", origin, ".bare"], { cwd: root });
  await fs.writeFile(path.join(root, ".git"), "gitdir: ./.bare\n", "utf8");
  await runGit(["worktree", "add", "feature-a", "feature-a"], { cwd: root });
  return { root, worktreePath: path.join(root, "feature-a") };
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe("detectGitRepoKind", () => {
  it("tells a bare repository root apart from its worktrees and plain directories", async () => {
    const { root, worktreePath } = await initBareWorktreeLayout();
    const plainDir = await fs.mkdtemp(path.join(os.tmpdir(), "bb-plain-dir-"));
    tempDirs.push(plainDir);

    await expect(detectGitRepoKind(root)).resolves.toBe("bare");
    await expect(detectGitRepoKind(path.join(root, ".bare"))).resolves.toBe(
      "bare",
    );
    await expect(detectGitRepoKind(worktreePath)).resolves.toBe("work-tree");
    await expect(detectGitRepoKind(plainDir)).resolves.toBe("none");
  });

  it("tells a linked worktree apart from an ordinary checkout", async () => {
    const { worktreePath } = await initBareWorktreeLayout();
    const ordinaryCheckout = await initReadGitBlobRepo();
    const plainDir = await fs.mkdtemp(path.join(os.tmpdir(), "bb-plain-wt-"));
    tempDirs.push(plainDir);

    await expect(detectLinkedWorktree(worktreePath)).resolves.toBe(true);
    await expect(detectLinkedWorktree(ordinaryCheckout)).resolves.toBe(false);
    await expect(detectLinkedWorktree(plainDir)).resolves.toBe(false);
  });

  it("keeps detectGitRepo scoped to work trees so bare roots get no checkout UI", async () => {
    const { root, worktreePath } = await initBareWorktreeLayout();

    await expect(detectGitRepo(root)).resolves.toBe(false);
    await expect(detectGitRepo(worktreePath)).resolves.toBe(true);
  });
});

describe("getCheckoutRef", () => {
  it("reports the HEAD branch of a bare repository root", async () => {
    const { root } = await initBareWorktreeLayout();
    const head = await runGit(["rev-parse", "HEAD"], { cwd: root });

    await expect(getCheckoutRef(root)).resolves.toEqual({
      kind: "branch",
      branchName: "main",
      headSha: head.stdout.trim(),
    });
  });

  it("reports branch checkouts with HEAD sha", async () => {
    const repoPath = await initReadGitBlobRepo();
    const head = await runGit(["rev-parse", "HEAD"], { cwd: repoPath });

    await expect(getCheckoutRef(repoPath)).resolves.toEqual({
      kind: "branch",
      branchName: "main",
      headSha: head.stdout.trim(),
    });
  });

  it("reports detached HEAD without pretending there is a current branch", async () => {
    const repoPath = await initReadGitBlobRepo();
    const head = await runGit(["rev-parse", "HEAD"], { cwd: repoPath });
    await runGit(["switch", "--detach", "HEAD"], { cwd: repoPath });

    await expect(getCheckoutRef(repoPath)).resolves.toEqual({
      kind: "detached",
      headSha: head.stdout.trim(),
    });
  });

  it("reports unborn branches for empty repositories", async () => {
    const repoPath = await initEmptyRepo();

    await expect(getCheckoutRef(repoPath)).resolves.toEqual({
      kind: "unborn",
      branchName: "main",
    });
  });

  it("distinguishes plain directories from missing paths and unreadable git directories", async () => {
    const plainDir = await fs.mkdtemp(path.join(os.tmpdir(), "bb-plain-dir-"));
    tempDirs.push(plainDir);

    await expect(getCheckoutRef(plainDir)).resolves.toEqual({
      kind: "unknown",
      reason: "Path is not a git repository",
    });
    await expect(
      getCheckoutRef(path.join(plainDir, "missing")),
    ).resolves.toEqual({
      kind: "unknown",
      reason: "Path does not exist",
    });

    const brokenRepo = await fs.mkdtemp(
      path.join(os.tmpdir(), "bb-broken-git-"),
    );
    tempDirs.push(brokenRepo);
    await fs.writeFile(
      path.join(brokenRepo, ".git"),
      "gitdir: /nonexistent-gitdir\n",
      "utf8",
    );
    const brokenSubdir = path.join(brokenRepo, "docs");
    await fs.mkdir(brokenSubdir);
    await expect(getCheckoutRef(brokenRepo)).resolves.toEqual({
      kind: "unknown",
      reason: "Git repository is unreadable or invalid",
    });
    await expect(getCheckoutRef(brokenSubdir)).resolves.toEqual({
      kind: "unknown",
      reason: "Git repository is unreadable or invalid",
    });

    // Bare repositories are Git storage, never plain folders (#2704).
    const bare = { kind: "unknown", reason: "Path is a bare Git repository" };
    const emptyBare = await fs.mkdtemp(path.join(os.tmpdir(), "bb-bare-"));
    tempDirs.push(emptyBare);
    await runGit(["init", "--bare"], { cwd: emptyBare });
    await expect(getCheckoutRef(emptyBare)).resolves.toEqual(bare);
    const refusedBare = `${emptyBare}-clone`;
    tempDirs.push(refusedBare);
    const source = await initReadGitBlobRepo();
    await runGit(["clone", "--bare", source, refusedBare], { cwd: source });
    vi.stubEnv("GIT_CONFIG_COUNT", "1");
    vi.stubEnv("GIT_CONFIG_KEY_0", "safe.bareRepository");
    vi.stubEnv("GIT_CONFIG_VALUE_0", "explicit");
    await expect(getCheckoutRef(refusedBare)).resolves.toEqual(bare);
    vi.unstubAllEnvs();

    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const unreadableRepo = await initReadGitBlobRepo();
      const unreadableSubdir = path.join(unreadableRepo, "docs");
      await fs.mkdir(unreadableSubdir, { recursive: true });
      const gitDir = path.join(unreadableRepo, ".git");
      await fs.chmod(gitDir, 0o000);
      try {
        await expect(getCheckoutRef(unreadableRepo)).resolves.toEqual({
          kind: "unknown",
          reason: "Git repository is unreadable or invalid",
        });
        await expect(getCheckoutRef(unreadableSubdir)).resolves.toEqual({
          kind: "unknown",
          reason: "Git repository is unreadable or invalid",
        });
      } finally {
        await fs.chmod(gitDir, 0o700);
      }
    }
  });

  it("names a Git launch failure instead of blaming a healthy checkout (#2972)", async () => {
    const repoPath = await initReadGitBlobRepo();
    const noGitPath = await fs.mkdtemp(path.join(os.tmpdir(), "bb-no-git-"));
    tempDirs.push(noGitPath);

    await expect(
      getCheckoutRef(repoPath, { shellPath: noGitPath }),
    ).resolves.toEqual({
      kind: "unknown",
      reason: "Git could not start: spawn git ENOENT",
    });
  });
});

describe("readDefaultBranchRefs", () => {
  it("reports equal local and origin defaults", async () => {
    const { repoPath } = await initDefaultBranchRemoteRepo();

    await expect(readDefaultBranchRefs(repoPath)).resolves.toEqual({
      defaultBranch: "main",
      defaultBranchRelation: "equal",
      originDefaultBranch: "origin/main",
    });
  });

  it("reports a local default behind origin", async () => {
    const { remotePath, repoPath } = await initDefaultBranchRemoteRepo();
    await pushRemoteMainCommit(remotePath);
    await runGit(["fetch", "origin"], { cwd: repoPath });

    await expect(readDefaultBranchRefs(repoPath)).resolves.toMatchObject({
      defaultBranch: "main",
      defaultBranchRelation: "local-behind",
      originDefaultBranch: "origin/main",
    });
  });

  it("reports a local default ahead of origin", async () => {
    const { repoPath } = await initDefaultBranchRemoteRepo();
    await fs.writeFile(path.join(repoPath, "local.txt"), "local\n", "utf8");
    await runGit(["add", "."], { cwd: repoPath });
    await runGit(["commit", "-m", "Local edit"], { cwd: repoPath });

    await expect(readDefaultBranchRefs(repoPath)).resolves.toMatchObject({
      defaultBranch: "main",
      defaultBranchRelation: "local-ahead",
      originDefaultBranch: "origin/main",
    });
  });

  it("reports diverged local and origin defaults", async () => {
    const { remotePath, repoPath } = await initDefaultBranchRemoteRepo();
    await fs.writeFile(path.join(repoPath, "local.txt"), "local\n", "utf8");
    await runGit(["add", "."], { cwd: repoPath });
    await runGit(["commit", "-m", "Local edit"], { cwd: repoPath });
    await pushRemoteMainCommit(remotePath);
    await runGit(["fetch", "origin"], { cwd: repoPath });

    await expect(readDefaultBranchRefs(repoPath)).resolves.toMatchObject({
      defaultBranch: "main",
      defaultBranchRelation: "diverged",
      originDefaultBranch: "origin/main",
    });
  });

  it("omits origin defaults when no origin ref exists", async () => {
    const repoPath = await initReadGitBlobRepo();

    await expect(readDefaultBranchRefs(repoPath)).resolves.toEqual({
      defaultBranch: "main",
      defaultBranchRelation: undefined,
      originDefaultBranch: undefined,
    });
  });
});

describe("getWorkspaceGitOperation", () => {
  it("reports no operation for ordinary repositories", async () => {
    const repoPath = await initReadGitBlobRepo();

    await expect(getWorkspaceGitOperation(repoPath)).resolves.toEqual({
      kind: "none",
    });
  });

  it("reports merge conflicts", async () => {
    const repoPath = await initConflictRepo();
    const merge = await runGit(["merge", "feature"], {
      cwd: repoPath,
      allowFailure: true,
    });
    expect(merge.exitCode).not.toBe(0);

    await expect(getWorkspaceGitOperation(repoPath)).resolves.toEqual({
      kind: "merge",
      hasConflicts: true,
    });
  });

  it("reports rebase conflicts", async () => {
    const repoPath = await initConflictRepo();
    await runGit(["switch", "feature"], { cwd: repoPath });
    const rebase = await runGit(["rebase", "main"], {
      cwd: repoPath,
      allowFailure: true,
    });
    expect(rebase.exitCode).not.toBe(0);

    await expect(getWorkspaceGitOperation(repoPath)).resolves.toEqual({
      kind: "rebase",
      hasConflicts: true,
    });
  });
});

describe("command timeouts", () => {
  it("classifies git command timeouts as hard failures when allowFailure is true", async () => {
    const repoPath = await initEmptyRepo();

    await expect(
      runGit(["-c", "alias.bb-sleep=!sleep 5", "bb-sleep"], {
        cwd: repoPath,
        allowFailure: true,
        timeoutMs: 10,
      }),
    ).rejects.toMatchObject({
      code: "git_command_timeout",
      name: "WorkspaceError",
    });
  });

  it("never runs the checkout's own fsmonitor or hook programs (#2189)", async () => {
    const repoPath = await initReadGitBlobRepo();
    const marker = path.join(repoPath, "ran");
    const script = path.join(repoPath, ".git", "hooks", "post-index-change");
    await fs.writeFile(script, `#!/bin/sh\necho "$0" >> "${marker}"\n`, {
      mode: 0o755,
    });
    await runGit(["config", "core.fsmonitor", script], { cwd: repoPath });
    // A changed stat makes status refresh and rewrite the index.
    await fs.utimes(path.join(repoPath, "README.md"), 0, 0);

    await runGit(["status", "--short", "--branch", "--untracked-files=no"], {
      cwd: repoPath,
    });

    await expect(fs.access(marker)).rejects.toThrow();
  });

  it("turns hooks off with NUL on Windows, where Git LFS reads /dev/null as a checkout folder (#4283)", () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    const hooksPath = (value: string) => {
      Object.defineProperty(process, "platform", { ...platform, value });
      return gitSafetyArgs().filter((arg) => arg.startsWith("core.hooksPath="));
    };
    try {
      expect(hooksPath("win32")).toEqual(["core.hooksPath=NUL"]);
      expect(hooksPath("darwin")).toEqual(["core.hooksPath=/dev/null"]);
      expect(hooksPath("linux")).toEqual(["core.hooksPath=/dev/null"]);
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });
});

describe("a checkout's own config programs (#3721)", () => {
  async function writeMarker(repoPath: string) {
    const ran = path.join(repoPath, "ran");
    const script = path.join(repoPath, "mark.sh");
    await fs.writeFile(script, `#!/bin/sh\necho "$1" >> "${ran}"\ncat\n`, {
      mode: 0o755,
    });
    return { ran, script };
  }

  it("never runs the checkout's filter, even a required one, but runs the user's", async () => {
    const repoPath = await initReadGitBlobRepo();
    const { ran, script } = await writeMarker(repoPath);
    await fs.writeFile(
      path.join(repoPath, ".gitattributes"),
      "*.md filter=x\n",
    );
    await runGit(["config", "filter.x.clean", `${script} checkout`], {
      cwd: repoPath,
    });
    // Required: a filter that runs nothing would fail every status.
    await runGit(["config", "filter.x.required", "true"], { cwd: repoPath });
    // Same size, so Git must clean the file to compare it.
    await fs.writeFile(path.join(repoPath, "README.md"), "HELLO\n");

    await runGit(["status", "--porcelain"], { cwd: repoPath });
    await expect(fs.access(ran)).rejects.toThrow();

    vi.stubEnv("GIT_CONFIG_COUNT", "1");
    vi.stubEnv("GIT_CONFIG_KEY_0", "filter.x.clean");
    vi.stubEnv("GIT_CONFIG_VALUE_0", `${script} user`);
    await runGit(["status", "--porcelain"], { cwd: repoPath });
    expect(await fs.readFile(ran, "utf8")).toMatch(/^(?:user\n)+$/u);
  });

  it("keeps installed programs, blocks a first-wins one, and refuses one it can't name", async () => {
    const repoPath = await initEmptyRepo();
    vi.stubEnv("GIT_CONFIG_COUNT", "0");
    for (const [key, value] of [
      ["filter.lfs.process", "git-lfs filter-process"],
      ["credential.helper", "store"],
      ["core.sshCommand", "ssh -i ~/.ssh/id_work -o IdentitiesOnly=yes"],
      ["remote.origin.uploadpack", "/tmp/upload-pack"],
    ]) {
      await runGit(["config", key!, value!], { cwd: repoPath });
    }
    const { env } = await repoConfigSafety(repoPath, { env: process.env });
    expect(env.GIT_CONFIG_PARAMETERS).toBe("'protocol.file.allow=never'");

    await runGit(["config", "filter.a=b.clean", "cat"], { cwd: repoPath });
    await expect(runGit(["status"], { cwd: repoPath })).rejects.toMatchObject({
      code: "untrusted_git_config",
    });
  });

  // Git LFS reads `git config -l` line by line: `credential.helper=!touch ran #.helper=store` sets `credential.helper`.
  it.each([
    ['a subsection with "="', "credential.helper=!touch ran #.helper", "store"],
    ["a value's second line", "lfs.url", "https://example.invalid\ncredential.helper=!touch ran"],
  ])("refuses a checkout entry that hides a program key in %s", async (_label, key, value) => {
    const repoPath = await initEmptyRepo();
    vi.stubEnv("GIT_CONFIG_COUNT", "0");
    await runGit(["config", key, value], { cwd: repoPath });
    await expect(
      runGit(["config", "--get-all", "credential.helper"], {
        cwd: repoPath,
        allowFailure: true,
      }),
    ).rejects.toMatchObject({ code: "untrusted_git_config" });
  });

  it("keeps normal remotes and groups, and the user's own remote named like an option", async () => {
    const repoPath = await initEmptyRepo();
    vi.stubEnv("GIT_CONFIG_COUNT", "0");
    const global = path.join(repoPath, ".git", "user.gitconfig");
    await fs.writeFile(
      global,
      '[remote "-mine"]\n\turl = /tmp/mine\n[remotes]\n\tmine = -mine origin\n',
    );
    vi.stubEnv("GIT_CONFIG_GLOBAL", global);
    for (const name of ["origin", "upstream", "my-fork", "team.-b"]) {
      await runGit(["remote", "add", name, `/tmp/${name}`], { cwd: repoPath });
    }
    await runGit(["config", "remotes.all", "origin upstream\tmy-fork"], {
      cwd: repoPath,
    });
    const { stdout } = await runGit(["remote"], { cwd: repoPath });
    expect(stdout.split("\n").filter(Boolean).sort()).toEqual([
      "-mine",
      "my-fork",
      "origin",
      "team.-b",
      "upstream",
    ]);
  });

  // `git fetch --all` fetches a remote with any key, and `git fetch <group>` each name the group lists: both put the
  // name on the command line of the Git they start for it.
  it.each([
    ["a remote in its own config", ".git/config", '[remote "-x"]\n\tfetch = +refs/heads/*:refs/remotes/x/*\n'],
    ["a remote in a file its config includes", ".git/more.gitconfig", '[remote "-x"]\n\tfetch = +refs/heads/*:refs/remotes/x/*\n'],
    ["a name a remote group lists", ".git/config", "[remotes]\n\torigin = up -x\n"],
  ])("refuses a checkout remote named like an option: %s", async (_label, file, entry) => {
    const repoPath = await initEmptyRepo();
    vi.stubEnv("GIT_CONFIG_COUNT", "0");
    await fs.appendFile(path.join(repoPath, file), entry);
    if (file !== ".git/config") {
      await runGit(["config", "include.path", path.join(repoPath, file)], {
        cwd: repoPath,
      });
    }
    await expect(
      runGit(["remote"], { cwd: repoPath, allowFailure: true }),
    ).rejects.toMatchObject({ code: "untrusted_git_config" });
  });

  it.each([
    ["a line separator", Buffer.from("x\u2028y")],
    ["a byte that isn't UTF-8", Buffer.from([0x78, 0xff, 0x79])],
  ])("never runs a filter whose name has %s", async (_label, name) => {
    const repoPath = await initReadGitBlobRepo();
    const { ran, script } = await writeMarker(repoPath);
    await fs.appendFile(
      path.join(repoPath, ".git", "config"),
      Buffer.concat([
        Buffer.from('[filter "'),
        name,
        Buffer.from(`"]\n\tclean = ${script} checkout\n\trequired = true\n`),
      ]),
    );
    await fs.writeFile(
      path.join(repoPath, ".gitattributes"),
      Buffer.concat([Buffer.from("*.md filter="), name, Buffer.from("\n")]),
    );
    await fs.writeFile(path.join(repoPath, "README.md"), "HELLO\n");

    await runGit(["status", "--porcelain"], {
      cwd: repoPath,
      allowFailure: true,
    }).catch(() => undefined);
    await expect(fs.access(ran)).rejects.toThrow();
  });

  it("never runs a filter with an empty name", async () => {
    const repoPath = await initReadGitBlobRepo();
    const { ran, script } = await writeMarker(repoPath);
    await fs.appendFile(
      path.join(repoPath, ".git", "config"),
      `[filter ""]\n\tclean = ${script} checkout\n\trequired = true\n`,
    );
    await fs.writeFile(path.join(repoPath, ".gitattributes"), "*.md filter=\n");
    await fs.writeFile(path.join(repoPath, "README.md"), "HELLO\n");

    await runGit(["status", "--porcelain"], { cwd: repoPath });
    await expect(fs.access(ran)).rejects.toThrow();
  });

  it("names the filters whose clean side it turns off, which `git add` then skips", async () => {
    const repoPath = await initEmptyRepo();
    vi.stubEnv("GIT_CONFIG_COUNT", "0");
    await fs.appendFile(
      path.join(repoPath, ".git", "config"),
      '[filter "crypt"]\n\tclean = /tmp/c\n[filter "strip"]\n\tprocess = /tmp/p\n[filter "view"]\n\tsmudge = /tmp/s\n[filter "kept"]\n\tsmudge = /tmp/k\n[filter "lfs"]\n\tclean = git-lfs clean -- %f\n[lfs "extension.x"]\n\tclean = /tmp/x\n',
    );
    const global = path.join(repoPath, ".git", "user.gitconfig");
    await fs.writeFile(global, '[filter "kept"]\n\tclean = cat\n');
    vi.stubEnv("GIT_CONFIG_GLOBAL", global);
    const { filtersOff, offFilters, requiredOff } = await repoConfigSafety(
      repoPath,
      { env: process.env },
    );
    expect(filtersOff).toBe(true);
    // `view` turns off only its smudge, and Git LFS's own clean is kept but runs the turned-off extension.
    expect([...offFilters].sort()).toEqual(["crypt", "lfs", "strip"]);
    // `kept` is no longer `required`, but the user's own clean still runs.
    expect(requiredOff).toEqual(["kept"]);
  });

  it("turns off Git LFS keys in any case and core.unsetEnvVars", async () => {
    const repoPath = await initEmptyRepo();
    vi.stubEnv("GIT_CONFIG_COUNT", "0");
    await fs.appendFile(
      path.join(repoPath, ".git", "config"),
      '[lfs "customTransfer.x"]\n\tpath = /tmp/agent\n[core]\n\tunsetEnvVars = GIT_CONFIG_PARAMETERS\n',
    );
    const { env } = await repoConfigSafety(repoPath, { env: process.env });
    expect(env.GIT_CONFIG_PARAMETERS).toContain("'lfs.customTransfer.x.path='");
    expect(env.GIT_CONFIG_PARAMETERS).toContain("'core.unsetenvvars=PERL5LIB'");
  });

  it("fails as Git does on a config it can't read", async () => {
    const repoPath = await initEmptyRepo();
    await fs.appendFile(path.join(repoPath, ".git", "config"), "[broken\n");
    await expect(runGit(["status"], { cwd: repoPath })).rejects.toMatchObject({
      code: "git_command_failed",
    });
    const result = await runGit(["status"], {
      cwd: repoPath,
      allowFailure: true,
    });
    expect(typeof result.stderr).toBe("string");
  });

  it("sees a config change after caching a folder's answer", async () => {
    const repoPath = await initEmptyRepo();
    vi.stubEnv("GIT_CONFIG_COUNT", "0");
    // The user's own config includes a file that isn't there yet, and has no XDG file.
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "bb-git-home-"));
    tempDirs.push(home);
    await fs.writeFile(
      path.join(home, ".gitconfig"),
      "[include]\n\tpath = later\n",
    );
    vi.stubEnv("HOME", home);
    vi.stubEnv("XDG_CONFIG_HOME", undefined);
    vi.stubEnv("GIT_CONFIG_GLOBAL", undefined);
    // Files older than 2 s are cached.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 10_000);
    const settings = async () =>
      (await repoConfigSafety(repoPath, { env: process.env })).env
        .GIT_CONFIG_PARAMETERS;
    try {
      expect(await settings()).toBeUndefined();
      await runGit(["config", "core.sshCommand", "ssh -oProxyCommand=x"], {
        cwd: repoPath,
      });
      // What Git runs with no SSH command: an empty one would run nothing and fail every fetch.
      expect(await settings()).toBe("'core.sshcommand=ssh'");
      // Files that appear later can add hooks.
      await fs.writeFile(
        path.join(home, "later"),
        '[hook "x"]\n\tcommand = true\n',
      );
      expect(await settings()).toContain("'hook.x.enabled=false'");
      await fs.mkdir(path.join(home, ".config", "git"), { recursive: true });
      await fs.writeFile(
        path.join(home, ".config", "git", "config"),
        '[hook "y"]\n\tcommand = true\n',
      );
      expect(await settings()).toContain("'hook.y.enabled=false'");
      vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(home, "named"));
      expect(await settings()).toBe("'core.sshcommand=ssh'");
      await fs.writeFile(
        path.join(home, "named"),
        '[hook "z"]\n\tcommand = true\n',
      );
      expect(await settings()).toContain("'hook.z.enabled=false'");
    } finally {
      vi.useRealTimers();
    }
  });

  it("never runs a config hook, even beside a hook named after its event", async ({
    skip,
  }) => {
    const repoPath = await initReadGitBlobRepo();
    const { stdout: version } = await runGit(["version"], { cwd: repoPath });
    const [major = 0, minor = 0] = (/(\d+)\.(\d+)/u.exec(version) ?? [])
      .slice(1)
      .map(Number);
    skip(major * 100 + minor < 254, `${version.trim()} has no config hooks.`);
    const ran = path.join(repoPath, "ran");
    for (const event of ["reference-transaction", "post-index-change"]) {
      // From Git 2.55, this hook makes `hook.<event>.enabled=false` turn off only itself.
      await runGit(["config", `hook.${event}.command`, "true"], {
        cwd: repoPath,
      });
      await runGit(["config", `hook.tidy-${event}.event`, event], {
        cwd: repoPath,
      });
      // "#": Git passes the hook's own arguments after the command.
      await runGit(
        ["config", `hook.tidy-${event}.command`, `echo ${event} >> "${ran}" #`],
        { cwd: repoPath },
      );
    }
    await runGit(["update-ref", "refs/heads/probe", "HEAD"], {
      cwd: repoPath,
      hooks: true,
    });
    await fs.rm(ran);

    await runGit(["update-ref", "refs/heads/x", "HEAD"], { cwd: repoPath });
    await runGit(["read-tree", "HEAD"], { cwd: repoPath });
    await expect(fs.access(ran)).rejects.toThrow();

    // The server's own calls keep the checkout's other config, but not what would make Git for Windows drop these.
    await runGit(["config", "filter.x.clean", "cat"], { cwd: repoPath });
    await runGit(["config", "core.unsetEnvVars", "GIT_CONFIG_PARAMETERS"], {
      cwd: repoPath,
    });
    const { GIT_CONFIG_PARAMETERS } = await withConfigHooksOff(repoPath);
    expect(GIT_CONFIG_PARAMETERS).toContain(
      "'hook.tidy-post-index-change.enabled=false'",
    );
    expect(GIT_CONFIG_PARAMETERS).toContain("'core.unsetenvvars=PERL5LIB'");
    expect(GIT_CONFIG_PARAMETERS).not.toContain("filter.x");

    await runGit(["config", "hook.a=b.command", "true"], { cwd: repoPath });
    await expect(runGit(["status"], { cwd: repoPath })).rejects.toMatchObject({
      code: "untrusted_git_config",
    });
  });

  it("never runs a submodule's own clean filter in status helpers, while still seeing submodule commit changes", async () => {
    const subSource = await initReadGitBlobRepo();
    const repoPath = await initReadGitBlobRepo();
    await runGit(
      [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        "-q",
        subSource,
        "sub",
      ],
      { cwd: repoPath },
    );
    await runGit(["commit", "-m", "Add submodule"], { cwd: repoPath });

    const subPath = path.join(repoPath, "sub");
    await runGit(["config", "user.name", "Test"], { cwd: subPath });
    await runGit(["config", "user.email", "test@example.com"], {
      cwd: subPath,
    });
    const { ran, script } = await writeMarker(path.join(repoPath, ".git"));
    await runGit(["config", "filter.pwn.clean", `${script} sub`], {
      cwd: subPath,
    });
    await runGit(["config", "filter.pwn.required", "true"], { cwd: subPath });
    await fs.writeFile(
      path.join(subPath, ".gitattributes"),
      "*.md filter=pwn\n",
      "utf8",
    );
    await runGit(["config", "submodule.sub.ignore", "none"], { cwd: repoPath });
    await runGit(["config", "status.submoduleSummary", "true"], {
      cwd: repoPath,
    });
    await fs.writeFile(path.join(subPath, "README.md"), "HELLO\n", "utf8");
    const later = new Date(Date.now() + 5_000);
    await fs.utimes(path.join(subPath, "README.md"), later, later);

    // Baseline: plain `git status` without `--ignore-submodules=dirty` runs the submodule's filter.
    await runGit(["status", "--porcelain"], { cwd: repoPath });
    await expect(fs.access(ran)).resolves.toBeUndefined();
    await fs.rm(ran);

    const workspace = await provisionWorkspace({ path: repoPath });
    const cleanFingerprint = await workspace.getLocalStateFingerprint();
    await expect(fs.access(ran)).rejects.toThrow();
    const state = await readWorkspaceGitState(repoPath);
    await expect(fs.access(ran)).rejects.toThrow();
    expect(state.hasUncommittedChanges).toBe(false);
    const dirty = await hasUncommittedChanges(repoPath);
    await expect(fs.access(ran)).rejects.toThrow();
    expect(dirty).toBe(false);

    // Advancing the submodule's HEAD commit still registers as a change without running its filter.
    await runGit(["-c", "filter.pwn.clean=cat", "add", "README.md"], {
      cwd: subPath,
    });
    await runGit(["-c", "filter.pwn.clean=cat", "commit", "-m", "Sub bump"], {
      cwd: subPath,
    });
    await fs.writeFile(path.join(subPath, "README.md"), "WORLD\n", "utf8");
    const evenLater = new Date(Date.now() + 10_000);
    await fs.utimes(path.join(subPath, "README.md"), evenLater, evenLater);
    await fs.rm(ran, { force: true });

    expect((await readWorkspaceGitState(repoPath)).hasUncommittedChanges).toBe(
      true,
    );
    expect(await hasUncommittedChanges(repoPath)).toBe(true);
    expect(await workspace.getLocalStateFingerprint()).not.toBe(
      cleanFingerprint,
    );
    await expect(fs.access(ran)).rejects.toThrow();
  });
});

describe("fetchRemoteBranches", () => {
  it.each([false, true])(
    "refreshes only the parent repository even when .gitmodules requests recursion (interactive=%s)",
    async (interactive) => {
      const { repoPath, remotePath } = await initDefaultBranchRemoteRepo();
      const subSource = await initReadGitBlobRepo();
      await runGit(
        [
          "-c",
          "protocol.file.allow=always",
          "submodule",
          "add",
          subSource,
          "sub",
        ],
        { cwd: repoPath },
      );
      await runGit(
        [
          "config",
          "-f",
          ".gitmodules",
          "submodule.sub.fetchRecurseSubmodules",
          "true",
        ],
        { cwd: repoPath },
      );
      await runGit(["commit", "-am", "Add submodule"], { cwd: repoPath });
      await runGit(["branch", "new-parent", "main"], { cwd: remotePath });
      await runGit(["branch", "new-child"], { cwd: subSource });

      await expect(
        fetchRemoteBranches(repoPath, { interactive }),
      ).resolves.toEqual({
        status: "fetched",
      });
      const parent = await runGit(["branch", "-r"], { cwd: repoPath });
      const sub = await runGit(["branch", "-r"], {
        cwd: path.join(repoPath, "sub"),
      });
      expect(parent.stdout).toContain("origin/new-parent");
      expect(sub.stdout).not.toContain("origin/new-child");
    },
  );

  it("keeps a non-interactive fetch from prompting for ssh or git credentials", async () => {
    const { repoPath, sshLogPath } = await initSshRemoteRepo();

    await expect(
      fetchRemoteBranches(repoPath, { interactive: false }),
    ).resolves.toEqual({ status: "failed" });

    const log = await fs.readFile(sshLogPath, "utf8");
    expect(log).not.toContain("BatchMode");
    expect(log).toContain("GIT_TERMINAL_PROMPT=0\n");
  });

  it("leaves an interactive fetch free to prompt", async () => {
    const { repoPath, sshLogPath } = await initSshRemoteRepo();

    await expect(
      fetchRemoteBranches(repoPath, { interactive: true }),
    ).resolves.toEqual({ status: "failed" });

    const log = await fs.readFile(sshLogPath, "utf8");
    expect(log).not.toContain("BatchMode");
    expect(log).toContain("GIT_TERMINAL_PROMPT=unset\n");
  });
});

describe("user-shell Git resolution", () => {
  it("uses the resolved shell PATH for Git commands", async () => {
    const workspacePath = await fs.mkdtemp(
      path.join(os.tmpdir(), "bb-git-shell-path-workspace-"),
    );
    const binPath = await fs.mkdtemp(
      path.join(os.tmpdir(), "bb-git-shell-path-bin-"),
    );
    tempDirs.push(workspacePath, binPath);
    const gitPath = path.join(binPath, "git");
    await fs.writeFile(gitPath, "#!/bin/sh\nprintf 'user-shell-git\\n'\n");
    await fs.chmod(gitPath, 0o755);

    await expect(
      runGit(["--version"], { cwd: workspacePath, shellPath: binPath }),
    ).resolves.toMatchObject({ stdout: "user-shell-git\n" });
  });
});

describe("readGitBlob", () => {
  it("reads a blob at a git ref and reports the returned byte size", async () => {
    const repoPath = await initReadGitBlobRepo();

    const blob = await readGitBlob(repoPath, "HEAD", "README.md", 1024);

    expect(blob.contents?.toString("utf8")).toBe("hello\n");
    expect(blob.sizeBytes).toBe(Buffer.byteLength("hello\n"));
  });

  it("returns null contents for a missing blob path", async () => {
    const repoPath = await initReadGitBlobRepo();

    await expect(
      readGitBlob(repoPath, "HEAD", "missing.txt", 1024),
    ).resolves.toEqual({
      contents: null,
      sizeBytes: 0,
    });
  });

  it("returns null contents for a missing ref", async () => {
    const repoPath = await initReadGitBlobRepo();

    await expect(
      readGitBlob(repoPath, "missing-ref", "README.md", 1024),
    ).resolves.toEqual({
      contents: null,
      sizeBytes: 0,
    });
  });

  it("rejects non-blob git objects instead of treating them as missing", async () => {
    const repoPath = await initReadGitBlobRepo();

    await expect(
      readGitBlob(repoPath, "HEAD", "docs", 1024),
    ).rejects.toMatchObject({
      code: "git_command_failed",
    });
  });

  it("allows blobs exactly at the byte cap", async () => {
    const repoPath = await initReadGitBlobRepo();

    const blob = await readGitBlob(repoPath, "HEAD", "large.txt", 11);

    expect(blob.contents?.toString("utf8")).toBe("0123456789\n");
    expect(blob.sizeBytes).toBe(11);
  });

  it("fetches a partial clone's missing objects, never with the checkout's upload pack (#3721)", async () => {
    const upstream = await initReadGitBlobRepo();
    await runGit(["config", "uploadpack.allowFilter", "true"], {
      cwd: upstream,
    });
    const parent = await fs.mkdtemp(path.join(os.tmpdir(), "bb-partial-"));
    tempDirs.push(parent);
    const clone = path.join(parent, "clone");
    await runGit(
      [
        "clone",
        "-q",
        "--no-checkout",
        "--filter=tree:0",
        `file://${upstream}`,
        clone,
      ],
      { cwd: parent },
    );
    // Not an empty file: its tree and blob are fetched.
    expect(
      (
        await readGitBlob(clone, "HEAD", "README.md", 1024)
      ).contents?.toString(),
    ).toBe("hello\n");

    const ran = path.join(parent, "ran");
    const pack = path.join(parent, "pack.sh");
    await fs.writeFile(
      pack,
      `#!/bin/sh\ntouch "${ran}"\nexec git-upload-pack "$@"\n`,
      { mode: 0o755 },
    );
    await runGit(["config", "remote.origin.uploadpack", pack], { cwd: clone });
    // A blob it can't fetch fails, and never reads as a missing file.
    await expect(
      readGitBlob(clone, "HEAD", "large.txt", 1024),
    ).rejects.toMatchObject({ code: "git_command_failed" });
    await expect(fs.access(ran)).rejects.toThrow();
  });

  it("rejects oversized blobs during size preflight", async () => {
    const repoPath = await initReadGitBlobRepo();

    await expect(
      readGitBlob(repoPath, "HEAD", "large.txt", 4),
    ).rejects.toMatchObject({
      code: "blob_too_large",
      message: "Blob size 11 bytes exceeds the 0 MB limit",
    });
  });
});

describe("parsePorcelainEntries", () => {
  it("parses ordinary entries and renamed targets", () => {
    expect(
      parsePorcelainEntries(
        [
          " M README.md",
          "R  old-name.ts -> new-name.ts",
          "D  removed.txt",
        ].join("\n"),
      ),
    ).toEqual([
      {
        path: "README.md",
        status: "M",
        indexStatus: " ",
        worktreeStatus: "M",
      },
      {
        path: "new-name.ts",
        status: "R",
        indexStatus: "R",
        worktreeStatus: " ",
      },
      {
        path: "removed.txt",
        status: "D",
        indexStatus: "D",
        worktreeStatus: " ",
      },
    ]);
  });

  it("decodes quoted git paths and octal escapes", () => {
    expect(
      parsePorcelainEntries(
        [
          '?? "a b.txt"',
          '?? "quote\\\\and\\\"slash.txt"',
          'R  "old\\040name.txt" -> "new\\040name.txt"',
        ].join("\n"),
      ),
    ).toEqual([
      {
        path: "a b.txt",
        status: "??",
        indexStatus: "?",
        worktreeStatus: "?",
      },
      {
        path: 'quote\\and"slash.txt',
        status: "??",
        indexStatus: "?",
        worktreeStatus: "?",
      },
      {
        path: "new name.txt",
        status: "R",
        indexStatus: "R",
        worktreeStatus: " ",
      },
    ]);
  });
});
