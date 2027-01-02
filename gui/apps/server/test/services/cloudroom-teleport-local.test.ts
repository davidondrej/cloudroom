import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { dirname, join, parse, sep } from "node:path";
import { expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { ApiError } from "../../src/errors.js";
import { chatFileCopyPath } from "@cloudroom/config/chat-file-copies";
import { cloudroomCommands, cloudroomThreads, getThread, listQueuedThreadMessages, openSession, projectSources, threads } from "@cloudroom/db";
import { HOST_DAEMON_PROTOCOL_VERSION } from "@cloudroom/host-daemon-contract";
import { CHAT_FILE_COPIES_DIR_NAME, ensureDataPrivateDir, tarCommand } from "@cloudroom/process-utils";
import { CloudroomError, type CloudroomClient } from "../../src/services/cloudroom/client.js";
import { cloudroom } from "../../src/services/cloudroom/commands.js";
import { seedHost, seedPrimaryHost, seedThreadFixture, seedThreadRuntimeState, seedTurnStarted } from "../helpers/seed.js";
import { waitForQueuedCommand } from "../helpers/commands.js";
import { listThreadEventRows } from "../../src/services/threads/thread-data.js";
import { runQueuedMessageDispatch } from "../../src/services/threads/queued-message-dispatch.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";
import { checksOutCrlf, repoPlace } from "../../src/services/cloudroom/project-copy.js";
import { binding } from "../../src/services/cloudroom/store.js";
import type { SandboxReach } from "../../src/services/cloudroom/sandboxes.js";
import { landForkCode, sourceCode } from "../../src/services/cloudroom/fork.js";
import {
  allowance,
  applyChanges,
  cloudChanges,
  cloudFile,
  codexLineage,
  conversationParser,
  download,
  fetchBundle,
  localCommits,
  packChangesCommand,
  saveCloudImages,
} from "../../src/services/cloudroom/teleport-local.js";
import {
  moveAntigravityConversation,
  moveAntigravityWorkspace,
} from "@cloudroom/process-utils/antigravity-status";

// Like Windows, the real path of a file reached by its short name (GI7F2A~1 below) ends in its long name, .git.
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, realpath: async (path: string) => (await fs.realpath(path)).replace(/\/GI7F2A~1$/, "/.git") };
});

// Only this checkout's origin fetch times out. Git still checks and installs the actual bundles.
const slowCheckout = join(tmpdir(), "teleport-fetch-");
let originFetchError: Error = Object.assign(new Error("timeout"), { killed: true, signal: "SIGTERM" });
vi.mock("node:child_process", async (importOriginal) => {
  const cp = await importOriginal<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  const exec = promisify(cp.execFile);
  return { ...cp, execFile: Object.assign(cp.execFile.bind(null), {
    [promisify.custom]: (file: string, args: string[], options: object) =>
      file === "git" && args.includes("fetch") && args.at(-1) === "origin" && args.some(arg => arg.startsWith(slowCheckout))
        ? Promise.reject(originFetchError)
        : exec(file, args, options),
  }) };
});

