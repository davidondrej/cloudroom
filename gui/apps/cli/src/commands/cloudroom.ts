import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, constants, copyFile, cp, link, lstat, mkdir, mkdtemp, readdir, readlink, realpath, rename, rm, rmdir, stat, symlink } from "node:fs/promises";
import { basename, dirname, join, posix, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { Command } from "commander";
import type { AutoDeleteDays, CloudEnvironmentChange, CloudVps } from "@cloudroom/sdk";
import { action } from "../action.js";
import { createCliRoomSdk } from "../client.js";
import { resolveContextThreadId } from "../context-env.js";
import { resolveLocalHostId } from "../daemon.js";
import { CLOUD_CREDIT_LIMIT, FREE_THREAD_LIMIT, cloudStartWait, outputJson, requireThreadIdOrSelf, type JsonOutputOptions } from "./helpers.js";
import { VPS_HINT_TIMEOUT_MS, vpsDiskLine } from "./machine.js";

/** VM paths may start with ~ (the agent home); everything else stays literal. */
function quote(path: string): string {
  const [prefix, rest] = path === "~" ? ['"$HOME"', ""] : path.startsWith("~/") ? ['"$HOME"/', path.slice(2)] : ["", path];
  return rest ? prefix + literal(rest) : prefix;
}

function literal(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`;
}

const TAR = process.platform === "win32" ? `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\tar.exe` : "tar";

// One `&&` step, so a missing path fails here instead of sending an empty archive. A pulled symlink is followed (-H, -h):
// skipping it also left nothing to unpack (#1454).
export const WINDOWS_PULL_ARCHIVE = `ls -d -- "$n" >/dev/null && { l=$(find -H "$n" -type l | wc -l); [ "$l" = 0 ] || printf 'Skipped %s symlink(s): Windows tar cannot create them.\\n' "$l" >&2; find -H "$n" ! -type l -print0 | tar -h --null --no-recursion -cf - -T -; }`;

const THIS_COMPUTER = process.platform === "win32" ? "this PC" : process.platform === "darwin" ? "this Mac" : "this computer";
const COMPUTER_TITLE = process.platform === "darwin" ? "Mac" : "Computer";

function endsWithSeparator(path: string): boolean {
  return path.endsWith("/") || (process.platform === "win32" && path.endsWith("\\"));
}

function lastLine(output: Buffer): string {
  return output.toString().trim().split("\n").pop() ?? "";
}

async function readStdin(): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

const AUTO_DELETE_CHOICES = ["30", "90", "180", "365", "never"];
const ANTIGRAVITY_UUID_RE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/;

function antigravityRequestId(raw: string | undefined): string {
  if (raw === undefined) return randomUUID();
  const normalized = raw.trim().toLowerCase();
  if (!ANTIGRAVITY_UUID_RE.test(normalized)) throw new Error("--request-id must be a UUID.");
  return normalized;
}

function antigravityTicket(raw: string): string {
  const ticket = raw.trim();
  if (!ticket || ticket.length > 4096) throw new Error("Invalid Antigravity sign-in ticket.");
  return ticket;
}

async function readPipedSecret(pipeWhat: string, label: string, maxChars = 4096): Promise<string> {
  if (process.stdin.isTTY) throw new Error(`Pipe ${pipeWhat} into this command.`);
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    bytes += buf.byteLength;
    if (bytes > maxChars + 64) throw new Error(`${label} is too long.`);
    chunks.push(buf);
  }
  const value = Buffer.concat(chunks).toString("utf8").trim();
  if (!value) throw new Error(`${label} is empty.`);
  if (value.length > maxChars) throw new Error(`${label} is too long.`);
  return value;
}

function antigravityConnectedLine(result: { email?: string | null }): string {
  return `connected${result.email ? ` · ${result.email}` : ""}`;
}

type VmTarget = { thread?: string };
const THREAD_OPTION = ["--thread <id>", "Cloud thread whose sandbox to use; required unless you have a cloud VM"] as const;

/** Runs on the VM or sandbox and fails with its error output unless the command succeeds. */
async function runOnVm(url: string, target: VmTarget, command: string, stdin: Buffer = Buffer.alloc(0)): Promise<{ stdout: Buffer; stderr: Buffer }> {
  const result = await createCliRoomSdk(url).cloudroom.runOnVm({ command, stdin: stdin.toString("hex"), threadId: target.thread });
  if (result.truncated) throw new Error("Transfer exceeded the 16 MiB limit.");
  if (result.code !== 0) throw new Error(Buffer.from(result.stderr, "hex").toString().trimEnd() || `VM command failed (${result.code})`);
  return { stdout: Buffer.from(result.stdout, "hex"), stderr: Buffer.from(result.stderr, "hex") };
}

// Under the 16 MiB a command may take in or print; the app splits a pushed piece again for the sandbox proxy.
const PIECE = 12 * 1024 * 1024;

/** Moves one piece, up to three times. */
async function retried<T>(move: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try { return await move(); }
    catch (error) { if (attempt === 3) throw error; }
  }
}

/** Streams `from` as a gzipped tar directly to `remote` on the VM piece by piece, so big pushes never sit in memory
 *  or stage archives in the OS temp folder (feedback #490, #6074). Each piece first truncates to its offset, so a
 *  retry never duplicates data. Calls `onUpload` before the first remote write so callers know whether to clean up. */
async function uploadTar(url: string, target: VmTarget, from: string, remote: string, onUpload: () => void): Promise<void> {
  const tar = spawn(TAR, ["--no-xattrs", "-czf", "-", "-C", dirname(from), "--", basename(from)], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  const stderrChunks: Buffer[] = [];
  let stderrBytes = 0;
  tar.stderr.on("data", (chunk: Buffer) => {
    if (stderrBytes >= 65_536) return;
    const slice = chunk.subarray(0, 65_536 - stderrBytes);
    stderrChunks.push(slice);
    stderrBytes += slice.length;
  });
  let tarExited = false;
  const tarDone = new Promise<void>((resolve, reject) => {
    tar.on("error", (error) => { tarExited = true; reject(error); });
    tar.on("close", (code, signal) => {
      tarExited = true;
      if (code === 0) resolve();
      else reject(new Error(Buffer.concat(stderrChunks).toString().trimEnd() || `tar failed (${signal ?? code})`));
    });
  });
  tarDone.catch(() => {});

  let pending: Buffer[] = [];
  let buffered = 0;
  let offset = 0;
  const sendPiece = async (piece: Buffer, more: boolean) => {
    onUpload();
    await retried(() => runOnVm(url, target, `mkdir -p ~/.cache/cloudroom && truncate -s ${offset} ${remote} && cat >> ${remote}`, piece));
    offset += piece.length;
    if (more || offset > piece.length) process.stderr.write(`Sent ${Math.round(offset / 2 ** 20)} MiB\n`);
  };
  try {
    for await (const raw of tar.stdout) {
      let chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      while (buffered + chunk.length > PIECE) {
        const need = PIECE - buffered;
        pending.push(chunk.subarray(0, need));
        const piece = Buffer.concat(pending, PIECE);
        pending = [];
        buffered = 0;
        chunk = chunk.subarray(need);
        await sendPiece(piece, true);
      }
      if (chunk.length > 0) {
        pending.push(chunk);
        buffered += chunk.length;
      }
    }
    await tarDone;
    if (buffered > 0) await sendPiece(Buffer.concat(pending, buffered), false);
  } catch (error) {
    tar.stdout.destroy();
    if (!tarExited) tar.kill();
    await tarDone.catch(() => {});
    throw error;
  }
}

/** Streams the tar that `pack` prints on the VM piece by piece, so big pulls never sit in memory or stage archives in
 *  the OS temp folder (#6074). The first piece comes with the answer, so a small pull takes one request; the rest waits
 *  in the VM's /tmp. Each piece is gzipped, not the whole tar: gzipping a big one outlasts the 100 s a proxy waits. */
async function startPull(url: string, target: VmTarget, pack: string): Promise<{ stderr: Buffer; stream: AsyncIterable<Buffer>; close: () => Promise<void> }> {
  const rest = `/tmp/cloudroom-pull-${randomUUID()}.tar`;
  let cleaned = false;
  const close = async () => {
    if (cleaned) return;
    cleaned = true;
    await runOnVm(url, target, `rm -f ${rest}`).catch(() => {});
  };
  let first: { stdout: Buffer; stderr: Buffer };
  let size: number;
  let head: Buffer;
  try {
    first = await runOnVm(url, target, `set -o pipefail; { ${pack}; } | { head -c ${PIECE} | gzip -1; cat > ${rest}; } && wc -c < ${rest} >&2 && { [ -s ${rest} ] || rm ${rest}; }`);
    const rawSize = lastLine(first.stderr).trim();
    size = /^\d+$/.test(rawSize) ? Number(rawSize) : Number.NaN;
    if (size === 0) cleaned = true;
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("Could not unpack the copied files.");
    head = gunzipSync(first.stdout, { maxOutputLength: PIECE });
  } catch (error) {
    await close();
    throw error;
  }
  const headLength = head.length;
  let firstPiece: Buffer | null = head;
  async function* stream(): AsyncGenerator<Buffer> {
    try {
      if (firstPiece !== null) {
        const piece = firstPiece;
        firstPiece = null;
        yield piece;
      }
      for (let offset = 0; offset < size; offset += PIECE) {
        const piece = await retried(async () =>
          gunzipSync((await runOnVm(url, target, `set -o pipefail; dd bs=${PIECE} skip=${offset / PIECE} count=1 iflag=fullblock status=none < ${rest} | gzip -1`)).stdout, { maxOutputLength: PIECE }),
        );
        if (piece.length === 0) throw new Error("Could not unpack the copied files.");
        yield piece;
        process.stderr.write(`Received ${Math.round((headLength + offset + piece.length) / 2 ** 20)} of ${Math.round((headLength + size) / 2 ** 20)} MiB\n`);
      }
    } finally {
      await close();
    }
  }
  return { stderr: first.stderr, stream: stream(), close };
}

/** A pulled copy's name in a folder: the VM path's last part, or null for `.`, `..`, and `~`, which only the VM can name. */
function pullName(source: string): string | null {
  const path = source.replace(/\/+$/, "");
  const name = path === "~" ? "" : posix.basename(path);
  return ["", ".", ".."].includes(name) ? null : name;
}

/** Removes a staging folder, even when the VM's archive left read-only folders tar extracted, which block removal. */
async function discard(staging: string): Promise<void> {
  await rm(staging, { recursive: true, force: true }).catch(async () => {
    const open = async (path: string): Promise<void> => {
      await chmod(path, 0o700).catch(() => {});
      for (const kid of await readdir(path, { withFileTypes: true }).catch(() => [])) if (kid.isDirectory()) await open(join(path, kid.name));
    };
    await open(staging);
    await rm(staging, { recursive: true, force: true }).catch(() => {});
  });
}

/** Pipes tar bytes straight into `tar -xf - -C staging` without touching the OS temp folder. */
async function unpackTar(archive: Uint8Array | AsyncIterable<Uint8Array>, staging: string): Promise<void> {
  const tar = spawn(TAR, ["-xf", "-", "-C", staging], { stdio: ["pipe", "inherit", "inherit"] });
  let tarExited = false;
  let stdinClosed = false;
  let stdinError: Error | null = null;
  const tarDone = new Promise<void>((resolve, reject) => {
    tar.on("error", (error) => { tarExited = true; reject(error); });
    tar.on("close", (code) => {
      tarExited = true;
      if (code === 0) resolve();
      else reject(new Error("Could not unpack the copied files."));
    });
  });
  tarDone.catch(() => {});
  tar.stdin.on("close", () => { stdinClosed = true; });
  tar.stdin.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EPIPE" || error.code === "ERR_STREAM_DESTROYED") { stdinClosed = true; return; }
    stdinError ??= error;
  });

  const writeChunk = (chunk: Uint8Array): Promise<boolean> => {
    if (tarExited || stdinClosed || stdinError || tar.stdin.destroyed || tar.stdin.writableEnded) return Promise.resolve(false);
    return new Promise<boolean>((resolve, reject) => {
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        tar.stdin.off("drain", onDrain);
        tar.stdin.off("close", onClose);
        tar.stdin.off("error", onError);
        tar.off("close", onClose);
        tar.off("error", onClose);
        fn();
      };
      const onDrain = () => finish(() => resolve(true));
      const onClose = () => finish(() => resolve(false));
      const onError = (error: NodeJS.ErrnoException) =>
        finish(() => (error.code === "EPIPE" || error.code === "ERR_STREAM_DESTROYED" ? resolve(false) : reject(error)));
      tar.stdin.on("drain", onDrain);
      tar.stdin.on("close", onClose);
      tar.stdin.on("error", onError);
      tar.on("close", onClose);
      tar.on("error", onClose);
      if (tar.stdin.write(chunk)) finish(() => resolve(true));
    });
  };

  try {
    if (archive instanceof Uint8Array) {
      await writeChunk(archive);
    } else {
      for await (const chunk of archive) {
        if (tarExited || stdinClosed || stdinError) break;
        if (!(await writeChunk(chunk))) break;
      }
    }
    if (!tar.stdin.destroyed && !tar.stdin.writableEnded) tar.stdin.end();
  } catch (error) {
    tar.stdin.destroy();
    if (!tarExited) tar.kill();
    await tarDone.catch(() => {});
    throw error;
  }
  await tarDone;
  if (stdinError) throw stdinError;
}

/** Unpacks a pulled archive in a temp folder and places only its one item, so the VM can't add other files. `inside`:
 *  into the `target` folder, under a name chosen here; else at `target`, a new name. Returns where the copy landed.
 *  Into a folder it is like `cp -R`: a folder merges with one of the same name (which keeps its own mode),
 *  a file or symlink replaces what is there, and a type clash is refused. A symlink at `to` is replaced, never followed. */
export async function placePull(archive: Uint8Array | AsyncIterable<Uint8Array>, source: string, target: string, inside: boolean): Promise<string> {
  const taken = (path: string) => new Error(`${path} already exists; nothing was copied.`);
  const staging = await mkdtemp(join(await realpath(inside ? target : dirname(target)), ".cloudroom-"));
  try {
    await unpackTar(archive, staging);
    const [entry, ...rest] = await readdir(staging);
    if (!entry || rest.length) throw new Error("Could not unpack the copied files.");
    const copy = join(staging, entry);
    const kind = await lstat(copy);
    if (!inside) {
      // mkdir claims the name. Windows can't rename a folder onto it, even empty (#1396), so it moves the contents in.
      const fill = async () => { if (process.platform !== "win32") return rename(copy, target); for (const kid of await readdir(copy)) await rename(join(copy, kid), join(target, kid)); };
      const placed = kind.isDirectory() ? mkdir(target).then(() => fill().catch(async (error) => { await rmdir(target).catch(() => {}); throw error; }))
        : kind.isSymbolicLink() ? readlink(copy).then((path) => symlink(path, target))
        : link(copy, target).catch((error: NodeJS.ErrnoException) => { if (error.code === "EEXIST") throw error; return copyFile(copy, target, constants.COPYFILE_EXCL); });
      await placed.catch((error: NodeJS.ErrnoException) => { throw error.code === "EEXIST" ? taken(target) : error; });
      return target;
    }
    const name = pullName(source);
    const hint = `Give the copy a new name instead: room-cli vm pull ${source} ${join(target, "<new-name>")}`;
    if (name === null && (!/^[\p{L}\p{N}]/u.test(entry) || !kind.isDirectory())) throw new Error(`The VM named this copy "${entry}". ${hint}`);
    if (name !== null && process.platform === "win32" && /[\\:]/.test(name)) throw new Error(`"${name}" isn't a file name on ${THIS_COMPUTER}. ${hint}`);
    const to = join(await realpath(target), name ?? entry);
    const there = await lstat(to).catch(() => null);
    if (!there) await rename(copy, to);
    else if (name === null) throw taken(to);
    else if (kind.isDirectory() && there.isDirectory()) await cp(copy, to, { recursive: true, force: true, verbatimSymlinks: true });
    else if (kind.isDirectory() || there.isDirectory()) throw new Error(`Can't copy a ${kind.isDirectory() ? "folder" : "file"} onto the ${there.isDirectory() ? "folder" : "file"} ${to}.`);
    else await rename(copy, to);
    return to;
  } finally {
    await discard(staging);
  }
}

