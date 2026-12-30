import { Buffer } from "node:buffer";
import {
  CALLER_TOKEN_HEADER,
  callerTokenFor,
} from "@cloudroom/config/caller-proof";
import {
  buildHostDaemonWebSocketAuthorizationHeader,
  buildHostDaemonWebSocketProtocols,
  HOST_DAEMON_PROTOCOL_VERSION,
  hostDaemonDaemonWsMessageSchema,
  hostDaemonRpcCommandTypeSchema,
  hostDaemonServerWsMessageSchema,
  type HostDaemonDaemonWsMessage,
  type HostDaemonServerWsMessage,
  type HostDaemonSessionCloseReason,
  type HostDaemonSessionOpenResponse,
} from "@cloudroom/host-daemon-contract";
import { isLikelySystemSuspensionDelay } from "@cloudroom/process-utils";
import { z } from "zod";
import { normalizeCaughtError, runtimeErrorLogFields } from "./error-utils.js";
import type { HostDaemonLogger } from "./logger.js";
import { ServerResponseError } from "./server-client.js";
import {
  createDefaultReconnectingWebSocket,
  decodeWebSocketMessageData,
  DEFAULT_CONNECTION_TIMEOUT_MS,
  DEFAULT_MAX_RECONNECTION_DELAY,
  DEFAULT_MIN_RECONNECTION_DELAY,
  DEFAULT_RECONNECTION_DELAY_GROW_FACTOR,
  DEFAULT_STARTUP_TIMEOUT_MS,
  OPEN_READY_STATE,
  type CreateReconnectingWebSocket,
  type ReconnectingWebSocketLike,
  type ServerConnectionOptions,
} from "./server-connection-support.js";

export type { CreateReconnectingWebSocket } from "./server-connection-support.js";

export type ServerSessionInvalidationSource =
  | "callTool"
  | "fetchProjectAttachment"
  | "fetchSkillTree"
  | "fetchPluginHostArtifact"
  | "interruptInteractiveRequests"
  | "postEvents"
  | "registerInteractiveRequest";

export interface HandleServerSessionInvalidatedArgs {
  readonly code: "inactive_session";
  readonly observedSessionId: string;
  readonly source: ServerSessionInvalidationSource;
}

type SessionCloseCallback = (
  reason: HostDaemonSessionCloseReason,
) => void | Promise<void>;

const LIMITS = {
  startupPollMs: 1_000,
  maxAwakeStepMs: 10_000,
  terminalHighWaterBytes: 1024 * 1024,
  terminalMaxQueueBytes: 32 * 1024 * 1024,
  terminalDrainDelayMs: 10,
  maxErrorBackoffMs: 60_000,
} as const;

const SERVER_MESSAGE_TAGS = new Set<unknown>(
  hostDaemonServerWsMessageSchema.options.map(
    (schema) => schema.shape.type.value,
  ),
);

const RPC_ENVELOPE_PROBE = z
  .object({
    type: z.literal("host-rpc.request"),
    requestId: z.string().min(1),
    command: z.object({ type: hostDaemonRpcCommandTypeSchema }).passthrough(),
  })
  .passthrough();

function recoverableMessageKey(
  message: HostDaemonDaemonWsMessage,
): string | null {
  switch (message.type) {
    case "connect-tunnel.identity":
      return message.type;
    case "environment-change":
      return `${message.type}\0${message.environmentId}\0${message.change}`;
    case "environment-metadata-change":
      return `${message.type}\0${message.environmentId}`;
    default:
      return null;
  }
}

function describeMalformedFrame(
  payloadLength: number,
  candidate?: unknown,
  validationError?: z.ZodError,
) {
  const shape = candidate as {
    type?: unknown;
    command?: { type?: unknown } | null;
  } | null;
  const cmdProbe = hostDaemonRpcCommandTypeSchema.safeParse(
    shape?.command?.type,
  );
  return {
    commandType: cmdProbe.success ? cmdProbe.data : null,
    issueCodes: validationError
      ? [...new Set(validationError.issues.map((issue) => issue.code))]
      : null,
    messageType: SERVER_MESSAGE_TAGS.has(shape?.type)
      ? (shape?.type as string)
      : null,
    payloadLength,
  };
}

