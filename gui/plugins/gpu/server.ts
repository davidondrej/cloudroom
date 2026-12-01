import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  chmod,
  type FileHandle,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { RoomPluginApi, PluginCliContext, PluginCliResult } from "@cloudroom/plugin-sdk";
import { replySchema } from "./contract.js";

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
const FILE_OPEN_FLAGS =
  fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0);

export interface MergeOps {
  rename: (src: string, dest: string) => Promise<void>;
  beforeEntry?: (destDir: string, name: string) => Promise<void>;
}

const DEFAULT_MERGE_OPS: MergeOps = {
  rename: (src, dest) => rename(src, dest),
};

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

async function ensureSafeDirectory(
  rootReal: string,
  baseDir: string,
  missingSegments: readonly string[],
): Promise<string> {
  await assertNoSymlinkPath(rootReal, baseDir);
  let current = baseDir;
  for (const segment of missingSegments) {
    if (segment === "" || segment === "." || segment === ".." || segment.includes("/") || segment.includes("\\")) {
      throw new Error("Invalid directory path.");
    }
    await assertNoSymlinkPath(rootReal, current);
    const next = join(current, segment);
    try {
      await mkdir(next);
    } catch (error) {
      if (!isFsError(error, "EEXIST")) throw error;
    }
    const st = await lstat(next);
    if (!st.isDirectory()) {
      throw new Error(`Directory "${segment}" cannot follow a symlink.`);
    }
    current = next;
  }
  await assertNoSymlinkPath(rootReal, current);
  const destReal = await realpath(current);
  if (!isWithinDir(rootReal, destReal)) {
    throw new Error("Target directory is outside this thread's folder.");
  }
  return destReal;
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

async function checkMergeTargets(rootReal: string, srcDir: string, destDir: string): Promise<void> {
  await assertNoSymlinkPath(rootReal, destDir);
  for (const name of await readdir(srcDir)) {
    const srcPath = join(srcDir, name);
    const destPath = join(destDir, name);
    const srcStat = await lstat(srcPath);
    const destStat = await lstat(destPath).catch((error) => (isFsError(error, "ENOENT") ? null : Promise.reject(error)));
    if (destStat?.isSymbolicLink()) throw new Error(`Cannot unpack over symlink "${name}".`);
    if (srcStat.isDirectory()) {
      if (destStat !== null && !destStat.isDirectory()) throw new Error(`Cannot replace file "${name}" with a directory.`);
      if (destStat?.isDirectory()) await checkMergeTargets(rootReal, srcPath, destPath);
    } else if (destStat?.isDirectory()) {
      throw new Error(`Cannot replace directory "${name}" with a file.`);
    }
  }
}

async function copyFileSafely(
  rootReal: string,
  srcPath: string,
  srcMode: number,
  destDir: string,
  destPath: string,
  ops: MergeOps,
): Promise<void> {
  const tmpPath = join(destDir, `.cloudroom-gpu-part-${randomBytes(6).toString("hex")}`);
  await assertNoSymlinkPath(rootReal, destDir);
  const mode = srcMode & 0o777;
  let destHandle: FileHandle | undefined;
  let srcHandle: FileHandle | undefined;
  try {
    destHandle = await open(tmpPath, FILE_OPEN_FLAGS, 0o600);
    await assertNoSymlinkPath(rootReal, destDir);
    srcHandle = await open(srcPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    const buf = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const { bytesRead } = await srcHandle.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      let offset = 0;
      while (offset < bytesRead) {
        const { bytesWritten } = await destHandle.write(buf, offset, bytesRead - offset);
        offset += bytesWritten;
      }
    }
    if (process.platform !== "win32") {
      await destHandle.chmod(mode);
    }
    await destHandle.close();
    destHandle = undefined;
    await srcHandle.close();
    srcHandle = undefined;
    await assertNoSymlinkPath(rootReal, destDir);
    const destStat = await lstat(destPath).catch((error) => (isFsError(error, "ENOENT") ? null : Promise.reject(error)));
    if (destStat?.isSymbolicLink()) throw new Error(`Cannot unpack over symlink "${basename(destPath)}".`);
    if (destStat?.isDirectory()) throw new Error(`Cannot replace directory "${basename(destPath)}" with a file.`);
    await ops.rename(tmpPath, destPath);
    await unlink(srcPath);
  } catch (error) {
    await destHandle?.close().catch(() => {});
    await srcHandle?.close().catch(() => {});
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function copySymlinkSafely(
  rootReal: string,
  srcPath: string,
  destDir: string,
  destPath: string,
  ops: MergeOps,
): Promise<void> {
  const linkTarget = await readlink(srcPath);
  const tmpLink = join(destDir, `.cloudroom-gpu-link-${randomBytes(6).toString("hex")}`);
  await assertNoSymlinkPath(rootReal, destDir);
  try {
    await symlink(linkTarget, tmpLink);
    await assertNoSymlinkPath(rootReal, destDir);
    const destStat = await lstat(destPath).catch((error) => (isFsError(error, "ENOENT") ? null : Promise.reject(error)));
    if (destStat?.isSymbolicLink()) throw new Error(`Cannot unpack over symlink "${basename(destPath)}".`);
    if (destStat?.isDirectory()) throw new Error(`Cannot replace directory "${basename(destPath)}" with a symlink.`);
    await ops.rename(tmpLink, destPath);
    await unlink(srcPath);
  } catch (error) {
    await rm(tmpLink, { force: true }).catch(() => {});
    throw error;
  }
}

export async function mergeStagedInto(
  rootReal: string,
  srcDir: string,
  destDir: string,
  ops: MergeOps = DEFAULT_MERGE_OPS,
): Promise<void> {
  for (const name of await readdir(srcDir)) {
    if (ops.beforeEntry) await ops.beforeEntry(destDir, name);
    const srcPath = join(srcDir, name);
    const destPath = join(destDir, name);
    const srcStat = await lstat(srcPath);

    await assertNoSymlinkPath(rootReal, destDir);
    const destStat = await lstat(destPath).catch((error) => (isFsError(error, "ENOENT") ? null : Promise.reject(error)));
    if (destStat?.isSymbolicLink()) throw new Error(`Cannot unpack over symlink "${name}".`);

    if (srcStat.isDirectory()) {
      if (destStat !== null && !destStat.isDirectory()) {
        throw new Error(`Cannot replace file "${name}" with a directory.`);
      }
      const srcMode = srcStat.mode & 0o777;
      if (process.platform !== "win32" && (srcMode & 0o200) === 0) {
        await chmod(srcPath, srcMode | 0o700);
      }
      let created = false;
      if (destStat === null) {
        await assertNoSymlinkPath(rootReal, destDir);
        await mkdir(destPath);
        created = true;
      }
      const afterStat = await lstat(destPath);
      if (!afterStat.isDirectory()) {
        throw new Error(`Cannot unpack over symlink "${name}".`);
      }
      await mergeStagedInto(rootReal, srcPath, destPath, ops);
      if (created && process.platform !== "win32") {
        await assertNoSymlinkPath(rootReal, destDir);
        const dirFlags =
          fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0) | (fsConstants.O_NOFOLLOW ?? 0);
        const dirHandle = await open(destPath, dirFlags);
        try {
          await dirHandle.chmod(srcMode);
        } finally {
          await dirHandle.close();
        }
      }
    } else {
      if (destStat?.isDirectory()) {
        throw new Error(`Cannot replace directory "${name}" with a file.`);
      }
      await assertNoSymlinkPath(rootReal, destDir);
      try {
        await ops.rename(srcPath, destPath);
      } catch (error) {
        if (!isFsError(error, "EXDEV")) throw error;
        if (srcStat.isSymbolicLink()) {
          await copySymlinkSafely(rootReal, srcPath, destDir, destPath, ops);
        } else if (srcStat.isFile()) {
          await copyFileSafely(rootReal, srcPath, srcStat.mode, destDir, destPath, ops);
        } else {
          throw new Error(`Archive contains unsupported special file "${name}".`);
        }
      }
    }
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

async function upload(src: string, url: string, cwd: string, dataDir: string | undefined, rootReal?: string, signal?: AbortSignal) {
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
    await run("curl", [...CURL, "-X", "POST", "-F", `file=@${name}`, "--", url], stageDir, "ignore", "ignore", signal).done;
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

async function download(dir: string, url: string, cwd: string, dataDir: string | undefined, rootReal?: string, signal?: AbortSignal) {
  const { targetDir, baseDir, missingSegments } = await resolveDownloadDir(dir, cwd, rootReal);
  if (rootReal === undefined) {
    await mkdir(targetDir, { recursive: true });
    await extractTar(targetDir, url, signal);
    return;
  }
  const destReal = await ensureSafeDirectory(rootReal, baseDir, missingSegments);
  // Extract into a server-private folder outside the workspace so neither tar nor a concurrent
  // process in the workspace can plant or follow symlinks mid-extraction.
  const tempBase = await ensurePrivateTempBase(dataDir);
  const stageDir = await mkdtemp(join(tempBase, "gpu-pull-"));
  try {
    await extractTar(stageDir, url, signal);
    const stageReal = await realpath(stageDir);
    await validateStaged(stageReal);
    await checkMergeTargets(rootReal, stageReal, destReal);
    await mergeStagedInto(rootReal, stageReal, destReal);
  } finally {
    await removeStage(stageDir);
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
    let reply = replySchema.parse(await website({ argv, thread: ctx.threadId }));
    for (;;) {
      // Plugin output arrives all at once at the end, so keep only its last MAX_OUTPUT characters.
      stdout = (stdout + reply.output).slice(-MAX_OUTPUT);
      try {
        if (reply.upload) {
          const root = await copyRoot();
          const cwd = root !== undefined ? (ctx.cwd && isAbsolute(ctx.cwd) ? ctx.cwd : root) : (ctx.cwd ?? process.cwd());
          await upload(reply.upload.path, reply.upload.url, cwd, dataDir(), root, ctx.signal);
        }
        if (reply.download) {
          const root = await copyRoot();
          const cwd = root !== undefined ? (ctx.cwd && isAbsolute(ctx.cwd) ? ctx.cwd : root) : (ctx.cwd ?? process.cwd());
          await download(reply.download.dir, reply.download.url, cwd, dataDir(), root, ctx.signal);
        }
      } catch (error) {
        return { exitCode: 1, stdout, stderr: `Copying failed: ${error instanceof Error ? error.message : String(error)}\n` };
      }
      if (!reply.next) return { exitCode: reply.exit_code, stdout };
      if (ctx.signal?.aborted) return { exitCode: 130, stdout };
      if (Date.now() - started > MAX_RUN_MS && reply.next.argv[0] === "logs") {
        const [, id, command] = reply.next.argv;
        return { exitCode: 0, stdout: `${stdout}\n(Still running. Keep following with: room-cli gpu logs ${id} ${command} --follow)\n` };
      }
      await sleep(reply.next.after_ms, ctx.signal);
      reply = replySchema.parse(await website({ argv: reply.next.argv, thread: ctx.threadId }));
    }
  }

  room.agents.configure(() => ({ tools: [], skills: ["gpu"] }));
  room.cli.register({
    name: "gpu",
    summary: "Rent a GPU box for heavy GPU work, after the user approves its Cloud Credits (beta)",
    commands: [
      { name: "list", summary: "GPU types, Cloud Credits per hour, and how many are free", usage: "room-cli gpu list" },
      { name: "start", summary: "Ask the user to approve a GPU session, then start it", usage: "room-cli gpu start --gpu TYPE --purpose TEXT [--count N] [--hours H]" },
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
