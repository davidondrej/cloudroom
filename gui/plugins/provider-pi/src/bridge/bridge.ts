#!/usr/bin/env node

import {
  createBridgeIo,
  createBridgeLineHandler,
  experimental_defineProviderBridge,
  type BridgeToolCallRequest,
} from "@cloudroom/plugin-sdk/provider-bridge";
import type { InteractionUiRequest } from "../extension-ui-contract.js";
import {
  PiBridgeController,
  type BridgeNotification,
} from "./bridge-controller.js";

const transport = createBridgeIo<
  BridgeNotification | BridgeToolCallRequest | InteractionUiRequest
>();

const controller = new PiBridgeController(transport);

export const handleLine = createBridgeLineHandler({
  handleParsedMessage: controller.handleParsedMessage,
});

/** @internal Test inspection: scratch directory path used by this bridge process. */
export function experimental_scratchDirForTests(): string {
  return controller.getScratchDir();
}

/** @internal Test inspection: live session owners and retained translator thread entries. */
export function experimental_sessionStatsForTests(): {
  activeSessions: number;
  retainedTranslatorThreads: number;
} {
  return controller.getSessionStats();
}

/** @internal Test teardown: close every child, clear caches, and drop private scratch files. */
export function experimental_closeAllForTests(): Promise<void> {
  return controller.resetForTests();
}

/**
 * Shared Pi bridge definition reused by sibling plugins (`provider-cloudroom-agent`,
 * `provider-uncensored`) to run Pi under isolated credentials and model catalogs.
 */
export const piProviderBridgeDefinition: Parameters<
  typeof experimental_defineProviderBridge
>[0] = {
  handleLine,
  start: (context) => {
    controller.configureHostContext(context);
  },
  onClose: () => {
    void controller
      .shutdownAll("Pi bridge shutting down while tool call was pending")
      .finally(() => {
        process.exit(0);
      });
  },
  onSigterm: () => {
    void controller
      .shutdownAll("Pi bridge terminated while tool call was pending")
      .finally(() => {
        process.exit(0);
      });
  },
};

export const experimental_providerBridge = experimental_defineProviderBridge(
  piProviderBridgeDefinition,
);
