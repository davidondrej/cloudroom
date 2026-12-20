import type { ResolvedThreadExecutionOptions } from "@cloudroom/domain";
import { sdk } from "@/lib/sdk";
import {
  readCachedThreadExecutionOptions,
  threadExecutionOptionsCacheKey,
  writeCachedThreadExecutionOptions,
} from "@/lib/thread-execution-options-cache";
import { requireThreadId } from "./query-helpers";
import { threadDefaultExecutionOptionsQueryKey } from "./query-keys";
import { REALTIME_OWNED_NO_FOCUS_QUERY_POLICY } from "./query-policies";
import { useSubscribedThreadQuery } from "./thread-timeline-queries";

export {
  allThreadDefaultExecutionOptionsQueryKeyPrefix,
  threadDefaultExecutionOptionsQueryKey,
} from "./query-keys";

interface ExecutionDefaultsOptions {
  enabled?: boolean;
  refetchOnMount?: boolean | "always";
  staleTime?: number;
}

async function fetchAndCacheExecutionDefaults(
  rawThreadId: string,
  signal: AbortSignal,
): Promise<ResolvedThreadExecutionOptions | null> {
  const threadId = requireThreadId(
    rawThreadId,
    "useThreadDefaultExecutionOptions",
  );
  const resolved = await sdk.threads.defaultExecutionOptions({
    signal,
    threadId,
  });
  if (resolved && !signal.aborted) {
    writeCachedThreadExecutionOptions(
      threadExecutionOptionsCacheKey(threadId),
      resolved,
    );
  }
  return resolved;
}

export function useThreadDefaultExecutionOptions(
  threadId: string,
  options?: ExecutionDefaultsOptions,
) {
  return useSubscribedThreadQuery<ResolvedThreadExecutionOptions | null>(
    threadId,
    options?.enabled ?? true,
    {
      ...REALTIME_OWNED_NO_FOCUS_QUERY_POLICY,
      placeholderData: () =>
        threadId
          ? (readCachedThreadExecutionOptions(
              threadExecutionOptionsCacheKey(threadId),
            ) ?? undefined)
          : undefined,
      queryFn: ({ signal }) => fetchAndCacheExecutionDefaults(threadId, signal),
      queryKey: threadDefaultExecutionOptionsQueryKey(threadId),
      refetchOnMount: options?.refetchOnMount ?? true,
      staleTime: options?.staleTime,
    },
  );
}
