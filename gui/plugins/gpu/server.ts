import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, open, readdir, readlink, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { foldFileName, isAgentProtectedPath } from "@cloudroom/domain";
import type { RoomPluginApi, PluginCliContext, PluginCliResult } from "@cloudroom/plugin-sdk";
import { type Reply, replySchema } from "./contract.js";

// `room-cli gpu` in Local threads (ADR 0333, docs/scopes/gpus.md). The website runs the whole tool (web/lib/gpu.ts);
// this only passes the words on, prints the answers, and copies files. The app's server shows the approval card and
// sends the user's answer itself (apps/server/src/services/cloudroom/gpu.ts). Core's `room-cli gpu` does the same for
// Cloud threads.

/** Plugin commands end after 65 minutes, so a long command's output stops here with a way to keep following it. */
const MAX_RUN_MS = 55 * 60_000, MAX_OUTPUT = 1_000_000;

// Files go straight between this computer and the GPU box through signed links, never through Cloudroom. No shell:
// Windows has no `sh`, but ships `tar` and `curl` in System32. Full paths there, since Windows looks in the project
// folder first and Git's GNU tar reads `C:\...` as a remote host (like tarCommand() in @cloudroom/process-utils).
const tool = (name: string) => (process.platform === "win32" ? `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\${name}.exe` : name);
// A link that stalls for 2 minutes fails instead of waiting forever.
const CURL = ["-sSf", "--speed-limit", "1", "--speed-time", "120"];
function isFsError(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && (error as NodeJS.ErrnoException).code === code;
}

function isWithinDir(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith("../") && !isAbsolute(rel));
}

function tarMemberArg(member: string): string {
  // Always prefix non-dot members with `./` so neither GNU tar nor libarchive bsdtar
  // (macOS/Windows) treats `@name` as an archive/mtree include or `-Cdir` as a flag.
  return member === "." ? "." : `./${member}`;
}

/** Owner-only `<dataDir>/.cloudroom-tmp` outside the workspace and OS temp dir, unreachable by sandboxed threads. */
async function ensurePrivateTempBase(dataDir: string | undefined): Promise<string> {
  if (!dataDir) throw new Error("Server data directory is unavailable for GPU file staging.");
  await mkdir(dataDir, { recursive: true });
  const realDataDir = await realpath(dataDir);
  const base = join(realDataDir, ".cloudroom-tmp");
  if (process.platform === "win32") {
    await mkdir(base, { recursive: true });
    if (!(await lstat(base)).isDirectory()) throw new Error(`${base} must be a folder.`);
    return base;
  }
  try {
    await mkdir(base, { mode: 0o700 });
  } catch (error) {
    if (!isFsError(error, "EEXIST")) throw error;
  }
  const info = await lstat(base);
  const uid = process.getuid?.();
  if (!info.isDirectory() || (uid !== undefined && info.uid !== uid)) {
    throw new Error(`${base} must be a folder owned by this account.`);
  }
  if ((info.mode & 0o077) !== 0) await chmod(base, 0o700);
  return base;
}

/** Verifies every path segment from `rootReal` down to `dirPath` is a real directory (no swapped symlinks). */
async function assertNoSymlinkPath(rootReal: string, dirPath: string): Promise<void> {
  if (!isWithinDir(rootReal, dirPath)) {
    throw new Error("Path is outside this thread's folder.");
  }
  const rel = relative(rootReal, dirPath);
  if (rel === "") return;
  let current = rootReal;
  for (const segment of rel.split(/[\\/]+/)) {
    if (!segment) continue;
    current = join(current, segment);
    const st = await lstat(current);
    if (!st.isDirectory()) {
      throw new Error(`Directory "${segment}" cannot follow a symlink.`);
    }
  }
}