class ReconnectBackoffController {
  private openedAtMs = 0;
  private delayMs = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  markConnected(nowMs = Date.now()): void {
    this.openedAtMs = nowMs;
  }

  cancel(): void {
    if (this.timer === null) return;
    clearTimeout(this.timer);
    this.timer = null;
  }

  trigger(
    socket: ReconnectingWebSocketLike,
    reason: string,
    shouldReconnect: () => boolean,
  ): void {
    if (Date.now() - this.openedAtMs >= LIMITS.maxErrorBackoffMs) {
      this.delayMs = 0;
    }
    this.delayMs = Math.min(
      Math.max(this.delayMs * 2, 1_000),
      LIMITS.maxErrorBackoffMs,
    );
    socket.close(1013, reason);
    if (this.timer !== null) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (shouldReconnect()) {
        socket.reconnect(1013, reason);
      }
    }, this.delayMs);
  }
}

class TerminalOutputQueue {
  private bytes = 0;
  private readonly frames: { bytes: number; payload: string }[] = [];
  private drainTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly logger: HostDaemonLogger,
    private readonly getSocket: () => ReconnectingWebSocketLike | null,
    private readonly onBackpressureOrSendError: (
      socket: ReconnectingWebSocketLike,
      reason: string,
    ) => void,
  ) {}

  get hasPending(): boolean {
    return this.frames.length > 0;
  }

  shouldQueueOutput(socket: ReconnectingWebSocketLike): boolean {
    return (
      this.frames.length > 0 ||
      (socket.bufferedAmount ?? 0) > LIMITS.terminalHighWaterBytes
    );
  }

  enqueue(payload: string): boolean {
    const size = Buffer.byteLength(payload, "utf8");
    if (this.bytes + size > LIMITS.terminalMaxQueueBytes) {
      this.logger.warn(
        {
          maxQueueBytes: LIMITS.terminalMaxQueueBytes,
          pendingBytes: this.bytes,
        },
        "Terminal websocket output queue exceeded its limit",
      );
      this.clear();
      const socket = this.getSocket();
      if (socket) {
        this.onBackpressureOrSendError(socket, "terminal-backpressure");
      }
      return false;
    }
    this.frames.push({ bytes: size, payload });
    this.bytes += size;
    this.scheduleDrain();
    return true;
  }

  flush(bypassHighWater: boolean): void {
    const socket = this.getSocket();
    if (!socket || socket.readyState !== OPEN_READY_STATE) {
      this.clear();
      return;
    }
    while (this.frames.length > 0) {
      if (
        !bypassHighWater &&
        (socket.bufferedAmount ?? 0) > LIMITS.terminalHighWaterBytes
      ) {
        break;
      }
      const head = this.frames[0]!;
      try {
        socket.send(head.payload);
      } catch (err) {
        this.logger.warn(
          { ...runtimeErrorLogFields(err) },
          "Failed to drain terminal websocket output",
        );
        this.onBackpressureOrSendError(socket, "send-failed");
        this.clear();
        return;
      }
      this.frames.shift();
      this.bytes -= head.bytes;
    }

    if (this.frames.length === 0) {
      this.clear();
    } else {
      this.scheduleDrain();
    }
  }

  clear(): void {
    if (this.drainTimer !== null) {
      clearTimeout(this.drainTimer);
      this.drainTimer = null;
    }
    this.frames.length = 0;
    this.bytes = 0;
  }

  private scheduleDrain(): void {
    if (this.drainTimer !== null) return;
    this.drainTimer = setTimeout(() => {
      this.drainTimer = null;
      this.flush(false);
    }, LIMITS.terminalDrainDelayMs);
  }
}

