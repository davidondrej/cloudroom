import { execFileSync, spawn } from "node:child_process";
import { constants, renameSync, symlinkSync } from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  copyWithoutLinks,
  existsWithoutLinks,
  measureBytesWithoutLinks,
  openFileOrLinkWithoutLinks,
  openFileWithoutLinks,
  readWithoutLinks,
  removeWithoutLinks,
} from "../src/files-without-links.js";

// Lets a test swap a folder for a link at an exact step of a copy, as an agent racing it could.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, open: vi.fn(actual.open), rename: vi.fn(actual.rename) };
});
const actual =
  await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
// Lets a test swap a folder right before a removal's child starts, or make the child swap one mid-walk.
vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return { ...real, spawn: vi.fn(real.spawn) };
});
const actualChild =
  await vi.importActual<typeof import("node:child_process")>(
    "node:child_process",
  );

const roots: string[] = [];
const posix = process.platform !== "win32";

afterEach(async () => {
  vi.mocked(open).mockImplementation(actual.open);
  vi.mocked(rename).mockImplementation(actual.rename);
  vi.mocked(spawn).mockImplementation(actualChild.spawn);
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

/** Swaps `folder` for a link to `to`, keeping the real folder beside it. A junction on Windows needs no extra rights. */
async function swapForLink(folder: string, to: string): Promise<void> {
  await actual.rename(folder, `${folder}-real`);
  await actual.symlink(to, folder, "junction");
}

/** A checkout an agent writes, a worktree to copy into, and a folder of secrets the agent can't read. */
async function setup() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "no-links-")));
  roots.push(root);
  const [source, target, secrets] = ["source", "target", "secrets"].map(
    (name) => join(root, name),
  );
  await Promise.all([source, target, secrets].map((dir) => mkdir(dir)));
  await writeFile(join(secrets, "auth.json"), "SECRET");
  const copy = (path: string, mode: "add" | "mirror", targetPath = path) =>
    copyWithoutLinks({
      sourceRoot: source,
      sourcePath: path,
      targetRoot: target,
      targetPath,
      mode,
    });
  return { root, source, target, secrets, copy };
}