/** A Manual, Auto, or Plan thread may copy GPU files only inside its own folder on this computer (like Loops and Tasks). */
async function resolveCopyRoot(room: RoomPluginApi, ctx: PluginCliContext): Promise<string | undefined> {
  if (!ctx.threadId) return undefined;
  const mode = (await room.sdk.threads.defaultExecutionOptions({ threadId: ctx.threadId }).catch(() => null))?.permissionMode;
  const [thread, config] = await Promise.all([
    room.sdk.threads.get({ threadId: ctx.threadId }).catch(() => null),
    room.sdk.system.config().catch(() => null),
  ]);
  const env = thread?.environmentId
    ? await room.sdk.environments.get({ environmentId: thread.environmentId }).catch(() => null)
    : null;
  const primaryHostId = config?.primaryHostId ?? null;
  if (env && primaryHostId && env.hostId !== primaryHostId) {
    throw new Error("GPU file copy only works for threads running on this computer.");
  }
  if (mode === "full") return undefined;
  if (!env?.path || !primaryHostId || env.hostId !== primaryHostId) {
    throw new Error(
      `This thread runs in ${mode ?? "restricted"} mode and may only copy GPU files inside its own folder on this computer. Ask the user to copy them, or switch this thread to Full Access.`,
    );
  }
  return await realpath(env.path);
}

async function resolveUploadSource(src: string, cwd: string, rootReal?: string): Promise<{ dir: string; member: string }> {
  if (src.includes("\0")) throw new Error("Invalid file path.");
  const target = resolve(cwd, src);
  const dot = basename(src) === ".";
  if (rootReal === undefined) {
    if (dot || basename(target) === "") return { dir: target, member: "." };
    return { dir: dirname(target), member: basename(target) };
  }
  const realTarget = await realpath(target);
  if (!isWithinDir(rootReal, realTarget)) {
    throw new Error(`Path "${src}" is outside this thread's folder.`);
  }
  if (dot || basename(target) === "") {
    await assertNoSymlinkPath(rootReal, realTarget);
    return { dir: realTarget, member: "." };
  }
  const parentReal = await realpath(dirname(target));
  if (realTarget !== rootReal && !isWithinDir(rootReal, parentReal)) {
    throw new Error(`Path "${src}" is outside this thread's folder.`);
  }
  if (realTarget === rootReal) {
    const rootName = basename(realTarget);
    return rootName ? { dir: dirname(realTarget), member: rootName } : { dir: realTarget, member: "." };
  }
  await assertNoSymlinkPath(rootReal, parentReal);
  return { dir: parentReal, member: basename(target) };
}

async function resolveDownloadDir(
  dir: string,
  cwd: string,
  rootReal?: string,
): Promise<{ targetDir: string; baseDir: string; missingSegments: string[] }> {
  if (dir.includes("\0")) throw new Error("Invalid directory path.");
  const target = resolve(cwd, dir);
  if (rootReal === undefined) return { targetDir: target, baseDir: target, missingSegments: [] };

  let current = target;
  const missing: string[] = [];
  let realAncestor: string;
  for (;;) {
    try {
      realAncestor = await realpath(current);
      break;
    } catch (error) {
      if (!isFsError(error, "ENOENT")) throw error;
    }
    const parent = dirname(current);
    if (parent === current) throw new Error(`Directory "${dir}" is outside this thread's folder.`);
    missing.unshift(basename(current));
    current = parent;
  }

  if (!isWithinDir(rootReal, realAncestor)) {
    throw new Error(`Directory "${dir}" is outside this thread's folder.`);
  }
  if (missing.length > 0) {
    const firstMissing = join(realAncestor, missing[0]!);
    const isDanglingLink = await lstat(firstMissing).then(() => true, () => false);
    if (isDanglingLink) throw new Error(`Directory "${dir}" cannot follow a symlink.`);
  }
  const safeTarget = join(realAncestor, ...missing);
  if (!isWithinDir(rootReal, safeTarget)) {
    throw new Error(`Directory "${dir}" is outside this thread's folder.`);
  }
  return { targetDir: safeTarget, baseDir: realAncestor, missingSegments: missing };
}

async function validateStaged(stageReal: string, current = stageReal): Promise<void> {
  for (const name of await readdir(current)) {
    const entryPath = join(current, name);
    const st = await lstat(entryPath);
    if (st.isDirectory()) {
      await validateStaged(stageReal, entryPath);
    } else if (st.isSymbolicLink()) {
      const linkTarget = await readlink(entryPath);
      if (isAbsolute(linkTarget) || /^[A-Za-z]:/.test(linkTarget) || linkTarget.startsWith("\\")) {
        throw new Error(`Archive symlink "${name}" points outside the target folder.`);
      }
      const lexical = resolve(dirname(entryPath), linkTarget);
      if (!isWithinDir(stageReal, lexical)) {
        throw new Error(`Archive symlink "${name}" points outside the target folder.`);
      }
      const resolved = await realpath(entryPath).catch(() => null);
      if (!resolved || !isWithinDir(stageReal, resolved)) {
        throw new Error(`Archive symlink "${name}" points outside the target folder.`);
      }
    } else if (!st.isFile()) {
      throw new Error(`Archive contains unsupported special file "${name}".`);
    }
  }
}

