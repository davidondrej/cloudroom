import { execFileSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { privateDataPaths } from "@cloudroom/process-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { worktreeNotesDir } from "../../src/services/environments/engine-state.js";
import {
  markRemovalStarted,
  ownIgnoredDir,
  restoreWorktreeWork,
  saveWorktreeWork,
  savedBeforeRemoval,
} from "../../src/services/environments/worktree-work.js";

const hooks = vi.hoisted(() => ({
  onLstat: undefined as ((target: string) => void) | undefined,
  onReaddir: undefined as ((target: string) => void) | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const lstat: typeof actual.lstat = (async (
    target: Parameters<typeof actual.lstat>[0],
    options?: Parameters<typeof actual.lstat>[1],
  ) => {
    const result = await actual.lstat(target, options as never);
    hooks.onLstat?.(String(target));
    return result;
  }) as typeof actual.lstat;
  const readdir: typeof actual.readdir = (async (
    target: Parameters<typeof actual.readdir>[0],
    options?: Parameters<typeof actual.readdir>[1],
  ) => {
    const result = await actual.readdir(target, options as never);
    let resolved = String(target);
    if (resolved.startsWith("/proc/self/fd/")) {
      try {
        resolved = await actual.readlink(resolved);
      } catch {
        // Keep original path if fd closed.
      }
    }
    hooks.onReaddir?.(resolved);
    return result;
  }) as typeof actual.readdir;
  return { ...actual, lstat, readdir };
});

const posix = process.platform !== "win32";
const roots: string[] = [];

afterEach(() => {
  hooks.onLstat = undefined;
  hooks.onReaddir = undefined;
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe" }).toString();

function setupWorktree() {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "worktree-notes-sec-")));
  roots.push(base);
  const repo = path.join(base, "repo");
  const tree = path.join(base, "tree");
  const dataDir = path.join(base, "data");
  const secrets = path.join(base, "secrets");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(secrets, { recursive: true });
  writeFileSync(path.join(secrets, "auth.json"), "TOP_SECRET_TOKEN");

  execFileSync("git", ["init", "-q", repo]);
  writeFileSync(path.join(repo, ".gitignore"), "private/\n.env\nleak/\n");
  git(repo, "add", ".");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base");
  git(repo, "worktree", "add", "-q", "-b", "room/task", tree);
  return { base, repo, tree, dataDir, secrets };
}

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));
}

