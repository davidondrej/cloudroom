import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { startDesktopBrowserBroker } from "./desktop-browser-broker.js";
import { MachineEnvironment } from "./machine-environment.js";
import { CommandRouter } from "./command-router.js";
import { createDaemon, type HostDaemon } from "./daemon.js";
import {
  createEventSink,
  EventSinkDisposedError,
  type EventSink,
} from "./event-sink.js";
import {
  InteractiveRequestRegistry,
  InteractiveRequestRegistryError,
} from "./interactive-request-registry.js";
import { startEventLoopStallMonitor } from "./event-loop-stall-monitor.js";
import { startHostDaemonHealthMonitor } from "./host-daemon-health-monitor.js";
import { startMemoryGuard } from "./memory-guard.js";
import { startLocalApiServer, type LocalApiServer } from "./local-api.js";
import type { HostDaemonLocalApiConfig } from "./local-api-config.js";
import type { HostDaemonLogger } from "./logger.js";
import type { HostDaemonDaemonWsMessage } from "@cloudroom/host-daemon-contract";
import {
  RuntimeManager,
  type RuntimeManagerReapIdleProviderSessionsArgs,
  type RuntimeManagerReapIdleProviderSessionsResult,
  type RuntimeManagerOptions,
} from "./runtime-manager.js";
import { WatchManager } from "./watch-manager.js";
import { ConnectTunnelClient } from "./connect-tunnel/index.js";
import { TerminalManager } from "./terminals/terminal-manager.js";
import {
  createServerClient,
  ServerResponseError,
  type FetchFn,
} from "./server-client.js";
import {
  cleanupInjectedSkillStagingDirs,
  ensureUserSkillsRootPath,
} from "./injected-skills.js";
import {
  ServerConnection,
  type HandleServerSessionInvalidatedArgs,
  type ServerSessionInvalidationSource,
  type CreateReconnectingWebSocket,
} from "./server-connection.js";
import { runtimeErrorLogFields, summarizeError } from "./error-utils.js";
import { saveChatImages } from "./chat-images.js";
import { ensureThreadStorageRoot } from "./thread-storage-root.js";
import {
  CHAT_FILE_COPIES_DIR_NAME,
  ensureDataPrivateDir,
} from "@cloudroom/process-utils";
import type { AgentRuntime, AgentRuntimeOptions } from "@cloudroom/agent-runtime";
import { createProtocolSelfUpdater } from "./protocol-self-update.js";
import {
  disposeParcelWatcherBackend,
  type HostWatcher,
} from "@cloudroom/host-watcher";
import { PluginHostManager } from "./plugin-host-manager.js";
import { isCloudroomLowMemoryMode } from "./low-memory-mode.js";
import { writeMachineSuspensionMarker } from "./suspension-marker.js";

interface SessionState {
  value: string | null;
}

const INTERACTIVE_INTERRUPT_RETRY_DELAY_MS = 1_000;
const INTERACTIVE_INTERRUPT_MAX_WAIT_MS = 10_000;
const DEFAULT_IDLE_PROVIDER_SESSION_REAP_AFTER_MS = 30 * 60 * 1000;
const DEFAULT_IDLE_PROVIDER_SESSION_REAP_INTERVAL_MS = 5 * 60 * 1000;
const LOW_MEMORY_IDLE_PROVIDER_SESSION_REAP_AFTER_MS = 2 * 60 * 1000;
const LOW_MEMORY_IDLE_PROVIDER_SESSION_REAP_INTERVAL_MS = 30 * 1000;

function idleProviderSessionReapAfterMs(): number {
  return isCloudroomLowMemoryMode()
    ? LOW_MEMORY_IDLE_PROVIDER_SESSION_REAP_AFTER_MS
    : DEFAULT_IDLE_PROVIDER_SESSION_REAP_AFTER_MS;
}

function idleProviderSessionReapIntervalMs(): number {
  return isCloudroomLowMemoryMode()
    ? LOW_MEMORY_IDLE_PROVIDER_SESSION_REAP_INTERVAL_MS
    : DEFAULT_IDLE_PROVIDER_SESSION_REAP_INTERVAL_MS;
}
const RUNTIME_SHELL_ENV_REFRESH_TTL_MS = 10_000;

type RuntimeShellEnv = NonNullable<AgentRuntimeOptions["shellEnv"]>;

interface RuntimeShellEnvRefreshEntry {
  expiresAtMs: number;
  promise: Promise<RuntimeShellEnv>;
}

