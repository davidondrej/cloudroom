import {
  formatEnvironmentDisplay,
  type EnvironmentDisplayInfo,
  type EnvironmentDisplayProviderLookup,
} from "@cloudroom/core-ui";
import { RoomRequestTimeoutError, type RoomSdk } from "@cloudroom/sdk";
import { getErrorMessage } from "./helpers.js";

export interface ThreadEnvironmentInfo {
  display: EnvironmentDisplayInfo;
  hostId: string;
}

async function lookupEnvProvider(
  providerId: string | null,
  sdk: RoomSdk,
  signal?: AbortSignal,
): Promise<EnvironmentDisplayProviderLookup> {
  if (providerId === null) return { status: "loaded", provider: null };
  // Provider names are optional display metadata and need caller proof; fall back to the raw ID on failure.
  const providers = await sdk.environments.listProviders({ signal }).catch((err: unknown) => {
    if (err instanceof RoomRequestTimeoutError) throw err;
    return [];
  });
  const hit = providers.find((p) => p.id === providerId);
  return {
    status: "loaded",
    provider: hit ? { id: hit.id, displayName: hit.displayName, icon: hit.icon } : null,
  };
}

export async function fetchEnvironmentInfo(args: {
  environmentId: string;
  sdk: RoomSdk;
  signal?: AbortSignal;
}): Promise<ThreadEnvironmentInfo | null> {
  try {
    const env = await args.sdk.environments.get({
      environmentId: args.environmentId,
      signal: args.signal,
    });
    return {
      display: formatEnvironmentDisplay({
        environment: env,
        host: { locality: "local", identity: null },
        providerLookup: await lookupEnvProvider(env.environmentProviderId, args.sdk, args.signal),
      }),
      hostId: env.hostId,
    };
  } catch (err) {
    if (err instanceof RoomRequestTimeoutError) throw err;
    console.error(`Warning: could not load environment ${args.environmentId}: ${getErrorMessage(err)}`);
    return null;
  }
}

export function printEnvironmentInfo(info: ThreadEnvironmentInfo): void {
  console.log(`  Environment: ${info.display.modeLabel} (${info.display.id})`);
}
