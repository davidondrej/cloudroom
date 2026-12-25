#!/usr/bin/env node
// Installs a packed cloudroom-npx tarball in a temp project, starts the
// installed bin, checks the app and database, then proves SIGINT closes the
// whole process tree and every listening socket it owned.

import { execFile, spawn } from "node:child_process";
import { constants, createWriteStream, readFileSync, writeSync } from "node:fs";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const HOST = "127.0.0.1";
const HEALTH_TIMEOUT_MS = 60_000;
const SHUTDOWN_TIMEOUT_MS = 30_000;
const CLEANUP_TIMEOUT_MS = 10_000;
const INSTALL_TIMEOUT_MS = 10 * 60_000;
const GLOBAL_TIMEOUT_MS = 15 * 60_000;
const POLL_INTERVAL_MS = 250;
const LOG_TAIL_LINES = 100;

const REQUIRED_INSTALLED_FILES = [
  "launcher.mjs",
  "channel.mjs",
  "dist/room-runtime.js",
  "dist/room-cli.js",
  "app/dist/index.html",
  "server/dist/index.js",
  "host-daemon/dist/daemon-bundle.mjs",
  "server/dist/assets/cloudroom-core/cloudroom",
];

const startedAt = Date.now();
let finished = false;
let tempRoot = null;
let dataDir = null;
let launcherLogPath = null;
let launcher = null;
let logStream = null;
let launcherSpawnError = null;
let tarballPath = null;

const globalTimer = setTimeout(onGlobalTimeout, GLOBAL_TIMEOUT_MS);

try {
  await main();
  finished = true;
  clearTimeout(globalTimer);
  await closeLogStream();
  if (tempRoot !== null) {
    await rm(tempRoot, { force: true, maxRetries: 5, recursive: true });
  }
  process.stdout.write(
    `\nPASS cloudroom-npx tarball smoke completed in ${elapsedSeconds()}s\n`,
  );
} catch (error) {
  finished = true;
  clearTimeout(globalTimer);
  await stopLauncherForFailure();
  await closeLogStream();
  process.exitCode = 1;
  printFailureReport(error);
}

