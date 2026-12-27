import {
  createBridgeProtocolAdapter,
  type BridgeProtocolAdapter,
} from "./bridge-protocol-adapter.js";
import type { CreateBridgeAdapterOptions } from "./provider-adapter.js";
import { resolveBridgeWorkerProcessArgs } from "./shared/bridge-path.js";

function collectPassthroughEnv(
  keys: readonly string[],
  overrides: Record<string, string> | undefined,
): Record<string, string> {
  const picked = keys.flatMap((key): Array<readonly [string, string]> => {
    const value = process.env[key];
    return value ? [[key, value]] : [];
  });
  return Object.assign(Object.fromEntries(picked), overrides);
}

function assembleStaticProviderOptions(
  launchOptions: Record<string, unknown>,
  extraWriteRoots: readonly string[],
): Record<string, unknown> | undefined {
  const entries = Object.entries(launchOptions);
  if (extraWriteRoots.length > 0) {
    entries.push(["additionalWorkspaceWriteRoots", [...extraWriteRoots]]);
  }
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

export function createProviderForId(
  providerId: string,
  adapterOptions: CreateBridgeAdapterOptions,
): BridgeProtocolAdapter {
  const { bridgeLaunch } = adapterOptions;
  const { capabilities, dataDir, envPassthrough, pluginId, source } =
    bridgeLaunch;
  const workerArgs = resolveBridgeWorkerProcessArgs(
    adapterOptions.bridgeBundleDir === undefined
      ? {}
      : { bridgeBundleDir: adapterOptions.bridgeBundleDir },
  );
  // Same V8 nursery cap as the server and host daemon.
  const processArgs = ["--max-semi-space-size=8"].concat(
    workerArgs,
    [source.artifactPath, pluginId, dataDir],
    adapterOptions.bridgeTempDir === undefined
      ? []
      : [adapterOptions.bridgeTempDir],
  );
  const staticProviderOptions = assembleStaticProviderOptions(
    bridgeLaunch.providerOptions,
    adapterOptions.additionalWorkspaceWriteRoots,
  );

  return createBridgeProtocolAdapter({
    capabilities: {
      fork: capabilities.fork,
      permissionModes: [...capabilities.permissionModes],
      supportsServiceTier: capabilities.supportsServiceTier,
      supportsThreadArchive: capabilities.supportsThreadArchive,
      supportsThreadRename: capabilities.supportsThreadRename,
    },
    id: providerId,
    process: {
      args: processArgs,
      command: adapterOptions.bridgeNodeExecutablePath ?? "node",
      env: collectPassthroughEnv(envPassthrough, adapterOptions.bridgeNodeEnv),
    },
    ...(staticProviderOptions === undefined ? {} : { staticProviderOptions }),
  });
}
