import {
  isServerProofValid,
  newServerChallenge,
  SERVER_CHALLENGE_HEADER,
  SERVER_PROOF_HEADER,
} from "@cloudroom/config/caller-proof";
import { WebSocket as WsClient } from "ws";

export type NodeWebSocketHeaders =
  | Record<string, string>
  | (() => Record<string, string>);

/** The server shares this data folder, so its handshake must prove it (#4456). */
export interface WebSocketServerProof {
  readonly dataDir: string;
  readonly serverUrl: string;
}

interface WebSocketCtor {
  new (url: string | URL, subprotocols?: string | string[]): object;
}

export function createNodeWebSocketConstructor(
  headersOrProvider: NodeWebSocketHeaders | undefined,
  serverProof?: WebSocketServerProof,
): WebSocketCtor {
  if (headersOrProvider === undefined && serverProof === undefined) {
    return WsClient;
  }
  const resolveHeaders =
    typeof headersOrProvider === "function"
      ? headersOrProvider
      : () => headersOrProvider ?? {};

  return class AuthenticatedWebSocket extends WsClient {
    constructor(url: string | URL, subprotocols?: string | string[]) {
      const challenge = serverProof && newServerChallenge();
      super(url, subprotocols, {
        headers: challenge
          ? { ...resolveHeaders(), [SERVER_CHALLENGE_HEADER]: challenge }
          : resolveHeaders(),
      });
      if (!serverProof || !challenge) return;
      // ws skips `open` for a socket ended here, so no message is ever read from it.
      this.once("upgrade", (response) => {
        const proof = response.headers[SERVER_PROOF_HEADER];
        if (
          !isServerProofValid({
            challenge,
            dataDir: serverProof.dataDir,
            proof: typeof proof === "string" ? proof : null,
            serverUrl: serverProof.serverUrl,
          })
        ) {
          this.terminate();
        }
      });
    }
  };
}
