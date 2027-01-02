import { appendFile, chmod, link, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, truncate, utimes, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { captureTeleport } from "../../src/command-handlers/teleport.js";

const state = vi.hoisted(() => ({ workspace: "" }));
vi.mock("../../src/workspace-resolution.js", () => ({
  requireResolvedWorkspaceForCommand: async () => ({ workspace: { path: state.workspace } }),
}));

let root = "";
const previousConfig = process.env.CLAUDE_CONFIG_DIR;
const nativeId = "11111111-2222-3333-4444-555555555555";
const image = Buffer.from("png-bytes").toString("base64");

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "teleport-capture-"));
  state.workspace = join(root, "workspace");
  await mkdir(state.workspace);
  process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
  await mkdir(join(root, "claude", "projects", "workspace"), { recursive: true });
  const message = { type: "user", uuid: "u1", sessionId: nativeId, message: { role: "user", content: [{ type: "text", text: "look" }, { type: "image", source: { type: "base64", media_type: "image/png", data: image } }] } };
  await writeFile(join(root, "claude", "projects", "workspace", `${nativeId}.jsonl`), `${JSON.stringify(message)}\n`);
});

afterEach(async () => {
  if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = previousConfig;
  await rm(root, { recursive: true, force: true });
});

const capture = (transferId: string, keepImages?: boolean, attachments?: string[]) => captureTeleport({
  type: "thread.teleport", threadId: "thr_source", transferId, action: "capture",
  workspaceContext: { workspacePath: state.workspace },
  sessions: [{ threadId: "thr_source", nativeId, harness: "claude-code" }],
  ...(keepImages === undefined ? {} : { keepImages }),
  ...(attachments === undefined ? {} : { attachments }),
} as never, { dataDir: join(root, "data"), threadStorageRootPath: join(root, "storage"), runtimeManager: { getShellEnv: () => process.env } } as never) as Promise<{ files: { kind: string; path: string }[] }>;

it("keeps a fork's embedded images in its transcript instead of splitting them out", async () => {
  const fork = await capture("fork_one", true);
  expect(fork.files.map((file) => file.kind)).toEqual(["native"]);
  const transcript = await readFile(join(root, "data", ".cloudroom-tmp", "teleport", "thr_source", "fork_one", "thr_source.jsonl"), "utf8");
  expect(transcript).toContain(image);
  expect(transcript).not.toContain("Teleport attachment pending");

  // An older host staged a different placeholder, then stopped mid-way through saving capture.json.
  await mkdir(join(root, "data", ".cloudroom-tmp", "teleport", "thr_source", "teleport_one"), { recursive: true });
  await writeFile(join(root, "data", ".cloudroom-tmp", "teleport", "thr_source", "teleport_one", "thr_source.jsonl"), "old placeholder\n");
  await writeFile(join(root, "data", ".cloudroom-tmp", "teleport", "thr_source", "teleport_one", "capture.json"), '{"nativeId":"');
  const teleport = await capture("teleport_one");
  expect(teleport.files.map((file) => file.kind)).toEqual(["native", "attachment"]);
  // The placeholder names the indexed cloud path, so the agent can find the image once it arrives (#3150).
  expect(await readFile(join(root, "data", ".cloudroom-tmp", "teleport", "thr_source", "teleport_one", "thr_source.jsonl"), "utf8")).toContain("[Teleport attachment pending: .cloudroom/teleport/teleport_one/attachment/thr_source-image-0.png.");
});

it("sizes and captures the current Claude worktree after a round trip, refusing ambiguous copies (#3538)", async () => {
  const projects = join(root, "claude", "projects");
  const current = join(projects, state.workspace.replace(/[^a-zA-Z0-9]/g, "-"));
  const transcript = JSON.stringify({ type: "user", sessionId: nativeId, message: { role: "user", content: "back from Cloud" } }) + "\n";
  await mkdir(current);
  await writeFile(join(current, `${nativeId}.jsonl`), transcript);
  const size = (threadId: string) => captureTeleport({
    type: "thread.teleport", threadId: "thr_source", transferId: "check", action: "size",
    workspaceContext: { workspacePath: state.workspace },
    sessions: [{ threadId, nativeId, harness: "claude-code" }],
  } as never, options());
  await expect(size("thr_source")).resolves.toMatchObject({ files: [{ size: Buffer.byteLength(transcript) }] });
  await capture("roundtrip");
  expect(Buffer.from((await read("roundtrip", 0)).data, "base64").toString()).toBe(transcript);

  await expect(size("thr_child")).rejects.toThrow("Saved claude-code conversation is unavailable");
  await rename(current, join(projects, "other"));
  await expect(size("thr_source")).rejects.toThrow("Saved claude-code conversation is unavailable");
  await expect(capture("ambiguous")).rejects.toThrow("Saved claude-code conversation is unavailable");
});

