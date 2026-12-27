import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  UnsafeRemovePathError,
  safeRemoveInsideRoot,
  safeRemoveSyncInsideRoot,
} from "./safe-fs-remove.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "safe-fs-remove-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("safeRemoveInsideRoot", () => {
  it("deletes a nested directory inside the owning root", async () => {
    const base = await makeTempDir();
    const root = path.join(base, "root");
    const target = path.join(root, "child", "leaf");
    await fs.mkdir(target, { recursive: true });
    await fs.writeFile(path.join(target, "data.txt"), "hello", "utf8");

    await safeRemoveInsideRoot({
      rootDir: root,
      targetPath: path.join(root, "child"),
    });

    await expect(fs.access(path.join(root, "child"))).rejects.toThrow();
    await expect(fs.access(root)).resolves.toBeUndefined();
  });

  it("rejects empty paths, whitespace paths, and NUL bytes", async () => {
    const base = await makeTempDir();
    await expect(
      safeRemoveInsideRoot({ rootDir: "", targetPath: path.join(base, "a") }),
    ).rejects.toBeInstanceOf(UnsafeRemovePathError);
    await expect(
      safeRemoveInsideRoot({ rootDir: base, targetPath: "   " }),
    ).rejects.toBeInstanceOf(UnsafeRemovePathError);
    await expect(
      safeRemoveInsideRoot({ rootDir: base, targetPath: `${base}/a\0b` }),
    ).rejects.toBeInstanceOf(UnsafeRemovePathError);
  });

  it("rejects deleting the owning root itself unless allowRoot is set", async () => {
    const base = await makeTempDir();
    const root = path.join(base, "owned");
    await fs.mkdir(root, { recursive: true });

    await expect(
      safeRemoveInsideRoot({ rootDir: root, targetPath: root }),
    ).rejects.toBeInstanceOf(UnsafeRemovePathError);
    await expect(fs.access(root)).resolves.toBeUndefined();

    await safeRemoveInsideRoot({
      rootDir: root,
      targetPath: root,
      allowRoot: true,
    });
    await expect(fs.access(root)).rejects.toThrow();
  });

  it("rejects lexical traversal outside the owning root", async () => {
    const base = await makeTempDir();
    const root = path.join(base, "root");
    const victim = path.join(base, "victim");
    await fs.mkdir(root, { recursive: true });
    await fs.mkdir(victim, { recursive: true });

    await expect(
      safeRemoveInsideRoot({
        rootDir: root,
        targetPath: path.join(root, "..", "victim"),
      }),
    ).rejects.toBeInstanceOf(UnsafeRemovePathError);
    await expect(fs.access(victim)).resolves.toBeUndefined();
  });

  it("rejects symlink ancestor escapes and symlink leaf targets by default", async () => {
    const base = await makeTempDir();
    const root = path.join(base, "root");
    const outside = path.join(base, "outside");
    const victimFile = path.join(outside, "keep.txt");
    await fs.mkdir(root, { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    await fs.writeFile(victimFile, "precious", "utf8");

    const linkDir = path.join(root, "escape-link");
    await fs.symlink(outside, linkDir, "dir");

    await expect(
      safeRemoveInsideRoot({
        rootDir: root,
        targetPath: path.join(linkDir, "keep.txt"),
      }),
    ).rejects.toBeInstanceOf(UnsafeRemovePathError);
    await expect(
      safeRemoveInsideRoot({
        rootDir: root,
        targetPath: linkDir,
      }),
    ).rejects.toBeInstanceOf(UnsafeRemovePathError);
    await expect(fs.readFile(victimFile, "utf8")).resolves.toBe("precious");
  });

  it("unlinks a symlink leaf without touching its target when allowSymlinkLeaf is true", async () => {
    const base = await makeTempDir();
    const root = path.join(base, "root");
    const outside = path.join(base, "outside");
    const victimFile = path.join(outside, "keep.txt");
    await fs.mkdir(root, { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    await fs.writeFile(victimFile, "precious", "utf8");

    const linkDir = path.join(root, "leaf-link");
    await fs.symlink(outside, linkDir, "dir");

    await safeRemoveInsideRoot({
      rootDir: root,
      targetPath: linkDir,
      allowSymlinkLeaf: true,
    });

    await expect(fs.lstat(linkDir)).rejects.toThrow();
    await expect(fs.readFile(victimFile, "utf8")).resolves.toBe("precious");
  });

  it("enforces the same root containment synchronously", async () => {
    const base = await makeTempDir();
    const root = path.join(base, "root");
    const outside = path.join(base, "outside");
    const child = path.join(root, "lockdir");
    await fs.mkdir(child, { recursive: true });
    await fs.mkdir(outside, { recursive: true });

    expect(() =>
      safeRemoveSyncInsideRoot({ rootDir: root, targetPath: outside }),
    ).toThrow(UnsafeRemovePathError);

    safeRemoveSyncInsideRoot({ rootDir: root, targetPath: child });
    await expect(fs.access(child)).rejects.toThrow();
  });

  it("rejects missing targets with ENOENT when force is false", async () => {
    const base = await makeTempDir();
    const root = path.join(base, "root");
    await fs.mkdir(root, { recursive: true });
    const missing = path.join(root, "does-not-exist");

    await expect(
      safeRemoveInsideRoot({
        rootDir: root,
        targetPath: missing,
        force: false,
      }),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses deleting a filesystem root even when allowRoot is true", async () => {
    const fsRoot = path.parse(os.tmpdir()).root;
    await expect(
      safeRemoveInsideRoot({
        rootDir: fsRoot,
        targetPath: fsRoot,
        allowRoot: true,
      }),
    ).rejects.toBeInstanceOf(UnsafeRemovePathError);
  });
});
