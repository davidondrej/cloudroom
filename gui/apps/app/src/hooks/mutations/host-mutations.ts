import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { Host, PermissionMode } from "@cloudroom/domain";
import { apiClient } from "@/lib/api-server";
import { request } from "@/lib/api";
import { sdk } from "@/lib/sdk";
import { hostsQueryKey } from "../queries/query-keys";
import { invalidateHostListQueries } from "../cache-owners/mutation-cache-effects";

interface RenameHostRequest {
  hostId: string;
  name: string;
}

export function useRenameHost() {
  const queryClient = useQueryClient();

  return useMutation({
    meta: {
      showErrorToast: false,
    },
    mutationFn: ({ hostId, name }: RenameHostRequest) =>
      sdk.hosts.update({ hostId, name }),
    onSuccess: () => {
      invalidateHostListQueries({ queryClient });
    },
  });
}

export function useRemoveHost() {
  const queryClient = useQueryClient();

  return useMutation({
    meta: {
      showErrorToast: false,
    },
    mutationFn: async (hostId: string) => {
      const result = await sdk.hosts.delete({ hostId });
      if (result.removal === "removed") {
        queryClient.setQueriesData<Host[]>({ queryKey: hostsQueryKey() }, hosts =>
          hosts?.filter(host => host.id !== hostId),
        );
      }
      invalidateHostListQueries({ queryClient });
      if (result.removal === "pending" || result.removal === "failed") {
        throw new Error(result.message);
      }
    },
  });
}

export function useForgetHost() {
  const queryClient = useQueryClient();

  return useMutation({
    meta: {
      showErrorToast: false,
    },
    mutationFn: async (hostId: string) => {
      await sdk.hosts.experimental_forget({ hostId });
    },
    onSuccess: () => {
      invalidateHostListQueries({ queryClient });
    },
  });
}

interface UpdateHostPermissionCeilingRequest {
  hostId: string;
  maxPermissionMode: PermissionMode;
}

export function useUpdateHostPermissionCeiling() {
  const queryClient = useQueryClient();

  return useMutation({
    meta: {
      showErrorToast: false,
    },
    mutationFn: ({
      hostId,
      maxPermissionMode,
    }: UpdateHostPermissionCeilingRequest) =>
      request<Host>(
        apiClient.hosts[":id"]["permission-ceiling"].$patch({
          param: { id: hostId },
          json: { maxPermissionMode },
        }),
      ),
    onSuccess: () => {
      invalidateHostListQueries({ queryClient });
    },
  });
}

export function useRetryHostUpdate() {
  return useMutation({
    mutationFn: (hostId: string) => sdk.hosts.retryUpdate({ hostId }),
  });
}

function useHostLifecycleMutation<Result>(
  mutationFn: (hostId: string) => Promise<Result>,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn,
    onSuccess: () => {
      invalidateHostListQueries({ queryClient });
    },
  });
}

export function useSuspendHost() {
  return useHostLifecycleMutation((hostId) =>
    sdk.hosts.experimental_suspend({ hostId }),
  );
}

export function useResumeHost() {
  return useHostLifecycleMutation((hostId) =>
    sdk.hosts.experimental_resume({ hostId }),
  );
}

export function useRetryHostCleanup() {
  return useHostLifecycleMutation((hostId) =>
    sdk.hosts.experimental_retryCleanup({ hostId }),
  );
}
