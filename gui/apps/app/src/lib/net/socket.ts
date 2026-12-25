import {
  type ChangedMessage,
  type ClientMessage,
  pongMessageLenientSchema,
  type RealtimeSubscriptionTarget,
  realtimeSubscriptionTargetKey,
} from "@cloudroom/domain";
import { ReconnectingWebSocket } from "@cloudroom/domain/reconnecting-websocket";
import {
  type PluginSignal,
  pluginSignalLenientSchema,
  serverMessageLenientSchema,
  type ThreadOpenFile,
  type ThreadOpenSignal,
  threadOpenSignalLenientSchema,
  type ThreadPaneActionSignal,
  threadPaneActionSignalLenientSchema,
} from "@cloudroom/server-contract";
import { notePerfWsMessage, recordSlowWork } from "@/lib/perf";
import {
  isDocumentVisible,
  subscribeToDocumentVisibility,
} from "@/lib/shell/visibility";
import { buildBrowserWebSocketUrl } from "./socket-url";

/*
 * The states of the live socket, and what each event does:
 *
 * - Off (no socket): `connect` opens one. `runWithoutSocket` counts as connected for good.
 * - Connecting or lost (socket, not open): it retries by itself. Shown again or back online: replace it, unless a try
 *   is running.
 * - Open: subscriptions sent, pings run while the page is visible. Shown again or back online: ping now.
 * - Open, waiting for a pong: any message ends the wait. Too late, or closed meanwhile: replace it.
 *
 * Replacing first cuts the old socket's handlers, so its late events can't touch the new one.
 */

const PING_EVERY_MS = 25_000;
const PONG_WAIT_MS = 5_000;

const RECONNECT = {
  minReconnectionDelay: 1_000,
  maxReconnectionDelay: 30_000,
  reconnectionDelayGrowFactor: 1.5,
  connectionTimeout: 10_000,
  maxRetries: Number.POSITIVE_INFINITY,
};

export type WebSocketConnectionState =
  | "connected"
  | "connecting"
  | "reconnecting";

type ConnectedEvent =
  | { reconnected: false }
  | { disconnectedAt: number; reconnected: true };

class Listeners<T extends unknown[]> {
  private readonly all = new Set<(...args: T) => void>();

  readonly add = (listener: (...args: T) => void) => {
    this.all.add(listener);
    return () => {
      this.all.delete(listener);
    };
  };

  tell(...args: T): void {
    for (const listener of this.all) listener(...args);
  }
}

export class WebSocketManager {
  private socket: ReconnectingWebSocket | null = null;
  private socketless = false;
  private state: WebSocketConnectionState = "connecting";
  private hasConnected = false;
  /** When we first lost the connection, not the last failed try. */
  private lostAt: number | null = null;
  private lastMessageAt = 0;
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private pongTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly subscriptions = new Map<
    string,
    { target: RealtimeSubscriptionTarget; count: number }
  >();
  private readonly changed = new Listeners<[ChangedMessage]>();
  private readonly threadOpen = new Listeners<[ThreadOpenSignal]>();
  private readonly paneAction = new Listeners<[ThreadPaneActionSignal]>();
  private readonly pluginSignal = new Listeners<[PluginSignal]>();
  private readonly connected = new Listeners<[ConnectedEvent]>();
  private readonly stateChanged = new Listeners<[]>();
  private readonly pendingOpenFileByThreadId = new Map<string, ThreadOpenFile>();

  readonly onChanged = this.changed.add;
  readonly onThreadOpen = this.threadOpen.add;
  readonly onThreadPaneAction = this.paneAction.add;
  readonly onPluginSignal = this.pluginSignal.add;
  readonly onConnected = this.connected.add;
  readonly onConnectionStateChange = this.stateChanged.add;

  getConnectionState(): WebSocketConnectionState {
    return this.state;
  }

  /** For a page served without a computer: there is nothing to connect to, and nothing to wait for. */
  runWithoutSocket(): void {
    this.socketless = true;
    this.setState("connected");
  }

  connect(): void {
    if (this.socket || this.socketless) return;
    const wake = () => this.wake();
    subscribeToDocumentVisibility(() =>
      isDocumentVisible() ? wake() : this.stopPings(),
    );
    window.addEventListener("online", wake);
    this.openSocket();
  }

  reconnectNow(): void {
    if (!this.socket) return;
    const looksOpen = this.socket.readyState === WebSocket.OPEN;
    this.replaceSocket(looksOpen ? this.lastMessageAt : Date.now());
  }

  subscribe(target: RealtimeSubscriptionTarget): void {
    const key = realtimeSubscriptionTargetKey(target);
    const count = this.subscriptions.get(key)?.count ?? 0;
    this.subscriptions.set(key, { target, count: count + 1 });
    if (count === 0) this.send({ type: "subscribe", target });
  }

  unsubscribe(target: RealtimeSubscriptionTarget): void {
    const key = realtimeSubscriptionTargetKey(target);
    const count = this.subscriptions.get(key)?.count ?? 0;
    if (count > 1) this.subscriptions.set(key, { target, count: count - 1 });
    else if (this.subscriptions.delete(key))
      this.send({ type: "unsubscribe", target });
  }

