import { Hono } from "hono";
import type {
  ExperimentalPluginWebSocket,
  ExperimentalPluginWebSocketHandlers,
  PluginHttp,
  PluginRealtime,
} from "@cloudroom/plugin-sdk";
import {
  adoptHttpRouteResponse,
  normalizeHttpRouteRegistration,
  normalizeRealtimePayload,
  normalizeWebSocketRouteRegistration,
} from "../../internal/host-policy.js";
import { formatError, type FakeHostState } from "./state.js";
import type {
  ClosableWebSocketSession,
  ExperimentalFakeWebSocketSession,
} from "./types.js";

const WS_HANDLER_NAMES = ["onOpen", "onMessage", "onClose", "onError"] as const;

export function buildHttpApi(state: FakeHostState): PluginHttp {
  return {
    route(method, path, handler, opts) {
      state.assertLive();
      const route = normalizeHttpRouteRegistration(
        method,
        path,
        handler,
        opts,
        state.httpRoutes,
      );
      state.httpRoutes.push({ ...route, handler });
    },
    experimental_websocket(path, handler, opts) {
      state.assertLive();
      const route = normalizeWebSocketRouteRegistration(
        path,
        handler,
        opts,
        state.websocketRoutes,
      );
      state.websocketRoutes.push({ ...route, handler });
    },
  };
}

export function buildRealtimeApi(state: FakeHostState): PluginRealtime {
  return {
    publish(channel, payload) {
      state.assertLive();
      state.realtimeSignals.push({
        channel,
        payload: normalizeRealtimePayload(channel, payload),
      });
    },
  };
}

export async function dispatchFakeHttp(
  state: FakeHostState,
  method: string,
  path: string,
  init?: RequestInit,
): Promise<Response> {
  const normalizedMethod = String(method).toUpperCase();
  const pathname = new URL(path, "http://plugin.test").pathname;
  const matched = state.httpRoutes.find(
    (route) => route.method === normalizedMethod && route.path === pathname,
  );
  if (matched === undefined) {
    const listed =
      state.httpRoutes
        .map((route) => `${route.method} ${route.path}`)
        .join(", ") || "(none)";
    throw new Error(
      `no http route ${normalizedMethod} ${pathname} is registered — registered: ${listed}`,
    );
  }

  const router = new Hono();
  router.on(matched.method, matched.path, async (context) => {
    try {
      return adoptHttpRouteResponse(await matched.handler(context));
    } catch (error) {
      const detail = formatError(error);
      state.emitLog(
        "warn",
        `http ${matched.method} ${matched.path} failed: ${detail}`,
      );
      return context.json(
        { ok: false, error: `plugin route failed: ${detail}` },
        500,
      );
    }
  });
  return router.request(path, { ...init, method: normalizedMethod });
}

function connectWebSocketHandlers(
  state: FakeHostState,
  routePath: string,
  connect: () => ExperimentalPluginWebSocketHandlers,
): ExperimentalPluginWebSocketHandlers {
  try {
    const handlers = connect();
    if (
      typeof handlers !== "object" ||
      handlers === null ||
      Array.isArray(handlers)
    ) {
      throw new Error("websocket route handler must return an object");
    }
    for (const callbackName of WS_HANDLER_NAMES) {
      const candidate = handlers[callbackName];
      if (candidate !== undefined && typeof candidate !== "function") {
        throw new Error(
          `websocket route handler ${callbackName} must be a function`,
        );
      }
    }
    return handlers;
  } catch (error) {
    state.emitLog(
      "warn",
      `websocket ${routePath} connect failed: ${formatError(error)}`,
    );
    throw error;
  }
}

async function createWebSocketSession(
  state: FakeHostState,
  routePath: string,
  handlers: ExperimentalPluginWebSocketHandlers,
): Promise<ExperimentalFakeWebSocketSession & ClosableWebSocketSession> {
  const sent: Array<string | Uint8Array> = [];
  const closeCalls: Array<{ code: number | null; reason: string | null }> = [];
  let readyState = 0;
  let closed = false;
  let serialQueue = Promise.resolve();

  const enqueue = async (
    phase: "open" | "message" | "close" | "error",
    fn: () => void | Promise<void>,
  ): Promise<void> => {
    serialQueue = serialQueue.then(async () => {
      try {
        await fn();
      } catch (error) {
        state.emitLog(
          "warn",
          `websocket ${routePath} ${phase} failed: ${formatError(error)}`,
        );
      }
    });
    await serialQueue;
  };

  const socket: ExperimentalPluginWebSocket = {
    send(data) {
      sent.push(typeof data === "string" ? data : new Uint8Array(data));
    },
    close(code, reason) {
      closeCalls.push({ code: code ?? null, reason: reason ?? null });
      if (readyState < 2) readyState = 2;
    },
    get readyState() {
      return readyState;
    },
  };

  const finalizeClose = async (code: number, reason: string): Promise<void> => {
    if (closed) return;
    closed = true;
    readyState = 3;
    state.websocketSessions.delete(session);
    if (handlers.onClose !== undefined) {
      await enqueue("close", () =>
        handlers.onClose?.(socket, { code, reason }),
      );
    }
  };

  const session: ExperimentalFakeWebSocketSession & ClosableWebSocketSession = {
    sent,
    closeCalls,
    get readyState() {
      return readyState;
    },
    async receive(data) {
      if (readyState !== 1) {
        throw new Error("cannot receive a websocket message while not open");
      }
      if (handlers.onMessage !== undefined) {
        await enqueue("message", () => handlers.onMessage?.(socket, data));
      }
    },
    async close(code = 1000, reason = "") {
      if (readyState < 2) socket.close(code, reason);
      await finalizeClose(code, reason);
    },
    async error(error) {
      if (handlers.onError !== undefined) {
        await enqueue("error", () => handlers.onError?.(socket, error));
      }
    },
    async closeForReload() {
      socket.close(1012, "Plugin reloaded or disabled");
      await finalizeClose(1012, "Plugin reloaded or disabled");
    },
  };

  state.websocketSessions.add(session);
  readyState = 1;
  if (handlers.onOpen !== undefined) {
    await enqueue("open", () => handlers.onOpen?.(socket));
  }
  return session;
}

export async function openFakeWebSocket(
  state: FakeHostState,
  path: string,
  init?: RequestInit,
): Promise<ExperimentalFakeWebSocketSession> {
  state.assertLive();
  const url = new URL(path, "http://plugin.test");
  const matched = state.websocketRoutes.find(
    (route) => route.path === url.pathname,
  );
  if (matched === undefined) {
    const listed =
      state.websocketRoutes.map((route) => route.path).join(", ") || "(none)";
    throw new Error(
      `no websocket route ${url.pathname} is registered — registered: ${listed}`,
    );
  }
  const request = new Request(url, { ...init, method: "GET" });
  const handlers = connectWebSocketHandlers(state, matched.path, () =>
    matched.handler({ request, url, headers: request.headers }),
  );
  return createWebSocketSession(state, matched.path, handlers);
}
