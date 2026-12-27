import { PROVIDER_BRIDGE_RECORD_DIR_ENV } from "./bridge-recorder.js";

export function withoutBridgeRuntimeEnv(
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = { ...env };
  delete sanitized.ELECTRON_RUN_AS_NODE;
  delete sanitized[PROVIDER_BRIDGE_RECORD_DIR_ENV];
  return sanitized;
}
