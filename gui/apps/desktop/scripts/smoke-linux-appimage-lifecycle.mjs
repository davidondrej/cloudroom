import { sleep, waitForChildExit } from "./child-process-helpers.mjs";
import { appendOutput, formatProcessOutput } from "./smoke-output.mjs";
import { execFile, spawn } from "node:child_process";
import { createServer } from "node:net";
import {
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { assertPatchedBrotli, createPackagedAppLaunchArguments } from "./packaged-app-launch.mjs";

const execFileAsync = promisify(execFile);
const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const desktopPackageRoot = resolve(scriptDirectory, "..");
const releaseDir = join(desktopPackageRoot, "release.noindex");
const startupTimeoutMs = 60_000;
const exitTimeoutMs = 10_000;
const outputFlushTimeoutMs = 2_000;
const pollIntervalMs = 100;

async function waitFor({
  describe,
  predicate,
  retryErrors = true,
  timeoutMs = startupTimeoutMs,
}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() <= deadline) {
    try {
      const result = await predicate();
      if (result !== false && result !== null && result !== undefined) {
        return result;
      }
    } catch (error) {
      if (!retryErrors) {
        throw error;
      }
      lastError = error;
    }
    await sleep(pollIntervalMs);
  }

  const detail =
    lastError instanceof Error ? ` Last error: ${lastError.message}` : "";
  throw new Error(`Timed out waiting for ${describe}.${detail}`);
}

function parseEphemeralTcpPortRange(rawRange) {
  const ports = rawRange.trim().split(/\s+/u).map(Number);
  const [firstPort, lastPort] = ports;
  if (
    ports.length !== 2 ||
    !Number.isInteger(firstPort) ||
    !Number.isInteger(lastPort) ||
    firstPort < 1 ||
    lastPort > 65_535 ||
    firstPort > lastPort
  ) {
    throw new Error("Invalid Linux ephemeral TCP port range");
  }
  return { firstPort, lastPort };
}

async function reserveTcpPort(port) {
  const server = createServer();
  const reserved = await new Promise((resolvePromise, rejectPromise) => {
    const handleError = (error) => {
      if (error.code === "EADDRINUSE") {
        resolvePromise(null);
        return;
      }
      rejectPromise(error);
    };
    server.once("error", handleError);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", handleError);
      resolvePromise(server);
    });
  });
  return reserved;
}

async function allocateNonEphemeralTcpPorts(count) {
  const range = parseEphemeralTcpPortRange(
    await readFile("/proc/sys/net/ipv4/ip_local_port_range", "utf8"),
  );
  const candidateRanges = [
    { firstPort: 65_535, lastPort: range.lastPort + 1 },
    { firstPort: range.firstPort - 1, lastPort: 1_024 },
  ];
  const reservations = [];
  try {
    for (const candidateRange of candidateRanges) {
      for (
        let port = candidateRange.firstPort;
        port >= candidateRange.lastPort && reservations.length < count;
        port -= 1
      ) {
        const server = await reserveTcpPort(port);
        if (server !== null) {
          reservations.push({ port, server });
        }
      }
    }
    if (reservations.length !== count) {
      throw new Error(`Unable to reserve ${String(count)} non-ephemeral ports`);
    }
    return reservations.map((reservation) => reservation.port);
  } finally {
    await Promise.all(
      reservations.map(
        (reservation) =>
          new Promise((resolvePromise, rejectPromise) => {
            reservation.server.close((error) => {
              if (error) {
                rejectPromise(error);
                return;
              }
              resolvePromise();
            });
          }),
      ),
    );
  }
}

async function resolveAppImage() {
  const entries = await readdir(releaseDir, { withFileTypes: true });
  const appImages = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".AppImage"))
    .map((entry) => join(releaseDir, entry.name))
    .sort();
  if (appImages.length !== 1) {
    throw new Error(
      `Expected exactly one AppImage under ${releaseDir}, found ${String(
        appImages.length,
      )}`,
    );
  }
  return appImages[0];
}

function parseProcessStat(stat) {
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return {
    processGroupId: Number(fields[2]),
    state: fields[0] ?? "",
  };
}

function parseProcessEnvironment(rawEnvironment) {
  const entries = rawEnvironment
    .split("\0")
    .filter((entry) => entry.length > 0);
  return Object.fromEntries(
    entries.map((entry) => {
      const separatorIndex = entry.indexOf("=");
      if (separatorIndex === -1) {
        return [entry, ""];
      }
      return [entry.slice(0, separatorIndex), entry.slice(separatorIndex + 1)];
    }),
  );
}

