import { Buffer } from "node:buffer";
import {
  link,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openSession } from "@cloudroom/db";
import { HOST_DAEMON_PROTOCOL_VERSION } from "@cloudroom/host-daemon-contract";
import { registerHostRpcResponder, type HostRpcHandlerResult } from "../helpers/host-rpc.js";
import {
  seedEnvironment,
  seedHost,
  seedPrimaryHost,
  seedProjectWithSource,
  seedThread,
} from "../helpers/seed.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";

const OVER_50_MB = 51 * 1024 * 1024;
const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "cloudroom-local-stream-"));
  tempDirs.push(dir);
  return dir;
}

async function seedColocatedThread(
  harness: TestAppHarness,
  workspaceRoot: string,
  rpcCalls: string[],
) {
  const host = seedHost(harness.deps, { id: "host_colocated" });
  seedPrimaryHost(harness.deps, host.id);
  const session = openSession(harness.deps.db, {
    hostId: host.id,
    instanceId: "inst-colocated",
    hostName: "Local Mac",
    dataDir: harness.config.dataDir,
    protocolVersion: HOST_DAEMON_PROTOCOL_VERSION,
    heartbeatIntervalMs: 5_000,
    leaseTimeoutMs: 30_000,
  });
  registerHostRpcResponder(harness, {
    hostId: host.id,
    sessionId: session.id,
    handle: (req): HostRpcHandlerResult => {
      rpcCalls.push(req.command.type);
      if (req.command.type === "host.read_file") {
        return {
          ok: false,
          errorCode: "file_too_large",
          errorMessage: "File size 99999999 bytes exceeds the 50 MB limit",
        };
      }
      if (req.command.type === "host.file_metadata") {
        return req.command.path.endsWith("exports")
          ? {
              ok: false,
              errorCode: "invalid_path",
              errorMessage: "Path is a directory, not a file",
            }
          : {
              ok: true,
              result: { path: req.command.path, modifiedAtMs: 1, sizeBytes: 2 },
            };
      }
      return { ok: true, result: {} };
    },
  });
  const { project } = seedProjectWithSource(harness.deps, {
    hostId: host.id,
    path: workspaceRoot,
  });
  const env = seedEnvironment(harness.deps, {
    hostId: host.id,
    projectId: project.id,
    path: workspaceRoot,
  });
  const thread = seedThread(harness.deps, {
    projectId: project.id,
    environmentId: env.id,
  });
  return { env, project, thread };
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("colocated local file streaming", () => {
  it("streams large media, supports Range/If-Range/ETag, and caps non-media at 50 MB", async () => {
    const baseDir = await makeTempDir();
    const workspaceRoot = path.join(baseDir, "repo");
    await mkdir(workspaceRoot, { recursive: true });

    const largePng = path.join(workspaceRoot, "large.png");
    await writeFile(largePng, PNG_HEADER);
    await truncate(largePng, OVER_50_MB);

    const largeZip = path.join(workspaceRoot, "archive.zip");
    await writeFile(largeZip, "PK");
    await truncate(largeZip, OVER_50_MB);

    const notePath = path.join(workspaceRoot, "note.txt");
    await writeFile(notePath, "hello utf8");

    await withTestHarness(async (harness) => {
      const rpcCalls: string[] = [];
      const { env, project, thread } = await seedColocatedThread(
        harness,
        workspaceRoot,
        rpcCalls,
      );

      // Media >50 MB streams straight from disk without touching host RPC.
      const mediaRes = await harness.app.request(
        `/api/v1/threads/${thread.id}/worktree/files/large.png`,
        { headers: { range: "bytes=0-7" } },
      );
      expect(mediaRes.status).toBe(206);
      expect(mediaRes.headers.get("content-type")).toBe("image/png");
      expect(mediaRes.headers.get("content-range")).toBe(
        `bytes 0-7/${OVER_50_MB}`,
      );
      expect(mediaRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(mediaRes.headers.get("content-security-policy")).toBe(
        "sandbox allow-scripts",
      );
      expect(Buffer.from(await mediaRes.arrayBuffer())).toEqual(PNG_HEADER);

      const etag = mediaRes.headers.get("etag") ?? "";
      expect(etag).not.toBe("");

      // If-None-Match returns 304.
      const cachedRes = await harness.app.request(
        `/api/v1/threads/${thread.id}/worktree/files/large.png`,
        { headers: { "if-none-match": etag } },
      );
      expect(cachedRes.status).toBe(304);

      // Matching If-Range returns 206; mismatched If-Range falls back to full 200.
      const ifRangeMatch = await harness.app.request(
        `/api/v1/threads/${thread.id}/worktree/files/large.png`,
        { headers: { range: "bytes=0-7", "if-range": etag } },
      );
      expect(ifRangeMatch.status).toBe(206);
      await ifRangeMatch.arrayBuffer();

      const ifRangeMiss = await harness.app.request(
        `/api/v1/threads/${thread.id}/worktree/files/large.png`,
        { headers: { range: "bytes=0-7", "if-range": '"stale-etag"' } },
      );
      expect(ifRangeMiss.status).toBe(200);
      expect(ifRangeMiss.headers.get("content-length")).toBe(
        String(OVER_50_MB),
      );
      await ifRangeMiss.body?.cancel();

      // Out-of-bounds Range returns 416.
      const badRangeRes = await harness.app.request(
        `/api/v1/threads/${thread.id}/worktree/files/large.png`,
        { headers: { range: `bytes=${OVER_50_MB}-` } },
      );
      expect(badRangeRes.status).toBe(416);
      expect(badRangeRes.headers.get("content-range")).toBe(
        `bytes */${OVER_50_MB}`,
      );

      // Non-media >50 MB is rejected with 413 instead of buffering into renderer memory.
      const hugeZipRes = await harness.app.request(
        `/api/v1/threads/${thread.id}/worktree/files/archive.zip`,
      );
      expect(hugeZipRes.status).toBe(413);

      // Normal project text file sets x-bb-content-encoding: utf8.
      const textRes = await harness.app.request(
        `/api/v1/projects/${project.id}/files/content?path=note.txt&environmentId=${env.id}`,
      );
      expect(textRes.status).toBe(200);
      expect(textRes.headers.get("x-bb-content-encoding")).toBe("utf8");
      expect(await textRes.text()).toBe("hello utf8");

      expect(rpcCalls).toEqual([]);
    });
  });

  it("enforces root containment, regular-file checks, and maps diff/file file_too_large to 413", async () => {
    const baseDir = await makeTempDir();
    const workspaceRoot = path.join(baseDir, "repo");
    await mkdir(workspaceRoot, { recursive: true });

    const outsideSecret = path.join(baseDir, "secret.txt");
    await writeFile(outsideSecret, "secret");
    await symlink(outsideSecret, path.join(workspaceRoot, "escape.txt"));

    await withTestHarness(async (harness) => {
      const rpcCalls: string[] = [];
      const { env, thread } = await seedColocatedThread(
        harness,
        workspaceRoot,
        rpcCalls,
      );

      const escapeRes = await harness.app.request(
        `/api/v1/threads/${thread.id}/worktree/files/escape.txt`,
      );
      expect(escapeRes.status).toBe(400);

      const dirRes = await harness.app.request(
        `/api/v1/threads/${thread.id}/host-files/content?path=${encodeURIComponent(workspaceRoot)}`,
      );
      expect(dirRes.status).toBe(400);

      const missingRes = await harness.app.request(
        `/api/v1/threads/${thread.id}/host-files/content?path=${encodeURIComponent(path.join(workspaceRoot, "missing.png"))}`,
      );
      expect(missingRes.status).toBe(404);

      if (process.platform !== "win32") {
        const deviceRes = await harness.app.request(
          `/api/v1/threads/${thread.id}/host-files/content?path=${encodeURIComponent("/dev/zero")}`,
        );
        expect(deviceRes.status).toBe(400);
      }

      expect(rpcCalls).toEqual([]);

      // diff/file falls back to RPC and remaps file_too_large -> 413 (not 502).
      const diffRes = await harness.app.request(
        `/api/v1/environments/${env.id}/diff/file?target=uncommitted&path=large.png&side=new`,
      );
      expect(diffRes.status).toBe(413);
      expect(rpcCalls).toEqual(["host.read_file"]);
    });
  });

  // Lease reads take any local caller and run outside every sandbox, in a folder an agent can write
  // (docs/scopes/security.md).
  it.skipIf(process.platform === "win32")(
    "serves a preview lease only from the real folder it pinned, and never a hard link",
    async () => {
      const baseDir = await realpath(await makeTempDir());
      const real = path.join(baseDir, "real");
      const folder = path.join(real, "proj");
      await mkdir(path.join(folder, "sub"), { recursive: true });
      await writeFile(path.join(folder, "notes.txt"), "notes");
      await writeFile(path.join(folder, "sub", "inner.txt"), "inner");
      await symlink(path.join("sub", "inner.txt"), path.join(folder, "link.txt"));
      await writeFile(path.join(baseDir, "auth.json"), "SECRET");
      await link(path.join(baseDir, "auth.json"), path.join(folder, "hard.txt"));
      await symlink(real, path.join(baseDir, "alias"));

      await withTestHarness(async (harness) => {
        const rpcCalls: string[] = [];
        await seedColocatedThread(harness, folder, rpcCalls);
        const leaseResponse = await harness.app.request("/api/v1/files/previews", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            hostId: "host_colocated",
            rootPath: path.join(baseDir, "alias", "proj"),
          }),
        });
        expect(leaseResponse.status).toBe(200);
        const { baseUrl } = (await leaseResponse.json()) as { baseUrl: string };
        const read = async (name: string) => {
          const response = await harness.app.request(`${baseUrl}/${name}`);
          return { status: response.status, text: await response.text() };
        };

        expect(await read("notes.txt")).toEqual({ status: 200, text: "notes" });
        expect(await read("link.txt")).toEqual({ status: 200, text: "inner" });
        const hard = await read("hard.txt");
        expect(hard.status).toBe(400);
        expect(hard.text).toContain("more than one name");

        // An agent swaps a folder above the lease for a link to another folder.
        await rename(real, path.join(baseDir, "real-old"));
        await mkdir(path.join(baseDir, "other", "proj"), { recursive: true });
        await writeFile(path.join(baseDir, "other", "proj", "notes.txt"), "SECRET");
        await symlink(path.join(baseDir, "other"), real);
        const swapped = await read("notes.txt");
        expect(swapped.status).toBe(400);
        expect(swapped.text).toContain("changed");
        expect(rpcCalls).toEqual([]);
      });
    },
  );

  it("reports a host file's metadata and refuses a folder as not a file (#4190)", async () => {
    const workspaceRoot = await makeTempDir();
    await withTestHarness(async (harness) => {
      const { thread } = await seedColocatedThread(harness, workspaceRoot, []);
      const metadata = (name: string) =>
        harness.app.request(
          `/api/v1/threads/${thread.id}/host-files/metadata?path=${encodeURIComponent(path.join(workspaceRoot, name))}`,
        );

      const file = await metadata("Dockerfile");
      expect(file.status).toBe(200);
      expect(await file.json()).toMatchObject({ sizeBytes: 2 });
      const folder = await metadata("exports");
      expect(folder.status).toBe(400);
      expect(JSON.stringify(await folder.json())).toContain("invalid_path");
    });
  });
});