// Windows has no link checks to test (see the helper), and making links there needs extra rights.
describe.skipIf(!posix)("copyWithoutLinks", () => {
  it("copies a regular file with its mode, to the same place or another", async () => {
    const { source, target, copy } = await setup();
    await mkdir(join(source, "web"));
    await writeFile(join(source, "web", ".env"), "KEY=1\n");
    await chmod(join(source, "web", ".env"), 0o640);

    expect(await copy("web/.env", "add")).toEqual({
      copied: ["web/.env"],
      skipped: [],
    });
    expect(await readFile(join(target, "web", ".env"), "utf8")).toBe("KEY=1\n");
    if (posix)
      expect((await stat(join(target, "web", ".env"))).mode & 0o777).toBe(
        0o640,
      );
    await copy("web/.env", "mirror", "gui/web/.env");
    expect(await readFile(join(target, "gui", "web", ".env"), "utf8")).toBe(
      "KEY=1\n",
    );
    expect((await copy("../secrets/auth.json", "add")).skipped).toEqual([
      { path: "../secrets/auth.json", reason: "outside" },
    ]);
  });

  it("never copies through a folder link, a hard link or a FIFO", async () => {
    const { source, target, secrets, copy } = await setup();
    // What a folder swapped for a link mid-copy looks like when the copy opens it.
    await symlink(secrets, join(source, "leak"));
    await writeFile(join(source, "plain"), "x");
    if (posix) await link(join(secrets, "auth.json"), join(source, "hard"));
    if (posix) execFileSync("mkfifo", [join(source, "fifo")]);

    for (const mode of ["add", "mirror"] as const) {
      expect((await copy("leak/auth.json", mode)).skipped).toEqual([
        { path: "leak/auth.json", reason: "link_in_path" },
      ]);
      if (!posix) continue;
      expect((await copy("hard", mode)).skipped).toEqual([
        { path: "hard", reason: "many_names" },
      ]);
      expect((await copy("fifo", mode)).skipped).toEqual([
        { path: "fifo", reason: "not_a_file" },
      ]);
    }
    await expect(lstat(join(target, "leak"))).rejects.toThrow();
    await expect(lstat(join(target, "hard"))).rejects.toThrow();
    // "add" copies no links of its own either.
    expect((await copy("leak", "add")).skipped).toEqual([
      { path: "leak", reason: "link" },
    ]);
  });

  it("copies only from the handle it checked, when a folder is swapped for a link after the checks", async () => {
    const { source, target, secrets, copy } = await setup();
    await mkdir(join(source, "leak"));
    await writeFile(join(source, "leak", "auth.json"), "decoy");
    // The swap lands right when the copy creates its file, after every check of the source.
    vi.mocked(open).mockImplementation(async (...args) => {
      const [, flags] = args;
      if (typeof flags === "number" && flags & constants.O_CREAT)
        await swapForLink(join(source, "leak"), secrets).catch(() => {});
      return actual.open(...args);
    });

    for (const mode of ["add", "mirror"] as const) {
      await copy("leak/auth.json", mode, `${mode}/auth.json`);
      expect(await readFile(join(target, mode, "auth.json"), "utf8")).toBe(
        "decoy",
      );
      await rm(join(source, "leak"));
      await actual.rename(join(source, "leak-real"), join(source, "leak"));
    }
  });

  it("copies only the size the file had when it was checked", async () => {
    const { source, target, copy } = await setup();
    await writeFile(join(source, "log"), "start");
    vi.mocked(open).mockImplementation(async (...args) => {
      const [, flags] = args;
      if (typeof flags === "number" && flags & constants.O_CREAT)
        await actual.appendFile(join(source, "log"), " and more");
      return actual.open(...args);
    });

    await copy("log", "add");
    expect(await readFile(join(target, "log"), "utf8")).toBe("start");
  });

  it("never reads through a root swapped for a link after it was resolved", async () => {
    const { source, target, secrets, copy } = await setup();
    await writeFile(join(source, "auth.json"), "decoy");
    await swapForLink(source, secrets);

    for (const mode of ["add", "mirror"] as const)
      expect((await copy("auth.json", mode)).skipped).toEqual([
        { path: "auth.json", reason: "link_in_path" },
      ]);
    await expect(lstat(join(target, "auth.json"))).rejects.toThrow();
  });

  it("never writes through a target folder swapped for a link before its rename", async () => {
    const { source, target, root, copy } = await setup();
    const outside = join(root, "outside");
    await mkdir(outside);
    await mkdir(join(source, "dir"));
    await writeFile(join(source, "dir", "file"), "copy");
    await mkdir(join(target, "dir"));
    vi.mocked(rename).mockImplementation(async (from, to) => {
      await swapForLink(join(target, "dir"), outside).catch(() => {});
      return actual.rename(from, to);
    });

    // Linux renames inside the folder's open handle; elsewhere the rename finds no file and fails.
    await copy("dir/file", "mirror").catch(() => null);
    await expect(lstat(join(outside, "file"))).rejects.toThrow();
  });

  it("add keeps what the worktree has and never writes through a link there", async () => {
    const { source, target, secrets, copy } = await setup();
    for (const name of ["kept", "linked", "folder/file"]) {
      await mkdir(join(source, name, ".."), { recursive: true });
      await writeFile(join(source, name), "new");
    }
    await writeFile(join(target, "kept"), "old");
    await symlink(join(secrets, "auth.json"), join(target, "linked"));
    await symlink(secrets, join(target, "folder"));

    expect((await copy("kept", "add")).skipped).toEqual([
      { path: "kept", reason: "exists" },
    ]);
    expect((await copy("linked", "add")).skipped).toEqual([
      { path: "linked", reason: "exists" },
    ]);
    expect((await copy("folder/file", "add")).skipped).toEqual([
      { path: "folder/file", reason: "outside" },
    ]);
    expect(await readFile(join(target, "kept"), "utf8")).toBe("old");
    expect(await readFile(join(secrets, "auth.json"), "utf8")).toBe("SECRET");
    await expect(lstat(join(secrets, "file"))).rejects.toThrow();
  });

  it("mirror replaces files and links without writing through them, and copies links and folders", async () => {
    const { source, target, secrets, copy } = await setup();
    await writeFile(join(source, "tracked.txt"), "edited");
    await writeFile(join(source, "was-link"), "now a file");
    await symlink("../shared.env", join(source, ".env"));
    await mkdir(join(source, "nested", "deep"), { recursive: true });
    await writeFile(join(source, "nested", "deep", "a.txt"), "a");
    await writeFile(join(target, "tracked.txt"), "original");
    await symlink(join(secrets, "auth.json"), join(target, "was-link"));

    for (const path of ["tracked.txt", "was-link", ".env", "nested"])
      expect((await copy(path, "mirror")).skipped).toEqual([]);
    expect(await readFile(join(target, "tracked.txt"), "utf8")).toBe("edited");
    expect((await lstat(join(target, "was-link"))).isFile()).toBe(true);
    expect(await readFile(join(secrets, "auth.json"), "utf8")).toBe("SECRET");
    expect(await readlink(join(target, ".env"))).toBe("../shared.env");
    expect(
      await readFile(join(target, "nested", "deep", "a.txt"), "utf8"),
    ).toBe("a");
  });
});