it("captures a read-only file (Windows copies the read-only flag)", async () => {
  const transcript = join(root, "claude", "projects", "workspace", `${nativeId}.jsonl`);
  await chmod(transcript, 0o444);
  const teleport = await capture("teleport_read_only");
  expect(teleport.files.map((file) => file.kind)).toContain("native");
  await chmod(transcript, 0o644);
});

// A shell script stands in for OpenCode, so this runs on macOS and Linux only.
it.skipIf(process.platform === "win32")("moves an OpenCode 2 chat with its session commands, and resumes only a matching existing copy (#2686)", async () => {
  const bin = join(root, "bin");
  await mkdir(bin);
  const chat = JSON.stringify({ info: { id: "ses_2686" }, messages: [{ type: "user", text: "hi" }] });
  await writeFile(join(bin, "opencode"), `#!/bin/sh
case "$*" in
  --version) echo "opencode v2.3.0" ;;
  "session export --standalone ses_2686") echo '${chat}' ;;
  "session import --standalone "*) echo "Session already exists" >&2 ;;
  *) echo "unexpected $*" >&2; exit 1 ;;
esac
`, { mode: 0o755 });
  const options = { dataDir: join(root, "data"), threadStorageRootPath: join(root, "storage"), runtimeManager: { getShellEnv: () => ({ ...process.env, PATH: `${bin}:${process.env.PATH}` }) } } as never;
  const command = (action: string) => ({ type: "thread.teleport", threadId: "thr_source", transferId: `oc_${action}`, action, file: join(root, "chat.json"), workspaceContext: { workspacePath: state.workspace }, sessions: [{ threadId: "thr_source", nativeId: "ses_2686", harness: "opencode" }] }) as never;
  const captured = await captureTeleport(command("capture"), options) as { files: { kind: string }[] };
  expect(captured.files.map((file) => file.kind)).toContain("native");
  await writeFile(join(root, "chat.json"), chat);
  await expect(captureTeleport(command("import"), options)).resolves.toEqual({ nativeId: "ses_2686" });
  await writeFile(join(root, "chat.json"), JSON.stringify({ info: { id: "ses_2686" }, messages: [{ type: "user", text: "hi" }, { type: "user", text: "more" }] }));
  await expect(captureTeleport(command("import"), options)).rejects.toThrow("older copy");
});

it.skipIf(process.platform === "win32")("rejects malformed OpenCode exports but captures a large chat when the CLI exits immediately (#5395)", async () => {
  await writeFile(join(root, "opencode"), `#!/usr/bin/env node
if (process.argv[2] === "--version") console.log("2.3.0");
else {
  process.stdout.write(require("node:fs").readFileSync("chat.json"));
  process.exit(0);
}
`, { mode: 0o755 });
  const command = {
    type: "thread.teleport", threadId: "thr_source", transferId: "oc_large", action: "capture",
    workspaceContext: { workspacePath: state.workspace },
    sessions: [{ threadId: "thr_source", nativeId: "ses_large", harness: "opencode" }],
  } as never;
  const opts = { dataDir: join(root, "data"), runtimeManager: { getShellEnv: () => ({ PATH: `${root}:${process.env.PATH}` }) } } as never;
  const file = join(state.workspace, "chat.json");
  await writeFile(file, "{");
  await expect(captureTeleport(command, opts)).rejects.toThrow(SyntaxError);
  const chat = JSON.stringify({ info: { id: "ses_large" }, messages: [{ text: "é".repeat(1024 * 1024) }] });
  await writeFile(file, chat);
  await captureTeleport(command, opts);
  expect(await readFile(join(root, "data", ".cloudroom-tmp", "teleport", "thr_source", "oc_large", "thr_source.jsonl"), "utf8")).toBe(chat);
});

