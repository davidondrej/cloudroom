import type {
  DeleteThreadSectionRequest,
  UpdateThreadSectionRequest,
} from "@cloudroom/server-contract";
import { sdk } from "@/lib/net/sdk";
import {
  invalidateProjectListQueries,
  invalidateThreadListQueries,
} from "../cache-owners/mutation-cache-effects";
import { useScopedMutation } from "./mutation-helpers";

function useSectionMutation<TData, TVariables>(
  meta: { errorMessage: string; showErrorToast?: boolean },
  mutationFn: (payload: TVariables) => Promise<TData>,
) {
  return useScopedMutation<TData, TVariables>({
    meta,
    mutationFn: (payload) => mutationFn(payload),
    onSuccess: (_data, _variables, _context, queryClient) => {
      invalidateProjectListQueries({ queryClient });
      invalidateThreadListQueries({ queryClient });
    },
  });
}

export function useUpdateThreadSection() {
  return useSectionMutation(
    {
      errorMessage: "Failed to rename section.",
      showErrorToast: false,
    },
    (payload: UpdateThreadSectionRequest) => sdk.threadSections.update(payload),
  );
}

export function useDeleteThreadSection() {
  return useSectionMutation(
    { errorMessage: "Failed to remove section." },
    (payload: DeleteThreadSectionRequest) => sdk.threadSections.delete(payload),
  );
}