class SessionHeartbeatMonitor {
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastAckMs: number | null = null;
  private lastTickMs: number | null = null;

  constructor(private readonly logger: HostDaemonLogger) {}

  start(
    session: HostDaemonSessionOpenResponse,
    hooks: {
      getSocket: () => ReconnectingWebSocketLike | null;
      onTimeout: (socket: ReconnectingWebSocketLike) => void;
      sendBeat: () => void;
    },
  ): void {
    this.stop();
    const startedAt = Date.now();
    this.lastAckMs = startedAt;
    this.lastTickMs = startedAt;
    this.timer = setInterval(() => {
      this.tick(session, hooks);
    }, session.heartbeatIntervalMs);
  }

  recordAck(): void {
    this.lastAckMs = Date.now();
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.lastAckMs = null;
    this.lastTickMs = null;
  }

  private tick(
    session: HostDaemonSessionOpenResponse,
    hooks: {
      getSocket: () => ReconnectingWebSocketLike | null;
      onTimeout: (socket: ReconnectingWebSocketLike) => void;
      sendBeat: () => void;
    },
  ): void {
    const now = Date.now();
    const socket = hooks.getSocket();
    if (this.lastTickMs !== null) {
      this.compensateForTimerGap(session, socket, now - this.lastTickMs, now);
    }
    this.lastTickMs = now;

    if (!socket || socket.readyState !== OPEN_READY_STATE) return;

    if (
      this.lastAckMs !== null &&
      now - this.lastAckMs > session.leaseTimeoutMs
    ) {
      this.logger.warn(
        {
          lastAcknowledgedAt: this.lastAckMs,
          leaseTimeoutMs: session.leaseTimeoutMs,
          sessionId: session.sessionId,
        },
        "Server heartbeat acknowledgements stopped; reconnecting",
      );
      this.stop();
      hooks.onTimeout(socket);
      return;
    }

    hooks.sendBeat();
  }

  private compensateForTimerGap(
    session: HostDaemonSessionOpenResponse,
    socket: ReconnectingWebSocketLike | null,
    gapMs: number,
    now: number,
  ): void {
    if (gapMs > session.leaseTimeoutMs) {
      this.lastAckMs = now;
    } else if (gapMs > session.heartbeatIntervalMs && this.lastAckMs !== null) {
      this.lastAckMs = Math.min(
        now,
        this.lastAckMs + (gapMs - session.heartbeatIntervalMs),
      );
    }

    const fields = {
      gapMs,
      heartbeatIntervalMs: session.heartbeatIntervalMs,
      leaseTimeoutMs: session.leaseTimeoutMs,
      sessionId: session.sessionId,
      websocketReadyState: socket?.readyState ?? null,
    };
    if (
      isLikelySystemSuspensionDelay({
        gapMs,
        intervalMs: session.heartbeatIntervalMs,
      })
    ) {
      this.logger.info(
        fields,
        "Host daemon resumed after likely system suspension",
      );
    } else if (gapMs > session.leaseTimeoutMs / 2) {
      this.logger.warn(fields, "Host daemon heartbeat timer delayed");
    }
  }
}

class AwakeStartupClock {
  private timer: ReturnType<typeof setInterval> | null = null;
  private awakeMs = 0;
  private lastSampleMs = 0;

  start(timeoutMs: number, onDeadlineReached: () => void): void {
    this.stop();
    this.awakeMs = 0;
    this.lastSampleMs = Date.now();
    this.timer = setInterval(
      () => {
        const now = Date.now();
        const step = now - this.lastSampleMs;
        this.lastSampleMs = now;
        if (step <= LIMITS.maxAwakeStepMs) {
          this.awakeMs += step;
        }
        if (this.awakeMs >= timeoutMs) {
          this.stop();
          onDeadlineReached();
        }
      },
      Math.min(LIMITS.startupPollMs, timeoutMs),
    );
  }

