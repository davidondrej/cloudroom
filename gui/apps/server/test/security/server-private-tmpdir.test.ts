import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { crc32, gunzipSync } from "node:zlib";
import { eq } from "drizzle-orm";
import { afterEach, expect, it, vi } from "vitest";
import { cloudroomThreads, createThread, projectSources, threads } from "@cloudroom/db";
import { privateDataPaths, tarCommand } from "@cloudroom/process-utils";
import type { CloudroomClient } from "../../src/services/cloudroom/client.js";
import { cloudroom } from "../../src/services/cloudroom/commands.js";
import { deepSearch } from "../../src/services/cloudroom/deep-search.js";
import { copyProject } from "../../src/services/cloudroom/project-copy.js";
import { packedEnv } from "../../src/services/cloudroom/project-loops.js";
import { conductorExport } from "../../src/services/cloudroom/session-import-more.js";
import { applyChanges, copyToMac, prepareLocalForkCode } from "../../src/services/cloudroom/teleport-local.js";
import { seedHostSession, seedPrimaryHost, seedProjectWithSource, seedThreadFixture } from "../helpers/seed.js";
import { withTestHarness } from "../helpers/test-app.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function stubOsTemp(path: string): void {
  for (const key of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(key, path);
}

/** Builds a minimal uncompressed ZIP archive in memory (STORE method) without external tools. */
function makeStoreZip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, "utf8");
    const dataBuf = Buffer.from(content, "utf8");
    const checksum = crc32(dataBuf);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, dataBuf);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + dataBuf.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

function localBashClient(home: string, workspace: string): CloudroomClient {
  return {
    workspace: async () => ({ path: workspace }),
    sessionWorkspace: async () => ({ path: workspace, branch: null, head: null }),
    alive: async () => {},
    runOnVm: async (
      { command, stdin }: { command: string; stdin?: string },
      _signal?: AbortSignal,
      bytes?: Uint8Array,
    ) => {
      const result = spawnSync("bash", ["-c", command], {
        cwd: home,
        env: { ...process.env, HOME: home, TMPDIR: home, TMP: home, TEMP: home },
        input: bytes ?? Buffer.from(stdin ?? "", "hex"),
      });
      return {
        code: result.status ?? 1,
        stdout: result.stdout.toString("hex"),
        stderr: result.stderr.toString("hex"),
        truncated: false,
      };
    },
  } as unknown as CloudroomClient;
}

it.skipIf(process.platform === "win32")(
  "deepSearch runs unsandboxed Claude in <dataDir>/.cloudroom-tmp instead of sandbox-writable os.tmpdir()",
  async () => {
    await withTestHarness(async (harness) => {
      const root = makeTempDir("prove-deep-search-");
      const sandboxTmp = join(root, "sandbox-tmp");
      const binDir = join(root, "bin");
      const reportFile = join(root, "claude-report.json");
      mkdirSync(sandboxTmp);
      mkdirSync(binDir);

      const fakeClaude = join(binDir, "claude");
      writeFileSync(
        fakeClaude,
        `#!${process.execPath}
const fs = require("node:fs");
fs.writeFileSync(process.env.TEST_REPORT_FILE, JSON.stringify({
  cwd: process.cwd(),
  disableClaudeMds: process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS ?? null,
  disableAutoMemory: process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY ?? null,
  args: process.argv.slice(2),
}));
process.stdout.write(JSON.stringify({ type: "result", is_error: false, structured_output: { threadIds: [] } }) + "\\n");
`,
      );
      chmodSync(fakeClaude, 0o755);

      const { host } = seedHostSession(harness.deps, { id: "host_deep_search" });
      seedPrimaryHost(harness.deps, host.id);

      stubOsTemp(sandboxTmp);
      vi.stubEnv("PATH", `${binDir}${delimiter}${process.env.PATH ?? ""}`);
      vi.stubEnv("TEST_REPORT_FILE", reportFile);

      const result = await deepSearch(harness.deps, "find billing thread", new AbortController().signal);
      expect(result).toEqual([]);

      const observed = JSON.parse(readFileSync(reportFile, "utf8")) as {
        cwd: string;
        disableClaudeMds: string | null;
        disableAutoMemory: string | null;
        args: string[];
      };
      const privateBase = join(realpathSync.native(harness.deps.config.dataDir), ".cloudroom-tmp");
      expect(dirname(observed.cwd)).toBe(privateBase);
      expect(observed.disableClaudeMds).toBe("1");
      expect(observed.disableAutoMemory).toBe("1");
      expect(existsSync(observed.cwd)).toBe(false);
      expect(readdirSync(sandboxTmp)).toEqual([]);
      expect(privateDataPaths(harness.deps.config.dataDir)).toContain(
        join(harness.deps.config.dataDir, ".cloudroom-tmp"),
      );
      expect(statSync(privateBase).mode & 0o777).toBe(0o700);

      // A symlinked <dataDir>/.cloudroom-tmp must be refused instead of followed.
      const outside = join(root, "outside");
      mkdirSync(outside);
      rmSync(privateBase, { recursive: true, force: true });
      symlinkSync(outside, privateBase);
      await expect(
        deepSearch(harness.deps, "find billing thread", new AbortController().signal),
      ).rejects.toThrow("must be a folder owned by this account");
    });
  },
);

