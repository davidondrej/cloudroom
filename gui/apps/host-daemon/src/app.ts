import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  AgentRuntime,
  AgentRuntimeOptions,
} from "@cloudroom/agent-runtime";
import type { HostDaemonDaemonWsMessage } from "@cloudroom/host-daemon-contract";
import {
  disposeParcelWatcherBackend,
  type HostWatcher,
} from "@cloudroom/host-watcher";
import {
  CHAT_FILE_COPIES_DIR_NAME,
  ensureDataPrivateDir,
} from "@cloudroom/process-utils";
import { saveChatImages } from "./chat-images.js";
import { startCodexAppServerPool } from "./codex-app-server-pool.js";
import { CommandRouter } from "./command-router.js";
import { ConnectTunnelClient } from "./connect-tunnel/index.js";
import { createDaemon, type HostDaemon } from "./daemon.js";
import { startDesktopBrowserBroker } from "./desktop-browser-broker.js";
import { runtimeErrorLogFields, summarizeError } from "./error-utils.js";
import { startEventLoopStallMonitor } from "./event-loop-stall-monitor.js";
import {
  EventSinkDisposedError,
  createEventSink,
  type EventSink,
} from "./event-sink.js";
import { startHostDaemonHealthMonitor } from "./host-daemon-health-monitor.js";
import {
  cleanupInjectedSkillStagingDirs,
  ensureUserSkillsRootPath,
} from "./injected-skills.js";
import {
  InteractiveRequestRegistry,
  InteractiveRequestRegistryError,
} from "./interactive-request-registry.js";
import type { HostDaemonLocalApiConfig } from "./local-api-config.js";
import { startLocalApiServer, type LocalApiServer } from "./local-api.js";
import type { HostDaemonLogger } from "./logger.js";
import { MachineEnvironment } from "./machine-environment.js";
import { isMemoryLow, startMemoryGuard } from "./memory-guard.js";
import { PluginHostManager } from "./plugin-host-manager.js";
import { createProtocolSelfUpdater } from "./protocol-self-update.js";
import {
  RuntimeManager,
  type ProviderMaintenanceProviderTarget,
  type RuntimeManagerOptions,
  type RuntimeManagerReapIdleProviderSessionsArgs,
  type RuntimeManagerReapIdleProviderSessionsResult,
} from "./runtime-manager.js";
import {
  ServerResponseError,
  createServerClient,
  type FetchFn,
  type ServerClient,
} from "./server-client.js";
import {
  ServerConnection,
  type CreateReconnectingWebSocket,
  type HandleServerSessionInvalidatedArgs,
  type ServerSessionInvalidationSource,
} from "./server-connection.js";
import { writeMachineSuspensionMarker } from "./suspension-marker.js";
import { TerminalManager } from "./terminals/terminal-manager.js";
import { listAgentTree } from "./thread-processes.js";
import { ensureThreadStorageRoot } from "./thread-storage-root.js";
import { WatchManager } from "./watch-manager.js";

const APP_TIMING = {
  interruptRetryMs: 1_000,
  interruptWaitCapMs: 10_000,
  idleReapAgeMs: 30 * 60 * 1_000,
  liteIdleReapAgeMs: 3 * 60 * 1_000,
  lowMemoryIdleReapAgeMs: 10 * 60 * 1_000,
  idleReapIntervalMs: 60 * 1_000,
  shellEnvTtlMs: 10_000,
} as const;

type RuntimeShellEnv = NonNullable<AgentRuntimeOptions["shellEnv"]>;

interface IdleReaperTimer {
  clear(): void;
  unref(): void;
}

interface StartIdleProviderSessionReaperArgs {
  isLiteMode?: () => boolean;
  isMemoryLow: () => Promise<boolean>;
  keepsSession?: (threadId: string) => boolean;
  logger: HostDaemonLogger;
  nowMs: () => number;
  runtimeManager: {
    reapIdleProviderSessions(
      args: RuntimeManagerReapIdleProviderSessionsArgs,
    ): Promise<RuntimeManagerReapIdleProviderSessionsResult>;
  };
  setIntervalFn: (callback: () => void, intervalMs: number) => IdleReaperTimer;
}

