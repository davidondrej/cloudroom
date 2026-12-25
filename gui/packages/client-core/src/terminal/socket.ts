import { getTerminalBase64DecodedByteLength } from "@cloudroom/domain";
import {
  type TerminalClientMessage,
  type TerminalServerMessage,
  terminalServerMessageSchema,
} from "@cloudroom/server-contract";

/*
 * The states of a terminal's socket, and what each event does:
 *
 * - Not started: input and resizes are kept. `start` connects.
 * - Connecting: open → open. Closed, or the constructor failed → waiting.
 * - Open: output flows, input drains, heartbeat runs. Closed, or a send failed → waiting.
 * - Waiting (no socket): the next try starts after a growing delay.
 * - Closed for good: the terminal ended, the owner said no more tries, or it was disposed. Nothing leaves this state.
 *
 * `socket` is the one live socket. Every handler checks that it still belongs to it, so late events change nothing.
 */

/** The terminal is gone, so a new connection could never work. */
const ENDED_ERRORS = new Set([
  "terminal_exited",
  "terminal_not_found",
  "terminal_not_running",
]);

type ConnectionState = "connecting" | "open" | "reconnecting" | "closed";

const RETRY_DELAYS_MS = [100, 250, 500, 1_000, 2_000];
const PING_EVERY_MS = 15_000;
const PONG_WAIT_MS = 45_000;
const MAX_QUEUED_BYTES = 1024 * 1024;
/** Above this many unsent bytes, input waits in our queue and tries again every few ms. */
const MAX_BUFFERED_BYTES = 1024 * 1024;
const DRAIN_AGAIN_MS = 10;

interface TerminalWebSocketTransportOptions {
  url: string;
  onMessage: (message: TerminalServerMessage) => void;
  onConnectionState?: (state: ConnectionState) => void;
  onInputOverflow?: (maxBytes: number) => void;
  onInvalidMessage?: () => void;
  onSequenceGap?: (expectedSeq: number, receivedSeq: number) => void;
  shouldReconnect?: () => boolean;
}

export interface BuildTerminalWebSocketPathArgs {
  terminalId: string;
}

export function buildTerminalWebSocketPath({
  terminalId,
}: BuildTerminalWebSocketPathArgs): string {
  return `/ws/terminals/${encodeURIComponent(terminalId)}`;
}

