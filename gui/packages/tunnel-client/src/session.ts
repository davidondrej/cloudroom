import { WebSocket as NodeWebSocket } from "ws";
import {
  HEARTBEAT_REQUEST,
  decodeFrame,
  encodeFrame,
  type Frame,
  type HeaderPair,
  type OpenHttpFrame,
  type OpenWsFrame,
} from "@cloudroom/tunnel-contract";
import { OriginDiagnostics, formatRequestLabel } from "./diagnostics.js";
import { headersForLoopbackRequest } from "./headers.js";
import {
  INVALID_PATH_BODY,
  UNREGISTERED_PORT_BODY,
  relayHttpStream,
  requestOriginHttp,
  sendHttpRejection,
} from "./http-proxy.js";
import { TunnelLiveness } from "./liveness.js";
import type { TunnelClientLogger } from "./logger.js";
import { WsStreamProxy, isBareRoomRealtimeWs } from "./ws-proxy.js";

export { isBareRoomRealtimeWs, requestOriginHttp };

/** Resolves a relayed frame path against the loopback origin; rejects any path that changes scheme/host or adds userinfo. */
export function resolveLoopbackUrl(origin: string, path: string): URL | null {
  if (
    !path.startsWith("/") ||
    path.startsWith("//") ||
    path.startsWith("/\\")
  ) {
    return null;
  }
  try {
    const base = new URL(origin);
    const resolved = new URL(path, base);
    if (
      resolved.protocol !== base.protocol ||
      resolved.host !== base.host ||
      resolved.username !== "" ||
      resolved.password !== ""
    ) {
      return null;
    }
    return resolved;
  } catch {
    return null;
  }
}

interface ResolvedStreamOrigin {
  origin: string;
  publicOrigin: string;
  host?: string;
  headers?: Readonly<Record<string, string>>;
  enforceGateAuth?: boolean;
}

export type StreamOriginResult =
  | { kind: "ok"; resolved: ResolvedStreamOrigin }
  | { kind: "unregistered" };

interface TunnelSessionOptions {
  tunnel: NodeWebSocket;
  log: TunnelClientLogger;
  resolveOrigin: (target: string | undefined) => StreamOriginResult;
  onRemoteClientsChange?: (remoteClients: number) => void;
  onActivity?: (at: number) => void;
  /** ws only emits "close" once its receiver drains, which can stall; recover from here too. */
  onHeartbeatMissed?: () => void;
}

interface HttpStream {
  meta: OpenHttpFrame;
  chunks: Buffer[];
  abort: AbortController;
  started: boolean;
}

type ResolvedTarget =
  | { kind: "ok"; url: URL; headers: Record<string, string> }
  | { kind: "unregistered" }
  | { kind: "invalid-path" };

export class TunnelSession {
  private readonly httpStreams = new Map<number, HttpStream>();
  private readonly wsProxy: WsStreamProxy;
  private readonly liveness: TunnelLiveness;
  private disposed = false;
  lastRemoteActivityAt: number | null = null;

  constructor(private readonly options: TunnelSessionOptions) {
    this.wsProxy = new WsStreamProxy({
      log: options.log,
      send: this.sendFrame,
      onRemoteClientsChange: options.onRemoteClientsChange,
    });
    this.liveness = new TunnelLiveness({
      sendPing: () => this.sendHeartbeat(),
      onMiss: () => this.handleHeartbeatMissed(),
    });
  }

  get remoteClients(): number {
    return this.wsProxy.remoteClients;
  }

  start(): void {
    const { tunnel } = this.options;
    this.liveness.start();
    tunnel.on("message", (data: Buffer, isBinary: boolean) => {
      if (this.disposed) return;
      this.liveness.noteHeard();
      if (!isBinary) return;
      try {
        this.dispatchFrame(decodeFrame(data));
      } catch (error) {
        this.options.log.warn(`tunnel bad frame: ${String(error)}`);
      }
    });
    tunnel.on("close", () => this.dispose());
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.liveness.stop();
    for (const stream of this.httpStreams.values()) stream.abort.abort();
    this.httpStreams.clear();
    this.wsProxy.dispose();
  }

  private readonly sendFrame = (frame: Frame): void => {
    const { tunnel } = this.options;
    if (tunnel.readyState !== NodeWebSocket.OPEN) return;
    try {
      tunnel.send(encodeFrame(frame));
    } catch (error) {
      this.options.log.warn(`tunnel send failed: ${String(error)}`);
    }
  };

  private sendHeartbeat(): void {
    const { tunnel } = this.options;
    if (tunnel.readyState !== NodeWebSocket.OPEN) return;
    try {
      tunnel.send(HEARTBEAT_REQUEST);
    } catch {}
  }

  private handleHeartbeatMissed(): void {
    this.options.log.warn("tunnel heartbeat missed; reconnecting");
    this.dispose();
    this.options.tunnel.terminate();
    this.options.onHeartbeatMissed?.();
  }