it("packedEnv stages .env archives in <dataDir>/.cloudroom-tmp and never touches os.tmpdir()", async () => {
  const root = makeTempDir("prove-packed-env-");
  const projectDir = join(root, "project");
  const dataDir = join(root, "data");
  const blockedOsTmp = join(root, "blocked-os-tmp");
  mkdirSync(projectDir);
  mkdirSync(dataDir);
  writeFileSync(join(projectDir, ".env"), "SECRET_KEY=super-secret-value\n");

  stubOsTemp(blockedOsTmp);
  const packed = await packedEnv(projectDir, null, dataDir);
  expect(packed).toBeTruthy();
  expect(gunzipSync(Buffer.from(packed!, "base64")).toString("utf8")).toContain("SECRET_KEY=super-secret-value");
  const privateBase = join(realpathSync.native(dataDir), ".cloudroom-tmp");
  expect(readdirSync(privateBase)).toEqual([]);
  expect(existsSync(blockedOsTmp)).toBe(false);

  if (process.platform !== "win32") {
    const outside = join(root, "outside");
    mkdirSync(outside);
    rmSync(privateBase, { recursive: true, force: true });
    symlinkSync(outside, privateBase);
    await expect(packedEnv(projectDir, null, dataDir)).rejects.toThrow(
      "must be a folder owned by this account",
    );
  }
});

it.skipIf(process.platform !== "linux")(
  "copyProject stages archives in <dataDir>/.cloudroom-tmp and never touches os.tmpdir()",
  async () => {
    await withTestHarness(async (harness) => {
      const root = makeTempDir("prove-project-copy-");
      const mac = join(root, "mac");
      const cloudHome = join(root, "cloud-home");
      const cloudWorkspace = join(cloudHome, "ws");
      const blockedOsTmp = join(root, "blocked-os-tmp");
      mkdirSync(mac);
      mkdirSync(cloudWorkspace, { recursive: true });
      writeFileSync(join(mac, ".env"), "COPY_SECRET=keep-private\n");

      const { host } = seedHostSession(harness.deps, { id: "host_copy_tmp" });
      const { project } = seedProjectWithSource(harness.deps, { hostId: host.id, path: mac });
      const thread = createThread(harness.deps.db, harness.deps.hub, {
        executionTarget: "cloud",
        projectId: project.id,
        providerId: "claude-code",
        status: "idle",
      });

      stubOsTemp(blockedOsTmp);
      const client = localBashClient(cloudHome, cloudWorkspace);
      const outcome = await new Promise<{ error?: string; partial?: string }>((resolve) =>
        copyProject(
          harness.deps,
          client,
          {
            threadId: thread.id,
            workspace: "ws",
            key: `prove-copy-${thread.id}`,
            localPath: mac,
            repository: null,
            clone: false,
            copyAll: false,
            teleport: false,
          },
          (error, partial) => resolve({ error, partial }),
        ),
      );
      expect(outcome).toEqual({ error: undefined, partial: undefined });
      expect(readFileSync(join(cloudWorkspace, ".env"), "utf8")).toBe("COPY_SECRET=keep-private\n");
      expect(readdirSync(join(realpathSync.native(harness.deps.config.dataDir), ".cloudroom-tmp"))).toEqual([]);
      expect(existsSync(blockedOsTmp)).toBe(false);
    });
  },
);

it("applyChanges stages untrusted cloud archives in <dataDir>/.cloudroom-tmp and never touches os.tmpdir()", async () => {
  const root = makeTempDir("prove-apply-changes-");
  const mac = join(root, "mac");
  const cloud = join(root, "cloud");
  const dataDir = join(root, "data");
  const blockedOsTmp = join(root, "blocked-os-tmp");
  mkdirSync(mac);
  mkdirSync(cloud);
  mkdirSync(dataDir);
  writeFileSync(join(cloud, "hello.txt"), "from-cloud\n");
  const archivePath = join(root, "changes.tgz");
  execFileSync(tarCommand(), ["-czf", archivePath, "-C", cloud, "hello.txt"]);

  stubOsTemp(blockedOsTmp);
  const kept = await applyChanges(mac, readFileSync(archivePath), "run", null, dataDir);
  expect(kept).toEqual([]);
  expect(readFileSync(join(mac, "hello.txt"), "utf8")).toBe("from-cloud\n");
  expect(readdirSync(join(realpathSync.native(dataDir), ".cloudroom-tmp"))).toEqual([]);
  expect(existsSync(blockedOsTmp)).toBe(false);
});