/** A project's skills folder an agent writes, with a fake in it, and a folder with the same name outside, which must
 *  stay. */
async function removalSetup() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "no-links-")));
  roots.push(root);
  const skills = join(root, "project", "skills");
  const outside = join(root, "home");
  for (const folder of [join(skills, "fake"), join(outside, "fake")]) {
    await mkdir(join(folder, "node_modules", "dep"), { recursive: true });
    await writeFile(join(folder, "node_modules", "dep", "index.js"), "code");
  }
  await writeFile(join(outside, "fake", "keep.txt"), "mine");
  const kept = async () =>
    (await readFile(join(outside, "fake", "keep.txt"), "utf8")) === "mine" &&
    (await readFile(
      join(outside, "fake", "node_modules", "dep", "index.js"),
      "utf8",
    )) === "code";
  return { root, skills, outside, kept };
}

// Junctions need no extra rights on Windows, so this one also runs there.
describe("removeWithoutLinks", () => {
  it("removes a folder with all it holds, and a link inside it or at its name only as the link", async () => {
    const { skills, outside, kept } = await removalSetup();
    await symlink(outside, join(skills, "fake", "inside"), "junction");
    await symlink(join(outside, "fake"), join(skills, "alias"), "junction");

    expect(await removeWithoutLinks(skills, "fake")).toBe("removed");
    expect(await removeWithoutLinks(skills, "alias")).toBe("removed");
    await expect(lstat(join(skills, "fake"))).rejects.toThrow();
    await expect(lstat(join(skills, "alias"))).rejects.toThrow();
    expect(await kept()).toBe(true);
    expect(await removeWithoutLinks(skills, "../home/fake")).toBe("outside");
    expect(await removeWithoutLinks(join(skills, "gone"), "fake")).toBe(
      "missing",
    );
    expect(await kept()).toBe(true);
  });

  it("never removes through a folder on the way that is a link", async () => {
    const { root, skills, outside, kept } = await removalSetup();
    await swapForLink(skills, outside);

    expect(await removeWithoutLinks(skills, "fake")).toBe("link_in_path");
    expect(await removeWithoutLinks(join(root, "project"), "skills/fake")).toBe(
      "link_in_path",
    );
    expect(await kept()).toBe(true);
    expect(await actual.readdir(`${skills}-real`)).toEqual(["fake"]);
  });
});