// A restricted thread's sandbox never lets its agent write Git, editor, agent, or shell settings (AGENT_PROTECTED_NAMES), since
// programs outside the sandbox run what they say: a `.git/config` filter runs on the app's own `git status`. The agent
// packs the box's archive, so its pull leaves them out too.
const SETTINGS = "Git, editor, agent, and shell settings";

/** Reads a small regular file without waiting on a FIFO or a device; null for anything else. */
async function readSmallFile(path: string): Promise<string | null> {
  const handle = await open(path, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0)).catch(() => null);
  if (handle === null) return null;
  try {
    const st = await handle.stat();
    return st.isFile() && st.size <= 64 * 1024 ? await handle.readFile("utf8") : null;
  } finally {
    await handle.close();
  }
}

/**
 * The checkout's Git folders inside the thread's folder, under any name: `.git`, or the folder that a `.git` symlink or
 * pointer file names (`gitdir: ./.bare` in a bare-repo layout), and its `commondir`. They hold the config and hooks Git
 * runs, and Codex keeps them read-only too.
 */
async function checkoutGitDirs(rootReal: string): Promise<string[]> {
  const dirs: string[] = [];
  const add = async (path: string): Promise<string | null> => {
    const real = await realpath(path).catch(() => null);
    const st = real === null ? null : await lstat(real).catch(() => null);
    if (real === null || !st?.isDirectory()) return null;
    dirs.push(real);
    return real;
  };
  const pointer = /^gitdir:(.+)/u.exec((await readSmallFile(join(rootReal, ".git"))) ?? "")?.[1]?.trim();
  const gitDir = await add(pointer ? resolve(rootReal, pointer) : join(rootReal, ".git"));
  const common = gitDir === null ? undefined : (await readSmallFile(join(gitDir, "commondir")))?.trim();
  if (gitDir !== null && common) await add(resolve(gitDir, common));
  return dirs.filter((dir) => isWithinDir(rootReal, dir));
}

/** The real path of `path`, or of its deepest folder that exists, followed by the rest. */
async function realpathLoose(path: string): Promise<string> {
  const real = await realpath(path).catch(() => null);
  if (real !== null) return real;
  const parent = dirname(path);
  return parent === path ? path : join(await realpathLoose(parent), basename(path));
}

/** Where a symlink finally points, followed as Git and the sandboxes do, even when that does not exist yet. */
async function linkTarget(path: string): Promise<string | null> {
  let target = path;
  try {
    for (let hop = 0; hop < 8 && (await lstat(target)).isSymbolicLink(); hop++) {
      target = resolve(dirname(target), await readlink(target));
    }
  } catch {
    // A link to nothing ends here.
  }
  return target === path ? null : realpathLoose(target);
}

/**
 * The places inside the thread's folder that hold settings: its top-level settings themselves, so the merge knows them
 * by identity under any spelling; its Git folders under any name; and the targets of settings that are symlinks, at
 * its top level (a `.claude` or `.bashrc` link) and just inside its settings and Git folders (`.git/hooks -> ../githooks`).
 * Claude Code's sandbox protects those targets too.
 */
async function settingsPlaces(rootReal: string): Promise<string[]> {
  const gitDirs = await checkoutGitDirs(rootReal);
  const places = [...gitDirs];
  const folders = new Set(gitDirs);
  const follow = async (path: string) => {
    const target = await linkTarget(path);
    if (target !== null) places.push(target);
  };
  for (const name of await readdir(rootReal)) {
    if (!isAgentProtectedPath(name)) continue;
    places.push(join(rootReal, name));
    await follow(join(rootReal, name));
    const real = await realpath(join(rootReal, name)).catch(() => null);
    if (real !== null && (await lstat(real).catch(() => null))?.isDirectory()) folders.add(real);
  }
  for (const folder of folders) {
    for (const name of await readdir(folder).catch(() => [])) await follow(join(folder, name));
  }
  return places.filter((place) => isWithinDir(rootReal, place));
}

