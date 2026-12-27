import type { QueryClient } from "@tanstack/react-query";
import {
  applyAppKeybindingOverrides,
  type AppKeybindingOverrides,
} from "@cloudroom/domain";
import type { SystemConfigResponse } from "@cloudroom/server-contract";
import { systemConfigQueryKey } from "../queries/query-keys";

interface KeybindingRollback {
  previousKeybindingOverrides: AppKeybindingOverrides;
  previousKeybindings: SystemConfigResponse["keybindings"];
  optimisticDataUpdateCount: number;
}

export function markSystemConfigStale(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({
    exact: true,
    queryKey: systemConfigQueryKey(),
    refetchType: "none",
  });
}

export async function beginKeyboardSettingsCacheTransaction({
  overrides,
  queryClient,
}: {
  overrides: AppKeybindingOverrides;
  queryClient: QueryClient;
}): Promise<KeybindingRollback | undefined> {
  const key = systemConfigQueryKey();
  await queryClient.cancelQueries({ queryKey: key });
  const prior = queryClient.getQueryData<SystemConfigResponse>(key);
  if (!prior) return undefined;

  queryClient.setQueryData<SystemConfigResponse>(key, {
    ...prior,
    keybindingOverrides: overrides,
    keybindings: applyAppKeybindingOverrides(
      prior.defaultKeybindings,
      overrides,
    ),
  });

  return {
    optimisticDataUpdateCount:
      queryClient.getQueryState(key)?.dataUpdateCount ?? 0,
    previousKeybindingOverrides: prior.keybindingOverrides,
    previousKeybindings: prior.keybindings,
  };
}

export function rollbackKeyboardSettingsCacheTransaction({
  queryClient,
  transaction,
}: {
  queryClient: QueryClient;
  transaction: KeybindingRollback | undefined;
}): void {
  if (!transaction) return;
  const key = systemConfigQueryKey();
  if (
    queryClient.getQueryState(key)?.dataUpdateCount !==
    transaction.optimisticDataUpdateCount
  ) {
    return;
  }
  queryClient.setQueryData<SystemConfigResponse>(key, (current) =>
    current
      ? {
          ...current,
          keybindingOverrides: transaction.previousKeybindingOverrides,
          keybindings: transaction.previousKeybindings,
        }
      : current,
  );
}

export function readCachedDefaultProviderId(
  queryClient: QueryClient,
): string | null | undefined {
  return queryClient.getQueryData<SystemConfigResponse>(systemConfigQueryKey())
    ?.generalSettings.defaultProviderId;
}
