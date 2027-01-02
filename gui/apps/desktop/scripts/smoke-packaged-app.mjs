import { sleep, waitForChildExit } from "./child-process-helpers.mjs";
import { appendOutput, formatProcessOutput } from "./smoke-output.mjs";
import { execFile, spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  createDesktopReleaseConfig,
  resolveDesktopBuildPlatform,
  resolveDesktopReleaseChannel,
} from "./desktop-release-channel.mjs";
import { assertPatchedBrotli, createPackagedAppLaunchArguments } from "./packaged-app-launch.mjs";
import { resolvePackagedAppBinary } from "./packaged-app-paths.mjs";
import { smokePackagedNpm } from "./smoke-packaged-npm.mjs";
import { readCloudroomVersion } from "./cloudroom-version.mjs";
import { withPackagedAppFixture, run } from "./macos-bundle.mjs";

const execFileAsync = promisify(execFile);
const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const desktopPackageRoot = resolve(scriptDirectory, "..");
const releaseDir = join(desktopPackageRoot, "release.noindex");
const releaseChannel = resolveDesktopReleaseChannel(process.env);
const releaseConfig = createDesktopReleaseConfig(releaseChannel);
const startupTimeoutMs = 20_000;
const realUiStartupTimeoutMs = 60_000;
const exitTimeoutMs = 5_000;
const realUiExitTimeoutMs = 15_000;
const outputFlushTimeoutMs = 2_000;
const postReadySettleMs = 300;
function writeJson(response, body) {
  response.writeHead(200, {
    "content-type": "application/json",
  });
  response.end(JSON.stringify(body));
}

function writeHtml(response, html) {
  response.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
  });
  response.end(html);
}

function writeNotFound(response) {
  response.writeHead(404, {
    "content-type": "application/json",
  });
  response.end(JSON.stringify({ message: "not found" }));
}

function createDesktopVersionFeed(platform, version) {
  return {
    schemaVersion: 1,
    // The app rejects a feed whose channel is not its own, so a nightly
    // packaged build must be smoked against a nightly feed.
    channel: releaseChannel,
    platform,
    version,
    releaseDate: new Date(0).toISOString(),
    releaseName: `bb desktop ${version}`,
    releaseNotes: null,
    minimumSystemVersion: null,
    files: [
      {
        url: "https://example.invalid/bb.zip",
        sha512: "smoke",
        size: 0,
      },
    ],
    path: "bb.zip",
    sha512: "smoke",
    stagingPercentage: null,
  };
}

function renderSmokePage(expectedDesktopPlatform, expectedDesktopVersion) {
  return `<!doctype html>
<meta charset="utf-8">
<title>bb packaged desktop smoke</title>
<main>packaged desktop smoke</main>
<script>
(async () => {
  let ok = false;
  let reason = "";
  try {
    if (typeof window.roomDesktop !== "object" || window.roomDesktop === null) {
      reason = "missing window.roomDesktop";
    } else if (typeof window.roomDesktop.getInfo !== "function") {
      reason = "missing window.roomDesktop.getInfo";
    } else {
      const info = await window.roomDesktop.getInfo();
      const expectedPlatform = ${JSON.stringify(expectedDesktopPlatform)};
      const expectedVersion = ${JSON.stringify(expectedDesktopVersion)};
      ok =
        window.roomDesktop.platform === expectedPlatform &&
        window.roomDesktop.version === expectedVersion &&
        info.version === expectedVersion;
      reason = ok ? "" : "unexpected desktop bridge info";
    }
  } catch (error) {
    reason = error instanceof Error ? error.message : String(error);
  }
  const params = new URLSearchParams({
    ok: ok ? "1" : "0",
    reason,
  });
  await fetch("/smoke/preload-ready?" + params.toString(), { method: "POST" });
})();
</script>`;
}