async function readProcess(pid) {
  try {
    const [stat, command, environment, executablePath] = await Promise.all([
      readFile(`/proc/${String(pid)}/stat`, "utf8"),
      readFile(`/proc/${String(pid)}/cmdline`, "utf8"),
      readFile(`/proc/${String(pid)}/environ`, "utf8"),
      readlink(`/proc/${String(pid)}/exe`),
    ]);
    return {
      command: command.split("\0").filter((part) => part.length > 0),
      environment: parseProcessEnvironment(environment),
      executablePath,
      pid,
      ...parseProcessStat(stat),
    };
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error.code === "EACCES" ||
        error.code === "ENOENT" ||
        error.code === "EPERM" ||
        error.code === "ESRCH")
    ) {
      return null;
    }
    throw error;
  }
}

async function processIsLive(pid) {
  const processInfo = await readProcess(pid);
  return processInfo !== null && processInfo.state !== "Z";
}

async function findProcessesExecutingFromMount(mountPath) {
  const entries = await readdir("/proc", { withFileTypes: true });
  const processes = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^\d+$/u.test(entry.name)) {
      continue;
    }
    const processInfo = await readProcess(Number(entry.name));
    if (
      processInfo !== null &&
      processInfo.state !== "Z" &&
      (processInfo.executablePath === mountPath ||
        processInfo.executablePath.startsWith(`${mountPath}/`))
    ) {
      processes.push(processInfo);
    }
  }
  return processes;
}

async function killProcessesExecutingFromMount(mountPath) {
  const mountProcesses = await findProcessesExecutingFromMount(mountPath);
  for (const processInfo of mountProcesses) {
    try {
      process.kill(processInfo.pid, "SIGKILL");
    } catch (error) {
      if (
        typeof error !== "object" ||
        error === null ||
        !("code" in error) ||
        error.code !== "ESRCH"
      ) {
        throw error;
      }
    }
  }
  if (mountProcesses.length > 0) {
    await waitFor({
      describe: `processes executing from ${mountPath} to exit`,
      predicate: async () =>
        (await findProcessesExecutingFromMount(mountPath)).length === 0,
      timeoutMs: exitTimeoutMs,
    });
  }
}

async function readOwnedRuntime(userDataDir) {
  try {
    const raw = await readFile(join(userDataDir, "owned-runtime.json"), "utf8");
    const parsed = JSON.parse(raw);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      typeof parsed.bridgePath === "string" &&
      parsed.bridgePath.length > 0 &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0 &&
      typeof parsed.serverUrl === "string" &&
      parsed.serverUrl.length > 0
    ) {
      return parsed;
    }
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return null;
    }
    throw error;
  }
  return null;
}

function resolveMountFromBridgePath(bridgePath) {
  const marker = "/resources/app.asar.unpacked/";
  const markerIndex = bridgePath.indexOf(marker);
  if (markerIndex <= 0) {
    throw new Error(`Unexpected AppImage bridge path: ${bridgePath}`);
  }
  return bridgePath.slice(0, markerIndex);
}

function decodeMountInfoPath(path) {
  return path.replace(/\\(040|011|012|134)/gu, (match, code) => {
    if (code === "040") return " ";
    if (code === "011") return "\t";
    if (code === "012") return "\n";
    if (code === "134") return "\\";
    return match;
  });
}

async function readMountPoints() {
  const mountInfo = await readFile("/proc/self/mountinfo", "utf8");
  return new Set(
    mountInfo
      .trim()
      .split("\n")
      .map((line) => line.split(" ")[4])
      .filter((path) => path !== undefined)
      .map(decodeMountInfoPath),
  );
}

async function isMounted(path) {
  return (await readMountPoints()).has(path);
}

async function unmount(path) {
  if (!(await isMounted(path))) {
    return;
  }

  let lastError = null;
  for (const command of ["fusermount3", "fusermount"]) {
    for (const options of [
      ["-u", path],
      ["-u", "-z", path],
    ]) {
      try {
        await execFileAsync(command, options);
        return;
      } catch (error) {
        lastError = error;
        if (!(await isMounted(path))) {
          return;
        }
        if (
          typeof error === "object" &&
          error !== null &&
          "code" in error &&
          error.code === "ENOENT"
        ) {
          break;
        }
      }
    }
  }
  throw lastError ?? new Error(`Could not unmount ${path}`);
}

