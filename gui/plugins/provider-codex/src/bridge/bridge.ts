#!/usr/bin/env node

import {
  BRIDGE_JSON_RPC_ERRORS,
  createBridgeLineHandler,
  experimental_defineProviderBridge,
  runBridgeRequest,
} from "@cloudroom/plugin-sdk/provider-bridge";
import { killAllCodexAppServers } from "./app-server-connection.js";
import { BridgeIoChannel, decodeBridgeMessage } from "./bridge-protocol.js";
import { resolveAppServerLaunch } from "./error-classification.js";
import { createBridgeState } from "./session-state.js";
import { dispatchBridgeCommand } from "./thread-ops.js";

export { resolveAppServerLaunch };

export interface CodexBridgeInstance {
  readonly handleLine: (line: string) => void;
  setTempDir(dir: string): void;
  killAllChildren(): Promise<void>;
  exitAfterChildren(): void;
}

export function createCodexBridge(): CodexBridgeInstance {
  const io = new BridgeIoChannel();
  const state = createBridgeState(io);

  const sendBoundError = (
    id: string | number,
    code: number,
    message: string,
    data?: Record<string, unknown>,
  ): void => {
    state.io.sendError(id, code, message, data);
  };

  const handleParsedMessage = (raw: unknown): void => {
    const decoded = decodeBridgeMessage(raw);
    switch (decoded.kind) {
      case "stop-requested":
        state.sessions.get(decoded.threadId)?.stopRequested.abort();
        return;
      case "runtime-response":
        state.io.deliverRuntimeResponse(decoded.response);
        return;
      case "ignored":
        return;
      case "unknown-method":
        sendBoundError(
          decoded.id,
          BRIDGE_JSON_RPC_ERRORS.METHOD_NOT_FOUND,
          `Unknown method "${decoded.method}"`,
        );
        return;
      case "invalid-params":
        sendBoundError(
          decoded.id,
          BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
          `Invalid params for "${decoded.method}": ${decoded.issues}`,
        );
        return;
      case "request":
        runBridgeRequest({
          request: decoded.request,
          handleRequest: (req) => dispatchBridgeCommand(state, req),
          sendError: sendBoundError,
        });
        return;
    }
  };

  const handleLine = createBridgeLineHandler({ handleParsedMessage });

  const killAllChildren = (): Promise<void> => {
    for (const session of state.sessions.values()) {
      session.closing = true;
      session.connection = null;
    }
    state.sessions.clear();
    state.missingToolNotices.clear();
    state.archivedRefusals.clear();
    return killAllCodexAppServers();
  };

  const exitAfterChildren = (): void => {
    // Wait for child shutdown so SIGKILL fallback runs before exit (#607).
    state.stoppingAll ??= killAllChildren();
    void state.stoppingAll.finally(() => process.exit(0));
  };

  return {
    handleLine,
    setTempDir(dir: string) {
      state.tempDir = dir;
    },
    killAllChildren,
    exitAfterChildren,
  };
}

const defaultBridge = createCodexBridge();

export const handleLine = defaultBridge.handleLine;

/** @internal Test cleanup for bridge tests that create a persistent child. */
export const experimental_killAllChildrenForTests =
  defaultBridge.killAllChildren;

export const experimental_providerBridge = experimental_defineProviderBridge({
  handleLine,
  start: (context) => {
    defaultBridge.setTempDir(context.tempDir);
  },
  onClose: defaultBridge.exitAfterChildren,
  onSigterm: defaultBridge.exitAfterChildren,
  onSigint: defaultBridge.exitAfterChildren,
});
