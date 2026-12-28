import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { once } from "node:events";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  markRemovalStarted,
  worktreeHasWork,
  restoreWorktreeWork,
  saveWorktreeWork,
  savedBeforeRemoval,
  undoWorktreeSave,
} from "./worktree-work.js";

// Runs once, right before the save copies the notes (#5194).
const beforeCopy = vi.hoisted(() => ({ run: undefined as (() => void) | undefined }));
vi.mock("@cloudroom/process-utils", async (original) => {
  const utils = await original<typeof import("@cloudroom/process-utils")>();
  const copyWithoutLinks: typeof utils.copyWithoutLinks = async (...args) => {
    const run = beforeCopy.run;
    beforeCopy.run = undefined;
    run?.();
    return utils.copyWithoutLinks(...args);
  };
  return { ...utils, copyWithoutLinks };
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe" }).toString();
const withRepo = async (
  run: (base: string, repo: string) => Promise<void>,
  init: string[] = [],
) => {
  const base = mkdtempSync(path.join(tmpdir(), "worktree-work-"));
  const repo = path.join(base, "repo");
  try {
    execFileSync("git", ["init", "-q", ...init, repo]);
    writeFileSync(path.join(repo, ".gitignore"), "private/\nnode_modules/\n");
    git(repo, "add", ".");
    git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base");
    await run(base, repo);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
};

describe("saveWorktreeWork and restoreWorktreeWork", () => {
  it("bring unfinished work and private notes back after the folder is rebuilt", () =>
    withRepo(async (base, repo) => {
      const tree = path.join(base, "tree");
      const notes = path.join(base, "notes");
      git(repo, "worktree", "add", "-q", "-b", "room/task", tree);
      writeFileSync(path.join(tree, ".gitignore"), "private/\nnode_modules/\n.env\n");
      writeFileSync(path.join(tree, "draft.txt"), "draft");
      mkdirSync(path.join(tree, "private"));
      writeFileSync(path.join(tree, "private", "plan.md"), "plan");
      mkdirSync(path.join(tree, "node_modules"));

      expect(await saveWorktreeWork(tree, notes, "cloudroom/saved-env")).toBe("room/task");
      git(repo, "worktree", "remove", "--force", tree);
      git(repo, "worktree", "add", "-q", tree, "room/task");
      await restoreWorktreeWork(tree, notes);

      expect(git(tree, "status", "--porcelain").split("\n").sort()).toEqual(
        ["", " M .gitignore", "?? draft.txt"],
      );
      expect(readFileSync(path.join(tree, "private", "plan.md"), "utf8")).toBe("plan");
      expect(existsSync(path.join(tree, "node_modules"))).toBe(false);
      expect(existsSync(notes)).toBe(false);
    }));

  it("keeps the worktree's own ignored files, not what a tool rebuilds", () =>
    withRepo(async (base, repo) => {
      const tree = path.join(base, "tree");
      const notes = path.join(base, "notes");
      git(repo, "worktree", "add", "-q", "-b", "room/task", tree);
      writeFileSync(path.join(tree, ".gitignore"), "node_modules/\n.env\nout/\ntarget/\n");
      writeFileSync(path.join(tree, ".env"), "SECRET=1");
      for (const dir of ["out", "target", "node_modules"]) mkdirSync(path.join(tree, dir));
      writeFileSync(path.join(tree, "out", "report.txt"), "report");
      writeFileSync(path.join(tree, "target", "CACHEDIR.TAG"), "");
      writeFileSync(path.join(tree, "node_modules", "dep.js"), "");

      expect(await saveWorktreeWork(tree, notes, "cloudroom/saved-env", undefined, () => undefined)).toBe("room/task");
      git(repo, "worktree", "remove", "--force", tree);
      git(repo, "worktree", "add", "-q", tree, "room/task");
      await restoreWorktreeWork(tree, notes);

      expect(readFileSync(path.join(tree, ".env"), "utf8")).toBe("SECRET=1");
      expect(readFileSync(path.join(tree, "out", "report.txt"), "utf8")).toBe("report");
      expect(existsSync(path.join(tree, "target"))).toBe(false);
      expect(existsSync(path.join(tree, "node_modules"))).toBe(false);
      expect(existsSync(`${notes}.ignored`)).toBe(false);
    }));

  it.skipIf(process.platform === "win32")(
    "skips sockets, and commits nothing when a copy fails",
    () =>
      withRepo(async (base, repo) => {
        const tree = path.join(base, "tree");
        const notes = path.join(base, "notes");
        git(repo, "worktree", "add", "-q", "-b", "room/task", tree);
        writeFileSync(path.join(tree, ".gitignore"), "*.sock\n.env\n");
        writeFileSync(path.join(tree, "draft.txt"), "draft");
        const server = createServer().listen(path.join(tree, "dev.sock"));
        await once(server, "listening");
        try {
          writeFileSync(path.join(tree, ".env"), "SECRET=1");
          chmodSync(path.join(tree, ".env"), 0);
          expect(await saveWorktreeWork(tree, notes, "cloudroom/saved-env", undefined, () => undefined)).toBeNull();
          expect(git(tree, "log", "-1", "--format=%s")).toBe("base\n");
          expect(git(tree, "status", "--porcelain").split("\n").sort()).toEqual(["", " M .gitignore", "?? draft.txt"]);

          chmodSync(path.join(tree, ".env"), 0o600);
          expect(await saveWorktreeWork(tree, notes, "cloudroom/saved-env", undefined, () => undefined)).toBe("room/task");
          expect(readFileSync(path.join(`${notes}.ignored`, ".env"), "utf8")).toBe("SECRET=1");
          expect(existsSync(path.join(`${notes}.ignored`, "dev.sock"))).toBe(false);
        } finally {
          server.close();
        }
      }),
  );

  it("lets a saved symlink replace a file the rebuild put in its place", () =>
    withRepo(async (base, repo) => {
      const tree = path.join(base, "tree");
      const notes = path.join(base, "notes");
      git(repo, "worktree", "add", "-q", "-b", "room/task", tree);
      writeFileSync(path.join(tree, ".gitignore"), ".env\n");
      symlinkSync("../shared.env", path.join(tree, ".env"));

      expect(await saveWorktreeWork(tree, notes, "cloudroom/saved-env", undefined, () => undefined)).toBe("room/task");
      git(repo, "worktree", "remove", "--force", tree);
      git(repo, "worktree", "add", "-q", tree, "room/task");
      writeFileSync(path.join(tree, ".env"), "copied by .worktreeinclude");
      await restoreWorktreeWork(tree, notes);

      expect(readlinkSync(path.join(tree, ".env"))).toBe("../shared.env");
    }));

  it("keeps the folder, uncommitted, when its own ignored files are too big to keep", () =>
    withRepo(async (base, repo) => {
      const tree = path.join(base, "tree");
      git(repo, "worktree", "add", "-q", "-b", "room/task", tree);
      writeFileSync(path.join(tree, ".gitignore"), "data/\n");
      const locked = path.join(tree, "data", "locked");
      const data = path.join(tree, "data", "out.bin");
      mkdirSync(locked, { recursive: true });
      writeFileSync(data, "");
      truncateSync(data, 201e6);
      const notes = path.join(base, "notes");
      const save = (
        keep?: (entry: string) => void,
        onError?: (error: {
          code: string | number | null;
          message: string;
          reason: string | null;
        }) => void,
      ) =>
        saveWorktreeWork(
          tree,
          notes,
          "cloudroom/saved-env",
          undefined,
          keep,
          onError,
        );
      const tooBig = vi.fn();
      const onError = vi.fn();

      expect(await save(tooBig, onError)).toBeNull();
      expect(tooBig).toHaveBeenCalledExactlyOnceWith("data");
      expect(onError).not.toHaveBeenCalled();
      expect(git(tree, "status", "--porcelain")).toBe(" M .gitignore\n");
      // Unlisted files keep the folder too, report the error, and aren't called too big (#3706, #4087).
      truncateSync(data, 0);
      chmodSync(locked, 0);
      const unlisted = await save(tooBig, onError);
      chmodSync(locked, 0o755);
      expect(unlisted).toBeNull();
      expect(tooBig).toHaveBeenCalledOnce();
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({
          code: "EACCES",
          reason: "permission denied (EACCES)",
        }),
      );
      // Removing a deleted thread's folder drops them.
      truncateSync(data, 201e6);
      expect(await save()).toBe("room/task");
      expect(existsSync(path.join(base, "notes.ignored"))).toBe(false);
    }));

  it.skipIf(process.platform === "win32")(
    "saves, detects shared branches, and undoes when git emits CRLF (#4087)",
    () =>
      withRepo(async (base, repo) => {
        const tree = path.join(base, "tree");
        const shared = path.join(base, "shared");
        const notes = path.join(base, "notes");
        const mainBranch = git(repo, "branch", "--show-current").trim();
        git(repo, "worktree", "add", "-q", "-b", "room/task", tree);
        git(repo, "worktree", "add", "-q", "--force", shared, mainBranch);
        writeFileSync(path.join(tree, "draft.txt"), "draft");
        writeFileSync(path.join(shared, "shared.txt"), "shared");

        const bin = path.join(base, "bin");
        mkdirSync(bin);
        const origPath = process.env.PATH ?? "";
        writeFileSync(
          path.join(bin, "git"),
          `#!/bin/sh\nhas_z=0\nfor a; do [ "$a" = "-z" ] && has_z=1; done\n[ "$has_z" = "1" ] && exec env PATH='${origPath}' git "$@"\nout=$(PATH='${origPath}' git "$@")\nrc=$?\n[ -n "$out" ] && printf '%s\\n' "$out" | awk '{ printf "%s\\r\\n", $0 }'\nexit $rc\n`,
        );
        chmodSync(path.join(bin, "git"), 0o755);
        process.env.PATH = `${bin}${path.delimiter}${origPath}`;
        try {
          expect(
            await saveWorktreeWork(tree, notes, "cloudroom/saved-env"),
          ).toBe("room/task");
          await undoWorktreeSave(tree, notes, "room/task");
          expect(
            await saveWorktreeWork(
              shared,
              path.join(base, "notes-shared"),
              "cloudroom/saved-shared",
            ),
          ).toBe("cloudroom/saved-shared");
        } finally {
          process.env.PATH = origPath;
        }
        expect(git(tree, "status", "--porcelain").trim()).toBe("?? draft.txt");
        expect(git(repo, "show", "cloudroom/saved-shared:shared.txt")).toBe(
          "shared",
        );
      }),
  );

  it("drops `_build` and `deps` only beside a mix.exs (#3991)", () =>
    withRepo(async (base, repo) => {
      const tree = path.join(base, "tree");
      const notes = path.join(base, "notes");
      git(repo, "worktree", "add", "-q", "-b", "room/task", tree);
      writeFileSync(path.join(tree, ".gitignore"), "_build/\ndeps/\n");
      writeFileSync(path.join(tree, "mix.exs"), "");
      for (const dir of ["_build", "deps", "docs/deps"]) {
        mkdirSync(path.join(tree, dir), { recursive: true });
        writeFileSync(path.join(tree, dir, "file"), dir);
      }

      expect(
        await saveWorktreeWork(
          tree,
          notes,
          "cloudroom/saved-env",
          undefined,
          () => undefined,
        ),
      ).toBe("room/task");
      const kept = `${notes}.ignored`;
      expect(existsSync(path.join(kept, "_build"))).toBe(false);
      expect(existsSync(path.join(kept, "deps"))).toBe(false);
      expect(
        readFileSync(path.join(kept, "docs", "deps", "file"), "utf8"),
      ).toBe("docs/deps");
    }));

  it.skipIf(process.platform === "win32")(
    "keeps ignored folders when CACHEDIR.TAG or mix.exs is a broken symlink or directory",
    () =>
      withRepo(async (base, repo) => {
        const tree = path.join(base, "tree");
        const notes = path.join(base, "notes");
        git(repo, "worktree", "add", "-q", "-b", "room/task", tree);
        writeFileSync(
          path.join(tree, ".gitignore"),
          "cache-like/\ndir-tag/\n_build/\n",
        );
        mkdirSync(path.join(tree, "cache-like"));
        writeFileSync(path.join(tree, "cache-like", "keep.txt"), "keep-cache");
        symlinkSync(
          "missing-target",
          path.join(tree, "cache-like", "CACHEDIR.TAG"),
        );
        mkdirSync(path.join(tree, "dir-tag", "CACHEDIR.TAG"), {
          recursive: true,
        });
        writeFileSync(path.join(tree, "dir-tag", "keep.txt"), "keep-dir-tag");
        mkdirSync(path.join(tree, "_build"));
        writeFileSync(path.join(tree, "_build", "keep.txt"), "keep-build");
        symlinkSync("missing-mix", path.join(tree, "mix.exs"));

        expect(
          await saveWorktreeWork(
            tree,
            notes,
            "cloudroom/saved-env",
            undefined,
            () => undefined,
          ),
        ).toBe("room/task");
        git(repo, "worktree", "remove", "--force", tree);
        git(repo, "worktree", "add", "-q", tree, "room/task");
        await restoreWorktreeWork(tree, notes);

        expect(
          readFileSync(path.join(tree, "cache-like", "keep.txt"), "utf8"),
        ).toBe("keep-cache");
        expect(
          readFileSync(path.join(tree, "dir-tag", "keep.txt"), "utf8"),
        ).toBe("keep-dir-tag");
        expect(
          readFileSync(path.join(tree, "_build", "keep.txt"), "utf8"),
        ).toBe("keep-build");
      }),
  );

  it("keeps the folder, uncommitted, over a submodule's own changes and says so (#4087)", () =>
    withRepo(async (base, repo) => {
      const tree = path.join(base, "tree");
      const sub = path.join(base, "sub");
      const as = [
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@t",
        "-c",
        "protocol.file.allow=always",
      ];
      execFileSync("git", ["init", "-q", sub]);
      writeFileSync(path.join(sub, "a"), "a");
      git(sub, "add", "a");
      git(sub, ...as, "commit", "-qm", "sub");
      git(repo, ...as, "submodule", "add", "-q", sub, "sub");
      git(repo, ...as, "commit", "-qm", "sub");
      git(repo, "worktree", "add", "-q", "-b", "room/task", tree);
      git(tree, ...as, "submodule", "update", "--init", "-q");
      writeFileSync(path.join(tree, "draft.txt"), "draft");
      writeFileSync(path.join(tree, "sub", "a"), "changed");
      const onError = vi.fn();

      expect(
        await saveWorktreeWork(
          tree,
          path.join(base, "notes"),
          "cloudroom/saved-env",
          undefined,
          undefined,
          onError,
        ),
      ).toBeNull();
      expect(onError).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          reason: "a submodule has uncommitted changes",
        }),
      );
      expect(git(tree, "status", "--porcelain")).toBe(" M sub\n?? draft.txt\n");
    }));

  it.runIf(process.platform === "linux")("keeps edits in a submodule whose path cannot be decoded", () =>
    withRepo(async (base, repo) => {
      const tree = path.join(base, "tree");
      const sub = path.join(tree, "sub");
      const as = ["-c", "user.name=t", "-c", "user.email=t@t"];
      git(repo, "worktree", "add", "-q", "-b", "room/task", tree);
      git(tree, "init", "-q", "sub");
      writeFileSync(path.join(sub, "draft"), "original");
      git(sub, "add", "draft");
      git(sub, ...as, "commit", "-qm", "base");
      writeFileSync(path.join(sub, "draft"), "edited");
      renameSync(sub, Buffer.concat([Buffer.from(sub), Buffer.from([0xe9])]));
      git(tree, "add", "-A");
      git(tree, ...as, "commit", "-qm", "add submodule");

      expect(await worktreeHasWork(tree)).toBe(true);
      expect(await saveWorktreeWork(tree, path.join(base, "notes"), "cloudroom/saved-env")).toBeNull();
    }));

  it("saves a worktree with a stash when status.showStash is on (#4087)", () =>
    withRepo(async (base, repo) => {
      const tree = path.join(base, "tree");
      git(repo, "config", "status.showStash", "true");
      git(repo, "worktree", "add", "-q", "-b", "room/task", tree);
      writeFileSync(path.join(tree, ".gitignore"), "stashed");
      git(tree, "-c", "user.name=t", "-c", "user.email=t@t", "stash", "-q");
      writeFileSync(path.join(tree, "draft.txt"), "draft");

      expect(
        await saveWorktreeWork(tree, path.join(base, "notes"), "saved"),
      ).toBe("room/task");
      expect(git(tree, "show", "room/task:draft.txt")).toBe("draft");
    }));

  it("lets saved notes win over older notes in the rebuilt folder", () =>
    withRepo(async (base, repo) => {
      const tree = path.join(base, "tree");
      const notes = path.join(base, "notes");
      git(repo, "worktree", "add", "-q", "-b", "room/task", tree);
      mkdirSync(path.join(tree, "private"));
      writeFileSync(path.join(tree, "private", "plan.md"), "newer");

      await saveWorktreeWork(tree, notes, "cloudroom/saved-env");
      git(repo, "worktree", "remove", "--force", tree);
      git(repo, "worktree", "add", "-q", tree, "room/task");
      mkdirSync(path.join(tree, "private"));
      writeFileSync(path.join(tree, "private", "plan.md"), "older");
      await restoreWorktreeWork(tree, notes);

      expect(readFileSync(path.join(tree, "private", "plan.md"), "utf8")).toBe("newer");
      expect(existsSync(notes)).toBe(false);
    }));

  it.each([
    ["a removal cut off half way", "rm"],
    ["a checkout cut off before its index", "index"],
  ])("never commits the mass deletion of %s (#1068)", (_name, damage) =>
    withRepo(async (base, repo) => {
      for (let i = 0; i < 60; i++) writeFileSync(path.join(repo, `f${i}`), "x");
      git(repo, "add", ".");
      git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "files");
      const tree = path.join(base, "tree");
      git(repo, "worktree", "add", "-q", "-b", "room/task", tree);
      writeFileSync(path.join(tree, "draft.txt"), "draft");
      expect(await saveWorktreeWork(tree, path.join(base, "notes"), "cloudroom/saved-env")).toBe("room/task");
      const saved = git(repo, "rev-parse", "room/task");
      for (let i = 0; i < 60; i++) rmSync(path.join(tree, `f${i}`));
      if (damage === "index") rmSync(git(tree, "rev-parse", "--path-format=absolute", "--git-path", "index").trim());
      writeFileSync(path.join(tree, "late.txt"), "late");

      const counts: number[] = [];
      expect(
        await saveWorktreeWork(tree, path.join(base, "notes"), "cloudroom/saved-env", (n) => counts.push(n)),
      ).toBeNull();
      expect(counts).toEqual([damage === "index" ? 62 : 60]);
      expect(git(repo, "rev-parse", "room/task")).toBe(saved);
    }));

  it.each([
    ["a detached HEAD", false],
    ["a branch another worktree holds (#2415)", true],
  ])("keeps the work of %s on the given branch", (_name, shared) =>
    withRepo(async (base, repo) => {
      const tree = path.join(base, "tree");
      const head = git(repo, "rev-parse", "HEAD");
      const held = git(repo, "branch", "--show-current").trim();
      const at = shared ? ["--force", tree, held] : ["--detach", tree];
      git(repo, "worktree", "add", "-q", ...at);
      writeFileSync(path.join(tree, "draft.txt"), "draft");

      const branch = await saveWorktreeWork(
        tree,
        path.join(base, "notes"),
        "cloudroom/saved-env",
      );

      expect(branch).toBe("cloudroom/saved-env");
      expect(git(repo, "show", `${branch}:draft.txt`)).toBe("draft");
      expect(git(tree, "branch", "--show-current").trim()).toBe(branch);
      expect(git(repo, "rev-parse", "HEAD")).toBe(head);
      expect(git(repo, "status", "--porcelain")).toBe("");
    }));

  it.skipIf(process.platform === "win32").each([
    ["before staging", "add", false],
    ["before the commit lands", "update-ref", true],
  ])(
    "never commits onto a branch the folder switched to %s (#3442)",
    (_name, step, kept) =>
      withRepo(async (base, repo) => {
        const tree = path.join(base, "tree");
        git(repo, "worktree", "add", "-q", "-b", "saved", tree);
        git(repo, "branch", "feature");
        writeFileSync(path.join(tree, "draft.txt"), "draft");
        const tip = git(repo, "rev-parse", "saved");
        // A `git` that switches the folder to `feature` right before `step`.
        const bin = path.join(base, "bin");
        mkdirSync(bin);
        const run = `PATH='${process.env.PATH}' git`;
        writeFileSync(
          path.join(bin, "git"),
          `#!/bin/sh\nfor a; do [ "$a" = ${step} ] && [ ! -e '${bin}/raced' ] && : > '${bin}/raced' && ${run} -C '${tree}' checkout -q feature; done\n${run} "$@"\n`,
        );
        chmodSync(path.join(bin, "git"), 0o755);
        const PATH = process.env.PATH;
        process.env.PATH = `${bin}${path.delimiter}${PATH}`;
        try {
          expect(
            await saveWorktreeWork(
              tree,
              path.join(base, "notes"),
              "cloudroom/saved-env",
            ),
          ).toBeNull();
        } finally {
          process.env.PATH = PATH;
        }

        expect(existsSync(path.join(bin, "raced"))).toBe(true);
        expect(git(tree, "branch", "--show-current")).toBe("feature\n");
        expect(git(repo, "rev-parse", "feature")).toBe(tip);
        // A save that landed first keeps its work on its own branch.
        expect(git(repo, "rev-parse", kept ? "saved~1" : "saved")).toBe(tip);
        if (kept) expect(git(repo, "show", "saved:draft.txt")).toBe("draft");
      }),
  );

  it("undoes a save only on its own branch (#3442)", () =>
    withRepo(async (base, repo) => {
      const tree = path.join(base, "tree");
      const notes = path.join(base, "notes");
      git(repo, "worktree", "add", "-q", "-b", "saved", tree);
      writeFileSync(path.join(tree, "draft.txt"), "draft");
      const branch = await saveWorktreeWork(tree, notes, "cloudroom/saved-env");
      const save = git(repo, "rev-parse", "saved");
      // Another checkout takes the folder, on a new branch from the save.
      git(tree, "checkout", "-q", "-b", "feature");

      await undoWorktreeSave(tree, notes, branch);

      expect(git(repo, "rev-parse", "feature")).toBe(save);
      expect(git(repo, "rev-parse", "saved")).toBe(save);
      expect(git(tree, "status", "--porcelain")).toBe("");
    }));

  it("saves a resolved merge with both parents, and undoes it (#3442)", () =>
    withRepo(async (base, repo) => {
      const tree = path.join(base, "tree");
      const notes = path.join(base, "notes");
      git(repo, "worktree", "add", "-q", "-b", "saved", tree);
      const tip = git(repo, "rev-parse", "saved");
      writeFileSync(path.join(repo, "m.txt"), "merged");
      git(repo, "add", "m.txt");
      git(
        repo,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@t",
        "commit",
        "-qm",
        "m",
      );
      const incoming = git(repo, "rev-parse", "HEAD");
      git(tree, "merge", "-q", "--no-commit", "--no-ff", incoming.trim());
      writeFileSync(path.join(tree, "draft.txt"), "draft");

      expect(await saveWorktreeWork(tree, notes, "cloudroom/saved-env")).toBe(
        "saved",
      );
      expect(git(repo, "rev-parse", "saved^1", "saved^2")).toBe(tip + incoming);
      expect(() =>
        git(tree, "rev-parse", "-q", "--verify", "MERGE_HEAD"),
      ).toThrow();

      await undoWorktreeSave(tree, notes, "saved");
      expect(git(repo, "rev-parse", "saved")).toBe(tip);
      expect(git(tree, "status", "--porcelain").split("\n").sort()).toEqual([
        "",
        "?? draft.txt",
        "?? m.txt",
      ]);
    }));

  it.each(["before the save", "while the notes are copied"])(
    "keeps a merge that conflicts %s as it is, not commits it (#5194)",
    (when) =>
    withRepo(async (base, repo) => {
      const tree = path.join(base, "tree");
      const as = ["-c", "user.name=t", "-c", "user.email=t@t"];
      git(repo, "worktree", "add", "-q", "-b", "saved", tree);
      writeFileSync(path.join(repo, "f.txt"), "theirs");
      git(repo, "add", "f.txt");
      git(repo, ...as, "commit", "-qm", "theirs");
      writeFileSync(path.join(tree, "f.txt"), "ours");
      git(tree, "add", "f.txt");
      git(tree, ...as, "commit", "-qm", "ours");
      const tip = git(repo, "rev-parse", "saved");
      const theirs = git(repo, "branch", "--show-current").trim();
      const merge = () =>
        expect(() => git(tree, ...as, "merge", "-q", theirs)).toThrow();
      writeFileSync(path.join(tree, "draft.txt"), "draft");
      mkdirSync(path.join(tree, "private"));
      writeFileSync(path.join(tree, "private", "plan.md"), "plan");
      if (when === "before the save") merge();
      else beforeCopy.run = merge;
      const onError = vi.fn();

      expect(
        await saveWorktreeWork(tree, path.join(base, "notes"), "cloudroom/x", undefined, undefined, onError),
      ).toBeNull();
      expect(onError).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ reason: "it has unresolved conflicts" }),
      );
      expect(git(repo, "rev-parse", "saved")).toBe(tip);
      expect(git(tree, "status", "--porcelain")).toBe("AA f.txt\n?? draft.txt\n");
      git(tree, "rev-parse", "-q", "--verify", "MERGE_HEAD");
    }),
  );

  it("keeps a conflicted squash merge's autostash, not drops it (#3442)", () =>
    withRepo(async (base, repo) => {
      const tree = path.join(base, "tree");
      const as = ["-c", "user.name=t", "-c", "user.email=t@t"];
      git(repo, "worktree", "add", "-q", "-b", "saved", tree);
      writeFileSync(path.join(repo, "f.txt"), "theirs");
      git(repo, "add", "f.txt");
      git(repo, ...as, "commit", "-qm", "theirs");
      const incoming = git(repo, "rev-parse", "HEAD").trim();
      writeFileSync(path.join(tree, "f.txt"), "ours");
      git(tree, "add", "f.txt");
      git(tree, ...as, "commit", "-qm", "ours");
      const tip = git(repo, "rev-parse", "saved");
      writeFileSync(path.join(tree, "draft.txt"), "draft");
      git(tree, "add", "draft.txt");
      const merge = ["-c", "merge.autoStash=true", "merge", "--squash"];
      expect(() => git(tree, ...as, ...merge, incoming)).toThrow();
      expect(existsSync(path.join(tree, "draft.txt"))).toBe(false);

      expect(
        await saveWorktreeWork(tree, path.join(base, "notes"), "cloudroom/x"),
      ).toBeNull();
      expect(git(repo, "rev-parse", "saved")).toBe(tip);
      git(tree, "rev-parse", "-q", "--verify", "MERGE_AUTOSTASH");
    }));

  // Git 2.45+ can keep refs in a reftable, where these refs aren't files.
  const reftable = spawnSync("git", ["init", "-h"]).stdout.includes(
    "--ref-format",
  );
  it.skipIf(!reftable).each([
    ["cherry-pick", "CHERRY_PICK_HEAD"],
    ["revert", "REVERT_HEAD"],
  ])(
    "finishes a resolved %s kept in a reftable, not leaves it pending (#3739)",
    (op, ref) =>
      withRepo(
        async (base, repo) => {
          const tree = path.join(base, "tree");
          const as = ["-c", "user.name=t", "-c", "user.email=t@t"];
          const commit = (folder: string, text: string) => {
            writeFileSync(path.join(folder, "f.txt"), text);
            git(folder, "add", "f.txt");
            git(folder, ...as, "commit", "-qm", text);
          };
          commit(repo, "base");
          git(repo, "worktree", "add", "-q", "-b", "saved", tree);
          commit(repo, "theirs");
          const incoming = git(repo, "rev-parse", "HEAD").trim();
          commit(tree, "ours");
          expect(() => git(tree, ...as, op, "--no-edit", incoming)).toThrow();
          writeFileSync(path.join(tree, "f.txt"), "resolved");
          git(tree, "add", "f.txt");
          git(tree, "show-ref", "--verify", "--quiet", ref);

          expect(
            await saveWorktreeWork(
              tree,
              path.join(base, "notes"),
              "cloudroom/x",
            ),
          ).toBe("saved");
          expect(() =>
            git(tree, "show-ref", "--verify", "--quiet", ref),
          ).toThrow();
        },
        ["--ref-format=reftable"],
      ),
  );

  it.each([
    ["files the cut-off removal deleted", "room/task", "old", (tree: string) => rmSync(path.join(tree, "draft.txt"))],
    ["work made after the mark", null, "old", (tree: string) => writeFileSync(path.join(tree, "late.txt"), "late")],
    ["the commit, not notes edited after the mark", "room/task", "new", (tree: string) => writeFileSync(path.join(tree, "private", "plan.md"), "new")],
  ])("on a removal retry, skips saving only %s (#1068)", (_name, expected, note, change) =>
    withRepo(async (base, repo) => {
      const tree = path.join(base, "tree");
      const notes = path.join(base, "notes");
      const marker = path.join(base, "notes.removing");
      git(repo, "worktree", "add", "-q", "-b", "room/task", tree);
      writeFileSync(path.join(tree, "draft.txt"), "draft");
      mkdirSync(path.join(tree, "private"));
      writeFileSync(path.join(tree, "private", "plan.md"), "old");
      await saveWorktreeWork(tree, notes, "cloudroom/saved-env");
      expect(await savedBeforeRemoval(tree, marker, notes)).toBeNull();
      await markRemovalStarted(tree, marker);
      change(tree);

      expect(await savedBeforeRemoval(tree, marker, notes)).toBe(expected);
      expect(readFileSync(path.join(notes, "plan.md"), "utf8")).toBe(note);
    }));
});

