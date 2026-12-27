import type {
  ExperimentalPluginWebSocket,
  ExperimentalPluginWebSocketHandlers,
} from "@cloudroom/plugin-sdk";
import type { WSContext, WSEvents, WSMessageReceive } from "hono/ws";
import type { PluginWebSocketRouteRecord } from "../../services/plugins/plugin-api.js";
import type { PluginService } from "../../services/plugins/plugin-service.js";

const RELOAD_SHUTDOWN_CODE = 1012;
const RELOAD_SHUTDOWN_REASON = "Plugin reloaded or disabled";

async function decodeBinaryOrTextFrame(
  raw: WSMessageReceive,
): Promise<string | Uint8Array> {
  if (typeof raw === "string") {
    return raw;
  }
  if (raw instanceof Blob) {
    return new Uint8Array(await raw.arrayBuffer());
  }
  return new Uint8Array(raw);
}

function copyToStandaloneBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

class PluginSocketSession {
  readonly facade: ExperimentalPluginWebSocket;
  private tail: Promise<void> = Promise.resolve();

  constructor(
    private readonly rawSocket: WSContext,
    private readonly pluginId: string,
    private readonly plugins: PluginService,
    private readonly route: PluginWebSocketRouteRecord,
    private readonly handlers: ExperimentalPluginWebSocketHandlers,
  ) {
    this.facade = {
      close: (code, reason) => this.rawSocket.close(code, reason),
      get readyState() {
        return rawSocket.readyState;
      },
      send: (payload) => {
        if (typeof payload === "string") {
          this.rawSocket.send(payload);
          return;
        }
        this.rawSocket.send(copyToStandaloneBuffer(payload));
      },
    };
  }

  handleOpen(): void {
    if (!this.route.active) {
      this.facade.close(RELOAD_SHUTDOWN_CODE, RELOAD_SHUTDOWN_REASON);
      return;
    }
    this.route.sockets.add(this.facade);
    if (typeof this.handlers.onOpen === "function") {
      this.runSerialized("open", () => this.handlers.onOpen?.(this.facade));
    }
  }

  handleMessage(data: WSMessageReceive): void {
    if (
      typeof this.handlers.onMessage !== "function" ||
      !this.route.active ||
      !this.route.sockets.has(this.facade)
    ) {
      return;
    }
    this.runSerialized("message", async () => {
      const payload = await decodeBinaryOrTextFrame(data);
      await this.handlers.onMessage?.(this.facade, payload);
    });
  }

  handleClose(code: number, reason: string): void {
    if (!this.route.sockets.delete(this.facade)) {
      return;
    }
    if (typeof this.handlers.onClose === "function") {
      this.runSerialized("close", () =>
        this.handlers.onClose?.(this.facade, { code, reason }),
      );
    }
  }

  handleError(event: Event): void {
    if (typeof this.handlers.onError !== "function") {
      return;
    }
    const err =
      "error" in event && event.error instanceof Error
        ? event.error
        : new Error("WebSocket transport error");
    this.runSerialized("error", () =>
      this.handlers.onError?.(this.facade, err),
    );
  }

  private runSerialized(
    phase: "open" | "message" | "close" | "error",
    task: () => void | Promise<void>,
  ): void {
    const previous = this.tail;
    const current = this.plugins.invokeWebSocketEvent(
      this.pluginId,
      this.route,
      phase,
      async () => {
        await previous;
        await task();
      },
    );
    this.tail = current;
  }
}

export function createPluginWebSocketBridge(args: {
  handlers: ExperimentalPluginWebSocketHandlers;
  pluginId: string;
  plugins: PluginService;
  route: PluginWebSocketRouteRecord;
}): WSEvents {
  const sessions = new WeakMap<WSContext, PluginSocketSession>();

  const sessionFor = (socket: WSContext): PluginSocketSession => {
    const existing = sessions.get(socket);
    if (existing) return existing;
    const created = new PluginSocketSession(
      socket,
      args.pluginId,
      args.plugins,
      args.route,
      args.handlers,
    );
    sessions.set(socket, created);
    return created;
  };

  return {
    onOpen: (_event, socket) => sessionFor(socket).handleOpen(),
    onMessage: (event, socket) => sessionFor(socket).handleMessage(event.data),
    onClose: (event, socket) =>
      sessionFor(socket).handleClose(event.code, event.reason),
    onError: (event, socket) => sessionFor(socket).handleError(event),
  };
}