export function registerVmCommands(program: Command, getUrl: () => string): void {
  const vm = program.command("vm").description("Run commands and copy files on your cloud VM or a Cloud thread's sandbox, as its agent account");
  vm.command("run <command>").description("Run a shell command on the VM or sandbox (quote it). Exits with its code, except 1 when it succeeded but its output passed 16 MiB and was cut (it still ran; redirect output there if only the status matters).")
    .option(...THREAD_OPTION)
    .option("--cwd <dir>", "Folder, relative to the agent home")
    .option("--stdin", "Forward standard input")
    .action(action(async (command: string, options: VmTarget & { cwd?: string; stdin?: boolean }) => {
      const stdin = options.stdin ? await readStdin() : Buffer.alloc(0);
      const result = await createCliRoomSdk(getUrl()).cloudroom.runOnVm({ command, stdin: stdin.toString("hex"), cwd: options.cwd, threadId: options.thread });
      process.stdout.write(Buffer.from(result.stdout, "hex"));
      process.stderr.write(Buffer.from(result.stderr, "hex"));
      if (result.truncated) process.stderr.write("Output exceeded 16 MiB and was truncated.\n");
      // #1817: cut output must not pass `&&` or `set -e` as complete. A failed command keeps its own code.
      const cut = result.truncated && result.code === 0;
      if (cut) process.stderr.write("The command exited 0, but its output was cut, so this exits 1. Write it to a file and copy it with `room-cli vm pull`.\n");
      process.exitCode = cut ? 1 : result.code ?? 1;
    }));
  vm.command("pull <vm-path> [local-path]").description(`Copy a VM or sandbox file or folder to ${THIS_COMPUTER}, like cp: into an existing folder or a path ending in / (default: current folder), else under that new name, which must not exist yet.`)
    .option(...THREAD_OPTION)
    .action(action(async (source: string, target = ".", options: VmTarget = {}) => {
      // Git Bash turns /code/x into C:/Program Files/Git/code/x before room-cli sees it (#1454).
      if (process.platform === "win32" && /^[A-Za-z]:[\\/]/.test(source)) throw new Error(`${source} is a path on ${THIS_COMPUTER}, not the VM. Git Bash rewrites arguments that start with /; run MSYS_NO_PATHCONV=1 room-cli vm pull <vm-path> <local-path> instead.`);
      const inside = endsWithSeparator(target) || await stat(target).then((s) => s.isDirectory(), () => false);
      const taken = new Error(`${target} already exists; nothing was copied.`);
      if (!inside && await lstat(target).then(() => true, () => false)) throw taken;
      const pull = await startPull(getUrl(), options, `p=${quote(source)}; case $p in */) [ -L "\${p%/}" ] && p=$p.;; esac; case $(basename -- "$p") in .|..) p=$(cd -P -- "$p" >/dev/null && pwd -P) || exit 1;; esac; `
        + `n=$(basename -- "$p"); cd -- "$(dirname -- "$p")" && ${process.platform === "win32" ? WINDOWS_PULL_ARCHIVE : `tar -cf - -- "$n"`}`);
      try {
        if (process.platform === "win32") process.stderr.write(pull.stderr.toString().trim().split("\n").slice(0, -1).map((line) => `${line}\n`).join(""));
        await mkdir(inside ? target : dirname(target), { recursive: true });
        console.log(JSON.stringify({ copied: source, to: await placePull(pull.stream, source, target, inside) }));
      } finally {
        await pull.close();
      }
    }));
  vm.command("push <local-path> [vm-path]").description(`Copy a file or folder from ${THIS_COMPUTER} to the VM or sandbox, like cp: into an existing folder or a path ending in / (default: agent home), else under that new name, which must not exist yet.`)
    .option(...THREAD_OPTION)
    .action(action(async (source: string, target = "~", options: VmTarget = {}) => {
      const linked = source.endsWith("/") && await lstat(source.replace(/\/+$/, "")).then((s) => s.isSymbolicLink(), () => false);
      const from = linked || [".", ".."].includes(basename(source)) ? await realpath(source) : source;
      const remote = `~/.cache/cloudroom/push-${randomUUID()}.tgz`;
      let uploaded = false;
      let to: string;
      try {
        await uploadTar(getUrl(), options, from, remote, () => { uploaded = true; });
        to = lastLine((await runOnVm(getUrl(), options, `f=${remote}; d=${quote(target)}; n=${literal(basename(from))}; p=$(dirname -- "$d"); mkdir -p -- "${target.endsWith("/") ? "$d" : "$p"}" || exit 1; `
          + `used() { [ -e "$d" ] || [ -L "$d" ] && printf 'VM path %s already exists; nothing was copied.\\n' "$d" >&2; }; `
          + `if [ -d "$d" ]; then x=$d; to=\${d%/}/$n; else used && exit 1; x=$(mktemp -d "$p/.cloudroom.XXXXXX"); trap 'rm -rf "$x"; exit 1' 1 2 15; to=$d; fi; `
          + `tar -xzf "$f" -C "$x"; s=$?; [ "$x" = "$d" ] || { [ $s = 0 ] && ! used && mv -- "$x/$n" "$d" || s=1; rm -rf "$x"; }; `
          + `rm -f -- "$f"; [ $s != 0 ] || printf '%s\\n' "$to"; exit $s`)).stdout);
      } catch (error) {
        if (uploaded) await runOnVm(getUrl(), options, `rm -f -- ${remote}`).catch(() => {});
        throw error;
      }
      console.log(JSON.stringify({ copied: source, to }));
    }));
}