  stop(): void {
    if (this.timer === null) return;
    clearInterval(this.timer);
    this.timer = null;
  }
}

export class ServerConnection {
  private readonly socketFactory: CreateReconnectingWebSocket;
  private readonly startupTimeoutMs: number;
  /** From the server's last heartbeat answer. */
  liteMode = false;
  private readonly backoff = new ReconnectBackoffController();
  private readonly heartbeat: SessionHeartbeatMonitor;
  private readonly terminalQueue: TerminalOutputQueue;
  private readonly pendingRecoverable = new Map<
    string,
    HostDaemonDaemonWsMessage
  >();

  private activeSession: HostDaemonSessionOpenResponse | null = null;
  private machineEnvRevision = -1;
  private socket: ReconnectingWebSocketLike | null = null;
  private stopped = false;
  private closeCallback: SessionCloseCallback | undefined;
  private nonRetryableError: ServerResponseError | null = null;
  private protocolMismatchPending = false;
  private invalidating = false;

  constructor(private readonly options: ServerConnectionOptions) {
    this.socketFactory =
      options.createWebSocket ?? createDefaultReconnectingWebSocket;
    this.startupTimeoutMs =
      options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    this.heartbeat = new SessionHeartbeatMonitor(options.logger);
    this.terminalQueue = new TerminalOutputQueue(
      options.logger,
      () => this.socket,
      (ws, reason) => this.triggerBackoffReconnect(ws, reason),
    );
  }

  get sessionId(): string | null {
    return this.activeSession?.sessionId ?? null;
  }

  setSessionCloseHandler(handler: SessionCloseCallback | undefined): void {
    this.closeCallback = handler;
  }

  start(): Promise<HostDaemonSessionOpenResponse> {
    this.stopped = false;
    return this.connectInitialSession();
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
    this.invalidating = false;
    this.pendingRecoverable.clear();
    this.heartbeat.stop();
    this.clearActiveSession();
    this.backoff.cancel();

    const ws = this.socket;
    this.socket = null;
    if (ws) {
      ws.onmessage = null;
      ws.onclose = null;
      ws.close();
    }
  }

  sendMessage(message: HostDaemonDaemonWsMessage): boolean {
    const frame = hostDaemonDaemonWsMessageSchema.parse(message);
    const key = recoverableMessageKey(frame);
    const ws = this.socket;

    if (!ws || ws.readyState !== OPEN_READY_STATE) {
      if (key !== null) this.pendingRecoverable.set(key, frame);
      return false;
    }

    const serialized = JSON.stringify(frame);
    if (
      frame.type === "terminal.output" &&
      this.terminalQueue.shouldQueueOutput(ws)
    ) {
      return this.terminalQueue.enqueue(serialized);
    }

    if (frame.type === "terminal.exited" && this.terminalQueue.hasPending) {
      this.terminalQueue.flush(true);
      if (this.terminalQueue.hasPending || ws.readyState !== OPEN_READY_STATE) {
        return false;
      }
    }

    try {
      ws.send(serialized);
    } catch (err) {
      this.options.logger.warn(
        { ...runtimeErrorLogFields(err), type: frame.type },
        "Failed to send websocket message",
      );
      this.triggerBackoffReconnect(ws, "send-failed");
      return false;
    }

    if (key !== null) this.pendingRecoverable.delete(key);
    return true;
  }

  handleSessionInvalidated(args: HandleServerSessionInvalidatedArgs): void {
    if (
      this.stopped ||
      this.invalidating ||
      this.activeSession?.sessionId !== args.observedSessionId
    ) {
      return;
    }

    this.invalidating = true;
    this.options.logger.info(
      {
        code: args.code,
        sessionId: args.observedSessionId,
        source: args.source,
      },
      "Server reported inactive daemon session; reconnecting",
    );
    this.heartbeat.stop();
    this.clearActiveSession();
    this.socket?.reconnect(1000, "inactive-session");
  }

