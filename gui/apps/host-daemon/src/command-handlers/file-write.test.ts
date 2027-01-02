import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { coreWith } from "@cloudroom/host-workspace";
import {
  CommandDispatchError,
  type CommandOf,
  isExpectedCommandDispatchError,
} from "../command-dispatch-support.js";
import { writeHostFile as legacyWriteHostFile } from "./file-write.js";
import { readHostFile, writeHostFile } from "./files.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function writeCommand(
  overrides: Partial<CommandOf<"host.write_file">> &
    Pick<CommandOf<"host.write_file">, "path">,
): CommandOf<"host.write_file"> {
  return {
    type: "host.write_file",
    content: "hello",
    contentEncoding: "utf8",
    createParents: false,
    ...overrides,
  };
}

async function captureWriteError(
  command: CommandOf<"host.write_file">,
): Promise<unknown> {
  try {
    await writeHostFile(command);
  } catch (error) {
    return error;
  }
  throw new Error("Expected writeHostFile to fail");
}

describe("writeHostFile", () => {
  it("writes a new file unconditionally and returns its hash", async () => {
    const dir = await makeTempDir("bb-file-write-");
    const target = path.join(dir, "note.md");

    const result = await writeHostFile(
      writeCommand({ path: target, content: "# Hello" }),
    );

    expect(result).toEqual({
      outcome: "written",
      sha256: sha256("# Hello"),
      sizeBytes: 7,
    });
    await expect(fs.readFile(target, "utf8")).resolves.toBe("# Hello");
  });

  it("overwrites an existing file when the expected hash matches", async () => {
    const dir = await makeTempDir("bb-file-write-");
    const target = path.join(dir, "note.md");
    await fs.writeFile(target, "old");

    const result = await writeHostFile(
      writeCommand({
        path: target,
        content: "new",
        expectedSha256: sha256("old"),
      }),
    );

    expect(result).toEqual({
      outcome: "written",
      sha256: sha256("new"),
      sizeBytes: 3,
    });
    await expect(fs.readFile(target, "utf8")).resolves.toBe("new");
  });

  it("allows only one concurrent write for the same expected hash", async () => {
    const dir = await makeTempDir("bb-file-write-");
    const target = path.join(dir, "note.md");
    await fs.writeFile(target, "old");
    const expectedSha256 = sha256("old");

    const results = await Promise.all([
      writeHostFile(
        writeCommand({
          path: target,
          content: "first",
          expectedSha256,
        }),
      ),
      writeHostFile(
        writeCommand({
          path: target,
          content: "second",
          expectedSha256,
        }),
      ),
    ]);

    expect(
      results.filter((result) => result.outcome === "written"),
    ).toHaveLength(1);
    expect(
      results.filter((result) => result.outcome === "conflict"),
    ).toHaveLength(1);
    await expect(fs.readFile(target, "utf8")).resolves.toMatch(/first|second/);
  });

  it("returns a conflict with the current hash when the expected hash is stale", async () => {
    const dir = await makeTempDir("bb-file-write-");
    const target = path.join(dir, "note.md");
    await fs.writeFile(target, "current");

    const result = await writeHostFile(
      writeCommand({
        path: target,
        content: "mine",
        expectedSha256: sha256("stale"),
      }),
    );

    expect(result).toEqual({
      outcome: "conflict",
      currentSha256: sha256("current"),
    });
    await expect(fs.readFile(target, "utf8")).resolves.toBe("current");
  });

  it("returns a null-hash conflict when the expected file is missing", async () => {
    const dir = await makeTempDir("bb-file-write-");

    const result = await writeHostFile(
      writeCommand({
        path: path.join(dir, "gone.md"),
        expectedSha256: sha256("anything"),
      }),
    );

    expect(result).toEqual({ outcome: "conflict", currentSha256: null });
  });

  it("treats expectedSha256 null as create-only", async () => {
    const dir = await makeTempDir("bb-file-write-");
    const target = path.join(dir, "note.md");

    const created = await writeHostFile(
      writeCommand({ path: target, expectedSha256: null }),
    );
    expect(created).toMatchObject({ outcome: "written" });

    const conflicted = await writeHostFile(
      writeCommand({ path: target, expectedSha256: null }),
    );
    expect(conflicted).toEqual({
      outcome: "conflict",
      currentSha256: sha256("hello"),
    });
  });

  it("decodes base64 content", async () => {
    const dir = await makeTempDir("bb-file-write-");
    const target = path.join(dir, "logo.bin");

    const result = await writeHostFile(
      writeCommand({
        path: target,
        content: Buffer.from([0, 1, 2, 255]).toString("base64"),
        contentEncoding: "base64",
      }),
    );

    expect(result).toMatchObject({ outcome: "written", sizeBytes: 4 });
    expect(Uint8Array.from(await fs.readFile(target))).toEqual(
      Uint8Array.from([0, 1, 2, 255]),
    );
  });

  it("fails with ENOENT when the parent is missing and createParents is false", async () => {
    const dir = await makeTempDir("bb-file-write-");

    const error = await captureWriteError(
      writeCommand({ path: path.join(dir, "nested", "note.md") }),
    );

    expect(isExpectedCommandDispatchError(error)).toBe(true);
    expect((error as CommandDispatchError).code).toBe("ENOENT");
  });

  it("creates missing parents when createParents is true", async () => {
    const dir = await makeTempDir("bb-file-write-");
    const target = path.join(dir, "a", "b", "note.md");

    const result = await writeHostFile(
      writeCommand({ path: target, createParents: true }),
    );

    expect(result).toMatchObject({ outcome: "written" });
    await expect(fs.readFile(target, "utf8")).resolves.toBe("hello");
  });

  it("rejects writes that escape the declared root via symlinks", async () => {
    const rootDir = await makeTempDir("bb-file-write-root-");
    const outsideDir = await makeTempDir("bb-file-write-outside-");
    await fs.symlink(outsideDir, path.join(rootDir, "link"), "dir");

    const error = await captureWriteError(
      writeCommand({
        path: path.join(rootDir, "link", "escape.md"),
        rootPath: rootDir,
      }),
    );

    expect(error).toBeInstanceOf(CommandDispatchError);
    expect((error as CommandDispatchError).code).toBe("invalid_path");
    await expect(
      fs.readFile(path.join(outsideDir, "escape.md"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects writes through a dangling symlink under the declared root", async () => {
    const rootDir = await makeTempDir("bb-file-write-root-");
    const outsideDir = await makeTempDir("bb-file-write-outside-");
    for (const [link, target, write] of [
      ["file-link", "new.md", "file-link"],
      ["dir-link", "new-dir", "dir-link/new.md"],
    ] as const) {
      await fs.symlink(path.join(outsideDir, target), path.join(rootDir, link));
      const error = await captureWriteError(
        writeCommand({
          path: path.join(rootDir, write),
          rootPath: rootDir,
          createParents: true,
        }),
      );
      expect((error as CommandDispatchError).code).toBe("invalid_path");
    }
    await expect(fs.readdir(outsideDir)).resolves.toEqual([]);
  });

  it("rejects lexical escapes from the declared root", async () => {
    const rootDir = await makeTempDir("bb-file-write-root-");
    const outsideDir = await makeTempDir("bb-file-write-outside-");

    const error = await captureWriteError(
      writeCommand({
        path: path.join(outsideDir, "escape.md"),
        rootPath: rootDir,
      }),
    );

    expect(error).toBeInstanceOf(CommandDispatchError);
    expect((error as CommandDispatchError).code).toBe("invalid_path");
  });

  it("allows contained writes under the declared root", async () => {
    const rootDir = await makeTempDir("bb-file-write-root-");

    const result = await writeHostFile(
      writeCommand({
        path: path.join(rootDir, "notes", "note.md"),
        rootPath: rootDir,
        createParents: true,
      }),
    );

    expect(result).toMatchObject({ outcome: "written" });
  });

  it("uses mode for creation without chmodding an existing file", async () => {
    const dir = await makeTempDir("bb-file-write-mode-");
    const created = path.join(dir, "created.env");
    await writeHostFile(writeCommand({ path: created, mode: 0o600 }));
    expect((await fs.stat(created)).mode & 0o777).toBe(0o600);

    const existing = path.join(dir, "existing.env");
    await fs.writeFile(existing, "old", { mode: 0o644 });
    await fs.chmod(existing, 0o644);
    await writeHostFile(writeCommand({ path: existing, mode: 0o600 }));
    expect((await fs.stat(existing)).mode & 0o777).toBe(0o644);
  });

  it("rejects directory targets", async () => {
    const dir = await makeTempDir("bb-file-write-");

    const error = await captureWriteError(writeCommand({ path: dir }));

    expect(error).toBeInstanceOf(CommandDispatchError);
    expect((error as CommandDispatchError).code).toBe("invalid_path");
  });

  it("rejects relative paths", async () => {
    const error = await captureWriteError(
      writeCommand({ path: "relative/note.md" }),
    );

    expect(error).toBeInstanceOf(CommandDispatchError);
    expect((error as CommandDispatchError).code).toBe("invalid_path");
  });

  it("round-trips with readHostFile for compare-and-swap saves", async () => {
    const dir = await makeTempDir("bb-file-write-");
    const target = path.join(dir, "note.md");
    await fs.writeFile(target, "v1");

    const read = await readHostFile({ type: "host.read_file", path: target });
    const result = await writeHostFile(
      writeCommand({
        path: target,
        content: "v2",
        expectedSha256: read.sha256,
      }),
    );

    expect(result).toMatchObject({ outcome: "written" });
    const reread = await readHostFile({ type: "host.read_file", path: target });
    expect(reread.content).toBe("v2");
    expect(reread.sha256).toBe(sha256("v2"));
  });
});

// An overwrite save with a root never writes through a hard link to a file elsewhere (docs/scopes/security.md).
describe.skipIf(process.platform === "win32")(
  "overwrite saves with a root",
  () => {
    const writers: [string, typeof writeHostFile][] = [
      ["TypeScript", legacyWriteHostFile],
    ];
    // `writeHostFile` writes through Core only where one is built (`cargo build` in core/).
    if (coreWith("fs") !== null) writers.push(["Core", writeHostFile]);
    it.each(writers)(
      "replace the file, keeping its mode, and save in place only in a read-only folder (%s)",
      async (_writer, write) => {
        const base = await fs.realpath(
          await makeTempDir("bb-file-write-hard-"),
        );
        const root = path.join(base, "proj");
        await fs.mkdir(root);
        await fs.writeFile(path.join(base, "outside.txt"), "keep");
        await fs.link(
          path.join(base, "outside.txt"),
          path.join(root, "hard.txt"),
        );
        await fs.chmod(path.join(root, "hard.txt"), 0o640);
        await fs.writeFile(path.join(root, "plain.txt"), "old");
        await fs.writeFile(path.join(root, "locked.txt"), "old", {
          mode: 0o444,
        });
        await fs.link(
          path.join(base, "outside.txt"),
          path.join(root, "hard2.txt"),
        );
        const save = (name: string) =>
          write(
            writeCommand({
              path: path.join(root, name),
              rootPath: root,
              content: "new",
            }),
          );

        await expect(save("hard.txt")).resolves.toMatchObject({
          outcome: "written",
        });
        await expect(
          fs.readFile(path.join(base, "outside.txt"), "utf8"),
        ).resolves.toBe("keep");
        await expect(
          fs.readFile(path.join(root, "hard.txt"), "utf8"),
        ).resolves.toBe("new");
        expect((await fs.stat(path.join(root, "hard.txt"))).mode & 0o777).toBe(
          0o640,
        );

        // A file the user can't write is refused and unchanged, as before.
        await expect(save("locked.txt")).rejects.toMatchObject({
          code: "EACCES",
        });
        await expect(
          fs.readFile(path.join(root, "locked.txt"), "utf8"),
        ).resolves.toBe("old");

        // A folder the user can't write still saves its ordinary files in place, as before, but never a hard link.
        await fs.chmod(root, 0o555);
        try {
          await expect(save("plain.txt")).resolves.toMatchObject({
            outcome: "written",
          });
          await expect(
            fs.readFile(path.join(root, "plain.txt"), "utf8"),
          ).resolves.toBe("new");
          await expect(save("hard2.txt")).rejects.toMatchObject({
            code: "invalid_path",
          });
          await expect(
            fs.readFile(path.join(base, "outside.txt"), "utf8"),
          ).resolves.toBe("keep");
        } finally {
          await fs.chmod(root, 0o755);
        }
      },
    );
  },
);