/** Removes from the stage every entry, and every symlink to one, that would land on settings; returns their paths. */
async function skipSettings(stageReal: string, isSettings: (stageRel: string) => boolean, current = stageReal, skipped: string[] = []): Promise<string[]> {
  for (const name of await readdir(current)) {
    const entryPath = join(current, name);
    const rel = relative(stageReal, entryPath);
    const st = await lstat(entryPath);
    const linkTarget = st.isSymbolicLink() ? relative(stageReal, resolve(current, await readlink(entryPath))) : null;
    if (isSettings(rel) || (linkTarget !== null && isSettings(linkTarget))) {
      skipped.push(`${rel.split(sep).join("/")}${st.isDirectory() ? "/" : ""}`);
      // tar keeps the box's read-only folders: let go of this entry only, and keep the folder's mode for the merge.
      const mode = (await lstat(current)).mode & 0o777;
      const locked = process.platform !== "win32" && (mode & 0o200) === 0;
      if (locked) await chmod(current, mode | 0o700);
      try {
        await removeStage(entryPath);
      } finally {
        if (locked) await chmod(current, mode);
      }
    } else if (st.isDirectory()) {
      await skipSettings(stageReal, isSettings, entryPath, skipped);
    }
  }
  return skipped;
}

function skippedNote(skipped: readonly string[], nothingLeft = false): string {
  const shown = skipped.slice(0, 10).join(", ") + (skipped.length > 10 ? `, and ${skipped.length - 10} more` : "");
  const what = nothingLeft
    ? `Nothing to copy: a Manual, Auto, or Plan thread may not write ${SETTINGS} (${shown}).`
    : `Left out ${SETTINGS}, which a Manual, Auto, or Plan thread may not write: ${shown}.`;
  return `${what} Copy them yourself if you need them, or switch this thread to Full Access.`;
}

