import type { SystemProvidersQuery } from "@cloudroom/server-contract";
import type { ExperimentalProviderModelPickerRouting } from "@cloudroom/plugin-sdk";

export interface ResolvedPluginExecutionRouting {
  key: string;
  query: SystemProvidersQuery;
}

export function resolvePluginExecutionRouting(
  routing: ExperimentalProviderModelPickerRouting | undefined,
): ResolvedPluginExecutionRouting {
  if (routing?.kind === "host") {
    return {
      key: `host:${routing.hostId}`,
      query: { hostId: routing.hostId },
    };
  }
  if (routing?.kind === "environment") {
    return {
      key: `environment:${routing.environmentId}`,
      query: { environmentId: routing.environmentId },
    };
  }
  return { key: "primary", query: {} };
}
