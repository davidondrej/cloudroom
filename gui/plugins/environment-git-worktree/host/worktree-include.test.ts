import { execFileSync } from "node:child_process";
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { copyWorktreeIncludeFiles } from "./worktree-include.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

it.each([
  ["NUL", Buffer.from("a/\0\n")],
  ["oversized", `a/${"x".repeat(140_000)}\n`],
  ["parent-directory", "../a\n"],
])(
  "reads %s patterns without unsafe Git arguments",
  async (_name, contents) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "include-")));
    roots.push(root);
    const sourcePath = join(root, "repo");
    const targetPath = join(root, "worktree");
    await Promise.all([sourcePath, targetPath].map((dir) => mkdir(dir)));
    execFileSync("git", ["init", "-q"], { cwd: sourcePath });
    await writeFile(join(sourcePath, ".worktreeinclude"), contents);

    await expect(
      copyWorktreeIncludeFiles({ sourcePath, targetPath }),
    ).resolves.toEqual({
      ran: true,
      copied: [],
      skipped: [],
    });
  },
);

// An agent can write the checkout but not read Cloudroom's data folder. A hard link there must not carry a hidden
// file into the worktree, which the agent can read (docs/scopes/security.md).
it.skipIf(process.platform === "win32")(
  "copies included files, but never a hard link or through a FIFO",
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "include-")));
    roots.push(root);
    const [sourcePath, targetPath, data] = ["repo", "worktree", "data"].map(
      (name) => join(root, name),
    );
    await Promise.all(
      [join(sourcePath, "leak"), targetPath, data].map((dir) =>
        mkdir(dir, { recursive: true }),
      ),
    );
    execFileSync("git", ["init", "-q"], { cwd: sourcePath });
    await writeFile(join(sourcePath, ".worktreeinclude"), ".env\nleak/\n");
    await writeFile(join(sourcePath, ".env"), "KEY=1\n");
    await writeFile(join(data, "auth.json"), "SECRET");
    await link(join(data, "auth.json"), join(sourcePath, "leak", "auth.json"));

    const result = await copyWorktreeIncludeFiles({ sourcePath, targetPath });
    expect(result.copied).toEqual([".env"]);
    expect(result.skipped).toEqual([
      "leak/auth.json: has more than one name (a hard link)",
    ]);
    expect(await readFile(join(targetPath, ".env"), "utf8")).toBe("KEY=1\n");
    await expect(
      readFile(join(targetPath, "leak", "auth.json")),
    ).rejects.toThrow();

    await rm(join(sourcePath, ".worktreeinclude"));
    execFileSync("mkfifo", [join(sourcePath, ".worktreeinclude")]);
    await expect(
      copyWorktreeIncludeFiles({ sourcePath, targetPath }),
    ).rejects.toThrow("not a regular file");
  },
);