interface CreateHostDaemonAppOptions {
  appUrl?: string;
  autoUpdate?: boolean;
  bridgeBundleDir?: string;
  closeMachineAuthProxy?: () => Promise<void>;
  createRuntime?: RuntimeManagerOptions["createRuntime"];
  createWebSocket?: CreateReconnectingWebSocket;
  dataDir: string;
  devAppPort?: number;
  exitProcess?: (code: number) => void;
  fetchFn?: FetchFn;
  hostId: string;
  hostKey: string;
  hostName: string;
  hostWatcher?: HostWatcher;
  instanceId: string;
  localApiConfig: HostDaemonLocalApiConfig | null;
  logger: HostDaemonLogger;
  nowMs?: () => number;
  providerUserEnv?: RuntimeManagerOptions["providerUserEnv"];
  releaseLock: () => Promise<void>;
  resolveRuntimeShellEnv?: () => Promise<RuntimeShellEnv>;
  runtimeShellEnv?: AgentRuntimeOptions["shellEnv"];
  runtimeShellEnvResolvedAtMs?: number;
  serverHeaders?: Record<string, string>;
  serverProofFetch?: FetchFn;
  serverUrl: string;
  sessionWarning?: RuntimeManagerOptions["sessionWarning"];
}

export interface HostDaemonApp {
  connection: ServerConnection;
  connectTunnel: ConnectTunnelClient;
  daemon: HostDaemon;
  eventSink: EventSink;
  localApi: LocalApiServer | null;
  router: CommandRouter;
  runtimeManager: RuntimeManager;
  terminalManager: TerminalManager;
  watchManager: WatchManager;
}

type PendingInterruptPayload = {
  readonly providerId: string;
  readonly providerRequestId?: string;
  readonly reason: string;
  readonly threadIds: readonly string[];
};

class SessionLifecycleCell {
  sessionId: string | null = null;
  // Aborted when the session changes, so commands it sent stop retrying (#2858).
  private controller = new AbortController();
  onInvalidated: (args: HandleServerSessionInvalidatedArgs) => void = () => {};

  get isOpen(): boolean {
    return this.sessionId !== null;
  }

  currentSignal(): AbortSignal {
    return this.sessionId === null
      ? AbortSignal.abort(new Error("Server session closed"))
      : this.controller.signal;
  }

  requireId(): string {
    if (this.sessionId === null) throw new Error("Server session is not open");
    return this.sessionId;
  }

  transition(nextId: string | null): void {
    if (nextId !== this.sessionId) {
      this.controller.abort(new Error("Server session closed"));
      this.controller = new AbortController();
    }
    this.sessionId = nextId;
  }

  async guard<T>(
    source: ServerSessionInvalidationSource,
    fn: () => Promise<T>,
  ): Promise<T> {
    const observed = this.sessionId;
    try {
      return await fn();
    } catch (caught) {
      if (
        observed !== null &&
        caught instanceof ServerResponseError &&
        caught.code === "inactive_session"
      ) {
        this.onInvalidated({
          code: "inactive_session",
          observedSessionId: observed,
          source,
        });
      }
      throw caught;
    }
  }
}

class InteractiveInterruptQueue {
  private readonly queued = new Map<string, PendingInterruptPayload>();
  private readonly ackResolvers = new Map<string, () => void>();
  private flushTask: Promise<void> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly isOpen: () => boolean,
    private readonly logger: HostDaemonLogger,
    private readonly send: (req: PendingInterruptPayload) => Promise<unknown>,
  ) {}

  enqueue(req: PendingInterruptPayload): Promise<void> {
    const key = [
      req.providerId,
      req.providerRequestId ?? "",
      req.reason,
      [...req.threadIds].sort().join(","),
    ].join("|");
    this.queued.set(key, req);

    const acked = new Promise<void>((resolve) => {
      const deadline = setTimeout(resolve, APP_TIMING.interruptWaitCapMs);
      deadline.unref();
      this.ackResolvers.set(key, () => {
        clearTimeout(deadline);
        resolve();
      });
    });
    void this.flush();
    return acked;
  }

  clearRetry(): void {
    if (this.retryTimer === null) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  async flush(): Promise<void> {
    if (this.flushTask) {
      await this.flushTask;
      return;
    }
    this.clearRetry();
    this.flushTask = this.drainQueue();
    try {
      await this.flushTask;
    } finally {
      this.flushTask = null;
    }
  }

  private async drainQueue(): Promise<void> {
    while (this.isOpen()) {
      const head = this.queued.entries().next().value;
      if (!head) return;
      const [key, req] = head;
      try {
        await this.send(req);
        this.queued.delete(key);
        this.ackResolvers.get(key)?.();
        this.ackResolvers.delete(key);
      } catch (caught) {
        this.logger.warn(
          {
            providerId: req.providerId,
            threadIds: req.threadIds,
            ...runtimeErrorLogFields(caught),
          },
          "Failed to flush pending interactive interrupt request",
        );
        this.armRetry();
        return;
      }
    }
  }

  private armRetry(): void {
    if (this.retryTimer !== null || !this.isOpen() || this.queued.size === 0) {
      return;
    }
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.flush();
    }, APP_TIMING.interruptRetryMs);
  }
}

