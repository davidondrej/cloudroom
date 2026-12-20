import { useQuery } from "@tanstack/react-query";
import type {
  SystemEnvironmentProvider,
  SystemEnvironmentProvidersQuery,
} from "@cloudroom/server-contract";
import {
  environmentProviderListCacheKey,
  readCachedEnvironmentProviderList,
  writeCachedEnvironmentProviderList,
} from "@/lib/environment-provider-list-cache";
import { sdk } from "@/lib/sdk";
import { SERVER_SESSION_QUERY_POLICY } from "./query-policies";

const KEY_TAG = "systemEnvironmentProviders" as const;
const FALLBACK_PROVIDERS: readonly SystemEnvironmentProvider[] = Object.freeze(
  [],
);

export function systemEnvironmentProvidersQueryKey(): readonly [typeof KEY_TAG];
export function systemEnvironmentProvidersQueryKey(
  query: SystemEnvironmentProvidersQuery,
): readonly [typeof KEY_TAG, string | null, string | null];
export function systemEnvironmentProvidersQueryKey(
  query?: SystemEnvironmentProvidersQuery,
):
  | readonly [typeof KEY_TAG]
  | readonly [typeof KEY_TAG, string | null, string | null] {
  return query === undefined
    ? [KEY_TAG]
    : [KEY_TAG, query.projectId ?? null, query.hostId ?? null];
}

export function useSystemEnvironmentProviders(
  query: SystemEnvironmentProvidersQuery = {},
): { providers: readonly SystemEnvironmentProvider[] | undefined } {
  const storageKey = environmentProviderListCacheKey({
    hostId: query.hostId ?? null,
    projectId: query.projectId ?? null,
  });

  const result = useQuery({
    ...SERVER_SESSION_QUERY_POLICY,
    placeholderData: () =>
      readCachedEnvironmentProviderList(storageKey) ?? undefined,
    queryFn: async () => {
      const list = await sdk.environments.listProviders(query);
      writeCachedEnvironmentProviderList(storageKey, list);
      return list;
    },
    queryKey: systemEnvironmentProvidersQueryKey(query),
  });

  return {
    providers: result.isError ? FALLBACK_PROVIDERS : result.data,
  };
}