export function registerImportCommands(program: Command, getUrl: () => string): void {
  const group = program.command("import").description("Bring work over from other agent apps");
  group.command("bb").description("Copy open BB threads into idle Local threads with full history. Sends no prompts; BB is never changed.")
    .option("--json", "Print JSON")
    .action(action(async (options: JsonOutputOptions) => {
      const result = await createCliRoomSdk(getUrl()).cloudroom.importBb(await resolveLocalHostId());
      if (outputJson(options, result)) return;
      for (const thread of result.imported) console.log(`Imported  ${thread.title} → ${thread.threadId}`);
      for (const thread of result.skipped) console.log(`Skipped   ${thread.title}: ${thread.reason}`);
      if (!result.imported.length && !result.skipped.length) console.log("No open BB threads found.");
    }));
  for (const [command, harness, app] of [
    ["claude-code", "claude-code", "Claude Code"],
    ["codex", "codex", "Codex"],
    ["pi", "pi", "Pi"],
    ["hermes", "acp-hermes-agent", "Hermes Agent"],
    ["antigravity", "acp-antigravity", "Antigravity"],
    ["opencode", "acp-opencode", "OpenCode"],
    ["cursor", "acp-cursor", "Cursor"],
    ["grok", "acp-grok", "Grok Build"],
    ["t3code", "t3code", "T3 Code"],
    ["conductor", "conductor", "Conductor"],
  ] as const) {
    const textOnly = harness === "acp-hermes-agent" || harness === "acp-antigravity" || harness === "acp-cursor" || harness === "acp-grok";
    const sub = group.command(command).description(`Copy recent ${app} chats from ${THIS_COMPUTER} into idle Local threads with their messages.${textOnly ? " Text only: the agent reads the old messages instead of resuming the session." : harness === "t3code" || harness === "conductor" ? " Claude Code and Codex chats keep their memory; chats from other agents come over as text." : ""}${harness === "conductor" ? " --path imports every chat in a Conductor Cloud export (its unzipped folder or the .zip)." : ""} Sends no prompts; ${app} is never changed.`)
      .option("--days <days>", "Only chats active in the last N days", "30")
      .option("--id <id>", "Only this chat, by the ID --dry-run prints. Repeat for more. Ignores --days", (id: string, ids: string[]) => [...ids, id], [] as string[])
      .option("--dry-run", "List the chats without importing them")
      .option("--json", "Print JSON");
    if (harness === "conductor") sub.option("--path <path>", "A Conductor Cloud export: its unzipped folder or the .zip");
    if (harness === "claude-code") sub.option("--config-dir <folder>", "Read chats from another Claude Code config folder (a CLAUDE_CONFIG_DIR). Each imported chat is copied into the default one; the original stays");
    sub.action(action(async (options: JsonOutputOptions & { days: string; id: string[]; dryRun?: boolean; path?: string; configDir?: string }) => {
        if (harness === "conductor" || !options.dryRun) {
          (await import("../plugin-cli-proxy.js")).allowLongRequests();
        }
        if (options.path !== undefined && options.id.length) throw new Error("--id can't be used with --path: an export imports as a whole.");
        const sdk = createCliRoomSdk(getUrl()).cloudroom;
        if (options.path && options.dryRun) {
          const { sessions } = await sdk.conductorExport(resolve(options.path));
          if (outputJson(options, { sessions })) return;
          for (const session of sessions) console.log(`${session.title}  (${session.cwd})`);
          if (!sessions.length) console.log("No new chats in this Conductor export.");
          return;
        }
        if (options.path) {
          const result = await sdk.importConductorExport(await resolveLocalHostId(), resolve(options.path));
          if (outputJson(options, result)) return;
          for (const thread of result.imported) console.log(`Imported  ${thread.title} → ${thread.threadId}`);
          for (const thread of result.skipped) console.log(`Skipped   ${thread.title}: ${thread.reason}`);
          if (!result.imported.length && !result.skipped.length) console.log("No new chats in this Conductor export.");
          return;
        }
        const since = Date.now() - Number(options.days) * 86_400_000;
        const configDir = options.configDir === undefined ? undefined : resolve(options.configDir);
        const found = await sdk.nativeSessions(undefined, configDir);
        if (harness === "t3code" && found.t3Error) throw new Error(found.t3Error);
        // Chats the listing left out show with a reason, so none vanish silently (#2314). `--id` picks chats whatever their age (#1071).
        const mine = <T extends { harness: string }>(items: T[] = []) => items.filter((item) => item.harness === harness);
        const chosen = (item: { id: string; updatedAt: number }) => options.id.length ? options.id.includes(item.id) : item.updatedAt >= since;
        const sessions = mine(found.sessions).filter(chosen);
        const skipped = mine(found.skipped).filter(chosen).map(({ updatedAt: _updatedAt, ...chat }) => chat);
        const missing = options.id.filter((id) => !sessions.some((session) => session.id === id));
        if (missing.length) throw new Error(`Nothing was imported. ${missing.map((id) => `${id}: ${skipped.find((chat) => chat.id === id)?.reason ?? `no new ${app} chat with this ID (unknown or already imported).`}`).join(" ")}`);
        const older = options.id.length ? 0 : mine(found.sessions).length + mine(found.skipped).length - sessions.length - skipped.length;
        const leftOut = options.id.length ? [] : [...mine(found.leftOut), ...older ? [{ harness, reason: `older than ${options.days} days (use --days)`, count: older }] : []];
        const printLeftOut = () => {
          for (const chat of skipped) console.log(`Skipped   ${chat.title}: ${chat.reason}`);
          for (const { count, reason } of leftOut) console.log(`Left out  ${count} chat${count === 1 ? "" : "s"} ${reason}`);
        };
        if (options.dryRun || !sessions.length) {
          if (outputJson(options, { sessions, skipped, leftOut })) return;
          for (const session of sessions) console.log(`${session.title}  (${session.cwd})  ${session.id}`);
          if (!sessions.length) console.log(`No new ${app} chats from the last ${options.days} days.`);
          printLeftOut();
          return;
        }
        if (!options.json) printLeftOut();
        // Batches of 20 like the app, so each request stays short and progress prints as it goes. `--id` sends one all-or-nothing batch.
        const hostId = await resolveLocalHostId();
        const result: Awaited<ReturnType<typeof sdk.importSessions>> = { imported: [], skipped: [...skipped] };
        const size = options.id.length ? sessions.length : 20;
        for (let index = 0; index < sessions.length; index += size) {
          const batch = await sdk.importSessions(hostId, sessions.slice(index, index + size).map(({ harness, id }) => ({ harness, id })), configDir, options.id.length > 0 || undefined);
          result.imported.push(...batch.imported);
          result.skipped.push(...batch.skipped);
          if (options.json) continue;
          for (const thread of batch.imported) console.log(`Imported  ${thread.title} → ${thread.threadId}`);
          for (const thread of batch.skipped) console.log(`Skipped   ${thread.title}: ${thread.reason}`);
        }
        outputJson(options, { ...result, leftOut });
      }));
  }
  group.command("share <link>").description("Copy a thread someone shared with you (a cloudroom.dev/s/... link) into a new Local thread. Its agent starts by reading it and summing up.")
    .option("--json", "Print JSON")
    .action(action(async (link: string, options: JsonOutputOptions) => {
      const result = await createCliRoomSdk(getUrl()).cloudroom.continueShare(link);
      if (!outputJson(options, result)) console.log(`Copied into ${result.threadId}.`);
    }));
}

