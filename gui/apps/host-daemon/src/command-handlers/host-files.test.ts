import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { coreWith } from "@cloudroom/host-workspace";
import {
  CommandDispatchError,
  type CommandOf,
  isExpectedCommandDispatchError,
} from "../command-dispatch-support.js";
import {
  browseHostDirectory,
  isWindowsNetworkPath,
  normalizeWindowsDrivePath,
  readHostFile as legacyReadHostFile,
} from "./host-files.js";
import {
  readHostFile,
  readHostFileMetadata,
  readHostRelativeFile,
  resolveHostRealFolder,
} from "./files.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function runGit(
  args: readonly string[],
  options: { cwd: string },
): Promise<string> {
  const result = await execFileAsync("git", [...args], { cwd: options.cwd });
  return result.stdout;
}

async function initRepo(): Promise<string> {
  const repoPath = await makeTempDir("bb-host-files-test-");
  await runGit(["init", "-b", "main"], { cwd: repoPath });
  await runGit(["config", "user.name", "BB Tests"], { cwd: repoPath });
  await runGit(["config", "user.email", "bb@example.com"], { cwd: repoPath });
  return repoPath;
}

async function mountSubstDrive(target: string): Promise<string> {
  for (const letter of "ZYXWVUTSRQPONMLKJIHGFED") {
    const drive = `${letter}:\\`;
    const inUse = await fs.stat(drive).then(
      () => true,
      () => false,
    );
    if (inUse) continue;
    await execFileAsync("subst", [`${letter}:`, target]);
    return drive;
  }
  throw new Error("No free drive letter for subst");
}

async function captureReadHostFileError(
  command: CommandOf<"host.read_file">,
  read: typeof readHostFile = readHostFile,
): Promise<unknown> {
  try {
    await read(command);
  } catch (error) {
    return error;
  }

  throw new Error("Expected readHostFile to fail");
}

