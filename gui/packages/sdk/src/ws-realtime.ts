import {
  realtimeSubscriptionTargetKey,
  type ChangedMessage,
  type ClientMessage,
  type RealtimeSubscriptionTarget,
} from "@cloudroom/domain";
import { serverMessageLenientSchema } from "@cloudroom/server-contract";
import type {
  RoomRealtimeSocket,
  RoomRealtimeSocketFactory,
  RoomRealtimeSocketMessageEvent,
  RoomSdkTransport,
} from "./http.js";

export type RoomRealtimeUnsubscribe = () => void;

export type RoomRealtimeEventName =
  | "thread:changed"
  | "project:changed"
  | "environment:changed"
  | "host:changed"
  | "system:changed"
  | "system:config-changed"
  | "realtime:connection";

export type ThreadRealtimeEvent = Extract<ChangedMessage, { entity: "thread" }>;
export type ProjectRealtimeEvent = Extract<ChangedMessage, { entity: "project" }>;
export type EnvironmentRealtimeEvent = Extract<ChangedMessage, { entity: "environment" }>;
export type HostRealtimeEvent = Extract<ChangedMessage, { entity: "host" }>;
export type SystemRealtimeEvent = Extract<ChangedMessage, { entity: "system" }>;

export type RoomRealtimeConnectionState = "connecting" | "connected" | "disconnected";

export interface RoomRealtimeConnectionEvent {
  reconnectDelayMs: number | null;
  reconnected: boolean;
  state: RoomRealtimeConnectionState;
}

export interface RoomRealtimeEventMap {
  "thread:changed": ThreadRealtimeEvent;
  "project:changed": ProjectRealtimeEvent;
  "environment:changed": EnvironmentRealtimeEvent;
  "host:changed": HostRealtimeEvent;
  "system:changed": SystemRealtimeEvent;
  "system:config-changed": SystemRealtimeEvent;
  "realtime:connection": RoomRealtimeConnectionEvent;
}

export type RoomRealtimeCallback<TEventName extends RoomRealtimeEventName> = (
  event: RoomRealtimeEventMap[TEventName],
) => void;

export interface ThreadRealtimeSubscribeArgs {
  callback: RoomRealtimeCallback<"thread:changed">;
  event: "thread:changed";
  threadId?: string;
}

export interface ProjectRealtimeSubscribeArgs {
  callback: RoomRealtimeCallback<"project:changed">;
  event: "project:changed";
  projectId?: string;
}

export interface EnvironmentRealtimeSubscribeArgs {
  callback: RoomRealtimeCallback<"environment:changed">;
  environmentId?: string;
  event: "environment:changed";
}

export interface HostRealtimeSubscribeArgs {
  callback: RoomRealtimeCallback<"host:changed">;
  event: "host:changed";
  hostId?: string;
}

export interface SystemRealtimeSubscribeArgs {
  callback: RoomRealtimeCallback<"system:changed">;
  event: "system:changed";
}

export interface SystemConfigRealtimeSubscribeArgs {
  callback: RoomRealtimeCallback<"system:config-changed">;
  event: "system:config-changed";
}

export interface RealtimeConnectionSubscribeArgs {
  callback: RoomRealtimeCallback<"realtime:connection">;
  event: "realtime:connection";
}

export type RoomRealtimeSubscribeArgsUnion =
  | ThreadRealtimeSubscribeArgs
  | ProjectRealtimeSubscribeArgs
  | EnvironmentRealtimeSubscribeArgs
  | HostRealtimeSubscribeArgs
  | SystemRealtimeSubscribeArgs
  | SystemConfigRealtimeSubscribeArgs
  | RealtimeConnectionSubscribeArgs;

export type RoomRealtimeSubscribeArgs<TEventName extends RoomRealtimeEventName = RoomRealtimeEventName> = Extract<
  RoomRealtimeSubscribeArgsUnion,
  { event: TEventName }
>;