/** Agents send Cloudroom feedback straight to David (ADR 0158). `report` is the old hidden name. Prints {"sent":false} while it is off in Settings. */
export function registerFeedbackCommand(program: Command, getUrl: () => string, name: "feedback" | "report"): void {
  program.command(`${name} <message>`, { hidden: name === "report" }).description("Send David, Cloudroom's founder, a bug, friction, or idea: what happened and the exact error, up to 4,000 characters. No secrets or code.")
    .action(action(async (message: string) => {
      console.log(JSON.stringify(await createCliRoomSdk(getUrl()).cloudroom.reportBug({ message, threadId: resolveContextThreadId() })));
    }));
}

/** `room-cli usage` on this computer, the same as in Cloud threads (core/src/session/report.rs): the plan's Cloud Credits,
 *  and with a view the last 7 UTC days, written by the website. */
export function registerUsageCommand(program: Command, getUrl: () => string): void {
  program.command("usage [threadId]").description("Show the account's Cloud Credits; with a thread ID, that thread and its subagents hour by hour, last 7 days")
    .option("--days", "Credits per UTC day and by category, last 7 days")
    .option("--threads", "Credits per thread, last 7 days (--json lists every thread)")
    .option("--json", "Print JSON")
    .action(action(async (threadId: string | undefined, options: JsonOutputOptions & { days?: boolean; threads?: boolean }) => {
      const views = [options.days ? "days" : "", options.threads ? "threads" : "", threadId ?? ""].filter(Boolean);
      if (views.length > 1) throw new Error("Use one of --days, --threads, or a thread ID.");
      const usage = await createCliRoomSdk(getUrl()).cloudroom.usage(views[0]);
      if (outputJson(options, usage)) return;
      const { plan, credits, credits_limit: limit, extra_credits: extra = 0 } = usage;
      console.log(!plan || limit === undefined ? "This account's Cloud Credits aren't metered."
        : credits == null ? `Cloud Credits (${plan} plan) are being counted. Try again in a few minutes.`
        : `Cloud Credits (${plan} plan): ${Math.round(credits)} of ${Math.round(limit)} used in the last 30 days (${Math.round(limit > 0 ? credits / limit * 100 : 100)}%), ${Math.round(extra)} extra credits left. Cloud sandboxes stop when none are left.`);
      if (usage.text) console.log(`\n${usage.text}`);
      else if (!views.length) console.log("History: room-cli usage --days, --threads, or THREAD_ID.");
    }));
}

