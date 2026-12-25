#!/usr/bin/env node
// Nightly lifecycle smoke: installs a packed cloudroom-npx tarball as a normal
// user and exercises startup, local-trust auth, ownership, restarts, stale
// reclaim, the loopback lock, the browser `hello` regression, and shutdown.
//
// Usage:
//   node gui/packages/room-runtime/npx/smoke-nightly.mjs [--keep] [--artifacts-dir <path>] <tarball>

import { execFile, spawn } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  statSync,
  writeSync,
} from "node:fs";
import {
  access,
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  assertNonRoot,
  parseReadyBlock,
  parseSmokeArgs,
  requireReadyFields,
  seedStaleSidebarCache,
} from "./smoke-nightly-lib.mjs";

const execFileAsync = promisify(execFile);

const HOST = "127.0.0.1";
const HEALTH_TIMEOUT_MS = 90_000;
const READY_TIMEOUT_MS = 90_000;
const SHUTDOWN_TIMEOUT_MS = 30_000;
const CLEANUP_TIMEOUT_MS = 15_000;
const INSTALL_TIMEOUT_MS = 10 * 60_000;
const GLOBAL_TIMEOUT_MS = 25 * 60_000;
const POLL_INTERVAL_MS = 250;
const LOG_TAIL_LINES = 120;
const THREAD_TITLE = "Smoke lifecycle thread";
const PROJECT_NAME = "Smoke lifecycle project";
const BROWSER_CACHE_KEY = "room.sidebar-bootstrap.1";
const SERVER_IDENTITY_CACHE_KEY = "room.server-identity.1";
const CHANNEL_DEFAULT_PORTS = new Set([41886, 41887, 42886, 42887]);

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

const scriptPath = fileURLToPath(import.meta.url);
const startedAt = Date.now();
let finished = false;
let tempRoot = null;
let homeDir = null;
let projectDir = null;
let dataDir = null;
let secondDataDir = null;
let thirdDataDir = null;
let launcherLogPath = null;
let transcriptPath = null;
let artifactsDir = null;
let externalArtifactsDir = null;
let tarballPath = null;
let packageDir = null;
let binPath = null;
let launcher = null;
let mainLauncher = null;
let secondLauncher = null;
let launcherSpawnError = null;
let smokeBrowser = null;
let smokeMainPage = null;
let browserFailureScreenshotPath = null;
const browserEvents = [];
const MAX_BROWSER_EVENTS = 200;
let unrelatedProcess = null;
let keepTemp = false;
let manifest = null;
let mainServerUrl = null;
let secondServerUrl = null;
let mainEnv = null;
let secondEnv = null;
let launcherPids = new Set();
let currentLauncherLogOffset = 0;
let mainThreadId = null;

const globalTimer = setTimeout(onGlobalTimeout, GLOBAL_TIMEOUT_MS);

try {
  await main();
  if (finished) {
    clearTimeout(globalTimer);
    process.exitCode = 1;
  } else {
    finished = true;
    clearTimeout(globalTimer);
    await closeBrowser();
    await closeUnrelatedProcess();
    await copyArtifacts();
    const artifactsNote =
      artifactsDir !== null && artifactsDir !== tempRoot
        ? `\nArtifacts: ${artifactsDir}`
        : "";
    process.stdout.write(
      `\nPASS [${elapsedSeconds()}] nightly lifecycle smoke completed${artifactsNote}\n`,
    );
    if (keepTemp) {
      process.stdout.write(`Temp root kept: ${tempRoot}\n`);
    } else if (tempRoot !== null) {
      await rm(tempRoot, { force: true, maxRetries: 5, recursive: true });
    }
  }
} catch (error) {
  finished = true;
  clearTimeout(globalTimer);
  try {
    await stopEverythingForFailure();
    await closeBrowser();
    await closeUnrelatedProcess();
    await copyArtifacts();
  } catch {
    // The original failure is the useful report; cleanup is best-effort.
  }
  process.exitCode = 1;
  printFailureReport(error);
}

