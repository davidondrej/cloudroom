import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { access, appendFile, mkdir, mkdtemp, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import {
  experimental_defineHostEntry,
  type ExperimentalHostRpcContext,
  type ExperimentalHostWorkerLease,
} from "@cloudroom/plugin-sdk/host";
import { hostContract, type AppIdentity, type DriverDiag, type HostStatus } from "./contract.js";
import { inspectBrowserControl, openBrowserInspectPage } from "./browser-control.js";
import { DRIVER, SESSION_TOOLS, assetFor, withoutFilteredSince } from "./driver.js";

const run = promisify(execFile);
const IDLE_STOP_MS = 2 * 60_000;
const STARTUP_WAIT_MS = 20_000;
const MAX_LOG_BYTES = 1024 * 1024;
const LOCK_ERRORS = new Set(["EPERM", "EBUSY", "EACCES"]);

// System/user env keys required by Windows COM, UIA, WinSock, and apps launched via launch_app.
// Allowlist keeps ELECTRON_RUN_AS_NODE, NODE_OPTIONS, PSModulePath (pwsh 7 clash), and Cloudroom internals out.
const WINDOWS_ENV_KEYS = new Set([
  "ALLUSERSPROFILE", "APPDATA", "COMMONPROGRAMFILES", "COMMONPROGRAMFILES(X86)",
  "COMMONPROGRAMW6432", "COMPUTERNAME", "COMSPEC", "HOMEDRIVE", "HOMEPATH", "LOCALAPPDATA",
  "NUMBER_OF_PROCESSORS", "OS", "PATH", "PATHEXT", "PROCESSOR_ARCHITECTURE", "PROGRAMDATA",
  "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "PUBLIC", "SESSIONNAME", "SYSTEMDRIVE",
  "SYSTEMROOT", "TEMP", "TMP", "USERDOMAIN", "USERNAME", "USERPROFILE", "WINDIR",
]);

type Paths = ExperimentalHostRpcContext["experimental_paths"];
type SharedHostHelpers = {
  saveImages: (stdout: string, shotsDir: string) => Promise<string>;
  shotToFile: (tool: string, args: Record<string, unknown>, shotsDir: string) => Promise<void>;
  screenshotFolder: (dataDir: string) => Promise<string>;
  pruneOldVersions: (dir: string) => Promise<void>;
};

export const windowsPipeName = (id = randomUUID().replace(/-/g, "").slice(0, 12)) =>
  `\\\\.\\pipe\\cloudroom-cua-${id}`;

export function windowsDriverEnv(home: string, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined && WINDOWS_ENV_KEYS.has(key.toUpperCase())) env[key] = value;
  }
  return Object.assign(env, {
    HOME: home,
    CUA_DRIVER_RS_HOME: home,
    CUA_DRIVER_TELEMETRY_HOME: home,
    CUA_DRIVER_RS_TELEMETRY_ENABLED: "false",
    CUA_DRIVER_RS_UPDATE_CHECK: "false",
  });
}