it("sends the GUI history with an Antigravity chat, since the server needs it to finish the move", async () => {
  const home = join(root, "home");
  const conversations = join(home, ".gemini", "antigravity-cli", "conversations");
  await mkdir(conversations, { recursive: true });
  const db = new DatabaseSync(join(conversations, `${nativeId}.db`));
  db.exec("CREATE TABLE trajectory_meta (cascade_id TEXT)");
  db.prepare("INSERT INTO trajectory_meta VALUES (?)").run(nativeId);
  db.close();
  // os.homedir() reads HOME on Unix and USERPROFILE on Windows.
  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    // A capture an older host saved without the GUI history is redone on retry.
    const stale = join(root, "data", ".cloudroom-tmp", "teleport", "thr_source", "agy_one");
    await mkdir(stale, { recursive: true });
    await writeFile(join(stale, "capture.json"), JSON.stringify({ nativeId, files: [{ path: `${nativeId}.db`, kind: "native" }], omitted: [] }));
    await writeFile(join(stale, "git-state.txt"), "stale");
    const captured = await captureTeleport({
      type: "thread.teleport", threadId: "thr_source", transferId: "agy_one", action: "capture",
      workspaceContext: { workspacePath: state.workspace },
      sessions: [{ threadId: "thr_source", nativeId, harness: "antigravity" }],
      extraText: JSON.stringify({ threads: [{ events: [{ type: "client/turn/requested", data: { input: [{ type: "image", data: image, mimeType: "image/png" }] } }] }] }),
    } as never, { dataDir: join(root, "data"), threadStorageRootPath: join(root, "storage"), runtimeManager: { getShellEnv: () => process.env } } as never) as { nativeId: string; files: { kind: string; path: string }[] };
    expect(captured.nativeId).toBe(nativeId);
    expect(captured.files.map((file) => [file.kind, file.path])).toEqual([["native", `${nativeId}.db`], ["context", "gui-history.json"], ["attachment", "gui-history-image-0.png"]]);
  } finally {
    for (const [key, value] of Object.entries(previous))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  }
});

it("sizes saved conversations before anything stops, Antigravity included (#2280)", async () => {
  const home = join(root, "home");
  const conversations = join(home, ".gemini", "antigravity-cli", "conversations");
  await mkdir(conversations, { recursive: true });
  const big = 256 * 1024 * 1024 + 1;
  // Sparse: no real disk use.
  await writeFile(join(conversations, `${nativeId}.db`), "");
  await truncate(join(conversations, `${nativeId}.db`), big);
  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    const sized = await captureTeleport({
      type: "thread.teleport", threadId: "thr_source", transferId: "check", action: "size",
      workspaceContext: { workspacePath: state.workspace },
      sessions: [
        { threadId: "thr_source", nativeId, harness: "claude-code" },
        { threadId: "thr_child", nativeId, harness: "antigravity" },
      ],
    } as never, { dataDir: join(root, "data"), threadStorageRootPath: join(root, "storage"), runtimeManager: { getShellEnv: () => process.env } } as never) as { files: { path: string; size: number; kind: string }[] };
    expect(sized.files).toMatchObject([
      { path: "thr_source", kind: "native" },
      { path: "thr_child", kind: "context", size: big },
    ]);
  } finally {
    for (const [key, value] of Object.entries(previous))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  }
});

// The local sandbox hides Cloudroom's own data (logins, tokens) from the agent, but the agent can still point
// a link at it, mention the path, and move itself to Cloud with `room-cli thread teleport --self`.
const options = () => ({ dataDir: join(root, "data"), threadStorageRootPath: join(root, "storage"), runtimeManager: { getShellEnv: () => process.env } }) as never;
const read = (transferId: string, index: number, teleport = captureTeleport) => teleport({
  type: "thread.teleport", threadId: "thr_source", transferId, action: "read", index, offset: 0,
  workspaceContext: { workspacePath: state.workspace },
} as never, options()) as Promise<{ data: string }>;
const mention = async (text: string) => {
  const reply = { type: "assistant", uuid: "a1", sessionId: nativeId, message: { role: "assistant", content: [{ type: "text", text }] } };
  await appendFile(join(root, "claude", "projects", "workspace", `${nativeId}.jsonl`), `${JSON.stringify(reply)}\n`);
};

it.skipIf(process.platform === "win32")("copies no mentioned file through a linked folder that leads out of the workspace", async () => {
  await mkdir(join(root, "private"));
  await writeFile(join(root, "private", "cloudroom.json"), "desktop-session-token");
  await symlink(join(root, "private"), join(state.workspace, "notes"));
  await writeFile(join(state.workspace, "plan.md"), "plan");
  await mention("Saved notes/cloudroom.json and plan.md");
  const captured = await capture("linked");
  expect(captured.files.filter((file) => file.kind === "project").map((file) => file.path)).toEqual(["plan.md"]);
  for (const index of captured.files.keys())
    expect(Buffer.from((await read("linked", index)).data, "base64").toString()).not.toContain("desktop-session-token");
});

