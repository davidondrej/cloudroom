import type { ExperimentalProviderModelPickerRouting } from "@cloudroom/plugin-sdk";
import type { SystemProvidersQuery } from "@cloudroom/server-contract";

export interface ResolvedPluginExecutionRouting {
  key: string;
  query: SystemProvidersQuery;
}

export function resolvePluginExecutionRouting(
  routing: ExperimentalProviderModelPickerRouting | undefined,
): ResolvedPluginExecutionRouting {
  switch (routing?.kind) {
    case "host":
      return {
        key: `host:${routing.hostId}`,
        query: { hostId: routing.hostId },
      };
    case "environment":
      return {
        key: `environment:${routing.environmentId}`,
        query: { environmentId: routing.environmentId },
      };
    default:
      return {
        key: "primary",
        query: {},
      };
  }
}