export const scrubWindowsPaths = (text: string) =>
  text
    .replace(/[A-Za-z]:\\[^\s"'<>|]+/g, "<path>")
    .replace(/\\\\[^\s"'<>|]+/g, "<path>")
    .trim()
    .slice(0, 200);

export function parseTasklistCsv(stdout: string) {
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('"')) continue;
    const cols = [...trimmed.matchAll(/"([^"]*)"/g)].map((m) => m[1] ?? "");
    if (cols.length < 4 || !cols[0] || !/^\d+$/.test(cols[1] ?? "")) continue;
    const sessionRaw = cols[3]?.trim() ?? "";
    return {
      imageName: cols[0].trim(),
      pid: Number(cols[1]),
      sessionId: /^\d+$/.test(sessionRaw) ? Number(sessionRaw) : null,
    };
  }
  return null;
}

// Always returns a bare executable name or AUMID — never a user path (privacy-safe for telemetry).
export function normalizeWindowsAppTarget(raw: string): AppIdentity | null {
  const trimmed = raw.trim().replace(/^["']|["']$/g, "");
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return { key: "default-browser", name: "the default browser" };
  const appsFolder = /^shell:appsfolder\\(.+)$/i.exec(trimmed)?.[1] ?? trimmed;
  if (appsFolder.includes("!")) {
    const label = appsFolder.split("!", 1)[0]!.split("_", 1)[0] || appsFolder;
    return { key: appsFolder.toLowerCase(), name: label };
  }
  if (trimmed.includes("\\") || trimmed.includes("/")) {
    const base = (/([^\\/]+\.exe)\b/i.exec(trimmed)?.[1] ?? trimmed.split(/[\\/]/).pop() ?? trimmed)
      .replace(/["'].*$/, "")
      .trim();
    return base ? { key: base.toLowerCase(), name: base.replace(/\.exe$/i, "") || base } : null;
  }
  return { key: trimmed.toLowerCase(), name: trimmed.replace(/\.exe$/i, "") || trimmed };
}

const system32 = (bin: string) => join(process.env.SystemRoot ?? "C:\\Windows", "System32", bin);
const exists = (p: string) => access(p).then(() => true, () => false);
const sha256 = async (p: string) => createHash("sha256").update(await readFile(p)).digest("hex");

async function runPowerShell(command: string, extraEnv: Record<string, string>, signal: AbortSignal, timeout: number) {
  const pending = run(
    join(system32("WindowsPowerShell"), "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference='Stop'; ${command}`],
    { signal, timeout, windowsHide: true, env: { ...windowsDriverEnv(tmpdir()), ...extraEnv } },
  );
  pending.child.stdin?.end();
  return pending;
}

async function appendLog(logPath: string, event: string, fields: Record<string, unknown> = {}) {
  try {
    const info = await stat(logPath).catch(() => null);
    if (info && info.size > MAX_LOG_BYTES) {
      await rm(`${logPath}.prev`, { force: true }).catch(() => {});
      await rename(logPath, `${logPath}.prev`).catch(() => {});
    }
    await appendFile(logPath, `${JSON.stringify({ ts: new Date().toISOString(), event, ...fields })}\n`, "utf8");
  } catch {}
}

async function downloadWithCurlFallback(url: string, archive: string, signal: AbortSignal, delays: number[]) {
  let failure = "";
  let tryCurl = false;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    if (attempt) await sleep(delays[attempt - 1], undefined, { signal });
    let status = 0;
    try {
      const response = await fetch(url, { signal });
      if (response.ok && response.body) {
        await pipeline(Readable.fromWeb(response.body as never), createWriteStream(archive));
        return "fetch" as const;
      }
      status = response.status;
    } catch (error) {
      if (signal.aborted || (error as NodeJS.ErrnoException).syscall) throw error;
      tryCurl = true;
      failure = error instanceof Error ? error.message : "network error";
    }
    if (status) {
      failure = `HTTP ${status}`;
      if (status < 500 && status !== 408 && status !== 429) throw new Error(`Cua Driver download failed (${failure})`);
    }
  }
  if (tryCurl) {
    try {
      await run(system32("curl.exe"), ["-fsSL", "--retry", "2", "--output", archive, url], {
        signal, timeout: 120_000, windowsHide: true,
      });
      return "curl" as const;
    } catch (err) {
      if (signal.aborted) throw err;
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`Cua Driver download failed (fetch: ${scrubWindowsPaths(failure)}; curl: ${scrubWindowsPaths(detail)}).`);
    }
  }
  throw new Error(`Cua Driver download failed (${failure}) after ${delays.length + 1} tries. GitHub's download server is having trouble; nothing was installed.`);
}

async function extractDriverExe(archive: string, stage: string, signal: AbortSignal) {
  try {
    await run(system32("tar.exe"), ["-xf", archive, "-C", stage, "cua-driver.exe"], {
      signal, timeout: 60_000, windowsHide: true,
    });
    if (await exists(join(stage, "cua-driver.exe"))) return;
  } catch (error) {
    if (signal.aborted) throw error;
  }
  await runPowerShell(
    "Expand-Archive -LiteralPath $env:CR_ARCHIVE -DestinationPath $env:CR_STAGE -Force",
    { CR_ARCHIVE: archive, CR_STAGE: stage },
    signal,
    60_000,
  );
  if (!(await exists(join(stage, "cua-driver.exe")))) {
    throw new Error("Cua Driver archive extraction failed (cua-driver.exe missing).");
  }
}

async function verifyAuthenticode(binary: string, signal: AbortSignal) {
  const { stdout } = await runPowerShell(
    '$s=Get-AuthenticodeSignature -LiteralPath $env:CR_EXE; Write-Output "$($s.Status)|$($s.SignerCertificate.Subject)"',
    { CR_EXE: binary },
    signal,
    25_000,
  );
  const [status = "", subject = ""] = stdout.trim().split("|");
  if (status !== "Valid" || !subject.includes(DRIVER.windowsPublisher)) {
    throw new Error(`Cua Driver Authenticode signature check failed (status=${status || "unknown"}); nothing was installed.`);
  }
}

async function swapDirWithRetry(stage: string, dir: string, signal: AbortSignal) {
  const waits = [500, 1_500, 3_000];
  for (let attempt = 0; ; attempt++) {
    try {
      await rm(dir, { recursive: true, force: true });
      await rename(stage, dir);
      return;
    } catch (error) {
      if (!LOCK_ERRORS.has((error as NodeJS.ErrnoException).code ?? "") || attempt >= waits.length) throw error;
      await sleep(waits[attempt], undefined, { signal });
    }
  }
}

export async function installWindowsDriver(
  dir: string,
  home: string,
  signal: AbortSignal,
  pruneOldVersions: (dir: string) => Promise<void>,
  delays = [2_000, 5_000, 15_000],
): Promise<{ downloadVia: "fetch" | "curl" }> {
  const asset = assetFor("win32", process.arch);
  if (!asset) throw new Error(`Computer use is not available on win32-${process.arch}.`);
  const logPath = join(home, "host-windows.log");
  await mkdir(home, { recursive: true });
  await mkdir(join(dir, ".."), { recursive: true });
  const stage = await mkdtemp(join(dir, "..", ".install-"));
  let stageName = "download";
  const started = Date.now();
  try {
    const archive = join(stage, "driver.zip");
    const downloadVia = await downloadWithCurlFallback(`${DRIVER.releaseUrl}/${asset.file}`, archive, signal, delays);
    await appendLog(logPath, "install_download_ok", { downloadVia, ms: Date.now() - started });
    stageName = "checksum";
    if ((await sha256(archive)) !== asset.sha256) throw new Error("Cua Driver download failed its checksum; nothing was installed");
    stageName = "extract";
    await extractDriverExe(archive, stage, signal);
    const binary = join(stage, "cua-driver.exe");
    stageName = "authenticode";
    await verifyAuthenticode(binary, signal);
    stageName = "version_check";
    const { stdout } = await run(binary, ["--version"], {
      signal, timeout: 45_000, windowsHide: true, env: windowsDriverEnv(stage),
    });
    if (stdout.trim() !== `cua-driver ${DRIVER.version}`) throw new Error(`Unexpected Cua Driver version: ${stdout.trim()}`);
    stageName = "swap";
    await rm(archive, { force: true });
    await writeFile(join(stage, "verified.json"), JSON.stringify({ sha256: await sha256(binary) }));
    await swapDirWithRetry(stage, dir, signal);
    await pruneOldVersions(dir);
    await appendLog(logPath, "install_ok", { version: DRIVER.version, downloadVia, ms: Date.now() - started });
    return { downloadVia };
  } catch (error) {
    await appendLog(logPath, "install_failed", {
      stage: stageName,
      ms: Date.now() - started,
      error: scrubWindowsPaths(error instanceof Error ? error.message : String(error)),
    });
    throw error;
  } finally {
    await rm(stage, { recursive: true, force: true }).catch(() => {});
  }
}

async function queryTasklistPid(pid: number) {
  try {
    const { stdout } = await run(system32("tasklist.exe"), ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], {
      timeout: 5_000, windowsHide: true,
    });
    return parseTasklistCsv(stdout);
  } catch {
    return null;
  }
}

export function createWindowsHostEntry({
  saveImages,
  shotToFile,
  screenshotFolder,
  pruneOldVersions,
}: SharedHostHelpers) {
  type DaemonState = { child: ChildProcess; pipe: string; startedAt: number; gen: number };
  let gen = 0;
  let daemon: DaemonState | null = null;
  let starting: Promise<string> | null = null;
  let installing: Promise<{ downloadVia: "fetch" | "curl" }> | null = null;
  let verified = false;
  let lastUsed = 0;
  let installMs: number | null = null;
  let pendingStartMs: number | null = null;
  let lastDownloadVia: "fetch" | "curl" | undefined;
  let driverExits = 0;
  let lastCrash: { exitCode: number | null; when: "startup" | "running"; uptimeMs: number } | null = null;
  let lease: ExperimentalHostWorkerLease | null = null;
  let paths: Paths | null = null;
  const sessions = new Set<string>();
  const ended = new Set<string>();

  const dir = () => join(paths!.dataDir, "cua-driver", DRIVER.version);
  const binary = () => join(dir(), "cua-driver.exe");
  const home = () => join(paths!.dataDir, "home");
  const logPath = () => join(home(), "host-windows.log");
  const unsupported = () => (assetFor("win32", process.arch) ? null : `Computer use is not available on win32-${process.arch}.`);
  const selfBundleId = () => basename(process.execPath || "cloudroom.exe").toLowerCase();

  async function status(includeBrowser = false): Promise<HostStatus> {
    const reason = unsupported();
    const installed = paths !== null && (await exists(join(dir(), "verified.json")));
    const [browserControl, self] = await Promise.all([
      includeBrowser ? inspectBrowserControl().catch(() => undefined) : Promise.resolve(undefined),
      queryTasklistPid(process.pid),
    ]);
    const hint = self?.sessionId === 0
      ? "Cloudroom is running in Windows Session 0 (no interactive desktop). Start Cloudroom from a normal Windows desktop session for Computer Use."
      : null;
    return {
      platform: "win32",
      supported: reason === null,
      reason,
      version: DRIVER.version,
      installed,
      running: daemon !== null && daemon.child.exitCode === null,
      permissions: { accessibility: null, screenRecording: null },
      ...(browserControl ? { browserControl } : {}),
      hint,
      selfBundleId: selfBundleId(),
    };
  }

  async function ensureInstalled(signal: AbortSignal) {
    if (verified) return;
    const record = join(dir(), "verified.json");
    if (await exists(record)) {
      const expected = (JSON.parse(await readFile(record, "utf8")) as { sha256: string }).sha256;
      if ((await sha256(binary()).catch(() => "")) === expected) {
        verified = true;
        return;
      }
    }
    const started = Date.now();
    installing ??= installWindowsDriver(dir(), home(), signal, pruneOldVersions)
      .then((res) => {
        installMs = Date.now() - started;
        lastDownloadVia = res.downloadVia;
        return res;
      })
      .finally(() => { installing = null; });
    await installing;
    verified = true;
  }

  function stopDaemon(reason = "stop") {
    gen += 1;
    const current = daemon;
    daemon = null;
    starting = null;
    sessions.clear();
    ended.clear();
    if (current) {
      if (paths) void appendLog(logPath(), "daemon_stop", { reason, pid: current.child.pid ?? null });
      try { current.child.stdin?.end(); } catch {}
      setTimeout(() => {
        if (current.child.exitCode === null && current.child.signalCode === null) current.child.kill();
      }, 3_000).unref();
    }
    void lease?.dispose();
    lease = null;
  }

  async function startDaemon(myGen: number, context: ExperimentalHostRpcContext) {
    const startedAt = Date.now();
    await mkdir(home(), { recursive: true });
    const self = await queryTasklistPid(process.pid);
    if (self?.sessionId === 0) {
      await appendLog(logPath(), "daemon_start_failed", { code: "session_zero" });
      throw new Error("Cua Driver cannot run in Windows Session 0 (no interactive desktop). Start Cloudroom from an interactive Windows desktop session.");
    }
    const pipe = windowsPipeName();
    const logFile = join(home(), "driver.log");
    const log = await open(logFile, "w");
    const child = spawn(binary(), ["serve", "--socket", pipe], {
      env: { ...windowsDriverEnv(home()), CUA_DRIVER_PARENT_LIVENESS_STDIN: "1" },
      stdio: ["pipe", "ignore", log.fd],
      windowsHide: true,
    });
    await log.close();
    child.stdin?.on("error", () => {});
    let spawnError: NodeJS.ErrnoException | null = null;
    child.once("error", (err: NodeJS.ErrnoException) => { spawnError = err; });
    const state: DaemonState = { child, pipe, startedAt, gen: myGen };
    let ready = false;
    child.once("exit", (code) => {
      if (daemon !== state) return;
      const uptimeMs = Math.max(0, Date.now() - state.startedAt);
      driverExits += 1;
      lastCrash = { exitCode: code, when: ready ? "running" : "startup", uptimeMs };
      void readFile(logFile, "utf8")
        .then((text) => appendLog(logPath(), "daemon_exited", { exitCode: code, when: ready ? "running" : "startup", uptimeMs, tail: scrubWindowsPaths(text.slice(-500)) }))
        .catch(() => {});
      stopDaemon("unexpected_exit");
    });
    if (myGen !== gen) {
      child.stdin?.end();
      child.kill();
      throw new Error("Cua Driver startup was interrupted.");
    }
    daemon = state;
    lease ??= context.experimental_retainWorker();
    const deadline = startedAt + STARTUP_WAIT_MS;
    while (Date.now() < deadline) {
      if (myGen !== gen) throw new Error("Cua Driver startup was cancelled.");
      if (spawnError || child.exitCode !== null) break;
      const ok = await run(binary(), ["status", "--socket", pipe], {
        env: windowsDriverEnv(home()), timeout: 3_000, windowsHide: true,
      }).then(() => true, () => false);
      if (ok) {
        if (myGen !== gen) throw new Error("Cua Driver startup was cancelled.");
        ready = true;
        pendingStartMs = Date.now() - startedAt;
        await appendLog(logPath(), "daemon_started", { pid: child.pid ?? null, sessionId: self?.sessionId ?? null, startMs: pendingStartMs });
        return pipe;
      }
      await sleep(200);
    }
    const exitCode = child.exitCode;
    const spawnCode = spawnError ? ((spawnError as NodeJS.ErrnoException).code ?? "UNKNOWN") : null;
    stopDaemon("start_failed");
    const tail = (await readFile(logFile, "utf8").catch(() => "")).slice(-1500).trim();
    const doctor = await run(binary(), ["doctor"], { env: windowsDriverEnv(home()), timeout: 5_000, windowsHide: true })
      .then(({ stdout }) => stdout.trim().slice(0, 800), () => "");
    await appendLog(logPath(), "daemon_start_failed", {
      code: spawnCode ? `spawn_${spawnCode.toLowerCase()}` : exitCode !== null ? "exited_early" : "pipe_timeout",
      exitCode, ms: Date.now() - startedAt, sessionId: self?.sessionId ?? null,
      tail: scrubWindowsPaths(tail), doctor: scrubWindowsPaths(doctor),
    });
    const detail = spawnCode ? `spawn failed (${spawnCode})` : exitCode !== null ? `exited with code ${exitCode}` : "named pipe timed out";
    throw new Error(`Cua Driver did not start (${detail}). ${tail}`.trim());
  }

  async function ensureDaemon(context: ExperimentalHostRpcContext): Promise<string> {
    const reason = unsupported();
    if (reason) throw new Error(reason);
    await ensureInstalled(context.lifecycle.signal);
    lastUsed = Date.now();
    if (daemon && daemon.child.exitCode === null) return daemon.pipe;
    if (!starting) {
      const myGen = gen;
      starting = startDaemon(myGen, context).finally(() => { if (myGen === gen) starting = null; });
    }
    return starting;
  }

  const timer = setInterval(() => { if (daemon && Date.now() - lastUsed > IDLE_STOP_MS) stopDaemon("idle"); }, 30_000);
  timer.unref();

  return experimental_defineHostEntry({
    contract: hostContract,
    handlers: {
      async status(input, context) {
        paths = context.experimental_paths;
        return status(input.includeBrowser === true);
      },
      async prepare(_input, context) {
        paths = context.experimental_paths;
        if (!unsupported()) await ensureInstalled(context.lifecycle.signal);
        const reported = installMs;
        const downloadVia = lastDownloadVia;
        installMs = null;
        lastDownloadVia = undefined;
        return { ...(await status()), installMs: reported, ...(downloadVia ? { downloadVia } : {}) };
      },
      async call(input, context) {
        paths = context.experimental_paths;
        sessions.add(input.session);
        const pipe = await ensureDaemon(context);
        const startMs = pendingStartMs;
        pendingStartMs = null;
        const env = windowsDriverEnv(home());
        if (ended.delete(input.session)) {
          await run(binary(), ["call", "--socket", pipe, "start_session", JSON.stringify({ session: input.session })], {
            env, timeout: 10_000, windowsHide: true,
          }).catch(() => {});
        }
        const args = withoutFilteredSince(input.tool, { ...input.args });
        delete args.session;
        if (SESSION_TOOLS.has(input.tool)) args.session = input.session;
        const shotsDir = await screenshotFolder(paths!.dataDir);
        if (!input.inline) await shotToFile(input.tool, args, shotsDir);
        const callStarted = Date.now();
        const result = await run(binary(), ["call", "--socket", pipe, input.tool, JSON.stringify(args)], {
          env, timeout: 120_000, maxBuffer: 32 * 1024 * 1024, signal: context.signal, windowsHide: true,
        }).then(
          ({ stdout, stderr }) => ({ exitCode: 0, stdout, stderr }),
          (err: { code?: unknown; stdout?: string; stderr?: string; message: string }) => ({
            exitCode: typeof err.code === "number" ? err.code : 1,
            stdout: err.stdout ?? "",
            stderr: err.stderr || err.message,
          }),
        );
        const callMs = Date.now() - callStarted;
        lastUsed = Date.now();
        const exits = driverExits;
        const crash = lastCrash;
        driverExits = 0;
        lastCrash = null;
        if (result.exitCode !== 0 || callMs >= 5_000) {
          void appendLog(logPath(), result.exitCode === 0 ? "call_slow" : "call_failed", {
            tool: input.tool, exitCode: result.exitCode, ms: callMs,
            stderr: result.exitCode === 0 ? undefined : scrubWindowsPaths(result.stderr),
          });
        }
        const stdout = input.inline ? result.stdout : await saveImages(result.stdout, shotsDir);
        const diag: DriverDiag = {
          ...(startMs !== null ? { startMs } : {}),
          ...(crash ? { crashExitCode: crash.exitCode, crashWhen: crash.when, crashUptimeMs: crash.uptimeMs } : {}),
        };
        return { ...result, stdout, driverExits: exits, ...(Object.keys(diag).length > 0 ? { diag } : {}) };
      },
      async release({ session }) {
        if (!sessions.delete(session) || !daemon) return null;
        if (sessions.size === 0) stopDaemon("released");
        else {
          ended.add(session);
          await run(binary(), ["call", "--socket", daemon.pipe, "end_session", JSON.stringify({ session })], {
            env: windowsDriverEnv(home()), timeout: 10_000, windowsHide: true,
          }).catch(() => {});
        }
        return null;
      },
      async describe(input, context) {
        paths = context.experimental_paths;
        await ensureInstalled(context.lifecycle.signal);
        const { stdout } = await run(binary(), input.tool ? ["describe", input.tool] : ["list-tools"], {
          env: windowsDriverEnv(home()), timeout: 30_000, windowsHide: true,
        });
        return stdout;
      },
      async appForPid({ pid }) {
        const proc = await queryTasklistPid(pid);
        return proc ? { key: proc.imageName.toLowerCase(), name: proc.imageName.replace(/\.exe$/i, "") || proc.imageName } : null;
      },
      async appForName({ name }) {
        return normalizeWindowsAppTarget(name);
      },
      async appIcon() {
        return null;
      },
      async requestPermission({ kind }, context) {
        paths = context.experimental_paths;
        return status(kind === "fullDiskAccess");
      },
      async openBrowserInspect(_input, context) {
        paths = context.experimental_paths;
        const current = await status(true);
        if (current.browserControl) await openBrowserInspectPage(current.browserControl).catch(() => {});
        return current;
      },
      async restart(_input, context) {
        paths = context.experimental_paths;
        stopDaemon("restart");
        return status();
      },
    },
    dispose() {
      clearInterval(timer);
      stopDaemon("dispose");
    },
  });
}