export class TerminalWebSocketTransport {
  private socket: WebSocket | null = null;
  private disposed = false;
  /** The terminal itself is over: no more tries. */
  private ended = false;
  private failedTries = 0;
  /** The next output number we need. */
  private nextSeq = 0;
  private lastPongAt = 0;
  private size: { cols: number; rows: number } | null = null;
  private queue: string[] = [];
  private queuedBytes = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private drainTimer: ReturnType<typeof setTimeout> | undefined;
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly options: TerminalWebSocketTransportOptions) {}

  start(): void {
    if (this.disposed || this.ended || this.socket) return;
    this.connect("connecting");
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    clearTimeout(this.retryTimer);
    const { socket } = this;
    this.leaveSocket();
    socket?.close();
    this.options.onConnectionState?.("closed");
  }

  /** False when the input was refused. Accepted input is never lost or reordered. */
  sendInput(dataBase64: string): boolean {
    const bytes = getTerminalBase64DecodedByteLength(dataBase64);
    if (this.queuedBytes + bytes > MAX_QUEUED_BYTES) {
      this.options.onInputOverflow?.(MAX_QUEUED_BYTES);
      return false;
    }
    this.queue.push(dataBase64);
    this.queuedBytes += bytes;
    // A running drain timer keeps the order: it sends this item in its turn.
    if (this.drainTimer === undefined) this.drain();
    return true;
  }

  sendResize(cols: number, rows: number): void {
    if (this.size?.cols === cols && this.size.rows === rows) return;
    this.size = { cols, rows };
    this.send({ type: "resize", cols, rows });
  }

  private connect(state: ConnectionState): void {
    clearTimeout(this.retryTimer);
    this.options.onConnectionState?.(state);
    if (this.disposed) return;
    const address = new URL(this.options.url);
    address.searchParams.set("sinceSeq", String(this.nextSeq));
    let socket: WebSocket;
    try {
      socket = new WebSocket(address);
    } catch {
      this.retry();
      return;
    }
    this.socket = socket;
    const ifCurrent = (run: () => void) => () => {
      if (this.socket === socket) run();
    };
    socket.onopen = ifCurrent(() => this.opened());
    socket.onclose = ifCurrent(() => this.lost());
    socket.onmessage = (event) => {
      if (this.socket === socket) this.receive(event.data);
    };
  }

  private opened(): void {
    this.failedTries = 0;
    this.lastPongAt = Date.now();
    this.heartbeatTimer = setInterval(() => this.heartbeat(), PING_EVERY_MS);
    this.options.onConnectionState?.("open");
    if (this.size) this.send({ type: "resize", ...this.size });
    this.drain();
  }

  private lost(): void {
    this.leaveSocket();
    if (!this.retry()) this.options.onConnectionState?.("closed");
  }

  /** False when there is no point in another try. */
  private retry(): boolean {
    if (this.ended || this.options.shouldReconnect?.() === false) return false;
    const delay =
      RETRY_DELAYS_MS[Math.min(this.failedTries, RETRY_DELAYS_MS.length - 1)];
    this.failedTries += 1;
    this.retryTimer = setTimeout(() => this.connect("reconnecting"), delay);
    this.options.onConnectionState?.("reconnecting");
    return true;
  }

  /** Forgets the socket and stops its timers. From here on its events are ignored. */
  private leaveSocket(): void {
    clearInterval(this.heartbeatTimer);
    clearTimeout(this.drainTimer);
    this.drainTimer = undefined;
    this.socket = null;
  }

  private heartbeat(): void {
    // Already closing: its close event brings the next try.
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    if (Date.now() - this.lastPongAt > PONG_WAIT_MS)
      this.socket.close(4000, "heartbeat-timeout");
    else this.send({ type: "ping" });
  }

  private receive(data: unknown): void {
    let message: TerminalServerMessage;
    try {
      message = terminalServerMessageSchema.parse(JSON.parse(String(data)));
    } catch {
      this.options.onInvalidMessage?.();
      return;
    }
    switch (message.type) {
      case "pong":
        this.lastPongAt = Date.now();
        break;
      case "attached":
        this.noteSeq(message.replayStartSeq);
        break;
      case "output":
        if (message.chunk.seq < this.nextSeq) return;
        this.noteSeq(message.chunk.seq);
        this.nextSeq = message.chunk.seq + 1;
        break;
      case "exited":
        this.ended = true;
        break;
      case "error":
        if (ENDED_ERRORS.has(message.code)) this.ended = true;
        break;
      case "session-updated":
        break;
    }
    this.options.onMessage(message);
  }

  /** Output between what we have and `seq` is gone for good: say so, and go on from there. */
  private noteSeq(seq: number): void {
    if (seq <= this.nextSeq) return;
    this.options.onSequenceGap?.(this.nextSeq, seq);
    this.nextSeq = seq;
  }

  private drain(): void {
    this.drainTimer = undefined;
    for (;;) {
      const [dataBase64] = this.queue;
      if (
        dataBase64 === undefined ||
        this.socket?.readyState !== WebSocket.OPEN
      )
        return;
      if (this.socket.bufferedAmount > MAX_BUFFERED_BYTES) break;
      if (!this.send({ type: "input", dataBase64 })) return;
      // Only now, so an item that failed to send goes out after the reconnect.
      this.queue.shift();
      this.queuedBytes -= getTerminalBase64DecodedByteLength(dataBase64);
    }
    this.drainTimer = setTimeout(() => this.drain(), DRAIN_AGAIN_MS);
  }

  private send(message: TerminalClientMessage): boolean {
    const { socket } = this;
    if (socket?.readyState !== WebSocket.OPEN) return false;
    try {
      socket.send(JSON.stringify(message));
      return true;
    } catch {
      this.lost();
      socket.close();
      return false;
    }
  }
}