async function readDesktopPackageVersion(appBinary) {
  if (process.platform === "darwin") {
    const { stdout } = await run("/usr/bin/plutil", [
      "-extract",
      "CFBundleShortVersionString",
      "raw",
      "-o",
      "-",
      resolve(dirname(appBinary), "../Info.plist"),
    ]);
    const version = stdout.trim();
    return /^\d+\.0\.0$/.test(version) ? `v${version.split(".")[0]}` : version;
  }
  return readCloudroomVersion({ allowMissing: true });
}

async function startSmokeServer({
  dataDir,
  expectedDesktopPlatform,
  expectedDesktopVersion,
}) {
  let resolvePreloadReady = () => {};
  const preloadReady = new Promise((resolvePromise) => {
    resolvePreloadReady = resolvePromise;
  });
  // The app trusts only replies signed with the key in its data folder, like the real server's (isServerProofValid in
  // @cloudroom/config/caller-proof): HMAC-SHA256 of "<challenge> <local address> <local port>", base64url.
  const proofDir = join(dataDir, "caller-proofs");
  const serverKey = randomBytes(32).toString("hex");
  await mkdir(proofDir, { recursive: true, mode: 0o700 });
  await writeFile(join(proofDir, "server-key"), serverKey, { mode: 0o600 });
  const server = createServer((request, response) => {
    const challenge = request.headers["x-cloudroom-server-challenge"];
    if (typeof challenge === "string") {
      response.setHeader(
        "x-cloudroom-server-proof",
        createHmac("sha256", Buffer.from(serverKey, "hex"))
          .update(`${challenge} ${request.socket.localAddress} ${request.socket.localPort}`)
          .digest("base64url"),
      );
    }
    if (request.url === "/health") {
      writeJson(response, { ok: true });
      return;
    }

    if (request.url === "/api/v1/system/config") {
      writeJson(response, {
        appearance: {
          customCss: null,
          faviconColor: "default",
          themeId: "default",
        },
        customThemes: [],
        dataDir,
        experiments: {
          mobileApp: false,
        },
        featureFlags: {
          placeholder: false,
        },
        generalSettings: {},
        hostDaemonPort: 38887,
        primaryHostPlatform: null,
        voiceTranscriptionEnabled: false,
      });
      return;
    }

    if (request.url === "/desktop-version.json") {
      writeJson(
        response,
        createDesktopVersionFeed(
          expectedDesktopPlatform,
          expectedDesktopVersion,
        ),
      );
      return;
    }

    if (request.url === "/" || request.url === "/index.html") {
      writeHtml(
        response,
        renderSmokePage(expectedDesktopPlatform, expectedDesktopVersion),
      );
      return;
    }

    if (request.url?.startsWith("/smoke/preload-ready") === true) {
      const url = new URL(request.url, "http://127.0.0.1");
      resolvePreloadReady({
        ok: url.searchParams.get("ok") === "1",
        reason: url.searchParams.get("reason") ?? "",
      });
      response.writeHead(204);
      response.end();
      return;
    }

    writeNotFound(response);
  });

  await new Promise((resolvePromise) => {
    server.listen(0, "127.0.0.1", resolvePromise);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Expected desktop smoke server to listen on a TCP port");
  }

  return {
    close: async () => {
      await new Promise((resolvePromise, rejectPromise) => {
        server.close((error) => {
          if (error) {
            rejectPromise(error);
            return;
          }
          resolvePromise();
        });
      });
    },
    port: address.port,
    preloadReady,
  };
}

async function waitForOutputFlush(child) {
  await Promise.race([
    new Promise((resolveClosed) => {
      child.once("close", resolveClosed);
    }),
    sleep(outputFlushTimeoutMs),
  ]);
}

async function waitForPreloadReady({ child, preloadReady, stdout, stderr }) {
  return await new Promise((resolvePromise, rejectPromise) => {
    let exited = false;
    const timeout = setTimeout(() => {
      cleanup();
      rejectPromise(
        new Error(
          `Timed out waiting for the packaged Electron app to report ready.\n${formatProcessOutput(
            { stdout, stderr },
          )}`,
        ),
      );
    }, startupTimeoutMs);

    const handleExit = (code, signal) => {
      exited = true;
      cleanup();
      void waitForOutputFlush(child).then(() => {
        rejectPromise(
          new Error(
            `Packaged Electron app exited before startup completed: code=${String(
              code,
            )} signal=${String(signal)}.\n${formatProcessOutput({
              stdout,
              stderr,
            })}`,
          ),
        );
      });
    };
    const handleError = (error) => {
      cleanup();
      rejectPromise(
        new Error(
          `Could not launch packaged Electron app: ${
            error instanceof Error ? error.message : String(error)
          }.\n${formatProcessOutput({ stdout, stderr })}`,
        ),
      );
    };

    const cleanup = () => {
      clearTimeout(timeout);
      child.off("exit", handleExit);
      child.off("error", handleError);
    };

    child.once("exit", handleExit);
    child.once("error", handleError);
    preloadReady.then(
      (result) => {
        if (exited) return;
        cleanup();
        resolvePromise(result);
      },
      (error) => {
        if (exited) return;
        cleanup();
        rejectPromise(error);
      },
    );
  });
}

async function stopPackagedApp(child, gracefulTimeoutMs = exitTimeoutMs) {
  if (await waitForChildExit(child, 0)) {
    return;
  }

  child.kill("SIGTERM");
  if (await waitForChildExit(child, gracefulTimeoutMs)) {
    return;
  }

  child.kill("SIGKILL");
  if (!(await waitForChildExit(child, exitTimeoutMs))) {
    throw new Error("Packaged app did not stop; preserving its test bundle.");
  }
}

async function allocateFreeLoopbackPorts(count) {
  const servers = [];
  try {
    for (let index = 0; index < count; index += 1) {
      const server = createTcpServer();
      await new Promise((resolvePromise, rejectPromise) => {
        server.once("error", rejectPromise);
        server.listen(0, "127.0.0.1", resolvePromise);
      });
      servers.push(server);
    }
    return servers.map((server) => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        throw new Error("Could not allocate a free loopback TCP port");
      }
      return address.port;
    });
  } finally {
    await Promise.all(
      servers.map(
        (server) =>
          new Promise((resolvePromise, rejectPromise) => {
            server.close((error) => {
              if (error) rejectPromise(error);
              else resolvePromise();
            });
          }),
      ),
    );
  }
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return typeof error === "object" && error !== null && error.code === "EPERM";
  }
}