// A restricted pull's last step runs in its own Node process, because only `chdir` holds on to a folder: Node's `fs` has
// no `openat` or `renameat`, so a path checked here could be swapped for a symlink before the write that follows (#3231).
// The script enters each folder one name at a time and checks that it is the real folder it looked up (same device and
// inode). Every write then names one entry in that folder, so it lands in the folder that was checked, wherever another
// process has moved it, and a folder swapped on the way fails the copy. It checks the whole destination first, so a
// conflict changes nothing, then moves the stage in, and copies a file when the stage is on another disk.
// It never enters or replaces the places that hold settings under other names, found by "device:inode", so no other
// spelling of their names reaches them.
// argv: the folder's real path, its "device:inode", the stage, the destination's folder names (JSON), the settings
// places' "device:inode" (JSON), "pause" (tests).
const MERGE_SCRIPT = String.raw`"use strict";
const fs = require("node:fs");
const { join } = require("node:path");
const { randomBytes } = require("node:crypto");
const [root, rootId, stage, destJson, settingIdsJson, pause] = process.argv.slice(2);
const settingIds = new Set(JSON.parse(settingIdsJson));
const posix = process.platform !== "win32";
const { O_CREAT, O_EXCL, O_WRONLY, O_RDONLY, O_NOFOLLOW = 0, O_DIRECTORY = 0 } = fs.constants;
const id = (st) => st.dev + ":" + st.ino;

function here(name) {
  try {
    return fs.lstatSync(name, { bigint: true });
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function guard(name, st) {
  if (st !== null && settingIds.has(id(st))) {
    throw new Error('"' + name + '" holds Git, editor, agent, or shell settings, which this thread may not write.');
  }
}

function enter(name) {
  if (name === "" || name === "." || name === ".." || name.includes("/") || (!posix && name.includes("\\"))) {
    throw new Error('Invalid folder name "' + name + '".');
  }
  const st = here(name);
  if (st === null || !st.isDirectory()) throw new Error('Cannot unpack through "' + name + '": it is not a folder.');
  guard(name, st);
  process.chdir(name);
  if (id(fs.statSync(".", { bigint: true })) !== id(st)) throw new Error('Folder "' + name + '" changed while copying.');
}

function enterAll(names) {
  process.chdir(root);
  if (id(fs.statSync(".", { bigint: true })) !== rootId) throw new Error("This thread's folder changed while copying.");
  for (const name of names) enter(name);
}

// Tests pause before each write to change the folder, and may answer "exdev" to make this file a copy.
function beforeWrite(names, name) {
  if (pause !== "pause") return "";
  fs.writeSync(1, JSON.stringify([...names, name]) + "\n");
  const buffer = Buffer.alloc(64);
  let answer = "";
  while (!answer.includes("\n")) {
    const read = fs.readSync(0, buffer, 0, buffer.length, null);
    if (read === 0) break;
    answer += buffer.toString("utf8", 0, read);
  }
  return answer.trim();
}

function check(from, names) {
  enterAll(names);
  const folders = [];
  for (const name of fs.readdirSync(from)) {
    const source = fs.lstatSync(join(from, name));
    const target = here(name);
    guard(name, target);
    if (target === null) continue;
    if (target.isSymbolicLink()) throw new Error('Cannot unpack over symlink "' + name + '".');
    if (source.isDirectory() && !target.isDirectory()) throw new Error('Cannot replace file "' + name + '" with a directory.');
    if (!source.isDirectory() && target.isDirectory()) throw new Error('Cannot replace directory "' + name + '" with a file.');
    if (source.isDirectory()) folders.push(name);
  }
  for (const name of folders) check(join(from, name), [...names, name]);
}

function copyFile(path, mode, part) {
  const out = fs.openSync(part, O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW, 0o600);
  try {
    const input = fs.openSync(path, O_RDONLY | O_NOFOLLOW);
    try {
      const buffer = Buffer.allocUnsafe(64 * 1024);
      for (let read; (read = fs.readSync(input, buffer, 0, buffer.length, null)) > 0; ) {
        for (let at = 0; at < read; ) at += fs.writeSync(out, buffer, at, read - at);
      }
    } finally {
      fs.closeSync(input);
    }
    if (posix) fs.fchmodSync(out, mode);
  } finally {
    fs.closeSync(out);
  }
}

function place(path, source, name, copy) {
  if (!copy) {
    try {
      fs.renameSync(path, name);
      return;
    } catch (error) {
      if (error.code !== "EXDEV") throw error;
    }
  }
  if (!source.isFile() && !source.isSymbolicLink()) throw new Error('Archive contains unsupported special file "' + name + '".');
  const part = ".cloudroom-gpu-part-" + randomBytes(6).toString("hex");
  try {
    if (source.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(path), part);
    else copyFile(path, source.mode & 0o777, part);
    const target = here(name);
    if (target !== null && (target.isDirectory() || target.isSymbolicLink())) throw new Error('Cannot unpack over "' + name + '".');
    fs.renameSync(part, name);
  } catch (error) {
    fs.rmSync(part, { force: true });
    throw error;
  }
  fs.unlinkSync(path);
}

function merge(from, names) {
  enterAll(names);
  const folders = [];
  for (const name of fs.readdirSync(from)) {
    const path = join(from, name);
    const source = fs.lstatSync(path);
    const target = here(name);
    guard(name, target);
    if (target !== null && target.isSymbolicLink()) throw new Error('Cannot unpack over symlink "' + name + '".');
    if (source.isDirectory()) {
      if (target !== null && !target.isDirectory()) throw new Error('Cannot replace file "' + name + '" with a directory.');
      // tar keeps the box's read-only folders: the stage's copy must let its files go.
      if (posix && (source.mode & 0o200) === 0) fs.chmodSync(path, (source.mode & 0o777) | 0o700);
      let made = null;
      if (target === null) {
        beforeWrite(names, name);
        fs.mkdirSync(name);
        made = here(name);
      }
      folders.push({ name, made, mode: source.mode & 0o777 });
    } else {
      if (target !== null && target.isDirectory()) throw new Error('Cannot replace directory "' + name + '" with a file.');
      place(path, source, name, beforeWrite(names, name) === "exdev");
    }
  }
  for (const { name, made, mode } of folders) {
    merge(join(from, name), [...names, name]);
    if (made === null || !posix) continue;
    // A folder this copy made gets the box's mode once its files are in.
    enterAll(names);
    const fd = fs.openSync(name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    try {
      if (id(fs.fstatSync(fd, { bigint: true })) !== id(made)) throw new Error('Folder "' + name + '" changed while copying.');
      fs.fchmodSync(fd, mode);
    } finally {
      fs.closeSync(fd);
    }
  }
}

try {
  const dest = JSON.parse(destJson);
  enterAll([]);
  for (const name of dest) {
    try {
      fs.mkdirSync(name);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    enter(name);
  }
  check(stage, dest);
  merge(stage, dest);
} catch (error) {
  process.stderr.write(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
`;

