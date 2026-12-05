import { createCallerProofFetch } from "@cloudroom/config/caller-proof";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { loadHostDaemonStartConfig } from "@cloudroom/config/host-daemon";
import {
  createHostWatcher,
  createSubprocessParcelWatcherBackend,
  setParcelWatcherBackend,
} from "@cloudroom/host-watcher";
import { createLogger } from "@cloudroom/logger";
import { createHostDaemonApp } from "./app.js";
import { createBrowserHarnessShimInstaller } from "./browser-harness.js";
import {
  readHostAuthState,
  resolveServerUrl,
  writeHostAuthState,
} from "./auth-state.js";
import type { HostDaemon } from "./daemon.js";
import { enrollDaemonHost } from "./enroll.js";
import { assertSecureServerUrl } from "./server-client.js";
import { loadHostIdentity, persistHostId } from "./identity.js";
import { acquireDaemonLock } from "./lock.js";
import { resolveHostDaemonLocalApiConfig } from "./local-api-config.js";
import {
  createOldGitNotice,
  createUserShellEnvResolver,
  prepareRuntimeShellEnv,
  providerEnvFromUserShell,
  resolvePowerShellExecutionPolicyDefault,
  resolveRoomExecutablePathInDirectory,
  resolveLocalRoomExecutablePath,
} from "./runtime-shell-env.js";
import type { HostDaemonLogger } from "./logger.js";
import {
  startMachineAuthProxy,
  type MachineAuthProxy,
} from "./machine-auth-proxy.js";

interface StartHostDaemonOptions {
  enrollKey?: string;
  hostId?: string;
  hostName?: string;
  bbExecutableDirectory?: string;
  bridgeBundleDir?: string;
  serverHeaders?: Record<string, string>;
  autoUpdate?: boolean;
}

