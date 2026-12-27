import type { QueryClient, QueryKey } from "@tanstack/react-query";

export interface QueryClientArg {
  queryClient: QueryClient;
}

export interface EnvironmentArg extends QueryClientArg {
  environmentId: string;
}

export interface OptionalEnvironmentArg extends QueryClientArg {
  environmentId: string | null | undefined;
}

export interface ProjectArg extends QueryClientArg {
  projectId: string;
}

export interface QueryKeysArg extends QueryClientArg {
  queryKeys: readonly QueryKey[];
}

export interface ThreadArg extends QueryClientArg {
  threadId: string;
}