export interface RoomRealtime {
  subscribe<TEventName extends RoomRealtimeEventName>(
    args: RoomRealtimeSubscribeArgs<TEventName>,
  ): RoomRealtimeUnsubscribe;
}

const WS_CONNECTING = 0;
const WS_OPEN = 1;
const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 30_000;
const RETRY_FACTOR = 1.5;

function toWsHref(url: URL, keepPathPrefix: boolean): string {
  const next = new URL(url.href);
  if (next.protocol === "http:") next.protocol = "ws:";
  else if (next.protocol === "https:") next.protocol = "wss:";
  next.pathname = keepPathPrefix ? `${url.pathname.replace(/\/+$/u, "")}/ws` : "/ws";
  next.search = "";
  next.hash = "";
  return next.href;
}

export function resolveRealtimeUrl(args: { transport: RoomSdkTransport }): string {
  const { transport } = args;
  if (transport.realtimeUrl) return transport.realtimeUrl;
  try {
    const parsed = new URL(transport.baseUrl);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return toWsHref(parsed, true);
    }
  } catch {
    // fall through to browser same-origin check
  }
  if (transport.runtime === "browser" && typeof location !== "undefined") {
    const cur = new URL(location.href);
    if (cur.protocol === "http:" || cur.protocol === "https:") {
      return toWsHref(cur, false);
    }
  }
  throw new Error("Cloudroom SDK realtime requires an absolute baseUrl or realtimeUrl in this runtime.");
}

export function createRealtimeSocketAdapter(raw: {
  close(): void;
  readonly readyState: number;
  send(data: string): void;
}): RoomRealtimeSocket {
  return {
    close: () => raw.close(),
    onclose: null,
    onerror: null,
    onmessage: null,
    onopen: null,
    get readyState() {
      return raw.readyState;
    },
    send: (data) => raw.send(data),
  };
}

export function wrapStandardWebsocket(socket: WebSocket): RoomRealtimeSocket {
  const adapter = createRealtimeSocketAdapter(socket);
  socket.onopen = () => adapter.onopen?.();
  socket.onmessage = (e) => adapter.onmessage?.({ data: e.data });
  socket.onclose = () => adapter.onclose?.();
  socket.onerror = () => adapter.onerror?.();
  return adapter;
}

interface SubRecord {
  active: boolean;
  event: RoomRealtimeEventName;
  selectorId?: string;
  target?: RealtimeSubscriptionTarget;
  callback: (event: never) => void;
}

function buildTarget(args: RoomRealtimeSubscribeArgsUnion): { selectorId?: string; target?: RealtimeSubscriptionTarget } {
  switch (args.event) {
    case "thread:changed":
      return { selectorId: args.threadId, target: args.threadId ? { kind: "thread-detail", threadId: args.threadId } : { kind: "thread-list" } };
    case "project:changed":
      return { selectorId: args.projectId, target: args.projectId ? { kind: "project-detail", projectId: args.projectId } : { kind: "project-list" } };
    case "environment:changed":
      return { selectorId: args.environmentId, target: args.environmentId ? { kind: "environment-detail", environmentId: args.environmentId } : { kind: "environment-list" } };
    case "host:changed":
      return { selectorId: args.hostId, target: args.hostId ? { kind: "host-detail", hostId: args.hostId } : { kind: "host-list" } };
    case "system:changed":
    case "system:config-changed":
      return { target: { kind: "system" } };
    case "realtime:connection":
      return {};
  }
}