it("reports an origin fetch timeout only if the full Cloud bundle cannot recover", async () => {
  const root = await mkdtemp(slowCheckout);
  const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args]);
  try {
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "base");
    git("commit", "-q", "--allow-empty", "-m", "change");
    git("bundle", "create", "thin.bundle", "HEAD", "^HEAD~");
    git("bundle", "create", "full.bundle", "HEAD");
    git("init", "-q", "local");
    const copy = (full?: () => Promise<Buffer>) => fetchBundle(join(root, "local"), "HEAD:refs/heads/copy",
      { data: readFileSync(join(root, "thin.bundle")), origin: "", full }, "teleport_unavailable", root);
    originFetchError = Object.assign(new Error("timeout"), { killed: true, signal: "SIGTERM" });
    await expect(copy(async () => { throw new Error("pack failed"); })).rejects.toMatchObject({
      status: 409, body: { code: "teleport_unavailable", message: expect.stringContaining("git fetch origin timed out") },
    });
    // Windows kills timed-out processes without a POSIX signal; large repos can also hit the full-bundle size cap.
    originFetchError = Object.assign(new Error("timeout"), { killed: true, signal: null, code: 1 });
    await expect(copy(async () => { throw new ApiError(413, "cloud_file_too_large", "too big"); })).rejects.toMatchObject({
      status: 409, body: { code: "teleport_unavailable", message: expect.stringContaining("git fetch origin timed out") },
    });
    originFetchError = Object.assign(new Error("maxBuffer"), { killed: true, signal: "SIGTERM", code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
    await expect(copy(async () => { throw new Error("pack failed"); })).rejects.toMatchObject({
      status: 409, body: { code: "teleport_unavailable", message: expect.stringContaining("git fetch failed") },
    });
    originFetchError = Object.assign(new Error("timeout"), { killed: true, signal: "SIGTERM" });
    await copy(async () => readFileSync(join(root, "full.bundle")));
    expect(git("-C", "local", "rev-parse", "copy")).toEqual(git("rev-parse", "HEAD"));
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("Teleport to Local never overwrites Mac work and never writes into .git", async () => {
  const temp = mkdtempSync(join(tmpdir(), "cloudroom-teleport-local-"));
  const root = join(temp, "mac");
  const cloud = join(temp, "cloud");
  const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args]).toString().trim();
  const write = (folder: string, text: string) => (path: string) => {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), text);
  };
  const read = (path: string) => readFileSync(join(root, path), "utf8");
  try {
    mkdirSync(root);
    git("init", "-q");
    ["main.txt", "wip.txt", "clean.txt"].forEach(write(root, "base"));
    git("add", ".");
    git("commit", "-qm", "cloud base");
    const base = git("rev-parse", "HEAD");
    // The Mac moves on after the cloud started: one new commit, one uncommitted edit.
    write(root, "mac")("main.txt");
    git("commit", "-qam", "mac commit");
    write(root, "mac")("wip.txt");

    const files = ["main.txt", "wip.txt", "clean.txt", "new.txt", ".git/hooks/pre-commit"];
    files.forEach(write(cloud, "cloud"));
    const archive = join(temp, "changes.tgz");
    execFileSync("tar", ["-czf", archive, "-C", cloud, ...files]);

    expect(await applyChanges(root, readFileSync(archive), "run", base, temp)).toEqual(["main.txt", "wip.txt"]);
    expect([read("main.txt"), read("wip.txt"), read("clean.txt"), read("new.txt")]).toEqual(["mac", "mac", "cloud", "cloud"]);
    expect([read(".cloudroom/teleport/run/main.txt"), read(".cloudroom/teleport/run/wip.txt")]).toEqual(["cloud", "cloud"]);
    expect(existsSync(join(root, ".git/hooks/pre-commit"))).toBe(false);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

it("Teleport to Local copies top-level and nested files at a drive root and keeps local edits", async () => {
  const temp = mkdtempSync(join(tmpdir(), "cloudroom-teleport-drive-"));
  const root = join(temp, "local");
  // Resolve the project as the volume root, but keep all writes in the temporary folder.
  const realpath = vi.spyOn(fs, "realpath").mockResolvedValueOnce(parse(temp).root);
  const makeDir = fs.mkdir;
  const dirs = vi.spyOn(fs, "mkdir").mockImplementation(async (path, options) => {
    if (path === root) throw Object.assign(new Error("Cannot mkdir a Windows drive root"), { code: "EPERM" });
    return makeDir(path, options);
  });
  try {
    mkdirSync(join(root, ".cloudroom"), { recursive: true });
    mkdirSync(join(root, "docs"));
    mkdirSync(join(temp, "docs"));
    writeFileSync(join(temp, "docs/new.txt"), "cloud");
    writeFileSync(join(temp, "README.md"), "cloud");
    writeFileSync(join(temp, "edited.txt"), "cloud");
    writeFileSync(join(root, "edited.txt"), "local");
    const archive = execFileSync(tarCommand(), ["-czf", "-", "-C", temp, "docs/new.txt", "README.md", "edited.txt"]);
    expect(await applyChanges(root, archive, "run", null, temp)).toEqual(["edited.txt"]);
    expect(readFileSync(join(root, "README.md"), "utf8")).toBe("cloud");
    expect(readFileSync(join(root, "docs/new.txt"), "utf8")).toBe("cloud");
    expect(readFileSync(join(root, "edited.txt"), "utf8")).toBe("local");
    expect(readFileSync(join(root, ".cloudroom/teleport/run/edited.txt"), "utf8")).toBe("cloud");
  } finally {
    dirs.mockRestore();
    realpath.mockRestore();
    rmSync(temp, { recursive: true, force: true });
  }
});

// Windows opens each of these as .git or .cloudroom: GIT~1 is .git's short name, and it drops trailing dots and spaces
// and reads "::$DATA" as the file itself (#3544). A worktree's .git file must not take a cloud "gitdir:" this way.
it.skipIf(process.platform === "win32")("Teleport to Local never writes a name Windows opens as .git or .cloudroom", async () => {
  const temp = mkdtempSync(join(tmpdir(), "cloudroom-teleport-ntfs-"));
  const [root, cloud] = ["mac", "cloud"].map((name) => join(temp, name));
  const planted = ["GIT~1", "sub/Git~2/config", ".git.", "sub/.git .", ".git::$DATA", "CLOUDR~1/plugins.json", ".cloudroom /plugins.json"];
  // Too long for a short name, which has at most 8 characters before its dot.
  const ordinary = ["ok.txt", "docs/git~12345/notes.txt", "CLOUDR~12/a.txt", "sub/.gitignore"];
  try {
    mkdirSync(root);
    writeFileSync(join(root, ".git"), "gitdir: ../repo/.git/worktrees/mac\n");
    for (const path of [...planted, ...ordinary]) {
      mkdirSync(dirname(join(cloud, path)), { recursive: true });
      writeFileSync(join(cloud, path), "gitdir: ./.evil\n");
    }
    const archive = join(temp, "changes.tgz");
    execFileSync(tarCommand(), ["-czf", archive, "-C", cloud, ...planted, ...ordinary]);

    expect(await applyChanges(root, readFileSync(archive), "run", null, temp)).toEqual([]);
    expect(planted.filter((path) => existsSync(join(root, path)))).toEqual([]);
    expect(ordinary.filter((path) => existsSync(join(root, path)))).toEqual(ordinary);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

// Windows can give .git any short name, like GI7F2A~1, and names the file by its long name in its real path. A hard link
// plays that short name here: the same file by another name, which `git status` doesn't list (#3544).
it.skipIf(process.platform === "win32")("Teleport to Local never writes over a worktree's .git file by another name", async () => {
  const temp = mkdtempSync(join(tmpdir(), "cloudroom-teleport-alias-"));
  const [root, cloud, store] = ["mac", "cloud", "store"].map((name) => join(temp, name));
  const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args]).toString().trim();
  try {
    [root, cloud].forEach((folder) => mkdirSync(folder));
    git("init", "-q", "--separate-git-dir", store);
    writeFileSync(join(root, "a.txt"), "base");
    git("add", ".");
    git("commit", "-qm", "base");
    const gitfile = readFileSync(join(root, ".git"), "utf8");
    linkSync(join(root, ".git"), join(root, "GI7F2A~1"));
    mkdirSync(join(store, "info"), { recursive: true });
    writeFileSync(join(store, "info", "exclude"), "GI7F2A~1\n");
    writeFileSync(join(cloud, "GI7F2A~1"), "gitdir: ./.evil\n");
    const archive = join(temp, "changes.tgz");
    execFileSync(tarCommand(), ["-czf", archive, "-C", cloud, "GI7F2A~1"]);

    expect(await applyChanges(root, readFileSync(archive), "run", git("rev-parse", "HEAD"), temp)).toEqual(["GI7F2A~1"]);
    expect(readFileSync(join(root, "GI7F2A~1"), "utf8")).toBe(gitfile);
    expect(readFileSync(join(root, ".cloudroom", "teleport", "run", "GI7F2A~1"), "utf8")).toBe("gitdir: ./.evil\n");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

// Runs cloud commands in a local folder, the way the sandbox's `bash -lc` does. Cloud packing runs on Linux only.
function localCloud(home: string, workspace = home) {
  return {
    runOnVm: async ({ command, stdin }: { command: string; stdin?: string }, _signal?: AbortSignal, bytes?: Uint8Array) => {
      const run = spawnSync("bash", ["-lc", command], { cwd: home, env: { HOME: home, PATH: process.env.PATH }, input: bytes ?? Buffer.from(stdin ?? "", "hex"), encoding: "buffer" });
      return { code: run.status ?? 1, stdout: run.stdout.toString("hex"), stderr: run.stderr.toString("hex"), truncated: false };
    },
    sessionWorkspace: async () => ({ path: workspace, branch: null, head: null }),
  } as unknown as CloudroomClient;
}

it.skipIf(process.platform !== "linux")("Teleport suggests .gitignore for oversized changes only when Git lists the files", async () => {
  const home = await mkdtemp(join(tmpdir(), "teleport-size-"));
  try {
    const workspace = join(home, "project");
    await mkdir(workspace);
    await writeFile(join(workspace, "large.bin"), Buffer.alloc(2 * 1024 ** 2));
    await writeFile(join(workspace, ".gitignore"), "large.bin\n");
    const copy = () => cloudChanges(localCloud(home), workspace, null, Date.now(), 1);
    await expect(copy()).rejects.toMatchObject({
      body: { code: "cloud_changes_too_large", message: expect.not.stringContaining("add them to .gitignore") },
    });

    execFileSync("git", ["init", "-q", workspace]);
    execFileSync("git", ["-C", workspace, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "base"]);
    await writeFile(join(workspace, ".gitignore"), "");
    await expect(copy()).rejects.toThrow("add them to .gitignore");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== "linux")("Teleport removes its archive when the pack response is lost", async () => {
  const home = await mkdtemp(join(tmpdir(), "teleport-lost-response-"));
  try {
    const workspace = join(home, "project");
    await mkdir(workspace);
    await writeFile(join(workspace, "changed.txt"), "cloud work\n");
    const client = localCloud(home);
    const run = client.runOnVm.bind(client);
    let calls = 0;
    client.runOnVm = async (...args) => {
      const result = await run(...args);
      if (calls++ === 0) {
        expect(result.code).toBe(0);
        expect(readdirSync(join(home, ".cache/cloudroom"))).toHaveLength(1);
        throw new Error("Pack response lost");
      }
      return result;
    };
    await expect(cloudChanges(client, workspace, null, Date.now())).rejects.toThrow("Pack response lost");
    expect(readdirSync(join(home, ".cache/cloudroom"))).toEqual([]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === "win32")("A child's blobless clone lands its parent's code and uncommitted changes", async () => {
  const home = await mkdtemp(join(tmpdir(), "fork-code-"));
  const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", join(home, dir), "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { env: { ...process.env, HOME: home }, stdio: "pipe" }).toString().trimEnd();
  const lines = (text: string) => Array.from({ length: 60 }, (_, i) => `${text} ${i}\n`).join("");
  try {
    git(".", "init", "-q", "--bare", "origin.git");
    git("origin.git", "config", "uploadpack.allowFilter", "true");
    git("origin.git", "config", "uploadpack.allowAnySHA1InWant", "true");
    git(".", "clone", "-q", join(home, "origin.git"), "parent");
    await writeFile(join(home, "parent/a"), lines("original line"));
    await writeFile(join(home, "parent/b"), "xyz\n");
    await writeFile(join(home, "parent/c"), "c\n");
    git("parent", "add", "-A");
    git("parent", "commit", "-qm", "c0");
    git("parent", "push", "-q", "origin", "HEAD");
    git(".", "clone", "-q", "--filter=blob:none", `file://${join(home, "origin.git")}`, "child");
    await writeFile(join(home, "parent/b"), "xyzz\n");
    git("parent", "commit", "-qam", "c1");
    git("parent", "push", "-q", "origin", "HEAD");
    await writeFile(join(home, "parent/a"), lines("totally different content"));
    await writeFile(join(home, "parent/b"), "xyzzz\n");
    await writeFile(join(home, "parent/d"), "new\n");
    git("parent", "add", "d");
    await rm(join(home, "parent/c"));

    const code = await sourceCode(localCloud(home), join(home, "parent"), "fork1");
    expect(await landForkCode(localCloud(home, join(home, "child")), { sessionId: "s", transfer: "fork1", code: Promise.resolve(code) })).toBeNull();
    expect(git("child", "rev-parse", "HEAD")).toBe(git("parent", "rev-parse", "HEAD"));
    expect(existsSync(join(home, "child/.git/index.lock"))).toBe(false);
    expect(git("child", "status", "--porcelain").split("\n")).toEqual([" M a", " M b", " D c", "?? d"]);
    for (const file of ["a", "b", "d"]) expect(readFileSync(join(home, "child", file), "utf8")).toBe(readFileSync(join(home, "parent", file), "utf8"));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === "win32")("Teleport packs fail on an unreadable file", async () => {
  const root = await mkdtemp(join(tmpdir(), "teleport-pack-"));
  try {
    await writeFile(join(root, "a.md"), "agents\n");
    await writeFile(join(root, "secret.txt"), "x");
    await chmod(join(root, "secret.txt"), 0o000);
    const pack = (names: string[]) => spawnSync("bash", ["-c", `printf '%s\\0' ${names.join(" ")} | ${packChangesCommand(join(root, "out.tgz"), false)}`], { cwd: root, encoding: "utf8" });
    expect(packChangesCommand("~/x.tgz", false)).toBe("tar -czf ~/x.tgz --null -T -");
    expect(pack(["a.md", "secret.txt"]).status).not.toBe(0);
  } finally {
    await chmod(join(root, "secret.txt"), 0o600).catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== "linux")("Windows Teleport packs dereference links, skip dangling links, and fail on unreadable files", async () => {
  const root = await mkdtemp(join(tmpdir(), "teleport-pack-"));
  try {
    await writeFile(join(root, "a.md"), "agents\n");
    await symlink("a.md", join(root, "link.md"));
    await symlink("missing.md", join(root, "dangling.md"));
    await writeFile(join(root, "secret.txt"), "x");
    await chmod(join(root, "secret.txt"), 0o000);
    const pack = (names: string[]) => spawnSync("bash", ["-c", `printf '%s\\0' ${names.join(" ")} | ${packChangesCommand(join(root, "out.tgz"), true)}`], { cwd: root, encoding: "utf8" });
    expect(pack(["a.md", "link.md", "dangling.md"]).status).toBe(0);
    const listed = spawnSync("tar", ["-tvzf", join(root, "out.tgz")], { encoding: "utf8" }).stdout;
    expect(listed).toMatch(/^-.* link\.md$/m);
    expect(listed).not.toContain("dangling.md");
    expect(pack(["a.md", "secret.txt"]).status).not.toBe(0);
  } finally {
    await chmod(join(root, "secret.txt"), 0o600).catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== "linux")("Teleport to Local stops before switching when a changed cloud file can't be read", async () => {
  const home = await mkdtemp(join(tmpdir(), "teleport-cloud-"));
  try {
    const workspace = join(home, "project");
    await mkdir(workspace);
    spawnSync("git", ["init", "-q", workspace]);
    spawnSync("git", ["-C", workspace, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "base"]);
    await writeFile(join(workspace, "new.txt"), "new\n");
    await writeFile(join(workspace, "secret.txt"), "x");
    await chmod(join(workspace, "secret.txt"), 0o000);
    await expect(cloudChanges(localCloud(home), workspace, null, Date.now())).rejects.toThrow(/secret\.txt/);
    expect(readdirSync(join(home, ".cache/cloudroom"))).toEqual([]);
    await chmod(join(workspace, "secret.txt"), 0o600);
    const changes = await cloudChanges(localCloud(home), workspace, null, Date.now());
    expect(changes.archive.length).toBeGreaterThan(0);
  } finally {
    await chmod(join(home, "project", "secret.txt"), 0o600).catch(() => {});
    await rm(home, { recursive: true, force: true });
  }
});

it("Teleport retries only the interrupted read and counts the file once", async () => {
  const reply = (text: string) => ({ code: 0, stdout: Buffer.from(text).toString("hex"), stderr: "", truncated: false });
  const dropped = new CloudroomError("Bad gateway", 502);
  const runOnVm = vi.fn<CloudroomClient["runOnVm"]>()
    .mockRejectedValueOnce(dropped).mockResolvedValueOnce(reply("3"))
    .mockRejectedValueOnce(dropped).mockResolvedValueOnce(reply("abc"));
  const allowed = { ...allowance(1), signal: new AbortController().signal };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const file = download({ runOnVm } as unknown as CloudroomClient, "a", allowed);
    await vi.runAllTimersAsync();
    expect(await file).toEqual(Buffer.from("abc"));
    expect(allowed.bytes).toBe(1024 * 1024 - 3);
    const commands = runOnVm.mock.calls.map(([input]) => input.command);
    expect(commands).toEqual([expect.stringContaining("wc -c"), commands[0], expect.stringContaining("tail -c"), commands[2]]);
  } finally {
    vi.useRealTimers();
  }
});

it("cancelling Teleport clears a pending retry without another read", async () => {
  const reads = new AbortController();
  const runOnVm = vi.fn().mockRejectedValue(new CloudroomError("Bad gateway", 502));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const file = download({ runOnVm } as unknown as CloudroomClient, "a", { ...allowance(), signal: reads.signal });
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    reads.abort();
    await expect(file).rejects.toMatchObject({ name: "AbortError" });
    expect(vi.getTimerCount()).toBe(0);
    expect(runOnVm).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it("a replaced Core can't make downloads hold more than their sizes, shared allowance, and JSON values", async () => {
  // `wc -c` reports `size`, and each piece holds `piece` bytes.
  const cloud = (size: string, piece: number) => async (command: string) => command.startsWith("[ -f") ? Buffer.from(`${size}\n`) : Buffer.alloc(piece);
  const client = {} as CloudroomClient;
  await expect(download(client, "a", undefined, cloud("", 0))).rejects.toThrow("no valid size");
  await expect(download(client, "a", undefined, cloud("0", 0))).resolves.toHaveLength(0);
  await expect(download(client, "a", undefined, cloud("10", 9))).rejects.toThrow("only part of a");
  await expect(download(client, "a", undefined, cloud("Infinity", 0))).rejects.toThrow("no valid size");
  await expect(download(client, "a", undefined, cloud(String(2 ** 40), 0))).rejects.toThrow("a is over the 1024 MB limit.");
  await expect(download(client, "a", undefined, cloud("10", 11))).rejects.toThrow("more of a than was asked for");
  const allowed = allowance(1);
  expect((await download(client, "a", allowed, cloud("700000", 700_000))).length).toBe(700_000);
  await expect(download(client, "b", allowed, cloud("700000", 700_000))).rejects.toThrow("b is over the 1 MB limit.");
  const parents = Buffer.from(Array.from({ length: 65 }, (_, i) => `/parent-${i}.jsonl`).join("\n")).toString("hex");
  const lineage = { runOnVm: async () => ({ code: 0, stdout: parents, stderr: "", truncated: false }) } as unknown as CloudroomClient;
  await expect(codexLineage(lineage, "/fork.jsonl")).rejects.toThrow("too many parents");
  // Tiny JSON values far inside the byte limit, in one line or spread over a file's lines.
  const tiny = `[${"{},".repeat(3_000_000)}{}]`, parse = conversationParser();
  parse(tiny);
  parse(tiny);
  expect(() => parse(tiny)).toThrow("too complex");
  expect(() => conversationParser()(`[${tiny},${tiny},${tiny}]`)).toThrow("too complex");
});

it("CRLF checkouts are found in every spelling Git accepts", async () => {
  const repo = await mkdtemp(join(tmpdir(), "autocrlf-"));
  try {
    spawnSync("git", ["init", "-q", repo]);
    for (const [value, crlf] of [["true", true], ["yes", true], ["on", true], ["1", true], ["True", true], ["input", false], ["false", false]] as const) {
      spawnSync("git", ["-C", repo, "config", "core.autocrlf", value]);
      expect(await checksOutCrlf(repo), value).toBe(crlf);
    }
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== "linux")("A folder link round-trips to Mac and Linux, and stops a Windows Teleport with its path", async () => {
  const home = await mkdtemp(join(tmpdir(), "teleport-folder-link-"));
  try {
    const workspace = join(home, "project");
    const mac = join(home, "mac");
    for (const folder of [workspace, mac]) {
      await mkdir(folder);
      spawnSync("git", ["init", "-q", folder]);
      spawnSync("git", ["-C", folder, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "base"]);
    }
    await mkdir(join(workspace, "docs"));
    await writeFile(join(workspace, "docs", "a.md"), "a\n");
    await symlink("docs", join(workspace, "docs-link"));

    const changes = await cloudChanges(localCloud(home), workspace, null, Date.now());
    expect(await applyChanges(mac, changes.archive, "run", null, home)).toEqual([]);
    expect(readlinkSync(join(mac, "docs-link"))).toBe("docs");
    expect(readFileSync(join(mac, "docs-link", "a.md"), "utf8")).toBe("a\n");

    const windows = spawnSync("bash", ["-c", `printf '%s\\0' docs/a.md docs-link | ${packChangesCommand(join(home, "out.tgz"), true)}`], { cwd: workspace, encoding: "utf8" });
    expect(windows.status).not.toBe(0);
    expect(windows.stderr).toContain("docs-link is a folder link");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== "linux")("A Windows Teleport refuses a link out of the project before switching", async () => {
  const home = await mkdtemp(join(tmpdir(), "teleport-outside-link-"));
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  try {
    const workspace = join(home, "project");
    await mkdir(workspace);
    spawnSync("git", ["init", "-q", workspace]);
    spawnSync("git", ["-C", workspace, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "base"]);
    await writeFile(join(home, "credentials.json"), "secret\n");
    await writeFile(join(workspace, "a.md"), "a\n");
    await symlink("a.md", join(workspace, "inside.md"));
    await symlink(join(home, "credentials.json"), join(workspace, "notes.txt"));

    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    await expect(cloudChanges(localCloud(home), workspace, null, Date.now())).rejects.toThrow(
      "notes.txt points outside the project",
    );
    await rm(join(workspace, "notes.txt"));
    const changes = await cloudChanges(localCloud(home), workspace, null, Date.now());
    Object.defineProperty(process, "platform", platform);
    const mac = join(home, "mac");
    await mkdir(mac);
    expect(await applyChanges(mac, changes.archive, "run", null, home)).toEqual([]);
    expect(readFileSync(join(mac, "inside.md"), "utf8")).toBe("a\n");
  } finally {
    Object.defineProperty(process, "platform", platform);
    await rm(home, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== "linux")("Mac Teleport skips absorbed AppleDouble metadata but copies real ._ files", async () => {
  const temp = mkdtempSync(join(tmpdir(), "cloudroom-teleport-mac-"));
  const root = join(temp, "local");
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  try {
    mkdirSync(root);
    mkdirSync(join(temp, "docs"));
    const files = ["docs/note", "docs/._note", "docs/._.", "docs/draft", "docs/._draft"];
    for (const file of files) writeFileSync(join(temp, file), file);
    const archive = execFileSync("tar", ["-czf", "-", "-C", temp, ...files]);
    // macOS tar can list sidecars but fold them into the file and folder on extraction.
    writeFileSync(join(temp, "tar"), `#!/bin/sh
if [ "$1" = -xzf ]; then set -- "$@" --exclude=docs/._note --exclude=docs/._.; fi
exec /usr/bin/tar "$@"
`, { mode: 0o755 });
    vi.stubEnv("PATH", temp + ":" + process.env.PATH);
    Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
    await applyChanges(root, archive, "run", null, temp);
    expect(readFileSync(join(root, "docs/note"), "utf8")).toBe("docs/note");
    expect(readFileSync(join(root, "docs/._draft"), "utf8")).toBe("docs/._draft");
  } finally {
    Object.defineProperty(process, "platform", platform);
    vi.unstubAllEnvs();
    rmSync(temp, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== "linux")("Windows Teleport preserves UTF-8 filenames despite tar escapes and rejects duplicate entries", async () => {
  const temp = mkdtempSync(join(tmpdir(), "cloudroom-teleport-locale-"));
  const root = join(temp, "local"), name = "docs/中文.md";
  try {
    mkdirSync(root);
    mkdirSync(join(temp, "docs"));
    writeFileSync(join(temp, name), "cloud");
    // GNU tar in the C locale prints octal escapes even though extraction preserves the name.
    vi.stubEnv("LC_ALL", "C");
    const pack = (...files: string[]) => execFileSync("bash", ["-c", packChangesCommand("-", true)], { cwd: temp, input: files.join("\0") + "\0" });
    const archive = pack(name);
    // Windows tar needs the UTF-8 PAX path to extract the file under its original name.
    expect(gunzipSync(archive).includes(" path=" + name + "\n")).toBe(true);
    await applyChanges(root, archive, "run", null, temp);
    expect(readFileSync(join(root, name), "utf8")).toBe("cloud");
    await expect(applyChanges(root, pack(name, name), "twins", null, temp)).rejects.toThrow("are the same file");
    // Windows tar would rename this to what_.md and could overwrite a different file.
    writeFileSync(join(temp, "what?.md"), "other");
    expect(() => pack(name, "what?.md")).toThrow("what?.md");
  } finally {
    vi.unstubAllEnvs();
    rmSync(temp, { recursive: true, force: true });
  }
});

it("Teleport to Local never overwrites a dirty file it reaches by another spelling", async () => {
  const windows = process.platform === "win32";
  const temp = mkdtempSync(join(tmpdir(), "cloudroom-teleport-spelling-"));
  const root = join(temp, "mac");
  const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args]).toString().trim();
  const pack = (archive: string, files: Record<string, string>) => {
    const args = ["-czf", archive];
    for (const [index, [path, text]] of Object.entries(files).entries()) {
      const cloud = join(temp, `cloud${index}`);
      mkdirSync(dirname(join(cloud, path)), { recursive: true });
      writeFileSync(join(cloud, path), text);
      args.push("-C", cloud, path);
    }
    execFileSync(tarCommand(), args);
    return readFileSync(archive);
  };
  try {
    mkdirSync(join(root, "src"), { recursive: true });
    git("init", "-q");
    writeFileSync(join(root, "src", "Foo.ts"), "base");
    if (!windows) symlinkSync("src", join(root, "alias"));
    git("add", ".");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(root, "src", "Foo.ts"), "mac");

    const incoming = windows ? "src/foo.ts" : "alias/Foo.ts";
    expect(await applyChanges(root, pack(join(temp, "one.tgz"), { [incoming]: "cloud" }), "run", base, temp)).toHaveLength(1);
    expect(readFileSync(join(root, "src", "Foo.ts"), "utf8")).toBe("mac");
    expect(readFileSync(join(root, ".cloudroom", "teleport", "run", incoming), "utf8")).toBe("cloud");

    const twins: Record<string, string> = windows ? { "src/new.ts": "a", "src/NEW.ts": "b" } : { "alias/new.ts": "a", "src/new.ts": "b" };
    await expect(applyChanges(root, pack(join(temp, "two.tgz"), twins), "twins", base, temp)).rejects.toThrow("are the same file");
    expect(existsSync(join(root, "src", "new.ts"))).toBe(false);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === "win32")("Teleport to Local ignores a cloud .cloudroom link and never writes outside the project", async () => {
  const temp = mkdtempSync(join(tmpdir(), "cloudroom-teleport-link-"));
  const [root, cloud, outside] = ["mac", "cloud", "outside"].map((name) => join(temp, name));
  try {
    [root, cloud, outside].forEach((folder) => mkdirSync(folder));
    writeFileSync(join(root, "a.txt"), "mac");
    writeFileSync(join(cloud, "a.txt"), "cloud");
    symlinkSync(outside, join(cloud, ".cloudroom"));
    // An extra "./" must not hide the link.
    const archive = join(temp, "changes.tgz");
    execFileSync(tarCommand(), ["-czf", archive, "-C", cloud, "././.cloudroom", "a.txt"]);

    expect(await applyChanges(root, readFileSync(archive), "run", null, temp)).toHaveLength(1);
    expect(readdirSync(outside)).toEqual([]);
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("mac");
    expect(readFileSync(join(root, ".cloudroom", "teleport", "run", "a.txt"), "utf8")).toBe("cloud");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

it("Antigravity's saved workspace moves to the Local folder, so its commands run there (#2453)", () => {
  // trajectory_metadata_blob of a conversation agy 1.5.12 started in /tmp/agyrepro/code.
  const cloud = Buffer.from("0a1d0a1966696c653a2f2f2f746d702f616779726570726f2f636f64651a00120c08f1f68cd8061089aebd87021a2437343332333835392d343136312d346462642d626235332d313836393735363933656530322436633133633163352d313363642d343635662d386165362d3662626162623166616163363a1966696c653a2f2f2f746d702f616779726570726f2f636f646592011364656661756c742d636c692d70726f6a656374", "hex");
  const id = "6c13c1c5-13cd-465f-8ae6-6bbabb1faac6";
  const to = process.platform === "win32" ? "C:\\Users\\me\\my project" : "/Users/me/my project";
  const local = moveAntigravityWorkspace(cloud, "/tmp/agyrepro/code", to);
  expect(local.toString("latin1").split(pathToFileURL(to).href).length).toBe(3);
  expect(local.toString("latin1")).not.toContain("agyrepro");
  expect(local.toString("latin1")).toContain("$" + id + ":"); // the rest is untouched
  expect(local.toString("latin1").endsWith("\x92\x01\x13default-cli-project")).toBe(true);
  expect(moveAntigravityWorkspace(cloud, "/tmp/agyrepro/co", "/elsewhere")).toEqual(cloud);
  // Without `from`, the first saved folder moves (#3060); one already there, or all of /, stays as it came.
  expect(moveAntigravityWorkspace(cloud, undefined, to)).toEqual(local);
  expect(moveAntigravityWorkspace(local, undefined, to)).toEqual(local);
  const root = Buffer.from("3a0866696c653a2f2f2f", "hex"); // field 7: file:///
  expect(moveAntigravityWorkspace(root, undefined, to)).toEqual(root);
  // A 10-byte varint (a negative int64) is valid protobuf and is kept as it came.
  const negative = Buffer.from([0x08, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01]);
  expect(moveAntigravityWorkspace(Buffer.concat([negative, cloud]), "/tmp/agyrepro/code", to)).toEqual(Buffer.concat([negative, local]));

  // Only the exact agy table without triggers or foreign keys, holding a blob up to 1 MiB, is written. Else it stays as it came.
  const temp = mkdtempSync(join(tmpdir(), "cloudroom-agy-"));
  try {
    const install = (name: string, steps: string, data: Buffer | string = cloud, trigger = "") => {
      const file = join(temp, `${name}.db`), db = new DatabaseSync(file);
      db.exec('CREATE TABLE `trajectory_metadata_blob` (`id` text DEFAULT "main",`data` blob,PRIMARY KEY (`id`))');
      db.exec(`CREATE TABLE \`trajectory_meta\` (\`trajectory_id\` text,\`cascade_id\` text,PRIMARY KEY (\`trajectory_id\`)); CREATE TABLE steps (${steps}); ${trigger}`);
      db.prepare("INSERT INTO trajectory_meta VALUES ('t', ?)").run(id);
      db.prepare("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)").run(data);
      db.prepare("INSERT INTO steps (idx) VALUES (0)").run();
      const read = () => db.prepare("SELECT hex(data) data, (SELECT count(*) FROM steps) steps FROM trajectory_metadata_blob").get();
      const before = read();
      db.close();
      moveAntigravityConversation(file, id, "/tmp/agyrepro/code", to);
      const check = new DatabaseSync(file);
      try { return { before, after: check.prepare("SELECT hex(data) data, (SELECT count(*) FROM steps) steps FROM trajectory_metadata_blob").get() }; }
      finally { check.close(); }
    };
    expect(install("agy", "idx integer").after).toEqual({ data: local.toString("hex").toUpperCase(), steps: 1 });
    const kept = [
      install("trigger", "idx integer", cloud, "CREATE TRIGGER t AFTER UPDATE ON trajectory_metadata_blob BEGIN INSERT INTO steps VALUES (1); END;"),
      install("index", "idx integer", cloud, "CREATE INDEX big ON trajectory_metadata_blob(zeroblob(1000)) WHERE data != x'00';"),
      install("foreign-key", "idx integer, main text REFERENCES trajectory_metadata_blob(id) ON UPDATE CASCADE"),
      install("big-blob", "idx integer", Buffer.concat([cloud, Buffer.from([0x9a, 0x06, 0x80, 0x80, 0x40]), Buffer.alloc(1 << 20)])),
      install("text", "idx integer", "file:///tmp/agyrepro/code\0" + "x".repeat(2 << 20)),
    ];
    for (const { before, after } of kept) expect(after).toEqual(before);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

it("Cloud chat file copies go only where no sandbox can write, never through a link planted where they used to go", async () => {
  await withTestHarness(async (harness) => {
    const temp = mkdtempSync(join(tmpdir(), "cloudroom-chat-copies-"));
    try {
      const dataDir = join(temp, "data");
      const host = seedHost(harness.deps);
      openSession(harness.deps.db, { hostId: host.id, instanceId: "instance-1", hostName: "Test Host", dataDir, protocolVersion: HOST_DAEMON_PROTOCOL_VERSION, heartbeatIntervalMs: 5_000, leaseTimeoutMs: 30_000 });
      seedPrimaryHost(harness.deps, host.id);
      // The host daemon makes it at startup.
      ensureDataPrivateDir(dataDir, CHAT_FILE_COPIES_DIR_NAME);
      const threadId = "thr_cloudcopies";
      // The sandbox (a local folder here) shows an image.
      const image = join(temp, "sandbox", "shot.png");
      mkdirSync(dirname(image), { recursive: true });
      writeFileSync(image, "image");
      const sandbox = {
        runOnVm: async (input: { command: string }) => {
          const result = spawnSync("bash", ["-c", input.command]);
          return { code: result.status ?? 1, stdout: result.stdout.toString("hex"), stderr: result.stderr.toString("hex"), truncated: false };
        },
      } as unknown as CloudroomClient;
      const threadClient = vi.spyOn(cloudroom(harness.deps), "threadClient").mockResolvedValue(sandbox);
      // A sandboxed Local agent can write thread storage: it links a folder on the way to where this copy used to go.
      const outside = join(temp, "outside");
      mkdirSync(outside);
      const old = join(dataDir, "thread-storage", threadId, "Cloud files");
      mkdirSync(old, { recursive: true });
      symlinkSync(outside, join(old, image.split(sep)[1]!));

      // The sandbox goes away after one image (two calls: size, then bytes): the turn's last reply's image is the one saved.
      const earlier = join(temp, "sandbox", "earlier.png");
      writeFileSync(earlier, "earlier");
      let calls = 0;
      const lost = { runOnVm: async (input: { command: string }) => { if (++calls > 2) throw new Error("disconnected"); return sandbox.runOnVm(input as never); } } as unknown as CloudroomClient;
      threadClient.mockResolvedValueOnce(lost);
      await saveCloudImages(harness.deps, threadId, [`![Earlier](${earlier})`, `![Shot](${image})`]);
      expect(readdirSync(outside)).toEqual([]);
      expect(readFileSync(chatFileCopyPath(dataDir, threadId, image)!, "utf8")).toBe("image");
      expect(existsSync(chatFileCopyPath(dataDir, threadId, earlier)!)).toBe(false);
      // A copy that can be shown spares the sandbox a wake.
      await expect(cloudFile(harness.deps, threadId, image)).resolves.toEqual(Buffer.from("image"));
      expect(threadClient).toHaveBeenLastCalledWith(threadId, false);

      // A copy that can't be read or saved: the sandbox wakes, and the downloaded file still shows.
      rmSync(join(dataDir, CHAT_FILE_COPIES_DIR_NAME), { recursive: true });
      writeFileSync(join(dataDir, CHAT_FILE_COPIES_DIR_NAME), "not a folder");
      await expect(cloudFile(harness.deps, threadId, image)).resolves.toEqual(Buffer.from("image"));
      expect(threadClient).toHaveBeenLastCalledWith(threadId, true);
      expect(readdirSync(outside)).toEqual([]);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });
});

it.skipIf(process.platform !== "linux")("Teleport to Local lands a monorepo package's Cloud changes at their real repo paths (#626)", async () => {
  const home = await mkdtemp(join(tmpdir(), "teleport-monorepo-"));
  const mac = join(home, "mac"), cloud = join(home, "cloud"), pkg = join(mac, "gems/pkg");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args]).toString().trim();
  const write = (folder: string, text: string) => (path: string) => {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), text);
  };
  try {
    mkdirSync(mac);
    git(mac, "init", "-q");
    ["gems/pkg/lib/x.rb", "gems/other/y.rb"].forEach(write(mac, "base"));
    git(mac, "add", ".");
    git(mac, "commit", "-qm", "base");
    // The Cloud clone holds the whole repo; the Mac project is the gems/pkg folder, with an uncommitted edit next door.
    execFileSync("git", ["clone", "-q", mac, cloud]);
    ["gems/pkg/lib/x.rb", "gems/other/y.rb", ".github/ci.yml", "gems/pkg/.cloudroom/planted"].forEach(write(cloud, "cloud"));
    write(mac, "mac")("gems/other/y.rb");

    const place = (await repoPlace(pkg))!;
    expect(place.prefix).toBe("gems/pkg/");
    const changes = await cloudChanges(localCloud(home), cloud, git(pkg, "rev-parse", "HEAD"), Date.now(), undefined, "https://github.com/acme/app");
    expect(changes.top).toBe(true);
    expect(await applyChanges(pkg, changes.archive, "run", changes.base, home, place.top)).toEqual(["gems/other/y.rb"]);
    const read = (path: string) => readFileSync(join(mac, path), "utf8");
    expect([read("gems/pkg/lib/x.rb"), read(".github/ci.yml"), read("gems/other/y.rb")]).toEqual(["cloud", "cloud", "mac"]);
    expect(read("gems/pkg/.cloudroom/teleport/run/gems/other/y.rb")).toBe("cloud");
    expect([existsSync(join(pkg, "gems")), existsSync(join(pkg, ".cloudroom/planted"))]).toEqual([false, false]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== "linux")("Teleport to Local lands a Cloud-only edit after an unrelated Local commit (#3323)", async () => {
  const home = await mkdtemp(join(tmpdir(), "teleport-local-commit-"));
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { env: { ...process.env, HOME: home } }).toString().trim();
  const mac = join(home, "mac"), cloud = join(home, "cloud");
  try {
    git(home, "init", "-q", "--bare", "origin.git");
    git(join(home, "origin.git"), "config", "uploadpack.allowFilter", "true");
    git(home, "clone", "-q", join(home, "origin.git"), "mac");
    ["a.txt", "b.txt", "both.txt", "hidden.txt"].forEach((name) => writeFileSync(join(mac, name), "base\n"));
    git(home, "init", "-q", "lib");
    git(join(home, "lib"), "commit", "-q", "--allow-empty", "-m", "lib");
    git(mac, "-c", "protocol.file.allow=always", "submodule", "add", "-q", join(home, "lib"), "sub");
    git(mac, "add", ".");
    git(mac, "commit", "-qm", "base");
    git(mac, "push", "-q", "origin", "HEAD");
    git(home, "clone", "-q", "--filter=blob:none", `file://${join(home, "origin.git")}`, "cloud");
    rmSync(join(cloud, "sub"), { recursive: true });
    writeFileSync(join(cloud, "sub"), "cloud\n");
    ["a.txt", "both.txt", "hidden.txt"].forEach((name) => writeFileSync(join(cloud, name), "cloud\n"));
    ["b.txt", "both.txt"].forEach((name) => writeFileSync(join(mac, name), "mac\n"));
    git(mac, "commit", "-qam", "unpushed mac commit");
    // A file Git ignores only on the Mac, or whose edits skip-worktree hides, has nothing to prove it unchanged: set aside.
    writeFileSync(join(mac, ".git/info/exclude"), "notes.local\n");
    writeFileSync(join(mac, "hidden.txt"), "mac\n");
    git(mac, "update-index", "--skip-worktree", "hidden.txt");
    writeFileSync(join(mac, "notes.local"), "mac\n");
    writeFileSync(join(cloud, "notes.local"), "cloud\n");

    const changes = await cloudChanges(localCloud(home), cloud, await localCommits(mac), Date.now());
    expect(changes.base).toBe(git(mac, "rev-parse", "HEAD~1"));
    expect(await applyChanges(mac, changes.archive, "run", changes.base, home, mac, changes.older)).toEqual(["both.txt", "hidden.txt", "sub", "notes.local"]);
    expect(["a.txt", "b.txt", "both.txt", "hidden.txt", "notes.local"].map((name) => readFileSync(join(mac, name), "utf8"))).toEqual(["cloud\n", "mac\n", "mac\n", "mac\n", "mac\n"]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== "linux").each(["process_lost", "failed"])("rescues a %s Pi session only without an active request, never a closed session (#4397)", async (state) => {
  await withTestHarness(async (harness) => {
    const { deps, db } = harness;
    const folder = deps.config.dataDir;
    const { host, project, thread } = seedThreadFixture(harness, { environment: { path: folder }, thread: { providerId: "pi" } });
    seedPrimaryHost(deps, host.id);
    db.update(projectSources).set({ path: folder }).where(eq(projectSources.projectId, project.id)).run();
    db.update(threads).set({ executionTarget: "cloud", environmentId: null, status: "error" }).where(eq(threads.id, thread.id)).run();
    db.insert(cloudroomThreads).values({ threadId: thread.id, coreUrl: "http://core", startRequestId: "start", sessionId: "cr_pi", nativeId: "native", model: "local/qwen", reasoning: "high" }).run();
    seedTurnStarted(deps, { threadId: thread.id, turnId: "turn", providerThreadId: "native" });
    const home = join(folder, "cloud");
    const sessions = join(home, ".pi/agent/sessions");
    await mkdir(sessions, { recursive: true });
    await mkdir(join(home, "repo"));
    await writeFile(join(sessions, "chat.jsonl"), '{"type":"session","id":"native","cwd":"/cloud"}\n');
    const client = Object.assign(localCloud(home, join(home, "repo")), {
      session: vi.fn().mockResolvedValueOnce({ state: "closed", current_request: null })
        .mockResolvedValueOnce({ state, current_request: "running" }).mockResolvedValue({ state, current_request: null }),
      close: vi.fn().mockResolvedValue({}),
    });
    const service = cloudroom(deps);
    vi.spyOn(service, "teleportClient").mockResolvedValue(client);
    const frozen = { id: "move", check: vi.fn(), end: vi.fn() };
    const freeze = vi.spyOn(service, "freezeForTeleport").mockResolvedValue(frozen);
    const gone = new CloudroomError("Cloudroom rejected the request (HTTP 409): process unavailable; history does not restore execution", 409);
    vi.spyOn(service, "control").mockRejectedValue(Object.assign(new ApiError(409, "cloudroom_unavailable", gone.message), { cause: gone }));
    const signedIn = { website: "http://127.0.0.1:1", userId: "acct", token: "t" };
    const account = vi.spyOn(service.sandboxes, "account").mockResolvedValue(signedIn);
    const markLocal = vi.spyOn(service.sandboxes, "markLocal").mockResolvedValue(true);
    const recheck = vi.spyOn(service.sandboxes, "recheckReach");
    const move = () => harness.app.request(`/api/v1/cloudroom/threads/${thread.id}/teleport`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "local" }) });
    vi.stubEnv("ROOM_PI_BRIDGE_SESSION_DIR", folder);
    try {
      expect((await move()).status).toBe(409);
      expect((await move()).status).toBe(409);
      // Another account signed in mid-move: the move can't be saved under the first, so it stays in Cloud (#5304).
      freeze.mockImplementationOnce(async () => { account.mockResolvedValue({ ...signedIn, userId: "other" }); return frozen; });
      expect(await (await move()).json()).toMatchObject({ code: "teleport_unavailable" });
      account.mockResolvedValue(signedIn);
      expect(client.close).not.toHaveBeenCalled();
      expect(getThread(db, thread.id)?.executionTarget).toBe("cloud");
      expect(binding(db, thread.id)?.sessionId).toBe("cr_pi");
      const result = await move();
      expect(result.status, await result.text()).toBe(200);
      expect(JSON.parse(readFileSync(join(folder, "native.jsonl"), "utf8"))).toMatchObject({ id: "native", cwd: folder });
      expect(getThread(db, thread.id)).toMatchObject({ executionTarget: "local", status: "idle" });
      // Asked by the landing itself, not by its send, which can wait behind another move (#5871).
      expect(recheck).toHaveBeenCalledOnce();
      expect(client.close).toHaveBeenCalledWith("cr_pi", expect.any(String), "move");
      await vi.waitFor(() => expect(markLocal).toHaveBeenCalledWith(thread.id, "cr_pi", "acct"));
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

// A teammate (docs/scopes/organizations.md#multiplayer-threads) typed in the owner's Cloud thread while its agent worked,
// so the message waits in Core's queue, with the owner's and two of its subagents' (#5871).
async function teammateQueue(harness: TestAppHarness, reach: SandboxReach | null) {
  const { deps, db } = harness;
  const folder = deps.config.dataDir;
  const { host, project, thread } = seedThreadFixture(harness, { environment: { path: folder }, thread: { providerId: "pi" } });
  seedPrimaryHost(deps, host.id);
  db.update(projectSources).set({ path: folder }).where(eq(projectSources.projectId, project.id)).run();
  db.update(threads).set({ executionTarget: "cloud", environmentId: null, status: "idle" }).where(eq(threads.id, thread.id)).run();
  db.insert(cloudroomThreads).values({ threadId: thread.id, coreUrl: `sandbox:${thread.id}`, startRequestId: "start", sessionId: "cr_pi", nativeId: "native", model: "local/qwen", reasoning: "high" }).run();
  seedThreadRuntimeState(deps, { threadId: thread.id, environmentId: null, model: "local/qwen", providerThreadId: "native" });
  seedTurnStarted(deps, { threadId: thread.id, turnId: "turn", providerThreadId: "native" });
  // As the owner's app saves them from Core's receipts: the teammate's came first.
  const queued = [
    [`guest_${randomUUID()}`, "Sam: tidy the README"],
    [`app_0a1b2c3d4e5f_guest_queued-${"a".repeat(32)}`, "Sam: check the docs"],
    ["app_mac1_owner", "Owner: ship it"],
    ["relay_kid1", "[Cloudroom] Message from thread_kid: run the script"],
    ["notice_thr_kid_r1", "[Cloudroom] Child thread thr_kid completed: done"],
  ] as const;
  queued.forEach(([id, text], index) => db.insert(cloudroomCommands).values({ id, threadId: thread.id, command: "prompt", input: JSON.stringify({ text }), state: "accepted", createdAt: index + 1 }).run());
  const home = join(folder, "cloud");
  const sessions = join(home, ".pi/agent/sessions");
  await mkdir(sessions, { recursive: true });
  await mkdir(join(home, "repo"));
  await writeFile(join(sessions, "chat.jsonl"), '{"type":"session","id":"native","cwd":"/cloud"}\n');
  const client = Object.assign(localCloud(home, join(home, "repo")), {
    session: vi.fn().mockResolvedValue({ state: "idle", current_request: null }),
    close: vi.fn().mockResolvedValue({}),
  });
  const service = cloudroom(deps);
  vi.spyOn(service, "teleportClient").mockResolvedValue(client);
  vi.spyOn(service, "freezeForTeleport").mockResolvedValue({ id: "move", check: vi.fn(), end: vi.fn() });
  vi.spyOn(service, "control").mockResolvedValue();
  const account = vi.spyOn(service.sandboxes, "account").mockResolvedValue({ website: "http://127.0.0.1:1", userId: "acct", token: "t" });
  vi.spyOn(service.sandboxes, "markLocal").mockResolvedValue(true);
  const asked = vi.spyOn(service.sandboxes, "sandboxReach").mockImplementation(async () => {
    if (!reach) throw new Error("The website is unavailable.");
    return reach;
  });
  vi.stubEnv("ROOM_PI_BRIDGE_SESSION_DIR", folder);
  const move = () => harness.app.request(`/api/v1/cloudroom/threads/${thread.id}/teleport`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "local" }) });
  return { thread, queued, account, asked, move };
}

// Teleport to Local moves the teammate's message, but only the owner's click runs it on this computer. In a thread a
// teammate may steer, or one the website can't answer for, nothing queued runs by itself: its agent has root in its
// sandbox, so its Core can make up any queued message, also one that reads as the owner's.
it.skipIf(process.platform !== "linux").each([
  ["no teammate may steer", { keys: null, environment: null, allowMac: true }, ["Owner: ship it", "[Cloudroom] Message from thread_kid: run the script", "[Cloudroom] Child thread thr_kid completed: done"]],
  ["a teammate may steer", { keys: null, environment: null, allowMac: false, guest: true }, []],
  ["the website can't answer for", null, []],
] as const)("Teleport to Local runs queued messages of a thread %s only as the owner allows", async (_, reach, runs) => {
  await withTestHarness(async (harness) => {
    const { deps, db } = harness;
    const { thread, queued, asked, move } = await teammateQueue(harness, reach);
    try {
      const moved = await move();
      expect(moved.status, await moved.text()).toBe(200);
      expect(getThread(db, thread.id)).toMatchObject({ executionTarget: "local" });
      expect(asked).toHaveBeenCalledWith(thread.id, true, false);
      await runQueuedMessageDispatch(deps, { kind: "thread-ready", threadId: thread.id });
      const text = (row: { content: string }) => (JSON.parse(row.content) as { text: string }[])[0]!.text;
      const left = listQueuedThreadMessages(db, thread.id).map((row) => [text(row), row.failureReason]);
      // Each one moved, in order, and the first that may run by itself was sent. The rest wait for Send now.
      expect(left).toEqual(queued.map(([, message]) => message as string).filter((message) => message !== runs[0])
        .map((message) => [message, (runs as readonly string[]).includes(message) ? null : expect.stringContaining("Send now")]));
      expect(left[0]).toEqual(["Sam: tidy the README", expect.stringContaining("teammate")]);
      const submitted = (queued: { command: { type: string; threadId?: string } }) => queued.command.type === "turn.submit" && queued.command.threadId === thread.id;
      // After the agent-only Teleport note (#1818).
      const sent = async () => ((await waitForQueuedCommand(harness, submitted)).command as unknown as { input: { text?: string }[] }).input.map((part) => part.text);
      if (runs.length) return expect(await sent()).toEqual([expect.stringContaining("[Teleport to Local]"), runs[0]]);
      await expect(waitForQueuedCommand(harness, submitted, 300)).rejects.toThrow(/Timed out/);
      // Moving the queue back to Cloud would replace the guest IDs with fresh Teleport IDs.
      const back = await harness.app.request(`/api/v1/cloudroom/threads/${thread.id}/teleport`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "check" }) });
      expect(await back.json()).toEqual(expect.objectContaining({ code: "teleport_queue_guest" }));
      // Clicking Send now authorizes the message without making the owner its author.
      const message = reach ? "Owner: ship it" : "Sam: check the docs";
      const chosen = listQueuedThreadMessages(db, thread.id).find((row) => text(row) === message)!;
      const click = await harness.app.request(`/api/v1/threads/${thread.id}/queued-messages/${chosen.id}/send`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mode: "auto" }) });
      expect(click.status, await click.text()).toBe(200);
      expect(await sent()).toEqual([expect.stringContaining("[Teleport to Local]"), message]);
      const turn = listThreadEventRows(db, { threadId: thread.id, types: ["client/turn/requested"] }).at(-1);
      expect(turn?.data).toMatchObject({ initiator: "user" });
      expect((turn?.data as Record<string, unknown>).guest).toBe(reach ? undefined : true);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

// A switch cancels the website's answer: the move's save, right after, sees the other account, as in #5304.
it.skipIf(process.platform !== "linux")("Teleport to Local stops when the account changes while the website answers for teammates", async () => {
  await withTestHarness(async (harness) => {
    const { thread, account, asked, move } = await teammateQueue(harness, null);
    asked.mockImplementation(async () => {
      account.mockResolvedValue({ website: "http://127.0.0.1:1", userId: "other", token: "t" });
      throw new CloudroomError("The Cloudroom account changed. Try again.");
    });
    try {
      const moved = await move();
      expect(await moved.json()).toMatchObject({ code: "teleport_unavailable", message: expect.stringContaining("account changed") });
      expect(getThread(harness.db, thread.id)).toMatchObject({ executionTarget: "cloud" });
      expect(binding(harness.db, thread.id)?.sessionId).toBe("cr_pi");
      expect(listQueuedThreadMessages(harness.db, thread.id)).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
