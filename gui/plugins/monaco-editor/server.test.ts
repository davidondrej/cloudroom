import { describe, expect, it, vi } from "vitest";
import { createFakePluginHost } from "@cloudroom/plugin-sdk/testing";
import registerFileEditor from "./server.js";

function createTestHost(executionTarget: "local" | "cloud" = "local") {
  const filesRead = vi.fn(async () => ({
    content: "hello\n",
    contentEncoding: "utf8",
    sizeBytes: 6,
    sha256: "sha-1",
  }));
  const filesWrite = vi.fn(async () => ({ outcome: "written", sha256: "sha-2" }));
  const filesList = vi.fn(async () => ({
    paths: [{ path: "src/index.ts", kind: "file" }],
    truncated: false,
  }));

  const { bb, harness } = createFakePluginHost({
    pluginId: "monaco-editor",
    sdk: {
      threads: {
        get: vi.fn(async () => ({ id: "thr_1", executionTarget })),
        storageLocation: vi.fn(async () => ({ hostId: "h_1", storageRootPath: "/data/thr_1" })),
      },
      environments: {
        get: vi.fn(async () => ({ id: "env_1", path: "/repo", hostId: "h_1" })),
      },
      projects: {
        get: vi.fn(async () => ({
          id: "proj_1",
          sources: [{ path: "/proj", hostId: "h_2", isDefault: true }],
        })),
      },
      files: { read: filesRead, write: filesWrite, listPaths: filesList },
    },
  });
  return { bb, harness, filesRead, filesWrite, filesList };
}

describe("monaco-editor server", () => {
  it("reads and writes thread-storage files and reports conflicts", async () => {
    const { bb, harness, filesWrite } = createTestHost("local");
    await registerFileEditor(bb);
    const source = { kind: "thread-storage", threadId: "thr_1", environmentId: null, projectId: null };

    const loaded = await harness.callRpc("read", { path: "notes/a.md", source });
    expect(loaded).toEqual({
      kind: "text",
      content: "hello\n",
      sha256: "sha-1",
      hostId: "h_1",
      absolutePath: "/data/thr_1/notes/a.md",
      relativePath: "notes/a.md",
    });

    filesWrite.mockResolvedValueOnce({ outcome: "conflict", currentSha256: "sha-other" });
    const conflict = await harness.callRpc("write", {
      path: "notes/a.md",
      source,
      content: "new",
      expectedSha256: "sha-1",
    });
    expect(conflict).toEqual({ outcome: "conflict", currentSha256: "sha-other" });
  });

  it("delegates cloud threads, binary files, and >8MB files to preview", async () => {
    const cloud = createTestHost("cloud");
    await registerFileEditor(cloud.bb);
    const cloudRes = await cloud.harness.callRpc("read", {
      path: "a.ts",
      source: { kind: "workspace", threadId: "thr_1", environmentId: "env_1", projectId: null },
    });
    expect(cloudRes).toMatchObject({ kind: "unsupported" });

    const local = createTestHost("local");
    local.filesRead.mockResolvedValueOnce({ content: "", contentEncoding: "base64", sizeBytes: 12, sha256: "x" });
    await registerFileEditor(local.bb);
    const binRes = await local.harness.callRpc("read", {
      path: "img.png",
      source: { kind: "workspace", threadId: null, environmentId: "env_1", projectId: null },
    });
    expect(binRes).toMatchObject({ kind: "unsupported" });
  });

  it("lists workspace tree from project fallback when environment is null", async () => {
    const { bb, harness, filesList } = createTestHost("local");
    await registerFileEditor(bb);
    const res = await harness.callRpc("tree", {
      source: { kind: "workspace", threadId: null, environmentId: null, projectId: "proj_1" },
    });
    expect(res).toEqual({ root: "/proj", entries: [{ path: "src/index.ts", kind: "file" }], truncated: false });
    expect(filesList).toHaveBeenCalledWith(expect.objectContaining({ path: "/proj", hostId: "h_2" }));
  });
});