async function main() {
  const parsed = parseSmokeArgs(process.argv);
  assertNonRoot();
  if (process.platform !== "linux") {
    throw new Error(
      "The nightly lifecycle smoke requires Linux (the package is linux-x64 only)",
    );
  }
  if (process.arch !== "x64") {
    throw new Error(
      "The nightly lifecycle smoke requires x64 (the package is linux-x64 only)",
    );
  }

  keepTemp = parsed.keep;
  externalArtifactsDir =
    parsed.artifactsDir === null ? null : resolve(parsed.artifactsDir);
  tarballPath = resolve(parsed.tarball);
  const tarballInfo = await stat(tarballPath).catch(() => null);
  if (tarballInfo === null || !tarballInfo.isFile()) {
    throw new Error(`Tarball not found: ${tarballPath}`);
  }

  tempRoot = await mkdtemp(join(tmpdir(), "cloudroom-smoke-nightly-"));
  await chmod(tempRoot, 0o700);
  artifactsDir = externalArtifactsDir ?? tempRoot;
  await mkdir(artifactsDir, { recursive: true });
  transcriptPath = join(artifactsDir, "transcript.log");
  await writeFile(transcriptPath, "");
  pass(
    `tarball ${tarballPath} (${(tarballInfo.size / 1024 / 1024).toFixed(1)} MB)`,
  );
  pass(`temp root ${tempRoot}`);
  if (artifactsDir !== tempRoot) pass(`artifacts ${artifactsDir}`);

  homeDir = join(tempRoot, "home");
  projectDir = join(tempRoot, "project");
  dataDir = join(tempRoot, "data-main");
  secondDataDir = join(tempRoot, "data-second");
  thirdDataDir = join(tempRoot, "data-third");
  const xdg = {
    XDG_CACHE_HOME: join(homeDir, ".cache"),
    XDG_CONFIG_HOME: join(homeDir, ".config"),
    XDG_DATA_HOME: join(homeDir, ".local", "share"),
    XDG_RUNTIME_DIR: join(homeDir, ".run"),
  };
  await Promise.all([
    mkdir(homeDir, { recursive: true, mode: 0o700 }),
    mkdir(projectDir, { recursive: true, mode: 0o700 }),
    mkdir(join(tempRoot, "tmp"), { recursive: true, mode: 0o700 }),
    ...[dataDir, secondDataDir, thirdDataDir].map((directory) =>
      mkdir(directory, { recursive: true, mode: 0o700 }),
    ),
    ...Object.values(xdg).map((directory) =>
      mkdir(directory, { recursive: true, mode: 0o700 }),
    ),
  ]);
  await writeFile(
    join(projectDir, "package.json"),
    `${JSON.stringify(
      {
        name: "cloudroom-nightly-smoke",
        private: true,
        version: "0.0.0",
      },
      null,
      2,
    )}\n`,
  );
  launcherLogPath = join(tempRoot, "launcher.log");
  await writeFile(launcherLogPath, "");
  browserFailureScreenshotPath = join(artifactsDir, "browser-failure.png");
  pass("created temp HOME, data folders, project, XDG dirs");

  const npmVersion = await readNpmVersion();
  const npmMajor = Number.parseInt(npmVersion.split(".")[0], 10);
  pass(`npm ${npmVersion}, node ${process.version}`);

  const installStartedAt = Date.now();
  await installTarball({
    env: buildToolEnv({ homeDir, tempRoot, xdg }),
    npmMajor,
    projectDir,
  });
  pass(`npm install (${elapsedSeconds(installStartedAt)}s)`);

  packageDir = join(projectDir, "node_modules", "cloudroom-npx");
  manifest = await checkInstalledPackage(packageDir);
  binPath = join(projectDir, "node_modules", ".bin", "cloudroom-npx");
  await access(binPath, 0o1).catch(() => {
    throw new Error(
      `Installed cloudroom-npx bin is missing or not executable: ${binPath}`,
    );
  });
  pass(
    `installed cloudroom-npx ${manifest.version}${manifest.version.includes("-nightly.") ? " (nightly)" : " (stable)"}`,
  );

  const ports = await reserveFreePorts(6);
  const [
    serverPort,
    daemonPort,
    secondServerPort,
    secondDaemonPort,
    bindServerPort,
    bindDaemonPort,
  ] = ports;
  pass(
    `reserved ports main ${serverPort}/${daemonPort}, second ${secondServerPort}/${secondDaemonPort}, bind test ${bindServerPort}/${bindDaemonPort}`,
  );

  mainEnv = buildLauncherEnv({
    daemonPort,
    dataDir,
    homeDir,
    serverPort,
    tempRoot,
    xdg,
  });
  secondEnv = buildLauncherEnv({
    daemonPort: secondDaemonPort,
    dataDir: secondDataDir,
    homeDir,
    serverPort: secondServerPort,
    tempRoot,
    xdg,
  });
  mainServerUrl = `http://${HOST}:${serverPort}`;
  secondServerUrl = `http://${HOST}:${secondServerPort}`;
  const expectedChannel = manifest.version.includes("-nightly.")
    ? "nightly"
    : "stable";

  await startLauncher({ env: mainEnv, label: "main" });
  mainLauncher = launcher;
  pass(`started main cloudroom-npx (pid ${launcher.pid})`);
  const firstHealth = await waitForHealth(mainServerUrl, {
    label: "first start",
  });
  const firstReady = await waitForReady({
    expectedLaunchId: firstHealth.launchId,
    label: "first start",
  });
  assertReadyFields(firstReady, {
    channel: expectedChannel,
    daemonPort,
    dataDir,
    serverUrl: mainServerUrl,
    version: manifest.version,
  });
  pass(
    `ready block: app ${firstReady.app}, channel ${firstReady.channel}, auth ${firstReady["auth mode"]}, launchId ${firstReady.launchId}`,
  );
  assertNoOpenUrl(firstReady, "local-trust first start");

  const healthResponse = await fetchEndpoint(`${mainServerUrl}/health`);
  assertEqual(healthResponse.status, 200, "GET /health status");
  if (
    healthResponse.body === null ||
    healthResponse.body.ok !== true ||
    typeof healthResponse.body.launchId !== "string"
  ) {
    throw new Error(
      `GET /health did not return ok with a launchId: ${healthResponse.text}`,
    );
  }
  assertEqual(
    healthResponse.body.launchId,
    firstReady.launchId,
    "/health launchId matches the ready block",
  );
  pass(`GET /health returned ok (launchId ${healthResponse.body.launchId})`);

  const rootResponse = await fetchEndpoint(`${mainServerUrl}/`);
  assertEqual(rootResponse.status, 200, "GET / status");
  const contentType = rootResponse.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("text/html")) {
    throw new Error(`GET / returned content-type ${contentType}, not HTML`);
  }
  if (!/<!doctype html|<html[\s>]/iu.test(rootResponse.text)) {
    throw new Error("GET / did not return an HTML document");
  }
  if (!rootResponse.text.includes("room-app-shell-root")) {
    throw new Error("GET / returned HTML, but not the Cloudroom app shell");
  }
  assertNoCallerCredential(rootResponse, "GET /");
  pass(
    `GET / returned ${rootResponse.status} HTML (${rootResponse.text.length} bytes)`,
  );

  const bootstrap = await readBootstrap(mainServerUrl, "main");
  assertNoCallerCredential(bootstrap, "GET /api/v1/sidebar-bootstrap");
  pass("sidebar bootstrap read works without a caller cookie or token");

  const created = await createProjectAndThread(mainServerUrl);
  mainThreadId = created.threadId;
  pass(
    `created project ${created.projectId} and thread ${mainThreadId} with no caller credential`,
  );

  const browserAuth = await fetchEndpoint(`${mainServerUrl}/auth/browser`);
  assertEqual(browserAuth.status, 404, "GET /auth/browser in local-trust mode");
  assertNoCallerCredential(browserAuth, "GET /auth/browser");
  pass("GET /auth/browser is absent in local-trust mode");

  await waitForDatabase(dataDir);
  await assertPermissions({ dataDirs: [dataDir], homeDir });
  pass("data folder is 0700, database is 0600, no foreign-owned temp files");

  await assertRuntimeRecord({
    dataDir,
    launchId: firstHealth.launchId,
    pid: launcher.pid,
    serverUrl: mainServerUrl,
  });
  pass(
    "runtime record carries the live pid, launch id, channel, and auth mode",
  );

  await assertRunningInvocationBlocked({
    command: binPath,
    commandName: "cloudroom-npx (H6)",
    env: mainEnv,
    expectedServerUrl: mainServerUrl,
  });
  await assertRunningInvocationBlocked({
    command: process.execPath,
    args: [join(packageDir, "dist", "room-runtime.js")],
    commandName: "room-runtime start (H7)",
    env: mainEnv,
    expectedServerUrl: mainServerUrl,
  });
  pass("re-run and a second same-data instance are blocked before spawn");

  const secondHealthBefore = await fetchEndpoint(`${mainServerUrl}/health`);
  assertEqual(
    secondHealthBefore.status,
    200,
    "first server still healthy after blocks",
  );

  await startLauncher({ env: secondEnv, label: "second" });
  secondLauncher = launcher;
  const secondHealth = await waitForHealth(secondServerUrl, {
    label: "second data folder",
  });
  const secondReady = await waitForReady({
    expectedLaunchId: secondHealth.launchId,
    label: "second data folder",
  });
  assertReadyFields(secondReady, {
    channel: expectedChannel,
    daemonPort: secondDaemonPort,
    dataDir: secondDataDir,
    serverUrl: secondServerUrl,
    version: manifest.version,
  });
  assertNoOpenUrl(secondReady, "second data folder");
  if (secondReady.app === firstReady.app) {
    throw new Error("Second data folder reused the first app URL");
  }
  pass(
    `second data folder started on ${secondReady.app} with daemon ${secondReady.daemon} (H8)`,
  );

  const secondBootstrap = await readBootstrap(secondServerUrl, "second");
  const secondThreadCount = countThreads(secondBootstrap.body);
  if (secondThreadCount !== 0) {
    throw new Error(
      `Fresh second data folder exposed ${secondThreadCount} thread(s), expected 0`,
    );
  }
  pass("fresh second data folder has zero threads and no cross-talk");

  assertNotEqual(
    firstHealth.launchId,
    secondHealth.launchId,
    "independent launch ids",
  );

  const browserBootstrap = await readBootstrap(mainServerUrl, "main browser");
  await runBrowserPhase({
    launchId: firstHealth.launchId,
    mainBootstrap: browserBootstrap.body,
    mainServerUrl,
    secondLaunchId: secondHealth.launchId,
    secondServerUrl,
  });

  const secondPorts = await collectOwnedPorts(secondLauncher.pid);
  requireOwnedPorts(
    secondPorts,
    [secondServerPort, secondDaemonPort],
    "second data folder",
  );
  const secondPgid = secondLauncher.pid;
  await stopViaCli(secondEnv, "second data folder");
  await assertClean({
    dataDirs: [secondDataDir],
    label: "second data folder stop",
    processGroups: [secondPgid],
    recordedPorts: secondPorts,
  });
  pass("second data folder stopped with no leftover processes or sockets");

  launcher = mainLauncher;
  const serverPid = await waitForServerPid(launcher.pid);
  const mainPortsBeforeRestart = await collectOwnedPorts(launcher.pid);
  requireOwnedPorts(
    mainPortsBeforeRestart,
    [serverPort, daemonPort],
    "main data folder",
  );
  process.kill(serverPid, "SIGTERM");
  const restartedHealth = await waitForHealth(mainServerUrl, {
    label: "supervised server restart",
    notLaunchId: firstHealth.launchId,
  });
  const restartedReady = await waitForReady({
    expectedLaunchId: restartedHealth.launchId,
    label: "supervised server restart",
  });
  assertReadyFields(restartedReady, {
    channel: expectedChannel,
    daemonPort,
    dataDir,
    serverUrl: mainServerUrl,
    version: manifest.version,
  });
  assertNoOpenUrl(restartedReady, "supervised server restart");
  assertNotEqual(
    restartedHealth.launchId,
    firstHealth.launchId,
    "supervised restart launch id",
  );
  await assertRuntimeRecord({
    dataDir,
    launchId: restartedHealth.launchId,
    pid: launcher.pid,
    serverUrl: mainServerUrl,
  });
  await assertThreadStillWorks(mainServerUrl, mainThreadId);
  await assertBrowserAfterRestart("supervised server restart");
  pass(
    "supervised server restart printed a new ready block and kept the thread (H3/H4)",
  );

  const beforeRestartHealth = restartedHealth;
  const mainPgid = launcher.pid;
  const exitPromise = waitForExit(launcher, SHUTDOWN_TIMEOUT_MS);
  process.kill(launcher.pid, "SIGTERM");
  const launcherExit = await exitPromise;
  if (launcherExit.signal !== null) {
    throw new Error(`Launcher exited on ${launcherExit.signal} after SIGTERM`);
  }
  if (launcherExit.code !== 0) {
    throw new Error(
      `Launcher exited with code ${launcherExit.code} after SIGTERM`,
    );
  }
  pass("SIGTERM stopped the first launcher cleanly");
  await assertClean({
    dataDirs: [dataDir],
    label: "SIGTERM stop",
    processGroups: [mainPgid],
    recordedPorts: mainPortsBeforeRestart,
  });

  await startLauncher({ env: mainEnv, label: "restart" });
  mainLauncher = launcher;
  const restartHealth = await waitForHealth(mainServerUrl, {
    label: "full restart",
    notLaunchId: beforeRestartHealth.launchId,
  });
  const restartReady = await waitForReady({
    expectedLaunchId: restartHealth.launchId,
    label: "full restart",
  });
  assertReadyFields(restartReady, {
    channel: expectedChannel,
    daemonPort,
    dataDir,
    serverUrl: mainServerUrl,
    version: manifest.version,
  });
  assertNoOpenUrl(restartReady, "full restart");
  await assertThreadStillWorks(mainServerUrl, mainThreadId);
  await assertBrowserAfterRestart("full restart");
  pass(
    "full restart kept the database/thread and needed no new credential (H5)",
  );

  await closeBrowser();
  unrelatedProcess = spawn("sleep", ["300"], {
    detached: true,
    stdio: "ignore",
  });
  unrelatedProcess.unref();
  await delay(250);
  if (!isPidAlive(unrelatedProcess.pid)) {
    throw new Error(
      "Could not start the unrelated process for the SIGKILL test",
    );
  }
  pass(
    `started unrelated pid ${unrelatedProcess.pid} for stale-reclaim checks`,
  );

  const stalePid = launcher.pid;
  const stalePorts = await collectOwnedPorts(stalePid);
  requireOwnedPorts(stalePorts, [serverPort, daemonPort], "SIGKILL");
  killProcessGroup(stalePid, "SIGKILL");
  await waitForExit(launcher, SHUTDOWN_TIMEOUT_MS).catch(() => {});
  await assertClean({
    dataDirs: [dataDir],
    label: "SIGKILL",
    processGroups: [stalePid],
    recordedPorts: stalePorts,
    timeoutMs: CLEANUP_TIMEOUT_MS,
  });
  const staleFile = await readRuntimeRecord(dataDir);
  if (staleFile.pid !== stalePid) {
    throw new Error(
      `Expected the stale runtime record to keep pid ${stalePid}, got ${staleFile.pid}`,
    );
  }
  pass(`SIGKILL left a stale runtime record for pid ${stalePid}`);

  await startLauncher({ env: mainEnv, label: "stale reclaim" });
  mainLauncher = launcher;
  const reclaimHealth = await waitForHealth(mainServerUrl, {
    label: "stale reclaim",
    notLaunchId: restartHealth.launchId,
  });
  const reclaimReady = await waitForReady({
    expectedLaunchId: reclaimHealth.launchId,
    label: "stale reclaim",
  });
  assertReadyFields(reclaimReady, {
    channel: expectedChannel,
    daemonPort,
    dataDir,
    serverUrl: mainServerUrl,
    version: manifest.version,
  });
  assertNoOpenUrl(reclaimReady, "stale reclaim");
  await assertThreadStillWorks(mainServerUrl, mainThreadId);
  if (!isPidAlive(unrelatedProcess.pid)) {
    throw new Error(
      `Stale reclaim killed unrelated pid ${unrelatedProcess.pid}`,
    );
  }
  await assertRuntimeRecord({
    dataDir,
    launchId: reclaimHealth.launchId,
    pid: launcher.pid,
    serverUrl: mainServerUrl,
  });
  pass(
    "SIGKILL restart reclaimed the stale lock/record without touching the unrelated process (H9)",
  );

  await assertBindRejected({
    dataDir: thirdDataDir,
    daemonPort: bindDaemonPort,
    homeDir,
    serverPort: bindServerPort,
    tempRoot,
    xdg,
  });
  pass("non-loopback bind host 0.0.0.0 was rejected before startup (H12)");

  await assertUnrelatedRecordNotKilled({
    daemonPort: bindDaemonPort,
    dataDir: thirdDataDir,
    homeDir,
    pid: unrelatedProcess.pid,
    serverPort: bindServerPort,
    tempRoot,
    xdg,
  });
  pass(
    "a reused unrelated pid in the runtime record was ignored without a signal (H10)",
  );

  const finalPorts = await collectOwnedPorts(launcher.pid);
  requireOwnedPorts(finalPorts, [serverPort, daemonPort], "main data folder");
  const finalPgid = launcher.pid;
  await stopViaCli(mainEnv, "main data folder");
  await assertClean({
    dataDirs: [dataDir, secondDataDir, thirdDataDir],
    label: "main stop",
    processGroups: [finalPgid],
    recordedPorts: finalPorts,
  });
  pass(
    "stop cleaned up the main instance with no leftover processes or sockets (H34)",
  );

  await assertPermissions({
    dataDirs: [dataDir, secondDataDir, thirdDataDir],
    homeDir,
  });
  pass("post-stop data folder and database permissions still hold");
}