async function main() {
  const tarballArgument = process.argv[2];
  if (tarballArgument === undefined) {
    throw new Error(
      "Usage: node npx/smoke-tarball.mjs <path-to-cloudroom-npx.tgz>",
    );
  }
  if (process.platform !== "linux") {
    throw new Error(
      "This smoke test requires Linux (the package is linux-x64 only)",
    );
  }
  if (process.arch !== "x64") {
    throw new Error(
      "This smoke test requires x64 (the package is linux-x64 only)",
    );
  }

  tarballPath = resolve(tarballArgument);
  const tarballInfo = await stat(tarballPath).catch(() => null);
  if (tarballInfo === null || !tarballInfo.isFile()) {
    throw new Error(`Tarball not found: ${tarballPath}`);
  }
  pass(
    `tarball ${tarballPath} (${(tarballInfo.size / 1024 / 1024).toFixed(1)} MB)`,
  );

  tempRoot = await mkdtemp(join(tmpdir(), "cloudroom-npx-smoke-"));
  dataDir = join(tempRoot, "data");
  const homeDir = join(tempRoot, "home");
  const projectDir = join(tempRoot, "project");
  const xdg = {
    XDG_CACHE_HOME: join(homeDir, ".cache"),
    XDG_CONFIG_HOME: join(homeDir, ".config"),
    XDG_DATA_HOME: join(homeDir, ".local", "share"),
  };
  await Promise.all([
    mkdir(dataDir, { recursive: true }),
    mkdir(projectDir, { recursive: true }),
    ...Object.values(xdg).map((directory) =>
      mkdir(directory, { recursive: true }),
    ),
  ]);
  await writeFile(
    join(projectDir, "package.json"),
    `${JSON.stringify(
      {
        name: "cloudroom-npx-smoke",
        private: true,
        version: "0.0.0",
      },
      null,
      2,
    )}\n`,
  );
  pass(`temp root ${tempRoot}`);

  const [serverPort, daemonPort] = await reserveFreePorts(2);
  pass(`reserved server port ${serverPort} and host daemon port ${daemonPort}`);

  const npmVersion = await readNpmVersion();
  const npmMajor = Number.parseInt(npmVersion.split(".")[0], 10);
  pass(`npm ${npmVersion}`);

  const installStartedAt = Date.now();
  await installTarball({ npmMajor, projectDir });
  pass(`npm install (${elapsedSeconds(installStartedAt)}s)`);

  const packageDir = join(projectDir, "node_modules", "cloudroom-npx");
  await checkInstalledPackage(packageDir);
  pass("installed package contains the required runtime files");

  const launcherEnv = buildLauncherEnv({
    daemonPort,
    dataDir,
    homeDir,
    serverPort,
    xdg,
  });
  const binPath = join(projectDir, "node_modules", ".bin", "cloudroom-npx");
  await access(binPath, constants.X_OK).catch(() => {
    throw new Error(
      `Installed cloudroom-npx bin is missing or not executable: ${binPath}`,
    );
  });
  launcherLogPath = join(tempRoot, "launcher.log");
  logStream = createWriteStream(launcherLogPath, { flags: "w" });
  launcher = spawn(binPath, [], {
    cwd: projectDir,
    detached: true,
    env: launcherEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  launcher.once("error", (error) => {
    launcherSpawnError = error;
  });
  if (launcher.pid === undefined) {
    throw new Error("Failed to start the installed cloudroom-npx bin");
  }
  launcher.stdout.pipe(logStream, { end: false });
  launcher.stderr.pipe(logStream, { end: false });
  pass(`started cloudroom-npx (pid ${launcher.pid})`);

  const serverUrl = `http://${HOST}:${serverPort}`;
  const health = await waitForHealth(serverUrl);
  pass(
    `GET /health returned ok${health.launchId === undefined ? "" : ` (launchId ${health.launchId})`}`,
  );

  const rootResponse = await fetch(`${serverUrl}/`, {
    signal: AbortSignal.timeout(10_000),
  });
  const rootHtml = await rootResponse.text();
  const contentType = rootResponse.headers.get("content-type") ?? "";
  if (!rootResponse.ok) {
    throw new Error(`GET / returned HTTP ${rootResponse.status}`);
  }
  if (!contentType.toLowerCase().includes("text/html")) {
    throw new Error(`GET / returned content-type ${contentType}, not HTML`);
  }
  if (!/<!doctype html|<html[\s>]/iu.test(rootHtml)) {
    throw new Error("GET / did not return an HTML document");
  }
  if (!rootHtml.includes("room-app-shell-root")) {
    throw new Error("GET / returned HTML, but not the Cloudroom app shell");
  }
  pass(`GET / returned ${rootResponse.status} HTML (${rootHtml.length} bytes)`);

  const dataInfo = await stat(dataDir);
  if (!dataInfo.isDirectory()) {
    throw new Error(`Data directory is not a directory: ${dataDir}`);
  }
  const databaseInfo = await waitForFile(
    join(dataDir, "cloudroom.db"),
    10_000,
  );
  if (databaseInfo.size === 0) {
    throw new Error(`Database file is empty: ${join(dataDir, "cloudroom.db")}`);
  }
  pass(
    `data directory and cloudroom.db exist (${databaseInfo.size} bytes)`,
  );

  const cliPath = join(projectDir, "node_modules", ".bin", "room-cli");
  const cliResult = await runCommand(cliPath, ["--version"], {
    cwd: projectDir,
    env: launcherEnv,
    timeout: 60_000,
  });
  if (cliResult.code !== 0) {
    throw new Error(
      `room-cli --version failed (${cliResult.code ?? cliResult.signal ?? cliResult.message})\nstdout:\n${cliResult.stdout}\nstderr:\n${cliResult.stderr}`,
    );
  }
  pass(
    `room-cli --version exited 0${cliResult.stdout.trim() === "" ? "" : `: ${cliResult.stdout.trim()}`}`,
  );

  await waitForTcp(daemonPort, 30_000);
  pass(`host daemon is reachable at ${HOST}:${daemonPort}`);

  await waitForLauncherReady();
  pass("launcher reports that Cloudroom is ready");

  const tree = await collectProcessTree(launcher.pid);
  const listeningSockets = await listListeningSockets();
  const ownedSockets = listeningSockets.filter((socket) =>
    socket.pids.some((pid) => tree.has(pid)),
  );
  const recordedPorts = new Set(ownedSockets.map((socket) => socket.port));
  for (const port of [serverPort, daemonPort]) {
    if (!recordedPorts.has(port)) {
      throw new Error(
        `Expected a listening socket on reserved port ${port} in the launcher tree\nRecorded sockets:\n${formatSockets(ownedSockets)}\nAll listening sockets:\n${formatSockets(listeningSockets)}`,
      );
    }
  }
  pass(
    `recorded ${tree.size} processes and ${ownedSockets.length} listening sockets`,
  );
  for (const socket of ownedSockets) {
    process.stdout.write(
      `  socket ${socket.local} pid ${socket.pids.filter((pid) => tree.has(pid)).join(",")}\n`,
    );
  }

  if (launcher.exitCode !== null || launcher.signalCode !== null) {
    throw new Error("Launcher exited before the SIGINT shutdown test");
  }
  const shutdownStartedAt = Date.now();
  const exitPromise = waitForExit(launcher, SHUTDOWN_TIMEOUT_MS);
  try {
    process.kill(launcher.pid, "SIGINT");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
  pass("sent SIGINT to the launcher");
  let exitResult;
  try {
    exitResult = await exitPromise;
  } catch {
    killProcessGroup(launcher.pid, "SIGKILL");
    await waitForExit(launcher, 5_000).catch(() => {});
    throw new Error(
      `Launcher did not exit within ${SHUTDOWN_TIMEOUT_MS / 1000}s after SIGINT; killed the tree`,
    );
  }
  if (exitResult.signal !== null) {
    throw new Error(`Launcher exited on ${exitResult.signal} after SIGINT`);
  }
  if (exitResult.code !== 0) {
    throw new Error(
      `Launcher exited with code ${exitResult.code} after SIGINT`,
    );
  }
  pass(`launcher exited cleanly in ${elapsedSeconds(shutdownStartedAt)}s`);

  await assertClean({
    dataDir,
    recordedPgid: launcher.pid,
    recordedPids: [...tree],
    recordedPorts,
  });
  pass(
    "all recorded sockets closed and no process references the temp data dir",
  );
}

function elapsedSeconds(from = startedAt) {
  return ((Date.now() - from) / 1000).toFixed(1);
}

function pass(label) {
  process.stdout.write(`PASS [${elapsedSeconds()}] ${label}\n`);
}

function delay(ms) {
  return new Promise((resolveDelay) => {
    setTimeout(resolveDelay, ms);
  });
}

function formatError(error) {
  const parts = [error instanceof Error ? error.message : String(error)];
  if (typeof error.stdout === "string" && error.stdout.trim() !== "") {
    parts.push(`stdout:\n${error.stdout.trim()}`);
  }
  if (typeof error.stderr === "string" && error.stderr.trim() !== "") {
    parts.push(`stderr:\n${error.stderr.trim()}`);
  }
  return parts.join("\n");
}

function readLogTail(path) {
  try {
    const text = readFileSync(path, "utf8").trimEnd();
    if (text === "") return "";
    return text.split(/\r?\n/u).slice(-LOG_TAIL_LINES).join("\n");
  } catch (error) {
    if (error.code === "ENOENT") return "";
    return `(could not read log: ${error.message})`;
  }
}

function formatSockets(sockets) {
  if (sockets.length === 0) return "  (none)";
  return sockets
    .map(
      (socket) =>
        `  ${socket.local} pid ${socket.pids.length === 0 ? "(unknown)" : socket.pids.join(",")}`,
    )
    .join("\n");
}

function printFailureReport(error) {
  process.stderr.write(`\nFAIL ${formatError(error)}\n`);
  if (tarballPath !== null) {
    process.stderr.write(`Tarball: ${tarballPath}\n`);
  }
  if (tempRoot !== null) {
    process.stderr.write(`Temp root kept for inspection: ${tempRoot}\n`);
  }
  const logs = [];
  if (launcherLogPath !== null) {
    logs.push(["launcher", launcherLogPath]);
  }
  if (dataDir !== null) {
    logs.push(["server", join(dataDir, "logs", "server-stdio.log")]);
    logs.push(["host daemon", join(dataDir, "logs", "host-daemon-stdio.log")]);
  }
  for (const [label, path] of logs) {
    const tail = readLogTail(path);
    if (tail !== "") {
      process.stderr.write(
        `\n--- ${label} log (last ${LOG_TAIL_LINES} lines): ${path} ---\n${tail}\n`,
      );
    }
  }
}

function onGlobalTimeout() {
  if (finished) return;
  finished = true;
  const message = `\nFAIL global timeout after ${GLOBAL_TIMEOUT_MS / 1000}s\n`;
  try {
    writeSync(2, message);
    if (tempRoot !== null) {
      writeSync(2, `Temp root kept for inspection: ${tempRoot}\n`);
    }
    if (launcherLogPath !== null) {
      const tail = readLogTail(launcherLogPath);
      if (tail !== "") {
        writeSync(
          2,
          `\n--- launcher log (last ${LOG_TAIL_LINES} lines): ${launcherLogPath} ---\n${tail}\n`,
        );
      }
    }
  } catch {
    // Best-effort report; exit below either way.
  }
  if (
    launcher !== null &&
    launcher.exitCode === null &&
    launcher.signalCode === null
  ) {
    killProcessGroup(launcher.pid, "SIGKILL");
  }
  process.exit(1);
}

async function closeLogStream() {
  if (logStream === null) return;
  const stream = logStream;
  logStream = null;
  await new Promise((resolveClose) => {
    stream.once("error", resolveClose);
    stream.end(resolveClose);
  });
}

async function stopLauncherForFailure() {
  if (launcher === null) return;
  if (launcher.exitCode !== null || launcher.signalCode !== null) {
    await killProcessesReferencingDataDir();
    return;
  }
  process.stderr.write(
    "\nStopping the launcher tree with SIGKILL after failure\n",
  );
  killProcessGroup(launcher.pid, "SIGKILL");
  await waitForExit(launcher, 5_000).catch(() => {});
  await killProcessesReferencingDataDir();
}

async function killProcessesReferencingDataDir() {
  if (dataDir === null) return;
  try {
    const processes = await listProcesses();
    const matches = await findProcessesReferencingDataDir(dataDir, processes);
    for (const processInfo of matches) {
      if (processInfo.pid === process.pid) continue;
      try {
        process.kill(processInfo.pid, "SIGKILL");
      } catch {
        // The process may have exited between the scan and the signal.
      }
    }
  } catch {
    // Failure cleanup is best-effort; the original error is more useful.
  }
}

function killProcessGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if (error.code !== "ESRCH") {
      try {
        process.kill(pid, signal);
      } catch {
        // Already gone.
      }
    }
  }
}

async function readNpmVersion() {
  try {
    const { stdout } = await execFileAsync("npm", ["--version"], {
      maxBuffer: 1024 * 1024,
      timeout: 30_000,
    });
    const version = stdout.trim();
    if (!/^\d+\.\d+\.\d+/u.test(version)) {
      throw new Error(`Unexpected npm --version output: ${version}`);
    }
    return version;
  } catch (error) {
    throw new Error(
      `npm is required but could not be run\n${formatError(error)}`,
    );
  }
}

async function installTarball({ npmMajor, projectDir }) {
  const args = ["install", "--no-audit", "--no-fund"];
  if (npmMajor >= 12) {
    args.push("--allow-scripts=better-sqlite3,node-pty,@parcel/watcher");
  }
  args.push(tarballPath);
  let result;
  try {
    result = await execFileAsync("npm", args, {
      cwd: projectDir,
      maxBuffer: 64 * 1024 * 1024,
      timeout: INSTALL_TIMEOUT_MS,
    });
  } catch (error) {
    throw new Error(`npm install failed\n${formatError(error)}`);
  }
  const warnings = result.stderr.trim();
  if (warnings !== "") {
    process.stderr.write(`npm install stderr:\n${warnings}\n`);
  }
}

async function checkInstalledPackage(packageDir) {
  let manifest;
  try {
    manifest = JSON.parse(
      await readFile(join(packageDir, "package.json"), "utf8"),
    );
  } catch (error) {
    throw new Error(
      `Installed package is missing package.json\n${formatError(error)}`,
    );
  }
  if (manifest.name !== "cloudroom-npx") {
    throw new Error(`Installed package has unexpected name: ${manifest.name}`);
  }
  if (
    manifest.bin === null ||
    typeof manifest.bin !== "object" ||
    manifest.bin["cloudroom-npx"] !== "launcher.mjs" ||
    typeof manifest.bin["room-cli"] !== "string"
  ) {
    throw new Error(
      `Installed package has unexpected bin map: ${JSON.stringify(manifest.bin)}`,
    );
  }
  for (const file of REQUIRED_INSTALLED_FILES) {
    await access(join(packageDir, file), constants.F_OK).catch(() => {
      throw new Error(`Installed package is missing required file: ${file}`);
    });
  }
  await access(
    join(packageDir, "server", "dist", "assets", "cloudroom-core", "cloudroom"),
    constants.X_OK,
  ).catch(() => {
    throw new Error(
      "Installed package core binary is missing or not executable: server/dist/assets/cloudroom-core/cloudroom",
    );
  });
}

function buildLauncherEnv({ daemonPort, dataDir, homeDir, serverPort, xdg }) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (key.startsWith("BB_") || key.startsWith("ROOM_")) continue;
    env[key] = value;
  }
  delete env.NODE_ENV;
  return {
    ...env,
    ...xdg,
    BB_DATA_DIR: dataDir,
    BB_HOST_DAEMON_PORT: String(daemonPort),
    BB_PROVIDER_CATALOG_PREWARM: "off",
    BB_SERVER_BIND_HOST: HOST,
    BB_SERVER_PORT: String(serverPort),
    BB_TELEMETRY: "false",
    HOME: homeDir,
    USERPROFILE: homeDir,
  };
}

