import type { Host } from "@cloudroom/domain";
import { HOST_DAEMON_PROTOCOL_VERSION } from "@cloudroom/host-daemon-contract/protocol";
import type { ServerAccessStatus } from "@cloudroom/server-contract";
import { machineServerAccessReady } from "@/components/machines/machine-server-access";

const HOST_UPDATE_STALL_THRESHOLD_MS = 2 * 60 * 1000;

export function hostNeedsUpdate(host: Host): boolean {
  return (
    host.status === "disconnected" &&
    host.lastRejectedProtocolVersion !== null &&
    host.lastRejectedProtocolVersion !== HOST_DAEMON_PROTOCOL_VERSION
  );
}

export function hostCanRetryUpdate(host: Host): boolean {
  return (
    hostNeedsUpdate(host) &&
    host.lastRejectedProtocolVersion !== null &&
    host.lastRejectedProtocolVersion < HOST_DAEMON_PROTOCOL_VERSION
  );
}

// Each rejected retry bumps updatedAt; only a working session bumps lastSeenAt (#3421).
export function hostUpdateIsStalled(host: Host, now: number): boolean {
  return (
    hostCanRetryUpdate(host) &&
    now - (host.lastSeenAt ?? host.createdAt) >= HOST_UPDATE_STALL_THRESHOLD_MS
  );
}

// Runs on the machine: the installer finds it by host ID and reinstalls from its saved server URL.
export function hostRepairCommand(
  host: Host,
  access: ServerAccessStatus | undefined,
): string | null {
  if (access === undefined || !machineServerAccessReady(access)) return null;
  const provider = access.providers.find(
    (candidate) => candidate.id === access.defaultProviderId,
  );
  const serverUrl =
    access.defaultProviderId === "direct"
      ? access.effectiveUrl
      : provider?.availability?.status === "available"
        ? provider.availability.serverUrl
        : undefined;
  if (!serverUrl) return null;
  const quote = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;
  return `curl -q -fsSg ${quote(new URL("/install.sh", serverUrl).href)} | sh -s -- --repair --host-id ${quote(host.id)}`;
}

export function formatHostUpdateStatus(host: Host): string | null {
  if (!hostNeedsUpdate(host)) {
    return null;
  }
  return `Needs update · daemon protocol ${host.lastRejectedProtocolVersion} · server protocol ${HOST_DAEMON_PROTOCOL_VERSION}`;
}