interface IdleProviderSessionReaperTimer {
  clear(): void;
  unref(): void;
}

type IdleProviderSessionReaperIntervalFn = (
  callback: () => void,
  intervalMs: number,
) => IdleProviderSessionReaperTimer;

interface IdleProviderSessionReaper {
  stop(): void;
}

interface IdleProviderSessionReaperRuntimeManager {
  reapIdleProviderSessions(
    args: RuntimeManagerReapIdleProviderSessionsArgs,
  ): Promise<RuntimeManagerReapIdleProviderSessionsResult>;
}

interface StartIdleProviderSessionReaperArgs {
  keepsSession?: (threadId: string) => boolean;
  logger: HostDaemonLogger;
  nowMs: () => number;
  runtimeManager: IdleProviderSessionReaperRuntimeManager;
  setIntervalFn: IdleProviderSessionReaperIntervalFn;
}

interface CreateHostDaemonAppOptions {
  dataDir: string;
  serverUrl: string;
  hostKey: string;
  bridgeBundleDir?: string;
  hostId: string;
  hostName: string;
  instanceId: string;
  appUrl?: string;
  devAppPort?: number;
  logger: HostDaemonLogger;
  serverHeaders?: Record<string, string>;
  autoUpdate?: boolean;
  releaseLock: () => Promise<void>;
  localApiConfig: HostDaemonLocalApiConfig | null;
  createRuntime?: RuntimeManagerOptions["createRuntime"];
  runtimeShellEnv?: AgentRuntimeOptions["shellEnv"];
  runtimeShellEnvResolvedAtMs?: number;
  resolveRuntimeShellEnv?: () => Promise<
    NonNullable<AgentRuntimeOptions["shellEnv"]>
  >;
  providerUserEnv?: RuntimeManagerOptions["providerUserEnv"];
  sessionWarning?: RuntimeManagerOptions["sessionWarning"];
  nowMs?: () => number;
  hostWatcher?: HostWatcher;
  fetchFn?: FetchFn;
  createWebSocket?: CreateReconnectingWebSocket;
  closeMachineAuthProxy?: () => Promise<void>;
  exitProcess?: (code: number) => void;
}

export interface HostDaemonApp {
  daemon: HostDaemon;
  eventSink: EventSink;
  localApi: LocalApiServer | null;
  runtimeManager: RuntimeManager;
  watchManager: WatchManager;
  connectTunnel: ConnectTunnelClient;
  terminalManager: TerminalManager;
  router: CommandRouter;
  connection: ServerConnection;
}

interface PendingInteractiveInterruptRequest {
  providerId: string;
  providerRequestId?: string;
  reason: string;
  threadIds: readonly string[];
}

export function startIdleProviderSessionReaper(
  args: StartIdleProviderSessionReaperArgs,
): IdleProviderSessionReaper {
  let running = false;
  const timer = args.setIntervalFn(() => {
    if (running) {
      return;
    }
    running = true;
    void args.runtimeManager
      .reapIdleProviderSessions({
        idleForMs: idleProviderSessionReapAfterMs(),
        nowMs: args.nowMs(),
        ...(args.keepsSession ? { keepsSession: args.keepsSession } : {}),
      })
      .then((result) => {
        if (result.reapedSessions.length === 0) {
          return;
        }
        args.logger.info(
          {
            count: result.reapedSessions.length,
            sessions: result.reapedSessions.map((session) => ({
              environmentId: session.environmentId,
              idleForMs: session.idleForMs,
              providerId: session.providerId,
              threadId: session.threadId,
            })),
          },
          "Reaped idle provider sessions",
        );
      })
      .catch((error) => {
        args.logger.warn(
          {
            ...runtimeErrorLogFields(error),
          },
          "Idle provider session reaper failed",
        );
      })
      .finally(() => {
        running = false;
      });
  }, idleProviderSessionReapIntervalMs());
  timer.unref();
  return {
    stop() {
      timer.clear();
    },
  };
}

/**
 * A thread a one-time loop will prompt again (`room-cli wake`, `loop create --in/--at`) keeps its idle session: agents
 * set a wake to check work they left running, and a reaped session ends that work (#4475). The Loops plugin keeps its
 * loops in its own database, only read here, as the server's archive does (#3458). No database, or unreadable: none.
 */