export class RoomRealtimeClient implements RoomRealtime {
  #transport: RoomSdkTransport;
  #subs = new Set<SubRecord>();
  #targets = new Map<string, { count: number; target: RealtimeSubscriptionTarget }>();
  #socket: RoomRealtimeSocket | null = null;
  #lastConn: RoomRealtimeConnectionEvent | null = null;
  #retryDelay = RETRY_BASE_MS;
  #reconnecting = false;
  #retryTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(args: { transport: RoomSdkTransport }) {
    this.#transport = args.transport;
  }

  subscribe<TEventName extends RoomRealtimeEventName>(
    args: RoomRealtimeSubscribeArgs<TEventName>,
  ): RoomRealtimeUnsubscribe {
    const { selectorId, target } = buildTarget(args);
    const rec: SubRecord = {
      active: true,
      event: args.event,
      selectorId,
      target,
      callback: args.callback as (event: never) => void,
    };
    this.#subs.add(rec);

    if (target) {
      this.#retainTarget(target);
      try {
        this.#ensureConnected();
      } catch (err) {
        this.#detach(rec);
        throw err;
      }
    } else if (this.#lastConn) {
      const snap = this.#lastConn;
      queueMicrotask(() => {
        if (rec.active && this.#lastConn === snap) this.#invoke(rec.callback, snap);
      });
    }

    return () => this.#detach(rec);
  }

  #detach(rec: SubRecord): void {
    if (!rec.active) return;
    rec.active = false;
    this.#subs.delete(rec);
    if (rec.target) this.#releaseTarget(rec.target);
    this.#shutdownIfIdle();
  }

  #retainTarget(target: RealtimeSubscriptionTarget): void {
    const key = realtimeSubscriptionTargetKey(target);
    const entry = this.#targets.get(key);
    if (entry) {
      entry.count += 1;
      return;
    }
    this.#targets.set(key, { count: 1, target });
    this.#send("subscribe", target);
  }

  #releaseTarget(target: RealtimeSubscriptionTarget): void {
    const key = realtimeSubscriptionTargetKey(target);
    const entry = this.#targets.get(key);
    if (!entry) return;
    if (entry.count > 1) {
      entry.count -= 1;
      return;
    }
    this.#targets.delete(key);
    this.#send("unsubscribe", target);
  }

  #send(type: "subscribe" | "unsubscribe", target: RealtimeSubscriptionTarget): void {
    if (this.#socket?.readyState !== WS_OPEN) return;
    const msg: ClientMessage = { type, target };
    this.#socket.send(JSON.stringify(msg));
  }

  #ensureConnected(): void {
    if (this.#targets.size === 0) return;
    if (this.#socket && (this.#socket.readyState === WS_OPEN || this.#socket.readyState === WS_CONNECTING)) return;

    const factory: RoomRealtimeSocketFactory | null =
      this.#transport.websocket ??
      (typeof WebSocket !== "undefined" ? (url) => wrapStandardWebsocket(new WebSocket(url)) : null);
    if (!factory) {
      throw new Error(
        "Cloudroom SDK realtime requires a WebSocket implementation. Pass websocket when creating the transport.",
      );
    }

    const ws = factory(resolveRealtimeUrl({ transport: this.#transport }));
    if (this.#retryTimer) {
      clearTimeout(this.#retryTimer);
      this.#retryTimer = null;
    }

    const wasReconnecting = this.#reconnecting;
    this.#socket = ws;
    this.#emitConn({ state: "connecting", reconnected: wasReconnecting, reconnectDelayMs: null });

    ws.onopen = () => {
      if (this.#socket !== ws) return;
      const reconnected = this.#reconnecting;
      this.#reconnecting = false;
      this.#retryDelay = RETRY_BASE_MS;
      for (const { target } of this.#targets.values()) this.#send("subscribe", target);
      this.#shutdownIfIdle();
      if (this.#socket !== ws) return;
      this.#emitConn({ state: "connected", reconnected, reconnectDelayMs: null });
    };

    ws.onmessage = (ev) => this.#onMessage(ev);
    ws.onerror = () => ws.close();

    ws.onclose = () => {
      if (this.#socket !== ws) return;
      this.#socket = null;
      if (this.#targets.size === 0) {
        if (this.#lastConn?.state !== "disconnected") {
          this.#emitConn({ state: "disconnected", reconnected: false, reconnectDelayMs: null });
        }
        return;
      }
      this.#reconnecting = true;
      const delay = this.#retryDelay;
      this.#emitConn({ state: "disconnected", reconnected: false, reconnectDelayMs: delay });
      if (this.#retryTimer || this.#socket) return;
      this.#retryTimer = setTimeout(() => {
        this.#retryTimer = null;
        this.#retryDelay = Math.min(delay * RETRY_FACTOR, RETRY_MAX_MS);
        try {
          this.#ensureConnected();
        } catch (err) {
          console.error("Cloudroom realtime reconnect failed", err);
        }
      }, delay);
    };
  }

  #shutdownIfIdle(): void {
    if (this.#targets.size > 0) return;
    let clearedTimer = false;
    if (this.#retryTimer) {
      clearTimeout(this.#retryTimer);
      this.#retryTimer = null;
      clearedTimer = true;
    }
    this.#reconnecting = false;
    this.#retryDelay = RETRY_BASE_MS;

    if (this.#socket && (this.#socket.readyState === WS_OPEN || this.#socket.readyState === WS_CONNECTING)) {
      const ws = this.#socket;
      this.#socket = null;
      this.#emitConn({ state: "disconnected", reconnected: false, reconnectDelayMs: null });
      ws.close();
      return;
    }
    if (clearedTimer) {
      this.#emitConn({ state: "disconnected", reconnected: false, reconnectDelayMs: null });
    }
  }

  #onMessage(ev: RoomRealtimeSocketMessageEvent): void {
    if (typeof ev.data !== "string") return;
    let raw: unknown;
    try {
      raw = JSON.parse(ev.data);
    } catch (err) {
      console.error("Cloudroom realtime ignored malformed websocket message", err);
      return;
    }
    if (raw && typeof raw === "object" && "type" in raw && typeof (raw as { type: unknown }).type === "string" && (raw as { type: string }).type !== "changed") {
      return;
    }
    const parsed = serverMessageLenientSchema.safeParse(raw);
    if (!parsed.success) {
      console.error("Cloudroom realtime ignored invalid websocket message", parsed.error);
      return;
    }
    this.#dispatch(parsed.data);
  }

  #dispatch(msg: ChangedMessage): void {
    for (const sub of [...this.#subs]) {
      if (!sub.active) continue;
      if (msg.entity === "system") {
        if (sub.event === "system:changed" || (sub.event === "system:config-changed" && msg.changes.includes("config-changed"))) {
          this.#invoke(sub.callback, msg);
        }
        continue;
      }
      const expectedEvent = `${msg.entity}:changed` as RoomRealtimeEventName;
      if (sub.event === expectedEvent && (sub.selectorId === undefined || sub.selectorId === msg.id)) {
        this.#invoke(sub.callback, msg);
      }
    }
  }

  #emitConn(ev: RoomRealtimeConnectionEvent): void {
    this.#lastConn = ev;
    for (const sub of [...this.#subs]) {
      if (sub.active && sub.event === "realtime:connection") this.#invoke(sub.callback, ev);
    }
  }

  #invoke(cb: (payload: never) => void, payload: unknown): void {
    try {
      cb(payload as never);
    } catch (err) {
      console.error("Cloudroom realtime listener failed", err);
    }
  }
}

export function createRoomRealtimeClient(args: { transport: RoomSdkTransport }): RoomRealtimeClient {
  return new RoomRealtimeClient(args);
}

// Compat re-exports
export {
  RoomRealtimeClient as BbRealtimeClient,
  createRoomRealtimeClient as createBbRealtimeClient,
};
export type {
  RoomRealtime as BbRealtime,
  RoomRealtimeCallback as BbRealtimeCallback,
  RoomRealtimeConnectionEvent as BbRealtimeConnectionEvent,
  RoomRealtimeConnectionState as BbRealtimeConnectionState,
  RoomRealtimeEventMap as BbRealtimeEventMap,
  RoomRealtimeEventName as BbRealtimeEventName,
  RoomRealtimeSubscribeArgs as BbRealtimeSubscribeArgs,
  RoomRealtimeSubscribeArgsUnion as BbRealtimeSubscribeArgsUnion,
  RoomRealtimeUnsubscribe as BbRealtimeUnsubscribe,
};
