import type { ProviderCliKey } from "@cloudroom/host-daemon-contract";
import { SidebarMenuItem } from "@/components/ui/sidebar.js";
import { useHostDesktopUpdate } from "@/hooks/queries/cloudroom-queries";
import { useSystemProviders } from "@/hooks/queries/system-queries";
import { useUpdateInventory } from "@/hooks/useUpdateInventory";
import { getRoomDesktopInfo } from "@/lib/room-desktop";
import { CloudroomUpdatePopover } from "./updates-badge/CloudroomUpdatePopover";
import { ProviderUpdatesPopover } from "./updates-badge/ProviderUpdatesPopover";
import {
  isBrokenCliInstall,
  type ProviderUpdateRowItem,
} from "./updates-badge/shared";

export interface SidebarUpdatesBadgeProps {
  onNavigate?: () => void;
}

export function SidebarUpdatesBadge({ onNavigate }: SidebarUpdatesBadgeProps) {
  const inventory = useUpdateInventory();
  const providers = useSystemProviders().data;
  const desktopApi = getRoomDesktopInfo();
  const hostUpdate = useHostDesktopUpdate(desktopApi === null);

  const stuckDaemons = inventory.machines.filter(
    (machine) => machine.canRetryDaemonUpdate,
  );
  const cloudroomUpdateCount =
    (inventory.appUpdateAvailable ? 1 : 0) +
    (inventory.desktopUpdateReady || inventory.desktopInfo?.updateAvailable
      ? 1
      : 0) +
    stuckDaemons.length;

  const providerEntries: ProviderUpdateRowItem[] = [];
  const uniqueProvidersMap = new Map<ProviderCliKey, string>();

  for (const machine of inventory.machines) {
    for (const issue of machine.issues) {
      if (!issue.status.installed && !isBrokenCliInstall(issue)) {
        continue;
      }
      providerEntries.push({
        hostId: machine.host.id,
        hostName: machine.host.name,
        issue,
      });
      if (!uniqueProvidersMap.has(issue.provider)) {
        uniqueProvidersMap.set(issue.provider, issue.status.displayName);
      }
    }
  }

  const uniqueProviders = Array.from(
    uniqueProvidersMap,
    ([provider, displayName]) => ({ provider, displayName }),
  );

  if (cloudroomUpdateCount === 0 && uniqueProviders.length === 0) {
    return null;
  }

  return (
    <SidebarMenuItem className="flex min-w-0 items-center gap-1">
      {cloudroomUpdateCount > 0 ? (
        <CloudroomUpdatePopover
          desktopApi={desktopApi}
          hostUpdate={hostUpdate}
          inventory={inventory}
          stuckDaemons={stuckDaemons}
          updateCount={cloudroomUpdateCount}
          onNavigate={onNavigate}
        />
      ) : null}
      {uniqueProviders.length > 0 ? (
        <ProviderUpdatesPopover
          entries={providerEntries}
          uniqueProviders={uniqueProviders}
          providers={providers}
          onNavigate={onNavigate}
        />
      ) : null}
    </SidebarMenuItem>
  );
}