  private dispatchFrame(frame: Frame): void {
    const at = Date.now();
    this.lastRemoteActivityAt = at;
    this.options.onActivity?.(at);
    switch (frame.type) {
      case "open-http":
        this.openHttpStream(frame);
        return;
      case "body-chunk": {
        const stream = this.httpStreams.get(frame.streamId);
        if (stream && !stream.started)
          stream.chunks.push(Buffer.from(frame.data));
        return;
      }
      case "body-end": {
        const stream = this.httpStreams.get(frame.streamId);
        if (stream && !stream.started) {
          stream.started = true;
          void this.executeHttp(frame.streamId, stream);
        }
        return;
      }
      case "open-ws":
        this.openOriginWs(frame);
        return;
      case "ws-data":
        this.wsProxy.forwardData(frame);
        return;
      case "close-stream":
        this.closeStream(frame.streamId, frame.code, frame.reason);
        return;
      case "resp-head":
      case "ws-open-ack":
        return;
    }
  }

  private openHttpStream(frame: OpenHttpFrame): void {
    this.httpStreams.get(frame.streamId)?.abort.abort();
    const stream: HttpStream = {
      meta: frame,
      chunks: [],
      abort: new AbortController(),
      started: !frame.hasBody,
    };
    this.httpStreams.set(frame.streamId, stream);
    if (!frame.hasBody) void this.executeHttp(frame.streamId, stream);
  }

  private closeStream(streamId: number, code: number, reason: string): void {
    const httpStream = this.httpStreams.get(streamId);
    if (httpStream) {
      httpStream.abort.abort();
      this.httpStreams.delete(streamId);
      return;
    }
    this.wsProxy.closeFromRelay(streamId, code, reason);
  }

  private resolveStreamTarget(
    scheme: "http" | "ws",
    target: string | undefined,
    path: string,
    headers: HeaderPair[],
  ): ResolvedTarget {
    const originResult = this.options.resolveOrigin(target);
    if (originResult.kind === "unregistered") return { kind: "unregistered" };
    const { resolved } = originResult;
    const baseOrigin =
      scheme === "ws"
        ? resolved.origin.replace(/^http/, "ws")
        : resolved.origin;
    const url = resolveLoopbackUrl(baseOrigin, path);
    if (url === null) return { kind: "invalid-path" };
    const forwardedHeaders = headersForLoopbackRequest(headers, {
      publicOrigin: resolved.publicOrigin,
      loopbackOrigin: new URL(resolved.origin).origin,
      ...(resolved.host !== undefined ? { host: resolved.host } : {}),
      ...(resolved.headers !== undefined ? { headers: resolved.headers } : {}),
      ...(resolved.enforceGateAuth ? { enforceGateAuth: true } : {}),
    });
    return { kind: "ok", url, headers: forwardedHeaders };
  }

  private async executeHttp(
    streamId: number,
    stream: HttpStream,
  ): Promise<void> {
    const { meta } = stream;
    let diagnostics: OriginDiagnostics | undefined;
    try {
      const target = this.resolveStreamTarget(
        "http",
        meta.target,
        meta.path,
        meta.headers,
      );
      if (target.kind !== "ok") {
        this.rejectHttpTarget(streamId, target.kind);
        return;
      }
      diagnostics = new OriginDiagnostics(
        meta.method,
        meta.path,
        this.options.log,
      );
      await relayHttpStream({
        streamId,
        method: meta.method,
        url: target.url,
        headers: target.headers,
        body: meta.hasBody ? Buffer.concat(stream.chunks) : undefined,
        signal: stream.abort.signal,
        tunnel: this.options.tunnel,
        send: this.sendFrame,
        diagnostics,
      });
    } catch (error) {
      this.reportHttpFailure(streamId, stream, diagnostics, error);
    } finally {
      diagnostics?.dispose();
      if (this.httpStreams.get(streamId) === stream) {
        this.httpStreams.delete(streamId);
      }
    }
  }

  private rejectHttpTarget(
    streamId: number,
    kind: "unregistered" | "invalid-path",
  ): void {
    const unregistered = kind === "unregistered";
    sendHttpRejection(
      streamId,
      unregistered ? 404 : 400,
      unregistered ? UNREGISTERED_PORT_BODY : INVALID_PATH_BODY,
      this.sendFrame,
    );
  }

  private reportHttpFailure(
    streamId: number,
    stream: HttpStream,
    diagnostics: OriginDiagnostics | undefined,
    error: unknown,
  ): void {
    if (stream.abort.signal.aborted) return;
    if (diagnostics) diagnostics.onFailure(error);
    else {
      const label = formatRequestLabel(stream.meta.method, stream.meta.path);
      this.options.log.warn(
        `no answer from this Mac: ${label} failed (${String(error)})`,
      );
    }
    this.sendClose(streamId, 1011, String(error));
  }

  private sendClose(streamId: number, code: number, reason: string): void {
    this.sendFrame({ type: "close-stream", streamId, code, reason });
  }

  private openOriginWs(frame: OpenWsFrame): void {
    let target: ResolvedTarget;
    try {
      target = this.resolveStreamTarget(
        "ws",
        frame.target,
        frame.path,
        frame.headers,
      );
    } catch (error) {
      this.options.log.warn(
        `origin ws error on ${frame.path}: ${String(error)}`,
      );
      this.sendClose(frame.streamId, 1011, String(error));
      return;
    }
    if (target.kind !== "ok") {
      const reason =
        target.kind === "unregistered"
          ? UNREGISTERED_PORT_BODY
          : INVALID_PATH_BODY;
      this.sendClose(frame.streamId, 1008, reason);
      return;
    }
    this.wsProxy.open({
      streamId: frame.streamId,
      path: frame.path,
      target: frame.target,
      url: target.url,
      headers: target.headers,
      protocols: frame.protocols,
    });
  }
}