export function threadAwaitsWake(
  dataDir: string,
  threadId: string,
  logger: HostDaemonLogger,
): boolean {
  let loops: DatabaseSync;
  try {
    loops = new DatabaseSync(
      join(dataDir, "plugins", "automations", "data.db"),
      { readOnly: true },
    );
  } catch {
    return false;
  }
  try {
    return (
      loops
        .prepare(
          "SELECT 1 FROM automations WHERE enabled = 1 AND trigger_type = 'once' AND target_thread_id = ? LIMIT 1",
        )
        .get(threadId) !== undefined
    );
  } catch (error) {
    logger.warn(
      { ...runtimeErrorLogFields(error), threadId },
      "Reading pending wakes failed; releasing the idle session as if none",
    );
    return false;
  } finally {
    loops.close();
  }
}

interface SessionRequestArgs<TResult> {
  request: () => Promise<TResult>;
  source: ServerSessionInvalidationSource;
}

interface MaybeInvalidateSessionArgs {
  error: unknown;
  observedSessionId: string | null;
  source: ServerSessionInvalidationSource;
}

export async function createHostDaemonApp(
  options: CreateHostDaemonAppOptions,
): Promise<HostDaemonApp> {
  const machineEnvironment = new MachineEnvironment(
    process.env,
    options.runtimeShellEnv ?? {},
  );
  const threadStorageRootPath = await ensureThreadStorageRoot(options.dataDir);
  // Before any sandbox starts: on Linux, Claude's sandbox hides only the private paths that exist when it starts.
  // Copies go only in a folder made here, so without it none are kept until the daemon restarts.
  try {
    ensureDataPrivateDir(options.dataDir, CHAT_FILE_COPIES_DIR_NAME);
  } catch (error) {
    options.logger.warn(
      runtimeErrorLogFields(error),
      "Chat file copies folder could not be made, so chat images get no copies",
    );
  }
  const dataDirSkillsRootPath = await ensureUserSkillsRootPath(homedir());
  await cleanupInjectedSkillStagingDirs({
    dataDir: options.dataDir,
    keepCatalogHashes: [],
    logger: options.logger,
  });
  const sessionState: SessionState = {
    value: null,
  };
  // Aborted when the session changes, so commands it sent stop retrying (#2858).
  let sessionAbort = new AbortController();
  function setSessionId(sessionId: string | null): void {
    if (sessionId !== sessionState.value) {
      sessionAbort.abort(new Error("Server session closed"));
      sessionAbort = new AbortController();
    }
    sessionState.value = sessionId;
  }
  const pendingInteractiveInterrupts = new Map<
    string,
    PendingInteractiveInterruptRequest
  >();
  const interactiveInterruptsSent = new Map<string, () => void>();
  let runtimeManager: RuntimeManager;
  let watchManager: WatchManager;
  let flushPendingInteractiveInterruptsPromise: Promise<void> | null = null;
  let interactiveInterruptRetryTimeout: ReturnType<typeof setTimeout> | null =
    null;
  let eventSink: EventSink;
  let handleServerSessionInvalidated = (
    _args: HandleServerSessionInvalidatedArgs,
  ): void => undefined;

  function maybeInvalidateServerSession(
    args: MaybeInvalidateSessionArgs,
  ): void {
    if (
      args.observedSessionId === null ||
      !(args.error instanceof ServerResponseError) ||
      args.error.code !== "inactive_session"
    ) {
      return;
    }

    handleServerSessionInvalidated({
      code: "inactive_session",
      observedSessionId: args.observedSessionId,
      source: args.source,
    });
  }

  async function runSessionRequest<TResult>(
    args: SessionRequestArgs<TResult>,
  ): Promise<TResult> {
    const observedSessionId = sessionState.value;
    try {
      return await args.request();
    } catch (error) {
      maybeInvalidateServerSession({
        error,
        observedSessionId,
        source: args.source,
      });
      throw error;
    }
  }

  async function flushThreadEvents(): Promise<void> {
    await eventSink.flush();
  }

  const serverClient = createServerClient({
    serverUrl: options.serverUrl,
    hostKey: options.hostKey,
    logger: options.logger,
    serverHeaders: options.serverHeaders,
    getSessionId: () => {
      if (!sessionState.value) {
        throw new Error("Server session is not open");
      }
      return sessionState.value;
    },
    beforeInteractiveRequestRegistrationAttempt: flushThreadEvents,
    fetchFn: options.fetchFn,
  });

  function buildInteractiveInterruptKey(
    request: PendingInteractiveInterruptRequest,
  ): string {
    return [
      request.providerId,
      request.providerRequestId ?? "",
      request.reason,
      [...request.threadIds].sort().join(","),
    ].join("|");
  }

  function clearInteractiveInterruptRetry(): void {
    if (interactiveInterruptRetryTimeout !== null) {
      clearTimeout(interactiveInterruptRetryTimeout);
      interactiveInterruptRetryTimeout = null;
    }
  }

  function scheduleInteractiveInterruptRetry(): void {
    if (
      interactiveInterruptRetryTimeout !== null ||
      sessionState.value === null ||
      pendingInteractiveInterrupts.size === 0
    ) {
      return;
    }

    interactiveInterruptRetryTimeout = setTimeout(() => {
      interactiveInterruptRetryTimeout = null;
      void flushPendingInteractiveInterrupts();
    }, INTERACTIVE_INTERRUPT_RETRY_DELAY_MS);
  }

  async function flushPendingInteractiveInterrupts(): Promise<void> {
    if (flushPendingInteractiveInterruptsPromise) {
      await flushPendingInteractiveInterruptsPromise;
      return;
    }

    clearInteractiveInterruptRetry();

    flushPendingInteractiveInterruptsPromise = (async () => {
      while (sessionState.value !== null) {
        const nextEntry = pendingInteractiveInterrupts.entries().next().value;
        if (!nextEntry) {
          return;
        }

        const [key, request] = nextEntry;
        try {
          await runSessionRequest({
            source: "interruptInteractiveRequests",
            request: () => serverClient.interruptInteractiveRequests(request),
          });
          pendingInteractiveInterrupts.delete(key);
          interactiveInterruptsSent.get(key)?.();
          interactiveInterruptsSent.delete(key);
        } catch (error) {
          options.logger.warn(
            {
              providerId: request.providerId,
              threadIds: request.threadIds,
              ...runtimeErrorLogFields(error),
            },
            "Failed to flush pending interactive interrupt request",
          );
          scheduleInteractiveInterruptRetry();
          return;
        }
      }
    })();

    try {
      await flushPendingInteractiveInterruptsPromise;
    } finally {
      flushPendingInteractiveInterruptsPromise = null;
    }
  }

  function enqueueInteractiveInterrupt(
    request: PendingInteractiveInterruptRequest,
  ): Promise<void> {
    const key = buildInteractiveInterruptKey(request);
    pendingInteractiveInterrupts.set(key, request);
    const sent = new Promise<void>((resolve) => {
      const timeout = setTimeout(resolve, INTERACTIVE_INTERRUPT_MAX_WAIT_MS);
      timeout.unref();
      interactiveInterruptsSent.set(key, () => {
        clearTimeout(timeout);
        resolve();
      });
    });
    void flushPendingInteractiveInterrupts();
    return sent;
  }

  eventSink = createEventSink({
    isSessionOpen: () => sessionState.value !== null,
    logger: options.logger,
    postEvents: (events) =>
      runSessionRequest({
        source: "postEvents",
        request: () => serverClient.postEvents(events),
      }),
  });

  const interactiveRequestRegistry = new InteractiveRequestRegistry({
    registerRequest: (request) =>
      runSessionRequest({
        source: "registerInteractiveRequest",
        request: () => serverClient.registerInteractiveRequest(request),
      }),
    onCancel: (request) =>
      enqueueInteractiveInterrupt({
        providerId: request.providerId,
        providerRequestId: request.providerRequestId,
        reason: "The agent cancelled this request",
        threadIds: [request.threadId],
      }),
    onRegistrationFailure: ({ error, request }) => {
      void enqueueInteractiveInterrupt({
        providerId: request.providerId,
        providerRequestId: request.providerRequestId,
        reason: `Failed to register interactive request while provider was waiting: ${error.message}`,
        threadIds: [request.threadId],
      });
    },
  });

  let sendServerMessage = (_message: HostDaemonDaemonWsMessage) => false;
  function logHostWatchError(fields: Record<string, string>): void {
    options.logger.warn(
      fields,
      "Host filesystem watch error (live updates for this path may be stale until it recovers)",
    );
  }
  watchManager = new WatchManager({
    hostWatcher: options.hostWatcher,
    refreshWorkspace: (args) =>
      runtimeManager.refreshEnvironmentWorkspace(args),
    shellEnv: () => runtimeManager.getShellEnv(),
    threadStorageRootPath,
    onThreadStorageChanged: ({ environmentId }) => {
      sendServerMessage({
        type: "environment-change",
        environmentId,
        change: "thread-storage-changed",
      });
    },
    onThreadStorageWatchError: ({ error }) => {
      logHostWatchError({
        watchSource: "thread-storage",
        rootPath: error.rootPath,
        watchError: error.message,
      });
    },
    onWorkspaceStatusChanged: ({ environmentId, changeKinds }) => {
      for (const change of changeKinds) {
        sendServerMessage({
          type: "environment-change",
          environmentId,
          change,
        });
      }
    },
    onWorkspaceMetadataChanged: ({ environmentId, workspace }) => {
      sendServerMessage({
        type: "environment-metadata-change",
        environmentId,
        workspace,
      });
    },
    onWorkspaceStatusWatchError: ({ error }) => {
      logHostWatchError({
        watchSource: "workspace-status",
        environmentId: error.environmentId,
        rootPath: error.rootPath,
        watchError: error.message,
      });
    },
  });
  const connectTunnel = new ConnectTunnelClient({
    serverUrl: options.serverUrl,
    hostName: options.hostName,
    machineCredential:
      options.serverHeaders?.["x-room-connect-machine"] ??
      options.serverHeaders?.["x-bb-connect-machine"],
    fetchFn: options.fetchFn,
    logger: options.logger,
    onIdentity: (identity) => {
      sendServerMessage({
        type: "connect-tunnel.identity",
        identity,
      });
    },
    onStatusChange: (status) => {
      options.logger.debug(
        { connectTunnelStatus: status },
        "Machine tunnel status",
      );
    },
  });
  runtimeManager = new RuntimeManager({
    bridgeBundleDir: options.bridgeBundleDir,
    createRuntime: options.createRuntime,
    dataDir: options.dataDir,
    dataDirSkillsRootPath,
    fetchSkillTree: (treeHash) =>
      runSessionRequest({
        source: "fetchSkillTree",
        request: () => serverClient.fetchSkillTree(treeHash),
      }),
    hostWatcher: options.hostWatcher,
    logger: options.logger,
    shellEnv: options.runtimeShellEnv,
    providerUserEnv: options.providerUserEnv,
    sessionWarning: options.sessionWarning,
    applyMachineEnvironment: (shell) =>
      machineEnvironment.shellEnvironment(shell),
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
        }).catch((error: unknown) => {
          options.logger.warn(
            { threadId: event.threadId, ...runtimeErrorLogFields(error) },
            "Chat images could not be saved",
          );
        });
      }
      try {
        eventSink.emit({
          threadId: event.threadId,
          event,
        });
      } catch (error) {
        if (error instanceof EventSinkDisposedError) {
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
        throw error;
      }
    },
    onInjectedSkillsChanged: (change) => {
      options.logger.debug(
        {
          changedPaths: change.changedPaths,
          sourceType: change.sourceType,
        },
        "Injected skills changed; future runtime launches will rescan",
      );
    },
    onDataDirSkillsWatchError: ({ error }) => {
      logHostWatchError({
        watchSource: "data-dir-skills",
        rootPath: error.rootPath,
        watchError: error.message,
      });
    },
    onToolCall: async (request, signal) => {
      try {
        await flushThreadEvents();
        signal?.throwIfAborted();
        return await runSessionRequest({
          source: "callTool",
          request: () => serverClient.callTool(request, signal),
        });
      } catch (error) {
        options.logger.error(
          {
            tool: request.tool,
            threadId: request.threadId,
            providerThreadId: request.providerThreadId,
            turnId: request.turnId,
            callId: request.callId,
            err: error,
          },
          "Failed to forward dynamic tool call to server",
        );
        throw error;
      }
    },
    onInteractiveRequest: async (request, signal) => {
      try {
        return await interactiveRequestRegistry.registerAndWait(
          request,
          signal,
        );
      } catch (error) {
        if (signal?.aborted) {
          throw error;
        }
        if (
          error instanceof InteractiveRequestRegistryError &&
          error.code === "interactive_request_rejected"
        ) {
          options.logger.warn(
            {
              interactiveRequestErrorCode: error.code,
              ...summarizeError(error),
              threadId: request.threadId,
              providerThreadId: request.providerThreadId,
              turnId: request.turnId,
              providerRequestId: request.providerRequestId,
              kind: request.payload.kind,
            },
            "Interactive provider request rejected by server",
          );
          throw error;
        }
        options.logger.error(
          {
            threadId: request.threadId,
            providerThreadId: request.providerThreadId,
            turnId: request.turnId,
            providerRequestId: request.providerRequestId,
            kind: request.payload.kind,
            err: error,
          },
          "Failed to forward interactive provider request to server",
        );
        throw error;
      }
    },
    onProcessExit: (info) => {
      const threadIds = info.threads.map((thread) => thread.threadId);
      if (!info.expected) {
        options.logger.warn(
          {
            providerId: info.providerId,
            bridgePid: info.pid,
            threadIds,
            activeThreadIds: info.threads
              .filter(
                (thread) =>
                  thread.activeTurnId !== null || thread.pendingTurnStart,
              )
              .map((thread) => thread.threadId),
            code: info.code,
            signal: info.signal,
            stderr: info.stderr,
          },
          "Provider process exited unexpectedly",
        );
      }
      if (threadIds.length === 0) {
        return;
      }
      const reason = `Provider "${info.providerId}" exited while awaiting user interaction`;
      interactiveRequestRegistry.interruptThreads({
        providerId: info.providerId,
        threadIds,
        reason,
      });

      void enqueueInteractiveInterrupt({
        providerId: info.providerId,
        threadIds,
        reason,
      });
    },
    threadStorageRootPath,
  });
  const nowMs = options.nowMs ?? Date.now;
  let runtimeShellEnvRefreshEntry: RuntimeShellEnvRefreshEntry | null =
    options.runtimeShellEnvResolvedAtMs === undefined
      ? null
      : {
          expiresAtMs:
            options.runtimeShellEnvResolvedAtMs +
            RUNTIME_SHELL_ENV_REFRESH_TTL_MS,
          promise: Promise.resolve(runtimeManager.getShellEnv()),
        };
  const refreshRuntimeShellEnv = async () => {
    if (!options.resolveRuntimeShellEnv) {
      return runtimeManager.getShellEnv();
    }
    const now = nowMs();
    if (
      runtimeShellEnvRefreshEntry &&
      runtimeShellEnvRefreshEntry.expiresAtMs > now
    ) {
      return runtimeShellEnvRefreshEntry.promise;
    }

    const promise = (async () => {
      const shellEnv = await options.resolveRuntimeShellEnv?.();
      if (shellEnv === undefined) {
        return runtimeManager.getShellEnv();
      }
      await runtimeManager.replaceBaseShellEnv(shellEnv);
      return runtimeManager.getShellEnv();
    })();
    const entry = {
      expiresAtMs: now + RUNTIME_SHELL_ENV_REFRESH_TTL_MS,
      promise,
    };
    runtimeShellEnvRefreshEntry = entry;
    try {
      return await promise;
    } catch (error) {
      if (runtimeShellEnvRefreshEntry === entry) {
        runtimeShellEnvRefreshEntry = null;
      }
      throw error;
    }
  };
  const withMaintenanceRuntime = async <TResult>(
    request: (runtime: AgentRuntime) => Promise<TResult>,
  ): Promise<TResult> => {
    await refreshRuntimeShellEnv();
    return runtimeManager.withProviderMaintenanceRuntime(
      { dataDir: options.dataDir },
      request,
    );
  };
  const idleProviderSessionReaper = startIdleProviderSessionReaper({
    keepsSession: (threadId) =>
      threadAwaitsWake(options.dataDir, threadId, options.logger),
    logger: options.logger,
    nowMs: Date.now,
    runtimeManager,
    setIntervalFn: (callback, intervalMs) => {
      const timer = setInterval(callback, intervalMs);
      return {
        clear() {
          clearInterval(timer);
        },
        unref() {
          timer.unref();
        },
      };
    },
  });
  const terminalManager = new TerminalManager({
    logger: options.logger,
    refreshShellEnv: refreshRuntimeShellEnv,
    runtimeManager,
    sendMessage: (message) => sendServerMessage(message),
  });
  const pluginHostManager = new PluginHostManager({
    dataDir: options.dataDir,
    hostWatcher: options.hostWatcher,
    logger: options.logger,
    shellEnv: () => runtimeManager.getShellEnv(),
    fetchArtifact: (args) =>
      runSessionRequest({
        source: "fetchPluginHostArtifact",
        request: () => serverClient.fetchPluginHostArtifact(args),
      }),
    onWorkerExit: (event) => {
      sendServerMessage({
        type: "plugin-host.worker-exited",
        ...event,
      });
    },
    onSignal: (event) => {
      sendServerMessage({
        type: "plugin-host.signal",
        ...event,
      });
    },
  });

  const desktopBrowserBroker = await startDesktopBrowserBroker({
    dataDir: options.dataDir,
    hostId: options.hostId,
    serverUrl: options.serverUrl,
    onChanged: (event) => sendServerMessage(event),
  });

  const router = new CommandRouter({
    emitEnvironmentHookProgress: (message) => sendServerMessage(message),
    desktopBrowserBroker,
    dataDir: options.dataDir,
    getSessionSignal: () =>
      sessionState.value === null
        ? AbortSignal.abort(new Error("Server session closed"))
        : sessionAbort.signal,
    fetchProjectAttachment: (args) =>
      runSessionRequest({
        source: "fetchProjectAttachment",
        request: () => serverClient.fetchProjectAttachment(args),
      }),
    fetchSkillTree: (treeHash) =>
      runSessionRequest({
        source: "fetchSkillTree",
        request: () => serverClient.fetchSkillTree(treeHash),
      }),
    fetchPluginHostArtifact: (args) =>
      runSessionRequest({
        source: "fetchPluginHostArtifact",
        request: () => serverClient.fetchPluginHostArtifact(args),
      }),
    runtimeManager,
    listModels: (args) =>
      withMaintenanceRuntime((runtime) => runtime.listModels(args)),
    providerHealth: (args) =>
      withMaintenanceRuntime((runtime) => runtime.providerHealth(args)),
    providerUsage: (args) =>
      withMaintenanceRuntime((runtime) => runtime.providerUsage(args)),
    providerInstallationStatus: (args) =>
      withMaintenanceRuntime((runtime) =>
        runtime.providerInstallationStatus(args),
      ),
    providerInstallationRun: (args) =>
      withMaintenanceRuntime((runtime) =>
        runtime.providerInstallationRun(args),
      ),
    refreshShellEnv: async (refreshOptions) => {
      if (refreshOptions?.force === true) runtimeShellEnvRefreshEntry = null;
      await refreshRuntimeShellEnv();
    },
    resolveInteractiveRequest: async (request) => {
      interactiveRequestRegistry.resolve(request);
    },
    ensureConnectTunnelIdentity: () => connectTunnel.ensureTunnelIdentity(),
    pluginHostManager,
    threadStorageRootPath,
    logger: options.logger,
    eventSink,
  });

  let requestDaemonRestart = (): void => undefined;
  let requestMachineShutdown = async (): Promise<void> => undefined;
  const connection = new ServerConnection({
    serverUrl: options.serverUrl,
    hostKey: options.hostKey,
    hostId: options.hostId,
    hostName: options.hostName,
    dataDir: options.dataDir,
    instanceId: options.instanceId,
    localApiPort: options.localApiConfig?.port ?? null,
    logger: options.logger,
    serverHeaders: options.serverHeaders,
    serverClient,
    protocolSelfUpdater: createProtocolSelfUpdater({
      dataDir: options.dataDir,
      enabled: options.autoUpdate ?? false,
      fetchFn: options.fetchFn,
      logger: options.logger,
      serverUrl: options.serverUrl,
    }),
    onSelfUpdateInstalled: () => requestDaemonRestart(),
    onMachineShutdown: () => requestMachineShutdown(),
    onMachineEnvironment: (environment) =>
      machineEnvironment.replace(environment.entries),
    createWebSocket: options.createWebSocket,
    // A turn that ended while the server was away still runs as far as the
    // server knows, until its end arrives right after this session opens (#2636).
    getActiveThreads: () => {
      const running = runtimeManager.listActiveThreads();
      const runningIds = new Set(running.map((thread) => thread.threadId));
      return [
        ...running,
        ...eventSink
          .threadsWithUnsentTurnEnd()
          .filter((threadId) => !runningIds.has(threadId))
          .map((threadId) => ({ threadId, turnEnded: true as const })),
      ];
    },
    getLoadedEnvironments: () => runtimeManager.listLoadedEnvironments(),
    onHostRpcRequest: async (message) => {
      const response = await router.handleOnlineRpcRequest(message);
      sendServerMessage(response);
    },
    onWatchSetReplace: async (message) => {
      await watchManager.replaceWatchSet({
        generation: message.generation,
        workspaceTargets: message.workspaceTargets,
        threadStorageTargets: message.threadStorageTargets,
      });
    },
    onConnectSharesReplace: (message) => {
      connectTunnel.replaceShareSet({
        generation: message.generation,
        ports: message.ports,
      });
    },
    onTerminalMessage: (message) => terminalManager.handleMessage(message),
    onSessionOpened: async (session) => {
      setSessionId(session.sessionId);
      try {
        connectTunnel.replaceAuthoritativeShareSet(session.connectShares);
        // Queue both before any await: later watch-set updates and plugin calls must apply after this snapshot.
        const watchSetApplied = watchManager.replaceAuthoritativeWatchSet(
          session.watchSet,
        );
        const reconciled = pluginHostManager.reconcileGenerations(
          session.pluginHostGenerations,
        );
        await Promise.all([watchSetApplied, reconciled]);
        if (session.retiredEnvironmentIds.length > 0) {
          await Promise.all(
            session.retiredEnvironmentIds.map((environmentId) =>
              runtimeManager.forgetEnvironment(environmentId),
            ),
          );
          options.logger.info(
            {
              environmentIds: session.retiredEnvironmentIds,
              sessionId: session.sessionId,
            },
            "Retired locally loaded environments after session reconciliation",
          );
        }
      } finally {
        // Also when the above fails: the server counts a thread whose turn end waits here as running (#2636).
        void eventSink.flush().catch((error) => {
          options.logger.warn(
            {
              sessionId: session.sessionId,
              ...runtimeErrorLogFields(error),
            },
            "Failed to flush pending daemon events after session opened",
          );
        });
      }
      void flushPendingInteractiveInterrupts();
    },
    setSession: (session) => {
      setSessionId(session?.sessionId ?? null);
      desktopBrowserBroker.setConnected(session !== null);
      if (session === null) {
        clearInteractiveInterruptRetry();
      }
    },
  });
  sendServerMessage = (message) => connection.sendMessage(message);
  handleServerSessionInvalidated = (args) =>
    connection.handleSessionInvalidated(args);

  const localApi = options.localApiConfig
    ? await startLocalApiServer({
        dataDir: options.dataDir,
        hostId: options.hostId,
        localApiConfig: options.localApiConfig,
        serverUrl: options.serverUrl,
        serverPort: Number(new URL(options.serverUrl).port) || 0,
        devAppPort: options.devAppPort,
        appUrl: options.appUrl,
        getConnected: () => connection.sessionId != null,
        shellEnv: () => runtimeManager.getShellEnv(),
      })
    : null;
  const eventLoopStallMonitor = startEventLoopStallMonitor({
    logger: options.logger,
  });
  const memoryGuard = startMemoryGuard({
    logger: options.logger,
    serverUrl: () => runtimeManager.getShellEnv().ROOM_SERVER_URL,
    reportThread: (args) => serverClient.reportThreadMemoryLimit(args),
  });
  const hostDaemonHealthMonitor = startHostDaemonHealthMonitor({
    logger: options.logger,
    getWatchCounts: () => ({
      workspaceWatches: watchManager.workspaceWatchCount(),
      threadStorageTargets: watchManager.threadStorageWatchTargetCount(),
    }),
  });

  const daemon = createDaemon({
    identity: {
      hostId: options.hostId,
      hostName: options.hostName,
      instanceId: options.instanceId,
    },
    logger: options.logger,
    releaseLock: options.releaseLock,
    ...(options.exitProcess ? { exitProcess: options.exitProcess } : {}),
    flushEvents: async () => {
      await eventSink.flush();
    },
    shutdownRuntimes: async () => {
      await desktopBrowserBroker.close();
      idleProviderSessionReaper.stop();
      eventLoopStallMonitor.stop();
      hostDaemonHealthMonitor.stop();
      memoryGuard.stop();
      await pluginHostManager.shutdown();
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
      machineEnvironment.replace([]);
    },
    onStart: async () => {
      options.logger.info(
        { dataDir: options.dataDir, serverUrl: options.serverUrl },
        "Host daemon connecting",
      );
      await connection.start();
    },
  });
  requestDaemonRestart = () => {
    void daemon.shutdown("self-update", 0).catch((error) => {
      options.logger.error({ err: error }, "Self-update shutdown failed");
    });
  };
  requestMachineShutdown = async () => {
    await writeMachineSuspensionMarker(options.dataDir);
    sendServerMessage({ type: "machine.shutdown-ack" });
    await daemon.shutdown("machine-shutdown", 0);
  };
  connection.setSessionCloseHandler((reason) =>
    daemon.shutdown(`session-close:${reason}`, 0),
  );

  return {
    daemon,
    eventSink,
    localApi,
    runtimeManager,
    watchManager,
    connectTunnel,
    terminalManager,
    router,
    connection,
  };
}