class ShellEnvCache {
  private entry: {
    readonly expiresAtMs: number;
    readonly promise: Promise<RuntimeShellEnv>;
  } | null;

  constructor(
    private readonly runtimeManager: RuntimeManager,
    private readonly resolveEnv: (() => Promise<RuntimeShellEnv>) | undefined,
    private readonly nowMs: () => number,
    initialResolvedAtMs?: number,
  ) {
    this.entry =
      initialResolvedAtMs === undefined
        ? null
        : {
            expiresAtMs: initialResolvedAtMs + APP_TIMING.shellEnvTtlMs,
            promise: Promise.resolve(runtimeManager.getShellEnv()),
          };
  }

  async refresh(opts?: { force?: boolean }): Promise<RuntimeShellEnv> {
    if (opts?.force) this.entry = null;
    if (!this.resolveEnv) return this.runtimeManager.getShellEnv();

    const now = this.nowMs();
    if (this.entry && this.entry.expiresAtMs > now) return this.entry.promise;

    const load = this.resolveEnv;
    const task = (async () => {
      const resolved = await load();
      await this.runtimeManager.replaceBaseShellEnv(resolved);
      return this.runtimeManager.getShellEnv();
    })();
    const record = {
      expiresAtMs: now + APP_TIMING.shellEnvTtlMs,
      promise: task,
    };
    this.entry = record;

    try {
      return await task;
    } catch (caught) {
      if (this.entry === record) this.entry = null;
      throw caught;
    }
  }
}

export function startIdleProviderSessionReaper(
  args: StartIdleProviderSessionReaperArgs,
): { stop(): void } {
  let active = false;
  const tick = (): void => {
    if (active) return;
    active = true;
    void args
      .isMemoryLow()
      .catch(() => false)
      .then((low) =>
        args.runtimeManager.reapIdleProviderSessions({
          idleForMs: args.isLiteMode?.()
            ? APP_TIMING.liteIdleReapAgeMs
            : low
              ? APP_TIMING.lowMemoryIdleReapAgeMs
              : APP_TIMING.idleReapAgeMs,
          nowMs: args.nowMs(),
          ...(args.keepsSession ? { keepsSession: args.keepsSession } : {}),
        }),
      )
      .then((outcome) => {
        if (outcome.reapedSessions.length === 0) return;
        args.logger.info(
          {
            count: outcome.reapedSessions.length,
            sessions: outcome.reapedSessions.map((s) => ({
              environmentId: s.environmentId,
              idleForMs: s.idleForMs,
              providerId: s.providerId,
              threadId: s.threadId,
            })),
          },
          "Reaped idle provider sessions",
        );
      })
      .catch((caught) => {
        args.logger.warn(
          { ...runtimeErrorLogFields(caught) },
          "Idle provider session reaper failed",
        );
      })
      .finally(() => {
        active = false;
      });
  };

  const timer = args.setIntervalFn(tick, APP_TIMING.idleReapIntervalMs);
  timer.unref();
  return { stop: () => timer.clear() };
}

/**
 * Threads with an active one-shot wake, so idle reaping does not kill
 * background work they expect to inspect (#4475). The Automations plugin stores
 * loops in its own database, only read here, as the server's archive does (#3458).
 * No database, or unreadable: none.
 */