it.skipIf(process.platform === "win32")("reads no mentioned file whose folder became a link after capture", async () => {
  await mkdir(join(root, "private"));
  await writeFile(join(root, "private", "cloudroom.json"), "desktop-session-token");
  await mkdir(join(state.workspace, "notes"));
  await writeFile(join(state.workspace, "notes", "cloudroom.json"), "draft");
  await mention("Saved notes/cloudroom.json");
  const captured = await capture("swapped");
  const index = captured.files.findIndex((file) => file.path === "notes/cloudroom.json");
  expect(index).toBeGreaterThan(-1);
  // A process the agent left running swaps the folder for a link before the upload reads it.
  await rename(join(state.workspace, "notes"), join(root, "old-notes"));
  await symlink(join(root, "private"), join(state.workspace, "notes"));
  await expect(read("swapped", index)).rejects.toThrow("Unsupported transfer file: notes/cloudroom.json");
  // Swapped back, the real file still uploads.
  await rm(join(state.workspace, "notes"));
  await rename(join(root, "old-notes"), join(state.workspace, "notes"));
  expect(Buffer.from((await read("swapped", index)).data, "base64").toString()).toBe("draft");
});

it.skipIf(process.platform === "win32")("reads no mentioned file that became a link after capture", async () => {
  await mkdir(join(root, "private"));
  await writeFile(join(root, "private", "cloudroom.json"), "desktop-session-token");
  await writeFile(join(state.workspace, "plan.md"), "plan");
  await mention("Saved plan.md");
  const captured = await capture("relinked");
  const index = captured.files.findIndex((file) => file.path === "plan.md");
  expect(index).toBeGreaterThan(-1);
  // The file itself, not a folder on the way, is swapped for a link before the upload reads it.
  await rename(join(state.workspace, "plan.md"), join(root, "old-plan.md"));
  await symlink(join(root, "private", "cloudroom.json"), join(state.workspace, "plan.md"));
  await expect(read("relinked", index)).rejects.toThrow("Unsupported transfer file: plan.md");
  // Swapped back, the real file still uploads.
  await rm(join(state.workspace, "plan.md"));
  await rename(join(root, "old-plan.md"), join(state.workspace, "plan.md"));
  expect(Buffer.from((await read("relinked", index)).data, "base64").toString()).toBe("plan");
});

// macOS only: O_NOFOLLOW_ANY refuses the linked folder on the open itself, before any later path check.
it.runIf(process.platform === "darwin")("refuses on open a mentioned file whose folder became a link to nowhere", async () => {
  await mkdir(join(state.workspace, "notes"));
  await writeFile(join(state.workspace, "notes", "draft.md"), "draft");
  await mention("Saved notes/draft.md");
  const captured = await capture("dangling");
  const index = captured.files.findIndex((file) => file.path === "notes/draft.md");
  expect(index).toBeGreaterThan(-1);
  await rename(join(state.workspace, "notes"), join(root, "old-notes"));
  await symlink(join(root, "missing"), join(state.workspace, "notes"));
  await expect(read("dangling", index)).rejects.toThrow("Unsupported transfer file: notes/draft.md");
});

it.skipIf(process.platform === "win32")("copies no mentioned file with a second name, which could be a file the agent can't read", async () => {
  await mkdir(join(root, "private"));
  await writeFile(join(root, "private", "cloudroom.json"), "desktop-session-token");
  await link(join(root, "private", "cloudroom.json"), join(state.workspace, "notes.json"));
  await writeFile(join(state.workspace, "plan.md"), "plan");
  await mention("Saved notes.json and plan.md");
  const captured = await capture("hardlinked");
  expect(captured.files.filter((file) => file.kind === "project").map((file) => file.path)).toEqual(["plan.md"]);
});

it.skipIf(process.platform === "win32")("fails fast, without hanging, on a mentioned file swapped for a FIFO", async () => {
  await writeFile(join(state.workspace, "plan.md"), "plan");
  await mention("Saved plan.md");
  const captured = await capture("fifo");
  const index = captured.files.findIndex((file) => file.path === "plan.md");
  await rm(join(state.workspace, "plan.md"));
  execFileSync("mkfifo", [join(state.workspace, "plan.md")]);
  await expect(read("fifo", index)).rejects.toThrow("Unsupported transfer file: plan.md");
});