  private triggerBackoffReconnect(
    ws: ReconnectingWebSocketLike,
    reason: string,
  ): void {
    this.backoff.trigger(ws, reason, () => !this.stopped && this.socket === ws);
  }

  private async requestNewSession(): Promise<HostDaemonSessionOpenResponse> {
    this.nonRetryableError = null;
    try {
      const opened = await this.options.serverClient.openSession({
        hostId: this.options.hostId,
        instanceId: this.options.instanceId,
        hostName: this.options.hostName,
        dataDir: this.options.dataDir,
        localApiPort: this.options.localApiPort,
        activeThreads: this.options.getActiveThreads?.() ?? [],
        loadedEnvironments: this.options.getLoadedEnvironments?.() ?? [],
      });
      this.activeSession = opened;
      this.machineEnvRevision = opened.machineEnvironment.revision;
      this.options.onMachineEnvironment?.(opened.machineEnvironment);
      return opened;
    } catch (thrown) {
      await this.classifyOpenSessionError(thrown);
      throw thrown;
    }
  }

  private async classifyOpenSessionError(thrown: unknown): Promise<void> {
    if (!(thrown instanceof ServerResponseError)) return;
    if (thrown.code === "protocol_version_mismatch") {
      this.protocolMismatchPending = true;
      const outcome =
        await this.options.protocolSelfUpdater?.handleProtocolMismatch({
          force: thrown.protocolUpdateRetryRequested,
        });
      if (outcome === "updated") {
        await this.options.onSelfUpdateInstalled?.();
      }
      return;
    }
    if (!thrown.retryable) {
      this.nonRetryableError = thrown;
      this.reportRejectedSession(thrown);
    }
  }

  private reportRejectedSession(err: ServerResponseError): void {
    const fields = {
      hostId: this.options.hostId,
      serverUrl: this.options.serverUrl,
      status: err.status,
      code: err.code,
      detail: err.bodyMessage,
    };
    const isAuthRejection = err.status === 401 || err.status === 403;
    this.options.logger.error(
      isAuthRejection
        ? fields
        : { ...fields, daemonProtocolVersion: HOST_DAEMON_PROTOCOL_VERSION },
      isAuthRejection
        ? "Server rejected host credentials — this host is not registered with the server."
        : "Server rejected the daemon session. This usually means the server is running an incompatible protocol version — restart it (e.g. `pnpm dev:restart`).",
    );
  }