async function captureReadHostRelativeFileError(
  command: CommandOf<"host.read_file_relative">,
): Promise<unknown> {
  try {
    await readHostRelativeFile(command);
  } catch (error) {
    return error;
  }

  throw new Error("Expected readHostRelativeFile to fail");
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("readHostFile (no ref — disk read)", () => {
  it("reads explicit file contents from disk without a rootPath", async () => {
    const repoPath = await initRepo();
    const filePath = path.join(repoPath, "host-notes.md");
    await fs.writeFile(filePath, "host notes", "utf8");

    const result = await readHostFile({
      type: "host.read_file",
      path: filePath,
    });

    expect(result.path).toBe(filePath);
    expect(result.content).toBe("host notes");
    expect(result.contentEncoding).toBe("utf8");
    expect(result.sizeBytes).toBe(10);
  });

  it("reads file contents from disk", async () => {
    const repoPath = await initRepo();
    const filePath = path.join(repoPath, "hello.txt");
    await fs.writeFile(filePath, "hello world", "utf8");

    const result = await readHostFile({
      type: "host.read_file",
      path: filePath,
      rootPath: repoPath,
    });

    expect(result.content).toBe("hello world");
    expect(result.contentEncoding).toBe("utf8");
    expect(result.sizeBytes).toBe(11);
  });

  it("omits unchanged file content from conditional reads", async () => {
    const repoPath = await initRepo();
    const filePath = path.join(repoPath, "large.png");
    const contents = Buffer.alloc(1024, "a");
    const sha256 = createHash("sha256").update(contents).digest("hex");
    await fs.writeFile(filePath, contents);

    const result = await readHostFile({
      type: "host.read_file",
      path: filePath,
      rootPath: repoPath,
      ifNoneMatch: { kind: "sha256", values: [sha256] },
    });

    expect(result).toMatchObject({
      path: filePath,
      sha256,
      sizeBytes: contents.byteLength,
      notModified: true,
    });
    expect("content" in result).toBe(false);

    const changed = await readHostFile({
      type: "host.read_file",
      path: filePath,
      rootPath: repoPath,
      ifNoneMatch: { kind: "sha256", values: ["0".repeat(64)] },
    });
    expect("content" in changed ? changed.content : undefined).toBe(
      contents.toString("base64"),
    );
  });

  it("rejects relative paths", async () => {
    await expect(
      readHostFile({
        type: "host.read_file",
        path: "relative/file.txt",
        rootPath: "/tmp",
      }),
    ).rejects.toBeInstanceOf(CommandDispatchError);
  });

  it("marks missing targets under an existing root as expected", async () => {
    const repoPath = await initRepo();
    const missingPath = path.join(repoPath, "notes.md");
    const thrown = await captureReadHostFileError({
      type: "host.read_file",
      path: missingPath,
      rootPath: repoPath,
    });

    expect(thrown).toBeInstanceOf(CommandDispatchError);
    expect(thrown).toMatchObject({
      code: "ENOENT",
      message: `Path does not exist: ${missingPath}`,
      name: "ExpectedCommandDispatchError",
    });
    expect(isExpectedCommandDispatchError(thrown)).toBe(true);
  });

  it("marks missing rootless targets as expected", async () => {
    const repoPath = await initRepo();
    const missingPath = path.join(repoPath, "HOST-NOTES.md");
    const thrown = await captureReadHostFileError({
      type: "host.read_file",
      path: missingPath,
    });

    expect(thrown).toMatchObject({
      code: "ENOENT",
      message: `Path does not exist: ${missingPath}`,
      name: "ExpectedCommandDispatchError",
    });
    expect(isExpectedCommandDispatchError(thrown)).toBe(true);
  });

  it("marks missing roots as expected", async () => {
    const parentPath = await makeTempDir("bb-host-files-missing-root-");
    const rootPath = path.join(parentPath, "missing-root");
    const missingPath = path.join(rootPath, "notes.md");
    const thrown = await captureReadHostFileError({
      type: "host.read_file",
      path: missingPath,
      rootPath,
    });

    expect(thrown).toMatchObject({
      code: "ENOENT",
      message: `Path does not exist: ${missingPath}`,
      name: "ExpectedCommandDispatchError",
    });
    expect(isExpectedCommandDispatchError(thrown)).toBe(true);
  });

  it.each([
    [
      "darwin",
      "EPERM",
      "permission_denied",
      "macOS blocked Cloudroom from reading this folder. Quit and reopen Cloudroom; if it keeps happening, check Cloudroom's access in System Settings > Privacy & Security.",
    ],
    ["linux", "EPERM", "permission_denied", "EPERM: denied"],
    ["darwin", "EACCES", "permission_denied", "EACCES: denied"],
    ["darwin", "EIO", "EIO", "EIO: denied"],
  ])(
    "maps a %s %s read failure to %s (#1127)",
    async (platform, code, expectedCode, expectedMessage) => {
      const dir = await makeTempDir("bb-host-files-denied-");
      const platformDescriptor = Object.getOwnPropertyDescriptor(
        process,
        "platform",
      )!;
      Object.defineProperty(process, "platform", {
        ...platformDescriptor,
        value: platform,
      });
      const statSpy = vi
        .spyOn(fs, "stat")
        .mockRejectedValue(
          Object.assign(new Error(`${code}: denied`), { code }),
        );
      try {
        // Mocks Node's fs, so it checks the TypeScript fallback; Core maps the same errors in core/src/fs.rs.
        const thrown = await captureReadHostFileError({
          type: "host.read_file",
          path: path.join(dir, "notes.md"),
        }, legacyReadHostFile);
        expect(thrown).toMatchObject({
          code: expectedCode,
          message: expectedMessage,
        });
      } finally {
        statSpy.mockRestore();
        Object.defineProperty(process, "platform", platformDescriptor);
      }
    },
  );

  it("marks missing relative read roots as expected", async () => {
    const parentPath = await makeTempDir("bb-host-files-relative-root-");
    const rootPath = path.join(parentPath, "STATUS");
    const thrown = await captureReadHostRelativeFileError({
      type: "host.read_file_relative",
      rootPath,
      path: "index.html",
      dotfiles: "deny",
    });

    expect(thrown).toMatchObject({
      code: "ENOENT",
      message: "Path does not exist: index.html",
      name: "ExpectedCommandDispatchError",
    });
    expect(isExpectedCommandDispatchError(thrown)).toBe(true);
  });

  it.each([
    ["directory", "Path is a directory, not a file"],
    ["FIFO", "Path is a FIFO, not a file"],
  ])("rejects a rootless %s path before reading", async (kind, message) => {
    if (kind === "FIFO" && process.platform === "win32") return;
    const repoPath = await initRepo();
    const target = kind === "FIFO" ? path.join(repoPath, "pipe") : repoPath;
    if (kind === "FIFO") await execFileAsync("mkfifo", [target]);

    await expect(
      readHostFile({ type: "host.read_file", path: target }),
    ).rejects.toMatchObject({ code: "invalid_path", message });
  });
});

// A file preview lease reads a folder an agent can write, outside every sandbox (docs/scopes/security.md).
describe.skipIf(process.platform === "win32")("readHostFile with a pinned root", () => {
  const readers: [string, typeof readHostFile][] = [["TypeScript", legacyReadHostFile]];
  // `readHostFile` reads through Core only where one with `fs_no_links` is built (`cargo build` in core/).
  if (coreWith("fs_no_links") !== null) readers.push(["Core", readHostFile]);
  it.each(readers)("opens only one named file with no link in its path (%s)", async (_reader, read) => {
    const base = await fs.realpath(await makeTempDir("bb-host-files-pinned-"));
    const real = path.join(base, "real");
    const root = path.join(real, "proj");
    await fs.mkdir(path.join(root, "sub"), { recursive: true });
    await fs.writeFile(path.join(root, "page.html"), "page");
    await fs.writeFile(path.join(root, "sub", "inner.html"), "inner");
    await fs.symlink(path.join("sub", "inner.html"), path.join(root, "link.html"));
    await fs.writeFile(path.join(base, "auth.json"), "SECRET");
    await fs.link(path.join(base, "auth.json"), path.join(root, "hard.html"));
    await fs.symlink(real, path.join(base, "alias"));
    const readIn = (name: string) =>
      read({ type: "host.read_file", path: path.join(root, name), rootPath: root, pinnedRoot: true });

    await expect(
      resolveHostRealFolder({ type: "host.real_folder", path: path.join(base, "alias", "proj") }),
    ).resolves.toEqual({ path: root });
    await expect(readIn("page.html")).resolves.toMatchObject({ content: "page" });
    await expect(readIn("link.html")).resolves.toMatchObject({ content: "inner" });
    await expect(readIn("hard.html")).rejects.toMatchObject({
      code: "invalid_path",
      message: expect.stringContaining("more than one name"),
    });

    // An agent swaps a folder above the pinned root for a link to another folder.
    await fs.rename(real, path.join(base, "real-old"));
    await fs.mkdir(path.join(base, "other", "proj"), { recursive: true });
    await fs.writeFile(path.join(base, "other", "proj", "page.html"), "SECRET");
    await fs.symlink(path.join(base, "other"), real);
    await expect(readIn("page.html")).rejects.toMatchObject({
      code: "invalid_path",
      message: expect.stringContaining("changed"),
    });
  });

  it("never reads through an older Core, which reads by path", async () => {
    const dir = await fs.realpath(await makeTempDir("bb-host-files-old-core-"));
    const oldCore = path.join(dir, "cloudroom");
    await fs.writeFile(
      oldCore,
      `#!/bin/sh\n[ "$1" = --features ] && echo fs && exit 0\necho '{"content":"old Core"}'\n`,
      { mode: 0o755 },
    );
    const filePath = path.join(dir, "notes.txt");
    await fs.writeFile(filePath, "fixed reader");
    vi.stubEnv("CLOUDROOM_HELPER_BINARY", oldCore);
    try {
      await expect(
        readHostFile({ type: "host.read_file", path: filePath, rootPath: dir, pinnedRoot: true }),
      ).resolves.toMatchObject({ content: "fixed reader" });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

it.each([
  ["win32", "/C:/Users/A B/x.png", "C:/Users/A B/x.png"],
  ["win32", "/c:\\Users\\x.png", "c:\\Users\\x.png"],
  ["win32", "/c/Users/x.png", "/c/Users/x.png"],
  ["win32", "C:/Users/x.png", "C:/Users/x.png"],
  ["darwin", "/C:/Users/x.png", "/C:/Users/x.png"],
] as const)("normalizeWindowsDrivePath on %s: %s", (platform, input, output) => {
  expect(normalizeWindowsDrivePath(input, platform)).toBe(output);
});

it.each([
  ["win32", "/\\attacker.example\\share\\x.png", true],
  ["win32", "\\\\attacker.example\\share\\x.png", true],
  ["win32", "\\\\?\\UNC\\attacker.example\\share\\x.png", true],
  ["win32", "C:\\Users\\x.png", false],
  ["win32", "/C:/Users/x.png", false],
  ["darwin", "/\\attacker.example\\share\\x.png", false],
] as const)("isWindowsNetworkPath on %s: %s", (platform, input, refused) => {
  expect(isWindowsNetworkPath(input, platform)).toBe(refused);
});

describe("readHostFileMetadata", () => {
  it("returns host-side file metadata without reading contents", async () => {
    const repoPath = await initRepo();
    const filePath = path.join(repoPath, "large-preferences.md");
    await fs.writeFile(filePath, Buffer.alloc(25 * 1024 * 1024 + 1));

    const result = await readHostFileMetadata({
      type: "host.file_metadata",
      path: filePath,
      rootPath: repoPath,
    });

    expect(result.path).toBe(filePath);
    expect(result.sizeBytes).toBe(25 * 1024 * 1024 + 1);
    expect(result.modifiedAtMs).toBeGreaterThan(0);
  });

  it("uses the same containment checks as disk reads", async () => {
    const repoPath = await initRepo();
    const outsidePath = path.join(repoPath, "..", "outside-metadata.txt");
    const symlinkPath = path.join(repoPath, "outside-link");
    await fs.writeFile(outsidePath, "outside");
    await fs.symlink(outsidePath, symlinkPath);

    await expect(
      readHostFileMetadata({
        type: "host.file_metadata",
        path: symlinkPath,
        rootPath: repoPath,
      }),
    ).rejects.toMatchObject({
      code: "invalid_path",
      message: expect.stringContaining("escapes read root"),
    });
  });
});

describe("browseHostDirectory", () => {
  it("lists immediate children sorted directories-first, hiding noise", async () => {
    const root = await makeTempDir("bb-browse-");
    await fs.mkdir(path.join(root, "beta"));
    await fs.mkdir(path.join(root, "alpha"));
    await fs.mkdir(path.join(root, ".hidden"));
    await fs.mkdir(path.join(root, "node_modules"));
    await fs.writeFile(path.join(root, "readme.md"), "hi", "utf8");
    await fs.writeFile(path.join(root, "alpha", "deep.txt"), "x", "utf8");
    await fs.symlink(path.join(root, "alpha"), path.join(root, "link"));

    const realRoot = await fs.realpath(root);
    const result = await browseHostDirectory({
      type: "host.browse_directory",
      path: root,
    });

    expect(result.directory).toBe(realRoot);
    expect(result.parent).toBe(path.dirname(realRoot));
    // Folders also say when they were last used, for the picker's ranking.
    const folder = (name: string) => ({
      kind: "directory",
      name,
      path: path.join(realRoot, name),
      activityAt: expect.any(Number),
    });
    expect(result.entries).toEqual([
      folder("alpha"),
      folder("beta"),
      // A symlink may point into a privacy-protected folder, so it isn't probed.
      { kind: "directory", name: "link", path: path.join(realRoot, "link") },
      {
        kind: "file",
        name: "readme.md",
        path: path.join(realRoot, "readme.md"),
      },
    ]);
  });

  it.runIf(process.platform === "win32")(
    "lists every mounted drive and stays on the drive the user picked",
    async () => {
      const target = await makeTempDir("bb-browse-drive-");
      const drive = await mountSubstDrive(target);
      try {
        await fs.writeFile(path.join(target, "on-drive.txt"), "x", "utf8");
        const systemDrive = `${process.env.SystemDrive ?? "C:"}\\`;

        const result = await browseHostDirectory({
          type: "host.browse_directory",
          path: drive,
        });

        expect(result.directory).toBe(drive);
        expect(result.parent).toBeNull();
        expect(result.entries.map((entry) => entry.path)).toEqual([
          `${drive}on-drive.txt`,
        ]);
        expect(result.roots).toEqual(
          expect.arrayContaining([systemDrive, drive]),
        );
      } finally {
        await execFileAsync("subst", [drive.slice(0, 2), "/D"]);
      }
    },
  );

  it("defaults to the host home directory when no path is given", async () => {
    const result = await browseHostDirectory({
      type: "host.browse_directory",
    });

    expect(result.directory).toBe(await fs.realpath(os.homedir()));
  });

  it("rejects a relative path", async () => {
    await expect(
      browseHostDirectory({
        type: "host.browse_directory",
        path: "relative/dir",
      }),
    ).rejects.toBeInstanceOf(CommandDispatchError);
  });

  it("rejects a path that is not a directory", async () => {
    const root = await makeTempDir("bb-browse-file-");
    const filePath = path.join(root, "file.txt");
    await fs.writeFile(filePath, "x", "utf8");

    await expect(
      browseHostDirectory({
        type: "host.browse_directory",
        path: filePath,
      }),
    ).rejects.toMatchObject({
      code: "invalid_path",
      message: expect.stringContaining("is not a directory"),
    });
  });
});

describe("readHostFile (with ref — git history read)", () => {
  it("rejects ref reads without rootPath", async () => {
    const repoPath = await initRepo();

    await expect(
      readHostFile({
        type: "host.read_file",
        path: path.join(repoPath, "tracked.txt"),
        ref: "HEAD",
      }),
    ).rejects.toMatchObject({
      code: "invalid_path",
      message: "rootPath is required when ref is set",
    });
  });

  it("reads file contents at a specific ref", async () => {
    const repoPath = await initRepo();
    const filePath = path.join(repoPath, "tracked.txt");
    await fs.writeFile(filePath, "version 1\n", "utf8");
    await runGit(["add", "tracked.txt"], { cwd: repoPath });
    await runGit(["commit", "-m", "v1"], { cwd: repoPath });

    await fs.writeFile(filePath, "version 2\n", "utf8");

    const result = await readHostFile({
      type: "host.read_file",
      path: filePath,
      rootPath: repoPath,
      ref: "HEAD",
    });

    expect(result.content).toBe("version 1\n");
    expect(result.contentEncoding).toBe("utf8");
    expect(result.sizeBytes).toBe(10);
  });

  it("returns empty content when the file does not exist at the ref", async () => {
    const repoPath = await initRepo();
    await fs.writeFile(path.join(repoPath, "seed.txt"), "seed\n", "utf8");
    await runGit(["add", "seed.txt"], { cwd: repoPath });
    await runGit(["commit", "-m", "seed"], { cwd: repoPath });

    const result = await readHostFile({
      type: "host.read_file",
      path: path.join(repoPath, "missing.txt"),
      rootPath: repoPath,
      ref: "HEAD",
    });

    expect(result.content).toBe("");
    expect(result.sizeBytes).toBe(0);
  });

  it("rejects unsafe refs (path traversal)", async () => {
    const repoPath = await initRepo();
    await fs.writeFile(path.join(repoPath, "f.txt"), "x", "utf8");
    await runGit(["add", "."], { cwd: repoPath });
    await runGit(["commit", "-m", "init"], { cwd: repoPath });

    await expect(
      readHostFile({
        type: "host.read_file",
        path: path.join(repoPath, "f.txt"),
        rootPath: repoPath,
        ref: "HEAD/../foo",
      }),
    ).rejects.toBeInstanceOf(CommandDispatchError);
  });

  it("rejects refs with leading dash", async () => {
    const repoPath = await initRepo();
    await expect(
      readHostFile({
        type: "host.read_file",
        path: path.join(repoPath, "f.txt"),
        rootPath: repoPath,
        ref: "-rf",
      }),
    ).rejects.toBeInstanceOf(CommandDispatchError);
  });

  it("rejects paths outside rootPath", async () => {
    const repoPath = await initRepo();
    await fs.writeFile(path.join(repoPath, "seed.txt"), "x", "utf8");
    await runGit(["add", "."], { cwd: repoPath });
    await runGit(["commit", "-m", "init"], { cwd: repoPath });

    await expect(
      readHostFile({
        type: "host.read_file",
        path: "/etc/passwd",
        rootPath: repoPath,
        ref: "HEAD",
      }),
    ).rejects.toBeInstanceOf(CommandDispatchError);
  });

  it("reads at a commit SHA other than HEAD", async () => {
    const repoPath = await initRepo();
    const filePath = path.join(repoPath, "tracked.txt");
    await fs.writeFile(filePath, "first\n", "utf8");
    await runGit(["add", "."], { cwd: repoPath });
    await runGit(["commit", "-m", "first"], { cwd: repoPath });
    const firstSha = (
      await runGit(["rev-parse", "HEAD"], { cwd: repoPath })
    ).trim();

    await fs.writeFile(filePath, "second\n", "utf8");
    await runGit(["commit", "-am", "second"], { cwd: repoPath });

    const result = await readHostFile({
      type: "host.read_file",
      path: filePath,
      rootPath: repoPath,
      ref: firstSha,
    });

    expect(result.content).toBe("first\n");
  });
});