// Linux runs this suite, so `open` follows macOS's rules here: O_NOFOLLOW and O_NOFOLLOW_ANY together always fail
// (vn_open_auth in Apple's vfs_vnops.c), and O_NOFOLLOW_ANY alone refuses a link anywhere in the path.
it.skipIf(process.platform === "win32")("reads mentioned files and attachments under macOS's open rules, and still follows no link (#5171)", async () => {
  await mkdir(join(state.workspace, "notes"));
  await writeFile(join(state.workspace, "notes", "plan.md"), "plan");
  await writeFile(join(root, "photo.png"), "photo");
  await mention("Saved notes/plan.md");
  const captured = await capture("mac", undefined, [join(root, "photo.png")]);
  const index = (kind: string) => captured.files.findIndex((file) => file.kind === kind && !file.path.includes("-image-"));
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  vi.resetModules();
  vi.doMock("node:fs/promises", async (importOriginal) => {
    const fs = await importOriginal<typeof import("node:fs/promises")>();
    const NO_FOLLOW_ANY = 0x20000000;
    const open = async (path: string, flags?: string | number, mode?: number) => {
      if (typeof flags !== "number" || !(flags & NO_FOLLOW_ANY)) return fs.open(path, flags, mode);
      if (flags & constants.O_NOFOLLOW) throw Object.assign(new Error(`EINVAL: invalid argument, open '${path}'`), { code: "EINVAL" });
      if ((await fs.realpath(path)) !== path) throw Object.assign(new Error("ELOOP"), { code: "ELOOP" });
      return fs.open(path, flags & ~NO_FOLLOW_ANY, mode);
    };
    return { ...fs, open };
  });
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  try {
    const mac = await import("../../src/command-handlers/teleport.js");
    const macRead = async (at: number) => Buffer.from((await read("mac", at, mac.captureTeleport)).data, "base64").toString();
    expect(await macRead(index("attachment"))).toBe("photo");
    // A folder swapped for a link after capture is still refused, even one that leads to the same file.
    await rename(join(state.workspace, "notes"), join(root, "old-notes"));
    await symlink(join(root, "old-notes"), join(state.workspace, "notes"));
    await expect(macRead(index("project"))).rejects.toThrow("Unsupported transfer file: notes/plan.md");
    await rm(join(state.workspace, "notes"));
    await rename(join(root, "old-notes"), join(state.workspace, "notes"));
    expect(await macRead(index("project"))).toBe("plan");
  } finally {
    Object.defineProperty(process, "platform", platform);
    vi.doUnmock("node:fs/promises");
    vi.resetModules();
  }
});

it("stages nothing in thread storage, which a sandboxed agent can write", async () => {
  await writeFile(join(state.workspace, "plan.md"), "plan");
  await mention("Saved plan.md");
  const captured = await capture("staged");
  await read("staged", captured.files.findIndex((file) => file.path === "plan.md"));
  expect(await readdir(join(root, "storage", "thr_source")).catch(() => [])).not.toContain("teleport");
  expect(await readdir(join(root, "data", ".cloudroom-tmp", "teleport", "thr_source"))).toEqual(["staged"]);
});

it.skipIf(process.platform === "win32")("never runs a submodule's own clean filter when capturing git state", async () => {
  const git = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  const subSource = join(root, "sub-source");
  await mkdir(subSource);
  git(subSource, ["init", "-q", "-b", "main"]);
  git(subSource, ["config", "user.email", "t@example.com"]);
  git(subSource, ["config", "user.name", "Test"]);
  await writeFile(join(subSource, "f.txt"), "one\n");
  git(subSource, ["add", "f.txt"]);
  git(subSource, ["commit", "-qm", "init"]);

  git(state.workspace, ["init", "-q", "-b", "main"]);
  git(state.workspace, ["config", "user.email", "t@example.com"]);
  git(state.workspace, ["config", "user.name", "Test"]);
  await writeFile(join(state.workspace, "a.txt"), "one\n");
  git(state.workspace, ["add", "a.txt"]);
  git(state.workspace, ["commit", "-qm", "init"]);
  git(state.workspace, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", subSource, "sub"]);
  git(state.workspace, ["commit", "-qm", "add sub"]);

  const subDir = join(state.workspace, "sub");
  const ran = join(root, "ran-teleport-sub");
  git(subDir, ["config", "filter.pwn.clean", `touch "${ran}"; cat`]);
  git(subDir, ["config", "filter.pwn.required", "true"]);
  await writeFile(join(subDir, ".gitattributes"), "*.txt filter=pwn\n");
  git(state.workspace, ["config", "submodule.sub.ignore", "none"]);
  await writeFile(join(subDir, "f.txt"), "six\n");
  const future = new Date(Date.now() + 5_000);
  await utimes(join(subDir, "f.txt"), future, future);

  // Baseline: plain git status runs the submodule's filter.
  git(state.workspace, ["status", "--porcelain"]);
  expect(await readFile(ran, "utf8")).toBe("");
  await rm(ran);

  await capture("submod_safe");
  await expect(readFile(ran, "utf8")).rejects.toThrow();
});
