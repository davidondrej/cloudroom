import { WebSocket as WsClient } from "ws";

export type NodeWebSocketHeaders =
  | Record<string, string>
  | (() => Record<string, string>);

interface WebSocketCtor {
  new (url: string | URL, subprotocols?: string | string[]): object;
}

export function createNodeWebSocketConstructor(
  headersOrProvider: NodeWebSocketHeaders | undefined,
): WebSocketCtor {
  if (headersOrProvider === undefined) {
    return WsClient;
  }
  const resolveHeaders =
    typeof headersOrProvider === "function"
      ? headersOrProvider
      : () => headersOrProvider;

  return class AuthenticatedWebSocket extends WsClient {
    constructor(url: string | URL, subprotocols?: string | string[]) {
      super(url, subprotocols, { headers: resolveHeaders() });
    }
  };
}