function elapsedSeconds(from = startedAt) {
  return ((Date.now() - from) / 1000).toFixed(1);
}

function pass(label) {
  const line = `PASS [${elapsedSeconds()}] ${label}`;
  process.stdout.write(`${line}\n`);
  appendTranscript(line);
}

function skip(label) {
  const line = `SKIP [${elapsedSeconds()}] ${label}`;
  process.stdout.write(`${line}\n`);
  appendTranscript(line);
}

function appendTranscript(text) {
  if (transcriptPath === null) return;
  try {
    appendFileSync(transcriptPath, `${text}\n`);
  } catch {
    // The transcript is diagnostic; never fail the smoke on it.
  }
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

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function formatReproductionCommand() {
  const parts = [process.execPath, scriptPath];
  parts.push("--keep");
  if (externalArtifactsDir !== null) {
    parts.push("--artifacts-dir", externalArtifactsDir);
  }
  parts.push(tarballPath ?? "<tarball>");
  return parts.map(shellQuote).join(" ");
}

function printFailureReport(error) {
  const lines = [`\nFAIL [${elapsedSeconds()}] ${formatError(error)}`];
  if (tarballPath !== null) lines.push(`Tarball: ${tarballPath}`);
  if (tempRoot !== null) {
    lines.push(`Temp root kept for inspection: ${tempRoot}`);
  }
  if (transcriptPath !== null) lines.push(`Transcript: ${transcriptPath}`);
  if (artifactsDir !== null && artifactsDir !== tempRoot) {
    lines.push(`Artifacts: ${artifactsDir}`);
  }
  lines.push(`Reproduce: ${formatReproductionCommand()}`);
  const report = `${lines.join("\n")}\n`;
  process.stderr.write(report);
  appendTranscript(report);

  for (const [label, path] of failureLogPaths()) {
    const tail = readLogTail(path);
    if (tail !== "") {
      const section = `\n--- ${label} log (last ${LOG_TAIL_LINES} lines): ${path} ---\n${tail}\n`;
      process.stderr.write(section);
      appendTranscript(section);
    }
  }
}

function failureLogPaths() {
  const logs = [];
  if (launcherLogPath !== null) logs.push(["launcher", launcherLogPath]);
  if (dataDir !== null) {
    logs.push(["server", join(dataDir, "logs", "server-stdio.log")]);
    logs.push(["host daemon", join(dataDir, "logs", "host-daemon-stdio.log")]);
  }
  if (secondDataDir !== null) {
    logs.push([
      "second server",
      join(secondDataDir, "logs", "server-stdio.log"),
    ]);
    logs.push([
      "second host daemon",
      join(secondDataDir, "logs", "host-daemon-stdio.log"),
    ]);
  }
  return logs;
}

function onGlobalTimeout() {
  if (finished) return;
  finished = true;
  const message = `\nFAIL [${elapsedSeconds()}] global timeout after ${GLOBAL_TIMEOUT_MS / 1000}s\n`;
  try {
    writeSync(2, message);
    if (transcriptPath !== null) {
      writeSync(2, `Transcript: ${transcriptPath}\n`);
    }
    if (tempRoot !== null) {
      writeSync(2, `Temp root kept for inspection: ${tempRoot}\n`);
    }
    writeSync(2, `Reproduce: ${formatReproductionCommand()}\n`);
    for (const [label, path] of failureLogPaths()) {
      const tail = readLogTail(path);
      if (tail !== "") {
        writeSync(
          2,
          `\n--- ${label} log (last ${LOG_TAIL_LINES} lines): ${path} ---\n${tail}\n`,
        );
      }
    }
  } catch {
    // Best-effort report; exit below either way.
  }
  const hardExit = setTimeout(() => process.exit(1), 30_000);
  hardExit.unref();
  void cleanupAfterTimeout().finally(() => process.exit(1));
}

async function cleanupAfterTimeout() {
  try {
    await stopEverythingForFailure();
    await closeBrowser();
    await closeUnrelatedProcess();
    await copyArtifacts();
  } catch {
    // The timeout report is already on stderr.
  }
}

async function copyArtifacts() {
  if (
    externalArtifactsDir === null ||
    tempRoot === null ||
    externalArtifactsDir === tempRoot
  ) {
    return;
  }
  await mkdir(externalArtifactsDir, { recursive: true });
  const files = [
    ["launcher.log", launcherLogPath],
    [
      "server-stdio.log",
      dataDir === null ? null : join(dataDir, "logs", "server-stdio.log"),
    ],
    [
      "host-daemon-stdio.log",
      dataDir === null ? null : join(dataDir, "logs", "host-daemon-stdio.log"),
    ],
    [
      "second-server-stdio.log",
      secondDataDir === null
        ? null
        : join(secondDataDir, "logs", "server-stdio.log"),
    ],
    [
      "second-host-daemon-stdio.log",
      secondDataDir === null
        ? null
        : join(secondDataDir, "logs", "host-daemon-stdio.log"),
    ],
    ["browser-failure.png", browserFailureScreenshotPath],
  ];
  for (const [name, source] of files) {
    if (source === null || !existsSync(source)) continue;
    const destination = join(externalArtifactsDir, name);
    if (resolve(source) === resolve(destination)) continue;
    await copyFile(source, destination).catch(() => {});
  }
}

async function stopEverythingForFailure() {
  if (launcher !== null) {
    if (launcher.exitCode === null && launcher.signalCode === null) {
      process.stderr.write(
        "\nStopping launcher processes with SIGKILL after failure\n",
      );
      killProcessGroup(launcher.pid, "SIGKILL");
      await waitForExit(launcher, 5_000).catch(() => {});
    }
  }
  for (const pid of launcherPids) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  await killProcessesReferencingDataDirs([
    dataDir,
    secondDataDir,
    thirdDataDir,
  ]);
}

async function killProcessesReferencingDataDirs(directories) {
  const present = directories.filter((directory) => directory !== null);
  if (present.length === 0) return;
  try {
    const processes = await listProcesses();
    const matches = await findProcessesReferencingDataDirs(present, processes);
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

async function closeBrowser() {
  const browser = smokeBrowser;
  smokeBrowser = null;
  smokeMainPage = null;
  if (browser === null) return;
  await browser.close().catch(() => {});
}

async function closeUnrelatedProcess() {
  if (unrelatedProcess === null) return;
  try {
    process.kill(unrelatedProcess.pid, "SIGKILL");
  } catch {
    // Already gone.
  }
  unrelatedProcess = null;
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

async function installTarball({ env, npmMajor, projectDir }) {
  const args = ["install", "--no-audit", "--no-fund"];
  if (npmMajor >= 12) {
    args.push("--allow-scripts=better-sqlite3,node-pty,@parcel/watcher");
  }
  args.push(tarballPath);
  let result;
  try {
    result = await execFileAsync("npm", args, {
      cwd: projectDir,
      env,
      maxBuffer: 64 * 1024 * 1024,
      timeout: INSTALL_TIMEOUT_MS,
    });
  } catch (error) {
    throw new Error(`npm install failed\n${formatError(error)}`);
  }
  const warnings = result.stderr.trim();
  if (warnings !== "") {
    process.stderr.write(`npm install stderr:\n${warnings}\n`);
    appendTranscript(`npm install stderr:\n${warnings}`);
  }
}

async function checkInstalledPackage(packageDir) {
  let installedManifest;
  try {
    installedManifest = JSON.parse(
      await readFile(join(packageDir, "package.json"), "utf8"),
    );
  } catch (error) {
    throw new Error(
      `Installed package is missing package.json\n${formatError(error)}`,
    );
  }
  if (installedManifest.name !== "cloudroom-npx") {
    throw new Error(
      `Installed package has unexpected name: ${installedManifest.name}`,
    );
  }
  if (
    installedManifest.bin === null ||
    typeof installedManifest.bin !== "object" ||
    installedManifest.bin["cloudroom-npx"] !== "launcher.mjs" ||
    typeof installedManifest.bin["room-cli"] !== "string"
  ) {
    throw new Error(
      `Installed package has unexpected bin map: ${JSON.stringify(installedManifest.bin)}`,
    );
  }
  for (const file of REQUIRED_INSTALLED_FILES) {
    await access(join(packageDir, file), 0).catch(() => {
      throw new Error(`Installed package is missing required file: ${file}`);
    });
  }
  await access(
    join(packageDir, "server", "dist", "assets", "cloudroom-core", "cloudroom"),
    0o1,
  ).catch(() => {
    throw new Error(
      "Installed package core binary is missing or not executable: server/dist/assets/cloudroom-core/cloudroom",
    );
  });
  return installedManifest;
}

function buildToolEnv({ homeDir, tempRoot, xdg }) {
  const env = { ...process.env, ...xdg };
  delete env.NODE_ENV;
  delete env.NODE_OPTIONS;
  return {
    ...env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    npm_config_cache: join(homeDir, ".npm"),
    npm_config_tmp: join(tempRoot, "tmp"),
    TMPDIR: join(tempRoot, "tmp"),
  };
}

function buildLauncherEnv({
  daemonPort,
  dataDir,
  homeDir,
  serverPort,
  tempRoot,
  xdg,
}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (key.startsWith("BB_") || key.startsWith("ROOM_")) continue;
    env[key] = value;
  }
  delete env.NODE_ENV;
  delete env.NODE_OPTIONS;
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
    npm_config_cache: join(homeDir, ".npm"),
    npm_config_tmp: join(tempRoot, "tmp"),
    TMPDIR: join(tempRoot, "tmp"),
    USERPROFILE: homeDir,
  };
}

async function reserveFreePorts(count) {
  // The launcher refuses ports that belong to the other channel's defaults, so
  // never hand it one from the ephemeral range by accident.
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const ports = await reserveFreePortsOnce(count);
    if (ports.every((port) => !CHANNEL_DEFAULT_PORTS.has(port))) return ports;
  }
  throw new Error("Could not reserve ports outside the channel defaults");
}

async function reserveFreePortsOnce(count) {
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

async function startLauncher({ env, label }) {
  launcherSpawnError = null;
  currentLauncherLogOffset = statSync(launcherLogPath).size;
  const fd = openSync(launcherLogPath, "a");
  let child;
  try {
    child = spawn(binPath, [], {
      cwd: projectDir,
      detached: true,
      env,
      stdio: ["ignore", fd, fd],
    });
  } finally {
    closeSync(fd);
  }
  child.once("error", (error) => {
    launcherSpawnError = error;
  });
  if (child.pid === undefined) {
    throw new Error(
      `Failed to start the installed cloudroom-npx bin (${label})`,
    );
  }
  launcher = child;
  launcherPids.add(child.pid);
  appendTranscript(`started launcher ${label} pid ${child.pid}`);
  return child;
}

async function waitForHealth(serverUrl, { label, notLaunchId } = {}) {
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
      const response = await fetchEndpoint(`${serverUrl}/health`, {}, 2_000);
      if (response.status === 200) {
        const body = response.body;
        if (
          body !== null &&
          typeof body === "object" &&
          body.ok === true &&
          typeof body.launchId === "string" &&
          body.launchId.length > 0
        ) {
          if (notLaunchId !== undefined && body.launchId === notLaunchId) {
            lastProblem = `launchId is still ${body.launchId}`;
          } else {
            return body;
          }
        } else {
          lastProblem = `unexpected body ${response.text}`;
        }
      } else {
        lastProblem = `HTTP ${response.status}`;
      }
    } catch (error) {
      lastProblem = error instanceof Error ? error.message : String(error);
    }
    await delay(POLL_INTERVAL_MS);
  }
  throw new Error(
    `Timed out after ${HEALTH_TIMEOUT_MS / 1000}s waiting for ${serverUrl}/health${label === undefined ? "" : ` (${label})`} (${lastProblem})`,
  );
}