  consumePendingOpenFile(threadId: string): ThreadOpenFile | null {
    const pending = this.pendingOpenFileByThreadId.get(threadId);
    if (!pending) {
      return null;
    }
    this.pendingOpenFileByThreadId.delete(threadId);
    return pending;
  }

  handleIncomingMessage(data: string): void {
    let message: unknown;
    try {
      message = JSON.parse(data);
    } catch {
      return;
    }
    if (pongMessageLenientSchema.safeParse(message).success) return;
    notePerfWsMessage();
    const startedAt = performance.now();
    const work = this.deliver(message);
    if (work) recordSlowWork(work, startedAt);
  }

  /** Tells the right listeners, and returns the name to time their work under. Lenient: a newer server may add fields. */
  private deliver(message: unknown): string | null {
    const open = threadOpenSignalLenientSchema.safeParse(message);
    if (open.success) {
      if (open.data.file !== null) {
        this.pendingOpenFileByThreadId.set(
          open.data.threadId,
          open.data.file,
        );
      }
      this.threadOpen.tell(open.data);
      return "ws:thread_open";
    }
    const action = threadPaneActionSignalLenientSchema.safeParse(message);
    if (action.success) {
      this.paneAction.tell(action.data);
      return "ws:pane_action";
    }
    const signal = pluginSignalLenientSchema.safeParse(message);
    if (signal.success) {
      this.pluginSignal.tell(signal.data);
      return `ws:plugin:${signal.data.pluginId}`;
    }
    const change = serverMessageLenientSchema.safeParse(message);
    if (change.success) {
      this.changed.tell(change.data);
      return `ws:${change.data.entity}:${change.data.changes.join(",")}`;
    }
    console.error("Ignored invalid realtime message", change.error);
    return null;
  }

  private openSocket(): void {
    const socket = new ReconnectingWebSocket(
      () => buildBrowserWebSocketUrl("/ws"),
      undefined,
      RECONNECT,
    );
    this.socket = socket;
    socket.onopen = () => this.opened();
    socket.onmessage = (event: MessageEvent) => {
      this.lastMessageAt = Date.now();
      this.stopWaitingForPong();
      this.handleIncomingMessage(event.data);
    };
    socket.onclose = () => {
      // Closed while a ping was unanswered: it died earlier, and waiting for a retry would only cost time.
      if (this.pongTimer !== undefined) this.replaceSocket(this.lastMessageAt);
      else {
        this.stopPings();
        this.lose(Date.now());
      }
    };
  }

  /** A dead connection died before we noticed, so callers pass the last message as the time it was lost. */
  private replaceSocket(lostAt: number): void {
    this.lose(lostAt);
    this.dropSocket();
    this.openSocket();
  }

  private opened(): void {
    this.lastMessageAt = Date.now();
    const event: ConnectedEvent = this.hasConnected
      ? { reconnected: true, disconnectedAt: this.lostAt ?? Date.now() }
      : { reconnected: false };
    this.hasConnected = true;
    this.lostAt = null;
    this.setState("connected");
    for (const { target } of this.subscriptions.values())
      this.send({ type: "subscribe", target });
    this.startPings();
    this.connected.tell(event);
  }

  /** The page is shown again, or the network is back. A hidden page waits until it's shown. */
  private wake(): void {
    if (!this.socket || !isDocumentVisible()) return;
    const { readyState } = this.socket;
    if (readyState === WebSocket.CONNECTING) return;
    if (readyState !== WebSocket.OPEN) {
      this.reconnectNow();
    } else {
      this.startPings();
      this.ping();
    }
  }

  private startPings(): void {
    if (this.pingTimer !== undefined) return;
    if (!isDocumentVisible()) return;
    this.pingTimer = setInterval(() => this.ping(), PING_EVERY_MS);
  }

  private ping(): void {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    // A message just now already proved the connection.
    if (Date.now() - this.lastMessageAt < PONG_WAIT_MS) return;
    this.send({ type: "ping" });
    this.pongTimer ??= setTimeout(() => this.reconnectNow(), PONG_WAIT_MS);
  }

  private stopWaitingForPong(): void {
    clearTimeout(this.pongTimer);
    this.pongTimer = undefined;
  }

  private stopPings(): void {
    clearInterval(this.pingTimer);
    this.pingTimer = undefined;
    this.stopWaitingForPong();
  }

  private lose(at: number): void {
    // Not a failed retry: listeners want to know since when they missed messages.
    if (this.state !== "connected") return;
    this.lostAt = at;
    this.setState("reconnecting");
  }

  private dropSocket(): void {
    this.stopPings();
    const { socket } = this;
    if (!socket) return;
    this.socket = null;
    socket.onopen = null;
    socket.onmessage = null;
    socket.onclose = null;
    socket.close();
  }

  private send(message: ClientMessage): void {
    if (this.socket?.readyState === WebSocket.OPEN)
      this.socket.send(JSON.stringify(message));
  }

  private setState(state: WebSocketConnectionState): void {
    if (state === this.state) return;
    this.state = state;
    this.stateChanged.tell();
  }
}

// Kept across hot reloads, or every edit in development would open one more socket.
const kept = import.meta.hot?.data;
export const wsManager: WebSocketManager =
  kept?.wsManager ?? new WebSocketManager();
if (kept) kept.wsManager = wsManager;