async function stopOwnedRuntimeIfRunning(userDataDir) {
  let pid = null;
  try {
    const raw = await readFile(join(userDataDir, "owned-runtime.json"), "utf8");
    const parsed = JSON.parse(raw);
    if (typeof parsed?.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      pid = parsed.pid;
    }
  } catch {
    return;
  }
  if (pid === null || !isProcessAlive(pid)) return;
  if (process.platform === "win32") {
    await execFileAsync("taskkill", ["/PID", String(pid), "/T", "/F"]).catch(() => {});
    return;
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {}
  const deadline = Date.now() + exitTimeoutMs;
  while (Date.now() < deadline && isProcessAlive(pid)) {
    await sleep(100);
  }
  if (isProcessAlive(pid)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
    const killDeadline = Date.now() + exitTimeoutMs;
    while (Date.now() < killDeadline && isProcessAlive(pid)) {
      await sleep(100);
    }
  }
}

async function readDesktopLogSince(desktopLogPath, startOffset) {
  try {
    const buffer = await readFile(desktopLogPath);
    if (buffer.length <= startOffset) return "";
    return buffer.subarray(startOffset).toString("utf8");
  } catch {
    return "";
  }
}

async function runRealUiSmokeLaunch({
  appBinary,
  dataDir,
  launchIndex,
  smokeRoot,
  userDataDir,
}) {
  const [serverPort, daemonPort] = await allocateFreeLoopbackPorts(2);
  const serverUrl = `http://127.0.0.1:${serverPort}`;
  const desktopLogPath = join(dataDir, "logs", "desktop.log");
  const logStartOffset = await stat(desktopLogPath).then(
    (info) => info.size,
    () => 0,
  );
  const stdout = [];
  const stderr = [];
  const childEnv = {
    ...process.env,
    ROOM_DATA_DIR: dataDir,
    ROOM_DESKTOP_AUTO_UPDATE: "0",
    ROOM_DESKTOP_OPEN_DEVTOOLS: "0",
    ROOM_DESKTOP_VERSION_CHECK: "0",
    ROOM_HOST_DAEMON_PORT: String(daemonPort),
    ROOM_SERVER_URL: serverUrl,
    ROOM_TELEMETRY: "false",
  };
  delete childEnv.ROOM_DESKTOP_APP_URL;
  delete childEnv.ROOM_DESKTOP_NODE_EXEC_PATH;
  delete childEnv.ELECTRON_RUN_AS_NODE;

  const child = spawn(
    appBinary,
    createPackagedAppLaunchArguments({
      platform: process.platform,
      userDataDir,
    }),
    { env: childEnv },
  );
  child.stdout.on("data", (chunk) => appendOutput(stdout, chunk));
  child.stderr.on("data", (chunk) => appendOutput(stderr, chunk));

  try {
    const deadline = Date.now() + realUiStartupTimeoutMs;
    let ready = false;
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) {
        await waitForOutputFlush(child);
        const logText = await readDesktopLogSince(desktopLogPath, logStartOffset);
        throw new Error(
          `Packaged app exited during real-UI launch #${launchIndex}: code=${String(
            child.exitCode,
          )} signal=${String(child.signalCode)}.\n${logText}\n${formatProcessOutput({
            stdout,
            stderr,
          })}`,
        );
      }
      const logText = await readDesktopLogSince(desktopLogPath, logStartOffset);
      const combined = `${logText}\n${stderr.join("")}`;
      if (combined.includes("[desktop] local window rendered error boundary")) {
        throw new Error(
          `Packaged UI rendered AppErrorBoundary on launch #${launchIndex}.\n${logText}\n${formatProcessOutput({
            stdout,
            stderr,
          })}`,
        );
      }
      if (combined.includes("[desktop] local window failed to load after")) {
        throw new Error(
          `Packaged UI failed to load after retries on launch #${launchIndex}.\n${logText}\n${formatProcessOutput({
            stdout,
            stderr,
          })}`,
        );
      }
      if (combined.includes("[desktop] local window ready")) {
        ready = true;
        break;
      }
      await sleep(150);
    }
    if (!ready) {
      const logText = await readDesktopLogSince(desktopLogPath, logStartOffset);
      throw new Error(
        `Timed out waiting for packaged real UI to mount on launch #${launchIndex}.\n${logText}\n${formatProcessOutput({
          stdout,
          stderr,
        })}`,
      );
    }
    const health = await fetch(`${serverUrl}/health`, {
      signal: AbortSignal.timeout(5_000),
    });
    if (!health.ok) {
      throw new Error(
        `Packaged backend health check returned HTTP ${health.status} on launch #${launchIndex}`,
      );
    }
    await sleep(postReadySettleMs);
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        `Packaged app exited right after real-UI mount on launch #${launchIndex}: code=${String(
          child.exitCode,
        )} signal=${String(child.signalCode)}`,
      );
    }
  } finally {
    const logText = await readDesktopLogSince(desktopLogPath, logStartOffset);
    await writeFile(
      join(smokeRoot, `real-ui-launch-${launchIndex}.log`),
      `${logText}\n${formatProcessOutput({ stdout, stderr })}`,
    );
    try {
      await stopPackagedApp(child, realUiExitTimeoutMs);
    } finally {
      await stopOwnedRuntimeIfRunning(userDataDir);
    }
  }
}