async function reserveFreePorts(count) {
  const servers = [];
  try {
    for (let index = 0; index < count; index += 1) {
      servers.push(
        await new Promise((resolvePort, reject) => {
          const server = createServer();
          server.once("error", reject);
          server.listen(0, HOST, () => {
            const address = server.address();
            if (address === null || typeof address === "string") {
              server.close();
              reject(new Error("Expected a TCP address with a port"));
              return;
            }
            resolvePort(server);
          });
        }),
      );
    }
    return servers.map((server) => server.address().port);
  } finally {
    await Promise.all(
      servers.map(
        (server) =>
          new Promise((resolveClose) => {
            server.close(() => resolveClose());
          }),
      ),
    );
  }
}

async function waitForHealth(serverUrl) {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  let lastProblem = "no response yet";
  while (Date.now() <= deadline) {
    if (launcherSpawnError !== null) {
      throw new Error(
        `Launcher failed to spawn: ${launcherSpawnError.message}`,
      );
    }
    if (launcher === null) {
      throw new Error("Launcher was not started");
    }
    if (launcher.exitCode !== null || launcher.signalCode !== null) {
      throw new Error(
        `Launcher exited before /health became ready (code ${launcher.exitCode}, signal ${launcher.signalCode})`,
      );
    }
    try {
      const response = await fetch(`${serverUrl}/health`, {
        signal: AbortSignal.timeout(2_000),
      });
      if (response.ok) {
        const body = await response.json();
        if (body !== null && typeof body === "object" && body.ok === true) {
          return body;
        }
        lastProblem = `unexpected body ${JSON.stringify(body)}`;
      } else {
        lastProblem = `HTTP ${response.status}`;
      }
    } catch (error) {
      lastProblem = error instanceof Error ? error.message : String(error);
    }
    await delay(POLL_INTERVAL_MS);
  }
  throw new Error(
    `Timed out after ${HEALTH_TIMEOUT_MS / 1000}s waiting for ${serverUrl}/health (${lastProblem})`,
  );
}

