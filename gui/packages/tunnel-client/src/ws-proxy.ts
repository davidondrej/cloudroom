import { WebSocket as NodeWebSocket, type RawData } from "ws";
import type { Frame } from "@cloudroom/tunnel-contract";
import { firstError, lookupLocalhost } from "./http-proxy.js";
import type { TunnelClientLogger } from "./logger.js";

type WsDataFrame = Extract<Frame, { type: "ws-data" }>;

interface ActiveWsStream {
  readonly path: string;
  readonly socket: NodeWebSocket;
  readonly countsAsRemoteClient: boolean;
  buffered: WsDataFrame[];
  open: boolean;
}

export function isBareRoomRealtimeWs(
  path: string,
  target: string | undefined,
): boolean {
  return (
    target === undefined &&
    (path === "/ws" || path.startsWith("/ws?") || path.startsWith("/ws/"))
  );
}

export function normalizeWsCloseCode(code: number): number {
  return code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000;
}

function rawDataToUint8Array(data: RawData, isBinary: boolean): Uint8Array {
  const buf = Buffer.isBuffer(data)
    ? data
    : Array.isArray(data)
      ? Buffer.concat(data)
      : Buffer.from(data);
  return isBinary
    ? new Uint8Array(buf)
    : new Uint8Array(Buffer.from(buf.toString()));
}

function safeCloseSocket(
  socket: NodeWebSocket,
  code: number,
  reason: string,
): void {
  try {
    socket.close(code, reason);
  } catch {
    try {
      socket.terminate();
    } catch {}
  }
}

export interface OpenWsOriginArgs {
  streamId: number;
  path: string;
  target: string | undefined;
  url: URL;
  headers: Record<string, string>;
  protocols: string[];
}

export class WsStreamProxy {
  private readonly streams = new Map<number, ActiveWsStream>();
  private remoteClientCount = 0;

  constructor(
    private readonly hooks: {
      log: TunnelClientLogger;
      send: (frame: Frame) => void;
      onRemoteClientsChange?: (remoteClients: number) => void;
    },
  ) {}

  get remoteClients(): number {
    return this.remoteClientCount;
  }

  open(args: OpenWsOriginArgs): void {
    const existing = this.streams.get(args.streamId);
    if (existing) {
      this.streams.delete(args.streamId);
      safeCloseSocket(existing.socket, 1000, "stream replaced");
    }
    const socket = this.dialOrigin(args);
    if (!socket) {
      if (existing?.countsAsRemoteClient) {
        this.setRemoteClients(Math.max(0, this.remoteClientCount - 1));
      }
      return;
    }
    const countsAsRemoteClient = isBareRoomRealtimeWs(args.path, args.target);
    const stream: ActiveWsStream = {
      path: args.path,
      socket,
      countsAsRemoteClient,
      buffered: [],
      open: false,
    };
    this.streams.set(args.streamId, stream);
    const delta =
      (countsAsRemoteClient ? 1 : 0) - (existing?.countsAsRemoteClient ? 1 : 0);
    if (delta !== 0) {
      this.setRemoteClients(Math.max(0, this.remoteClientCount + delta));
    }
    this.wireSocket(args.streamId, stream);
  }

  private dialOrigin(args: OpenWsOriginArgs): NodeWebSocket | null {
    try {
      return new NodeWebSocket(args.url.toString(), args.protocols, {
        headers: args.headers,
        lookup: lookupLocalhost,
      });
    } catch (error) {
      this.hooks.send({
        type: "close-stream",
        streamId: args.streamId,
        code: 1011,
        reason: String(error),
      });
      return null;
    }
  }

  forwardData(frame: WsDataFrame): void {
    const stream = this.streams.get(frame.streamId);
    if (!stream) return;
    if (!stream.open) {
      stream.buffered.push(frame);
      return;
    }
    this.deliverToOrigin(stream, frame);
  }

  closeFromRelay(streamId: number, code: number, reason: string): void {
    const stream = this.streams.get(streamId);
    if (!stream) return;
    this.forget(streamId, stream);
    safeCloseSocket(stream.socket, code, reason);
  }

  dispose(): void {
    for (const stream of this.streams.values()) {
      safeCloseSocket(stream.socket, 1001, "tunnel closed");
    }
    this.streams.clear();
    this.setRemoteClients(0);
  }

  private wireSocket(streamId: number, stream: ActiveWsStream): void {
    stream.socket.on("open", () => this.handleOpen(streamId, stream));
    stream.socket.on("message", (data: RawData, isBinary: boolean) => {
      if (this.streams.get(streamId) !== stream) return;
      this.hooks.send({
        type: "ws-data",
        streamId,
        isBinary,
        data: rawDataToUint8Array(data, isBinary),
      });
    });
    stream.socket.on("close", (code: number, reason: Buffer) => {
      if (this.streams.get(streamId) !== stream) return;
      this.forget(streamId, stream);
      this.hooks.send({
        type: "close-stream",
        streamId,
        code: normalizeWsCloseCode(code),
        reason: reason.toString(),
      });
    });
    stream.socket.on("error", (error: Error) => {
      this.hooks.log.warn(
        `origin ws error on ${stream.path}: ${firstError(error).message}`,
      );
    });
  }

  private handleOpen(streamId: number, stream: ActiveWsStream): void {
    if (this.streams.get(streamId) !== stream) return;
    stream.open = true;
    this.hooks.send({
      type: "ws-open-ack",
      streamId,
      protocol: stream.socket.protocol || null,
    });
    const pending = stream.buffered;
    stream.buffered = [];
    for (const frame of pending) this.deliverToOrigin(stream, frame);
  }

  private deliverToOrigin(stream: ActiveWsStream, frame: WsDataFrame): void {
    if (stream.socket.readyState !== NodeWebSocket.OPEN) return;
    try {
      stream.socket.send(
        frame.isBinary ? frame.data : Buffer.from(frame.data).toString(),
      );
    } catch (error) {
      this.hooks.log.warn(
        `origin ws send error on ${stream.path}: ${String(error)}`,
      );
    }
  }

  private forget(streamId: number, stream: ActiveWsStream): void {
    if (this.streams.get(streamId) !== stream) return;
    this.streams.delete(streamId);
    if (stream.countsAsRemoteClient) {
      this.setRemoteClients(Math.max(0, this.remoteClientCount - 1));
    }
  }

  private setRemoteClients(next: number): void {
    const previous = this.remoteClientCount;
    this.remoteClientCount = next;
    if ((previous === 0) !== (next === 0)) {
      this.hooks.onRemoteClientsChange?.(next);
    }
  }
}
