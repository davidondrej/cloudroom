import { useMemo } from "react";
import { keepPreviousData, skipToken, useQuery } from "@tanstack/react-query";
import type { Host } from "@cloudroom/domain";
import type { HostDirectoryListing } from "@cloudroom/server-contract";
import { useSystemConfig } from "@/hooks/queries/system-queries";
import { useHostListRealtimeSubscription } from "@/hooks/useRealtimeSubscription";
import { sdk } from "@/lib/net/sdk";
import type { QueryOptions } from "./query-helpers";
import {
  hostCloneDefaultPathQueryKey,
  hostDirectoryQueryKey,
  hostsQueryKey,
} from "./query-keys";

const HOSTS_STALE_MS = 60_000;
const DIRECTORY_STALE_MS = 30_000;
const FOLDER_INDEX_WARM_STALE_MS = 5 * 60_000;

export type HostScope = "persistent" | "all";

export function useHosts(
  options?: QueryOptions & { includeCreating?: boolean },
) {
  const isEnabled = options?.enabled ?? true;
  const includeCreating = options?.includeCreating ?? false;
  useHostListRealtimeSubscription({ enabled: isEnabled });

  return useQuery<Host[]>({
    enabled: isEnabled,
    queryFn: ({ signal }) => sdk.hosts.list({ includeCreating, signal }),
    queryKey: hostsQueryKey(includeCreating),
    staleTime: HOSTS_STALE_MS,
  });
}

export function selectHosts(
  hosts: readonly Host[] | undefined,
  scope: HostScope,
): Host[] {
  if (!hosts || hosts.length === 0) return [];
  if (scope === "all") return Array.from(hosts);
  return hosts.filter((entry) => entry.type !== "ephemeral");
}

export function selectPrimaryHost(
  hosts: readonly Host[] | undefined,
  primaryHostId: string | null,
): Host | null {
  const persistent = selectHosts(hosts, "persistent");
  if (persistent.length === 0) return null;
  if (primaryHostId !== null) {
    return persistent.find((entry) => entry.id === primaryHostId) ?? null;
  }
  return (
    persistent.find((entry) => entry.status === "connected") ??
    persistent[0] ??
    null
  );
}

export function usePrimaryHost(options?: QueryOptions): Host | null {
  const hostsResult = useHosts(options);
  const configResult = useSystemConfig(options);
  const primaryId = configResult.data?.primaryHostId ?? null;
  return useMemo(
    () => selectPrimaryHost(hostsResult.data, primaryId),
    [hostsResult.data, primaryId],
  );
}

export function useHostCloneDefaultPath(
  hostId: string | null,
  projectId: string | null,
  options?: QueryOptions,
) {
  const canQuery =
    (options?.enabled ?? true) && hostId !== null && projectId !== null;
  return useQuery<string>({
    queryFn: canQuery
      ? async ({ signal }) => {
          const result = await sdk.hosts.cloneDefaultPath({
            hostId,
            projectId,
            signal,
          });
          return result.path;
        }
      : skipToken,
    queryKey: hostCloneDefaultPathQueryKey(hostId, projectId),
    staleTime: HOSTS_STALE_MS,
  });
}

/** Searches folders under a host's home directory; empty search warms the host index. */
export function useHostFolderSearch(hostId: string | null, search: string) {
  return useQuery<HostDirectoryListing>({
    enabled: hostId != null,
    placeholderData: keepPreviousData,
    queryFn: ({ signal }) =>
      sdk.hosts.directory({ hostId: hostId!, search, signal }),
    queryKey: ["host-folder-search", hostId, search],
    retry: false,
    staleTime: search ? DIRECTORY_STALE_MS : FOLDER_INDEX_WARM_STALE_MS,
  });
}

export function useHostDirectory(
  hostId: string | null,
  path: string | null,
  options?: { retry?: false },
) {
  return useQuery<HostDirectoryListing>({
    ...options,
    enabled: hostId != null,
    placeholderData: keepPreviousData,
    queryFn: ({ signal }) =>
      sdk.hosts.directory({
        hostId: hostId!,
        ...(path ? { path } : {}),
        signal,
      }),
    queryKey: hostDirectoryQueryKey(hostId, path),
    staleTime: DIRECTORY_STALE_MS,
  });
}