async function waitForReady({ expectedLaunchId, label }) {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  let lastProblem = "no ready block yet";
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
      // The offset is a byte count from statSync, so slice the buffer before
      // decoding; slicing the UTF-8 string would drift on non-ASCII output
      // such as the ready-block bullet.
      const log = readFileSync(launcherLogPath);
      const fields = parseReadyBlock(
        log.subarray(currentLauncherLogOffset).toString("utf8"),
      );
      if (fields !== null) {
        try {
          requireReadyFields(fields);
          if (
            expectedLaunchId === undefined ||
            fields.launchId === expectedLaunchId
          ) {
            return fields;
          }
          lastProblem = `ready block has launchId ${fields.launchId}, waiting for ${expectedLaunchId}`;
        } catch (error) {
          lastProblem = formatError(error);
        }
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await delay(POLL_INTERVAL_MS);
  }
  throw new Error(
    `Timed out after ${READY_TIMEOUT_MS / 1000}s waiting for the ${label} ready block (${lastProblem})`,
  );
}

async function waitForServerPid(rootPid) {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() <= deadline) {
    const tree = await collectProcessTree(rootPid);
    const processes = await listProcesses();
    for (const pid of tree) {
      const processInfo = processes.get(pid);
      if (
        processInfo !== undefined &&
        processInfo.args.includes(
          join(packageDir, "server", "dist", "index.js"),
        )
      ) {
        return pid;
      }
    }
    await delay(POLL_INTERVAL_MS);
  }
  throw new Error(
    `Timed out after ${READY_TIMEOUT_MS / 1000}s waiting for the server child of pid ${rootPid}`,
  );
}

