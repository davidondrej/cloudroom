import type { BridgeProtocolAdapter } from "./bridge-protocol-adapter.js";
import type { ProviderExecutionContext } from "./provider-adapter.js";
import type { AgentRuntimeExecutionOptions } from "./types.js";

export function assertProviderSupportsExecutionOptions({
  adapter,
  options,
  providerId,
}: {
  adapter: BridgeProtocolAdapter;
  options: AgentRuntimeExecutionOptions;
  providerId: string;
}): void {
  const violations: ReadonlyArray<readonly [boolean, string]> = [
    [
      Boolean(options.serviceTier && options.serviceTier !== "default") &&
        !adapter.capabilities.supportsServiceTier,
      `Provider "${providerId}" does not support service tiers.`,
    ],
    [
      !adapter.capabilities.permissionModes.includes(options.permissionMode),
      `Provider "${providerId}" does not support permission mode "${options.permissionMode}".`,
    ],
  ];
  const failure = violations.find(([failed]) => failed);
  if (failure) {
    throw new Error(failure[1]);
  }
}

export function toProviderExecutionContext({
  envVars,
  execOpts,
  instructions,
}: {
  envVars: Record<string, string>;
  execOpts: AgentRuntimeExecutionOptions;
  instructions: string | undefined;
}): ProviderExecutionContext {
  const { promptMode, ...baseOptions } = execOpts;
  return {
    ...baseOptions,
    envVars,
    instructions,
    ...(promptMode === undefined ? {} : { promptMode }),
  };
}
