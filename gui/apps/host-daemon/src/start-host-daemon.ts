import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import {
  createCallerProofFetch,
  isLocalCallerProofTarget,
} from "@cloudroom/config/caller-proof";
import {
  loadHostDaemonStartConfig,
  takeServerSharesDataDir,
} from "@cloudroom/config/host-daemon";
import {
  createHostWatcher,
  createSubprocessParcelWatcherBackend,
  setParcelWatcherBackend,
} from "@cloudroom/host-watcher";
import { createLogger } from "@cloudroom/logger";
import { createHostDaemonApp } from "./app.js";
import {
  readHostAuthState,
  resolveServerUrl,
  writeHostAuthState,
} from "./auth-state.js";
import { createBrowserHarnessShimInstaller } from "./browser-harness.js";
import type { HostDaemon } from "./daemon.js";
import { enrollDaemonHost } from "./enroll.js";
import { loadHostIdentity, persistHostId } from "./identity.js";
import { resolveHostDaemonLocalApiConfig } from "./local-api-config.js";
import { acquireDaemonLock } from "./lock.js";
import type { HostDaemonLogger } from "./logger.js";
import {
  startMachineAuthProxy,
  type MachineAuthProxy,
} from "./machine-auth-proxy.js";
import {
  createOldGitNotice,
  createUserShellEnvResolver,
  prepareRuntimeShellEnv,
  providerEnvFromUserShell,
  resolveLocalRoomExecutablePath,
  resolvePowerShellExecutionPolicyDefault,
  resolveRoomExecutablePathInDirectory,
} from "./runtime-shell-env.js";
import {
  assertSecureServerUrl,
  createServerProofGate,
  type FetchFn,
} from "./server-client.js";

type StartHostDaemonOptions = {
  autoUpdate?: boolean;
  bbExecutableDirectory?: string;
  bridgeBundleDir?: string;
  enrollKey?: string;
  hostId?: string;
  hostName?: string;
  serverHeaders?: Record<string, string>;
};

class RuntimeShellEnvBuilder {
  private readonly installBrowserShim: () => Promise<string | undefined>;
  private readonly loadUserShellEnv = createUserShellEnvResolver();
  private readonly deepapiBinDir = join(homedir(), ".deepapi");
  private readonly roomBinDir: string;
  private psExecutionPolicy: string | null = null;
  private providerEnv: Record<string, string> = {};
  readonly gitNotice = createOldGitNotice();

  constructor(
    private readonly cfg: {
      readonly dataDir: string;
      readonly effectiveServerUrl: string;
      readonly hostDaemonPort: number;
      readonly logger: HostDaemonLogger;
      readonly roomExecutablePath: string;
    },
  ) {
    this.roomBinDir = dirname(cfg.roomExecutablePath);
    this.installBrowserShim = createBrowserHarnessShimInstaller(
      cfg.dataDir,
      (error) =>
        cfg.logger.warn({ error }, "Could not write the browser-harness shim"),
    );
    void resolvePowerShellExecutionPolicyDefault().then(
      (policy) => {
        this.psExecutionPolicy = policy;
      },
      () => undefined,
    );
  }

  getProviderUserEnv(): Record<string, string> {
    return this.providerEnv;
  }

  async resolve(): Promise<Record<string, string>> {
    const shell = await this.loadUserShellEnv();
    if (shell !== null) {
      this.providerEnv = providerEnvFromUserShell(shell);
    }
    void this.gitNotice.check(shell?.PATH);

    const rawPath = shell?.PATH ?? process.env.PATH ?? "";
    const inheritedPath = rawPath.split(delimiter).includes(this.deepapiBinDir)
      ? rawPath
      : rawPath
        ? `${rawPath}${delimiter}${this.deepapiBinDir}`
        : this.deepapiBinDir;

    return prepareRuntimeShellEnv({
      bbExecutableDirectory: this.roomBinDir,
      bbExecutablePath: this.cfg.roomExecutablePath,
      dataDir: this.cfg.dataDir,
      hostDaemonPort: this.cfg.hostDaemonPort,
      inheritedPath,
      powershellExecutionPolicy: this.psExecutionPolicy,
      serverUrl: this.cfg.effectiveServerUrl,
      toolsDirectory: await this.installBrowserShim(),
    });
  }
}

async function ensureHostCredentials(args: {
  readonly dataDir: string;
  readonly enrollKey?: string;
  readonly hostId: string;
  readonly hostName: string;
  readonly serverFetch: FetchFn;
  readonly serverHeaders?: Record<string, string>;
  readonly serverUrl: string;
}): Promise<string> {
  const persisted = await readHostAuthState(args.dataDir);
  if (persisted !== null) {
    if (persisted.hostId !== args.hostId) {
      throw new Error(
        `Resolved host ID ${args.hostId} does not match persisted auth state ${persisted.hostId}`,
      );
    }
    return persisted.hostKey;
  }

  if (args.enrollKey === undefined) {
    throw new Error(
      `Missing host bootstrap material. Provide ROOM_HOST_ENROLL_KEY or populate ${args.dataDir}/auth.json first.`,
    );
  }

  const enrolled = await enrollDaemonHost({
    fetchFn: args.serverFetch,
    hostId: args.hostId,
    hostName: args.hostName,
    serverHeaders: args.serverHeaders,
    serverUrl: args.serverUrl,
    token: args.enrollKey,
  });
  await persistHostId({ dataDir: args.dataDir, hostId: args.hostId });
  await writeHostAuthState(args.dataDir, {
    hostId: args.hostId,
    hostKey: enrolled.hostKey,
  });
  return enrolled.hostKey;
}