describe("worktree-notes sandbox isolation (#5666)", () => {
  it("keeps parked private notes and ignored files under a private 0o700 worktree-notes folder on privateDataPaths", async () => {
    const { tree, dataDir } = setupWorktree();
    mkdirSync(path.join(tree, "private"));
    writeFileSync(path.join(tree, "private", "plan.md"), "PRIVATE_NOTE_SECRET");
    writeFileSync(path.join(tree, ".env"), "API_KEY=SUPER_SECRET");

    const notesDir = worktreeNotesDir(
      { config: { dataDir } as never },
      "env_secret_1",
    );
    expect(
      await saveWorktreeWork(
        tree,
        notesDir,
        "cloudroom/saved-env",
        undefined,
        () => undefined,
      ),
    ).toBe("room/task");

    const notesRoot = path.join(dataDir, "worktree-notes");
    if (posix) {
      expect(statSync(notesRoot).mode & 0o777).toBe(0o700);
    }

    const written = filesUnder(notesRoot);
    expect(written.length).toBeGreaterThanOrEqual(2);
    const denied = privateDataPaths(dataDir);
    const readable = written.filter(
      (file) =>
        !denied.some((d) => file === d || file.startsWith(d + path.sep)),
    );
    expect(readable).toEqual([]);

    if (posix) {
      const outside = path.join(path.dirname(dataDir), "outside");
      mkdirSync(outside, { recursive: true });
      rmSync(notesRoot, { recursive: true, force: true });
      symlinkSync(outside, notesRoot);
      expect(() =>
        worktreeNotesDir({ config: { dataDir } as never }, "env_secret_2"),
      ).toThrow();
    }
  });

  it.skipIf(!posix)(
    "refuses to copy hard-linked files during saveWorktreeWork and savedBeforeRemoval",
    async () => {
      const { tree, dataDir, secrets } = setupWorktree();
      const notesDir = path.join(dataDir, "worktree-notes", "env_hard");
      const marker = `${notesDir}.removing`;

      // Hard link inside ignored `.env`.
      linkSync(path.join(secrets, "auth.json"), path.join(tree, ".env"));
      expect(
        await saveWorktreeWork(
          tree,
          notesDir,
          "cloudroom/saved-env",
          undefined,
          () => undefined,
        ),
      ).toBeNull();
      expect(existsSync(path.join(ownIgnoredDir(notesDir), ".env"))).toBe(false);
      rmSync(path.join(tree, ".env"));

      // Save cleanly once, start removal, then plant a hard link inside `private/`.
      expect(
        await saveWorktreeWork(
          tree,
          notesDir,
          "cloudroom/saved-env",
          undefined,
          () => undefined,
        ),
      ).toBe("room/task");
      await markRemovalStarted(tree, marker);
      mkdirSync(path.join(tree, "private"));
      linkSync(
        path.join(secrets, "auth.json"),
        path.join(tree, "private", "auth.json"),
      );

      expect(await savedBeforeRemoval(tree, marker, notesDir)).toBeNull();
      expect(existsSync(path.join(notesDir, "auth.json"))).toBe(false);
    },
  );

  it.skipIf(!posix)(
    "never leaks files through a parent folder swapped for a symlink mid-backup",
    async () => {
      const { tree, dataDir, secrets } = setupWorktree();
      const notesDir = path.join(dataDir, "worktree-notes", "env_race_backup");
      const subDir = path.join(tree, "private", "sub");
      const decoy = path.join(subDir, "auth.json");
      mkdirSync(subDir, { recursive: true });
      writeFileSync(decoy, "decoy");

      let swapped = false;
      const swap = () => {
        if (swapped) return;
        swapped = true;
        renameSync(subDir, `${subDir}-real`);
        symlinkSync(secrets, subDir);
      };
      // Hits main's COPY.filter lstat(source) before fs.cp opens the file.
      hooks.onLstat = (target) => {
        if (target === decoy) swap();
      };
      // Hits copyWithoutLinks after listing `private/sub` and before opening its child.
      hooks.onReaddir = (target) => {
        if (target === subDir) swap();
      };

      const saved = await saveWorktreeWork(tree, notesDir, "cloudroom/saved-env");
      expect(swapped).toBe(true);
      const copied = path.join(notesDir, "sub", "auth.json");
      if (existsSync(copied)) {
        expect(readFileSync(copied, "utf8")).not.toContain("TOP_SECRET_TOKEN");
      }
      expect(saved).toBeNull();
    },
  );

  it.skipIf(!posix)(
    "never deletes or overwrites outside the worktree when a target folder is swapped for a symlink mid-restore",
    async () => {
      const { base, repo, tree, dataDir } = setupWorktree();
      const notesDir = path.join(dataDir, "worktree-notes", "env_race_restore");
      const outside = path.join(base, "outside");
      const victimDir = path.join(outside, "victim");
      mkdirSync(victimDir, { recursive: true });
      writeFileSync(path.join(victimDir, "keep.txt"), "KEEP_ME");

      // Save a worktree with a regular file `private/victim`.
      mkdirSync(path.join(tree, "private"));
      writeFileSync(path.join(tree, "private", "victim"), "OVERWRITTEN");
      expect(
        await saveWorktreeWork(tree, notesDir, "cloudroom/saved-env"),
      ).toBe("room/task");

      // Rebuild the worktree with an existing `private/` directory.
      git(repo, "worktree", "remove", "--force", tree);
      git(repo, "worktree", "add", "-q", tree, "room/task");
      const targetPrivate = path.join(tree, "private");
      mkdirSync(targetPrivate, { recursive: true });

      let swapped = false;
      hooks.onReaddir = (target) => {
        if (!swapped && target === notesDir) {
          swapped = true;
          renameSync(targetPrivate, `${targetPrivate}-real`);
          symlinkSync(outside, targetPrivate);
        }
      };

      let restoreErr: unknown;
      try {
        await restoreWorktreeWork(tree, notesDir);
      } catch (err) {
        restoreErr = err;
      }
      expect(swapped).toBe(true);
      expect(lstatSync(victimDir).isDirectory()).toBe(true);
      expect(readFileSync(path.join(victimDir, "keep.txt"), "utf8")).toBe(
        "KEEP_ME",
      );
      expect(restoreErr).toBeInstanceOf(Error);
    },
  );

  it.skipIf(!posix)(
    "never traverses outside the worktree when an ignored folder is swapped for a symlink during ownIgnoredFiles sizing",
    async () => {
      const { base, tree, dataDir } = setupWorktree();
      const notesDir = path.join(dataDir, "worktree-notes", "env_race_size");
      const hugeOutside = path.join(base, "huge-outside");
      mkdirSync(hugeOutside, { recursive: true });
      writeFileSync(path.join(hugeOutside, "sentinel.txt"), "outside");

      const leakDir = path.join(tree, "leak");
      const subDir = path.join(leakDir, "sub");
      mkdirSync(subDir, { recursive: true });
      writeFileSync(path.join(subDir, "small.txt"), "small");

      let swapped = false;
      let listedOutside = false;
      hooks.onLstat = (target) => {
        if (!swapped && (target === subDir || target.endsWith("/sub"))) {
          swapped = true;
          renameSync(subDir, `${subDir}-real`);
          symlinkSync(hugeOutside, subDir);
        }
      };
      hooks.onReaddir = (target) => {
        if (target === hugeOutside || target === subDir) {
          listedOutside = true;
        }
      };

      const saved = await saveWorktreeWork(
        tree,
        notesDir,
        "cloudroom/saved-env",
        undefined,
        () => undefined,
      );
      expect(swapped).toBe(true);
      expect(listedOutside).toBe(false);
      expect(saved).toBeNull();
    },
  );

  it.skipIf(!posix)(
    "replaces conflicting files/directories safely on restore without following symlinks inside them",
    async () => {
      const { base, repo, tree, dataDir } = setupWorktree();
      const notesDir = path.join(dataDir, "worktree-notes", "env_conflict_restore");
      const outside = path.join(base, "outside-keep");
      mkdirSync(outside, { recursive: true });
      writeFileSync(path.join(outside, "keep.txt"), "KEEP_ME");

      // Save a file `private/as-file` and a folder `private/as-dir/note.md`.
      mkdirSync(path.join(tree, "private", "as-dir"), { recursive: true });
      writeFileSync(path.join(tree, "private", "as-file"), "saved-file");
      writeFileSync(path.join(tree, "private", "as-dir", "note.md"), "saved-dir");
      expect(
        await saveWorktreeWork(tree, notesDir, "cloudroom/saved-env"),
      ).toBe("room/task");

      // Rebuild with opposite types in place, including a symlink to `outside` inside the conflicting directory.
      git(repo, "worktree", "remove", "--force", tree);
      git(repo, "worktree", "add", "-q", tree, "room/task");
      mkdirSync(path.join(tree, "private", "as-file"), { recursive: true });
      symlinkSync(outside, path.join(tree, "private", "as-file", "escape"));
      writeFileSync(path.join(tree, "private", "as-dir"), "rebuilt-file");

      await restoreWorktreeWork(tree, notesDir);

      expect(readFileSync(path.join(tree, "private", "as-file"), "utf8")).toBe(
        "saved-file",
      );
      expect(
        readFileSync(path.join(tree, "private", "as-dir", "note.md"), "utf8"),
      ).toBe("saved-dir");
      expect(readFileSync(path.join(outside, "keep.txt"), "utf8")).toBe(
        "KEEP_ME",
      );
      expect(existsSync(notesDir)).toBe(false);
    },
  );
});