async function waitForLauncherReady() {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  while (Date.now() <= deadline) {
    if (launcherSpawnError !== null) {
      throw new Error(
        `Launcher failed to spawn: ${launcherSpawnError.message}`,
      );
    }
    if (launcher === null) {
      throw new Error("Launcher was not started");
    }
    if (launcher.exitCode !== null || launcher.signalCode !== null) {
      throw new Error(
        `Launcher exited before reporting ready (code ${launcher.exitCode}, signal ${launcher.signalCode})`,
      );
    }
    try {
      const log = readFileSync(launcherLogPath, "utf8");
      if (log.includes("Cloudroom is ready")) return;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await delay(POLL_INTERVAL_MS);
  }
  throw new Error(
    `Timed out after ${HEALTH_TIMEOUT_MS / 1000}s waiting for the launcher to report "Cloudroom is ready"`,
  );
}

async function waitForTcp(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastProblem = "not connected";
  while (Date.now() <= deadline) {
    if (
      launcher !== null &&
      (launcher.exitCode !== null || launcher.signalCode !== null)
    ) {
      throw new Error(
        `Launcher exited before ${HOST}:${port} became reachable`,
      );
    }
    if (await tryConnect(HOST, port, 2_000)) return;
    lastProblem = "connection refused or timed out";
    await delay(POLL_INTERVAL_MS);
  }
  throw new Error(
    `Timed out after ${timeoutMs / 1000}s waiting for ${HOST}:${port} (${lastProblem})`,
  );
}

function tryConnect(host, port, timeoutMs) {
  return new Promise((resolveConnect) => {
    const socket = createConnection({ host, port });
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolveConnect(result);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

async function waitForFile(path, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    try {
      const info = await stat(path);
      if (info.isFile()) return info;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await delay(POLL_INTERVAL_MS);
  }
  throw new Error(`Timed out after ${timeoutMs / 1000}s waiting for ${path}`);
}

async function runCommand(command, args, options) {
  try {
    const result = await execFileAsync(command, args, {
      cwd: options.cwd,
      env: options.env,
      maxBuffer: 16 * 1024 * 1024,
      timeout: options.timeout,
    });
    return {
      code: 0,
      message: "",
      signal: null,
      stderr: result.stderr,
      stdout: result.stdout,
    };
  } catch (error) {
    return {
      code: typeof error.code === "number" ? error.code : null,
      message: error.message,
      signal: error.signal ?? null,
      stderr: typeof error.stderr === "string" ? error.stderr : "",
      stdout: typeof error.stdout === "string" ? error.stdout : "",
    };
  }
}

function waitForExit(childProcess, timeoutMs) {
  if (childProcess.exitCode !== null || childProcess.signalCode !== null) {
    return Promise.resolve({
      code: childProcess.exitCode,
      signal: childProcess.signalCode,
    });
  }
  return new Promise((resolveExit, reject) => {
    const timer = setTimeout(() => {
      childProcess.off("exit", onExit);
      reject(
        new Error(
          `Process ${childProcess.pid} did not exit within ${timeoutMs}ms`,
        ),
      );
    }, timeoutMs);
    const onExit = (code, signal) => {
      clearTimeout(timer);
      resolveExit({ code, signal });
    };
    childProcess.once("exit", onExit);
  });
}

async function listProcesses() {
  const { stdout } = await execFileAsync(
    "ps",
    ["-eww", "-o", "pid=,ppid=,pgid=,args="],
    { maxBuffer: 32 * 1024 * 1024 },
  );
  const processes = new Map();
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/u.exec(line);
    if (match === null) continue;
    const pid = Number(match[1]);
    processes.set(pid, {
      args: match[4],
      pgid: Number(match[3]),
      pid,
      ppid: Number(match[2]),
    });
  }
  return processes;
}

async function collectProcessTree(rootPid) {
  const processes = await listProcesses();
  if (!processes.has(rootPid)) {
    throw new Error(
      `Launcher pid ${rootPid} disappeared before the process tree was recorded`,
    );
  }
  const tree = new Set([rootPid]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const processInfo of processes.values()) {
      if (tree.has(processInfo.pid)) continue;
      if (tree.has(processInfo.ppid) || processInfo.pgid === rootPid) {
        tree.add(processInfo.pid);
        changed = true;
      }
    }
  }
  return tree;
}

async function listListeningSockets() {
  let stdout;
  try {
    ({ stdout } = await execFileAsync("ss", ["-ltnp"], {
      maxBuffer: 32 * 1024 * 1024,
    }));
  } catch (error) {
    throw new Error(`ss -ltnp failed\n${formatError(error)}`);
  }
  const sockets = [];
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("LISTEN")) continue;
    const match = /^LISTEN\s+\d+\s+\d+\s+(\S+)\s+\S+\s*(.*)$/u.exec(line);
    if (match === null) continue;
    const local = match[1];
    const port = Number(local.slice(local.lastIndexOf(":") + 1));
    if (!Number.isInteger(port)) continue;
    const pids = [...match[2].matchAll(/pid=(\d+)/gu)].map((pidMatch) =>
      Number(pidMatch[1]),
    );
    sockets.push({ local, pids, port });
  }
  return sockets;
}

