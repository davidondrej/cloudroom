import { Buffer } from "node:buffer";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createCallerProofFetch,
  createCallerProofIssuer,
  SERVER_CHALLENGE_HEADER,
  SERVER_PROOF_HEADER,
} from "@cloudroom/config/caller-proof";
import type { HostDaemonSessionOpenResponse } from "@cloudroom/host-daemon-contract";
import { createDeferredPromise } from "@cloudroom/test-helpers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import type { HostDaemonLogger } from "./logger.js";
import {
  createServerClient,
  createServerProofGate,
  ServerResponseError,
  type FetchFn,
  type ServerClient,
} from "./server-client.js";
import type { ProtocolSelfUpdater } from "./protocol-self-update.js";
import { ServerConnection } from "./server-connection.js";
import type {
  CreateReconnectingWebSocket,
  ReconnectingWebSocketLike,
} from "./server-connection-support.js";

interface CreateServerClientFixtureArgs {
  heartbeatIntervalMs?: number;
  leaseTimeoutMs?: number;
  sessionIds?: string[];
  openSessionError?: Error;
}

interface CreateWebSocketFixtureArgs {
  autoReconnect?: boolean;
}

interface ConnectionFixtureArgs extends CreateServerClientFixtureArgs {
  autoReconnect?: boolean;
  serverHeaders?: Record<string, string>;
  protocolSelfUpdater?: ProtocolSelfUpdater;
  onSelfUpdateInstalled?: () => void | Promise<void>;
  onMachineShutdown?: () => void | Promise<void>;
  onMachineEnvironment?: (
    environment: HostDaemonSessionOpenResponse["machineEnvironment"],
  ) => void;
  startupTimeoutMs?: number;
}

interface CreateSessionArgs {
  heartbeatIntervalMs: number;
  leaseTimeoutMs: number;
  sessionId: string;
}

function createLogger() {
  return {
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  } satisfies HostDaemonLogger;
}

function createSession(args: CreateSessionArgs): HostDaemonSessionOpenResponse {
  return {
    heartbeatIntervalMs: args.heartbeatIntervalMs,
    machineEnvironment: { revision: 0, entries: [] },
    leaseTimeoutMs: args.leaseTimeoutMs,
    retiredEnvironmentIds: [],
    connectShares: { generation: 0, ports: [] },
    pluginHostGenerations: [],
    sessionId: args.sessionId,
    watchSet: {
      generation: 0,
      threadStorageTargets: [],
      workspaceTargets: [],
    },
  };
}

function createServerClientFixture(args: CreateServerClientFixtureArgs = {}) {
  const sessionIds = args.sessionIds ?? ["session-1"];
  let sessionIndex = 0;
  const openSession = vi.fn(async () => {
    if (args.openSessionError) {
      throw args.openSessionError;
    }
    const sessionId = sessionIds[sessionIndex] ?? sessionIds.at(-1);
    sessionIndex += 1;
    if (!sessionId) {
      throw new Error("Expected at least one test session ID");
    }
    return createSession({
      heartbeatIntervalMs: args.heartbeatIntervalMs ?? 5_000,
      leaseTimeoutMs: args.leaseTimeoutMs ?? 30_000,
      sessionId,
    });
  });
  const unused = async () => {
    throw new Error("Unexpected server client call");
  };
  const serverClient = {
    openSession,
    fetchProjectAttachment: unused,
    fetchSkillTree: unused,
    fetchPluginHostArtifact: unused,
    postEvents: unused,
    callTool: unused,
    registerInteractiveRequest: unused,
    interruptInteractiveRequests: unused,
    reportThreadMemoryLimit: unused,
  } satisfies ServerClient;

  return {
    openSession,
    serverClient,
  };
}