describe.skipIf(!posix)("removeWithoutLinks against a racing agent", () => {
  it("stops when the folder turns into a link after its check, right before the removal starts", async () => {
    const { skills, outside, kept } = await removalSetup();
    vi.mocked(spawn).mockImplementation(((
      command: string,
      args: string[],
      options: object,
    ) => {
      renameSync(skills, `${skills}-real`);
      symlinkSync(outside, skills);
      return actualChild.spawn(command, args, options);
    }) as typeof spawn);

    expect(await removeWithoutLinks(skills, "fake")).toBe("link_in_path");
    expect(await kept()).toBe(true);
    expect(await actual.readdir(`${skills}-real`)).toEqual(["fake"]);
  });

  it("stops when a folder inside turns into a link while it is being removed", async () => {
    const { root, skills, outside, kept } = await removalSetup();
    // Runs in the child before it steps into node_modules.
    const patch = join(root, "swap-mid-walk.cjs");
    await writeFile(
      patch,
      `const fs = require("node:fs");
const chdir = process.chdir.bind(process);
process.chdir = (folder) => {
  if (folder === "node_modules") {
    fs.renameSync("node_modules", "node_modules-real");
    fs.symlinkSync(${JSON.stringify(join(outside, "fake", "node_modules"))}, "node_modules");
  }
  return chdir(folder);
};
`,
    );
    vi.mocked(spawn).mockImplementation(((
      command: string,
      args: string[],
      options: object,
    ) =>
      actualChild.spawn(
        command,
        ["--require", patch, ...args],
        options,
      )) as typeof spawn);

    expect(await removeWithoutLinks(skills, "fake")).toBe("link_in_path");
    expect(await kept()).toBe(true);
  });
});

describe.skipIf(!posix)("readWithoutLinks and existsWithoutLinks", () => {
  it("read only a regular file with no link on the way, up to the cap, and never wait on a FIFO", async () => {
    const { source, secrets } = await setup();
    await writeFile(join(source, "SKILL.md"), "0123456789");
    await symlink(join(secrets, "auth.json"), join(source, "linked"));
    await symlink(secrets, join(source, "leak"));
    execFileSync("mkfifo", [join(source, "fifo")]);

    expect((await readWithoutLinks(source, "SKILL.md", 4))?.toString()).toBe(
      "0123",
    );
    expect((await readWithoutLinks(source, "SKILL.md", 99))?.toString()).toBe(
      "0123456789",
    );
    for (const path of [
      "linked",
      "leak/auth.json",
      "fifo",
      "missing",
      "../secrets/auth.json",
    ])
      expect(await readWithoutLinks(source, path, 99)).toBeNull();
    for (const path of ["SKILL.md", "linked", "fifo"])
      expect(await existsWithoutLinks(source, path)).toBe(true);
    for (const path of ["leak/auth.json", "missing", "../secrets/auth.json"])
      expect(await existsWithoutLinks(source, path)).toBe(false);
  });

  it("measureBytesWithoutLinks sums sizes without following symlinks and stops above maxBytes", async () => {
    const { source, secrets } = await setup();
    await mkdir(join(source, "dir", "sub"), { recursive: true });
    await writeFile(join(source, "dir", "a.txt"), "12345");
    await writeFile(join(source, "dir", "sub", "b.txt"), "67890");
    await symlink(secrets, join(source, "dir", "link"));
    await symlink(secrets, join(source, "escape"));

    const measured = await measureBytesWithoutLinks(source, "dir", 1024);
    expect(measured.kind).toBe("size");
    if (measured.kind === "size") {
      expect(measured.bytes).toBeGreaterThanOrEqual(10);
      expect(measured.bytes).toBeLessThan(1024);
    }
    expect(await measureBytesWithoutLinks(source, "dir", 9)).toEqual({
      kind: "too_big",
    });
    expect(
      await measureBytesWithoutLinks(source, "escape/auth.json", 1024),
    ).toEqual({ kind: "link_in_path" });
    expect(
      await measureBytesWithoutLinks(source, "../secrets/auth.json", 1024),
    ).toEqual({ kind: "outside" });
  });
});

