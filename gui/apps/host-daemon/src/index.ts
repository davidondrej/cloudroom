import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readRoomAppServerHeaders } from "@cloudroom/config/app-managed-config";
import { loadHostDaemonStartConfig } from "@cloudroom/config/host-daemon";
import { loadHostDaemonEntrypointConfig } from "@cloudroom/config/host-daemon-entrypoint";
import {
  installSafeProcessDiagnostics,
  installSocketTypeOfServiceGuard,
  installWindowsProgramSearchGuard,
  raiseAutoSelectFamilyAttemptTimeout,
  writeSafeProcessDiagnosticReport,
} from "@cloudroom/process-utils";
import { fillAccountHome } from "./host-platform.js";
import { hasMachineSuspensionMarker } from "./suspension-marker.js";

const currentDir = dirname(fileURLToPath(import.meta.url));

function findBundledBridgeDir(): string | undefined {
  return existsSync(join(currentDir, "room-provider-bridge-worker.mjs"))
    ? currentDir
    : undefined;
}

function resolveDiagnosticsLogsDir(): string {
  return join(loadHostDaemonStartConfig({}).dataDir, "logs");
}

function flushStartupErrorAndExit(logsDir: string, error: unknown): void {
  try {
    writeSafeProcessDiagnosticReport({
      kind: "startupFailure",
      logsDir,
      processName: "host-daemon",
      error,
    });
  } catch {
    // Best-effort diagnostic file write.
  }

  const message =
    error instanceof Error ? (error.stack ?? error.message) : String(error);
  process.stderr.write(`${message}\n`, () => process.exit(1));
}

async function runHostDaemonEntrypoint(): Promise<void> {
  const entrypointConfig = loadHostDaemonEntrypointConfig();
  const startConfig = loadHostDaemonStartConfig({});
  if (await hasMachineSuspensionMarker(startConfig.dataDir)) {
    return;
  }

  const { startHostDaemon } = await import("./start-host-daemon.js");
  const daemon = await startHostDaemon({
    bbExecutableDirectory: entrypointConfig.ROOM_CLI_DIR,
    bridgeBundleDir: entrypointConfig.ROOM_BRIDGE_DIR ?? findBundledBridgeDir(),
    serverHeaders: await readRoomAppServerHeaders(startConfig.dataDir),
    autoUpdate: entrypointConfig.ROOM_HOST_DAEMON_AUTO_UPDATE,
    enrollKey: entrypointConfig.ROOM_HOST_ENROLL_KEY,
    hostId: entrypointConfig.ROOM_HOST_ID,
    hostName: entrypointConfig.ROOM_HOST_NAME,
  });
  await daemon.waitUntilStopped();
}

const mainArg = process.argv[1];
if (typeof mainArg === "string" && fileURLToPath(import.meta.url) === mainArg) {
  installWindowsProgramSearchGuard();
  // Populate HOME from the OS account when launched by a systemd/launchd unit without HOME (#3834).
  fillAccountHome(process.env);
  const logsDir = resolveDiagnosticsLogsDir();
  installSafeProcessDiagnostics({
    logsDir,
    processName: "host-daemon",
  });
  installSocketTypeOfServiceGuard();
  raiseAutoSelectFamilyAttemptTimeout();
  void runHostDaemonEntrypoint().catch((error) => {
    flushStartupErrorAndExit(logsDir, error);
  });
}