  private connectInitialSession(): Promise<HostDaemonSessionOpenResponse> {
    let stagedSessionId: string | null = null;
    let callerProofToken: string | null = null;

    const ws = this.socketFactory(
      async () => {
        const sessionId =
          stagedSessionId ?? (await this.requestNewSession()).sessionId;
        stagedSessionId = null;
        const { serverProofFetch } = this.options;
        callerProofToken = await callerTokenFor(
          this.options.serverUrl,
          serverProofFetch ? { fetch: serverProofFetch } : {},
        );
        return this.buildWebSocketUrl(sessionId);
      },
      {
        minReconnectionDelay: DEFAULT_MIN_RECONNECTION_DELAY,
        maxReconnectionDelay: DEFAULT_MAX_RECONNECTION_DELAY,
        reconnectionDelayGrowFactor: DEFAULT_RECONNECTION_DELAY_GROW_FACTOR,
        connectionTimeout: DEFAULT_CONNECTION_TIMEOUT_MS,
        headers: () => ({
          authorization: buildHostDaemonWebSocketAuthorizationHeader(
            this.options.hostKey,
          ),
          ...this.options.serverHeaders,
          ...(callerProofToken === null
            ? {}
            : { [CALLER_TOKEN_HEADER]: callerProofToken }),
        }),
        maxRetries: Number.POSITIVE_INFINITY,
        protocols: buildHostDaemonWebSocketProtocols(),
        ...(this.options.serverProofFetch && {
          serverProof: {
            dataDir: this.options.dataDir,
            serverUrl: this.options.serverUrl,
          },
        }),
      },
    );
    this.socket = ws;

    return new Promise<HostDaemonSessionOpenResponse>((resolve, reject) => {
      const startupClock = new AwakeStartupClock();
      let settled = false;
      let openedOnce = false;

      const failStartup = (err: unknown): void => {
        if (settled) return;
        settled = true;
        startupClock.stop();
        void this.shutdown();
        reject(normalizeCaughtError(err));
      };

      startupClock.start(this.startupTimeoutMs, () => {
        if (this.protocolMismatchPending) return;
        failStartup(
          new Error(
            `Server connection timed out after ${this.startupTimeoutMs}ms`,
          ),
        );
      });

      ws.onopen = () => {
        this.protocolMismatchPending = false;
        const session = this.activeSession;
        if (!session) {
          failStartup(
            new Error("WebSocket opened before session was available"),
          );
          return;
        }
        startupClock.stop();
        openedOnce = true;
        void this.finalizeSocketOpen(session).then(
          () => {
            if (!settled) {
              settled = true;
              resolve(session);
            }
          },
          (err) => {
            if (!settled) {
              failStartup(err);
              return;
            }
            this.options.logger.error(
              { err, sessionId: session.sessionId },
              "Failed to finish websocket open handling",
            );
          },
        );
      };

      ws.onmessage = (event) => this.processIncomingData(event.data);

      ws.onclose = (event) => {
        this.heartbeat.stop();
        this.clearActiveSession();
        if (openedOnce) {
          this.options.logger.info(
            { code: event.code, reason: event.reason },
            "Disconnected from server",
          );
        } else {
          this.options.logger.warn(
            { code: event.code, reason: event.reason },
            "Waiting for server connection...",
          );
        }
      };

      ws.onerror = (err) => {
        if (openedOnce) {
          this.options.logger.warn({ err }, "WebSocket error");
          return;
        }
        if (this.nonRetryableError) {
          failStartup(this.nonRetryableError);
          return;
        }
        this.options.logger.info(
          { serverUrl: this.options.serverUrl },
          "Waiting for server...",
        );
      };
    });
  }

  private buildWebSocketUrl(sessionId: string): string {
    const endpoint = new URL(this.options.serverUrl);
    endpoint.protocol = endpoint.protocol === "https:" ? "wss:" : "ws:";
    endpoint.pathname = "/internal/ws";
    endpoint.searchParams.set("sessionId", sessionId);
    return endpoint.toString();
  }

  private async finalizeSocketOpen(
    session: HostDaemonSessionOpenResponse,
  ): Promise<void> {
    this.backoff.markConnected();
    this.invalidating = false;
    this.heartbeat.start(session, {
      getSocket: () => this.socket,
      onTimeout: (ws) => ws.reconnect(1013, "heartbeat-ack-timeout"),
      sendBeat: () => {
        this.sendMessage({ type: "heartbeat" });
      },
    });
    this.options.setSession?.(session);
    this.options.logger.info(
      { sessionId: session.sessionId },
      "Connected to server",
    );
    await this.options.onSessionOpened?.(session);
    this.flushRecoverableMessages();
  }

  private flushRecoverableMessages(): void {
    for (const queued of [...this.pendingRecoverable.values()]) {
      if (!this.sendMessage(queued)) return;
    }
  }

  private processIncomingData(rawData: unknown): void {
    const text = decodeWebSocketMessageData(rawData);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.abortForMalformedFrame(describeMalformedFrame(text.length));
      return;
    }

