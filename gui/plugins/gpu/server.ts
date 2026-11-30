import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { BbPluginApi, PluginCliContext, PluginCliResult } from "@get-bb/plugin-sdk";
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
async function upload(src: string, url: string, cwd: string, signal?: AbortSignal) {
  const name = `cloudroom-gpu-${randomBytes(6).toString("hex")}.tgz`, tgz = join(tmpdir(), name);
  try {
    const file = await open(tgz, "w");
    try {
      await run("tar", ["--no-xattrs", "-czf", "-", "-C", dirname(src), basename(src)], cwd, "ignore", file.fd, signal).done;
    } finally {
      await file.close();
    }
    // Only the name: curl reads `,` and `;` in a `-F` path as options.
    await run("curl", [...CURL, "-X", "POST", "-F", `file=@${name}`, url], tmpdir(), "ignore", "ignore", signal).done;
  } finally {
    await rm(tgz, { force: true });
  }
}
async function download(dir: string, url: string, cwd: string, signal?: AbortSignal) {
  await mkdir(resolve(cwd, dir), { recursive: true });
  const curl = run("curl", [...CURL, url], cwd, "ignore", "pipe", signal), tar = run("tar", ["-xzf", "-", "-C", dir], cwd, "pipe", "ignore", signal);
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
const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  });

export default async function gpuPlugin(room: BbPluginApi) {
  const website = async (input: { argv: string[]; thread?: string }) => room.sdk.cloudroom.gpu(input);
  async function runCli(argv: string[], ctx: PluginCliContext): Promise<PluginCliResult> {
    const cwd = ctx.cwd ?? process.cwd(), started = Date.now();
    let stdout = "";
    let reply = replySchema.parse(await website({ argv, thread: ctx.threadId }));
    for (;;) {
      // Plugin output arrives all at once at the end, so keep only its last MAX_OUTPUT characters.
      stdout = (stdout + reply.output).slice(-MAX_OUTPUT);
      try {
        if (reply.upload) await upload(reply.upload.path, reply.upload.url, cwd, ctx.signal);
        if (reply.download) await download(reply.download.dir, reply.download.url, cwd, ctx.signal);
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