export function readPendingWakes(
  dataDir: string,
  logger: HostDaemonLogger,
): ReadonlySet<unknown> {
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(join(dataDir, "plugins", "automations", "data.db"), {
      readOnly: true,
    });
  } catch {
    return new Set();
  }
  try {
    // Claiming a wake disables it before threads.send. Keep it until the plugin
    // records the request or queue ID, or closes the run on failure (#4475).
    const sending = db
      .prepare(
        "SELECT 1 FROM pragma_table_info('automation_runs') WHERE name = 'sent_id'",
      )
      .get()
      ? `UNION ALL SELECT a.* FROM automation_runs r JOIN automations a ON a.id = r.automation_id
           WHERE r.status = 'running' AND r.trigger = 'schedule' AND r.sent_id IS NULL
             AND a.trigger_type = 'once' AND a.target_thread_id IS NOT NULL`
      : "";
    // Not every database has pause_reason yet, so it is checked here instead of in SQL.
    const rows = db
      .prepare(
        `SELECT * FROM automations WHERE enabled = 1 AND trigger_type = 'once' ${sending}`,
      )
      .all();
    return new Set(
      rows
        .filter((row) => row.pause_reason == null)
        .map((row) => row.target_thread_id),
    );
  } catch (caught) {
    logger.warn(
      { ...runtimeErrorLogFields(caught) },
      "Reading pending wakes failed; releasing idle sessions as if none",
    );
    return new Set();
  } finally {
    db.close();
  }
}

