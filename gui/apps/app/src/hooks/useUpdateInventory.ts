import { useMemo } from "react";
import { useQueries } from "@tanstack/react-query";
import type { Host } from "@cloudroom/domain";
import type { ProviderCliStatusResponse } from "@cloudroom/host-daemon-contract";
import type { SystemVersionResponse } from "@cloudroom/server-contract";
import type { RoomDesktopInfo } from "@cloudroom/desktop-contract";
import {
  buildProviderCliIssue,
  isProviderCliIssue,
  isProviderCliUpdateIssue,
  providerCliEntries,
  withAutoUpdateSetting,
  type ProviderCliIssue,
} from "@/components/provider-cli/provider-cli-install";
import { useDesktopUpdateInfo } from "@/hooks/useDesktopUpdateInfo";
import { usePluginList } from "@/hooks/queries/plugin-settings-queries";
import { pluginsNeedingAttention } from "@/hooks/usePluginAttention";
import { selectPrimaryHost, useHosts } from "@/hooks/queries/host-queries";
import { hostProviderCliStatusQueryKey } from "@/hooks/queries/query-keys";
import { SESSION_STATIC_QUERY_POLICY } from "@/hooks/queries/query-policies";
import {
  useSystemConfig,
  useSystemVersion,
} from "@/hooks/queries/system-queries";
import { hostCanRetryUpdate } from "@/lib/display/machines";
import { sdk } from "@/lib/net/sdk";

export interface UpdateInventoryMachine {
  host: Host;
  isPrimary: boolean;
  providerStatus: ProviderCliStatusResponse | null;
  statusPending: boolean;
  statusError: boolean;
  statusFetching: boolean;
  issues: ProviderCliIssue[];
  canRetryDaemonUpdate: boolean;
}

export interface UpdateInventory {
  isLoading: boolean;
  systemVersion: SystemVersionResponse | undefined;
  desktopInfo: RoomDesktopInfo | null;
  appUpdateAvailable: boolean;
  desktopUpdateReady: boolean;
  machines: UpdateInventoryMachine[];
  pluginAttentionCount: number;
  actionableCount: number;
  hasAttention: boolean;
  lastCheckedAt: number | null;
}

interface UseUpdateInventoryOptions {
  enabled?: boolean;
  includeCreating?: boolean;
}

export function buildUpdateInventoryProviderIssues(
  providerStatus: ProviderCliStatusResponse,
  hiddenProviderIds: readonly string[] = [],
): ProviderCliIssue[] {
  return providerCliEntries(providerStatus)
    .filter(({ provider }) => !hiddenProviderIds.includes(provider))
    .map(buildProviderCliIssue)
    .filter(isProviderCliIssue);
}

export function updateInventoryHosts(hosts: readonly Host[]): Host[] {
  return hosts.filter((host) => host.type !== "ephemeral");
}

export function useUpdateInventory(
  options?: UseUpdateInventoryOptions,
): UpdateInventory {
  const enabled = options?.enabled ?? true;
  const systemVersionQuery = useSystemVersion({ enabled });
  const systemConfigQuery = useSystemConfig({ enabled });
  const hostsQuery = useHosts({ enabled, includeCreating: options?.includeCreating });
  const { desktopInfo, isDesktop } = useDesktopUpdateInfo();
  const pluginAttentionCount = pluginsNeedingAttention(
    usePluginList({ enabled }).data?.plugins ?? [],
  ).length;

  const hosts = useMemo(
    () => hostsQuery.data?.filter(host => host.lifecycle.phase !== "creating") ?? [],
    [hostsQuery.data],
  );
  const updateHosts = updateInventoryHosts(hosts);
  const connectedHosts = updateHosts.filter(
    (host) => host.status === "connected",
  );
  const primaryHostId =
    selectPrimaryHost(hosts, systemConfigQuery.data?.primaryHostId ?? null)
      ?.id ?? null;

  const providerStatusQueries = useQueries({
    queries: connectedHosts.map((host) => ({
      queryKey: hostProviderCliStatusQueryKey(host.id),
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        sdk.hosts.providerCliStatus({ hostId: host.id, signal }),
      enabled,
      ...SESSION_STATIC_QUERY_POLICY,
    })),
  });
  const providerStatusByHostId = new Map<
    string,
    (typeof providerStatusQueries)[number]
  >();
  connectedHosts.forEach((host, index) => {
    const query = providerStatusQueries[index];
    if (query !== undefined) {
      providerStatusByHostId.set(host.id, query);
    }
  });

  const machines: UpdateInventoryMachine[] = updateHosts.map((host) => {
    const statusQuery = providerStatusByHostId.get(host.id);
    const reported = statusQuery?.data ?? null;
    const autoUpdate =
      systemConfigQuery.data?.generalSettings?.providerAutoUpdate;
    const providerStatus =
      reported &&
      autoUpdate &&
      host.type === "persistent" &&
      host.lifecycle.phase === "active"
        ? Object.fromEntries(
            Object.entries(reported).map(([id, status]) => [
              id,
              withAutoUpdateSetting(status, autoUpdate.includes(id)),
            ]),
          )
        : reported;
    const issues =
      providerStatus === null
        ? []
        : buildUpdateInventoryProviderIssues(
            providerStatus,
            systemConfigQuery.data?.generalSettings?.hiddenProviderIds,
          );
    return {
      host,
      isPrimary: host.id === primaryHostId,
      providerStatus,
      statusPending: statusQuery?.isPending ?? false,
      statusError: statusQuery?.isError ?? false,
      statusFetching: statusQuery?.isFetching ?? false,
      issues,
      canRetryDaemonUpdate: hostCanRetryUpdate(host),
    };
  });

  const systemVersion = systemVersionQuery.data;
  const appUpdateAvailable =
    !isDesktop &&
    systemVersion !== undefined &&
    !systemVersion.isDevelopment &&
    systemVersion.updateAvailable;
  const desktopUpdateReady = desktopInfo?.updateDownloaded === true;
  const actionableCount =
    machines.reduce(
      (count, machine) =>
        count +
        machine.issues.filter(isProviderCliUpdateIssue).length +
        (machine.canRetryDaemonUpdate ? 1 : 0),
      0,
    ) +
    (appUpdateAvailable ? 1 : 0) +
    (desktopUpdateReady || desktopInfo?.updateAvailable === true ? 1 : 0) +
    pluginAttentionCount;

  const desktopLastCheckedAt =
    desktopInfo?.lastCheckedAt === null ||
    desktopInfo?.lastCheckedAt === undefined
      ? 0
      : Date.parse(desktopInfo.lastCheckedAt);
  const checkTimestamps = [
    isDesktop ? desktopLastCheckedAt : systemVersionQuery.dataUpdatedAt,
    ...providerStatusQueries.map((query) => query.dataUpdatedAt),
  ];
  const hasCompleteCheck =
    checkTimestamps.length > 0 &&
    checkTimestamps.every(
      (timestamp) => Number.isFinite(timestamp) && timestamp > 0,
    );
  const lastCheckedAt = hasCompleteCheck ? Math.min(...checkTimestamps) : null;

  return {
    isLoading: systemVersionQuery.isPending || hostsQuery.isPending,
    systemVersion,
    desktopInfo,
    appUpdateAvailable,
    desktopUpdateReady,
    machines,
    pluginAttentionCount,
    actionableCount,
    hasAttention: actionableCount > 0,
    lastCheckedAt,
  };
}