/**
 * Moves a private stage into `dest`, folder names below `rootReal`, with MERGE_SCRIPT, never into `settings`. The stage's
 * parent folder must be private too: the script is written there for the run. `beforeWrite` is for tests: it runs before
 * each write with that entry's names, and an "exdev" answer makes that file a copy, as when the stage is on another disk.
 */
export async function mergeStagedInto(
  rootReal: string,
  stageReal: string,
  dest: readonly string[],
  options: { settings?: readonly string[]; signal?: AbortSignal; beforeWrite?: (names: string[]) => Promise<string | void> } = {},
): Promise<void> {
  const { settings = [], signal, beforeWrite } = options;
  const script = join(dirname(stageReal), `merge-${randomBytes(6).toString("hex")}.cjs`);
  await writeFile(script, MERGE_SCRIPT, { flag: "wx", mode: 0o600 });
  try {
    const identity = async (path: string) => {
      const st = await lstat(path, { bigint: true });
      return `${st.dev}:${st.ino}`;
    };
    // A link to settings that do not exist yet has no identity: the path check before the merge covers it.
    const settingIds = (await Promise.all(settings.map((path) => identity(path).catch(() => null)))).filter(Boolean);
    const args = [script, rootReal, await identity(rootReal), stageReal, JSON.stringify(dest), JSON.stringify(settingIds), ...(beforeWrite ? ["pause"] : [])];
    // The packaged app's server is Electron as Node; this runs its own binary the same way.
    const child = spawn(process.execPath, args, {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      stdio: [beforeWrite ? "pipe" : "ignore", beforeWrite ? "pipe" : "ignore", "pipe"],
      windowsHide: true,
      signal,
    });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-2000); });
    if (beforeWrite && child.stdout && child.stdin) {
      const input = child.stdin;
      input.on("error", () => {});
      createInterface({ input: child.stdout }).on("line", (line) => {
        void Promise.resolve(beforeWrite(JSON.parse(line) as string[])).then(
          (answer) => input.write(`${answer ?? ""}\n`),
          () => child.kill(),
        );
      });
    }
    const code = await new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
    if (code !== 0) throw new Error(stderr.trim() || `The copy stopped (exit ${code}).`);
  } finally {
    await rm(script, { force: true });
  }
}

async function makeDirsWritable(dir: string): Promise<void> {
  await chmod(dir, 0o700).catch(() => {});
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const entryPath = join(dir, name);
    const st = await lstat(entryPath).catch(() => null);
    if (st?.isDirectory()) await makeDirsWritable(entryPath);
  }
}

async function removeStage(stageDir: string): Promise<void> {
  try {
    await rm(stageDir, { recursive: true, force: true });
  } catch {
    await makeDirsWritable(stageDir);
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});
  }
}

function run(command: string, args: string[], cwd: string, stdin: "ignore" | "pipe" = "ignore", stdout: "ignore" | "pipe" | number = "ignore", signal?: AbortSignal) {
  let child = undefined as ChildProcess | undefined;
  // Any failure to start, thrown or emitted, rejects `done`.
  const done = new Promise<void>((resolve, reject) => {
    child = spawn(tool(command), args, { cwd, env: { ...process.env, COPYFILE_DISABLE: "1" }, stdio: [stdin, stdout, "pipe"], signal });
    child.on("error", reject);
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-2000); });
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(stderr.trim() || `${command} exit ${code}`))));
  });
  return { child, done };
}