    const decoded = hostDaemonServerWsMessageSchema.safeParse(parsed);
    if (!decoded.success) {
      const summary = describeMalformedFrame(
        text.length,
        parsed,
        decoded.error,
      );
      const rpcEnvelope = RPC_ENVELOPE_PROBE.safeParse(parsed);
      if (rpcEnvelope.success) {
        this.options.logger.warn(summary, "Rejected invalid host RPC command");
        this.sendMessage({
          type: "host-rpc.response",
          requestId: rpcEnvelope.data.requestId,
          commandType: rpcEnvelope.data.command.type,
          ok: false,
          errorCode: "invalid_command",
          errorMessage: "Invalid host RPC command",
        });
        return;
      }
      this.abortForMalformedFrame(summary);
      return;
    }

    this.routeServerFrame(decoded.data);
  }

  private routeServerFrame(frame: HostDaemonServerWsMessage): void {
    switch (frame.type) {
      case "session-close":
        this.onServerCloseDirective(frame.reason);
        return;
      case "machine.shutdown":
        this.runAsyncHandler(
          () => this.options.onMachineShutdown?.(),
          {},
          "Machine shutdown failed",
          "error",
        );
        return;
      case "machine-environment.replace":
        if (frame.environment.revision > this.machineEnvRevision) {
          this.machineEnvRevision = frame.environment.revision;
          this.options.onMachineEnvironment?.(frame.environment);
        }
        return;
      case "heartbeat-ack":
        this.liteMode = frame.liteMode === true;
        if (this.activeSession !== null) this.heartbeat.recordAck();
        return;
      case "host-rpc.request":
        this.runAsyncHandler(
          () => this.options.onHostRpcRequest?.(frame),
          { commandType: frame.command.type },
          "Online host RPC handler failed",
        );
        return;
      case "watch-set.replace":
        this.runAsyncHandler(
          () => this.options.onWatchSetReplace?.(frame),
          { generation: frame.generation },
          "Watch set handler failed",
        );
        return;
      case "connect-shares.replace":
        this.runAsyncHandler(
          () => this.options.onConnectSharesReplace?.(frame),
          { generation: frame.generation },
          "Connect shares handler failed",
        );
        return;
      default:
        this.runAsyncHandler(
          () => this.options.onTerminalMessage?.(frame),
          { type: frame.type },
          "Terminal websocket message handler failed",
        );
    }
  }

  private runAsyncHandler(
    invoke: () => void | Promise<void>,
    extraFields: Record<string, unknown>,
    failureMessage: string,
    severity: "warn" | "error" = "warn",
  ): void {
    void Promise.resolve()
      .then(invoke)
      .catch((err) => {
        this.options.logger[severity](
          { ...extraFields, ...runtimeErrorLogFields(err) },
          failureMessage,
        );
      });
  }

  private onServerCloseDirective(reason: HostDaemonSessionCloseReason): void {
    if (reason === "expired") {
      this.options.logger.info(
        { sessionId: this.activeSession?.sessionId ?? null },
        "Server expired host daemon session; reconnecting",
      );
      this.heartbeat.stop();
      this.clearActiveSession();
      this.socket?.reconnect(1000, "expired");
      return;
    }
    void Promise.resolve(this.closeCallback?.(reason)).catch(() => undefined);
    void this.shutdown().catch((err) => {
      this.options.logger.error(
        { err },
        "Failed to close server-requested websocket connection",
      );
    });
  }

  private abortForMalformedFrame(
    summary: ReturnType<typeof describeMalformedFrame>,
  ): void {
    this.options.logger.error(
      summary,
      "Invalid server websocket message; closing connection",
    );
    void Promise.resolve(this.closeCallback?.("daemon-disconnect")).catch(
      (err) => {
        this.options.logger.error(
          { err },
          "Failed to handle invalid server message shutdown",
        );
      },
    );
    void this.shutdown().catch((err) => {
      this.options.logger.error(
        { err },
        "Failed to close invalid server websocket connection",
      );
    });
  }

  private clearActiveSession(): void {
    this.terminalQueue.clear();
    if (this.activeSession === null) return;
    this.activeSession = null;
    this.options.setSession?.(null);
  }
}
