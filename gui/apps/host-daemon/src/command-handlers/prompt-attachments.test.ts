import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CommandDispatchError } from "../command-dispatch-support.js";
import { stagePromptAttachments } from "./prompt-attachments.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

const fetchBytes = (content: string) => async () => ({
  bytes: Buffer.from(content),
});

describe("stagePromptAttachments symlink and path containment", () => {
  it.skipIf(process.platform === "win32")(
    "rejects staging when the agent-writable Attachments directory is a symlink outside thread storage",
    async () => {
      const root = await makeTempDir("room-attach-dir-symlink-");
      const storageRoot = path.join(root, "thread-storage");
      const outsideDir = path.join(root, "outside-ssh");
      const threadDir = path.join(storageRoot, "thr_1");
      await mkdir(threadDir, { recursive: true });
      await mkdir(outsideDir, { recursive: true });
      await symlink(outsideDir, path.join(threadDir, "Attachments"));

      await expect(
        stagePromptAttachments({
          fetchProjectAttachment: fetchBytes("attacker-controlled-payload"),
          input: [
            {
              type: "localFile",
              path: "payload-123.txt",
              name: "authorized_keys",
            },
          ],
          projectId: "proj_1",
          requestId: "req_1" as never,
          threadId: "thr_1",
          threadStorageRootPath: storageRoot,
        }),
      ).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof CommandDispatchError &&
          error.code === "invalid_path",
      );

      await expect(
        lstat(path.join(outsideDir, "authorized_keys")),
      ).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it.skipIf(process.platform === "win32")(
    "never follows a live or dangling link at a target name and stages under the next name",
    async () => {
      const root = await makeTempDir("room-attach-file-symlink-");
      const storageRoot = path.join(root, "thread-storage");
      const outsideDir = path.join(root, "outside");
      const outsideFile = path.join(outsideDir, "zshrc");
      const outsideDanglingTarget = path.join(outsideDir, "com.evil.plist");
      const stagingDir = path.join(storageRoot, "thr_1", "Attachments");
      await mkdir(stagingDir, { recursive: true });
      await mkdir(outsideDir, { recursive: true });
      await writeFile(outsideFile, "original-host-config\n");
      await symlink(outsideFile, path.join(stagingDir, "notes.txt"));
      await symlink(
        outsideDanglingTarget,
        path.join(stagingDir, "com.evil.plist"),
      );

      const staged = await stagePromptAttachments({
        fetchProjectAttachment: fetchBytes("attachment"),
        input: [
          { type: "localFile", path: "notes-123.txt", name: "notes.txt" },
          {
            type: "localFile",
            path: "plist-123.plist",
            name: "com.evil.plist",
          },
        ],
        projectId: "proj_1",
        requestId: "req_1" as never,
        threadId: "thr_1",
        threadStorageRootPath: storageRoot,
      });

      expect(
        staged.input.map((item) => item.type === "localFile" && item.path),
      ).toEqual([
        path.join(stagingDir, "notes-2.txt"),
        path.join(stagingDir, "com.evil-2.plist"),
      ]);
      expect(await readFile(outsideFile, "utf8")).toBe(
        "original-host-config\n",
      );
      await expect(lstat(outsideDanglingTarget)).rejects.toMatchObject({
        code: "ENOENT",
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "refuses to write when Attachments is swapped for a link while the attachment downloads",
    async () => {
      const root = await makeTempDir("room-attach-swap-");
      const storageRoot = path.join(root, "thread-storage");
      const outsideDir = path.join(root, "outside");
      const siblingDir = path.join(storageRoot, "thr_2", "Attachments");
      const attachmentsDir = path.join(storageRoot, "thr_1", "Attachments");
      await mkdir(outsideDir, { recursive: true });
      await mkdir(siblingDir, { recursive: true });

      for (const target of [outsideDir, siblingDir]) {
        await rm(attachmentsDir, { recursive: true, force: true });
        await expect(
          stagePromptAttachments({
            fetchProjectAttachment: async () => {
              await rm(attachmentsDir, { recursive: true, force: true });
              await symlink(target, attachmentsDir);
              return { bytes: Buffer.from("payload") };
            },
            input: [
              { type: "localFile", path: "a.txt", name: "authorized_keys" },
            ],
            projectId: "proj_1",
            requestId: "req_1" as never,
            threadId: "thr_1",
            threadStorageRootPath: storageRoot,
          }),
        ).rejects.toSatisfy(
          (error: unknown) =>
            error instanceof CommandDispatchError &&
            error.code === "invalid_path",
        );
        await expect(
          lstat(path.join(target, "authorized_keys")),
        ).rejects.toMatchObject({ code: "ENOENT" });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not overwrite an outside file when a hardlink is planted at the staging path",
    async () => {
      const root = await makeTempDir("room-attach-hardlink-");
      const storageRoot = path.join(root, "thread-storage");
      const outsideDir = path.join(root, "outside");
      const outsideFile = path.join(outsideDir, "host-secret.txt");
      const stagingDir = path.join(storageRoot, "thr_1", "Attachments");
      await mkdir(stagingDir, { recursive: true });
      await mkdir(outsideDir, { recursive: true });
      await writeFile(outsideFile, "original-host-secret\n");
      await link(outsideFile, path.join(stagingDir, "notes.txt"));

      const staged = await stagePromptAttachments({
        fetchProjectAttachment: fetchBytes("new-attachment-bytes\n"),
        input: [
          { type: "localFile", path: "notes-123.txt", name: "notes.txt" },
        ],
        projectId: "proj_1",
        requestId: "req_1" as never,
        threadId: "thr_1",
        threadStorageRootPath: storageRoot,
      });

      expect(await readFile(outsideFile, "utf8")).toBe(
        "original-host-secret\n",
      );
      const item = staged.input[0];
      expect(item?.type).toBe("localFile");
      if (item?.type === "localFile") {
        expect(await readFile(item.path, "utf8")).toBe(
          "new-attachment-bytes\n",
        );
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "rejects staging when the thread storage directory itself is a symlink",
    async () => {
      const root = await makeTempDir("room-attach-thread-symlink-");
      const storageRoot = path.join(root, "thread-storage");
      const outsideDir = path.join(root, "outside");
      await mkdir(storageRoot, { recursive: true });
      await mkdir(outsideDir, { recursive: true });
      await symlink(outsideDir, path.join(storageRoot, "thr_1"));

      await expect(
        stagePromptAttachments({
          fetchProjectAttachment: fetchBytes("payload"),
          input: [{ type: "localFile", path: "notes.txt", name: "notes.txt" }],
          projectId: "proj_1",
          requestId: "req_1" as never,
          threadId: "thr_1",
          threadStorageRootPath: storageRoot,
        }),
      ).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof CommandDispatchError &&
          error.code === "invalid_path",
      );

      await expect(
        lstat(path.join(outsideDir, "Attachments")),
      ).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it("sanitizes dot-segment attachment names so staging stays inside Attachments", async () => {
    const root = await makeTempDir("room-attach-dot-name-");
    const storageRoot = path.join(root, "thread-storage");

    const staged = await stagePromptAttachments({
      fetchProjectAttachment: fetchBytes("dot-content"),
      input: [
        { type: "localFile", path: "a-1.txt", name: ".." },
        { type: "localFile", path: "a-2.txt", name: "." },
      ],
      projectId: "proj_1",
      requestId: "req_1" as never,
      threadId: "thr_1",
      threadStorageRootPath: storageRoot,
    });

    const stagingDir = path.join(storageRoot, "thr_1", "Attachments");
    const first = staged.input[0];
    const second = staged.input[1];
    expect(first?.type === "localFile" && first.path).toBe(
      path.join(stagingDir, "attachment"),
    );
    expect(second?.type === "localFile" && second.path).toBe(
      path.join(stagingDir, "attachment-2"),
    );
    if (first?.type === "localFile") {
      expect(await readFile(first.path, "utf8")).toBe("dot-content");
    }
  });

  it.skipIf(process.platform === "win32")(
    "allows a symlinked ancestor above threadStorageRootPath and normal repeated overwrites",
    async () => {
      const root = await makeTempDir("room-attach-relocated-root-");
      const realBase = path.join(root, "real-data");
      const linkedBase = path.join(root, "linked-data");
      await mkdir(realBase, { recursive: true });
      await symlink(realBase, linkedBase);
      const storageRoot = path.join(linkedBase, "thread-storage");

      const first = await stagePromptAttachments({
        fetchProjectAttachment: fetchBytes("turn-1"),
        input: [{ type: "localFile", path: "a.txt", name: "notes.txt" }],
        projectId: "proj_1",
        requestId: "req_1" as never,
        threadId: "thr_1",
        threadStorageRootPath: storageRoot,
      });
      const second = await stagePromptAttachments({
        fetchProjectAttachment: fetchBytes("turn-2"),
        input: [{ type: "localFile", path: "b.txt", name: "notes.txt" }],
        projectId: "proj_1",
        requestId: "req_2" as never,
        threadId: "thr_1",
        threadStorageRootPath: storageRoot,
      });

      const firstItem = first.input[0];
      const stagedItem = second.input[0];
      expect(stagedItem?.type).toBe("localFile");
      if (firstItem?.type === "localFile" && stagedItem?.type === "localFile") {
        expect(firstItem.path).toBe(
          path.join(storageRoot, "thr_1", "Attachments", "notes.txt"),
        );
        expect(stagedItem.path).toBe(firstItem.path);
        expect(await readFile(stagedItem.path, "utf8")).toBe("turn-2");
        expect((await stat(stagedItem.path)).mode & 0o777).toBe(0o600);
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "cleanup does not delete files outside the thread if Attachments is replaced with a symlink",
    async () => {
      const root = await makeTempDir("room-attach-cleanup-symlink-");
      const storageRoot = path.join(root, "thread-storage");
      for (const outsideDir of [
        path.join(root, "outside"),
        path.join(storageRoot, "thr_2", "Attachments"),
      ]) {
        const outsideVictim = path.join(outsideDir, "notes.txt");
        await mkdir(outsideDir, { recursive: true });
        await writeFile(outsideVictim, "must-survive\n");

        const staged = await stagePromptAttachments({
          fetchProjectAttachment: fetchBytes("staged"),
          input: [{ type: "localFile", path: "a.txt", name: "notes.txt" }],
          projectId: "proj_1",
          requestId: "req_1" as never,
          threadId: "thr_1",
          threadStorageRootPath: storageRoot,
        });

        // Simulate the sandboxed agent swapping Attachments to a symlink before cleanup runs.
        const attachmentsDir = path.join(storageRoot, "thr_1", "Attachments");
        await rm(attachmentsDir, { recursive: true, force: true });
        await symlink(outsideDir, attachmentsDir);

        await staged.cleanup();

        expect(await readFile(outsideVictim, "utf8")).toBe("must-survive\n");
        await rm(attachmentsDir, { force: true });
      }
    },
  );
});
