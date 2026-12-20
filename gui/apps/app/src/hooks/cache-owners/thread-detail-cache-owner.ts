import type { QueryClient } from "@tanstack/react-query";
import type { Host } from "@cloudroom/domain";
import type {
  ThreadResponse,
  ThreadWithIncludesResponse,
} from "@cloudroom/server-contract";
import {
  environmentQueryKey,
  hostQueryKey,
  hostsQueryKey,
  threadDetailBootstrapQueryKey,
  threadQueryKey,
} from "../queries/query-keys";

function upsertHostEntry(hosts: Host[] | undefined, host: Host): Host[] {
  if (!hosts) return [host];
  const idx = hosts.findIndex((item) => item.id === host.id);
  if (idx === -1) return [...hosts, host];
  const copy = hosts.slice();
  copy[idx] = host;
  return copy;
}

export function ingestThreadDetailBootstrap({
  queryClient,
  thread,
}: {
  queryClient: QueryClient;
  thread: ThreadWithIncludesResponse;
}): void {
  const { environment, host, ...detail }: ThreadWithIncludesResponse = thread;
  queryClient.setQueryData<ThreadResponse>(threadQueryKey(thread.id), detail);

  if (environment) {
    queryClient.setQueryData(environmentQueryKey(environment.id), environment);
  }
  if (host) {
    queryClient.setQueryData(hostQueryKey(host.id), host);
    queryClient.setQueryData<Host[]>(hostsQueryKey(), (current) =>
      upsertHostEntry(current, host),
    );
  }
}

export function moveThreadDetailBootstrap({
  projectId,
  queryClient,
  threadId,
}: {
  projectId: string;
  queryClient: QueryClient;
  threadId: string;
}): void {
  const key = threadDetailBootstrapQueryKey(threadId);
  queryClient.setQueryData<ThreadWithIncludesResponse>(key, (existing) =>
    existing ? { ...existing, projectId } : existing,
  );
  void queryClient.invalidateQueries({ queryKey: key });
}