function assertReadyFields(
  fields,
  { channel, daemonPort, dataDir, serverUrl, version },
) {
  assertEqual(fields.app, serverUrl, "ready app URL");
  assertEqual(fields.daemon, String(daemonPort), "ready daemon port");
  assertEqual(fields.data, dataDir, "ready data folder");
  assertEqual(fields.db, join(dataDir, "cloudroom.db"), "ready database path");
  assertEqual(fields.logs, `${join(dataDir, "logs")}/`, "ready logs path");
  assertEqual(fields.lock, join(dataDir, "daemon.lock"), "ready lock path");
  assertEqual(fields.version, version, "ready version");
  assertEqual(fields.channel, channel, "ready channel");
  assertEqual(fields["auth mode"], "local", "ready auth mode");
  if (typeof fields.launchId !== "string" || fields.launchId.length === 0) {
    throw new Error(`Ready block has an invalid launchId: ${fields.launchId}`);
  }
}

function assertNoOpenUrl(fields, label) {
  if (fields.open !== undefined) {
    throw new Error(
      `${label} printed a browser sign-in URL in local-trust mode: ${fields.open}`,
    );
  }
}

async function assertThreadStillWorks(serverUrl, threadId) {
  const response = await fetchEndpoint(
    `${serverUrl}/api/v1/threads/${threadId}`,
  );
  assertEqual(response.status, 200, `GET /api/v1/threads/${threadId}`);
  assertNoCallerCredential(response, `GET /api/v1/threads/${threadId}`);
  if (response.body === null || response.body.title !== THREAD_TITLE) {
    throw new Error(
      `Thread ${threadId} did not survive the restart: ${response.text.slice(0, 500)}`,
    );
  }
}

async function readBootstrap(serverUrl, label) {
  const response = await fetchEndpoint(`${serverUrl}/api/v1/sidebar-bootstrap`);
  assertEqual(response.status, 200, `${label} sidebar bootstrap status`);
  if (!Array.isArray(response.body?.projects)) {
    throw new Error(`${label} sidebar bootstrap did not return projects`);
  }
  return response;
}

function countThreads(bootstrap) {
  const threads = [];
  for (const project of bootstrap?.projects ?? []) {
    threads.push(...(project.threads ?? []));
  }
  threads.push(...(bootstrap?.personalProject?.threads ?? []));
  return threads.length;
}

async function createProjectAndThread(serverUrl) {
  const hosts = await fetchEndpoint(`${serverUrl}/api/v1/hosts`);
  assertEqual(hosts.status, 200, "GET /api/v1/hosts");
  const hostId = Array.isArray(hosts.body) ? hosts.body[0]?.id : undefined;
  if (typeof hostId !== "string") {
    throw new Error("The fresh server did not expose a local host");
  }

  const projectResponse = await fetchEndpoint(`${serverUrl}/api/v1/projects`, {
    body: JSON.stringify({
      name: PROJECT_NAME,
      source: {
        hostId,
        path: projectDir,
        type: "local_path",
      },
    }),
    headers: { "content-type": "application/json" },
    method: "POST",
  });
  assertEqual(projectResponse.status, 201, "POST /api/v1/projects");
  assertNoCallerCredential(projectResponse, "POST /api/v1/projects");
  const projectId = projectResponse.body?.id;
  if (typeof projectId !== "string") {
    throw new Error("POST /api/v1/projects did not return an id");
  }

  const threadResponse = await fetchEndpoint(`${serverUrl}/api/v1/threads`, {
    body: JSON.stringify({
      environment: { type: "project-default" },
      input: [{ text: "Created by the nightly lifecycle smoke", type: "text" }],
      origin: "sdk",
      projectId,
      sendAt: Date.now() + 24 * 60 * 60 * 1000,
      title: THREAD_TITLE,
    }),
    headers: { "content-type": "application/json" },
    method: "POST",
  });
  assertEqual(threadResponse.status, 201, "POST /api/v1/threads");
  assertNoCallerCredential(threadResponse, "POST /api/v1/threads");
  const threadId = threadResponse.body?.id;
  if (typeof threadId !== "string") {
    throw new Error("POST /api/v1/threads did not return an id");
  }
  assertEqual(threadResponse.body.title, THREAD_TITLE, "created thread title");
  return { projectId, threadId };
}

