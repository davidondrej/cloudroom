import { clientMessageSchema, type PongMessage } from "@cloudroom/domain";
import { parseSocketMessage } from "./decode-payload.js";
import type { NotificationHub } from "./hub.js";
import type { WatchInterestCoordinator } from "./watch-interests.js";

const SERIALIZED_PONG = JSON.stringify({ type: "pong" } satisfies PongMessage);

interface ClientTransportSocket {
  close(code?: number, reason?: string): void;
  send(data: string): void;
}

interface ClientProtocolDependencies {
  hub: NotificationHub;
  watchInterests: Pick<
    WatchInterestCoordinator,
    "subscribe" | "unsubscribe" | "releaseSocket"
  >;
}

export function onClientSocketOpen(
  hub: NotificationHub,
  socket: ClientTransportSocket,
): void {
  hub.registerClient(socket);
}

export function onClientSocketMessage(
  deps: ClientProtocolDependencies,
  socket: ClientTransportSocket,
  raw: unknown,
): void {
  const frame = parseSocketMessage(socket, raw, clientMessageSchema);
  if (frame === null) {
    return;
  }

  if (frame.type === "ping") {
    socket.send(SERIALIZED_PONG);
    return;
  }
  if (frame.type === "subscribe") {
    deps.hub.subscribe(socket, frame.target);
    deps.watchInterests.subscribe(socket, frame.target);
    return;
  }
  if (frame.type === "unsubscribe") {
    deps.hub.unsubscribe(socket, frame.target);
    deps.watchInterests.unsubscribe(socket, frame.target);
    return;
  }

  const unexpected: never = frame;
  throw new Error(
    `Unsupported client WebSocket message: ${String(unexpected)}`,
  );
}

export function onClientSocketClose(
  deps: Pick<ClientProtocolDependencies, "hub"> & {
    watchInterests: Pick<WatchInterestCoordinator, "releaseSocket">;
  },
  socket: ClientTransportSocket,
): void {
  deps.watchInterests.releaseSocket(socket);
  deps.hub.unregisterClient(socket);
}