export function registerCloudCommands(program: Command, getUrl: () => string): void {
  const group = program.command("cloud").description("Manage your Cloudroom account and VM or teleport a thread");
  group.command("status").option("--json", "Print JSON").action(action(async (options: JsonOutputOptions) => {
    // Sandbox `storage` is null; the account's own VPS has one disk for all its threads, so status shows it (#1512).
    const [status, vps] = await Promise.all([
      createCliRoomSdk(getUrl()).cloudroom.status(),
      createCliRoomSdk(getUrl(), VPS_HINT_TIMEOUT_MS).cloudroom.vps().then((found) => (found.connected ? found : null), () => null),
    ]);
    if (!outputJson(options, { ...status, vps })) console.log(`${status.account?.email ?? "Signed out"}\n${status.signingIn ? "Waiting for browser confirmation" : status.ready ? "Cloud connected" : status.error ?? "Cloud unavailable"}${status.signInError ? `\n${status.signInError}` : ""}${status.previews?.explained && status.previews.state === "offline" && status.previews.message ? `\n${COMPUTER_TITLE} access and previews can't connect: ${status.previews.message}` : ""}${vps ? `\n${vpsDiskLine(vps)}` : ""}`);
    if (!options.json) {
      if (status.cloudLimit?.kind === "threads") console.log(FREE_THREAD_LIMIT);
      else if (status.cloudLimit?.kind === "credits") console.log(CLOUD_CREDIT_LIMIT);
    }
  }));
  group.command("check").description(`Make ${COMPUTER_TITLE} access and previews check their connection to Cloudroom now`).option("--json", "Print JSON").action(action(async (options: JsonOutputOptions) => {
    await createCliRoomSdk(getUrl()).cloudroom.checkPreviews();
    if (!outputJson(options, { ok: true })) console.log("Checking now. Run room-cli cloud status in a few seconds for the result.");
  }));
  const claude = group.command("claude").description("Check Claude Code authentication in Cloud");
  claude.command("status").option("--json", "Print JSON").action(action(async (options: JsonOutputOptions) => {
    const result = await createCliRoomSdk(getUrl()).cloudroom.claudeAuth();
    if (!outputJson(options, result)) console.log(`${result.state}${result.message ? `\n${result.message}` : ""}`);
  }));
  const codex = group.command("codex").description("Connect Codex on your cloud VM");
  codex.command("status").option("--json", "Print JSON").action(action(async (options: JsonOutputOptions) => {
    const result = await createCliRoomSdk(getUrl()).cloudroom.codexAuth();
    if (!outputJson(options, result)) console.log(`${result.state}${result.email ? ` · ${result.email}` : ""}${result.message ? `\n${result.message}` : ""}`);
  }));
  // Whether this account may use Uncensored, as the website says: scans check it before starting its readers (#5181).
  // A denial is read once more, so credits bought or the notice confirmed a moment ago count.
  const uncensored = group
    .command("uncensored")
    .description("Check whether this account can use Uncensored");
  uncensored
    .command("status")
    .option("--json", "Print JSON")
    .action(
      action(async (options: JsonOutputOptions) => {
        const sdk = createCliRoomSdk(getUrl());
        let status = await sdk.cloudroom.uncensored();
        if (status.eligible !== true || status.accepted !== true)
          status = await sdk.cloudroom.uncensored({ action: "refresh" });
        const state = status.eligible !== true
          ? "not-eligible"
          : status.accepted !== true
            ? "not-accepted"
            : "ready";
        const message =
          state === "not-eligible"
            ? "Uncensored requires a paid Cloudroom plan or at least $10 in purchased Cloud Credits. Visit https://www.cloudroom.dev/billing"
            : state === "not-accepted"
              ? "Confirm the one-time Uncensored notice in the app's harness picker first."
              : null;
        if (!outputJson(options, { state, message }))
          console.log(`${state}${message ? `\n${message}` : ""}`);
      }),
    );
  codex.command("login").requiredOption("--request-id <id>", "Required. Any new ID, like a UUID; reuse it only after an uncertain response").option("--json", "Print JSON").action(action(async (options: JsonOutputOptions & { requestId: string }) => {
    const result = await createCliRoomSdk(getUrl()).cloudroom.codexLogin(options.requestId);
    if (!outputJson(options, result)) console.log(result.state === "waiting" ? `Open ${result.verification_url}\nEnter code: ${result.user_code}\nRun room-cli cloud codex status to verify.` : result.message ?? result.state);
  }));
  codex.command("cancel <request-id>").option("--json", "Print JSON").action(action(async (id: string, options: JsonOutputOptions) => {
    const result = await createCliRoomSdk(getUrl()).cloudroom.cancelCodexLogin(id);
    if (!outputJson(options, result)) console.log(result.message ?? result.state);
  }));
  const gitlab = group.command("gitlab").description("Connect GitLab.com for Cloud projects");
  gitlab.command("add <url>").description("Add a GitLab.com project").option("--json", "Print JSON").action(action(async (url:string,options:JsonOutputOptions)=>{
    const project=await createCliRoomSdk(getUrl()).cloudroom.addGitlabRepo({repo:url});
    if(!outputJson(options,project)) console.log(project.projectId);
  }));
  for (const command of ["status","login","cancel","disconnect"] as const) {
    gitlab.command(command).option("--json","Print JSON").action(action(async (options:JsonOutputOptions)=>{
      const state=await createCliRoomSdk(getUrl()).cloudroom.gitlabConnection(command==="login"?"start":command);
      if (!outputJson(options,state)) console.log(state.waiting ? "Open "+state.url : state.expired ? "Reconnect GitLab" : state.login ? "Connected as @"+state.login : "GitLab disconnected");
    }));
  }
  const github = group.command("github").description("Connect GitHub for cloud sandboxes");
  // The code's page comes first, then GitHub's page for picking repos, with no code.
  const githubNext = (result: { verification_url: string | null; user_code: string | null }) => `Open ${result.verification_url}\n${result.user_code ? `Enter code: ${result.user_code}` : "Pick your repos there."}`;
  github.command("status").option("--json", "Print JSON").action(action(async (options: JsonOutputOptions) => {
    const result = await createCliRoomSdk(getUrl()).cloudroom.githubAuth();
    if (!outputJson(options, result)) console.log(`${result.state}${result.state === "waiting" ? `\n${githubNext(result)}` : ""}${result.message ? `\n${result.message}` : ""}`);
  }));
  github.command("login").requiredOption("--request-id <id>", "Required. Any new ID, like a UUID; reuse it only after an uncertain response").option("--json", "Print JSON").action(action(async (options: JsonOutputOptions & { requestId: string }) => {
    const result = await createCliRoomSdk(getUrl()).cloudroom.githubLogin(options.requestId);
    if (!outputJson(options, result)) console.log(result.state === "waiting" ? `${githubNext(result)}\nRun room-cli cloud github status to verify.` : result.message ?? result.state);
  }));
  github.command("cancel <request-id>").option("--json", "Print JSON").action(action(async (id: string, options: JsonOutputOptions) => {
    const result = await createCliRoomSdk(getUrl()).cloudroom.cancelGithubLogin(id);
    if (!outputJson(options, result)) console.log(result.message ?? result.state);
  }));
  const cursor = group.command("cursor").description("Connect Cursor on your cloud VM");
  cursor.command("status").option("--json", "Print JSON").action(action(async (options: JsonOutputOptions) => {
    const result = await createCliRoomSdk(getUrl()).cloudroom.cursorAuth();
    if (!outputJson(options, result)) console.log(`${result.state}${result.email ? ` · ${result.email}` : ""}${result.verification_url ? `\nOpen ${result.verification_url}` : result.message ? `\n${result.message}` : ""}`);
  }));
  cursor.command("login").requiredOption("--request-id <id>", "Required. Any new ID, like a UUID; reuse it only after an uncertain response").option("--json", "Print JSON").action(action(async (options: JsonOutputOptions & { requestId: string }) => {
    const result = await createCliRoomSdk(getUrl()).cloudroom.cursorLogin(options.requestId);
    if (!outputJson(options, result)) console.log(result.verification_url ? `Open ${result.verification_url}` : `${result.message ?? result.state}\nRun room-cli cloud cursor status for the sign-in link.`);
  }));
  cursor.command("cancel <request-id>").option("--json", "Print JSON").action(action(async (id: string, options: JsonOutputOptions) => {
    const result = await createCliRoomSdk(getUrl()).cloudroom.cancelCursorLogin(id);
    if (!outputJson(options, result)) console.log(result.message ?? result.state);
  }));
  cursor.command("key").description("Read a Cursor API key from stdin, never a command argument").option("--json", "Print JSON").action(action(async (options: JsonOutputOptions) => {
    if (process.stdin.isTTY) throw new Error("Pipe your Cursor API key into this command.");
    let key = "";
    for await (const chunk of process.stdin) { key += String(chunk); if (key.length > 4097) throw new Error("Cursor key is too long"); }
    const result = await createCliRoomSdk(getUrl()).cloudroom.cursorApiKey(crypto.randomUUID(), key.trim());
    if (!outputJson(options, result)) console.log(result.message ?? result.state);
  }));
  const pi = group.command("pi").description("Connect Pi providers on your cloud VM");
  pi.command("key <provider>").description("Read a provider API key from stdin, never a command argument").option("--json", "Print JSON").action(action(async (provider: string, options: JsonOutputOptions) => {
    if (process.stdin.isTTY) throw new Error(`Pipe your ${provider} API key into this command.`);
    const result = await createCliRoomSdk(getUrl()).cloudroom.piApiKey(provider, (await readStdin()).toString().trim());
    if (!outputJson(options, result)) console.log(`Saved. Pi on your VM has logins for: ${result.providers.join(", ")}`);
  }));
  const antigravity = group.command("antigravity").description("Connect Antigravity for Cloud threads (separate from local agy login)");
  antigravity.command("status").description("Show whether Antigravity is connected in Cloud").option("--json", "Print JSON").action(action(async (options: JsonOutputOptions) => {
    const result = await createCliRoomSdk(getUrl()).cloudroom.antigravityAuth({ action: "status" });
    if (!outputJson(options, result)) {
      console.log(result.connected ? antigravityConnectedLine(result) : "not connected\nRun room-cli cloud antigravity login, pipe a Gemini API key into room-cli cloud antigravity key, or open Settings → Agents → Harness → Antigravity.");
    }
  }));
  antigravity.command("login").description("Start Google sign-in for Antigravity in Cloud (prints a link and ticket; finish with complete)")
    .option("--request-id <uuid>", "Reuse this UUID after an uncertain response")
    .option("--json", "Print JSON")
    .action(action(async (options: JsonOutputOptions & { requestId?: string }) => {
      const requestId = antigravityRequestId(options.requestId);
      (await import("../plugin-cli-proxy.js")).allowLongRequests();
      const result = await createCliRoomSdk(getUrl()).cloudroom.antigravityAuth({ action: "begin", requestId });
      const ok = Boolean(!result.restart && ((result.url && result.ticket) || result.connected));
      if (!outputJson(options, result)) {
        console.log(result.url && result.ticket
          ? `Open ${result.url}\nTicket: ${result.ticket}\nPipe Google's code into: room-cli cloud antigravity complete ${result.ticket}\nCancel with: room-cli cloud antigravity cancel ${result.ticket}`
          : result.connected ? antigravityConnectedLine(result)
          : result.restart ? "Google could not verify this sign-in. Start sign-in again."
          : "Antigravity sign-in did not return a link. Try again.");
      }
      if (!ok) process.exitCode = 1;
    }));
  antigravity.command("complete <ticket>").description("Finish Google sign-in by reading Google's code from stdin, never a command argument")
    .option("--json", "Print JSON")
    .action(action(async (rawTicket: string, options: JsonOutputOptions) => {
      const ticket = antigravityTicket(rawTicket);
      const code = await readPipedSecret("Google's sign-in code", "Google sign-in code");
      (await import("../plugin-cli-proxy.js")).allowLongRequests();
      const result = await createCliRoomSdk(getUrl()).cloudroom.antigravityAuth({ action: "complete", ticket, code });
      const ok = Boolean(result.connected && !result.restart);
      if (!outputJson(options, result)) {
        console.log(ok ? antigravityConnectedLine(result)
          : result.restart ? "Google could not verify this sign-in. Start sign-in again."
          : "Antigravity sign-in did not finish. Try again.");
      }
      if (!ok) process.exitCode = 1;
    }));
  antigravity.command("cancel <ticket>").description("Cancel an in-progress Google sign-in attempt")
    .option("--json", "Print JSON")
    .action(action(async (rawTicket: string, options: JsonOutputOptions) => {
      const ticket = antigravityTicket(rawTicket);
      const result = await createCliRoomSdk(getUrl()).cloudroom.antigravityAuth({ action: "cancel", ticket });
      if (!outputJson(options, result)) console.log("Sign-in cancelled.");
    }));
  antigravity.command("key").description("Read a Gemini API key from stdin, never a command argument")
    .option("--request-id <uuid>", "Reuse this UUID after an uncertain response")
    .option("--json", "Print JSON")
    .action(action(async (options: JsonOutputOptions & { requestId?: string }) => {
      const requestId = antigravityRequestId(options.requestId);
      const apiKey = await readPipedSecret("your Gemini API key", "Gemini API key");
      (await import("../plugin-cli-proxy.js")).allowLongRequests();
      const result = await createCliRoomSdk(getUrl()).cloudroom.antigravityAuth({ action: "key", requestId, apiKey });
      const ok = Boolean(result.connected && !result.restart);
      if (!outputJson(options, result)) {
        console.log(ok ? "connected"
          : result.restart ? "Antigravity could not verify this Gemini API key. Try again."
          : "Antigravity sign-in did not finish. Try again.");
      }
      if (!ok) process.exitCode = 1;
    }));
  antigravity.command("disconnect").description("Remove the Cloud Antigravity login (leaves local agy login untouched)")
    .option("--json", "Print JSON")
    .action(action(async (options: JsonOutputOptions) => {
      const result = await createCliRoomSdk(getUrl()).cloudroom.antigravityAuth({ action: "disconnect" });
      if (!outputJson(options, result)) console.log("Antigravity disconnected in Cloud.");
    }));
  const change = async (update: CloudEnvironmentChange, options: JsonOutputOptions, done: string) => {
    const environment = await createCliRoomSdk(getUrl()).cloudroom.updateEnvironment(update);
    if (!outputJson(options, environment)) console.log(done);
  };
  const piped = async (what: string) => {
    if (process.stdin.isTTY) throw new Error(`Pipe the ${what} into this command.`);
    return (await readStdin()).toString().replace(/\n$/, "");
  };
  const env = group.command("env").description("API keys every cloud thread gets as environment variables");
  env.command("list").description("Show key names (values stay hidden), GitHub repos, and the setup script").option("--json", "Print JSON").action(action(async (options: JsonOutputOptions) => {
    const { variables, repos, setup, commitEmail, commitSigning } = await createCliRoomSdk(getUrl()).cloudroom.environment();
    if (outputJson(options, { variables, repos, setup, commitEmail, commitSigning })) return;
    console.log(`API keys:${variables.map(({ name, hint }) => `\n  ${name}${hint ? `  …${hint}` : ""}`).join("") || " none"}`);
    console.log(`GitHub repos:${repos.map((repo) => `\n  ${repo}`).join("") || " none"}`);
    console.log(`Setup script:${setup ? `\n${setup.replace(/^/gm, "  ")}` : " none"}`);
    console.log(`Commit email: ${commitEmail || "your private GitHub address"}`);
    console.log(`Commit signing: ${commitSigning?.enabled ? `enabled (${commitSigning.publicKey})` : "off"}`);
  }));
  env.command("set <name>").description("Read the value from stdin, never a command argument").option("--json", "Print JSON").action(action(async (name: string, options: JsonOutputOptions) => {
    // Core keeps a Cloud Claude login over an app's key; only the commands Claude runs get the key (#1340).
    const note = /^ANTHROPIC_(API_KEY|AUTH_TOKEN)$/.test(name) ? "\nCloud Claude Code keeps using its own Claude login. Your app and the commands Claude runs still get this key." : "";
    await change({ action: "set", variables: { [name]: await piped(`value of ${name}`) } }, options, `Saved ${name}.${note}`);
  }));
  env.command("unset <name>").option("--json", "Print JSON").action(action(async (name: string, options: JsonOutputOptions) => {
    await change({ action: "remove", name }, options, `Removed ${name}.`);
  }));
  const repo = group.command("repo").description("GitHub repos cloned into every cloud sandbox, next to the project");
  repo.command("add <owner/name>").option("--json", "Print JSON").action(action(async (name: string, options: JsonOutputOptions) => {
    await change({ action: "addRepo", repo: name }, options, `Added ${name}. New cloud sandboxes clone it into /repos/<owner>/<repo>.`);
  }));
  repo.command("remove <owner/name>").option("--json", "Print JSON").action(action(async (name: string, options: JsonOutputOptions) => {
    await change({ action: "removeRepo", repo: name }, options, `Removed ${name}.`);
  }));
  const setup = group.command("setup").description("Script that runs once in each new cloud sandbox");
  setup.command("set").description("Read the script from stdin; empty input clears it").option("--json", "Print JSON").action(action(async (options: JsonOutputOptions) => {
    const script = await piped("setup script");
    await change({ action: "setup", setup: script }, options, script.trim() ? "Saved. New cloud sandboxes run it once." : "Setup script cleared.");
  }));
  group.command("commit-email [email]").description("Show or set the email cloud agents commit with; \"private\" goes back to your private GitHub address").option("--json", "Print JSON").action(action(async (email: string | undefined, options: JsonOutputOptions) => {
    if (email === undefined) {
      const { commitEmail } = await createCliRoomSdk(getUrl()).cloudroom.environment();
      if (!outputJson(options, { commitEmail })) console.log(commitEmail || "Your private GitHub address.");
      return;
    }
    const own = email.trim() === "private" ? "" : email.trim();
    await change({ action: "commitEmail", email: own }, options, own ? `Saved. Cloud agents commit as ${own}.` : "Cloud agents commit with your private GitHub address.");
  }));
  group.command("commit-signing [mode]").description("Show, enable, rotate, or disable SSH commit signing for Cloud sandboxes (on|off|rotate)").option("--json", "Print JSON").action(action(async (mode: string | undefined, options: JsonOutputOptions) => {
    const sdk = createCliRoomSdk(getUrl()).cloudroom;
    if (mode === undefined) {
      const { commitSigning } = await sdk.environment();
      if (!outputJson(options, { commitSigning: commitSigning ?? { enabled: false } })) {
        console.log(commitSigning?.enabled ? `Enabled.\nPublic key (GitHub Key type: Signing Key · GitLab Usage type: Signing):\n${commitSigning.publicKey}` : "Commit signing is off.");
      }
      return;
    }
    const map: Record<string, "enable" | "disable" | "rotate"> = { on: "enable", enable: "enable", off: "disable", disable: "disable", rotate: "rotate" };
    const picked = map[mode.trim().toLowerCase()];
    if (!picked) throw new Error("Use: on, off, or rotate.");
    const environment = await sdk.updateEnvironment({ action: "commitSigning", mode: picked });
    if (outputJson(options, environment)) return;
    if (picked === "disable") console.log("Commit signing disabled. Signing key deleted.");
    else console.log(`${picked === "rotate" ? "Rotated" : "Enabled"} commit signing.\nAdd to GitHub (https://github.com/settings/ssh/new — Key type: Signing Key) or GitLab (Usage type: Signing):\n${environment.commitSigning?.publicKey ?? ""}`);
  }));
  group.command("auto-delete [days]").description("Show or set how long unused cloud threads are kept: 30, 90, 180, 365, or never (as long as your plan allows)").option("--json", "Print JSON").action(action(async (days: string | undefined, options: JsonOutputOptions) => {
    const sdk = createCliRoomSdk(getUrl()).cloudroom;
    if (days !== undefined && !AUTO_DELETE_CHOICES.includes(days)) throw new Error(`Pick one of: ${AUTO_DELETE_CHOICES.join(", ")}.`);
    const result = days === undefined ? await sdk.autoDelete() : await sdk.setAutoDelete(days === "never" ? null : Number(days) as AutoDeleteDays);
    const kept = result.kept ?? result.days;
    const limit = result.plan && kept === result.plan.days ? `${result.plan.label} (${result.plan.name} limit)` : `${kept} days`;
    if (!outputJson(options, result)) console.log(kept === null ? "Unused cloud threads are kept forever." : `Unused cloud threads are deleted after ${limit}.`);
  }));
  group.command("thread-access [level]").description("Show or set what Cloud agents may do with your other threads: off, read, or full").option("--json", "Print JSON").action(action(async (level: string | undefined, options: JsonOutputOptions) => {
    const sdk = createCliRoomSdk(getUrl()).cloudroom;
    if (level !== undefined && level !== "off" && level !== "read" && level !== "full") throw new Error("Pick one of: off, read, full.");
    const result = level === undefined ? await sdk.threadAccess() : await sdk.setThreadAccess(level);
    if (!outputJson(options, result)) console.log({ off: "Cloud agents can't read or message your other threads.", read: "Cloud agents can read your other threads, not message them.", full: "Cloud agents can read and message your other threads." }[result.level]);
  }));
  group.command("sign-in").option("--project <id>", "Legacy prepared-project binding (optional)")
    .option("--website-url <url>", "Loopback website for local development")
    .option("--json", "Print JSON")
    .action(action(async (options: JsonOutputOptions & { project?: string; websiteUrl?: string }) => {
      const result = await createCliRoomSdk(getUrl()).cloudroom.signIn({ projectId: options.project, websiteUrl: options.websiteUrl });
      if (!outputJson(options, result)) console.log(`Open this link in your browser:\n${result.url}`);
    }));
  group.command("sign-in-code").description("Finish a pending sign-in with the browser code from stdin").option("--json", "Print JSON").action(action(async (options: JsonOutputOptions) => {
    if (process.stdin.isTTY) throw new Error("Pipe the sign-in code into this command.");
    await createCliRoomSdk(getUrl()).cloudroom.submitSignInCode((await readStdin()).toString().trim());
    if (!outputJson(options, { ok: true })) console.log("Signed in to Cloudroom.");
  }));
  for (const name of ["cancel", "logout"] as const) {
    group.command(name).option("--json", "Print JSON").action(action(async (options: JsonOutputOptions) => {
      await createCliRoomSdk(getUrl()).cloudroom[name]();
      if (!outputJson(options, { ok: true })) console.log(name === "logout" ? "Signed out of this app. Cloud agents keep running." : "Sign-in cancelled.");
    }));
  }
  registerTeleportSubcommand(group, getUrl, { autoTarget: false });
  group.command("share <thread-id>").description("Make a read-only link to a thread's messages, or update its shared copy. Tool output and files stay private; secrets are removed.")
    .option("--status", "Show the link without changing it")
    .option("--stop", "Turn the link off and delete the shared copy")
    .option("--json", "Print JSON")
    .action(action(async (threadId: string, options: JsonOutputOptions & { status?: boolean; stop?: boolean }) => {
      const sdk = createCliRoomSdk(getUrl()).cloudroom;
      if (options.stop) {
        await sdk.stopSharingThread(threadId);
        if (!outputJson(options, null)) console.log("Sharing stopped. The link no longer works.");
        return;
      }
      const share = options.status ? await sdk.threadShare(threadId) : await sdk.shareThread(threadId);
      if (!outputJson(options, share)) console.log(share ? share.url : "Not shared.");
    }));
  group.command("retry-start <thread-id>").description("Explicitly retry a rejected cloud start with its saved prompt").option("--json", "Print JSON").action(action(async (threadId: string, options: JsonOutputOptions) => {
    const cloud = createCliRoomSdk(getUrl()).cloudroom;
    await cloud.retryStart(threadId);
    if (outputJson(options, { ok: true })) return;
    const status = await cloud.threadStatus(threadId, AbortSignal.timeout(5_000)).catch(() => null);
    console.log(cloudStartWait(status) ?? "Cloud start retried with the original request ID.");
  }));
  group.command("clear-disk <thread-id>").description("Free a full Cloud disk: deletes package caches and Git-ignored node_modules, dist, .next and other build folders. Code, .env files and chats stay").option("--json", "Print JSON").action(action(async (threadId: string, options: JsonOutputOptions) => {
    const result = await createCliRoomSdk(getUrl()).cloudroom.clearDisk(threadId);
    if (!outputJson(options, result)) console.log(`Cleared ${(result.freedBytes / 1e9).toFixed(1)} GB of caches and builds.`);
  }));
  group.command("thread-workspace <thread-id>").description("Show a cloud thread's current checkout and branch").option("--json", "Print JSON").action(action(async (threadId: string, options: JsonOutputOptions) => {
    const workspace = await createCliRoomSdk(getUrl()).cloudroom.threadWorkspace(threadId);
    if (!outputJson(options, workspace)) console.log(workspace ? `${workspace.path}\n${workspace.branch ?? workspace.head ?? "No Git repository"}` : "Cloud session is not ready.");
  }));
  registerVpsCommands(group, getUrl);
}

function parseOnOff(flag: string, value: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (normalized === "on" || normalized === "true") return true;
  if (normalized === "off" || normalized === "false") return false;
  throw new Error(`${flag} must be on or off.`);
}

const VPS_WAIT_POLL_MS = 5_000;

function registerVpsCommands(group: Command, getUrl: () => string): void {
  const vps = group.command("vps").description("Connect and manage your own VPS for Cloud threads");
  vps.command("status").description("Show your VPS connection, health, and settings")
    .option("--wait", "Wait until the VPS connects and reports healthy")
    .option("--timeout <seconds>", "Stop waiting after this many seconds (with --wait)", "600")
    .option("--json", "Print JSON")
    .action(action(async (options: JsonOutputOptions & { wait?: boolean; timeout: string }) => {
      const timeoutSeconds = Number(options.timeout);
      if (!(timeoutSeconds > 0)) throw new Error("--timeout must be a positive number of seconds.");
      const read = () => createCliRoomSdk(getUrl(), VPS_HINT_TIMEOUT_MS).cloudroom.vps();
      const deadline = Date.now() + timeoutSeconds * 1000;
      let status = await read();
      while (options.wait && (!status.connected || status.health === null) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, VPS_WAIT_POLL_MS));
        status = await read().catch(() => status);
      }
      if (!outputJson(options, status)) {
        console.log(!status.connected ? "No VPS connected." : `${vpsDiskLine(status)}\nDefault for Cloud: ${status.useForCloud ? "on" : "off"} · Cloud fallback: ${status.fallback ? "on" : "off"}`);
      }
      if (options.wait && (!status.connected || status.health === null)) process.exitCode = 1;
    }));
  vps.command("code").description("Create a one-time command to connect your VPS (needs approval in the app)")
    .option("--json", "Print JSON")
    .action(action(async (options: JsonOutputOptions) => {
      const result = await createCliRoomSdk(getUrl()).cloudroom.vpsAction({ action: "code" }) as { code: string; expiresAt: number; command: string };
      if (!outputJson(options, result)) console.log(`${result.command}\nRun this on your VPS (Ubuntu/Debian, x86_64), then run: room-cli cloud vps status --wait`);
    }));
  vps.command("settings").description("Change VPS settings (needs approval in the app)")
    .option("--default <on|off>", "Start new Cloud threads on your VPS by default")
    .option("--fallback <on|off>", "Use Cloudroom Cloud when your VPS is busy or offline")
    .option("--json", "Print JSON")
    .action(action(async (options: JsonOutputOptions & { default?: string; fallback?: string }) => {
      const useForCloud = options.default === undefined ? undefined : parseOnOff("--default", options.default);
      const fallback = options.fallback === undefined ? undefined : parseOnOff("--fallback", options.fallback);
      if (useForCloud === undefined && fallback === undefined) throw new Error("Pass --default on|off and/or --fallback on|off.");
      const result = await createCliRoomSdk(getUrl()).cloudroom.vpsAction({ action: "settings", ...(useForCloud !== undefined ? { useForCloud } : {}), ...(fallback !== undefined ? { fallback } : {}) }) as CloudVps;
      if (!outputJson(options, result)) console.log(`Saved. Default for Cloud: ${result.useForCloud ? "on" : "off"} · Cloud fallback: ${result.fallback ? "on" : "off"}.`);
    }));
  vps.command("disconnect").description("Disconnect your VPS from this account (needs approval in the app)")
    .option("--json", "Print JSON")
    .action(action(async (options: JsonOutputOptions) => {
      const result = await createCliRoomSdk(getUrl()).cloudroom.vpsAction({ action: "disconnect" });
      if (!outputJson(options, result)) console.log("VPS disconnected. To remove Cloudroom from the server too, run the install command with uninstall.");
    }));
}