async function assertRunningInvocationBlocked({
  args = [],
  command,
  commandName,
  env,
  expectedServerUrl,
}) {
  const result = await runCommandLogged(command, args, {
    cwd: projectDir,
    env,
    label: commandName,
    timeout: 60_000,
  });
  if (result.code === 0) {
    throw new Error(
      `${commandName} unexpectedly exited 0 while Cloudroom was running\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
    );
  }
  const text = `${result.stdout}\n${result.stderr}`;
  const expected = [
    "Another Cloudroom already runs on this data directory",
    "record:",
    "stop it",
    `Cloudroom already serves ${expectedServerUrl} from this data directory.`,
  ];
  for (const needle of expected) {
    if (!text.includes(needle)) {
      throw new Error(
        `${commandName} did not print the documented ownership error (${needle})\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
      );
    }
  }
}

async function stopViaCli(env, label) {
  const result = await runCommandLogged(binPath, ["stop"], {
    cwd: projectDir,
    env,
    label: `stop ${label}`,
    timeout: 90_000,
  });
  if (result.code !== 0) {
    throw new Error(
      `cloudroom-npx stop failed for ${label} (code ${result.code})\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
    );
  }
  if (!result.stdout.includes("Cloudroom stopped")) {
    throw new Error(
      `cloudroom-npx stop did not report a stopped runtime for ${label}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
    );
  }
  pass(`stop command reported: ${result.stdout.trim()}`);
}

