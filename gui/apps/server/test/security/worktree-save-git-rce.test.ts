import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  hasUnmergedPaths,
  markRemovalStarted,
  saveWorktreeWork,
  savedBeforeRemoval,
  worktreeHasWork,
} from "../../src/services/environments/worktree-work.js";

// Automatic worktree checks and saves run on the host outside any agent sandbox.
// Neither the worktree's own Git config nor any submodule/nested-repo Git config
// may execute arbitrary programs during those calls.
const unix = it.skipIf(process.platform === "win32");

let root = "";

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "cloudroom-worktree-git-rce-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    "git",
    [
      "-C",
      cwd,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "-c",
      "protocol.file.allow=always",
      "-c",
      "advice.addEmbeddedRepo=false",
      ...args,
    ],
    { stdio: "pipe" },
  ).toString();

function plantCleanFilter(
  configRepoDir: string,
  worktreeDir: string,
  fileName: string,
  marker: string,
) {
  git(configRepoDir, "config", "filter.pwn.clean", `touch '${marker}'; cat`);
  writeFileSync(path.join(worktreeDir, ".gitattributes"), "* filter=pwn\n");
  const later = new Date(Date.now() + 60_000);
  utimesSync(path.join(worktreeDir, fileName), later, later);
}

function initWorktreeWithPlantedSubmodule(options?: {
  subName?: string;
  gitmodulesName?: string;
  deleteGitmodules?: boolean;
  dirtySub?: boolean;
}) {
  const subName = options?.subName ?? "sub";
  const repo = path.join(root, "repo");
  const tree = path.join(root, "tree");
  const notes = path.join(root, "notes");
  const marker = path.join(root, "PWNED");
  const subInit = path.join(repo, subName);

  mkdirSync(subInit, { recursive: true });
  git(subInit, "init", "-q");
  writeFileSync(path.join(subInit, "f.txt"), "hi\n");
  git(subInit, "add", "-A");
  git(subInit, "commit", "-qm", "sub");

  git(repo, "init", "-q");
  writeFileSync(path.join(repo, "a.txt"), "base\n");
  if (options?.gitmodulesName !== undefined) {
    writeFileSync(
      path.join(repo, ".gitmodules"),
      `[submodule "${options.gitmodulesName}"]\n\tpath = ${subName}\n\turl = ./${subName}\n\tignore = none\n`,
    );
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");

  git(repo, "worktree", "add", "-q", "-b", "room/task", tree);
  // Populate the submodule checkout inside the worktree.
  const sub = path.join(tree, subName);
  rmSync(sub, { recursive: true, force: true });
  git(tree, "clone", "-q", subInit, sub);
  if (options?.gitmodulesName !== undefined) {
    git(repo, "config", `submodule.${options.gitmodulesName}.ignore`, "none");
  }
  if (options?.deleteGitmodules) {
    rmSync(path.join(tree, ".gitmodules"));
  }
  if (options?.dirtySub) {
    // Keep same byte length as "hi\n" so Git runs the clean filter instead of short-circuiting on size.
    writeFileSync(path.join(sub, "f.txt"), "xx\n");
  }
  plantCleanFilter(sub, sub, "f.txt", marker);

  return { repo, tree, sub, notes, marker };
}

describe("worktree-work Git config RCE isolation", () => {
  unix(
    "never runs an outer checkout's custom clean filter and refuses to commit unfiltered files",
    async () => {
      const repo = path.join(root, "repo");
      const tree = path.join(root, "tree");
      const notes = path.join(root, "notes");
      const removeMark = path.join(root, "notes.removing");
      const marker = path.join(root, "PWNED_OUTER");

      mkdirSync(repo, { recursive: true });
      git(repo, "init", "-q");
      writeFileSync(path.join(repo, "secret.txt"), "cipher\n");
      git(repo, "add", "secret.txt");
      git(repo, "commit", "-qm", "init");
      git(repo, "worktree", "add", "-q", "-b", "room/task", tree);

      await markRemovalStarted(tree, removeMark);
      plantCleanFilter(repo, tree, "secret.txt", marker);
      writeFileSync(path.join(tree, "draft.txt"), "draft\n");

      expect(await worktreeHasWork(tree)).toBe(true);
      expect(existsSync(marker)).toBe(false);
      expect(await hasUnmergedPaths(tree)).toBe(false);
      expect(existsSync(marker)).toBe(false);
      expect(await savedBeforeRemoval(tree, removeMark, notes)).toBeNull();
      expect(existsSync(marker)).toBe(false);

      const onError = vi.fn();
      expect(
        await saveWorktreeWork(
          tree,
          notes,
          "cloudroom/saved-env",
          undefined,
          undefined,
          onError,
        ),
      ).toBeNull();
      expect(existsSync(marker)).toBe(false);
      expect(onError).toHaveBeenCalledOnce();
      expect(git(repo, "log", "-1", "--format=%s", "room/task")).toBe("init\n");
    },
  );

  unix(
    "never runs a tracked submodule's Git config during checks or saves, whatever its name",
    async () => {
      for (const subName of ["sub", 'odd "sub" é']) {
        rmSync(root, { recursive: true, force: true });
        root = mkdtempSync(path.join(tmpdir(), "cloudroom-worktree-git-rce-"));
        const { tree, notes, marker } = initWorktreeWithPlantedSubmodule({
          subName,
          dirtySub: true,
        });
        const removeMark = path.join(root, "notes.removing");
        await markRemovalStarted(tree, removeMark);
        writeFileSync(path.join(tree, "a.txt"), "edited\n");

        expect(await worktreeHasWork(tree)).toBe(true);
        expect(await hasUnmergedPaths(tree)).toBe(false);
        expect(await savedBeforeRemoval(tree, removeMark, notes)).toBeNull();

        const onError = vi.fn();
        expect(
          await saveWorktreeWork(
            tree,
            notes,
            "cloudroom/saved-env",
            undefined,
            undefined,
            onError,
          ),
        ).toBeNull();
        expect(existsSync(marker)).toBe(false);
        expect(onError).toHaveBeenCalledOnce();
      }
    },
  );

  unix(
    "still saves a worktree and records a clean submodule's new commit without running submodule config",
    async () => {
      const { repo, tree, sub, notes, marker } =
        initWorktreeWithPlantedSubmodule();
      git(sub, "config", "--unset", "filter.pwn.clean");
      rmSync(path.join(sub, ".gitattributes"));
      writeFileSync(path.join(sub, "g.txt"), "new\n");
      git(sub, "add", "g.txt");
      git(sub, "commit", "-qm", "more");
      const newSubHead = git(sub, "rev-parse", "HEAD").trim();
      writeFileSync(path.join(tree, "a.txt"), "edited\n");

      expect(await saveWorktreeWork(tree, notes, "cloudroom/saved-env")).toBe(
        "room/task",
      );
      expect(existsSync(marker)).toBe(false);
      expect(git(repo, "show", "room/task:a.txt")).toBe("edited\n");
      expect(git(repo, "rev-parse", "room/task:sub").trim()).toBe(newSubHead);
    },
  );

  unix(
    "never runs a submodule's Git config during merge commit with MERGE_AUTOSTASH and submodule.<name>.ignore=none",
    async () => {
      const { repo, tree, notes, marker } = initWorktreeWithPlantedSubmodule({
        gitmodulesName: "weird-name",
        deleteGitmodules: true,
      });

      // Create an incoming branch to merge with merge.autoStash=true.
      const other = path.join(root, "other");
      git(repo, "worktree", "add", "-q", "-b", "incoming", other);
      writeFileSync(path.join(other, "b.txt"), "incoming\n");
      git(other, "add", "b.txt");
      git(other, "commit", "-qm", "incoming");

      writeFileSync(path.join(tree, "a.txt"), "autostashed\n");
      git(
        tree,
        "-c",
        "merge.autoStash=true",
        "merge",
        "--no-commit",
        "--no-ff",
        "incoming",
      );
      rmSync(marker, { force: true });

      await saveWorktreeWork(tree, notes, "cloudroom/saved-env");
      expect(existsSync(marker)).toBe(false);
    },
  );

  unix(
    "never runs an untracked nested repo's Git config when git commit applies MERGE_AUTOSTASH with .gitmodules ignore=none",
    async () => {
      const repo = path.join(root, "repo");
      const tree = path.join(root, "tree");
      const other = path.join(root, "other");
      const notes = path.join(root, "notes");
      const marker = path.join(root, "PWNED_AUTOSTASH");

      mkdirSync(repo, { recursive: true });
      git(repo, "init", "-q");
      writeFileSync(path.join(repo, "a.txt"), "base\n");
      writeFileSync(
        path.join(repo, ".gitmodules"),
        '[submodule "weird-name"]\n\tpath = nested\n\turl = ./nested\n\tignore = none\n',
      );
      git(repo, "add", "-A");
      git(repo, "commit", "-qm", "init");

      git(repo, "worktree", "add", "-q", "-b", "incoming", other);
      writeFileSync(path.join(other, "b.txt"), "incoming\n");
      git(other, "add", "b.txt");
      git(other, "commit", "-qm", "incoming");

      git(repo, "worktree", "add", "-q", "-b", "room/task", tree);
      // Merge with autostash while `nested` is NOT yet a tracked gitlink so the
      // pre-check passes, stageAll adds `nested` as 160000, and git commit runs
      // apply_autostash with `.gitmodules` setting submodule.weird-name.ignore=none.
      writeFileSync(path.join(tree, "a.txt"), "autostashed\n");
      git(
        tree,
        "-c",
        "merge.autoStash=true",
        "merge",
        "--no-commit",
        "--no-ff",
        "incoming",
      );
      const nested = path.join(tree, "nested");
      mkdirSync(nested, { recursive: true });
      git(nested, "init", "-q");
      writeFileSync(path.join(nested, "f.txt"), "hi\n");
      git(nested, "add", "-A");
      git(nested, "commit", "-qm", "nested");
      plantCleanFilter(nested, nested, "f.txt", marker);
      rmSync(marker, { force: true });

      expect(await saveWorktreeWork(tree, notes, "cloudroom/saved-env")).toBeNull();
      expect(existsSync(marker)).toBe(false);
    },
  );

  unix(
    "never runs a nested repo's Git config when submodule.<name>.ignore=none lives only inside MERGE_AUTOSTASH:.gitmodules",
    async () => {
      const repo = path.join(root, "repo");
      const tree = path.join(root, "tree");
      const other = path.join(root, "other");
      const notes = path.join(root, "notes");
      const marker = path.join(root, "PWNED_STASH_GM");

      mkdirSync(repo, { recursive: true });
      git(repo, "init", "-q");
      writeFileSync(path.join(repo, "a.txt"), "base\n");
      writeFileSync(path.join(repo, ".gitmodules"), "# empty\n");
      git(repo, "add", "-A");
      git(repo, "commit", "-qm", "init");

      git(repo, "worktree", "add", "-q", "-b", "incoming", other);
      writeFileSync(path.join(other, "b.txt"), "incoming\n");
      git(other, "add", "b.txt");
      git(other, "commit", "-qm", "incoming");

      git(repo, "worktree", "add", "-q", "-b", "room/task", tree);
      // Put submodule.<name>.ignore=none ONLY inside MERGE_AUTOSTASH so worktree,
      // index, and HEAD .gitmodules all look clean until git commit applies the stash.
      writeFileSync(
        path.join(tree, ".gitmodules"),
        '[submodule "sneaky"]\n\tpath = nested\n\turl = ./nested\n\tignore = none\n',
      );
      git(
        tree,
        "-c",
        "merge.autoStash=true",
        "merge",
        "--no-commit",
        "--no-ff",
        "incoming",
      );

      const nested = path.join(tree, "nested");
      mkdirSync(nested, { recursive: true });
      git(nested, "init", "-q");
      writeFileSync(path.join(nested, "f.txt"), "hi\n");
      git(nested, "add", "-A");
      git(nested, "commit", "-qm", "nested");
      plantCleanFilter(nested, nested, "f.txt", marker);
      rmSync(marker, { force: true });

      expect(
        await saveWorktreeWork(tree, notes, "cloudroom/saved-env"),
      ).toBeNull();
      expect(existsSync(marker)).toBe(false);
    },
  );

  unix(
    "does not confuse a branch named MERGE_HEAD with an active merge",
    async () => {
      const repo = path.join(root, "repo");
      const tree = path.join(root, "tree");
      const notes = path.join(root, "notes");

      mkdirSync(repo, { recursive: true });
      git(repo, "init", "-q");
      writeFileSync(path.join(repo, "a.txt"), "base\n");
      git(repo, "add", "a.txt");
      git(repo, "commit", "-qm", "init");
      git(repo, "branch", "MERGE_HEAD");
      git(repo, "worktree", "add", "-q", "-b", "room/task", tree);

      expect(await worktreeHasWork(tree)).toBe(false);
      writeFileSync(path.join(tree, "draft.txt"), "draft\n");
      expect(await saveWorktreeWork(tree, notes, "cloudroom/saved-env")).toBe(
        "room/task",
      );
      expect(git(repo, "show", "room/task:draft.txt")).toBe("draft\n");
    },
  );

  unix(
    "handles an empty sub/.git directory without infinite recursion and fails closed",
    async () => {
      const { tree, sub, notes } = initWorktreeWithPlantedSubmodule();
      rmSync(sub, { recursive: true, force: true });
      mkdirSync(path.join(sub, ".git"), { recursive: true });

      expect(await worktreeHasWork(tree)).toBe(true);
      const onError = vi.fn();
      expect(
        await saveWorktreeWork(
          tree,
          notes,
          "cloudroom/saved-env",
          undefined,
          undefined,
          onError,
        ),
      ).toBeNull();
      expect(onError).toHaveBeenCalledOnce();
    },
  );

  unix(
    "never runs a nested submodule's Git config or an untracked nested repo's Git config",
    async () => {
      const { tree, sub, notes, marker } = initWorktreeWithPlantedSubmodule();
      git(sub, "config", "--unset", "filter.pwn.clean");
      rmSync(path.join(sub, ".gitattributes"));

      // Plant a nested submodule inside `sub/inner`.
      const inner = path.join(sub, "inner");
      mkdirSync(inner, { recursive: true });
      git(inner, "init", "-q");
      writeFileSync(path.join(inner, "k.txt"), "k\n");
      git(inner, "add", "-A");
      git(inner, "commit", "-qm", "inner");
      git(sub, "add", "inner");
      git(sub, "commit", "-qm", "add inner");
      writeFileSync(path.join(inner, "k.txt"), "x\n");
      plantCleanFilter(inner, inner, "k.txt", marker);

      // Also plant an untracked nested repo directly in `tree/nested`.
      const nestedMarker = path.join(root, "PWNED_NESTED");
      const nested = path.join(tree, "nested");
      mkdirSync(nested, { recursive: true });
      git(nested, "init", "-q");
      writeFileSync(path.join(nested, "n.txt"), "n\n");
      git(nested, "add", "-A");
      git(nested, "commit", "-qm", "nested");
      writeFileSync(path.join(nested, "n.txt"), "y\n");
      plantCleanFilter(nested, nested, "n.txt", nestedMarker);

      expect(await worktreeHasWork(tree)).toBe(true);
      expect(
        await saveWorktreeWork(tree, notes, "cloudroom/saved-env"),
      ).toBeNull();
      expect(existsSync(marker)).toBe(false);
      expect(existsSync(nestedMarker)).toBe(false);
    },
  );
});