const TELEPORT_DONE = ["complete", "cancelled", "error"];

export function registerTeleportSubcommand(
  parent: Command,
  getUrl: () => string,
  { autoTarget }: { autoTarget: boolean },
): void {
  parent
    .command("teleport [thread-id]")
    .description(
      autoTarget
        ? `Move a thread between ${THIS_COMPUTER} and Cloud without losing its conversation or work. With no --to, moves to the opposite side. Self-teleport waits until the current turn ends`
        : `Move a local Codex, Pi, Claude Code, opencode, or Antigravity thread to Cloud without changing its conversation. Checks first that Cloud can run the same model and effort. Use --to local (or --to-local) to bring a Cloud Codex, Pi, Claude Code, opencode, Antigravity, or Cursor thread back to ${THIS_COMPUTER}`,
    )
    .option("--self", "Target the current thread (from ROOM_THREAD_ID)")
    .option("--to <target>", "Direction: local or cloud")
    .option("--to-local", `Move a Cloud thread back to ${THIS_COMPUTER} with its conversation and code changes`)
    .option("--cancel", "Cancel before cloud execution starts")
    .option("--status", "Read transfer progress without changing it")
    .option("--check", "Check whether Teleport would work, without moving anything")
    .option("--model <model>", "Run in Cloud on this model instead (requires --reasoning)")
    .option("--reasoning <level>", "Reasoning level for --model")
    .option("--wait", "Wait until the transfer completes, is cancelled, or fails")
    .option("--timeout <seconds>", "Stop waiting after this many seconds (with --wait)", "600")
    .option("--json", "Print JSON")
    .action(action(async (
      id: string | undefined,
      options: JsonOutputOptions & {
        self?: boolean;
        to?: string;
        toLocal?: boolean;
        cancel?: boolean;
        status?: boolean;
        model?: string;
        reasoning?: string;
        wait?: boolean;
        timeout: string;
        check?: boolean;
      },
    ) => {
      const threadId = requireThreadIdOrSelf(id, options);
      const rawTo = options.to?.trim().toLowerCase();
      if (rawTo !== undefined && rawTo !== "local" && rawTo !== "cloud") {
        throw new Error("Use --to local or --to cloud.");
      }
      if (rawTo === "cloud" && options.toLocal) {
        throw new Error("Use either --to cloud or --to local, not both.");
      }
      const explicitTarget: "local" | "cloud" | undefined =
        rawTo === "local" || options.toLocal ? "local" : rawTo === "cloud" ? "cloud" : undefined;

      const sdk = createCliRoomSdk(getUrl());
      const cloudOnlyFlag = Boolean(options.cancel || options.status || options.check);
      if (explicitTarget === "local" && cloudOnlyFlag) {
        throw new Error("--check, --status, and --cancel apply to Teleport to Cloud.");
      }

      let toLocal = explicitTarget === "local";
      if (!explicitTarget && autoTarget && !cloudOnlyFlag) {
        const thread = await sdk.threads.get({ threadId });
        toLocal = thread.executionTarget === "cloud";
      }

      if (toLocal) {
        if (options.model || options.reasoning) {
          throw new Error("--model and --reasoning only apply to Teleport to Cloud.");
        }
        const moved = await sdk.cloudroom.teleportLocal(threadId);
        if (!outputJson(options, moved)) {
          console.log(
            `Moved to ${THIS_COMPUTER}.${moved.conflicts ? ` ${moved.conflicts} changed files were kept in both versions; cloud copies are in .cloudroom/teleport/.` : ""}`,
          );
        }
        return;
      }

      if (Boolean(options.model) !== Boolean(options.reasoning)) throw new Error("Use --model and --reasoning together.");
      const choice = options.model && options.reasoning ? { model: options.model, reasoning: options.reasoning } : undefined;
      if (options.check) {
        const checked = await sdk.cloudroom.teleportCheck(threadId, choice);
        if (!outputJson(options, checked)) console.log([`Ready: Cloud can run ${checked.model} at ${checked.reasoning} effort.`, ...checked.warnings].join("\n"));
        return;
      }
      const timeoutSeconds = Number(options.timeout);
      if (!(timeoutSeconds > 0)) throw new Error("--timeout must be a positive number of seconds.");
      const isSelf = resolveContextThreadId() === threadId;
      const startOptions = !options.cancel && isSelf ? (choice ? { ...choice, defer: true } : { defer: true }) : choice;
      let result = options.status
        ? await sdk.cloudroom.teleportStatus(threadId)
        : await sdk.cloudroom.teleport(threadId, options.cancel ? "cancel" : "start", startOptions);
      if (result && "deferred" in result && result.deferred) {
        if (!outputJson(options, result)) {
          console.log(
            options.cancel
              ? "Deferred Teleport cancelled."
              : "Teleport to Cloud queued for when this turn ends. End your turn now; Cloudroom will move this thread to Cloud once your turn finishes.",
          );
        }
        return;
      }
      if (options.wait) result = await waitForTeleport(() => sdk.cloudroom.teleportStatus(threadId), result, timeoutSeconds * 1000, options.json === true);
      if (!outputJson(options, result)) console.log(result ? `${result.phase}: ${result.completed}/${result.total} files${result.error ? `\n${result.error}` : ""}${result.phase === "complete" ? "\nRunning in cloud. You can close your laptop." : ""}${options.wait && !TELEPORT_DONE.includes(result.phase) ? "\nStill running. Check with --status." : ""}` : "No Teleport transfer.");
      if (options.wait && result?.phase !== (options.cancel ? "cancelled" : "complete")) process.exitCode = 1;
    }));
}

async function waitForTeleport<T extends { phase: string }>(read: () => Promise<T | null>, first: T | null, timeoutMs: number, quiet: boolean): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  let progress = first;
  const say = (next: T | null) => { if (!quiet && next && !TELEPORT_DONE.includes(next.phase)) console.log(`${next.phase}…`); };
  say(progress);
  while (progress && !TELEPORT_DONE.includes(progress.phase) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    const next = await read();
    if (next?.phase !== progress.phase) say(next);
    progress = next;
  }
  return progress;
}