export async function startHostDaemon(
  options: StartHostDaemonOptions = {},
): Promise<HostDaemon> {
  // Read once and removed before anything spawns: watchers, installers and agents must not inherit it (#4456).
  const serverSharesDataDir = takeServerSharesDataDir(process.env);
  const { connectionConfig, dataDir } = loadHostDaemonStartConfig({});
  let activeLogger: HostDaemonLogger | null = null;
  let onLockLost: () => void = () => process.exit(1);

  const releaseLock = await acquireDaemonLock(dataDir, {
    logger: {
      error: (fields, message) => {
        if (activeLogger) activeLogger.error(fields, message);
        else console.error(message, fields);
      },
      warn: (fields, message) => {
        if (activeLogger) activeLogger.warn(fields, message);
        else console.warn(message, fields);
      },
    },
    onLockLost: () => onLockLost(),
  });

  let createdApp: Awaited<ReturnType<typeof createHostDaemonApp>> | null = null;
  let authProxy: MachineAuthProxy | null = null;

  try {
    const identity = await loadHostIdentity({
      dataDir,
      providedHostId: options.hostId,
      providedHostName: options.hostName,
    });

    const serverUrl = resolveServerUrl({
      providedServerUrl: connectionConfig.ROOM_SERVER_URL,
    });
    if (!serverUrl) throw new Error("Host daemon server URL is required");
    assertSecureServerUrl(serverUrl);
    // Refuse redirects so host credentials and session payloads never leave the configured origin (#2194).
    const plainFetch: FetchFn = (input, init) =>
      fetch(input, { ...init, redirect: "error" });
    // Only room-runtime's own server shares this data folder and can prove it; a joined or tunneled machine can't (#4456).
    const provesItself =
      serverSharesDataDir && isLocalCallerProofTarget(serverUrl);
    const serverProofFetch = provesItself
      ? createServerProofGate(serverUrl, dataDir, plainFetch)
      : undefined;
    const serverFetch = createCallerProofFetch(serverProofFetch ?? plainFetch);

    const hostKey = await ensureHostCredentials({
      dataDir,
      enrollKey: options.enrollKey,
      hostId: identity.hostId,
      hostName: identity.hostName,
      // No deadline of its own: room-runtime's limit for the daemon to connect ends a first launch, and it skips time asleep.
      serverFetch: provesItself
        ? createCallerProofFetch(
            createServerProofGate(
              serverUrl,
              dataDir,
              plainFetch,
              null,
            ),
          )
        : serverFetch,
      serverHeaders: options.serverHeaders,
      serverUrl,
    });

    const localApiConfig = resolveHostDaemonLocalApiConfig({
      hostDaemonPort: connectionConfig.ROOM_HOST_DAEMON_PORT,
    });
    const roomExecutablePath =
      options.bbExecutableDirectory !== undefined
        ? resolveRoomExecutablePathInDirectory(options.bbExecutableDirectory)
        : await resolveLocalRoomExecutablePath();

    const logger = createLogger({
      base: { serverUrl },
      component: "host-daemon",
      dataDir,
    });
    activeLogger = logger;

    if (options.serverHeaders !== undefined) {
      authProxy = await startMachineAuthProxy({
        dataDir,
        serverHeaders: options.serverHeaders,
        serverUrl,
      });
    }

    setParcelWatcherBackend(
      createSubprocessParcelWatcherBackend({
        log: (level, message, fields) => {
          const logData = fields ?? {};
          if (level === "error") logger.error(logData, message);
          else if (level === "warn") logger.warn(logData, message);
          else logger.info(logData, message);
        },
      }),
    );

    const shellBuilder = new RuntimeShellEnvBuilder({
      dataDir,
      effectiveServerUrl: authProxy?.serverUrl ?? serverUrl,
      hostDaemonPort: localApiConfig.port,
      logger,
      roomExecutablePath,
    });
    const runtimeShellEnv = await shellBuilder.resolve();
    const runtimeShellEnvResolvedAtMs = Date.now();

    createdApp = await createHostDaemonApp({
      appUrl: connectionConfig.ROOM_APP_URL || undefined,
      autoUpdate: options.autoUpdate,
      bridgeBundleDir: options.bridgeBundleDir,
      closeMachineAuthProxy: authProxy?.close,
      dataDir,
      devAppPort: connectionConfig.ROOM_DEV_APP_PORT,
      exitProcess: (code) => process.exit(code),
      fetchFn: serverFetch,
      hostId: identity.hostId,
      hostKey,
      hostName: identity.hostName,
      hostWatcher: createHostWatcher({ dataDir }),
      instanceId: randomUUID(),
      localApiConfig,
      logger,
      providerUserEnv: () => shellBuilder.getProviderUserEnv(),
      releaseLock,
      resolveRuntimeShellEnv: () => shellBuilder.resolve(),
      runtimeShellEnv,
      runtimeShellEnvResolvedAtMs,
      serverHeaders: options.serverHeaders,
      serverProofFetch,
      serverUrl,
      sessionWarning: shellBuilder.gitNotice.sessionWarning,
    });

    const appRef = createdApp;
    onLockLost = () => {
      void appRef.daemon
        .shutdown("daemon-lock-lost", 1)
        .catch(() => process.exit(1));
    };

    await createdApp.daemon.start();
    return createdApp.daemon;
  } catch (caught) {
    if (createdApp === null) {
      await authProxy?.close().catch(() => undefined);
      await releaseLock().catch(() => undefined);
    }
    throw caught;
  }
}
