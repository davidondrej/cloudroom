import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readRoomAppServerHeaders } from "@cloudroom/config/app-managed-config";
import { loadHostDaemonStartConfig } from "@cloudroom/config/host-daemon";
import { loadHostDaemonEntrypointConfig } from "@cloudroom/config/host-daemon-entrypoint";
import {
  installSafeProcessDiagnostics,
  installSocketTypeOfServiceGuard,
  raiseAutoSelectFamilyAttemptTimeout,
  installWindowsProgramSearchGuard,
  writeSafeProcessDiagnosticReport,
} from "@cloudroom/process-utils";
import { fillAccountHome } from "./host-platform.js";
import { hasMachineSuspensionMarker } from "./suspension-marker.js";

interface ReportStartupFailureArgs {
  diagnosticsLogsDir: string;
  error: unknown;
}

type MainFailureHandler = (error: unknown) => void;

const entrypointDir = dirname(fileURLToPath(import.meta.url));

function resolveEntrypointBridgeBundleDir(): string | undefined {
  return existsSync(join(entrypointDir, "room-provider-bridge-worker.mjs"))
    ? entrypointDir
    : undefined;
}

function resolveDiagnosticsLogsDir(): string {
  const hostDaemonStartConfig = loadHostDaemonStartConfig({});

  return join(hostDaemonStartConfig.dataDir, "logs");
}

function reportStartupFailure(args: ReportStartupFailureArgs): void {
  try {
    writeSafeProcessDiagnosticReport({
      kind: "startupFailure",
      logsDir: args.diagnosticsLogsDir,
      processName: "host-daemon",
      error: args.error,
    });
  } catch {}

  const message =
    args.error instanceof Error
      ? (args.error.stack ?? args.error.message)
      : String(args.error);
  process.stderr.write(`${message}\n`, () => process.exit(1));
}

async function runHostDaemonEntrypoint(): Promise<void> {
  const hostDaemonEntrypointConfig = loadHostDaemonEntrypointConfig();
  const hostDaemonStartConfig = loadHostDaemonStartConfig({});
  if (await hasMachineSuspensionMarker(hostDaemonStartConfig.dataDir)) {
    return;
  }
  const hostDaemonModule = await import("./start-host-daemon.js");
  const daemon = await hostDaemonModule.startHostDaemon({
    bbExecutableDirectory: hostDaemonEntrypointConfig.ROOM_CLI_DIR,
    bridgeBundleDir:
      hostDaemonEntrypointConfig.ROOM_BRIDGE_DIR ??
      resolveEntrypointBridgeBundleDir(),
    serverHeaders: await readRoomAppServerHeaders(hostDaemonStartConfig.dataDir),
    autoUpdate: hostDaemonEntrypointConfig.ROOM_HOST_DAEMON_AUTO_UPDATE,
    enrollKey: hostDaemonEntrypointConfig.ROOM_HOST_ENROLL_KEY,
    hostId: hostDaemonEntrypointConfig.ROOM_HOST_ID,
    hostName: hostDaemonEntrypointConfig.ROOM_HOST_NAME,
  });
  await daemon.waitUntilStopped();
}

const entrypointPath = process.argv[1];
const isMainModule =
  typeof entrypointPath === "string" &&
  fileURLToPath(import.meta.url) === entrypointPath;

if (isMainModule) {
  installWindowsProgramSearchGuard();
  // Providers and every child inherit it, also on machines installed before the
  // unit set HOME (#3834).
  fillAccountHome(process.env);
  const diagnosticsLogsDir = resolveDiagnosticsLogsDir();
  installSafeProcessDiagnostics({
    logsDir: diagnosticsLogsDir,
    processName: "host-daemon",
  });
  installSocketTypeOfServiceGuard();
  raiseAutoSelectFamilyAttemptTimeout();
  const handleMainFailure: MainFailureHandler = (error) => {
    reportStartupFailure({ diagnosticsLogsDir, error });
  };
  void runHostDaemonEntrypoint().catch(handleMainFailure);
}