function createWebSocketFixture(args: CreateWebSocketFixtureArgs = {}) {
  const sockets: ReconnectingWebSocketLike[] = [];
  const bufferedAmounts = new Map<ReconnectingWebSocketLike, number>();
  const headers: Array<Record<string, string> | undefined> = [];
  const createWebSocket: CreateReconnectingWebSocket = (
    urlProvider,
    options,
  ) => {
    headers.push(
      typeof options.headers === "function"
        ? options.headers()
        : options.headers,
    );
    let readyState = 0;
    const socket: ReconnectingWebSocketLike = {
      get bufferedAmount() {
        return bufferedAmounts.get(socket) ?? 0;
      },
      get readyState() {
        return readyState;
      },
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      send: vi.fn(),
      close: vi.fn(() => {
        readyState = 3;
      }),
      reconnect: vi.fn(() => {
        if (args.autoReconnect === false) {
          return;
        }
        readyState = 3;
        socket.onclose?.({ code: 1000, reason: "test-reconnect" });
        void openSocket().catch((error) => socket.onerror?.(error));
      }),
    };

    async function openSocket(): Promise<void> {
      await urlProvider();
      queueMicrotask(() => {
        readyState = 1;
        socket.onopen?.({ type: "open" });
      });
    }

    bufferedAmounts.set(socket, 0);
    sockets.push(socket);
    void openSocket().catch((error) => socket.onerror?.(error));
    return socket;
  };

  return {
    createWebSocket,
    headers,
    setBufferedAmount(socket: ReconnectingWebSocketLike, bytes: number) {
      bufferedAmounts.set(socket, bytes);
    },
    sockets,
  };
}

