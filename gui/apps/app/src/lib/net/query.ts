import {
  type DefaultOptions,
  focusManager,
  MutationCache,
  QueryClient,
} from "@tanstack/react-query";
import { createBrowserLifecycleFetchController } from "@/hooks/cache-owners/browser-lifecycle-cache-owner";
import {
  shouldRetryTransientReadQuery,
  TRANSIENT_READ_RETRY_DELAY_MS,
} from "@/hooks/queries/query-helpers";
import {
  getMutationErrorMeta,
  showMutationErrorToast,
} from "@/lib/display/errors";

interface CreateAppQueryClientOptions {
  defaultOptions?: DefaultOptions;
  /** While true, every change already reaches us, so focus and reconnect don't refetch. */
  hearsChanges?: () => boolean;
  showMutationErrorToasts?: boolean;
}

let tracksFocus = false;

/** Plain window focus is left out on purpose: it would refetch far too often. */
function trackPageFocus(): void {
  // Some environments have a bare `window` that can't listen.
  if (tracksFocus || !globalThis.window?.addEventListener) return;
  tracksFocus = true;
  focusManager.setEventListener((onFocus) => {
    const changed = () => onFocus();
    const events = ["visibilitychange", "pageshow"];
    for (const name of events) window.addEventListener(name, changed, false);
    return () => {
      for (const name of events) window.removeEventListener(name, changed);
    };
  });
}

export function createAppQueryClient({
  defaultOptions,
  hearsChanges,
  showMutationErrorToasts = true,
}: CreateAppQueryClientOptions = {}): QueryClient {
  trackPageFocus();
  const refetch = hearsChanges ? () => !hearsChanges() : true;
  return new QueryClient({
    defaultOptions: {
      ...defaultOptions,
      queries: {
        // A local server answers without internet too.
        networkMode: "always",
        staleTime: 2_000,
        refetchOnWindowFocus: refetch,
        refetchOnReconnect: refetch,
        retry: shouldRetryTransientReadQuery,
        retryDelay: TRANSIENT_READ_RETRY_DELAY_MS,
        ...defaultOptions?.queries,
      },
      mutations: { networkMode: "always", ...defaultOptions?.mutations },
    },
    mutationCache: new MutationCache({
      onError: (error, _variables, _context, mutation) => {
        const {
          errorMessage: fallbackMessage = "Request failed.",
          lifecycleOperation,
          showErrorToast = true,
        } = getMutationErrorMeta(mutation.meta);
        if (showMutationErrorToasts && showErrorToast)
          showMutationErrorToast({
            error,
            fallbackMessage,
            lifecycleOperation,
          });
      },
    }),
  });
}

/** A phone kills the requests of a hidden page. Stop them ourselves, and start them again when it comes back. */
export function installAppQueryClientBrowserEvents(queryClient: QueryClient): {
  cleanup: () => void;
} {
  const { resume, suspend } =
    createBrowserLifecycleFetchController(queryClient);
  const visibilityChanged = () =>
    document.visibilityState === "hidden" ? suspend() : resume();
  const listeners = [
    [window, "pagehide", suspend],
    [window, "pageshow", resume],
    [window, "focus", resume],
    [document, "visibilitychange", visibilityChanged],
  ] as const;
  for (const [target, name, run] of listeners)
    target.addEventListener(name, run);
  return {
    cleanup() {
      for (const [target, name, run] of listeners)
        target.removeEventListener(name, run);
    },
  };
}
