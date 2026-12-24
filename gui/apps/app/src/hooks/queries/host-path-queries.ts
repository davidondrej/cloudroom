import { useMemo } from "react";
import { skipToken, useQuery } from "@tanstack/react-query";
import { PATHS_EXIST_MAX_PATHS } from "@cloudroom/host-daemon-contract/local";
import type { HostPathsExistResponse } from "@cloudroom/server-contract";
import { request } from "@/lib/net/http";
import { apiClient } from "@/lib/net/api-client";
import { sdk } from "@/lib/net/sdk";
import {
  hostPathExistenceQueryKey,
  threadFileExistenceQueryKey,
} from "./query-keys";

type PathExistenceMap = Record<string, boolean>;
type ResolveExistence = (exists: boolean | null) => void;

const HOST_EXISTENCE_STALE_MS = 10_000;
const THREAD_FILE_STALE_MS = 60_000;
const THREAD_FILE_BATCH_DELAY_MS = 50;

function createThreadFileCheckBatcher() {
  const queuesByThread = new Map<string, Map<string, ResolveExistence[]>>();

  async function flushThread(threadId: string): Promise<void> {
    const batchMap = queuesByThread.get(threadId);
    queuesByThread.delete(threadId);
    if (!batchMap || batchMap.size === 0) return;

    const allPaths = Array.from(batchMap.keys());
    for (
      let offset = 0;
      offset < allPaths.length;
      offset += PATHS_EXIST_MAX_PATHS
    ) {
      const slice = allPaths.slice(offset, offset + PATHS_EXIST_MAX_PATHS);
      let existence: HostPathsExistResponse["existence"] = {};
      try {
        const res = await request<HostPathsExistResponse>(
          apiClient.threads[":id"]["host-files"].exist.$post({
            json: { paths: slice },
            param: { id: threadId },
          }),
        );
        existence = res.existence;
      } catch {
        existence = {};
      }
      for (const targetPath of slice) {
        const value = existence[targetPath] ?? null;
        const waiters = batchMap.get(targetPath);
        if (!waiters) continue;
        for (const notify of waiters) {
          notify(value);
        }
      }
    }
  }

  return function enqueue(
    threadId: string,
    targetPath: string,
  ): Promise<boolean | null> {
    return new Promise<boolean | null>((resolve) => {
      let threadQueue = queuesByThread.get(threadId);
      if (!threadQueue) {
        threadQueue = new Map();
        queuesByThread.set(threadId, threadQueue);
        setTimeout(() => {
          void flushThread(threadId);
        }, THREAD_FILE_BATCH_DELAY_MS);
      }
      const existing = threadQueue.get(targetPath);
      if (existing) {
        existing.push(resolve);
      } else {
        threadQueue.set(targetPath, [resolve]);
      }
    });
  };
}

const enqueueThreadFileCheck = createThreadFileCheckBatcher();

export function useHostPathExistence(
  hostId: string | null,
  paths: readonly string[],
): PathExistenceMap {
  const canonicalPaths = useMemo(
    () => (paths.length === 0 ? [] : Array.from(new Set(paths)).sort()),
    [paths],
  );
  const targetHostId =
    hostId !== null && canonicalPaths.length > 0 ? hostId : null;

  const { data } = useQuery({
    queryFn:
      targetHostId !== null
        ? async ({ signal }) => {
            const res = await sdk.hosts.pathsExist({
              hostId: targetHostId,
              paths: canonicalPaths,
              signal,
            });
            return res.existence;
          }
        : skipToken,
    queryKey: hostPathExistenceQueryKey(hostId, canonicalPaths),
    staleTime: HOST_EXISTENCE_STALE_MS,
  });

  return data ?? {};
}

export function isHostPathMissing(
  existence: PathExistenceMap,
  path: string | null | undefined,
): boolean {
  return path != null && existence[path] === false;
}

export function useThreadFileExists(
  threadId: string | undefined,
  path: string | null,
): boolean | null {
  const { data } = useQuery({
    queryFn:
      threadId !== undefined && path !== null
        ? async () => {
            const exists = await enqueueThreadFileCheck(threadId, path);
            if (exists === null) {
              throw new Error("File check unavailable");
            }
            return exists;
          }
        : skipToken,
    queryKey: threadFileExistenceQueryKey(threadId ?? null, path),
    retry: false,
    staleTime: THREAD_FILE_STALE_MS,
  });
  return data ?? null;
}