function createConnectionFixture(args: ConnectionFixtureArgs = {}) {
  const logger = createLogger();
  const serverClient = createServerClientFixture(args);
  const webSocket = createWebSocketFixture({
    autoReconnect: args.autoReconnect,
  });
  const setSession = vi.fn();
  const connection = new ServerConnection({
    dataDir: "/tmp/bb-server-connection-test",
    hostId: "host-server-connection-test",
    hostKey: "host-key-server-connection-test",
    hostName: "Server Connection Test Host",
    instanceId: "instance-server-connection-test",
    localApiPort: 38_887,
    logger,
    ...(args.serverHeaders !== undefined
      ? { serverHeaders: args.serverHeaders }
      : {}),
    serverClient: serverClient.serverClient,
    serverUrl: "http://127.0.0.1:3334",
    protocolSelfUpdater: args.protocolSelfUpdater,
    onSelfUpdateInstalled: args.onSelfUpdateInstalled,
    onMachineShutdown: args.onMachineShutdown,
    onMachineEnvironment: args.onMachineEnvironment,
    startupTimeoutMs: args.startupTimeoutMs,
    setSession,
    createWebSocket: webSocket.createWebSocket,
  });

  return {
    connection,
    logger,
    openSession: serverClient.openSession,
    setSession,
    webSocket,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("ServerConnection", () => {
  it("applies initial and replacement machine environments, ignores stale updates and resets revisions after reconnect", async () => {
    const onMachineEnvironment = vi.fn();
    const { connection, webSocket } = createConnectionFixture({
      onMachineEnvironment,
      sessionIds: ["first", "second"],
    });
    try {
      await connection.start();
      expect(onMachineEnvironment).toHaveBeenLastCalledWith({
        revision: 0,
        entries: [],
      });
      const socket = webSocket.sockets[0];
      if (!socket) throw new Error("Expected test socket");
      const send = (revision: number) =>
        socket.onmessage?.({
          data: JSON.stringify({
            type: "machine-environment.replace",
            environment: { revision, entries: [] },
          }),
        });
      send(3);
      send(2);
      expect(onMachineEnvironment).toHaveBeenCalledTimes(2);
      expect(onMachineEnvironment).toHaveBeenLastCalledWith({
        revision: 3,
        entries: [],
      });
      socket.reconnect();
      await vi.waitFor(() => expect(connection.sessionId).toBe("second"));
      send(1);
      expect(onMachineEnvironment).toHaveBeenLastCalledWith({
        revision: 1,
        entries: [],
      });
    } finally {
      await connection.shutdown();
    }
  });

  it("dispatches the machine shutdown command", async () => {
    const onMachineShutdown = vi.fn(async () => undefined);
    const { connection, webSocket } = createConnectionFixture({
      onMachineShutdown,
    });
    await connection.start();
    const socket = webSocket.sockets[0];
    if (!socket) throw new Error("Expected test socket");

    socket.onmessage?.({
      data: JSON.stringify({
        type: "machine.shutdown",
      }),
    });

    await vi.waitFor(() => {
      expect(onMachineShutdown).toHaveBeenCalledOnce();
    });
    await connection.shutdown();
  });

  it("runs protocol self-update handling only for protocol mismatch rejection", async () => {
    const handleProtocolMismatch = vi.fn(async () => "updated" as const);
    const onSelfUpdateInstalled = vi.fn();
    const protocolError = new ServerResponseError({
      action: "open session",
      bodyMessage: "protocol mismatch",
      code: "protocol_version_mismatch",
      retryable: false,
      status: 400,
      statusText: "Bad Request",
    });
    const { connection } = createConnectionFixture({
      openSessionError: protocolError,
      protocolSelfUpdater: { handleProtocolMismatch },
      onSelfUpdateInstalled,
    });

    void connection.start();
    await vi.waitFor(() => {
      expect(handleProtocolMismatch).toHaveBeenCalledOnce();
      expect(handleProtocolMismatch).toHaveBeenCalledWith({ force: false });
      expect(onSelfUpdateInstalled).toHaveBeenCalledOnce();
    });
    await connection.shutdown();
  });

  it("forces a self-update attempt when the server accepted a user retry", async () => {
    const handleProtocolMismatch = vi.fn(async () => "failed" as const);
    const protocolError = new ServerResponseError({
      action: "open session",
      bodyMessage: "protocol mismatch",
      code: "protocol_version_mismatch",
      protocolUpdateRetryRequested: true,
      retryable: false,
      status: 400,
      statusText: "Bad Request",
    });
    const { connection } = createConnectionFixture({
      openSessionError: protocolError,
      protocolSelfUpdater: { handleProtocolMismatch },
    });

    void connection.start();
    await vi.waitFor(() => {
      expect(handleProtocolMismatch).toHaveBeenCalledWith({ force: true });
    });
    await connection.shutdown();
  });

  it("keeps retrying after a protocol update failure instead of timing out startup", async () => {
    vi.useFakeTimers();
    const handleProtocolMismatch = vi.fn(async () => "failed" as const);
    const protocolError = new ServerResponseError({
      action: "open session",
      bodyMessage: "protocol mismatch",
      code: "protocol_version_mismatch",
      retryable: false,
      status: 400,
      statusText: "Bad Request",
    });
    const { connection, webSocket } = createConnectionFixture({
      openSessionError: protocolError,
      protocolSelfUpdater: { handleProtocolMismatch },
      startupTimeoutMs: 100,
    });

    void connection.start();
    await vi.advanceTimersByTimeAsync(200);

    expect(handleProtocolMismatch).toHaveBeenCalledOnce();
    expect(webSocket.sockets[0]?.close).not.toHaveBeenCalled();
    await connection.shutdown();
  });

  it("adds the machine credential to WS dial headers only when configured", async () => {
    const configured = createConnectionFixture({
      serverHeaders: {
        "x-bb-connect-machine": "bbcm_machine",
        "x-test-access": "opaque",
      },
    });
    const plain = createConnectionFixture();
    try {
      await configured.connection.start();
      await plain.connection.start();
      expect(configured.webSocket.headers[0]).toEqual({
        authorization: "Bearer host-key-server-connection-test",
        "x-bb-connect-machine": "bbcm_machine",
        "x-test-access": "opaque",
      });
      expect(plain.webSocket.headers[0]).toEqual({
        authorization: "Bearer host-key-server-connection-test",
      });
    } finally {
      await configured.connection.shutdown();
      await plain.connection.shutdown();
    }
  });

  it("logs delayed heartbeat timer ticks without logging normal heartbeats", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { connection, logger, webSocket } = createConnectionFixture({
      heartbeatIntervalMs: 5_000,
      leaseTimeoutMs: 30_000,
    });
    try {
      await connection.start();
      const socket = webSocket.sockets[0];
      if (!socket) {
        throw new Error("Expected test socket");
      }

      await vi.advanceTimersByTimeAsync(5_000);
      expect(socket.send).toHaveBeenCalledWith(
        JSON.stringify({ type: "heartbeat" }),
      );
      expect(logger.warn).not.toHaveBeenCalled();

      vi.setSystemTime(25_000);
      await vi.advanceTimersByTimeAsync(5_000);

      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          heartbeatIntervalMs: 5_000,
          leaseTimeoutMs: 30_000,
          sessionId: "session-1",
          websocketReadyState: 1,
        }),
        "Host daemon heartbeat timer delayed",
      );
    } finally {
      await connection.shutdown();
    }
  });

  it("reports a system-suspension gap without calling it a heartbeat stall", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { connection, logger, webSocket } = createConnectionFixture({
      heartbeatIntervalMs: 5_000,
      leaseTimeoutMs: 30_000,
    });
    try {
      await connection.start();
      await vi.advanceTimersByTimeAsync(5_000);

      vi.setSystemTime(300_000);
      await vi.advanceTimersByTimeAsync(5_000);

      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.anything(),
        "Host daemon heartbeat timer delayed",
      );
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ gapMs: 300_000 }),
        "Host daemon resumed after likely system suspension",
      );
      expect(webSocket.sockets[0]?.reconnect).not.toHaveBeenCalled();
    } finally {
      await connection.shutdown();
    }
  });

  it("grants a fresh acknowledgement lease after a shorter heartbeat delay", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { connection, logger, webSocket } = createConnectionFixture({
      heartbeatIntervalMs: 5_000,
      leaseTimeoutMs: 30_000,
    });
    try {
      await connection.start();
      const socket = webSocket.sockets[0];
      if (!socket) {
        throw new Error("Expected test socket");
      }

      await vi.advanceTimersByTimeAsync(5_000);
      vi.setSystemTime(35_000);
      await vi.advanceTimersByTimeAsync(5_000);

      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ gapMs: 35_000 }),
        "Host daemon heartbeat timer delayed",
      );
      expect(socket.reconnect).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(30_000);
      expect(socket.reconnect).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(socket.reconnect).toHaveBeenCalledWith(
        1013,
        "heartbeat-ack-timeout",
      );
    } finally {
      await connection.shutdown();
    }
  });

  it("does not trigger heartbeat-ack-timeout after a local timer delay shorter than the lease", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { connection, logger, webSocket } = createConnectionFixture({
      heartbeatIntervalMs: 5_000,
      leaseTimeoutMs: 30_000,
    });
    try {
      await connection.start();
      const socket = webSocket.sockets[0];
      if (!socket) {
        throw new Error("Expected test socket");
      }

      // Ack at t=5s, then another heartbeat at t=10s followed by a 26s local stall
      // (<30s lease) where timers run before the poll phase reads buffered acks.
      await vi.advanceTimersByTimeAsync(5_000);
      socket.onmessage?.({ data: JSON.stringify({ type: "heartbeat-ack" }) });
      await vi.advanceTimersByTimeAsync(5_000);
      vi.setSystemTime(31_000);
      await vi.advanceTimersByTimeAsync(5_000);

      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ gapMs: 26_000 }),
        "Host daemon heartbeat timer delayed",
      );
      expect(socket.reconnect).not.toHaveBeenCalled();

      // Genuine server silence across unblocked ticks still reconnects after the lease.
      await vi.advanceTimersByTimeAsync(20_000);
      expect(socket.reconnect).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(socket.reconnect).toHaveBeenCalledWith(
        1013,
        "heartbeat-ack-timeout",
      );
    } finally {
      await connection.shutdown();
    }
  });

  it("reconnects when server heartbeat acknowledgements stop", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { connection, logger, webSocket } = createConnectionFixture({
      heartbeatIntervalMs: 5_000,
      leaseTimeoutMs: 30_000,
    });
    try {
      await connection.start();
      const socket = webSocket.sockets[0];
      if (!socket) {
        throw new Error("Expected test socket");
      }

      await vi.advanceTimersByTimeAsync(25_000);
      socket.onmessage?.({ data: JSON.stringify({ type: "heartbeat-ack" }) });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(socket.reconnect).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(5_000);
      expect(socket.reconnect).toHaveBeenCalledWith(
        1013,
        "heartbeat-ack-timeout",
      );
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          lastAcknowledgedAt: 25_000,
          leaseTimeoutMs: 30_000,
          sessionId: "session-1",
        }),
        "Server heartbeat acknowledgements stopped; reconnecting",
      );
    } finally {
      await connection.shutdown();
    }
  });

  it("queues output above high water and flushes it before lifecycle messages", async () => {
    vi.useFakeTimers();
    const { connection, webSocket } = createConnectionFixture();
    try {
      await connection.start();
      const socket = webSocket.sockets[0];
      if (!socket) {
        throw new Error("Expected test socket");
      }
      webSocket.setBufferedAmount(socket, 2 * 1024 * 1024);
      const output = {
        type: "terminal.output" as const,
        terminalId: "term-1",
        chunk: {
          seq: 0,
          dataBase64: Buffer.from("hello").toString("base64"),
        },
      };
      const exited = {
        type: "terminal.exited" as const,
        terminalId: "term-1",
        exitCode: 0,
        closeReason: "user" as const,
      };

      expect(connection.sendMessage(output)).toBe(true);
      expect(socket.send).not.toHaveBeenCalled();

      expect(connection.sendMessage(exited)).toBe(true);
      expect(socket.send).toHaveBeenNthCalledWith(1, JSON.stringify(output));
      expect(socket.send).toHaveBeenNthCalledWith(2, JSON.stringify(exited));
    } finally {
      await connection.shutdown();
    }
  });

  it.each([
    ["send-failed", false, 1],
    ["terminal-backpressure", true, 1],
    ["send-failed", false, 3],
  ] as const)(
    "reconnects after a growing delay instead of closing for good on %s (backed up: %s, failures: %i)",
    async (reason, backedUp, failures) => {
      vi.useFakeTimers();
      const { connection, webSocket } = createConnectionFixture();
      try {
        await connection.start();
        const socket = webSocket.sockets[0];
        if (!socket) {
          throw new Error("Expected test socket");
        }
        if (backedUp) {
          webSocket.setBufferedAmount(socket, 2 * 1024 * 1024);
        } else {
          vi.mocked(socket.send).mockImplementation(() => {
            throw new Error("send failed");
          });
        }
        const dataBase64 = Buffer.alloc(48 * 1024).toString("base64");
        let seq = 0;
        for (let failure = 0; failure < failures; failure += 1) {
          while (
            seq < 1_000 * (failure + 1) &&
            connection.sendMessage({
              type: "terminal.output",
              terminalId: "term-1",
              chunk: { seq: seq++, dataBase64 },
            })
          ) {}
          expect(socket.close).toHaveBeenLastCalledWith(1013, reason);
          await vi.advanceTimersByTimeAsync(1_000 * 2 ** failure - 1);
          expect(socket.reconnect).toHaveBeenCalledTimes(failure);
          await vi.advanceTimersByTimeAsync(1);
          expect(socket.reconnect).toHaveBeenLastCalledWith(1013, reason);
          expect(socket.reconnect).toHaveBeenCalledTimes(failure + 1);
          expect(connection.sessionId).not.toBeNull();
        }
      } finally {
        await connection.shutdown();
      }
    },
  );

  it("rejects a malformed host RPC command without disconnecting", async () => {
    const { connection, logger, setSession, webSocket } =
      createConnectionFixture();
    try {
      await connection.start();
      const socket = webSocket.sockets[0];
      if (!socket) {
        throw new Error("Expected test socket");
      }

      socket.onmessage?.({
        data: JSON.stringify({
          type: "host-rpc.request",
          requestId: "invalid-transcription",
          command: {
            type: "thread.stop",
            intent: "interrupt",
            environmentId: "",
            threadId: "",
          },
        }),
      });

      expect(socket.send).toHaveBeenCalledWith(
        JSON.stringify({
          type: "host-rpc.response",
          requestId: "invalid-transcription",
          commandType: "thread.stop",
          ok: false,
          errorCode: "invalid_command",
          errorMessage: "Invalid host RPC command",
        }),
      );
      expect(socket.close).not.toHaveBeenCalled();
      expect(setSession).not.toHaveBeenLastCalledWith(null);
      expect(logger.warn).toHaveBeenCalledWith(
        {
          commandType: "thread.stop",
          issueCodes: ["too_small"],
          messageType: "host-rpc.request",
          payloadLength: expect.any(Number),
        },
        "Rejected invalid host RPC command",
      );
    } finally {
      await connection.shutdown();
    }
  });

  const secretRpc = {
    type: "host-rpc.request",
    // UUID-shaped secret: a valid request ID can still be private.
    requestId: "5ec2e7aa-0000-4000-8000-5ec2e7aa5ec2",
    command: { type: "thread.stop", "sk-secret-key": true },
  };
  it.each([
    ["invalid JSON", "OPENAI_API_KEY=sk-secret-value", null, null, null],
    [
      "an unknown type",
      JSON.stringify({ type: "sk-secret-value", env: { KEY: "sk-secret" } }),
      null,
      ["invalid_union"],
      null,
    ],
    [
      "a secret property name",
      JSON.stringify({ type: "heartbeat-ack", "sk-secret-value": true }),
      null,
      ["unrecognized_keys"],
      "heartbeat-ack",
    ],
    [
      "a rejected RPC command",
      JSON.stringify(secretRpc),
      "thread.stop",
      ["invalid_union"],
      "host-rpc.request",
    ],
  ])(
    "logs %s without its payload",
    async (_label, data, commandType, issueCodes, messageType) => {
      const logFields = {
        commandType,
        issueCodes,
        messageType,
        payloadLength: data.length,
      };
      const { connection, logger, webSocket } = createConnectionFixture();
      try {
        await connection.start();
        const socket = webSocket.sockets[0];
        socket?.onmessage?.({ data });

        if (data.includes(secretRpc.requestId)) {
          expect(logger.warn).toHaveBeenCalledWith(
            logFields,
            "Rejected invalid host RPC command",
          );
          expect(socket?.send).toHaveBeenCalledWith(
            expect.stringContaining(secretRpc.requestId),
          );
          expect(socket?.close).not.toHaveBeenCalled();
        } else {
          expect(logger.error).toHaveBeenCalledWith(
            logFields,
            "Invalid server websocket message; closing connection",
          );
          await vi.waitFor(() => expect(socket?.close).toHaveBeenCalled());
        }
        const logged = JSON.stringify(
          Object.values(logger).flatMap((log) => log.mock.calls),
          (_key, value: unknown) =>
            value instanceof Error
              ? { ...value, message: value.message, stack: value.stack }
              : value,
        );
        expect(logged).not.toMatch(/OPENAI|sk-secret|5ec2e7aa/);
      } finally {
        await connection.shutdown();
      }
    },
  );

  it("deduplicates inactive-session invalidation and reconnects only the current session", async () => {
    const { connection, logger, setSession, webSocket } =
      createConnectionFixture({
        autoReconnect: false,
      });
    try {
      await connection.start();
      const socket = webSocket.sockets[0];
      if (!socket) {
        throw new Error("Expected test socket");
      }

      connection.handleSessionInvalidated({
        code: "inactive_session",
        observedSessionId: "stale-session",
        source: "postEvents",
      });
      expect(socket.reconnect).not.toHaveBeenCalled();

      connection.handleSessionInvalidated({
        code: "inactive_session",
        observedSessionId: "session-1",
        source: "postEvents",
      });
      connection.handleSessionInvalidated({
        code: "inactive_session",
        observedSessionId: "session-1",
        source: "postEvents",
      });

      expect(socket.reconnect).toHaveBeenCalledTimes(1);
      expect(socket.reconnect).toHaveBeenCalledWith(1000, "inactive-session");
      expect(setSession).toHaveBeenLastCalledWith(null);
      expect(logger.info).toHaveBeenCalledWith(
        {
          code: "inactive_session",
          sessionId: "session-1",
          source: "postEvents",
        },
        "Server reported inactive daemon session; reconnecting",
      );
    } finally {
      await connection.shutdown();
    }
  });
});

