import { useCallback } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAtomValue } from "jotai";
import { PERSONAL_PROJECT_ID, type ThreadListEntry } from "@cloudroom/domain";
import type { SidebarBootstrapResponse } from "@cloudroom/server-contract";
import {
  listSidebarMentionableThreads,
  listSidebarNavigationThreads,
  mapSidebarNavigationThreads,
} from "@/hooks/cache-owners/query-cache";
import { pendingArchiveIdsAtom } from "@/hooks/cache-owners/thread-archive-cache";
import {
  useEnvironmentListRealtimeSubscription,
  useHostListRealtimeSubscription,
  useProjectListRealtimeSubscription,
  useThreadListRealtimeSubscription,
} from "@/hooks/useRealtimeSubscription";
import { request, requestOptions } from "@/lib/net/http";
import { apiClient } from "@/lib/net/api-client";
import {
  readCachedSidebarBootstrap,
  writeCachedSidebarBootstrap,
} from "@/lib/settings/sidebar-cache";
import type { QueryOptions } from "./query-helpers";
import { sidebarNavigationQueryKey } from "./query-keys";
import { REALTIME_OWNED_STATIC_CACHE_QUERY_POLICY } from "./query-policies";

function loadSidebarBootstrap(
  signal?: AbortSignal,
): Promise<SidebarBootstrapResponse> {
  return request<SidebarBootstrapResponse>(
    apiClient["sidebar-bootstrap"].$get(undefined, requestOptions(signal)),
  );
}

export function useSidebarNavigation(options?: QueryOptions) {
  const pendingArchiveIds = useAtomValue(pendingArchiveIdsAtom);
  const filterPendingArchives = useCallback(
    (snapshot: SidebarBootstrapResponse) => {
      if (pendingArchiveIds.size === 0) return snapshot;
      return mapSidebarNavigationThreads(snapshot, (entries) =>
        entries.filter((entry) => !pendingArchiveIds.has(entry.id)),
      );
    },
    [pendingArchiveIds],
  );

  const isEnabled = options?.enabled ?? true;
  useEnvironmentListRealtimeSubscription({ enabled: isEnabled });
  useHostListRealtimeSubscription({ enabled: isEnabled });
  useProjectListRealtimeSubscription({ enabled: isEnabled });
  useThreadListRealtimeSubscription({ enabled: isEnabled });

  return useQuery<SidebarBootstrapResponse>({
    ...REALTIME_OWNED_STATIC_CACHE_QUERY_POLICY,
    enabled: isEnabled,
    placeholderData: () => readCachedSidebarBootstrap() ?? undefined,
    queryFn: async ({ signal }) => {
      const payload = await loadSidebarBootstrap(signal);
      writeCachedSidebarBootstrap(payload);
      return payload;
    },
    queryKey: sidebarNavigationQueryKey(),
    select: filterPendingArchives,
  });
}

export function useProjectDisplayName(
  projectId: string | undefined,
): string | undefined {
  const { data } = useQuery<SidebarBootstrapResponse>({
    ...REALTIME_OWNED_STATIC_CACHE_QUERY_POLICY,
    enabled: Boolean(projectId),
    queryFn: ({ signal }) => loadSidebarBootstrap(signal),
    queryKey: sidebarNavigationQueryKey(),
  });
  if (!data || !projectId) return undefined;
  if (projectId === PERSONAL_PROJECT_ID) return data.personalProject.name;
  return data.projects.find((entry) => entry.id === projectId)?.name;
}

export function useSidebarProjects(): SidebarBootstrapResponse["projects"] {
  const { data } = useQuery<SidebarBootstrapResponse>({
    ...REALTIME_OWNED_STATIC_CACHE_QUERY_POLICY,
    enabled: false,
    queryFn: ({ signal }) => loadSidebarBootstrap(signal),
    queryKey: sidebarNavigationQueryKey(),
  });
  return data?.projects ?? [];
}

export function useSidebarNavigationThreadSelection<T>(
  select: (threads: ThreadListEntry[]) => T,
  options?: { includeMentionableHidden?: boolean },
): { data: T | undefined; isBootstrapPending: boolean } {
  const includeHidden = options?.includeMentionableHidden ?? false;
  const projectThreads = useCallback(
    (snapshot: SidebarBootstrapResponse) => {
      const source = includeHidden
        ? listSidebarMentionableThreads(snapshot)
        : listSidebarNavigationThreads(snapshot);
      return select(source);
    },
    [includeHidden, select],
  );

  const query = useQuery<SidebarBootstrapResponse, Error, T>({
    ...REALTIME_OWNED_STATIC_CACHE_QUERY_POLICY,
    enabled: false,
    queryFn: ({ signal }) => loadSidebarBootstrap(signal),
    queryKey: sidebarNavigationQueryKey(),
    select: projectThreads,
  });

  return {
    data: query.data,
    isBootstrapPending: query.data === undefined && query.isFetching,
  };
}
