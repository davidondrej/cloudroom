import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import fsPromises, {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { experimental_createHostEntryHarness } from "@cloudroom/plugin-sdk/testing/host";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createWorktreeHostEntry } from "./host.js";
import { withWorktreeMetadataLock } from "room-environment-provider-host/locks";
import {
  allowLongPaths,
  createWorktree,
  fetchRemoteBaseBranch,
} from "./host/worktree.js";

const execFileAsync = promisify(execFile);
const temporaryRoots: string[] = [];

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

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

async function createSourceRepository(repositoryName = "repo"): Promise<{
  root: string;
  sourcePath: string;
  dataDir: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "bb-worktree-plugin-"));
  temporaryRoots.push(root);
  const sourcePath = join(root, repositoryName);
  const dataDir = join(root, "plugin-data");
  await Promise.all(
    [sourcePath, dataDir].map((dir) => mkdir(dir, { recursive: true })),
  );
  await git(sourcePath, "init", "--initial-branch=main");
  await writeFile(join(sourcePath, "README.md"), "hello\n");
  await git(sourcePath, "add", ".");
  await git(sourcePath, "commit", "-m", "initial");
  return { root, sourcePath, dataDir };
}

async function createDetachedSingleBranchRepository(): Promise<{
  root: string;
  sourcePath: string;
  dataDir: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "bb-worktree-plugin-detached-"));
  temporaryRoots.push(root);
  const originPath = join(root, "origin");
  const sourcePath = join(root, "repo");
  const dataDir = join(root, "plugin-data");
  await Promise.all(
    [originPath, dataDir].map((dir) => mkdir(dir, { recursive: true })),
  );
  await git(originPath, "init", "--initial-branch=main");
  await writeFile(join(originPath, "README.md"), "hello\n");
  await git(originPath, "add", ".");
  await git(originPath, "commit", "-m", "initial");
  await git(originPath, "tag", "v1.0");
  await git(
    root,
    "clone",
    "--single-branch",
    "--branch",
    "v1.0",
    originPath,
    sourcePath,
  );
  return { root, sourcePath, dataDir };
}

function createHarness(dataDir: string, spares = false) {
  return experimental_createHostEntryHarness(
    createWorktreeHostEntry({ spares }),
    {
      experimental_paths: { dataDir, tempDir: join(dataDir, "tmp") },
    },
  );
}