async function upload({ path: src, url, method }: NonNullable<Reply["upload"]>, cwd: string, dataDir: string | undefined, rootReal?: string, signal?: AbortSignal) {
  const { dir, member } = await resolveUploadSource(src, cwd, rootReal);
  const tempBase = await ensurePrivateTempBase(dataDir);
  const stageDir = await mkdtemp(join(tempBase, "gpu-upload-"));
  const name = `cloudroom-gpu-${randomBytes(6).toString("hex")}.tgz`, tgz = join(stageDir, name);
  try {
    const file = await open(tgz, "wx", 0o600);
    try {
      await run("tar", ["--no-xattrs", "-czf", "-", "-C", dir, "--", tarMemberArg(member)], dir, "ignore", file.fd, signal).done;
    } finally {
      await file.close();
    }
    if (rootReal !== undefined) {
      const checkDir = member !== "." && join(dir, member) === rootReal ? rootReal : dir;
      await assertNoSymlinkPath(rootReal, checkDir);
      const checkTarget = member === "." ? dir : join(dir, member);
      const realAfter = await realpath(checkTarget);
      if (!isWithinDir(rootReal, realAfter)) {
        throw new Error(`Path "${src}" is outside this thread's folder.`);
      }
    }
    // Only the name: curl reads `,` and `;` in a `-F` path as options.
    await run("curl", [...CURL, ...(method === "PUT" ? ["-T", name] : ["-X", "POST", "-F", `file=@${name}`]), "--", url], stageDir, "ignore", "ignore", signal).done;
  } finally {
    await rm(stageDir, { recursive: true, force: true });
  }
}

async function extractTar(extractDir: string, url: string, signal?: AbortSignal) {
  const curl = run("curl", [...CURL, "--", url], extractDir, "ignore", "pipe", signal), tar = run("tar", ["-xzf", "-", "-C", extractDir], extractDir, "pipe", "ignore", signal);
  const out = curl.child?.stdout, input = tar.child?.stdin;
  input?.on("error", () => {});
  if (out && input) out.pipe(input);
  else input?.end();
  // curl blocks on output nobody reads: after tar is done, drop the rest; if tar fails, stop curl.
  let stopped = false;
  tar.done.then(() => { out?.unpipe(); out?.resume(); }, () => { stopped = true; out?.destroy(); curl.child?.kill(); });
  const [fetched, unpacked] = await Promise.allSettled([curl.done, tar.done]);
  // curl's own failure (an HTTP 403) comes first, but not the stop above.
  if (fetched.status === "rejected" && !(stopped && curl.child?.signalCode)) throw fetched.reason;
  if (unpacked.status === "rejected") throw unpacked.reason;
}

/** Returns the paths it left out of a restricted pull's folder (Git, editor, agent, or shell settings). */
async function download(dir: string, url: string, cwd: string, dataDir: string | undefined, rootReal?: string, signal?: AbortSignal): Promise<string[]> {
  const { targetDir, baseDir, missingSegments } = await resolveDownloadDir(dir, cwd, rootReal);
  if (rootReal === undefined) {
    await mkdir(targetDir, { recursive: true });
    await extractTar(targetDir, url, signal);
    return [];
  }
  const settings = await settingsPlaces(rootReal);
  // Names below the thread's folder in any spelling the file system treats as the same (foldFileName).
  const foldNames = (rel: string) => rel.split(/[\\/]+/u).filter(Boolean).map(foldFileName);
  const settingsNames = settings.map((place) => foldNames(relative(rootReal, place)));
  const isSettings = (rel: string) => {
    const names = foldNames(rel);
    return isAgentProtectedPath(rel) || settingsNames.some((place) => place.every((name, at) => names[at] === name));
  };
  const destRel = relative(rootReal, targetDir);
  if (isSettings(destRel)) {
    throw new Error(`Directory "${dir}" is part of the ${SETTINGS} this thread may not write. Pick another folder, or switch this thread to Full Access.`);
  }
  const dest = [...relative(rootReal, baseDir).split(sep).filter(Boolean), ...missingSegments];
  if (dest.some((name) => name === "." || name === ".." || /[\\/\0]/.test(name))) throw new Error("Invalid directory path.");
  // Extract into a server-private folder outside the workspace so neither tar nor a concurrent
  // process in the workspace can plant or follow symlinks mid-extraction.
  const tempBase = await ensurePrivateTempBase(dataDir);
  const workDir = await mkdtemp(join(tempBase, "gpu-pull-"));
  try {
    const stageDir = join(workDir, "stage");
    await mkdir(stageDir);
    await extractTar(stageDir, url, signal);
    const stageReal = await realpath(stageDir);
    // Settings go first, so a symlink inside them cannot fail the whole copy.
    const skipped = await skipSettings(stageReal, (rel) => isSettings(join(destRel, rel)));
    if (skipped.length > 0 && (await readdir(stageReal)).length === 0) {
      throw new Error(skippedNote(skipped, true));
    }
    await validateStaged(stageReal);
    await mergeStagedInto(rootReal, stageReal, dest, { settings, signal });
    return skipped;
  } finally {
    await removeStage(workDir);
  }
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  });

