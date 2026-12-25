import type { QueryClient } from "@tanstack/react-query";
import type { Environment } from "@cloudroom/domain";
import {
  environmentQueryKey,
  threadSearchQueryKeyPrefix,
} from "../queries/query-keys";
import { invalidateEnvironmentWorkspaceStateQueries } from "./environment-cache-effects";
import { applyToCachedThreadListsAndSidebarNavigation } from "./query-cache";

export function applyEnvironmentUpdateResult({
  environment,
  queryClient,
}: {
  environment: Environment;
  queryClient: QueryClient;
}): void {
  queryClient.setQueryData<Environment>(
    environmentQueryKey(environment.id),
    environment,
  );
  applyToCachedThreadListsAndSidebarNavigation(queryClient, (rows) => {
    let changed = false;
    const next = rows.map((row) => {
      if (row.environmentId !== environment.id) return row;
      changed = true;
      return { ...row, environmentName: environment.name };
    });
    return changed ? next : rows;
  });
  void queryClient.invalidateQueries({
    queryKey: threadSearchQueryKeyPrefix(),
  });
  invalidateEnvironmentWorkspaceStateQueries({
    environmentId: environment.id,
    queryClient,
  });
}