describe.skipIf(!posix)("openFileWithoutLinks", () => {
  /** What a read of `relative` gets: the file's text, or why it was not opened. */
  async function opened(root: string, relative: string) {
    const result = await openFileWithoutLinks(root, relative);
    if (!("handle" in result)) return result.skipped;
    try {
      return (await result.handle.readFile()).toString();
    } finally {
      await result.handle.close();
    }
  }

  it("opens only a regular file with one name and no link on the way, and never waits on a FIFO", async () => {
    const { source, secrets } = await setup();
    await mkdir(join(source, "sub"));
    await writeFile(join(source, "sub", "page.html"), "page");
    await symlink(join(secrets, "auth.json"), join(source, "linked"));
    await symlink(secrets, join(source, "leak"));
    await link(join(secrets, "auth.json"), join(source, "hard"));
    execFileSync("mkfifo", [join(source, "fifo")]);

    expect(await opened(source, "sub/page.html")).toBe("page");
    expect(await opened(source, "linked")).toBe("link");
    expect(await opened(source, "leak/auth.json")).toBe("link_in_path");
    expect(await opened(source, "hard")).toBe("many_names");
    expect(await opened(source, "fifo")).toBe("not_a_file");
    expect(await opened(source, "sub")).toBe("folder");
    expect(await opened(source, "missing")).toBe("missing");
    expect(await opened(source, "../secrets/auth.json")).toBe("outside");
    // The root itself must be a real path: a link anywhere in it is refused too.
    await symlink(source, join(source, "..", "alias"));
    expect(await opened(join(source, "..", "alias"), "sub/page.html")).toBe(
      "link_in_path",
    );
  });

  it("never opens through a folder swapped for a link right before the open", async () => {
    const { source, secrets } = await setup();
    await mkdir(join(source, "leak"));
    await writeFile(join(source, "leak", "auth.json"), "decoy");
    // The swap lands after every check a caller made by path, right when the file is opened.
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      await swapForLink(join(source, "leak"), secrets);
      return actual.open(...args);
    });

    expect(await opened(source, "leak/auth.json")).toBe("link_in_path");
  });

  it("gives a link's own text for an archive only when no folder on its way is a link", async () => {
    const { source, secrets } = await setup();
    await mkdir(join(source, "docs"));
    await writeFile(join(source, "docs", "guide.md"), "guide");
    await symlink("docs/guide.md", join(source, "latest.md"));
    await symlink(join(secrets, "auth.json"), join(source, "docs", "out"));
    await symlink(secrets, join(source, "leak"));
    await symlink("auth.json", join(secrets, "alias"));
    const entry = async (relative: string) => {
      const result = await openFileOrLinkWithoutLinks(source, relative);
      if (!("handle" in result)) return result;
      try {
        return (await result.handle.readFile()).toString();
      } finally {
        await result.handle.close();
      }
    };

    expect(await entry("docs/guide.md")).toBe("guide");
    expect(await entry("latest.md")).toEqual({ link: "docs/guide.md" });
    expect(await entry("docs/out")).toEqual({
      link: join(secrets, "auth.json"),
    });
    // A link through a linked folder is never read, nor is a file there.
    expect(await entry("leak/alias")).toEqual({ skipped: "link_in_path" });
    expect(await entry("leak/auth.json")).toEqual({ skipped: "link_in_path" });
    expect(await entry("docs")).toEqual({ skipped: "folder" });
    // openFileWithoutLinks still only opens files.
    expect(await opened(source, "latest.md")).toBe("link");
  });
});