it.skipIf(process.platform !== "linux")(
  "copyToMac and prepareLocalForkCode stage Git bundles in <dataDir>/.cloudroom-tmp and never touch os.tmpdir()",
  async () => {
    await withTestHarness(async (harness) => {
      const root = makeTempDir("prove-teleport-bundles-");
      const mac = join(root, "mac");
      const cloudHome = join(root, "cloud-home");
      const cloud = join(cloudHome, "repo");
      const blockedOsTmp = join(root, "blocked-os-tmp");
      const git = (cwd: string, ...args: string[]) =>
        execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], {
          env: { ...process.env, HOME: cloudHome },
        }).toString().trim();

      mkdirSync(mac);
      mkdirSync(cloudHome);
      git(mac, "init", "-q");
      writeFileSync(join(mac, "a.txt"), "base\n");
      git(mac, "add", ".");
      git(mac, "commit", "-qm", "base");

      execFileSync("git", ["clone", "-q", mac, cloud]);
      git(cloud, "checkout", "-q", "-b", "feature/private-tmp");
      writeFileSync(join(cloud, "a.txt"), "cloud-commit\n");
      git(cloud, "commit", "-qam", "cloud commit");

      const { host, project, thread } = seedThreadFixture(harness, {
        environment: { path: mac },
        thread: { providerId: "claude-code" },
      });
      seedPrimaryHost(harness.deps, host.id);
      harness.db.update(projectSources).set({ path: mac }).where(eq(projectSources.projectId, project.id)).run();
      harness.db.update(threads).set({ executionTarget: "cloud", environmentId: null }).where(eq(threads.id, thread.id)).run();
      harness.db.insert(cloudroomThreads).values({
        threadId: thread.id,
        coreUrl: "http://core",
        startRequestId: "start",
        sessionId: "cr_bundle",
        nativeId: "native_bundle",
        model: "claude-sonnet-4-6",
        reasoning: "high",
      }).run();

      const client = localBashClient(cloudHome, cloud);
      const service = cloudroom(harness.deps);
      vi.spyOn(service, "teleportClient").mockResolvedValue(client);
      vi.spyOn(service, "threadClient").mockResolvedValue(client);

      stubOsTemp(blockedOsTmp);
      const copied = await copyToMac(harness.deps, thread.id);
      expect(copied.branch).toBe("feature/private-tmp");
      expect(git(mac, "show", "refs/heads/feature/private-tmp:a.txt")).toBe("cloud-commit");
      expect(readdirSync(join(realpathSync.native(harness.deps.config.dataDir), ".cloudroom-tmp"))).toEqual([]);
      expect(existsSync(blockedOsTmp)).toBe(false);

      // Also exercise fetchBundleBranch via prepareLocalForkCode -> landLocalForkCode.
      const forked = await prepareLocalForkCode(harness.deps, harness.db.select().from(threads).where(eq(threads.id, thread.id)).get()!, mac, {
        type: "host",
        hostId: host.id,
        workspace: { type: "managed-worktree", baseBranch: { kind: "default" } },
      });
      expect(forked.note.type).toBe("text");
      if (forked.note.type === "text") {
        expect(forked.note.text).toContain("new worktree based on branch cloudroom/fork-");
      }
      expect(readdirSync(join(realpathSync.native(harness.deps.config.dataDir), ".cloudroom-tmp"))).toEqual([]);
      expect(existsSync(blockedOsTmp)).toBe(false);
    });
  },
);

it("conductorExport unzips archives in <dataDir>/.cloudroom-tmp and never touches os.tmpdir()", async () => {
  await withTestHarness(async (harness) => {
    const root = makeTempDir("prove-conductor-export-");
    const blockedOsTmp = join(root, "blocked-os-tmp");
    const zipPath = join(root, "export.zip");
    const chatId = "11111111-2222-3333-4444-555555555555";
    writeFileSync(
      zipPath,
      makeStoreZip({
        "user.json": JSON.stringify({ name: "Alice" }),
        "ws1/workspace.json": JSON.stringify({ repo_url: "https://github.com/acme/demo" }),
        [`ws1/${chatId}.json`]: JSON.stringify({
          title: "Private Conductor chat",
          agent: "claude",
          created_at: "2026-12-17 10:00:00",
          messages: [
            { role: "user", created_at: "2026-12-17 10:00:00", content: { text: "hello private export" } },
          ],
        }),
      }),
    );

    stubOsTemp(blockedOsTmp);
    const exported = await conductorExport(harness.deps, zipPath);
    try {
      expect(exported.sessions).toHaveLength(1);
      const privateBase = join(realpathSync.native(harness.deps.config.dataDir), ".cloudroom-tmp");
      expect(exported.sessions[0]!.path.startsWith(`${privateBase}/`) || exported.sessions[0]!.path.startsWith(`${privateBase}\\`)).toBe(true);
      expect(existsSync(blockedOsTmp)).toBe(false);
    } finally {
      await exported.cleanup();
    }
    expect(readdirSync(join(realpathSync.native(harness.deps.config.dataDir), ".cloudroom-tmp"))).toEqual([]);
  });
});