async function findProcessesReferencingDataDir(directory, processes) {
  const matches = [];
  for (const processInfo of processes.values()) {
    if (processInfo.pid === process.pid) continue;
    if (processInfo.args.includes(directory)) {
      matches.push(processInfo);
      continue;
    }
    try {
      const environ = await readFile(
        `/proc/${processInfo.pid}/environ`,
        "utf8",
      );
      if (environ.includes(directory)) {
        matches.push(processInfo);
      }
    } catch {
      // The process may have exited while we were scanning, and other
      // users' processes may not expose their environment. Neither is a
      // leftover from this launch.
    }
  }
  return matches;
}

async function assertClean({
  dataDir,
  recordedPgid,
  recordedPids,
  recordedPorts,
}) {
  const deadline = Date.now() + CLEANUP_TIMEOUT_MS;
  let lastDetails = "";
  while (Date.now() <= deadline) {
    const processes = await listProcesses();
    const alive = recordedPids.filter((pid) => processes.has(pid));
    const groupAlive = [...processes.values()].filter(
      (processInfo) => processInfo.pgid === recordedPgid,
    );
    const referencing = await findProcessesReferencingDataDir(
      dataDir,
      processes,
    );
    const listening = await listListeningSockets();
    const stillListening = listening.filter((socket) =>
      recordedPorts.has(socket.port),
    );
    if (
      alive.length === 0 &&
      groupAlive.length === 0 &&
      referencing.length === 0 &&
      stillListening.length === 0
    ) {
      return;
    }
    lastDetails = [
      alive.length === 0 ? "" : `processes still alive: ${alive.join(", ")}`,
      groupAlive.length === 0
        ? ""
        : `process group still alive: ${groupAlive.map((processInfo) => processInfo.pid).join(", ")}`,
      referencing.length === 0
        ? ""
        : `processes referencing the data dir: ${referencing.map((processInfo) => `${processInfo.pid} (${processInfo.args})`).join(", ")}`,
      stillListening.length === 0
        ? ""
        : `sockets still listening: ${formatSockets(stillListening)}`,
    ]
      .filter(Boolean)
      .join("\n");
    await delay(POLL_INTERVAL_MS);
  }
  throw new Error(
    `Shutdown left processes or sockets behind after ${CLEANUP_TIMEOUT_MS / 1000}s\n${lastDetails}`,
  );
}
