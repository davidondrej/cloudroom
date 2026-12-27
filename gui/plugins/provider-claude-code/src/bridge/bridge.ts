#!/usr/bin/env node
import {
  createBridgeLineHandler,
  experimental_defineProviderBridge,
} from "@cloudroom/plugin-sdk/provider-bridge";
import { ClaudeBridgeRuntime } from "./bridge-runtime.js";

export { withoutBlankAccountEnv } from "./session-env.js";
export {
  CLAUDE_BYPASS_WAIVABLE_REMOVAL_CHECK_PATTERNS,
  isClaudeBypassWaivableRemovalCheck,
} from "./tool-policy.js";

const bridgeRuntime = new ClaudeBridgeRuntime();

export const handleLine = createBridgeLineHandler({
  handleParsedMessage: (parsed) => bridgeRuntime.handleParsedMessage(parsed),
});

export const experimental_providerBridge = experimental_defineProviderBridge({
  handleLine,
  onClose: () => {
    bridgeRuntime.shutdownGracefully(
      "Bridge closed while awaiting permission approval",
    );
  },
  onSigint: () => {
    bridgeRuntime.shutdownGracefully(
      "Bridge interrupted while awaiting permission approval",
    );
  },
  onSigterm: () => {
    bridgeRuntime.shutdownGracefully(
      "Bridge shutting down while awaiting permission approval",
    );
  },
  start: (context) => {
    bridgeRuntime.setDataDir(context.dataDir);
  },
});