async function serverIsHealthy(serverUrl) {
  try {
    const response = await fetch(new URL("/health", serverUrl), {
      signal: AbortSignal.timeout(2_000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

async function hostDaemonIsReady({ daemonPort, serverUrl }) {
  try {
    const response = await fetch(
      `http://127.0.0.1:${String(daemonPort)}/status`,
      { signal: AbortSignal.timeout(2_000) },
    );
    if (!response.ok) {
      return false;
    }
    const status = await response.json();
    return (
      typeof status === "object" &&
      status !== null &&
      status.connected === true &&
      status.serverUrl === serverUrl
    );
  } catch {
    return false;
  }
}

// The local API trusts a caller only after it writes a file into the
// Cloudroom data folder, so prove this script the way the app and CLI do.
async function proveCaller(serverUrl) {
  const post = (path, body) =>
    fetch(new URL(path, serverUrl), {
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
      method: "POST",
      signal: AbortSignal.timeout(2_000),
    });
  const started = await post("/api/v1/caller-proofs", {});
  if (!started.ok) return null;
  const { claim, directory, id } = await started.json();
  const proofFile = join(directory, id);
  await writeFile(proofFile, id, { flag: "wx", mode: 0o600 });
  try {
    const finished = await post(`/api/v1/caller-proofs/${id}`, { claim });
    if (!finished.ok) return null;
    const { token } = await finished.json();
    return typeof token === "string" ? token : null;
  } finally {
    await rm(proofFile, { force: true });
  }
}

let callerToken = null;

async function pluginStartupIsSettled(serverUrl) {
  try {
    callerToken ??= await proveCaller(serverUrl);
    if (callerToken === null) return false;
    const response = await fetch(
      new URL("/api/v1/system/providers", serverUrl),
      {
        headers: { "x-cloudroom-caller": callerToken },
        signal: AbortSignal.timeout(2_000),
      },
    );
    if (response.status === 401) callerToken = null;
    return response.ok;
  } catch {
    callerToken = null;
    return false;
  }
}

async function stopRuntime(runtime) {
  const processInfo = await readProcess(runtime.pid);
  if (
    processInfo === null ||
    !processInfo.command.includes(runtime.bridgePath)
  ) {
    return;
  }

  process.kill(runtime.pid, "SIGTERM");
  try {
    await waitFor({
      describe: `runtime supervisor ${String(runtime.pid)} to exit`,
      predicate: async () => !(await processIsLive(runtime.pid)),
      timeoutMs: exitTimeoutMs,
    });
  } catch {
    const survivingProcess = await readProcess(runtime.pid);
    if (
      survivingProcess !== null &&
      survivingProcess.command.includes(runtime.bridgePath)
    ) {
      process.kill(runtime.pid, "SIGKILL");
    }
  }
}

async function killIsolatedProcesses({ dataDir, userDataDir }) {
  const entries = await readdir("/proc", { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^\d+$/u.test(entry.name)) {
      continue;
    }
    const pid = Number(entry.name);
    if (pid === process.pid) {
      continue;
    }
    const processInfo = await readProcess(pid);
    if (
      processInfo !== null &&
      (processInfo.environment.ROOM_DATA_DIR === dataDir ||
        processInfo.command.includes(`--user-data-dir=${userDataDir}`))
    ) {
      try {
        process.kill(pid, "SIGKILL");
      } catch (error) {
        if (
          typeof error !== "object" ||
          error === null ||
          !("code" in error) ||
          error.code !== "ESRCH"
        ) {
          throw error;
        }
      }
    }
  }
}

// The AppImage's AppRun adds --no-sandbox, which Node mode rejects, so check the extracted binary.
async function assertAppImageBrotli(appImage) {
  const dir = await mkdtemp(join(tmpdir(), "room-appimage-brotli-"));
  try {
    await promisify(execFile)(appImage, ["--appimage-extract"], {
      cwd: dir,
      maxBuffer: 256 * 1024 * 1024,
      timeout: 120_000,
    });
    const root = join(dir, "squashfs-root");
    const binary = (await readdir(root)).find((name) => name.endsWith(".bin"));
    if (!binary) throw new Error("The AppImage has no <name>.bin app binary.");
    await assertPatchedBrotli(join(root, binary));
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
}

async function smokeLinuxAppImageLifecycle() {
  if (process.platform !== "linux") {
    throw new Error("The AppImage lifecycle smoke only runs on Linux.");
  }

  const appImage = await resolveAppImage();
  await assertAppImageBrotli(appImage);
  const smokeRoot = await mkdtemp(
    join(tmpdir(), "room-appimage-lifecycle-smoke-"),
  );
  const dataDir = join(smokeRoot, "data");
  const userDataDir = join(smokeRoot, "user-data");
  const stdout = [];
  const stderr = [];
  let child = null;
  let guiMount = null;
  let runtime = null;

  try {
    const [serverPort, daemonPort] = await allocateNonEphemeralTcpPorts(2);

    const childEnv = {
      ...process.env,
      ROOM_DATA_DIR: dataDir,
      ROOM_DESKTOP_AUTO_UPDATE: "0",
      ROOM_DESKTOP_OPEN_DEVTOOLS: "0",
      ROOM_DESKTOP_VERSION_CHECK: "0",
      ROOM_HOST_DAEMON_PORT: String(daemonPort),
      ROOM_SERVER_URL: `http://127.0.0.1:${serverPort}`,
    };
    delete childEnv.APPIMAGE_EXTRACT_AND_RUN;
    delete childEnv.ROOM_DESKTOP_APP_URL;
    delete childEnv.ROOM_DESKTOP_NODE_EXEC_PATH;
    delete childEnv.ELECTRON_RUN_AS_NODE;

    child = spawn(
      appImage,
      createPackagedAppLaunchArguments({
        platform: process.platform,
        userDataDir,
      }),
      {
        detached: true,
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    if (child.pid === undefined) {
      throw new Error("The AppImage process did not expose a PID");
    }
    child.stdout.on("data", (chunk) => appendOutput(stdout, chunk));
    child.stderr.on("data", (chunk) => appendOutput(stderr, chunk));
    const childClosed = new Promise((resolveClosed) => {
      child.once("close", resolveClosed);
    });

    runtime = await waitFor({
      describe: "the desktop-owned runtime PID file",
      predicate: async () => {
        if (child.exitCode !== null || child.signalCode !== null) {
          await Promise.race([childClosed, sleep(outputFlushTimeoutMs)]);
          throw new Error(
            `AppImage exited before its runtime started: code=${String(
              child.exitCode,
            )} signal=${String(child.signalCode)}.\n${formatProcessOutput({
              stdout,
              stderr,
            })}`,
          );
        }
        return await readOwnedRuntime(userDataDir);
      },
      retryErrors: false,
    });
    await waitFor({
      describe: `bb startup and its host daemon at ${runtime.serverUrl} to settle`,
      predicate: async () => {
        if (child.exitCode !== null || child.signalCode !== null) {
          await Promise.race([childClosed, sleep(outputFlushTimeoutMs)]);
          throw new Error(
            `AppImage exited before bb became ready: code=${String(
              child.exitCode,
            )} signal=${String(child.signalCode)}.\n${formatProcessOutput({
              stdout,
              stderr,
            })}`,
          );
        }
        if (!(await processIsLive(runtime.pid))) {
          throw new Error(
            `The owned runtime exited before bb became ready.\n${formatProcessOutput(
              { stdout, stderr },
            )}`,
          );
        }
        return (
          (await hostDaemonIsReady({
            daemonPort,
            serverUrl: runtime.serverUrl,
          })) && (await pluginStartupIsSettled(runtime.serverUrl))
        );
      },
      retryErrors: false,
    });

    await waitFor({
      describe: "the packaged desktop window to mount the real UI",
      predicate: async () => {
        if (child.exitCode !== null || child.signalCode !== null) {
          await Promise.race([childClosed, sleep(outputFlushTimeoutMs)]);
          throw new Error(
            `AppImage exited before the UI mounted: code=${String(
              child.exitCode,
            )} signal=${String(child.signalCode)}.\n${formatProcessOutput({
              stdout,
              stderr,
            })}`,
          );
        }
        const desktopLog = await readFile(
          join(dataDir, "logs", "desktop.log"),
          "utf8",
        ).catch(() => "");
        const combined = `${desktopLog}\n${stderr.join("")}`;
        if (combined.includes("[desktop] local window rendered error boundary")) {
          throw new Error(
            `Packaged UI rendered AppErrorBoundary during startup.\n${desktopLog}\n${formatProcessOutput({ stdout, stderr })}`,
          );
        }
        if (combined.includes("[desktop] local window failed to load after")) {
          throw new Error(
            `Packaged UI failed to load after retries.\n${desktopLog}\n${formatProcessOutput({ stdout, stderr })}`,
          );
        }
        return combined.includes("[desktop] local window ready");
      },
      retryErrors: false,
    });

    const guiProcess = await readProcess(child.pid);
    const runtimeProcess = await readProcess(runtime.pid);
    if (guiProcess === null || runtimeProcess === null) {
      throw new Error("The GUI or runtime supervisor exited during startup");
    }
    if (guiProcess.processGroupId !== child.pid) {
      throw new Error("The test AppImage GUI is not its process-group leader");
    }
    if (runtimeProcess.processGroupId !== runtime.pid) {
      throw new Error(
        "The owned runtime is not its own process-group leader",
      );
    }
    if (!runtimeProcess.command.includes(runtime.bridgePath)) {
      throw new Error("The runtime PID does not match its ownership marker");
    }

    guiMount = resolveMountFromBridgePath(runtime.bridgePath);
    const runtimeMount = runtimeProcess.environment.APPDIR ?? null;
    if (runtimeMount === null || runtimeMount.length === 0) {
      throw new Error("The runtime supervisor did not inherit APPDIR");
    }
    if (guiMount !== runtimeMount) {
      throw new Error(
        `Expected GUI and owned runtime to share one AppImage mount (${guiMount} !== ${runtimeMount})`,
      );
    }
    if (!runtimeProcess.executablePath.startsWith(`${guiMount}/`)) {
      throw new Error(
        `Expected runtime executable inside shared mount ${guiMount}, got ${runtimeProcess.executablePath}`,
      );
    }
    if (!(await isMounted(guiMount))) {
      throw new Error("Expected the shared AppImage FUSE mount to be active");
    }

    // Simulate an unclean Electron window crash while keeping the AppImage
    // launcher alive: linux-launcher.sh must kill stray Chromium helpers, spare
    // ELECTRON_RUN_AS_NODE=1 backend processes, and hold the shared mount open.
    const guiMountProcesses = (
      await findProcessesExecutingFromMount(guiMount)
    ).filter((proc) => proc.environment.ELECTRON_RUN_AS_NODE !== "1");
    if (guiMountProcesses.length === 0) {
      throw new Error(
        `Expected Electron GUI processes executing from ${guiMount}`,
      );
    }
    for (const proc of guiMountProcesses) {
      try {
        process.kill(proc.pid, "SIGKILL");
      } catch (error) {
        if (
          typeof error !== "object" ||
          error === null ||
          !("code" in error) ||
          error.code !== "ESRCH"
        ) {
          throw error;
        }
      }
    }
    await waitFor({
      describe: `crashed Electron GUI processes in ${guiMount} to exit`,
      predicate: async () =>
        (await findProcessesExecutingFromMount(guiMount)).every(
          (proc) => proc.environment.ELECTRON_RUN_AS_NODE === "1",
        ),
      timeoutMs: exitTimeoutMs,
    });

    if (!(await processIsLive(runtime.pid))) {
      throw new Error("The owned runtime exited when the GUI crashed");
    }
    if (!(await isMounted(guiMount))) {
      throw new Error(
        "The shared AppImage mount disappeared while the owned runtime was live",
      );
    }
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (!(await serverIsHealthy(runtime.serverUrl))) {
        throw new Error("bb became unhealthy after the GUI crashed");
      }
      await sleep(250);
    }

    // Once the surviving backend stops, linux-launcher.sh must exit on its own
    // and let the AppImage unmount cleanly.
    await stopRuntime(runtime);
    runtime = null;
    await waitForChildExit(child, exitTimeoutMs);
    await waitFor({
      describe: `shared AppImage mount ${guiMount} to unmount automatically`,
      predicate: async () => !(await isMounted(guiMount)),
      timeoutMs: exitTimeoutMs,
    });

    console.log(
      `AppImage lifecycle smoke passed: ${appImage}\n` +
        `Shared mount survived GUI crash and unmounted cleanly: ${guiMount}`,
    );
  } finally {
    if (runtime !== null) {
      await stopRuntime(runtime);
    }
    if (
      child !== null &&
      child.pid !== undefined &&
      child.exitCode === null &&
      child.signalCode === null
    ) {
      const guiProcess = await readProcess(child.pid);
      if (guiProcess?.processGroupId === child.pid) {
        process.kill(-child.pid, "SIGKILL");
      } else {
        child.kill("SIGKILL");
      }
      await waitForChildExit(child, exitTimeoutMs);
    }
    await killIsolatedProcesses({ dataDir, userDataDir });
    if (guiMount !== null) {
      await killProcessesExecutingFromMount(guiMount);
      await unmount(guiMount);
    }
    await rm(smokeRoot, { force: true, recursive: true });
  }
}

await smokeLinuxAppImageLifecycle().catch((error) => {
  const message =
    error instanceof Error ? (error.stack ?? error.message) : error;
  console.error(message);
  process.exitCode = 1;
});
