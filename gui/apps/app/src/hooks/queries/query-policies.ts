export const HEAVY_PAYLOAD_GC_TIME_MS = 60_000;

const LIVE_FOCUS_STALE_MS = 30_000;
const SESSION_STALE_MS = 3_600_000;
const TYPEAHEAD_STALE_MS = 15_000;

function makePolicy<T extends Record<string, unknown>>(spec: T): Readonly<T> {
  return spec;
}

export const HEAVY_PAYLOAD_QUERY_POLICY = makePolicy({
  gcTime: HEAVY_PAYLOAD_GC_TIME_MS,
});

export const EXPENSIVE_MANUAL_QUERY_POLICY = makePolicy({
  refetchOnWindowFocus: false as const,
});

export const REALTIME_OWNED_NO_FOCUS_QUERY_POLICY = makePolicy({
  refetchOnWindowFocus: false as const,
});

export const REALTIME_OWNED_STATIC_CACHE_QUERY_POLICY = makePolicy({
  staleTime: Number.POSITIVE_INFINITY,
});

export const REALTIME_OWNED_MOUNT_BASELINE_QUERY_POLICY = makePolicy({
  refetchOnMount: "always" as const,
  refetchOnWindowFocus: false as const,
});

export const RESUME_REFETCH_QUERY_POLICY = makePolicy({
  refetchOnReconnect: true as const,
  refetchOnWindowFocus: true as const,
});

export const FOCUS_OWNED_LIVE_QUERY_POLICY = makePolicy({
  ...RESUME_REFETCH_QUERY_POLICY,
  staleTime: LIVE_FOCUS_STALE_MS,
});

export const SERVER_SESSION_QUERY_POLICY = makePolicy({
  refetchOnReconnect: false as const,
  refetchOnWindowFocus: false as const,
  staleTime: SESSION_STALE_MS,
});

export const SESSION_STATIC_QUERY_POLICY = makePolicy({
  ...SERVER_SESSION_QUERY_POLICY,
  refetchOnMount: false as const,
  staleTime: Number.POSITIVE_INFINITY,
});

export const TYPEAHEAD_QUERY_POLICY = makePolicy({
  refetchOnWindowFocus: false as const,
  retry: false as const,
  staleTime: TYPEAHEAD_STALE_MS,
});
