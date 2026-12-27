import type { PendingInteraction } from "@cloudroom/domain";
import type { ResolvePendingInteractionRequest } from "@cloudroom/server-contract";
import { sdk } from "@/lib/net/sdk";
import { invalidateThreadPendingInteractionResolutionQueries } from "../cache-owners/mutation-cache-effects";
import { useScopedMutation } from "./mutation-helpers";

interface PendingInteractionResolutionInput {
  interactionId: string;
  resolution: ResolvePendingInteractionRequest;
  threadId: string;
}

export function useResolveThreadPendingInteraction() {
  return useScopedMutation<
    PendingInteraction,
    PendingInteractionResolutionInput
  >({
    meta: {
      errorMessage: "Failed to resolve pending interaction.",
      showErrorToast: false,
    },
    mutationFn: ({ interactionId, resolution, threadId }) =>
      sdk.threads.interactions.resolve({
        interactionId,
        resolution,
        threadId,
      }),
    onSuccess: (resolved, variables, _context, queryClient) => {
      invalidateThreadPendingInteractionResolutionQueries({
        queryClient,
        threadId: variables.threadId,
      });
      return resolved;
    },
  });
}
