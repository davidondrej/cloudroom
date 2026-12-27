import { CALLER_TOKEN_HEADER, callerTokenFor, renewCallerToken } from "@cloudroom/config/caller-proof";
import { WebSocket as NodeWs, type RawData } from "ws";
import type { RoomRealtimeSocket, RoomRealtimeSocketFactory } from "./http.js";
import { createRealtimeSocketAdapter } from "./ws-realtime.js";

const WS_CONNECTING = 0;
const WS_CLOSED = 3;

function decodeRaw(data: RawData): string {
  if (typeof data === "string") return data;
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return (Buffer.isBuffer(data) ? data : Buffer.from(new Uint8Array(data))).toString("utf8");
}

function authHeader(token: string | null | undefined): Record<string, string> {
  return token ? { [CALLER_TOKEN_HEADER]: token } : {};
}

function wireEvents(ws: NodeWs, adapter: RoomRealtimeSocket): void {
  ws.on("open", () => adapter.onopen?.());
  ws.on("message", (d) => adapter.onmessage?.({ data: decodeRaw(d) }));
  ws.on("close", () => adapter.onclose?.());
  ws.on("error", () => adapter.onerror?.());
}

export function wrapNodeWsWebsocket(url: string, headers: Record<string, string> = {}): RoomRealtimeSocket {
  const ws = new NodeWs(url, { headers });
  const adapter = createRealtimeSocketAdapter(ws);
  wireEvents(ws, adapter);
  return adapter;
}

function toHttpOrigin(wsUrl: string): string {
  const u = new URL(wsUrl);
  u.protocol = u.protocol === "wss:" ? "https:" : "http:";
  return u.origin;
}

function openWithCallerProof(url: string): RoomRealtimeSocket {
  let ws: NodeWs | null = null;
  let closedBeforeConnect = false;
  const adapter: RoomRealtimeSocket = {
    close() {
      if (ws) {
        ws.close();
        return;
      }
      if (!closedBeforeConnect) {
        closedBeforeConnect = true;
        adapter.onclose?.();
      }
    },
    onclose: null,
    onerror: null,
    onmessage: null,
    onopen: null,
    get readyState() {
      return ws ? ws.readyState : closedBeforeConnect ? WS_CLOSED : WS_CONNECTING;
    },
    send(payload) {
      if (!ws) throw new Error("WebSocket is not open");
      ws.send(payload);
    },
  };

  const origin = toHttpOrigin(url);
  void callerTokenFor(origin).then((token) => {
    if (closedBeforeConnect) return;
    ws = new NodeWs(url, { headers: authHeader(token) });
    ws.on("error", (err) => {
      if (/Unexpected server response: 401/u.test(err.message)) {
        void renewCallerToken(origin, token);
      }
    });
    wireEvents(ws, adapter);
  });
  return adapter;
}

export function createNodeWebsocketFactory(options: { callerToken?: string } = {}): RoomRealtimeSocketFactory {
  return (url) =>
    options.callerToken === undefined
      ? openWithCallerProof(url)
      : wrapNodeWsWebsocket(url, authHeader(options.callerToken));
}