function createInput(args: {
  operationId: string;
  sourcePath: string;
  pathKey: string;
  branchName: string;
}) {
  return {
    ...args,
    baseBranch: { kind: "default" as const },
    branchMode: "reset" as const,
  };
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

describe("worktree host entry", () => {
  it.each([
    ["spaces", "Repo With Space", "Repo-With-Space-7373994537587106"],
    ["CJK", "資料庫", "repo-1b2c8c90d27707c4"],
    ["NFC", "café", "cafe-850f7dc43910ff89"],
    ["NFD", "cafe\u0301", "cafe-81ef060bcd98adc7"],
    ["punctuation only", "!!!", "repo-e84c538e7fe25073"],
  ])(
    "creates and discovers cleanup paths for repository names with %s",
    async (_label, repositoryName, expectedLeaf) => {
      const { sourcePath, dataDir } =
        await createSourceRepository(repositoryName);
      const harness = createHarness(dataDir);
      const pathKey = "special-name";
      const result = await harness.experimental_call(
        "create",
        createInput({
          operationId: "create-special",
          sourcePath,
          pathKey,
          branchName: "bb/special-name",
        }),
      );
      expect(result).toMatchObject({
        status: "created",
        path: join(dataDir, "worktrees", pathKey, expectedLeaf),
      });
      if (result.status !== "created") throw new Error(result.message);
      expect(existsSync(join(result.path, "README.md"))).toBe(true);
      expect(
        await harness.experimental_call("remove", {
          operationId: "remove-special",
          pathKey,
          path: null,
        }),
      ).toEqual({ status: "removed" });
      expect(existsSync(join(dataDir, "worktrees", pathKey))).toBe(false);
      await harness.experimental_dispose();
    },
  );

  it.each([
    ["win32", null, "true"],
    ["win32", "false", "false"],
    ["linux", null, ""],
    ["darwin", null, ""],
  ] as const)(
    "turns on core.longpaths on %s when it is set to %s (#1806)",
    async (platform, existing, expected) => {
      const { root, sourcePath } = await createSourceRepository();
      // Only this repository's config counts, not the machine's.
      const globalConfig = join(root, "gitconfig");
      await writeFile(globalConfig, "");
      vi.stubEnv("GIT_CONFIG_GLOBAL", globalConfig);
      vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
      try {
        if (existing !== null)
          await git(sourcePath, "config", "core.longpaths", existing);
        const value = async () =>
          (
            await git(
              sourcePath,
              "config",
              "--local",
              "--default",
              "",
              "--get",
              "core.longpaths",
            )
          ).trim();
        // It waits for the lock `worktree add` holds while it writes config.
        let release = () => {};
        const held = withWorktreeMetadataLock(
          join(sourcePath, ".git"),
          () => new Promise<void>((resolve) => (release = resolve)),
        );
        const allowed = allowLongPaths(sourcePath, undefined, platform);
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(await value()).toBe(existing ?? "");
        release();
        await Promise.all([held, allowed]);
        expect(await value()).toBe(expected);
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it("creates a bounded worktree path for a long repository name", async () => {
    const repositoryName = "repository".repeat(24);
    const { sourcePath, dataDir } =
      await createSourceRepository(repositoryName);
    const harness = createHarness(dataDir);
    const result = await harness.experimental_call(
      "create",
      createInput({
        operationId: "long-name",
        sourcePath,
        pathKey: "long-name",
        branchName: "bb/long-name",
      }),
    );
    expect(result.status).toBe("created");
    if (result.status !== "created") throw new Error(result.message);
    expect(Buffer.byteLength(basename(result.path), "utf8")).toBe(200);
    expect(basename(result.path)).toMatch(/-[a-f0-9]{16}$/u);
    expect(existsSync(join(result.path, "README.md"))).toBe(true);
    await harness.experimental_dispose();
  });

  it("runs the checkout's own smudge filter in a new worktree, as the user's git worktree add would (#3721)", async () => {
    const { sourcePath, dataDir } = await createSourceRepository();
    await git(sourcePath, "config", "filter.up.smudge", "tr a-z A-Z");
    await writeFile(
      join(sourcePath, ".git", "info", "attributes"),
      "README.md filter=up\n",
    );
    const harness = createHarness(dataDir);
    const result = await harness.experimental_call(
      "create",
      createInput({
        operationId: "filtered",
        sourcePath,
        pathKey: "filtered",
        branchName: "bb/filtered",
      }),
    );
    if (result.status !== "created") throw new Error(result.message);
    expect(await readFile(join(result.path, "README.md"), "utf8")).toBe(
      "HELLO\n",
    );
    await harness.experimental_dispose();
  });

  it("provisions the same specially named repository concurrently", async () => {
    const { sourcePath, dataDir } =
      await createSourceRepository("Concurrent Repo");
    const harness = createHarness(dataDir);
    const [first, second] = await Promise.all([
      harness.experimental_call(
        "create",
        createInput({
          operationId: "concurrent-first",
          sourcePath,
          pathKey: "concurrent-1",
          branchName: "bb/concurrent-1",
        }),
      ),
      harness.experimental_call(
        "create",
        createInput({
          operationId: "concurrent-second",
          sourcePath,
          pathKey: "concurrent-2",
          branchName: "bb/concurrent-2",
        }),
      ),
    ]);
    expect(first.status).toBe("created");
    expect(second.status).toBe("created");
    if (first.status !== "created") throw new Error(first.message);
    if (second.status !== "created") throw new Error(second.message);
    expect(first.path).not.toBe(second.path);
    expect(basename(first.path)).toBe(basename(second.path));
    expect(existsSync(join(first.path, "README.md"))).toBe(true);
    expect(existsSync(join(second.path, "README.md"))).toBe(true);
    await harness.experimental_dispose();
  });

  it("starts from the thread's own checkout root when it has the commit or the saved branch (#2893)", async () => {
    const { root, sourcePath, dataDir } = await createSourceRepository();
    await git(sourcePath, "branch", "release");
    const projectHead = (await git(sourcePath, "rev-parse", "HEAD")).trim();
    const other = join(root, "second");
    await git(root, "clone", "--quiet", sourcePath, other);
    await mkdir(join(other, "sub"), { recursive: true });
    await writeFile(join(other, ".worktreeinclude"), ".env\n");
    await writeFile(join(other, ".gitignore"), ".env\n");
    await writeFile(join(other, ".env"), "FAKE=1\n");
    await writeFile(join(other, "sub", "a.txt"), "a\n");
    await git(other, "add", ".");
    await git(other, "commit", "-m", "second");
    const head = (await git(other, "rev-parse", "HEAD")).trim();
    await git(other, "branch", "bb/saved");
    const harness = createHarness(dataDir);
    const create = (
      pathKey: string,
      name: string,
      branch: { name: string; mode: "reset" | "reuse-existing" } = {
        name: `bb/${pathKey}`,
        mode: "reset",
      },
    ) =>
      harness.experimental_call("create", {
        operationId: pathKey,
        sourcePath,
        threadCheckout: join(other, "sub"),
        pathKey,
        branchName: branch.name,
        baseBranch: { kind: "named", name },
        branchMode: branch.mode,
      });
    const headOf = async (result: Awaited<ReturnType<typeof create>>) => {
      if (result.status !== "created") throw new Error(result.message);
      return (await git(result.path, "rev-parse", "HEAD")).trim();
    };
    const result = await create("thr_1", head);
    expect(await headOf(result)).toBe(head);
    if (result.status === "created")
      expect(existsSync(join(result.path, ".env"))).toBe(true);
    // Both repos have main: the thread's repo wins, like a fork on the primary host.
    expect(await headOf(await create("thr_2", "main"))).toBe(head);
    // Only the project checkout has release: it starts there.
    expect(await headOf(await create("thr_3", "release"))).toBe(projectHead);
    // A rebuild finds the saved branch in the thread's repo, even when its base commit is gone.
    expect(
      await headOf(
        await create("thr_4", "0".repeat(40), {
          name: "bb/saved",
          mode: "reuse-existing",
        }),
      ),
    ).toBe(head);
    expect(await create("thr_5", "0".repeat(40))).toMatchObject({
      status: "failed",
      message: expect.stringContaining(
        `Checked ${sourcePath} and ${join(other, "sub")}.`,
      ),
    });
    await harness.experimental_dispose();
  });

  it("creates a worktree on a named base under the path-key directory", async () => {
    const { sourcePath, dataDir } = await createSourceRepository();
    await git(sourcePath, "branch", "release");
    await git(sourcePath, "checkout", "release");
    await writeFile(join(sourcePath, "release.txt"), "release\n");
    await git(sourcePath, "add", ".");
    await git(sourcePath, "commit", "-m", "release only");
    await git(sourcePath, "checkout", "main");
    const harness = createHarness(dataDir);
    const result = await harness.experimental_call("create", {
      operationId: "named",
      sourcePath,
      pathKey: "thr_1",
      branchName: "bb/named-thr_1",
      baseBranch: { kind: "named", name: "release" },
      branchMode: "reset",
    });
    expect(result).toMatchObject({
      status: "created",
      path: join(dataDir, "worktrees", "thr_1", "repo"),
      baseBranch: "release",
    });
    if (result.status !== "created") throw new Error(result.message);
    expect(existsSync(join(result.path, "release.txt"))).toBe(true);
    expect(
      (await git(result.path, "rev-parse", "--abbrev-ref", "HEAD")).trim(),
    ).toBe("bb/named-thr_1");
    // A fork starts from its snapshot branch but compares against main.
    const fork = await harness.experimental_call("create", {
      operationId: "fork",
      sourcePath,
      pathKey: "thr_2",
      branchName: "bb/fork-thr_2",
      baseBranch: { kind: "named", name: "release" },
      diffBase: { kind: "named", name: "main" },
      branchMode: "reset",
    });
    expect(fork).toMatchObject({ status: "created", baseBranch: "main" });
    if (fork.status !== "created") throw new Error(fork.message);
    expect(existsSync(join(fork.path, "release.txt"))).toBe(true);
    await harness.experimental_dispose();
  });

  it("creates on an explicit base from a detached single-branch checkout", async () => {
    const { sourcePath, dataDir } =
      await createDetachedSingleBranchRepository();
    const harness = createHarness(dataDir);
    const result = await harness.experimental_call("create", {
      operationId: "detached",
      sourcePath,
      pathKey: "thr_detached",
      branchName: "bb/detached-thr",
      baseBranch: { kind: "named", name: "v1.0" },
      branchMode: "reset",
    });
    expect(result).toMatchObject({
      status: "created",
      path: join(dataDir, "worktrees", "thr_detached", "repo"),
      baseBranch: "v1.0",
    });
    if (result.status !== "created") throw new Error(result.message);
    expect(existsSync(join(result.path, "README.md"))).toBe(true);
    // A branch only on the remote, and a pull request alias, work too (#985).
    await git(sourcePath, "fetch", "origin", "main:refs/remotes/origin/pr/1");
    for (const name of ["main", "origin/pr/1"]) {
      const remote = await harness.experimental_call("create", {
        operationId: name,
        sourcePath,
        pathKey: `thr_${name.length}`,
        branchName: `bb/remote-${name.length}`,
        baseBranch: { kind: "named", name },
        branchMode: "reset",
      });
      expect(remote).toMatchObject({ status: "created" });
    }
    await harness.experimental_dispose();
  });

  it("re-runs create with the same path key without replacing a valid worktree", async () => {
    const { sourcePath, dataDir } =
      await createSourceRepository("Restartable Repo");
    const input = createInput({
      operationId: "first",
      sourcePath,
      pathKey: "same-path-key",
      branchName: "bb/restart",
    });
    const firstHarness = createHarness(dataDir);
    const first = await firstHarness.experimental_call("create", input);
    if (first.status !== "created") throw new Error(first.message);
    await writeFile(join(first.path, "survives.txt"), "kept\n");
    await firstHarness.experimental_dispose();

    const restartedHarness = createHarness(dataDir);
    const resumed = await restartedHarness.experimental_call("create", {
      ...input,
      operationId: "resumed",
    });
    expect(resumed).toEqual(first);
    expect(existsSync(join(first.path, "survives.txt"))).toBe(true);

    // Files back at a parked path are moved aside, never deleted (#3333).
    await git(sourcePath, "worktree", "remove", "--force", first.path);
    await mkdir(first.path);
    await writeFile(join(first.path, "late.txt"), "late\n");
    const rebuilt = await restartedHarness.experimental_call("create", {
      ...input,
      operationId: "rebuilt",
    });
    expect(rebuilt).toEqual(first);
    const aside = (await readdir(dirname(first.path))).find((name) =>
      name.includes(".orphaned-"),
    );
    expect(
      await readFile(join(dirname(first.path), aside!, "late.txt"), "utf8"),
    ).toBe("late\n");

    // An empty one Windows still holds open (EBUSY) is checked out into
    // (#3483), never moved into: Git would put a spare inside it.
    await git(sourcePath, "worktree", "remove", "--force", first.path);
    await mkdir(first.path);
    let late = false;
    for (const name of ["rmdir", "rm"] as const) {
      const real = fsPromises[name] as (...args: unknown[]) => Promise<void>;
      vi.spyOn(fsPromises, name).mockImplementation((async (
        ...args: unknown[]
      ) => {
        if (args[0] !== first.path) return real(...args);
        // An editor holding the folder saves a file into it.
        if (late) await writeFile(join(first.path, "late.txt"), "late\n");
        // As on Windows, a recursive rm deletes what is inside first.
        if (name === "rm")
          for (const entry of await readdir(first.path))
            await rm(join(first.path, entry), { recursive: true });
        throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
      }) as never);
    }
    const held = await restartedHarness.experimental_call("create", {
      ...input,
      operationId: "held",
    });
    expect(held).toEqual(first);
    await git(sourcePath, "worktree", "remove", "--force", first.path);
    await mkdir(first.path);
    const claimSpare = vi.fn(async () => null);
    await createWorktree({
      sourcePath,
      targetPath: first.path,
      completionPath: `${first.path}.completed`,
      ownWorktreesRoot: dirname(dirname(first.path)),
      branchName: input.branchName,
      baseBranch: null,
      branchMode: "reset",
      refreshBase: async () => {},
      claimSpare,
    });
    expect(claimSpare).not.toHaveBeenCalled();
    expect(await git(first.path, "status", "--porcelain")).toBe("");
    // A file saved into it meanwhile stays, and Git's own error is reported.
    await git(sourcePath, "worktree", "remove", "--force", first.path);
    await mkdir(first.path);
    late = true;
    const refused = await restartedHarness.experimental_call("create", {
      ...input,
      operationId: "refused",
    });
    vi.restoreAllMocks();
    expect(refused).toMatchObject({
      status: "failed",
      message: expect.stringContaining("already exists"),
    });
    expect(await readFile(join(first.path, "late.txt"), "utf8")).toBe("late\n");
    await restartedHarness.experimental_dispose();
  });

  it("completes a recovered worktree without running core setup", async () => {
    const { root, sourcePath, dataDir } = await createSourceRepository();
    const setupMarker = join(root, "setup.marker");
    await writeFile(
      join(sourcePath, ".bb-env-setup.sh"),
      `#!/usr/bin/env bash\necho resumed > ${setupMarker}\n`,
    );
    await mkdir(join(sourcePath, "lib"));
    await writeFile(join(sourcePath, "lib", "a.txt"), "a\n");
    await git(sourcePath, "add", ".");
    // A submodule that is never set up: status doesn't look inside its folder.
    const head = (await git(sourcePath, "rev-parse", "HEAD")).trim();
    await git(
      sourcePath,
      "update-index",
      "--add",
      "--cacheinfo",
      `160000,${head},sub`,
    );
    await git(sourcePath, "commit", "-m", "add setup script");
    const pathKey = "interrupted";
    const branchName = "bb/interrupted";
    const targetPath = join(dataDir, "worktrees", pathKey, "repo");
    await mkdir(join(dataDir, "worktrees", pathKey), { recursive: true });
    await git(
      sourcePath,
      "worktree",
      "add",
      "-B",
      branchName,
      targetPath,
      "main",
    );
    // A deletion the user staged survives recovery.
    await git(targetPath, "rm", "-q", "README.md");
    // What a `worktree add` killed mid-checkout leaves: no files, no index (#2619).
    const cutOffAdd = async (name: string, reason = "initializing") => {
      const path = join(dataDir, "worktrees", name, "repo");
      await mkdir(dirname(path), { recursive: true });
      await git(
        sourcePath,
        "worktree",
        "add",
        "--no-checkout",
        "-B",
        `bb/${name}`,
        path,
        "main",
      );
      const gitDir = (
        await git(path, "rev-parse", "--absolute-git-dir")
      ).trim();
      await writeFile(join(gitDir, "locked"), `${reason}\n`);
      await writeFile(join(gitDir, "index.lock"), "");
      return path;
    };
    const cutOffPath = await cutOffAdd("cut-off");
    // ...and the files its checkout workers had open, left empty.
    await writeFile(join(cutOffPath, "README.md"), "");
    // One someone worked in after it failed keeps that work.
    const editedPath = await cutOffAdd("edited");
    await writeFile(join(sourcePath, ".git", "info", "exclude"), "*.cache\n");
    const work = {
      "README.md": "edited\n",
      "notes.txt": "notes\n",
      "ignored.cache": "cache\n",
    };
    for (const [file, text] of Object.entries(work))
      await writeFile(join(editedPath, file), text);
    const submodulePath = await cutOffAdd("submodule");
    await mkdir(join(submodulePath, "sub"));
    await writeFile(join(submodulePath, "sub", ".env"), "KEY=1\n");
    // One whose checkout from before a restart still runs in it, mid-file.
    const livePath = await cutOffAdd("live");
    await writeFile(join(livePath, "README.md"), "hel");
    const checkout = spawn("sleep", ["300"], {
      cwd: livePath,
      detached: true,
      stdio: "ignore",
    });
    checkout.unref();

    const harness = createHarness(dataDir);
    const resumed = await harness.experimental_call(
      "create",
      createInput({
        operationId: "resume-interrupted",
        sourcePath,
        pathKey,
        branchName,
      }),
    );
    const resumeCutOff = (name: string) =>
      harness.experimental_call(
        "create",
        createInput({
          operationId: name,
          sourcePath,
          pathKey: name,
          branchName: `bb/${name}`,
        }),
      );
    const cutOff = await resumeCutOff("cut-off");
    const edited = await resumeCutOff("edited");
    const submodule = await resumeCutOff("submodule");
    const live = await resumeCutOff("live");
    const checkoutAlive = isPidAlive(checkout.pid ?? 0);
    checkout.kill("SIGKILL");
    // Its Git finishes as recovery starts reading the files, or gives up just
    // after.
    const bin = join(root, "bin");
    await mkdir(bin);
    await writeFile(
      join(bin, "git"),
      `#!/bin/sh\nif [ -n "$GIT_INDEX_FILE" ]; then on=scan; touch "${root}/scanned"; elif [ -e "${root}/scanned" ]; then on=after-scan; fi\n[ -n "$on" ] && mv "${root}/race-$on" "${root}/race.sh" 2>/dev/null && (unset GIT_INDEX_FILE; PATH="\${PATH#*:}"; . "${root}/race.sh")\nPATH="\${PATH#*:}" exec git "$@"\n`,
      { mode: 0o755 },
    );
    const raceGit = async (
      name: string,
      on: "scan" | "after-scan",
      script: (path: string, gitDir: string) => string,
    ) => {
      const path = await cutOffAdd(name);
      const gitDir = (
        await git(path, "rev-parse", "--absolute-git-dir")
      ).trim();
      const race = join(root, `race-${on}`);
      await writeFile(race, script(path, gitDir));
      await rm(join(root, "scanned"), { force: true });
      vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
      try {
        const result = await resumeCutOff(name);
        return { path, result, raced: !existsSync(race) };
      } finally {
        vi.unstubAllEnvs();
      }
    };
    const finished = await raceGit(
      "finished",
      "scan",
      (_, gitDir) => `git read-tree -u --reset HEAD && rm "${gitDir}/locked"`,
    );
    // Git deletes the gitdir, then the folder.
    const gaveUp = await raceGit(
      "gave-up",
      "after-scan",
      (path, gitDir) => `rm -rf "${gitDir}" "${path}"`,
    );
    // A retry runs under a new key, after the old key's remove: that folder is
    // kept, and the error says how to remove it.
    const refusedPath = await cutOffAdd("refused");
    const holder = spawn("sleep", ["300"], {
      cwd: refusedPath,
      detached: true,
      stdio: "ignore",
    });
    holder.unref();
    const refused = await resumeCutOff("refused");
    holder.kill("SIGKILL");
    const retried = {
      removed: await harness.experimental_call("remove", {
        operationId: "remove-refused",
        pathKey: "refused",
        path: null,
      }),
      result: await harness.experimental_call(
        "create",
        createInput({
          operationId: "refused-2",
          sourcePath,
          pathKey: "refused-2",
          branchName: "bb/refused",
        }),
      ),
    };
    // One someone locked with `git worktree add --lock --reason` is theirs.
    const lockedPath = await cutOffAdd("locked", "on a USB drive");
    const locked = await resumeCutOff("locked");
    // A repository someone made in a tracked folder: status hides its commits.
    const nested = join(await cutOffAdd("nested"), "lib");
    await mkdir(nested);
    await writeFile(join(nested, "a.txt"), "a\n");
    for (const args of [
      ["init", "-q"],
      ["add", "."],
      ["commit", "-qm", "mine"],
    ])
      await git(nested, ...args);
    const nestedResult = await resumeCutOff("nested");
    // ...and one named .GIT, which Git ignoring case hides too.
    const upper = join(await cutOffAdd("upper"), "lib");
    await mkdir(upper);
    await writeFile(join(upper, "a.txt"), "a\n");
    for (const args of [
      ["init", "-q"],
      ["add", "."],
      ["commit", "-qm", "mine"],
    ])
      await git(upper, ...args);
    await rename(join(upper, ".git"), join(upper, ".GIT"));
    await git(sourcePath, "config", "core.ignorecase", "true");
    const upperResult = await resumeCutOff("upper");
    await git(sourcePath, "config", "--unset", "core.ignorecase");
    // Links back to its own folder: the scan never follows them.
    const loopedPath = await cutOffAdd("looped");
    for (const name of ["self", "again"])
      await symlink(".", join(loopedPath, name));
    const looped = await resumeCutOff("looped");
    // One whose attempt folder links elsewhere is someone's checkout there.
    const elsewhere = join(root, "elsewhere");
    await mkdir(elsewhere);
    await symlink(elsewhere, join(dataDir, "worktrees", "linked"));
    const linkedPath = await cutOffAdd("linked");
    const user = spawn("sleep", ["300"], {
      cwd: linkedPath,
      detached: true,
      stdio: "ignore",
    });
    user.unref();
    const linked = await resumeCutOff("linked");
    const userAlive = isPidAlive(user.pid ?? 0);
    user.kill("SIGKILL");
    // Its removal waits for the repo's lock: Stop cancels it, and a Git that
    // finishes meanwhile keeps its worktree.
    const waitForLock = async (
      name: string,
      meanwhile: (stop: AbortController, path: string) => Promise<unknown>,
    ) => {
      const path = await cutOffAdd(name);
      const gitDir = (
        await git(path, "rev-parse", "--absolute-git-dir")
      ).trim();
      await writeFile(join(gitDir, "sentinel"), "");
      const commonDir = (
        await git(path, "rev-parse", "--git-common-dir")
      ).trim();
      let release = () => {};
      const held = withWorktreeMetadataLock(
        resolve(path, commonDir),
        () => new Promise<void>((done) => (release = done)),
      );
      const stop = new AbortController();
      const result = harness
        .experimental_call(
          "create",
          createInput({
            operationId: name,
            sourcePath,
            pathKey: name,
            branchName: `bb/${name}`,
          }),
          { signal: stop.signal },
        )
        .catch((error: unknown) => error);
      await new Promise((done) => setTimeout(done, 1000));
      await meanwhile(stop, path);
      release();
      await held;
      return {
        result: await result,
        kept: existsSync(join(gitDir, "sentinel")),
      };
    };
    const stoppedWait = await waitForLock("stopped", async (stop) =>
      stop.abort(),
    );
    const finishedWait = await waitForLock("finished-waiting", (_, path) =>
      git(path, "read-tree", "-u", "--reset", "HEAD"),
    );
    // Its Git finishes, and starts its post-checkout hook, as recovery reads
    // the lock.
    const hookedPath = await cutOffAdd("hooked");
    const hookedGitDir = (
      await git(hookedPath, "rev-parse", "--absolute-git-dir")
    ).trim();
    let hook: ReturnType<typeof spawn> | undefined;
    vi.spyOn(fsPromises, "readFile").mockImplementation((async (
      ...args: Parameters<typeof readFile>
    ) => {
      const content = await readFile(...args);
      if (hook === undefined && args[0] === join(hookedGitDir, "locked")) {
        await rm(join(hookedGitDir, "index.lock"));
        await git(hookedPath, "read-tree", "-u", "--reset", "HEAD");
        await rm(join(hookedGitDir, "locked"));
        hook = spawn("sleep", ["300"], { cwd: hookedPath, stdio: "ignore" });
      }
      return content;
    }) as typeof readFile);
    const hooked = await resumeCutOff("hooked");
    vi.restoreAllMocks();
    const hookAlive = isPidAlive(hook?.pid ?? 0);
    hook?.kill("SIGKILL");

    expect(resumed).toMatchObject({ status: "created", path: targetPath });
    expect(await git(targetPath, "status", "--porcelain")).toBe(
      "D  README.md\n",
    );
    expect(cutOff).toMatchObject({ status: "created", path: cutOffPath });
    expect(await git(cutOffPath, "status", "--porcelain")).toBe("");
    expect(edited).toMatchObject({
      status: "failed",
      message: expect.stringContaining("left alone"),
    });
    for (const [file, text] of Object.entries(work))
      expect(await readFile(join(editedPath, file), "utf8")).toBe(text);
    expect(submodule).toMatchObject({ status: "failed" });
    expect(existsSync(join(submodulePath, "sub", ".env"))).toBe(true);
    expect(live).toMatchObject({
      status: "failed",
      message: expect.stringContaining("may still be writing"),
    });
    expect(checkoutAlive).toBe(false);
    expect(existsSync(join(livePath, ".git"))).toBe(true);
    expect(finished).toMatchObject({
      result: { status: "created", path: finished.path },
      raced: true,
    });
    expect(await git(finished.path, "status", "--porcelain")).toBe("");
    expect(gaveUp).toMatchObject({
      result: { status: "created", path: gaveUp.path },
      raced: true,
    });
    expect(await git(gaveUp.path, "status", "--porcelain")).toBe("");
    expect(refused).toMatchObject({
      status: "failed",
      message: expect.stringContaining("Wait a minute"),
    });
    expect(retried).toMatchObject({
      removed: { status: "removed" },
      result: {
        status: "failed",
        message: expect.stringContaining(
          "run `git worktree remove --force --force ",
        ),
      },
    });
    expect(existsSync(join(refusedPath, ".git"))).toBe(true);
    expect(locked).toMatchObject({
      status: "failed",
      message: expect.stringContaining("no interrupted Cloudroom setup"),
    });
    expect(existsSync(join(lockedPath, ".git"))).toBe(true);
    expect(nestedResult).toMatchObject({
      status: "failed",
      message: expect.stringContaining("--force --force"),
    });
    expect(await git(nested, "log", "--format=%s")).toBe("mine\n");
    expect(upperResult).toMatchObject({
      status: "failed",
      message: expect.stringContaining("--force --force"),
    });
    expect(existsSync(join(upper, ".GIT", "HEAD"))).toBe(true);
    expect(looped).toMatchObject({
      status: "failed",
      message: expect.stringContaining("--force --force"),
    });
    expect(linked).toMatchObject({
      status: "failed",
      message: expect.stringContaining("no interrupted Cloudroom setup"),
    });
    expect(userAlive).toBe(true);
    expect(existsSync(join(elsewhere, "repo", ".git"))).toBe(true);
    expect(stoppedWait).toMatchObject({
      result: { code: "provision_cancelled" },
      kept: true,
    });
    expect(finishedWait).toMatchObject({
      result: { status: "created" },
      kept: true,
    });
    expect(hooked).toMatchObject({ status: "created", path: hookedPath });
    expect(hookAlive).toBe(true);
    expect(existsSync(setupMarker)).toBe(false);
    expect(progressText(harness)).not.toContain("Running .bb-env-setup.sh");
    await harness.experimental_dispose();
  });

  it("suggests a remove command that keeps its path as it is (#2619)", async () => {
    const { root, sourcePath } = await createSourceRepository();
    const dataDir = join(root, "it's $HOME");
    const path = join(dataDir, "worktrees", "quoted", "repo");
    await mkdir(dirname(path), { recursive: true });
    await git(
      sourcePath,
      "worktree",
      "add",
      "--no-checkout",
      "-B",
      "bb/quoted",
      path,
      "main",
    );
    const gitDir = (await git(path, "rev-parse", "--absolute-git-dir")).trim();
    await writeFile(join(gitDir, "locked"), "initializing\n");
    await writeFile(join(path, "notes.txt"), "mine\n");
    const harness = createHarness(dataDir);
    const result = await harness.experimental_call(
      "create",
      createInput({
        operationId: "quoted",
        sourcePath,
        pathKey: "quoted",
        branchName: "bb/quoted",
      }),
    );
    if (result.status !== "failed") throw new Error("Recovery replaced it");
    // Pasted into a shell, it removes this worktree.
    const command = /run `(.+)` in /u.exec(result.message)?.[1] ?? "";
    await execFileAsync("sh", ["-c", command], { cwd: sourcePath });
    expect(existsSync(path)).toBe(false);
    await harness.experimental_dispose();
  });

  it("replaces a clean target on the wrong branch before recreating the expected branch", async () => {
    const { sourcePath, dataDir } = await createSourceRepository();
    const harness = createHarness(dataDir);
    const input = createInput({
      operationId: "first",
      sourcePath,
      pathKey: "replace",
      branchName: "bb/expected",
    });
    const first = await harness.experimental_call("create", input);
    if (first.status !== "created") throw new Error(first.message);
    await git(first.path, "checkout", "-b", "wrong-branch");
    const replaced = await harness.experimental_call("create", {
      ...input,
      operationId: "retry",
    });
    expect(replaced.status).toBe("created");
    expect(
      (await git(first.path, "rev-parse", "--abbrev-ref", "HEAD")).trim(),
    ).toBe("bb/expected");
    await harness.experimental_dispose();
  });

  it.each([
    ["its own branch", ["checkout", "-b", "agent-branch"], "bb/expected"],
    ["a detached HEAD", ["checkout", "--detach"], "bb/expected"],
    ["a renamed expected branch", null, "bb/renamed"],
  ])(
    "keeps a dirty target on %s instead of replacing it",
    async (_label, checkout, retryBranch) => {
      const { sourcePath, dataDir } = await createSourceRepository();
      const harness = createHarness(dataDir);
      const input = createInput({
        operationId: "first",
        sourcePath,
        pathKey: "dirty",
        branchName: "bb/expected",
      });
      const first = await harness.experimental_call("create", input);
      if (first.status !== "created") throw new Error(first.message);
      await writeFile(join(first.path, "agent.txt"), "work\n");
      await git(sourcePath, "config", "status.showUntrackedFiles", "no");
      if (checkout !== null) await git(first.path, ...checkout);
      const retry = await harness.experimental_call("create", {
        ...input,
        operationId: "retry",
        branchName: retryBranch,
      });
      expect(retry).toMatchObject({
        status: "failed",
        message: expect.stringContaining("uncommitted changes"),
      });
      expect(
        await harness.experimental_call("remove", {
          operationId: "cleanup",
          pathKey: "dirty",
          path: null,
        }),
      ).toEqual({ status: "removed" });
      expect(existsSync(join(first.path, "agent.txt"))).toBe(true);
      await harness.experimental_dispose();
    },
  );

  it("leaves setup execution to core", async () => {
    const { sourcePath, dataDir } = await createSourceRepository();
    await writeFile(
      join(sourcePath, ".bb-env-setup.sh"),
      "#!/usr/bin/env bash\necho setup-line-one\necho setup-line-two\n",
    );
    await git(sourcePath, "add", ".");
    await git(sourcePath, "commit", "-m", "add setup script");
    const harness = createHarness(dataDir);
    expect(
      await harness.experimental_call(
        "create",
        createInput({
          operationId: "setup",
          sourcePath,
          pathKey: "thr_3",
          branchName: "bb/setup-thr_3",
        }),
      ),
    ).toMatchObject({ status: "created" });
    expect(progressText(harness)).not.toContain("Running .bb-env-setup.sh");
    expect(progressText(harness)).not.toContain("setup-line-one");
    expect(progressText(harness)).not.toContain("setup-line-two");
    expect(
      harness
        .experimental_getSignals()
        .every((event) => event.payload.operationId === "setup"),
    ).toBe(true);
    await harness.experimental_dispose();
  });

  it("leaves a dirty earlier attempt alone when it holds the branch", async () => {
    const { sourcePath, dataDir } = await createSourceRepository();
    const harness = createHarness(dataDir);
    const first = await harness.experimental_call(
      "create",
      createInput({
        operationId: "first",
        sourcePath,
        pathKey: "thr_7",
        branchName: "bb/dirty-thr_7",
      }),
    );
    if (first.status !== "created") throw new Error(first.message);
    await writeFile(join(first.path, "notes.txt"), "work in progress\n");
    await git(sourcePath, "config", "status.showUntrackedFiles", "no");
    const retry = await harness.experimental_call(
      "create",
      createInput({
        operationId: "retry",
        sourcePath,
        pathKey: "thr_7-2",
        branchName: "bb/dirty-thr_7",
      }),
    );
    expect(retry).toMatchObject({
      status: "failed",
      message: expect.stringContaining("uncommitted changes"),
    });
    expect(existsSync(join(first.path, "notes.txt"))).toBe(true);
    await harness.experimental_dispose();
  });

  it("leaves teardown to core, kills workspace processes, and prunes the path-key parent", async () => {
    const { root, sourcePath, dataDir } = await createSourceRepository();
    await writeFile(
      join(sourcePath, ".bb-env-teardown.sh"),
      `#!/usr/bin/env bash\necho teardown-ran > ${join(root, "teardown.marker")}\necho tearing-down\n`,
    );
    await git(sourcePath, "add", ".");
    await git(sourcePath, "commit", "-m", "add teardown script");
    const harness = createHarness(dataDir);
    const created = await harness.experimental_call(
      "create",
      createInput({
        operationId: "create",
        sourcePath,
        pathKey: "thr_6",
        branchName: "bb/teardown-thr_6",
      }),
    );
    if (created.status !== "created") throw new Error(created.message);
    const lingering = spawn("sleep", ["300"], {
      cwd: created.path,
      detached: true,
      stdio: "ignore",
    });
    lingering.unref();
    const removed = await harness.experimental_call("remove", {
      operationId: "remove",
      pathKey: "thr_6",
      path: created.path,
    });
    const lingeringAlive = isPidAlive(lingering.pid ?? 0);
    lingering.kill("SIGKILL");
    expect(removed).toEqual({ status: "removed" });
    expect(lingeringAlive).toBe(false);
    expect(progressText(harness)).not.toContain("tearing-down");
    expect(existsSync(join(root, "teardown.marker"))).toBe(false);
    expect(existsSync(created.path)).toBe(false);
    expect(await readdir(join(dataDir, "worktrees"))).toEqual([]);
    await harness.experimental_dispose();
  });

  it.skipIf(process.platform === "win32")(
    "removes a linked worktree and keeps a main checkout when git emits CRLF (#4087)",
    async () => {
      const { root, sourcePath, dataDir } = await createSourceRepository();
      const harness = createHarness(dataDir);
      const created = await harness.experimental_call(
        "create",
        createInput({
          operationId: "create-crlf",
          sourcePath,
          pathKey: "thr_crlf",
          branchName: "bb/crlf-thr",
        }),
      );
      if (created.status !== "created") throw new Error(created.message);

      const bin = join(root, "bin");
      await mkdir(bin);
      const origPath = process.env.PATH ?? "";
      await writeFile(
        join(bin, "git"),
        `#!/bin/sh\nhas_z=0\nfor a; do [ "$a" = "-z" ] && has_z=1; done\n[ "$has_z" = "1" ] && exec env PATH='${origPath}' git "$@"\nout=$(PATH='${origPath}' git "$@")\nrc=$?\n[ -n "$out" ] && printf '%s\\n' "$out" | awk '{ printf "%s\\r\\n", $0 }'\nexit $rc\n`,
        { mode: 0o755 },
      );
      vi.stubEnv("PATH", `${bin}:${origPath}`);
      try {
        expect(
          await harness.experimental_call("remove", {
            operationId: "remove-main-crlf",
            pathKey: "thr_crlf",
            path: sourcePath,
          }),
        ).toMatchObject({
          status: "failed",
          message: expect.stringContaining("is not a Git worktree"),
        });
        expect(existsSync(sourcePath)).toBe(true);

        expect(
          await harness.experimental_call("remove", {
            operationId: "remove-crlf",
            pathKey: "thr_crlf",
            path: created.path,
          }),
        ).toEqual({ status: "removed" });
      } finally {
        vi.unstubAllEnvs();
      }
      expect(existsSync(created.path)).toBe(false);
      await harness.experimental_dispose();
    },
  );

  it("claims the prebuilt spare, and falls back when it is broken", async () => {
    const { root, sourcePath, dataDir } = await createSourceRepository();
    const hookLog = join(root, "hook.log");
    await writeFile(
      join(sourcePath, ".git", "hooks", "post-checkout"),
      `#!/bin/sh\necho "$1 $(git branch --show-current)" >> "${hookLog}"\n`,
      { mode: 0o755 },
    );
    const harness = createHarness(dataDir, true);
    const create = async (name: string) => {
      const created = await harness.experimental_call(
        "create",
        createInput({
          operationId: `create-${name}`,
          sourcePath,
          pathKey: name,
          branchName: `bb/${name}`,
        }),
      );
      if (created.status !== "created") throw new Error(created.message);
      return created.path;
    };
    const worktrees = join(dataDir, "worktrees");
    const spareDir = async () =>
      join(
        worktrees,
        (await readdir(worktrees)).find((name) => name.startsWith(".spare-")) ??
          "none",
      );
    const spareReady = async () =>
      vi.waitFor(
        async () =>
          expect(existsSync(join(await spareDir(), "ready"))).toBe(true),
        { timeout: 15_000, interval: 100 },
      );

    await create("first");
    await spareReady();
    const claimed = await create("claimed");
    // The spare was moved into place, not copied.
    expect(existsSync(join(await spareDir(), "ready"))).toBe(false);
    expect(await git(claimed, "branch", "--show-current")).toBe("bb/claimed\n");
    expect(await git(claimed, "status", "--porcelain")).toBe("");
    // Its hook saw what a normal create's hook sees: no previous commit.
    const zero = "0".repeat(40);
    expect(await readFile(hookLog, "utf8")).toBe(
      `${zero} bb/first\n${zero} bb/claimed\n`,
    );

    await spareReady();
    await rm(join(await spareDir(), "checkout"), { recursive: true });
    const fallback = await create("fallback");
    expect(await git(fallback, "branch", "--show-current")).toBe(
      "bb/fallback\n",
    );
    expect(await git(fallback, "status", "--porcelain")).toBe("");

    // A spare wouldn't run the checkout's own filter, which `git worktree add` runs (#3721).
    await spareReady();
    await git(sourcePath, "config", "filter.up.smudge", "tr a-z A-Z");
    await writeFile(
      join(sourcePath, ".git", "info", "attributes"),
      "README.md filter=up\n",
    );
    const filtered = await create("filtered");
    expect(existsSync(join(await spareDir(), "ready"))).toBe(true);
    expect(await readFile(join(filtered, "README.md"), "utf8")).toBe("HELLO\n");
    await harness.experimental_dispose();
  }, 30_000);

  it("skips a recent fetch, and starts from the last fetched copy when offline", async () => {
    const {
      root,
      sourcePath: origin,
      dataDir,
    } = await createSourceRepository("origin");
    const sourcePath = join(root, "repo");
    await git(root, "clone", origin, sourcePath);
    // Counts fetches, and fails like a laptop with no network while "offline" exists.
    const fetches = join(root, "fetches");
    const offline = join(root, "offline");
    await writeFile(
      join(root, "upload-pack"),
      `#!/bin/sh\necho x >> "${fetches}"\n[ -e "${offline}" ] && { echo "fatal: Could not resolve host" >&2; exit 128; }\nexec git upload-pack "$@"\n`,
      { mode: 0o755 },
    );
    // The user's own config: a checkout's own upload pack never runs (#3721).
    vi.stubEnv("GIT_CONFIG_COUNT", "1");
    vi.stubEnv("GIT_CONFIG_KEY_0", "remote.origin.uploadpack");
    vi.stubEnv("GIT_CONFIG_VALUE_0", join(root, "upload-pack"));
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const harness = createHarness(dataDir);
    const create = (name: string) =>
      harness.experimental_call(
        "create",
        createInput({
          operationId: `create-${name}`,
          sourcePath,
          pathKey: name,
          branchName: `bb/${name}`,
        }),
      );

    // A clone writes no FETCH_HEAD, so the first create fetches; the next one doesn't.
    expect(await create("first")).toMatchObject({ status: "created" });
    expect(await create("second")).toMatchObject({ status: "created" });
    expect(await readFile(fetches, "utf8")).toBe("x\n");

    const anHourAgo = new Date(Date.now() - 60 * 60_000);
    await utimes(join(sourcePath, ".git", "FETCH_HEAD"), anHourAgo, anHourAgo);
    await writeFile(offline, "");
    expect(await create("offline")).toMatchObject({ status: "created" });
    expect(progressText(harness)).toContain(
      "Couldn't fetch origin/main, so this starts from the copy fetched 1 hour ago",
    );
    await harness.experimental_dispose();
  });

  it("waits for another Git to release the config lock (#2561)", async () => {
    const {
      root,
      sourcePath: origin,
      dataDir,
    } = await createSourceRepository("origin");
    const sourcePath = join(root, "repo");
    await git(root, "clone", origin, sourcePath);
    // Held past Git's own one-second wait, like an agent's slow `git push -u`.
    const lock = join(sourcePath, ".git", "config.lock");
    await writeFile(lock, "");
    const release = setTimeout(() => void rm(lock, { force: true }), 1_500);
    const harness = createHarness(dataDir);
    const created = await harness.experimental_call(
      "create",
      createInput({
        operationId: "create-locked",
        sourcePath,
        pathKey: "locked",
        branchName: "bb/locked",
      }),
    );
    clearTimeout(release);
    expect(created).toMatchObject({ status: "created" });
    await harness.experimental_dispose();
  });

  // Git for Windows' own selector would run instead of the shell-script fixture there.
  it.skipIf(process.platform === "win32")(
    "leaves Git for Windows' helper-selector out of a fetch that must not prompt (#4262)",
    async () => {
      const { root, sourcePath } = await createSourceRepository();
      const log = join(root, "helpers.log");
      await writeFile(log, "");
      for (const name of ["helper-selector", "fixture-store"]) {
        await writeFile(
          join(root, `git-credential-${name}`),
          `#!/bin/sh\necho "${name} $1" >> "${log}"\n`,
          { mode: 0o755 },
        );
      }
      vi.stubEnv("PATH", `${root}${delimiter}${process.env.PATH}`);
      for (const helper of ["", "helper-selector", "fixture-store"]) {
        await git(sourcePath, "config", "--add", "credential.helper", helper);
      }
      const server = http.createServer((_request, response) => {
        response.writeHead(401, {
          "WWW-Authenticate": 'Basic realm="fixture"',
        });
        response.end();
      });
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      try {
        const { port } = server.address() as AddressInfo;
        await git(
          sourcePath,
          "remote",
          "add",
          "origin",
          `http://127.0.0.1:${port}/r.git`,
        );
        // The helper list, which can hold a token, stays out of the message.
        await expect(
          fetchRemoteBaseBranch({
            sourcePath,
            baseBranch: "origin/main",
            onProgress: undefined,
            signal: undefined,
            noPrompt: true,
          }),
        ).rejects.toThrow(
          /^git fetch --quiet --no-recurse-submodules --end-of-options origin [^]*prompts disabled/u,
        );
        expect(await readFile(log, "utf8")).toBe("fixture-store get\n");
      } finally {
        vi.unstubAllEnvs();
        server.closeAllConnections();
        server.close();
      }
    },
  );
});
