import { ReconnectingWebSocket } from "@cloudroom/domain/reconnecting-websocket";
import type {
  HostDaemonActiveThread,
  HostDaemonConnectSharesReplaceMessage,
  HostDaemonLoadedEnvironment,
  HostDaemonOnlineRpcRequestMessage,
  HostDaemonServerWsMessage,
  HostDaemonSessionOpenResponse,
  HostDaemonWatchSetReplaceMessage,
} from "@cloudroom/host-daemon-contract";
import type { HostDaemonLogger } from "./logger.js";
import type { ProtocolSelfUpdater } from "./protocol-self-update.js";
import type { FetchFn, ServerClient } from "./server-client.js";
import {
  createNodeWebSocketConstructor,
  type NodeWebSocketHeaders,
  type WebSocketServerProof,
} from "./websocket-constructor.js";

const SOCKET_DEFAULTS = {
  minReconnectMs: 1_000,
  maxReconnectMs: 30_000,
  growthFactor: 2,
  connectTimeoutMs: 10_000,
  startupTimeoutMs: 60_000,
  openState: 1,
} as const;

export const DEFAULT_MIN_RECONNECTION_DELAY = SOCKET_DEFAULTS.minReconnectMs;
export const DEFAULT_MAX_RECONNECTION_DELAY = SOCKET_DEFAULTS.maxReconnectMs;
export const DEFAULT_RECONNECTION_DELAY_GROW_FACTOR =
  SOCKET_DEFAULTS.growthFactor;
export const DEFAULT_CONNECTION_TIMEOUT_MS = SOCKET_DEFAULTS.connectTimeoutMs;
export const DEFAULT_STARTUP_TIMEOUT_MS = SOCKET_DEFAULTS.startupTimeoutMs;
export const OPEN_READY_STATE = SOCKET_DEFAULTS.openState;

export type ReconnectingWebSocketLike = {
  readonly bufferedAmount?: number;
  readonly readyState: number;
  onopen: ((event: any) => void) | null;
  onmessage: ((event: any) => void) | null;
  onclose: ((event: any) => void) | null;
  onerror: ((event: any) => void) | null;
  send: (data: string) => void;
  close: (code?: number, reason?: string) => void;
  reconnect: (code?: number, reason?: string) => void;
};

export type ReconnectingWebSocketConfig = {
  readonly connectionTimeout: number;
  readonly headers?: NodeWebSocketHeaders;
  readonly maxReconnectionDelay: number;
  readonly maxRetries: number;
  readonly minReconnectionDelay: number;
  readonly protocols?: string[];
  readonly reconnectionDelayGrowFactor: number;
  readonly serverProof?: WebSocketServerProof;
};

export type CreateReconnectingWebSocket = (
  urlProvider: () => Promise<string>,
  options: ReconnectingWebSocketConfig,
) => ReconnectingWebSocketLike;

type NonTerminalServerMessage =
  | { type: "heartbeat-ack" }
  | { type: "machine-environment.replace" }
  | { type: "machine.shutdown" }
  | { type: "session-close" }
  | HostDaemonConnectSharesReplaceMessage
  | HostDaemonOnlineRpcRequestMessage
  | HostDaemonWatchSetReplaceMessage;

export type HostDaemonServerTerminalMessage = Exclude<
  HostDaemonServerWsMessage,
  NonTerminalServerMessage
>;

export type ServerConnectionOptions = {
  readonly createWebSocket?: CreateReconnectingWebSocket;
  readonly dataDir: string;
  readonly getActiveThreads?: () =>
    | HostDaemonActiveThread[]
    | Promise<HostDaemonActiveThread[]>;
  readonly getLoadedEnvironments?: () =>
    | HostDaemonLoadedEnvironment[]
    | Promise<HostDaemonLoadedEnvironment[]>;
  readonly hostId: string;
  readonly hostKey: string;
  readonly hostName: string;
  readonly instanceId: string;
  readonly localApiPort: number | null;
  readonly logger: HostDaemonLogger;
  readonly onConnectSharesReplace?: (
    message: HostDaemonConnectSharesReplaceMessage,
  ) => void | Promise<void>;
  readonly onHostRpcRequest?: (
    message: HostDaemonOnlineRpcRequestMessage,
  ) => void | Promise<void>;
  readonly onMachineEnvironment?: (
    environment: HostDaemonSessionOpenResponse["machineEnvironment"],
  ) => void;
  readonly onMachineShutdown?: () => void | Promise<void>;
  readonly onSelfUpdateInstalled?: () => void | Promise<void>;
  readonly onSessionOpened?: (
    session: HostDaemonSessionOpenResponse,
  ) => void | Promise<void>;
  readonly onTerminalMessage?: (
    message: HostDaemonServerTerminalMessage,
  ) => void | Promise<void>;
  readonly onWatchSetReplace?: (
    message: HostDaemonWatchSetReplaceMessage,
  ) => void | Promise<void>;
  readonly protocolSelfUpdater?: ProtocolSelfUpdater;
  readonly serverClient: ServerClient;
  readonly serverHeaders?: Record<string, string>;
  /** Set only when the server shares this data folder: it must prove itself (createServerProofGate). */
  readonly serverProofFetch?: FetchFn;
  readonly serverUrl: string;
  readonly setSession?: (session: HostDaemonSessionOpenResponse | null) => void;
  readonly startupTimeoutMs?: number;
};

export function createDefaultReconnectingWebSocket(
  urlProvider: () => Promise<string>,
  options: ReconnectingWebSocketConfig,
): ReconnectingWebSocketLike {
  const ctor = createNodeWebSocketConstructor(
    options.headers,
    options.serverProof,
  );
  return new ReconnectingWebSocket(urlProvider, options.protocols ?? [], {
    WebSocket: ctor,
    connectionTimeout: options.connectionTimeout,
    maxReconnectionDelay: options.maxReconnectionDelay,
    maxRetries: options.maxRetries,
    minReconnectionDelay: options.minReconnectionDelay,
    reconnectionDelayGrowFactor: options.reconnectionDelayGrowFactor,
  });
}

export function decodeWebSocketMessageData(payload: unknown): string {
  switch (typeof payload) {
    case "string":
      return payload;
    case "object":
      if (Buffer.isBuffer(payload)) return payload.toString("utf8");
      if (Array.isArray(payload))
        return Buffer.concat(payload).toString("utf8");
      return String(payload);
    default:
      return String(payload);
  }
}