async function runRealUiSmoke(appBinary, smokeRoot) {
  const dataDir = join(smokeRoot, "real-data");
  const userDataDir = join(smokeRoot, "real-user-data");
  // On macOS run two launches against the same profile: launch 1 tests cold post-update
  // cache clearing, launch 2 tests a warm restart against an existing database.
  const launches = process.platform === "darwin" ? 2 : 1;
  for (let launchIndex = 1; launchIndex <= launches; launchIndex += 1) {
    await runRealUiSmokeLaunch({
      appBinary,
      dataDir,
      launchIndex,
      smokeRoot,
      userDataDir,
    });
  }
}

async function smokePackagedApp() {
  const appBinary = await resolvePackagedAppBinary({
    executableName: releaseConfig.linuxExecutableName,
    platform: process.platform,
    productName: releaseConfig.applicationName,
    releaseDir,
  });
  await withPackagedAppFixture(appBinary, runPackagedSmoke);
}

async function runPackagedSmoke(appBinary, smokeRoot) {
  await assertPatchedBrotli(appBinary);
  const desktopVersion = await readDesktopPackageVersion(appBinary);
  const desktopPlatform = resolveDesktopBuildPlatform(process.platform);
  await smokePackagedNpm(appBinary);
  const dataDir = join(smokeRoot, "data");
  const userDataDir = join(smokeRoot, "user-data");
  const smokeServer = await startSmokeServer({
    dataDir,
    expectedDesktopPlatform: desktopPlatform,
    expectedDesktopVersion: desktopVersion,
  });
  const serverUrl = `http://127.0.0.1:${smokeServer.port}`;
  const stdout = [];
  const stderr = [];
  const childEnv = {
    ...process.env,
    ROOM_DATA_DIR: dataDir,
    // The smoke server answers the bb probe, so a packaged build treats it as a
    // foreign bb and asks before attaching. No one is here to click, so opt out
    // and keep exercising the real attach path.
    ROOM_DESKTOP_ATTACH_WITHOUT_PROMPT: "1",
    ROOM_DESKTOP_OPEN_DEVTOOLS: "0",
    ROOM_DESKTOP_VERSION_FEED_URL: `${serverUrl}/desktop-version.json`,
    ROOM_SERVER_URL: serverUrl,
  };
  delete childEnv.ROOM_DESKTOP_APP_URL;
  delete childEnv.ROOM_DESKTOP_NODE_EXEC_PATH;
  delete childEnv.ELECTRON_RUN_AS_NODE;

  const child = spawn(
    appBinary,
    createPackagedAppLaunchArguments({
      platform: process.platform,
      userDataDir,
    }),
    {
      env: childEnv,
    },
  );
  child.stdout.on("data", (chunk) => {
    appendOutput(stdout, chunk);
  });
  child.stderr.on("data", (chunk) => {
    appendOutput(stderr, chunk);
  });

  try {
    const preloadReady = await waitForPreloadReady({
      child,
      preloadReady: smokeServer.preloadReady,
      stdout,
      stderr,
    });
    if (!preloadReady.ok) {
      throw new Error(
        `Packaged desktop preload bridge did not become ready: ${preloadReady.reason}`,
      );
    }

    await sleep(postReadySettleMs);
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        `Packaged Electron app exited after startup: code=${String(
          child.exitCode,
        )} signal=${String(child.signalCode)}.\n${formatProcessOutput({
          stdout,
          stderr,
        })}`,
      );
    }

    console.log(`Packaged desktop smoke passed: ${appBinary}`);
  } finally {
    await writeFile(
      join(smokeRoot, "electron.log"),
      formatProcessOutput({ stdout, stderr }),
    );
    try {
      await stopPackagedApp(child);
    } finally {
      await smokeServer.close();
      console.log(`Smoke logs: ${smokeRoot}`);
    }
  }

  await runRealUiSmoke(appBinary, smokeRoot);
  console.log(`Packaged desktop real-UI smoke passed: ${appBinary}`);
}

await smokePackagedApp().catch((error) => {
  const message =
    error instanceof Error ? (error.stack ?? error.message) : error;
  console.error(message);
  process.exitCode = 1;
});