export default async function gpuPlugin(room: RoomPluginApi) {
  const website = async (input: { argv: string[]; thread?: string }) => room.sdk.cloudroom.gpu(input);
  async function runCli(argv: string[], ctx: PluginCliContext): Promise<PluginCliResult> {
    const started = Date.now();
    let stdout = "";
    let resolvedScope = false;
    let rootReal: string | undefined;
    const copyRoot = async () => {
      if (!resolvedScope) {
        rootReal = await resolveCopyRoot(room, ctx);
        resolvedScope = true;
      }
      return rootReal;
    };
    const dataDir = () => room.server?.experimental_dataDir;
    let note = "";
    let reply = replySchema.parse(await website({ argv, thread: ctx.threadId }));
    for (;;) {
      // Plugin output arrives all at once at the end, so keep only its last MAX_OUTPUT characters.
      stdout = (stdout + reply.output).slice(-MAX_OUTPUT);
      try {
        if (reply.upload) {
          const root = await copyRoot();
          const cwd = root !== undefined ? (ctx.cwd && isAbsolute(ctx.cwd) ? ctx.cwd : root) : (ctx.cwd ?? process.cwd());
          await upload(reply.upload, cwd, dataDir(), root, ctx.signal);
        }
        if (reply.download) {
          const root = await copyRoot();
          const cwd = root !== undefined ? (ctx.cwd && isAbsolute(ctx.cwd) ? ctx.cwd : root) : (ctx.cwd ?? process.cwd());
          const skipped = await download(reply.download.dir, reply.download.url, cwd, dataDir(), root, ctx.signal);
          if (skipped.length > 0) note = `${skippedNote(skipped)}\n`;
        }
      } catch (error) {
        return { exitCode: 1, stdout, stderr: `Copying failed: ${error instanceof Error ? error.message : String(error)}\n` };
      }
      if (!reply.next) return { exitCode: reply.exit_code, stdout: stdout + note };
      if (ctx.signal?.aborted) return { exitCode: 130, stdout };
      // A Mac's words are the same, after `macos`.
      const mac = reply.next.argv[0] === "macos", [step, id, command] = mac ? reply.next.argv.slice(1) : reply.next.argv;
      if (Date.now() - started > MAX_RUN_MS && step === "logs") {
        return { exitCode: 0, stdout: `${stdout}\n(Still running. Keep following with: room-cli ${mac ? "macos" : "gpu"} logs ${id} ${command} --follow)\n` };
      }
      await sleep(reply.next.after_ms, ctx.signal);
      reply = replySchema.parse(await website({ argv: reply.next.argv, thread: ctx.threadId }));
    }
  }

  room.agents.configure(() => ({ tools: [], skills: ["gpu", "macos"] }));
  room.cli.register({
    name: "gpu",
    summary: "Rent a GPU box for heavy GPU work, after the user approves its Cloud Credits (beta). For a Mac: room-cli macos",
    commands: [
      { name: "list", summary: "GPU types, Cloud Credits per hour, and how many are free", usage: "room-cli gpu list" },
      { name: "start", summary: "Ask the user to approve a GPU session, then start it", usage: "room-cli gpu start --gpu TYPE --purpose TEXT [--on-demand] [--count N] [--hours H] [--volume NAME]" },
      { name: "volume", summary: "Manage persistent GPU storage", usage: "room-cli gpu volume list [NAME] | usage | link NAME FILE | delete NAME" },
      { name: "run", summary: "Run a shell command on the GPU box", usage: "room-cli gpu run ID [--cwd DIR] [--detach] -- COMMAND" },
      { name: "push", summary: "Copy a file or folder to the GPU box", usage: "room-cli gpu push ID LOCAL_PATH [REMOTE_DIR]" },
      { name: "pull", summary: "Copy a file or folder from the GPU box", usage: "room-cli gpu pull ID REMOTE_PATH [LOCAL_DIR]" },
      { name: "stop", summary: "Delete the GPU box", usage: "room-cli gpu stop ID" },
    ],
    async run(argv, ctx) {
      try {
        return await runCli(argv, ctx);
      } catch (error) {
        return { exitCode: 1, stderr: `${error instanceof Error ? error.message : String(error)}\n` };
      }
    },
  });
}