describe("partial clones and sparse checkouts (#2189)", () => {
  const noFetchEnv = {
    ...process.env,
    GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "none",
  };
  const gitNoFetch = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-C", cwd, ...args], {
      stdio: "pipe",
      env: noFetchEnv,
    }).toString();

  const withPartialOrigin = async (
    run: (ctx: {
      base: string;
      originUrl: string;
      oldBlob: string;
      marker: string;
      launcher: string;
    }) => Promise<void>,
  ) => {
    const base = mkdtempSync(path.join(tmpdir(), "worktree-work-partial-"));
    const origin = path.join(base, "origin");
    const marker = path.join(base, "launcher-ran");
    const launcher = path.join(base, "launcher.sh");
    try {
      execFileSync("git", ["init", "-q", "-b", "main", origin]);
      git(origin, "config", "uploadpack.allowFilter", "true");
      mkdirSync(path.join(origin, "sub"), { recursive: true });
      writeFileSync(path.join(origin, "a.txt"), "v1\n");
      writeFileSync(path.join(origin, "old.txt"), "line 1\nline 2\n");
      writeFileSync(path.join(origin, "sub", "c.txt"), "sub content\n");
      git(origin, "add", ".");
      git(
        origin,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@t",
        "commit",
        "-qm",
        "c1",
      );
      const oldBlob = git(origin, "rev-parse", "HEAD:old.txt").trim();
      writeFileSync(path.join(origin, "a.txt"), "v2\n");
      git(origin, "mv", "old.txt", "new.txt");
      writeFileSync(path.join(origin, "new.txt"), "line 1\nline 2\nline 3\n");
      git(origin, "add", ".");
      git(
        origin,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@t",
        "commit",
        "-qm",
        "c2",
      );

      writeFileSync(
        launcher,
        `#!/bin/sh\necho ran >> "${marker.replaceAll("\\", "/")}"\nexec git-upload-pack "$@"\n`,
      );
      chmodSync(launcher, 0o755);

      await run({
        base,
        originUrl: pathToFileURL(origin).href,
        oldBlob,
        marker,
        launcher,
      });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  };

  it("never lazy-fetches or parks a blobless clone with a missing HEAD blob", () =>
    withPartialOrigin(async ({ base, originUrl, marker, launcher }) => {
      const repo = path.join(base, "repo");
      const tree = path.join(base, "tree");
      const notes = path.join(base, "notes");
      execFileSync("git", [
        "clone",
        "-q",
        "--filter=blob:none",
        originUrl,
        repo,
      ]);
      git(repo, "worktree", "add", "-q", "-b", "room/task", tree);
      gitNoFetch(tree, "reset", "--soft", "HEAD~1");
      git(repo, "config", "remote.origin.uploadpack", launcher);
      const headBefore = gitNoFetch(tree, "rev-parse", "HEAD");
      const statusBefore = gitNoFetch(
        tree,
        "status",
        "--porcelain",
        "--no-renames",
      );

      expect(
        await saveWorktreeWork(tree, notes, "cloudroom/saved-env"),
      ).toBeNull();
      expect(existsSync(marker)).toBe(false);
      expect(existsSync(notes)).toBe(false);
      expect(gitNoFetch(tree, "rev-parse", "HEAD")).toBe(headBefore);
      expect(gitNoFetch(tree, "status", "--porcelain", "--no-renames")).toBe(
        statusBefore,
      );
    }));

  it("never lazy-fetches or parks a treeless clone with a missing HEAD tree", () =>
    withPartialOrigin(async ({ base, originUrl, marker, launcher }) => {
      const repo = path.join(base, "repo");
      const tree = path.join(base, "tree");
      const notes = path.join(base, "notes");
      execFileSync("git", ["clone", "-q", "--filter=tree:0", originUrl, repo]);
      git(repo, "worktree", "add", "-q", "-b", "room/task", tree);
      gitNoFetch(tree, "reset", "--soft", "HEAD~1");
      git(
        repo,
        "remote",
        "set-url",
        "origin",
        "ssh://example.invalid/repo.git",
      );
      git(repo, "config", "core.sshCommand", launcher);

      expect(
        await saveWorktreeWork(tree, notes, "cloudroom/saved-env"),
      ).toBeNull();
      expect(existsSync(marker)).toBe(false);
      expect(existsSync(notes)).toBe(false);
    }));

  it("never lazy-fetches, parks, or mutates the index of a sparse partial clone with missing blobs", () =>
    withPartialOrigin(async ({ base, originUrl, marker, launcher }) => {
      const repo = path.join(base, "repo");
      const notes = path.join(base, "notes");
      execFileSync("git", [
        "clone",
        "-q",
        "--filter=blob:none",
        "--sparse",
        originUrl,
        repo,
      ]);
      writeFileSync(path.join(repo, "new.txt"), "staged edit\n");
      gitNoFetch(repo, "add", "new.txt");
      mkdirSync(path.join(repo, "sub"), { recursive: true });
      writeFileSync(path.join(repo, "sub", "c.txt"), "outside sparse edit\n");
      git(repo, "config", "remote.origin.uploadpack", launcher);
      const statusBefore = gitNoFetch(
        repo,
        "status",
        "--porcelain",
        "--no-renames",
      );

      expect(
        await saveWorktreeWork(repo, notes, "cloudroom/saved-env"),
      ).toBeNull();
      expect(existsSync(marker)).toBe(false);
      expect(existsSync(notes)).toBe(false);
      expect(gitNoFetch(repo, "status", "--porcelain", "--no-renames")).toBe(
        statusBefore,
      );
    }));

  it("never lazy-fetches or parks when only the index references a missing blob", () =>
    withPartialOrigin(
      async ({ base, originUrl, oldBlob, marker, launcher }) => {
        const repo = path.join(base, "repo");
        const tree = path.join(base, "tree");
        const notes = path.join(base, "notes");
        execFileSync("git", [
          "clone",
          "-q",
          "--filter=blob:none",
          originUrl,
          repo,
        ]);
        git(repo, "worktree", "add", "-q", "-b", "room/task", tree);
        git(repo, "config", "core.autocrlf", "true");
        gitNoFetch(
          tree,
          "update-index",
          "--cacheinfo",
          `100644,${oldBlob},new.txt`,
        );
        git(repo, "config", "remote.origin.uploadpack", launcher);

        expect(
          await saveWorktreeWork(tree, notes, "cloudroom/saved-env"),
        ).toBeNull();
        expect(existsSync(marker)).toBe(false);
        expect(existsSync(notes)).toBe(false);
      },
    ));

  it("never lazy-fetches in savedBeforeRemoval", () =>
    withPartialOrigin(async ({ base, originUrl, marker, launcher }) => {
      const repo = path.join(base, "repo");
      const tree = path.join(base, "tree");
      const notes = path.join(base, "notes");
      const removing = path.join(base, "notes.removing");
      execFileSync("git", [
        "clone",
        "-q",
        "--filter=blob:none",
        originUrl,
        repo,
      ]);
      git(repo, "worktree", "add", "-q", "-b", "room/task", tree);
      gitNoFetch(tree, "reset", "--soft", "HEAD~1");
      const baseHead = gitNoFetch(tree, "rev-parse", "HEAD").trim();
      writeFileSync(removing, baseHead);
      git(repo, "config", "remote.origin.uploadpack", launcher);

      expect(await savedBeforeRemoval(tree, removing, notes)).toBeNull();
      expect(existsSync(marker)).toBe(false);
    }));

  it("never lazy-fetches in undoWorktreeSave or restoreWorktreeWork", () =>
    withPartialOrigin(async ({ base, originUrl, marker, launcher }) => {
      const repo = path.join(base, "repo");
      const tree = path.join(base, "tree");
      const notes = path.join(base, "notes");
      execFileSync("git", [
        "clone",
        "-q",
        "--filter=blob:none",
        originUrl,
        repo,
      ]);
      git(repo, "worktree", "add", "-q", "-b", "room/task", tree);
      gitNoFetch(tree, "reset", "--soft", "HEAD~1");
      // Simulate a saved commit sitting above a parent commit whose blob is missing locally.
      gitNoFetch(tree, "add", "-A");
      gitNoFetch(
        tree,
        "-c",
        "user.name=Cloudroom",
        "-c",
        "user.email=cloudroom@localhost",
        "commit",
        "--no-verify",
        "-qm",
        "Cloudroom: save unfinished work before removing the worktree",
      );
      git(repo, "config", "remote.origin.uploadpack", launcher);

      await expect(
        undoWorktreeSave(tree, notes, "room/task"),
      ).rejects.toThrow();
      expect(existsSync(marker)).toBe(false);
      await expect(restoreWorktreeWork(tree, notes)).rejects.toThrow();
      expect(existsSync(marker)).toBe(false);
    }));

  it("still parks and restores a healthy blobless worktree without fetching, even beside an incomplete sibling", () =>
    withPartialOrigin(
      async ({ base, originUrl, oldBlob, marker, launcher }) => {
        const repo = path.join(base, "repo");
        const broken = path.join(base, "broken");
        const healthy = path.join(base, "healthy");
        const notes = path.join(base, "notes");
        execFileSync("git", [
          "clone",
          "-q",
          "--filter=blob:none",
          originUrl,
          repo,
        ]);
        git(repo, "worktree", "add", "-q", "-b", "room/broken", broken);
        git(repo, "worktree", "add", "-q", "-b", "room/healthy", healthy);
        gitNoFetch(
          broken,
          "update-index",
          "--cacheinfo",
          `100644,${oldBlob},new.txt`,
        );
        writeFileSync(path.join(broken, "draft.txt"), "draft\n");
        writeFileSync(path.join(healthy, "new.txt"), "local edit\n");
        writeFileSync(path.join(healthy, "draft.txt"), "draft\n");
        writeFileSync(path.join(healthy, "HEAD"), "file named HEAD\n");
        git(repo, "config", "remote.origin.uploadpack", launcher);

        expect(
          await saveWorktreeWork(
            broken,
            path.join(base, "broken-notes"),
            "cloudroom/saved-broken",
          ),
        ).toBeNull();
        expect(
          await saveWorktreeWork(healthy, notes, "cloudroom/saved-healthy"),
        ).toBe("room/healthy");
        expect(existsSync(marker)).toBe(false);

        git(repo, "worktree", "remove", "--force", healthy);
        git(repo, "worktree", "add", "-q", healthy, "room/healthy");
        await restoreWorktreeWork(healthy, notes);
        expect(existsSync(marker)).toBe(false);
        expect(
          gitNoFetch(healthy, "status", "--porcelain", "--no-renames")
            .split("\n")
            .sort(),
        ).toEqual(["", " M new.txt", "?? HEAD", "?? draft.txt"]);
      },
    ));
});