export async function createHostDaemonApp(
  options: CreateHostDaemonAppOptions,
): Promise<HostDaemonApp> {
  const machineEnv = new MachineEnvironment(
    process.env,
    options.runtimeShellEnv ?? {},
  );
  const threadStorageRootPath = await ensureThreadStorageRoot(options.dataDir);
  try {
    ensureDataPrivateDir(options.dataDir, CHAT_FILE_COPIES_DIR_NAME);
  } catch (caught) {
    options.logger.warn(
      runtimeErrorLogFields(caught),
      "Chat file copies folder could not be made, so chat images get no copies",
    );
  }

  const dataDirSkillsRootPath = await ensureUserSkillsRootPath(homedir());
  await cleanupInjectedSkillStagingDirs({
    dataDir: options.dataDir,
    keepCatalogHashes: [],
    logger: options.logger,
  });

  const session = new SessionLifecycleCell();
  let sendWs: (message: HostDaemonDaemonWsMessage) => boolean = () => false;

  const warnWatchError = (fields: Record<string, string>): void => {
    options.logger.warn(
      fields,
      "Host filesystem watch error (live updates for this path may be stale until it recovers)",
    );
  };

  let eventSink!: EventSink;
  const serverClient: ServerClient = createServerClient({
    beforeInteractiveRequestRegistrationAttempt: () => eventSink.flush(),
    fetchFn: options.fetchFn,
    getSessionId: () => session.requireId(),
    hostKey: options.hostKey,
    logger: options.logger,
    serverHeaders: options.serverHeaders,
    serverUrl: options.serverUrl,
  });

  const interruptQueue = new InteractiveInterruptQueue(
    () => session.isOpen,
    options.logger,
    (req) =>
      session.guard("interruptInteractiveRequests", () =>
        serverClient.interruptInteractiveRequests(req),
      ),
  );

  eventSink = createEventSink({
    isSessionOpen: () => session.isOpen,
    logger: options.logger,
    postEvents: (events) =>
      session.guard("postEvents", () => serverClient.postEvents(events)),
  });

  const interactiveRegistry = new InteractiveRequestRegistry({
    onCancel: (request) =>
      interruptQueue.enqueue({
        providerId: request.providerId,
        providerRequestId: request.providerRequestId,
        reason: "The agent cancelled this request",
        threadIds: [request.threadId],
      }),
    onRegistrationFailure: ({ error, request }) => {
      void interruptQueue.enqueue({
        providerId: request.providerId,
        providerRequestId: request.providerRequestId,
        reason: `Failed to register interactive request while provider was waiting: ${error.message}`,
        threadIds: [request.threadId],
      });
    },
    registerRequest: (request) =>
      session.guard("registerInteractiveRequest", () =>
        serverClient.registerInteractiveRequest(request),
      ),
  });

  const codexPool =
    process.env.CLOUDROOM_CODEX_POOL === "1"
      ? await startCodexAppServerPool({
          getBaseEnv: () => runtimeManager.getCodexPoolEnv(),
          logger: options.logger,
        }).catch((caught) => {
          options.logger.warn(
            runtimeErrorLogFields(caught),
            "Codex app-server pool failed to start; Codex threads will use dedicated processes",
          );
          return undefined;
        })
      : undefined;

  const runtimeManager: RuntimeManager = new RuntimeManager({
    applyMachineEnvironment: (shell) => machineEnv.shellEnvironment(shell),
    bridgeBundleDir: options.bridgeBundleDir,
    ...(codexPool ? { providerEnv: { "provider-codex": codexPool.env } } : {}),
    createRuntime: options.createRuntime,
    dataDir: options.dataDir,
    dataDirSkillsRootPath,
    fetchSkillTree: (treeHash) =>
      session.guard("fetchSkillTree", () =>
        serverClient.fetchSkillTree(treeHash),
      ),
    hostWatcher: options.hostWatcher,
    logger: options.logger,
    onDataDirSkillsWatchError: ({ error }) =>
      warnWatchError({
        rootPath: error.rootPath,
        watchError: error.message,
        watchSource: "data-dir-skills",
      }),
    onEvent: ({ environmentId, event }) => {
      if (
        event.type === "item/completed" &&
        event.item.type === "agentMessage"
      ) {
        void saveChatImages({
          dataDir: options.dataDir,
          text: event.item.text,
          threadId: event.threadId,
          threadStorageRootPath,
        }).catch((caught: unknown) => {
          options.logger.warn(
            { threadId: event.threadId, ...runtimeErrorLogFields(caught) },
            "Chat images could not be saved",
          );
        });
      }
      try {
        eventSink.emit({ event, threadId: event.threadId });
      } catch (caught) {
        if (caught instanceof EventSinkDisposedError) {
          options.logger.warn(
            {
              environmentId,
              eventType: event.type,
              threadId: event.threadId,
            },
            "Ignoring runtime event received after event sink disposal",
          );
          return;
        }
        throw caught;
      }
    },
    onInjectedSkillsChanged: (change) => {
      options.logger.debug(
        { changedPaths: change.changedPaths, sourceType: change.sourceType },
        "Injected skills changed; future runtime launches will rescan",
      );
    },
    onInteractiveRequest: async (request, signal) => {
      try {
        return await interactiveRegistry.registerAndWait(request, signal);
      } catch (caught) {
        if (signal?.aborted) throw caught;
        const baseFields = {
          kind: request.payload.kind,
          providerRequestId: request.providerRequestId,
          providerThreadId: request.providerThreadId,
          threadId: request.threadId,
          turnId: request.turnId,
        };
        if (
          caught instanceof InteractiveRequestRegistryError &&
          caught.code === "interactive_request_rejected"
        ) {
          options.logger.warn(
            {
              ...baseFields,
              interactiveRequestErrorCode: caught.code,
              ...summarizeError(caught),
            },
            "Interactive provider request rejected by server",
          );
        } else {
          options.logger.error(
            { ...baseFields, err: caught },
            "Failed to forward interactive provider request to server",
          );
        }
        throw caught;
      }
    },
    onProcessExit: (info) => {
      const threadIds = info.threads.map((t) => t.threadId);
      if (!info.expected) {
        options.logger.warn(
          {
            activeThreadIds: info.threads
              .filter((t) => t.activeTurnId !== null || t.pendingTurnStart)
              .map((t) => t.threadId),
            code: info.code,
            providerId: info.providerId,
            signal: info.signal,
            stderr: info.stderr,
            threadIds,
            ...(info.pid !== undefined ? { bridgePid: info.pid } : {}),
          },
          "Provider process exited unexpectedly",
        );
      }
      if (threadIds.length === 0) return;
      const reason = `Provider "${info.providerId}" exited while awaiting user interaction`;
      interactiveRegistry.interruptThreads({
        providerId: info.providerId,
        reason,
        threadIds,
      });
      void interruptQueue.enqueue({
        providerId: info.providerId,
        reason,
        threadIds,
      });
    },
    onToolCall: async (request, signal) => {
      try {
        await eventSink.flush();
        signal?.throwIfAborted();
        return await session.guard("callTool", () =>
          serverClient.callTool(request, signal),
        );
      } catch (caught) {
        options.logger.error(
          {
            callId: request.callId,
            err: caught,
            providerThreadId: request.providerThreadId,
            threadId: request.threadId,
            tool: request.tool,
            turnId: request.turnId,
          },
          "Failed to forward dynamic tool call to server",
        );
        throw caught;
      }
    },
    providerUserEnv: options.providerUserEnv,
    sessionWarning: options.sessionWarning,
    shellEnv: options.runtimeShellEnv,
    threadStorageRootPath,
  });

  const watchManager = new WatchManager({
    hostWatcher: options.hostWatcher,
    onThreadStorageChanged: ({ environmentId }) => {
      sendWs({
        change: "thread-storage-changed",
        environmentId,
        type: "environment-change",
      });
    },
    onThreadStorageWatchError: ({ error }) =>
      warnWatchError({
        rootPath: error.rootPath,
        watchError: error.message,
        watchSource: "thread-storage",
      }),
    onWorkspaceMetadataChanged: ({ environmentId, workspace }) => {
      sendWs({
        environmentId,
        type: "environment-metadata-change",
        workspace,
      });
    },
    onWorkspaceStatusChanged: ({ changeKinds, environmentId }) => {
      for (const change of changeKinds) {
        sendWs({ change, environmentId, type: "environment-change" });
      }
    },
    onWorkspaceStatusWatchError: ({ error }) =>
      warnWatchError({
        environmentId: error.environmentId,
        rootPath: error.rootPath,
        watchError: error.message,
        watchSource: "workspace-status",
      }),
    refreshWorkspace: (args) =>
      runtimeManager.refreshEnvironmentWorkspace(args),
    shellEnv: () => runtimeManager.getShellEnv(),
    threadStorageRootPath,
  });

  const connectTunnel = new ConnectTunnelClient({
    fetchFn: options.fetchFn,
    hostName: options.hostName,
    logger: options.logger,
    machineCredential:
      options.serverHeaders?.["x-room-connect-machine"] ??
      options.serverHeaders?.["x-bb-connect-machine"],
    onIdentity: (identity) => {
      sendWs({ identity, type: "connect-tunnel.identity" });
    },
    onStatusChange: (connectTunnelStatus) => {
      options.logger.debug({ connectTunnelStatus }, "Machine tunnel status");
    },
    serverUrl: options.serverUrl,
  });

  const shellCache = new ShellEnvCache(
    runtimeManager,
    options.resolveRuntimeShellEnv,
    options.nowMs ?? Date.now,
    options.runtimeShellEnvResolvedAtMs,
  );

  const runMaintenance = async <T>(
    action: (runtime: AgentRuntime) => Promise<T>,
    provider?: ProviderMaintenanceProviderTarget,
  ): Promise<T> => {
    await shellCache.refresh();
    return runtimeManager.withProviderMaintenanceRuntime(
      { dataDir: options.dataDir, ...(provider ? { provider } : {}) },
      action,
    );
  };

  let wakes: ReadonlySet<unknown> | undefined;
  const idleReaper = startIdleProviderSessionReaper({
    isLiteMode: () => connection.liteMode,
    // Runs `sysctl`: skipped when its answer changes nothing.
    isMemoryLow: async () =>
      !connection.liteMode &&
      runtimeManager.listLoadedEnvironments().length > 0 &&
      isMemoryLow(),
    keepsSession: (threadId) =>
      (wakes ??= readPendingWakes(options.dataDir, options.logger)).has(
        threadId,
      ),
    logger: options.logger,
    nowMs: Date.now,
    runtimeManager: {
      async reapIdleProviderSessions(args) {
        wakes = undefined;
        const outcome = await runtimeManager.reapIdleProviderSessions(args);
        const serverUrl = runtimeManager.getShellEnv().ROOM_SERVER_URL;
        await Promise.allSettled(
          outcome.reapedSessions.map(async ({ threadId }) => {
            // Agent and MCP processes that outlived the release. Checked after listing, so a session started since is safe.
            const endLeftovers = await listAgentTree(threadId, serverUrl);
            if (!runtimeManager.holdsThreadAgent(threadId))
              await endLeftovers();
          }),
        );
        return outcome;
      },
    },
    setIntervalFn: (fn, ms) => {
      const handle = setInterval(fn, ms);
      return {
        clear: () => clearInterval(handle),
        unref: () => {
          handle.unref();
        },
      };
    },
  });

  const terminalManager = new TerminalManager({
    logger: options.logger,
    refreshShellEnv: () => shellCache.refresh(),
    runtimeManager,
    sendMessage: (message) => sendWs(message),
  });

  const pluginHostManager = new PluginHostManager({
    dataDir: options.dataDir,
    fetchArtifact: (args) =>
      session.guard("fetchPluginHostArtifact", () =>
        serverClient.fetchPluginHostArtifact(args),
      ),
    hostWatcher: options.hostWatcher,
    logger: options.logger,
    onSignal: (event) => {
      sendWs({ ...event, type: "plugin-host.signal" });
    },
    onWorkerExit: (event) => {
      sendWs({ ...event, type: "plugin-host.worker-exited" });
    },
    shellEnv: () => runtimeManager.getShellEnv(),
  });

  const desktopBrowserBroker = await startDesktopBrowserBroker({
    dataDir: options.dataDir,
    hostId: options.hostId,
    onChanged: (event) => sendWs(event),
    serverUrl: options.serverUrl,
  });

  const router = new CommandRouter({
    dataDir: options.dataDir,
    desktopBrowserBroker,
    emitEnvironmentHookProgress: (msg) => sendWs(msg),
    ensureConnectTunnelIdentity: () => connectTunnel.ensureTunnelIdentity(),
    eventSink,
    fetchPluginHostArtifact: (args) =>
      session.guard("fetchPluginHostArtifact", () =>
        serverClient.fetchPluginHostArtifact(args),
      ),
    fetchProjectAttachment: (args) =>
      session.guard("fetchProjectAttachment", () =>
        serverClient.fetchProjectAttachment(args),
      ),
    fetchSkillTree: (treeHash) =>
      session.guard("fetchSkillTree", () =>
        serverClient.fetchSkillTree(treeHash),
      ),
    getSessionSignal: () => session.currentSignal(),
    listModels: (args) => runMaintenance((rt) => rt.listModels(args), args),
    logger: options.logger,
    pluginHostManager,
    providerHealth: (args) =>
      runMaintenance((rt) => rt.providerHealth(args), args),
    providerInstallationRun: (args) =>
      runMaintenance((rt) => rt.providerInstallationRun(args), args),
    providerInstallationStatus: (args) =>
      runMaintenance((rt) => rt.providerInstallationStatus(args), args),
    providerUsage: (args) =>
      runMaintenance((rt) => rt.providerUsage(args), args),
    refreshShellEnv: async (opts) => {
      await shellCache.refresh(opts);
    },
    resolveInteractiveRequest: async (request) => {
      interactiveRegistry.resolve(request);
    },
    runtimeManager,
    terminals: terminalManager,
    threadStorageRootPath,
  });

  let onSelfUpdateRestart = (): void => {};
  let onServerMachineShutdown = async (): Promise<void> => {};

  const connection = new ServerConnection({
    createWebSocket: options.createWebSocket,
    dataDir: options.dataDir,
    getActiveThreads: () => {
      // Include threads with a buffered turn-end event so the server keeps
      // tracking what it already knows until that end arrives right after this session opens (#2636).
      const running = runtimeManager.listActiveThreads();
      const runningIds = new Set(running.map((item) => item.threadId));
      const pendingEnds = eventSink
        .threadsWithUnsentTurnEnd()
        .filter((threadId) => !runningIds.has(threadId))
        .map((threadId) => ({ threadId, turnEnded: true as const }));
      return [...running, ...pendingEnds];
    },
    getLoadedEnvironments: () => runtimeManager.listLoadedEnvironments(),
    hostId: options.hostId,
    hostKey: options.hostKey,
    hostName: options.hostName,
    instanceId: options.instanceId,
    localApiPort: options.localApiConfig?.port ?? null,
    logger: options.logger,
    onConnectSharesReplace: (msg) => {
      connectTunnel.replaceShareSet({
        generation: msg.generation,
        ports: msg.ports,
      });
    },
    onHostRpcRequest: async (msg) => {
      sendWs(await router.handleOnlineRpcRequest(msg));
    },
    onMachineEnvironment: (env) => machineEnv.replace(env.entries),
    onMachineShutdown: () => onServerMachineShutdown(),
    onSelfUpdateInstalled: () => onSelfUpdateRestart(),
    onSessionOpened: async (opened) => {
      session.transition(opened.sessionId);
      try {
        connectTunnel.replaceAuthoritativeShareSet(opened.connectShares);
        await Promise.all([
          watchManager.replaceAuthoritativeWatchSet(opened.watchSet),
          pluginHostManager.reconcileGenerations(opened.pluginHostGenerations),
        ]);
        if (opened.retiredEnvironmentIds.length > 0) {
          await Promise.all(
            opened.retiredEnvironmentIds.map((envId) =>
              runtimeManager.forgetEnvironment(envId),
            ),
          );
          options.logger.info(
            {
              environmentIds: opened.retiredEnvironmentIds,
              sessionId: opened.sessionId,
            },
            "Retired locally loaded environments after session reconciliation",
          );
        }
      } finally {
        // Also flush when reconciliation above fails: the server counts a thread
        // whose turn end waits here as running (#2636).
        void eventSink.flush().catch((caught) => {
          options.logger.warn(
            { sessionId: opened.sessionId, ...runtimeErrorLogFields(caught) },
            "Failed to flush pending daemon events after session opened",
          );
        });
      }
      void interruptQueue.flush();
    },
    onTerminalMessage: (msg) => terminalManager.handleMessage(msg),
    onWatchSetReplace: async (msg) => {
      await watchManager.replaceWatchSet({
        generation: msg.generation,
        threadStorageTargets: msg.threadStorageTargets,
        workspaceTargets: msg.workspaceTargets,
      });
    },
    protocolSelfUpdater: createProtocolSelfUpdater({
      dataDir: options.dataDir,
      enabled: options.autoUpdate ?? false,
      fetchFn: options.fetchFn,
      logger: options.logger,
      serverUrl: options.serverUrl,
    }),
    serverClient,
    serverHeaders: options.serverHeaders,
    serverProofFetch: options.serverProofFetch,
    serverUrl: options.serverUrl,
    setSession: (next) => {
      session.transition(next?.sessionId ?? null);
      desktopBrowserBroker.setConnected(next !== null);
      if (next === null) interruptQueue.clearRetry();
    },
  });

  sendWs = (message) => connection.sendMessage(message);
  session.onInvalidated = (args) => connection.handleSessionInvalidated(args);

  const localApi = options.localApiConfig
    ? await startLocalApiServer({
        appUrl: options.appUrl,
        dataDir: options.dataDir,
        devAppPort: options.devAppPort,
        getConnected: () => connection.sessionId != null,
        hostId: options.hostId,
        localApiConfig: options.localApiConfig,
        serverPort: Number(new URL(options.serverUrl).port) || 0,
        serverUrl: options.serverUrl,
        shellEnv: () => runtimeManager.getShellEnv(),
      })
    : null;

  const monitors = [
    idleReaper,
    startEventLoopStallMonitor({ logger: options.logger }),
    startHostDaemonHealthMonitor({
      getWatchCounts: () => ({
        threadStorageTargets: watchManager.threadStorageWatchTargetCount(),
        workspaceWatches: watchManager.workspaceWatchCount(),
      }),
      logger: options.logger,
    }),
    startMemoryGuard({
      logger: options.logger,
      reportThread: (args) => serverClient.reportThreadMemoryLimit(args),
      serverUrl: () => runtimeManager.getShellEnv().ROOM_SERVER_URL,
    }),
  ];

  const daemon = createDaemon({
    flushEvents: () => eventSink.flush(),
    identity: {
      hostId: options.hostId,
      hostName: options.hostName,
      instanceId: options.instanceId,
    },
    logger: options.logger,
    onStart: async () => {
      options.logger.info(
        { dataDir: options.dataDir, serverUrl: options.serverUrl },
        "Host daemon connecting",
      );
      await connection.start();
    },
    releaseLock: options.releaseLock,
    shutdownRuntimes: async () => {
      await desktopBrowserBroker.close();
      for (const monitor of monitors) monitor.stop();
      await pluginHostManager.shutdown();
      await codexPool?.close();
      await options.closeMachineAuthProxy?.();
      await localApi?.close();
      connectTunnel.shutdown();
      await watchManager.shutdown();
      disposeParcelWatcherBackend();
      await terminalManager.shutdownAll();
      await runtimeManager.shutdownAll();
      await eventSink.flush();
      await eventSink.dispose();
      await connection.shutdown();
      machineEnv.replace([]);
    },
    ...(options.exitProcess ? { exitProcess: options.exitProcess } : {}),
  });

  onSelfUpdateRestart = () => {
    void daemon.shutdown("self-update", 0).catch((err) => {
      options.logger.error({ err }, "Self-update shutdown failed");
    });
  };
  onServerMachineShutdown = async () => {
    await writeMachineSuspensionMarker(options.dataDir);
    sendWs({ type: "machine.shutdown-ack" });
    await daemon.shutdown("machine-shutdown", 0);
  };
  connection.setSessionCloseHandler((reason) =>
    daemon.shutdown(`session-close:${reason}`, 0),
  );

  return {
    connection,
    connectTunnel,
    daemon,
    eventSink,
    localApi,
    router,
    runtimeManager,
    terminalManager,
    watchManager,
  };
}