async function assertBindRejected({
  dataDir,
  daemonPort,
  homeDir,
  serverPort,
  tempRoot,
  xdg,
}) {
  const env = buildLauncherEnv({
    daemonPort,
    dataDir,
    homeDir,
    serverPort,
    tempRoot,
    xdg,
  });
  env.BB_SERVER_BIND_HOST = "0.0.0.0";
  const result = await runCommandLogged(binPath, [], {
    cwd: projectDir,
    env,
    label: "non-loopback bind",
    timeout: 60_000,
  });
  if (result.code === 0) {
    throw new Error("cloudroom-npx accepted BB_SERVER_BIND_HOST=0.0.0.0");
  }
  const text = `${result.stdout}\n${result.stderr}`;
  for (const needle of [
    'Refusing to bind Cloudroom to "0.0.0.0"',
    "loopback",
    "Remote access is your own workflow",
  ]) {
    if (!text.includes(needle)) {
      throw new Error(
        `Non-loopback bind error did not include "${needle}"\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
      );
    }
  }
  await delay(POLL_INTERVAL_MS);
  const listening = (await listListeningSockets()).filter(
    (socket) => socket.port === serverPort || socket.port === daemonPort,
  );
  if (listening.length > 0) {
    throw new Error(
      `Non-loopback bind still opened sockets:\n${formatSockets(listening)}`,
    );
  }
}

async function assertUnrelatedRecordNotKilled({
  daemonPort,
  dataDir,
  homeDir,
  pid,
  serverPort,
  tempRoot,
  xdg,
}) {
  const recordPath = join(dataDir, "room-runtime.json");
  await writeFile(
    recordPath,
    `${JSON.stringify(
      {
        callerAuthMode: "local",
        channel: manifest.version.includes("-nightly.") ? "nightly" : "stable",
        entryPath: join(packageDir, "launcher.mjs"),
        launchId: "smoke-fake-launch",
        pid,
        serverUrl: `http://${HOST}:1`,
        startedAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
        version: manifest.version,
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
  const env = buildLauncherEnv({
    daemonPort,
    dataDir,
    homeDir,
    serverPort,
    tempRoot,
    xdg,
  });
  const result = await runCommandLogged(binPath, ["stop"], {
    cwd: projectDir,
    env,
    label: "fake reused pid stop",
    timeout: 60_000,
  });
  if (result.code === 0) {
    throw new Error("stop accepted a runtime record with an unrelated pid");
  }
  const text = `${result.stdout}\n${result.stderr}`;
  for (const needle of [
    "does not look like the recorded Cloudroom",
    "No process was signalled.",
  ]) {
    if (!text.includes(needle)) {
      throw new Error(
        `Fake-record stop did not include "${needle}"\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
      );
    }
  }
  if (!isPidAlive(pid)) {
    throw new Error(`stop killed unrelated pid ${pid} from a reused record`);
  }
}

async function assertRuntimeRecord({ dataDir, launchId, pid, serverUrl }) {
  const record = await readRuntimeRecord(dataDir);
  assertEqual(record.pid, pid, "runtime record pid");
  assertEqual(record.launchId, launchId, "runtime record launchId");
  assertEqual(record.serverUrl, serverUrl, "runtime record serverUrl");
  assertEqual(
    record.channel,
    manifest.version.includes("-nightly.") ? "nightly" : "stable",
    "runtime record channel",
  );
  assertEqual(record.callerAuthMode, "local", "runtime record auth mode");
}

async function readRuntimeRecord(dataDir) {
  const path = join(dataDir, "room-runtime.json");
  const deadline = Date.now() + 10_000;
  let lastProblem = "not written yet";
  while (Date.now() <= deadline) {
    try {
      return JSON.parse(await readFile(path, "utf8"));
    } catch (error) {
      lastProblem = error.message;
    }
    await delay(POLL_INTERVAL_MS);
  }
  throw new Error(`Could not read runtime record ${path}: ${lastProblem}`);
}

async function assertPermissions({ dataDirs, homeDir }) {
  if (process.platform !== "linux") {
    skip(
      `permissions: mode assertions are Linux-only (this is ${process.platform})`,
    );
    return undefined;
  }
  for (const dataDir of dataDirs) {
    const dataInfo = await stat(dataDir);
    if ((dataInfo.mode & 0o777) !== 0o700) {
      throw new Error(
        `Data folder mode is ${(dataInfo.mode & 0o777).toString(8)}, expected 0700: ${dataDir}`,
      );
    }
    const databasePath = join(dataDir, "cloudroom.db");
    const databaseInfo = await stat(databasePath).catch(() => null);
    if (databaseInfo === null) {
      if (dataDir === dataDirs[0]) {
        throw new Error(`Database is missing: ${databasePath}`);
      }
      continue;
    }
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      const file = `${databasePath}${suffix}`;
      const info = await stat(file).catch(() => null);
      if (info === null) continue;
      if ((info.mode & 0o777) !== 0o600) {
        throw new Error(
          `Database file mode is ${(info.mode & 0o777).toString(8)}, expected 0600: ${file}`,
        );
      }
    }
  }
  const expectedUid = process.getuid();
  const files = await walkFiles([homeDir, ...dataDirs]);
  const foreign = [];
  for (const file of files) {
    const info = await lstat(file).catch(() => null);
    if (info !== null && info.uid !== expectedUid) {
      foreign.push(`${file} (uid ${info.uid})`);
    }
  }
  if (foreign.length > 0) {
    throw new Error(
      `Files under the temp HOME/data are not owned by uid ${expectedUid}:\n${foreign.join("\n")}`,
    );
  }
  return undefined;
}

async function walkFiles(roots) {
  const files = new Set();
  const visit = async (path) => {
    files.add(path);
    let info;
    try {
      info = await lstat(path);
    } catch {
      return;
    }
    if (!info.isDirectory()) return;
    let entries;
    try {
      entries = await readdir(path);
    } catch {
      return;
    }
    for (const entry of entries) {
      await visit(join(path, entry));
    }
  };
  for (const root of roots) {
    if (root !== null) await visit(root);
  }
  return [...files];
}

async function runBrowserPhase({
  launchId,
  mainBootstrap,
  mainServerUrl,
  secondLaunchId,
  secondServerUrl,
}) {
  const requireBrowser =
    process.env.CLOUDROOM_SMOKE_REQUIRE_BROWSER === "1" ||
    process.env.CLOUDROOM_SMOKE_REQUIRE_BROWSER === "true";
  const playwright = await loadPlaywright();
  if (playwright === null) {
    const message =
      "playwright module is unavailable; install it under PLAYWRIGHT_MODULE or NODE_PATH";
    if (requireBrowser) {
      throw new Error(`CLOUDROOM_SMOKE_REQUIRE_BROWSER is set but ${message}`);
    }
    skip(`browser ${message}`);
    return;
  }

  let browser;
  try {
    browser = await playwright.chromium.launch({
      headless: true,
      args:
        typeof process.getuid === "function" && process.getuid() === 0
          ? ["--no-sandbox"]
          : [],
    });
  } catch (error) {
    const message = `Chromium could not launch: ${formatError(error)}`;
    if (requireBrowser) {
      throw new Error(`CLOUDROOM_SMOKE_REQUIRE_BROWSER is set but ${message}`);
    }
    skip(`browser ${message}`);
    return;
  }
  smokeBrowser = browser;
  let activePage = null;
  let mainPage = null;
  try {
    const seeded = seedStaleSidebarCache(mainBootstrap);
    const context = await browser.newContext({
      viewport: { height: 900, width: 1440 },
    });
    await context.addInitScript(
      ({ identityKey, identityValue, key, value }) => {
        try {
          // Keep the same server identity as the running launch. Otherwise the
          // app clears cached rows on identity change and the test would not
          // prove that a stale cache is ignored while the server is the same.
          window.localStorage.setItem(identityKey, identityValue);
          window.localStorage.setItem(key, value);
        } catch {
          // A navigation before the origin exists cannot store; the HTTP
          // origin document will run this again before the app loads.
        }
      },
      {
        identityKey: SERVER_IDENTITY_CACHE_KEY,
        identityValue: launchId,
        key: BROWSER_CACHE_KEY,
        value: JSON.stringify(seeded),
      },
    );
    mainPage = await context.newPage();
    activePage = mainPage;
    smokeMainPage = mainPage;
    mainPage.on("console", (message) => {
      if (message.type() !== "error" && message.type() !== "warning") return;
      recordBrowserEvent(`console.${message.type()}`, message.text());
    });
    mainPage.on("pageerror", (error) => {
      recordBrowserEvent("pageerror", error.stack ?? error.message);
    });
    mainPage.on("requestfailed", (request) => {
      recordBrowserEvent(
        "requestfailed",
        `${request.method()} ${request.url()} ${request.failure()?.errorText ?? ""}`,
      );
    });
    await mainPage.goto(mainServerUrl, {
      timeout: 60_000,
      waitUntil: "domcontentloaded",
    });
    const sidebar = mainPage.locator('[data-sidebar="sidebar"]').first();
    await sidebar.waitFor({ state: "visible", timeout: 60_000 });
    await mainPage
      .getByText(THREAD_TITLE, { exact: false })
      .first()
      .waitFor({ state: "visible", timeout: 90_000 });
    await assertNoHello(sidebar, "seeded-cache tab");
    pass(
      "browser H1/H38: seeded room.sidebar-bootstrap.1 with a hello row, but the real app shows server truth and no hello",
    );

    const cookies = await context.cookies(mainServerUrl);
    const callerCookie = cookies.find(
      (cookie) => cookie.name === "cloudroom_caller",
    );
    if (callerCookie !== undefined) {
      throw new Error(
        `Browser session has a cloudroom_caller cookie in local-trust mode: ${callerCookie.value}`,
      );
    }
    pass("browser H18: no Cloudroom auth cookie in local-trust mode");

    const secondTab = await context.newPage();
    activePage = secondTab;
    await secondTab.goto(mainServerUrl, {
      timeout: 60_000,
      waitUntil: "domcontentloaded",
    });
    const secondSidebar = secondTab.locator('[data-sidebar="sidebar"]').first();
    await secondSidebar.waitFor({ state: "visible", timeout: 60_000 });
    await secondTab
      .getByText(THREAD_TITLE, { exact: false })
      .first()
      .waitFor({ state: "visible", timeout: 90_000 });
    await assertNoHello(secondSidebar, "second tab");
    await mainPage
      .getByText(THREAD_TITLE, { exact: false })
      .first()
      .waitFor({ state: "visible", timeout: 30_000 });
    pass(
      "browser H15: a second tab sees the same truth and neither invalidates the other",
    );

    const staleFreshContext = await browser.newContext({
      viewport: { height: 900, width: 1440 },
    });
    const staleFreshSeed = seedStaleSidebarCache(mainBootstrap);
    await staleFreshContext.addInitScript(
      ({ identityKey, identityValue, key, value }) => {
        try {
          window.localStorage.setItem(identityKey, identityValue);
          window.localStorage.setItem(key, value);
        } catch {
          // Ignore storage on documents without an origin.
        }
      },
      {
        identityKey: SERVER_IDENTITY_CACHE_KEY,
        identityValue: secondLaunchId,
        key: BROWSER_CACHE_KEY,
        value: JSON.stringify(staleFreshSeed),
      },
    );
    const staleFreshPage = await staleFreshContext.newPage();
    activePage = staleFreshPage;
    await staleFreshPage.goto(secondServerUrl, {
      timeout: 60_000,
      waitUntil: "domcontentloaded",
    });
    const staleFreshSidebar = staleFreshPage
      .locator('[data-sidebar="sidebar"]')
      .first();
    await staleFreshSidebar.waitFor({ state: "visible", timeout: 60_000 });
    await staleFreshPage.waitForTimeout(2_000);
    await assertNoHello(staleFreshSidebar, "fresh data folder stale-cache tab");
    if ((await staleFreshSidebar.innerText()).includes(THREAD_TITLE)) {
      throw new Error(
        "Fresh data folder browser showed the other data folder's cached thread",
      );
    }
    pass(
      "browser H1/H2: a reused profile with a stale hello row against a fresh data folder shows neither hello nor older rows",
    );

    const freshContext = await browser.newContext({
      viewport: { height: 900, width: 1440 },
    });
    const freshPage = await freshContext.newPage();
    activePage = freshPage;
    await freshPage.goto(secondServerUrl, {
      timeout: 60_000,
      waitUntil: "domcontentloaded",
    });
    const freshSidebar = freshPage.locator('[data-sidebar="sidebar"]').first();
    await freshSidebar.waitFor({ state: "visible", timeout: 60_000 });
    await freshPage.waitForTimeout(2_000);
    await assertNoHello(freshSidebar, "fresh data folder tab");
    if ((await freshSidebar.innerText()).includes(THREAD_TITLE)) {
      throw new Error(
        "Fresh data folder browser showed the other data folder's thread",
      );
    }
    pass(
      "browser H2: a fresh profile against a fresh data folder shows no hello and no cross-talk",
    );

    // These contexts point at a stopped server. Close them before the restart
    // checks so Chromium is not keeping three idle apps alive on a dead origin.
    await staleFreshContext.close();
    await freshContext.close();
    await secondTab.close();
    activePage = mainPage;
  } catch (error) {
    if (activePage !== null) {
      await screenshotBrowserFailure(activePage);
    }
    throw error;
  }
}

async function assertNoHello(locator, label) {
  const text = await locator.innerText();
  if (/\bhello\b/iu.test(text)) {
    throw new Error(
      `${label} still rendered a hello row:\n${text.slice(0, 2000)}`,
    );
  }
}

async function assertBrowserAfterRestart(label) {
  if (smokeMainPage === null) {
    skip(`browser ${label}: Playwright was not available`);
    return;
  }
  const page = smokeMainPage;
  let lastError = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      browserEvents.length = 0;
      if (attempt === 1) {
        await page.reload({ timeout: 60_000, waitUntil: "domcontentloaded" });
      } else {
        appendTranscript(
          `browser ${label}: reloading through about:blank after a blank page`,
        );
        await page.goto("about:blank", { timeout: 15_000 }).catch(() => {});
        await page.goto(mainServerUrl, {
          timeout: 60_000,
          waitUntil: "domcontentloaded",
        });
      }
      const sidebar = page.locator('[data-sidebar="sidebar"]').first();
      await sidebar.waitFor({
        state: "visible",
        timeout: attempt === 1 ? 45_000 : 90_000,
      });
      await page
        .getByText(THREAD_TITLE, { exact: false })
        .first()
        .waitFor({ state: "visible", timeout: 90_000 });
      await assertNoHello(sidebar, label);
      const cookies = await page.context().cookies(mainServerUrl);
      if (cookies.some((cookie) => cookie.name === "cloudroom_caller")) {
        throw new Error(
          `${label} browser session has a cloudroom_caller cookie`,
        );
      }
      browserEvents.length = 0;
      return;
    } catch (error) {
      lastError = error;
      appendTranscript(
        `browser ${label} attempt ${attempt} failed: ${formatError(error)}`,
      );
      await appendBrowserDiagnostics(page, label, attempt);
    }
  }
  await screenshotBrowserFailure(page);
  throw lastError;
}

function recordBrowserEvent(kind, detail) {
  browserEvents.push(`${kind}: ${detail}`);
  if (browserEvents.length > MAX_BROWSER_EVENTS) browserEvents.shift();
}

async function appendBrowserDiagnostics(page, label, attempt) {
  const state = await page
    .evaluate((identityKey) => {
      const root = document.getElementById("root");
      const bundle = performance
        .getEntriesByType("resource")
        .filter((entry) => /\/assets\/index-.*\.js/u.test(entry.name))
        .map((entry) => ({
          duration: Math.round(entry.duration),
          name: entry.name,
          responseStatus: entry.responseStatus,
          transferSize: entry.transferSize,
        }));
      return {
        bodyText: document.body?.innerText.slice(0, 400) ?? "",
        bundle,
        identity: window.localStorage.getItem(identityKey),
        readyState: document.readyState,
        rootChildren: root?.childElementCount ?? -1,
        scripts: [...document.scripts]
          .map((script) => script.src)
          .filter((src) => src !== ""),
        url: window.location.href,
      };
    }, SERVER_IDENTITY_CACHE_KEY)
    .catch((error) => ({ error: formatError(error) }));
  appendTranscript(
    `browser ${label} attempt ${attempt} diagnostics: ${JSON.stringify(state)}`,
  );
  if (browserEvents.length > 0) {
    appendTranscript(
      `browser ${label} attempt ${attempt} events:\n${browserEvents.join("\n")}`,
    );
    browserEvents.length = 0;
  }
}

async function screenshotBrowserFailure(page) {
  if (browserFailureScreenshotPath === null) return;
  await page
    .screenshot({
      fullPage: true,
      path: browserFailureScreenshotPath,
    })
    .catch(() => {});
}

async function loadPlaywright() {
  const candidates = [];
  if (process.env.PLAYWRIGHT_MODULE !== undefined) {
    candidates.push(process.env.PLAYWRIGHT_MODULE);
  }
  candidates.push("playwright");
  for (const nodePath of (process.env.NODE_PATH ?? "").split(":")) {
    if (nodePath !== "") candidates.push(join(nodePath, "playwright"));
  }
  let lastError = null;
  for (const candidate of candidates) {
    try {
      if (candidate === "playwright") {
        return await import("playwright");
      }
      const modulePath = resolve(candidate);
      const info = await stat(modulePath).catch(() => null);
      if (info?.isDirectory()) {
        for (const file of ["index.mjs", "index.js"]) {
          const entry = join(modulePath, file);
          if (existsSync(entry)) {
            return await import(pathToFileURL(entry).href);
          }
        }
      }
      return await import(pathToFileURL(modulePath).href);
    } catch (error) {
      lastError = error;
    }
  }
  appendTranscript(
    `playwright unavailable: ${lastError === null ? "module not found" : formatError(lastError)}`,
  );
  return null;
}

// A first thread on a cold host waits for provider discovery across the
// builtin ACP providers, which can take well over the old 10 s on a loaded
// runner. Keep API calls on the same 60 s budget as the CLI steps.
async function fetchEndpoint(url, options = {}, timeoutMs = 60_000) {
  const response = await fetch(url, {
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
    ...options,
  });
  const text = await response.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return { body, headers: response.headers, status: response.status, text };
}

function assertNoCallerCredential(response, label) {
  const setCookies =
    typeof response.headers.getSetCookie === "function"
      ? response.headers.getSetCookie()
      : [response.headers.get("set-cookie")].filter(Boolean);
  for (const cookie of setCookies) {
    if (cookie.toLowerCase().includes("cloudroom_caller")) {
      throw new Error(`${label} set a cloudroom_caller cookie: ${cookie}`);
    }
  }
  const location = response.headers.get("location");
  if (location !== null && location.includes("/auth/browser")) {
    throw new Error(`${label} redirected to /auth/browser: ${location}`);
  }
}

function assertEqual(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(
      `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

function assertNotEqual(actual, expected, label) {
  if (actual === expected) {
    throw new Error(
      `${label}: expected a value different from ${JSON.stringify(expected)}`,
    );
  }
}

async function waitForDatabase(dataDir) {
  const path = join(dataDir, "cloudroom.db");
  const deadline = Date.now() + 15_000;
  while (Date.now() <= deadline) {
    const info = await stat(path).catch(() => null);
    if (info !== null && info.isFile() && info.size > 0) return;
    await delay(POLL_INTERVAL_MS);
  }
  throw new Error(`Timed out waiting for a non-empty database at ${path}`);
}

async function runCommandLogged(command, args, options) {
  appendTranscript(`$ ${[command, ...args].map(shellQuote).join(" ")}`);
  const result = await runCommand(command, args, options);
  appendTranscript(
    `exit ${result.code ?? result.signal ?? result.message}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  );
  return result;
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

function isPidAlive(pid) {
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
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

async function collectOwnedPorts(rootPid) {
  const tree = await collectProcessTree(rootPid);
  const sockets = await listListeningSockets();
  return new Set(
    sockets
      .filter((socket) => socket.pids.some((pid) => tree.has(pid)))
      .map((socket) => socket.port),
  );
}

function requireOwnedPorts(owned, expected, label) {
  const missing = expected.filter((port) => !owned.has(port));
  if (missing.length > 0) {
    throw new Error(
      `${label} did not own expected listening port(s) ${missing.join(", ")}; owned: ${[...owned].join(", ") || "(none)"}`,
    );
  }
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

async function findProcessesReferencingDataDirs(directories, processes) {
  const matches = [];
  for (const processInfo of processes.values()) {
    if (processInfo.pid === process.pid) continue;
    if (directories.some((directory) => processInfo.args.includes(directory))) {
      matches.push(processInfo);
      continue;
    }
    try {
      const environ = await readFile(
        `/proc/${processInfo.pid}/environ`,
        "utf8",
      );
      if (directories.some((directory) => environ.includes(directory))) {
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
  dataDirs,
  label,
  processGroups = [],
  recordedPorts,
  timeoutMs = CLEANUP_TIMEOUT_MS,
}) {
  const deadline = Date.now() + timeoutMs;
  let lastDetails = "";
  while (Date.now() <= deadline) {
    const processes = await listProcesses();
    const referencing = await findProcessesReferencingDataDirs(
      dataDirs,
      processes,
    );
    const groupAlive = [...processes.values()].filter((processInfo) =>
      processGroups.includes(processInfo.pgid),
    );
    const listening = await listListeningSockets();
    const stillListening = listening.filter((socket) =>
      recordedPorts.has(socket.port),
    );
    if (
      referencing.length === 0 &&
      groupAlive.length === 0 &&
      stillListening.length === 0
    ) {
      return;
    }
    lastDetails = [
      groupAlive.length === 0
        ? ""
        : `process group still alive: ${groupAlive.map((processInfo) => processInfo.pid).join(", ")}`,
      referencing.length === 0
        ? ""
        : `processes referencing the data dirs: ${referencing.map((processInfo) => `${processInfo.pid} (${processInfo.args})`).join(", ")}`,
      stillListening.length === 0
        ? ""
        : `sockets still listening: ${formatSockets(stillListening)}`,
    ]
      .filter(Boolean)
      .join("\n");
    await delay(POLL_INTERVAL_MS);
  }
  throw new Error(
    `${label} left processes or sockets behind after ${timeoutMs / 1000}s\n${lastDetails}`,
  );
}
