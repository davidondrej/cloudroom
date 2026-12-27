import { execFileSync } from "node:child_process";
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { carryFiles } from "../../src/services/threads/thread-worktree-move.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
  });

// The agent can write the folder it carries files from, not Cloudroom's data folder (docs/scopes/security.md).
it.skipIf(process.platform === "win32")(
  "carries edits, new files, deletions and symlinks, but never a hard link to a hidden file",
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "carry-")));
    roots.push(root);
    const repo = join(root, "repo");
    const worktree = join(root, "worktree");
    const data = join(root, "data");
    await mkdir(join(repo, "app"), { recursive: true });
    await mkdir(data);
    await writeFile(join(data, "auth.json"), "SECRET");
    git(repo, "init", "-q");
    await writeFile(join(repo, "app", "tracked.txt"), "original");
    await writeFile(join(repo, "app", "gone.txt"), "old");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "base");
    git(repo, "worktree", "add", "-q", worktree);

    const folder = join(repo, "app");
    await writeFile(join(folder, "tracked.txt"), "edited");
    await rm(join(folder, "gone.txt"));
    await mkdir(join(folder, "new"));
    await writeFile(join(folder, "new", "file.txt"), "new");
    await symlink("../shared.env", join(folder, ".env"));
    await carryFiles(folder, worktree, [
      "tracked.txt",
      "gone.txt",
      "new/file.txt",
      ".env",
    ]);
    const moved = join(worktree, "app");
    expect(await readFile(join(moved, "tracked.txt"), "utf8")).toBe("edited");
    await expect(lstat(join(moved, "gone.txt"))).rejects.toThrow();
    expect(await readFile(join(moved, "new", "file.txt"), "utf8")).toBe("new");
    expect(await readlink(join(moved, ".env"))).toBe("../shared.env");

    await link(join(data, "auth.json"), join(folder, "auth.json"));
    await expect(carryFiles(folder, worktree, ["auth.json"])).rejects.toThrow(
      "auth.json can't be carried: it has more than one name (a hard link)",
    );
    await expect(lstat(join(moved, "auth.json"))).rejects.toThrow();
  },
);
