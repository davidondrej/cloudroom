import { realpath as resolveLinks, rmSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { createPluginProcessTempDir } from "@cloudroom/process-utils";
import { readBoundedLines } from "./bridge-kit/bounded-line-reader.js";
import {
  type BridgeRecorder,
  createRecordingLineSplitter,
  getBridgeRecorder,
} from "./bridge-kit/bridge-recorder.js";
import {
  PROVIDER_BRIDGE_EXPORT_NAME,
  parseProviderBridgeEntry,
  type ProviderBridgeEntry,
} from "./bridge-kit/provider-bridge-entry.js";

const TEMP_DIR_PREFIX = "bb-provider-bridge";

interface BootstrapArgs {
  bridgeModulePath: string;
  pluginId: string;
  dataDir: string;
  runtimeTempDir: string | undefined;
}

function exitWithError(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function parseBootstrapArgs(argv: readonly string[]): BootstrapArgs {
  const [bridgeModulePath, pluginId, dataDir, runtimeTempDir] = argv.slice(2);
  if (
    !bridgeModulePath ||
    !isAbsolute(bridgeModulePath) ||
    !pluginId ||
    !dataDir ||
    !isAbsolute(dataDir)
  ) {
    exitWithError(
      "provider bridge bootstrap usage: <bridgeModulePath> <pluginId> <pluginDataDir> [<tempDir>] (absolute paths)",
    );
  }
  return { bridgeModulePath, pluginId, dataDir, runtimeTempDir };
}

/**
 * Adopt the runtime-provided temp dir only when it lives directly inside this
 * plugin's own `.cloudroom-tmp` directory with our prefix. On Windows, stopping
 * the bridge via TerminateProcess bypasses JS cleanup handlers (#1578), so the
 * runtime creates and later removes the folder after the process tree exits;
 * since this process also removes the folder on normal exit, we must never
 * adopt an arbitrary path.
 */
async function resolveWorkerTempDir(
  dataDir: string,
  runtimeTempDir: string | undefined,
): Promise<string> {
  if (runtimeTempDir !== undefined && isAbsolute(runtimeTempDir)) {
    const candidate = resolve(runtimeTempDir);
    // Match createPluginProcessTempDir when Windows rejects the native directory lookup.
    const realDataDir = await realpath(dataDir).catch((error: NodeJS.ErrnoException) => {
      if (process.platform === "win32" && error.code === "EISDIR")
        return promisify(resolveLinks)(dataDir);
      throw error;
    });
    const expectedParent = join(realDataDir, ".cloudroom-tmp");
    if (
      basename(candidate).startsWith(`${TEMP_DIR_PREFIX}-`) &&
      dirname(candidate) === expectedParent
    ) {
      return candidate;
    }
  }
  return createPluginProcessTempDir({
    prefix: TEMP_DIR_PREFIX,
    dataDir,
  });
}

function attachOutboundRecording(recorder: BridgeRecorder): void {
  const rawWrite = process.stdout.write.bind(process.stdout);
  const splitter = createRecordingLineSplitter((line) =>
    recorder.recordRuntimeLine("bridge→runtime", line),
  );
  process.stdout.write = ((
    chunk: string | Uint8Array,
    ...rest: unknown[]
  ): boolean => {
    splitter.push(chunk);
    return (rawWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stdout.write;
  process.once("exit", () => recorder.close());
}

async function loadBridgeEntry(
  bridgeModulePath: string,
  pluginId: string,
  cleanup: () => void,
): Promise<ProviderBridgeEntry> {
  try {
    const loaded: unknown = await import(pathToFileURL(bridgeModulePath).href);
    const candidate =
      typeof loaded === "object" && loaded !== null
        ? Reflect.get(loaded, PROVIDER_BRIDGE_EXPORT_NAME)
        : undefined;
    const result = parseProviderBridgeEntry(candidate);
    if (result.entry === null) {
      exitWithError(
        `plugin "${pluginId}" cannot run as a provider bridge: its host artifact ${result.problem} (${bridgeModulePath})`,
      );
    }
    return result.entry;
  } catch (err) {
    cleanup();
    const detail = err instanceof Error ? err.message : String(err);
    exitWithError(
      `plugin "${pluginId}" failed to load its provider bridge: ${detail}`,
    );
  }
}

const config = parseBootstrapArgs(process.argv);
const tempDir = await resolveWorkerTempDir(
  config.dataDir,
  config.runtimeTempDir,
);

// Invoked both on stdin EOF and on process "exit" because async teardown may
// still write files into tempDir after stdin closes.
const cleanupTempDir = (): void => {
  try {
    rmSync(tempDir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup during shutdown.
  }
};
process.once("exit", cleanupTempDir);

const recorder = getBridgeRecorder();
if (recorder !== null) {
  attachOutboundRecording(recorder);
}

const entry = await loadBridgeEntry(
  config.bridgeModulePath,
  config.pluginId,
  cleanupTempDir,
);

entry.start?.({
  pluginId: config.pluginId,
  dataDir: config.dataDir,
  tempDir,
});

if (entry.onSigterm) {
  process.once("SIGTERM", entry.onSigterm);
} else {
  // The runtime terminates bridges with SIGTERM, which bypasses Node's "exit"
  // event. Because tempDir sits inside the plugin data directory (not OS /tmp),
  // clean it up explicitly before re-raising SIGTERM to preserve signal exit.
  process.once("SIGTERM", () => {
    cleanupTempDir();
    process.kill(process.pid, "SIGTERM");
  });
}

if (entry.onSigint) {
  process.once("SIGINT", entry.onSigint);
}

readBoundedLines({
  input: process.stdin,
  onLine:
    recorder === null
      ? entry.handleLine
      : (line) => {
          recorder.recordRuntimeLine("runtime→bridge", line);
          entry.handleLine(line);
        },
  onOverflow: (bytes) => {
    process.stderr.write(
      `Discarded an oversized JSON-RPC line from the runtime (${bytes} bytes).\n`,
    );
  },
  onClose: () => {
    cleanupTempDir();
    entry.onClose?.();
  },
});
