import { Buffer } from "node:buffer";
import {
  terminalServerMessageSchema,
  type TerminalServerMessage,
} from "@cloudroom/server-contract";
import type { HubSocket } from "./types.js";

const SOCKET_HIGH_WATER_BYTES = 1024 * 1024;
const SOCKET_MAX_QUEUED_BYTES = 32 * 1024 * 1024;
const DRAIN_INTERVAL_MS = 10;

interface PendingFrame {
  bytes: number;
  payload: string;
}

/**
 * Per-socket bounded FIFO frame buffer using an advancing read cursor
 * (amortized O(1) dequeue) to protect fast terminal streams from slow browsers.
 */
class SocketFrameQueue {
  private buffer: PendingFrame[] = [];
  private cursor = 0;
  private queuedBytes = 0;
  private drainHandle: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(
    private readonly socket: HubSocket,
    private readonly onFailure: (reason: string) => void,
  ) {}

  get hasBacklog(): boolean {
    return this.cursor < this.buffer.length;
  }

  write(payload: string): void {
    if (this.disposed) return;
    if (!this.hasBacklog && this.bufferedAmount() <= SOCKET_HIGH_WATER_BYTES) {
      if (!this.tryWriteImmediate(payload)) {
        this.onFailure("terminal-send-failed");
      }
      return;
    }

    const bytes = Buffer.byteLength(payload, "utf8");
    if (this.queuedBytes + bytes > SOCKET_MAX_QUEUED_BYTES) {
      this.onFailure("terminal-backpressure");
      return;
    }
    this.buffer.push({ bytes, payload });
    this.queuedBytes += bytes;
    this.scheduleDrain();
  }

  dispose(): void {
    this.disposed = true;
    if (this.drainHandle !== null) {
      clearTimeout(this.drainHandle);
      this.drainHandle = null;
    }
    this.buffer = [];
    this.cursor = 0;
    this.queuedBytes = 0;
  }

  private bufferedAmount(): number {
    return this.socket.raw?.bufferedAmount ?? 0;
  }

  private tryWriteImmediate(payload: string): boolean {
    try {
      this.socket.send(payload);
      return true;
    } catch {
      return false;
    }
  }

  private scheduleDrain(): void {
    if (this.drainHandle !== null || this.disposed) {
      return;
    }
    this.drainHandle = setTimeout(() => {
      this.drainHandle = null;
      this.flush();
    }, DRAIN_INTERVAL_MS);
  }

  private flush(): void {
    if (this.disposed) return;
    while (
      this.cursor < this.buffer.length &&
      this.bufferedAmount() <= SOCKET_HIGH_WATER_BYTES
    ) {
      const frame = this.buffer[this.cursor]!;
      if (!this.tryWriteImmediate(frame.payload)) {
        this.onFailure("terminal-send-failed");
        return;
      }
      this.cursor += 1;
      this.queuedBytes -= frame.bytes;
    }

    if (this.cursor >= this.buffer.length) {
      this.buffer = [];
      this.cursor = 0;
      this.queuedBytes = 0;
      return;
    }
    if (this.cursor >= 64 && this.cursor * 2 >= this.buffer.length) {
      this.buffer = this.buffer.slice(this.cursor);
      this.cursor = 0;
    }
    this.scheduleDrain();
  }
}

interface TerminalChannel {
  resizeOwner: HubSocket | null;
  subscribers: Set<HubSocket>;
}

export class TerminalClientBroker {
  private readonly channels = new Map<string, TerminalChannel>();
  private readonly socketChannels = new Map<HubSocket, Set<string>>();
  private readonly socketQueues = new Map<HubSocket, SocketFrameQueue>();

  attachClient(terminalId: string, socket: HubSocket): void {
    const channel = this.channels.get(terminalId) ?? {
      resizeOwner: null,
      subscribers: new Set(),
    };
    channel.subscribers.add(socket);
    this.channels.set(terminalId, channel);

    const joined = this.socketChannels.get(socket) ?? new Set<string>();
    joined.add(terminalId);
    this.socketChannels.set(socket, joined);
  }

  claimResizeOwnership(terminalId: string, socket: HubSocket): void {
    const channel = this.channels.get(terminalId);
    if (channel) {
      channel.resizeOwner = socket;
    } else {
      this.channels.set(terminalId, {
        resizeOwner: socket,
        subscribers: new Set(),
      });
    }
  }

  isResizeOwner(terminalId: string, socket: HubSocket): boolean {
    return this.channels.get(terminalId)?.resizeOwner === socket;
  }

  detachClient(terminalId: string, socket: HubSocket): void {
    this.leaveChannel(terminalId, socket);
    const joined = this.socketChannels.get(socket);
    if (!joined) return;
    joined.delete(terminalId);
    if (joined.size === 0) {
      this.socketChannels.delete(socket);
      this.releaseQueue(socket);
    }
  }

  detachAllForSocket(socket: HubSocket): void {
    const joined = this.socketChannels.get(socket);
    if (joined) {
      this.socketChannels.delete(socket);
      for (const terminalId of joined) {
        this.leaveChannel(terminalId, socket);
      }
    }
    this.releaseQueue(socket);
  }

  sendToSocket(socket: HubSocket, message: TerminalServerMessage): void {
    const serialized = JSON.stringify(
      terminalServerMessageSchema.parse(message),
    );
    this.queueFor(socket).write(serialized);
  }

  broadcastToTerminal(
    terminalId: string,
    message: TerminalServerMessage,
  ): void {
    const channel = this.channels.get(terminalId);
    if (!channel || channel.subscribers.size === 0) {
      return;
    }
    const serialized = JSON.stringify(
      terminalServerMessageSchema.parse(message),
    );
    for (const socket of Array.from(channel.subscribers)) {
      this.queueFor(socket).write(serialized);
    }
  }

  private queueFor(socket: HubSocket): SocketFrameQueue {
    let queue = this.socketQueues.get(socket);
    if (!queue) {
      queue = new SocketFrameQueue(socket, (reason) => {
        this.dropFailingSocket(socket, reason);
      });
      this.socketQueues.set(socket, queue);
    }
    return queue;
  }

  private releaseQueue(socket: HubSocket): void {
    const queue = this.socketQueues.get(socket);
    if (!queue) return;
    queue.dispose();
    this.socketQueues.delete(socket);
  }

  private dropFailingSocket(socket: HubSocket, reason: string): void {
    this.detachAllForSocket(socket);
    try {
      socket.close(1013, reason);
    } catch {
      // Socket already closed.
    }
  }

  private leaveChannel(terminalId: string, socket: HubSocket): void {
    const channel = this.channels.get(terminalId);
    if (!channel) return;
    channel.subscribers.delete(socket);
    if (channel.resizeOwner === socket) {
      const remaining = Array.from(channel.subscribers);
      channel.resizeOwner = remaining.at(-1) ?? null;
    }
    if (channel.subscribers.size === 0 && channel.resizeOwner === null) {
      this.channels.delete(terminalId);
    }
  }
}