describe("ServerConnection to the server that shares its data folder (#4456)", () => {
  const HOST_KEY = "Bearer fake-host-key";
  const cleanups: (() => Promise<unknown> | void)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function tempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "bb-server-proof-"));
    cleanups.push(() => rm(dir, { force: true, recursive: true }));
    return dir;
  }

  // A throwaway loopback server. It signs with the key of `httpKeyDir` and
  // `webSocketKeyDir`; one left out answers unsigned.
  async function loopbackServer(args: {
    // How the first /health goes: its connection drops, it never answers, or it answers after 300 ms.
    firstHealth?: "drop" | "slow" | "stall";
    httpKeyDir?: string;
    port?: number;
    webSocketKeyDir?: string;
  }) {
    const sign = async (dir: string | undefined) => {
      if (dir === undefined) return () => null;
      const issuer = await createCallerProofIssuer({ dataDir: dir });
      return (request: IncomingMessage) =>
        issuer.serverProof(
          request.headers[SERVER_CHALLENGE_HEADER] as string | undefined,
          request.socket,
        );
    };
    const [signHttp, signWebSocket] = await Promise.all([
      sign(args.httpKeyDir),
      sign(args.webSocketKeyDir),
    ]);
    const seen = { bearers: [] as string[], healthChecks: 0, sockets: 0 };
    const asked = createDeferredPromise<void>();
    const server = createServer(function reply(
      request,
      response,
      late = false,
    ) {
      asked.resolve();
      if (
        !late &&
        request.url === "/health" &&
        (seen.healthChecks += 1) === 1
      ) {
        if (args.firstHealth === "drop") return request.socket.destroy();
        if (args.firstHealth === "stall") return;
        if (args.firstHealth === "slow")
          return void setTimeout(() => reply(request, response, true), 300);
      }
      if (request.headers.authorization)
        seen.bearers.push(request.headers.authorization);
      const proof = signHttp(request);
      if (proof !== null) response.setHeader(SERVER_PROOF_HEADER, proof);
      const body =
        request.url === "/internal/session/open"
          ? createSession({
              heartbeatIntervalMs: 60_000,
              leaseTimeoutMs: 120_000,
              sessionId: "session-1",
            })
          : { ok: true };
      response
        .writeHead(request.url === "/internal/session/open" ? 201 : 200, {
          "content-type": "application/json",
        })
        .end(JSON.stringify(body));
    });
    const wss = new WebSocketServer({ noServer: true });
    const handshakeProofs = new WeakMap<IncomingMessage, string | null>();
    wss.on("headers", (headers, request) => {
      const proof = handshakeProofs.get(request);
      if (proof) headers.push(`${SERVER_PROOF_HEADER}: ${proof}`);
    });
    server.on("upgrade", (request, socket, head) => {
      if (request.headers.authorization)
        seen.bearers.push(request.headers.authorization);
      handshakeProofs.set(request, signWebSocket(request));
      wss.handleUpgrade(request, socket, head, () => {
        seen.sockets += 1;
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(args.port ?? 0, "127.0.0.1", resolve),
    );
    const port = (server.address() as { port: number }).port;
    const close = async () => {
      for (const client of wss.clients) client.terminate();
      wss.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    };
    cleanups.push(close);
    return {
      asked: asked.promise,
      close,
      port,
      seen,
      url: `http://127.0.0.1:${port}`,
    };
  }

  function connect(
    serverUrl: string,
    dataDir: string,
    {
      onSessionOpened = () => {},
      sharesDataDir = true,
      startupTimeoutMs = 1_500,
    } = {},
  ) {
    const plain: FetchFn = (input, init) =>
      fetch(input, { ...init, redirect: "error" });
    const serverProofFetch = sharesDataDir
      ? createServerProofGate(serverUrl, dataDir, plain)
      : undefined;
    const logger = createLogger();
    const connection = new ServerConnection({
      dataDir,
      hostId: "host-1",
      hostKey: "fake-host-key",
      hostName: "test-host",
      instanceId: "instance-1",
      localApiPort: null,
      logger,
      onSessionOpened,
      serverClient: createServerClient({
        fetchFn: createCallerProofFetch(serverProofFetch ?? plain),
        getSessionId: () => "session-1",
        hostKey: "fake-host-key",
        logger,
        serverUrl,
      }),
      serverProofFetch,
      serverUrl,
      startupTimeoutMs,
    });
    cleanups.push(() => connection.shutdown());
    return connection;
  }

  it("gives a server that can't prove it no host key and no session", async () => {
    const dataDir = await tempDir();
    // Another Cloudroom's key: it signs, but not for this data folder.
    const other = await loopbackServer({
      httpKeyDir: await tempDir(),
      webSocketKeyDir: await tempDir(),
    });
    const connection = connect(other.url, dataDir);

    await expect(connection.start()).rejects.toThrow(/timed out/u);
    expect(other.seen).toMatchObject({ bearers: [], sockets: 0 });
  });

  it("opens no session over a WebSocket handshake that can't prove it", async () => {
    const dataDir = await tempDir();
    const server = await loopbackServer({ httpKeyDir: dataDir });
    const onSessionOpened = vi.fn();
    const connection = connect(server.url, dataDir, { onSessionOpened });

    await expect(connection.start()).rejects.toThrow(/timed out/u);
    expect(onSessionOpened).not.toHaveBeenCalled();
  });

  it("connects to its own server, and back to it after a restart, never to a program that took the port meanwhile", async () => {
    const dataDir = await tempDir();
    const first = await loopbackServer({
      httpKeyDir: dataDir,
      webSocketKeyDir: dataDir,
    });
    const reopened = createDeferredPromise<void>();
    const onSessionOpened = vi.fn(() => {
      if (onSessionOpened.mock.calls.length === 2) reopened.resolve();
    });
    const connection = connect(first.url, dataDir, { onSessionOpened });
    await expect(connection.start()).resolves.toMatchObject({
      sessionId: "session-1",
    });
    expect(first.seen.bearers).toContain(HOST_KEY);

    await first.close();
    const squatter = await loopbackServer({ port: first.port });
    await squatter.asked;
    await squatter.close();
    expect(squatter.seen).toMatchObject({ bearers: [], sockets: 0 });

    const restarted = await loopbackServer({
      httpKeyDir: dataDir,
      port: first.port,
      webSocketKeyDir: dataDir,
    });
    await reopened.promise;
    expect(restarted.seen.bearers).toContain(HOST_KEY);
  }, 25_000);

  it("gives up on a stalled /health after its deadline and connects on the next try", async () => {
    const dataDir = await tempDir();
    const server = await loopbackServer({
      firstHealth: "stall",
      httpKeyDir: dataDir,
      webSocketKeyDir: dataDir,
    });
    const connection = connect(server.url, dataDir, {
      startupTimeoutMs: 12_000,
    });

    await expect(connection.start()).resolves.toMatchObject({
      sessionId: "session-1",
    });
    expect(server.seen.bearers).toContain(HOST_KEY);
  }, 20_000);

  it("enrolls on first launch when one /health probe drops, sending the enroll key once", async () => {
    const dataDir = await tempDir();
    const server = await loopbackServer({
      firstHealth: "drop",
      httpKeyDir: dataDir,
    });
    const gate = createServerProofGate(server.url, dataDir, fetch);

    const response = await gate(`${server.url}/internal/hosts/enroll`, {
      headers: { authorization: "Bearer fake-enroll-key" },
      method: "POST",
    });
    expect(response.ok).toBe(true);
    expect(server.seen).toMatchObject({
      bearers: ["Bearer fake-enroll-key"],
      healthChecks: 2,
    });
  });

  it("enrolls on first launch through a /health slower than the normal deadline, given no deadline", async () => {
    const dataDir = await tempDir();
    // /health answers after 300 ms: a 200 ms deadline (standing in for the 5 s one) gives up, none waits.
    const enroll = async (deadlineMs: number | null) => {
      const server = await loopbackServer({
        firstHealth: "slow",
        httpKeyDir: dataDir,
      });
      const gate = createServerProofGate(
        server.url,
        dataDir,
        fetch,
        deadlineMs,
      );
      const response = await gate(`${server.url}/internal/hosts/enroll`, {
        headers: { authorization: "Bearer fake-enroll-key" },
        method: "POST",
      }).catch((caught: unknown) => caught);
      return { response, seen: server.seen };
    };
    const short = await enroll(200);
    expect(String(short.response)).toMatch(/fetch failed/u);
    expect(short.seen.bearers).toEqual([]);
    const long = await enroll(null);
    expect(long.response).toMatchObject({ ok: true });
    expect(long.seen).toMatchObject({
      bearers: ["Bearer fake-enroll-key"],
      healthChecks: 1,
    });
  });

  it("keeps connecting a joined or tunneled machine's loopback server as before", async () => {
    const tunnel = await loopbackServer({});
    const connection = connect(tunnel.url, await tempDir(), {
      sharesDataDir: false,
    });

    await expect(connection.start()).resolves.toMatchObject({
      sessionId: "session-1",
    });
    expect(tunnel.seen.bearers).toContain(HOST_KEY);
  });
});