export async function startHostDaemon(
  options: StartHostDaemonOptions = {},
): Promise<HostDaemon> {
  const resolvedConfig = loadHostDaemonStartConfig({});
  const dataDir = resolvedConfig.dataDir;
  const hostDaemonConfig = resolvedConfig.connectionConfig;
  let lockDiagnosticsLogger: HostDaemonLogger | null = null;
  let handleDaemonLockLost: () => void = () => process.exit(1);
  const releaseLock = await acquireDaemonLock(dataDir, {
    logger: {
      warn: (fields, message) => {
        if (lockDiagnosticsLogger) {
          lockDiagnosticsLogger.warn(fields, message);
        } else {
          console.warn(message, fields);
        }
      },
      error: (fields, message) => {
        if (lockDiagnosticsLogger) {
          lockDiagnosticsLogger.error(fields, message);
        } else {
          console.error(message, fields);
        }
      },
    },
    onLockLost: () => handleDaemonLockLost(),
  });

  let app: Awaited<ReturnType<typeof createHostDaemonApp>> | undefined;
  let machineAuthProxy: MachineAuthProxy | undefined;
  try {
    const persistedAuth = await readHostAuthState(dataDir);
    const identity = await loadHostIdentity({
      dataDir,
      providedHostId: options.hostId,
      providedHostName: options.hostName,
    });
    const instanceId = randomUUID();
    // A redirect could carry the key or session bodies to another origin or to plain HTTP (#2194).
    const serverFetch = createCallerProofFetch((input, init) =>
      fetch(input, { ...init, redirect: "error" }),
    );
    const serverUrl = resolveServerUrl({
      providedServerUrl: hostDaemonConfig.ROOM_SERVER_URL,
    });
    if (!serverUrl) {
      throw new Error("Host daemon server URL is required");
    }
    assertSecureServerUrl(serverUrl);

    if (persistedAuth && persistedAuth.hostId !== identity.hostId) {
      throw new Error(
        `Resolved host ID ${identity.hostId} does not match persisted auth state ${persistedAuth.hostId}`,
      );
    }

    const hostKey =
      persistedAuth?.hostKey ??
      (
        await enrollDaemonHost({
          fetchFn: serverFetch,
          hostId: identity.hostId,
          hostName: identity.hostName,
          serverUrl,
          serverHeaders: options.serverHeaders,
          token:
            options.enrollKey ??
            (() => {
              throw new Error(
                `Missing host bootstrap material. Provide ROOM_HOST_ENROLL_KEY or populate ${dataDir}/auth.json first.`,
              );
            })(),
        })
      ).hostKey;

    if (!persistedAuth) {
      await persistHostId({ dataDir, hostId: identity.hostId });
      await writeHostAuthState(dataDir, {
        hostId: identity.hostId,
        hostKey,
      });
    }

    const localApiConfig = resolveHostDaemonLocalApiConfig({
      hostDaemonPort: hostDaemonConfig.ROOM_HOST_DAEMON_PORT,
    });
    const roomExecutablePath =
      options.bbExecutableDirectory !== undefined
        ? resolveRoomExecutablePathInDirectory(options.bbExecutableDirectory)
        : await resolveLocalRoomExecutablePath();
    const roomExecutableDirectory = dirname(roomExecutablePath);
    const logger = createLogger({
      component: "host-daemon",
      base: { serverUrl },
      dataDir,
    });
    lockDiagnosticsLogger = logger;
    if (options.serverHeaders !== undefined) {
      machineAuthProxy = await startMachineAuthProxy({
        dataDir,
        serverHeaders: options.serverHeaders,
        serverUrl,
      });
    }
    setParcelWatcherBackend(
      createSubprocessParcelWatcherBackend({
        log: (level, message, fields) => {
          if (level === "error") {
            logger.error(fields ?? {}, message);
          } else if (level === "warn") {
            logger.warn(fields ?? {}, message);
          } else {
            logger.info(fields ?? {}, message);
          }
        },
      }),
    );
    const hostWatcher = createHostWatcher({ dataDir });
    const installShim = createBrowserHarnessShimInstaller(dataDir, (error) =>
      logger.warn({ error }, "Could not write the browser-harness shim"),
    );
    const resolveUserShellEnv = createUserShellEnvResolver();
    const oldGitNotice = createOldGitNotice();
    let powershellExecutionPolicy: string | null = null;
    void resolvePowerShellExecutionPolicyDefault().then(
      (policy) => {
        powershellExecutionPolicy = policy;
      },
      () => undefined,
    );
    let providerUserEnv: Record<string, string> = {};
    const resolveRuntimeShellEnv = async () => {
      const userShellEnv = await resolveUserShellEnv();
      if (userShellEnv !== null) {
        providerUserEnv = providerEnvFromUserShell(userShellEnv);
      }
      void oldGitNotice.check(userShellEnv?.PATH);
      const deepapiDir = join(homedir(), ".deepapi");
      const basePath = userShellEnv?.PATH ?? process.env.PATH ?? "";
      const inheritedPath = basePath.split(delimiter).includes(deepapiDir)
        ? basePath
        : basePath
          ? `${basePath}${delimiter}${deepapiDir}`
          : deepapiDir;
      return prepareRuntimeShellEnv({
        bbExecutableDirectory: roomExecutableDirectory,
        bbExecutablePath: roomExecutablePath,
        dataDir,
        hostDaemonPort: localApiConfig.port,
        inheritedPath,
        powershellExecutionPolicy,
        serverUrl: machineAuthProxy?.serverUrl ?? serverUrl,
        toolsDirectory: await installShim(),
      });
    };
    const runtimeShellEnv = await resolveRuntimeShellEnv();
    const runtimeShellEnvResolvedAtMs = Date.now();
    app = await createHostDaemonApp({
      dataDir,
      fetchFn: serverFetch,
      serverUrl,
      hostKey,
      serverHeaders: options.serverHeaders,
      autoUpdate: options.autoUpdate,
      bridgeBundleDir: options.bridgeBundleDir,
      hostId: identity.hostId,
      hostName: identity.hostName,
      instanceId,
      appUrl:
        hostDaemonConfig.ROOM_APP_URL === ""
          ? undefined
          : hostDaemonConfig.ROOM_APP_URL,
      devAppPort: hostDaemonConfig.ROOM_DEV_APP_PORT,
      logger,
      releaseLock,
      localApiConfig,
      runtimeShellEnv,
      runtimeShellEnvResolvedAtMs,
      resolveRuntimeShellEnv,
      providerUserEnv: () => providerUserEnv,
      sessionWarning: oldGitNotice.sessionWarning,
      hostWatcher,
      closeMachineAuthProxy: machineAuthProxy?.close,
      exitProcess: (code) => process.exit(code),
    });
    const startedApp = app;
    handleDaemonLockLost = () => {
      void startedApp.daemon
        .shutdown("daemon-lock-lost", 1)
        .catch(() => process.exit(1));
    };
    await app.daemon.start();
    return app.daemon;
  } catch (error) {
    if (!app) {
      await machineAuthProxy?.close().catch(() => undefined);
      await releaseLock().catch(() => undefined);
    }
    throw error;
  }
}
