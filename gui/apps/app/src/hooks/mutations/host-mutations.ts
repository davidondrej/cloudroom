import type { Host, PermissionMode } from "@cloudroom/domain";
import { request } from "@/lib/net/http";
import { apiClient } from "@/lib/net/api-client";
import { sdk } from "@/lib/net/sdk";
import { invalidateHostListQueries } from "../cache-owners/mutation-cache-effects";
import { hostsQueryKey } from "../queries/query-keys";
import { useScopedMutation } from "./mutation-helpers";

interface HostRenameInput {
  hostId: string;
  name: string;
}

interface HostPermissionCeilingInput {
  hostId: string;
  maxPermissionMode: PermissionMode;
}

const SILENT_TOAST_META = { showErrorToast: false } as const;

function useHostListInvalidatingMutation<TData, TVariables>(
  mutationFn: (variables: TVariables) => Promise<TData>,
  silent = false,
) {
  return useScopedMutation<TData, TVariables>({
    ...(silent ? { meta: SILENT_TOAST_META } : {}),
    mutationFn: (variables) => mutationFn(variables),
    onSuccess: (_result, _variables, _context, queryClient) => {
      invalidateHostListQueries({ queryClient });
    },
  });
}

export function useRenameHost() {
  return useHostListInvalidatingMutation(
    ({ hostId, name }: HostRenameInput) => sdk.hosts.update({ hostId, name }),
    true,
  );
}

export function useRemoveHost() {
  return useScopedMutation<void, string>({
    meta: SILENT_TOAST_META,
    mutationFn: async (hostId, queryClient) => {
      const outcome = await sdk.hosts.delete({ hostId });
      if (outcome.removal === "removed") {
        queryClient.setQueriesData<Host[]>(
          { queryKey: hostsQueryKey() },
          (existing) => existing?.filter((entry) => entry.id !== hostId),
        );
      }
      invalidateHostListQueries({ queryClient });
      if (outcome.removal === "pending" || outcome.removal === "failed") {
        throw new Error(outcome.message);
      }
    },
  });
}

export function useForgetHost() {
  return useHostListInvalidatingMutation(async (hostId: string) => {
    await sdk.hosts.experimental_forget({ hostId });
  }, true);
}

export function useUpdateHostPermissionCeiling() {
  return useHostListInvalidatingMutation(
    ({ hostId, maxPermissionMode }: HostPermissionCeilingInput) =>
      request<Host>(
        apiClient.hosts[":id"]["permission-ceiling"].$patch({
          json: { maxPermissionMode },
          param: { id: hostId },
        }),
      ),
    true,
  );
}

export function useRetryHostUpdate() {
  return useScopedMutation({
    mutationFn: (hostId: string) => sdk.hosts.retryUpdate({ hostId }),
  });
}

export function useSuspendHost() {
  return useHostListInvalidatingMutation((hostId: string) =>
    sdk.hosts.experimental_suspend({ hostId }),
  );
}

export function useResumeHost() {
  return useHostListInvalidatingMutation((hostId: string) =>
    sdk.hosts.experimental_resume({ hostId }),
  );
}

export function useRetryHostCleanup() {
  return useHostListInvalidatingMutation((hostId: string) =>
    sdk.hosts.experimental_retryCleanup({ hostId }),
  );
}
