import type { Host } from "@cloudroom/domain";
import { HOST_DAEMON_PROTOCOL_VERSION } from "@cloudroom/host-daemon-contract";
import type { ServerAccessStatus } from "@cloudroom/server-contract";
import { machineServerAccessReady } from "@/components/machines/machine-server-access";

const UPDATE_STALL_MS = 2 * 60_000;

/** The version this machine was last refused with, when that is why it's disconnected. */
function refusedVersion(host: Host): number | null {
  const version = host.lastRejectedProtocolVersion;
  return host.status === "disconnected" &&
    version !== HOST_DAEMON_PROTOCOL_VERSION
    ? version
    : null;
}

export function hostCanRetryUpdate(host: Host): boolean {
  const version = refusedVersion(host);
  return version !== null && version < HOST_DAEMON_PROTOCOL_VERSION;
}

/** Each refused retry bumps `updatedAt`. Only a working session bumps `lastSeenAt` (#3421). */
export const hostUpdateIsStalled = (host: Host, now: number): boolean =>
  hostCanRetryUpdate(host) &&
  now - (host.lastSeenAt ?? host.createdAt) >= UPDATE_STALL_MS;

export function formatHostUpdateStatus(host: Host): string | null {
  const version = refusedVersion(host);
  return version === null
    ? null
    : `Needs update · daemon protocol ${version} · server protocol ${HOST_DAEMON_PROTOCOL_VERSION}`;
}

/** The server address machines use, or null when they can't reach this server. */
function reachableServerUrl(access: ServerAccessStatus): string | null {
  if (!machineServerAccessReady(access)) return null;
  const { defaultProviderId, effectiveUrl, providers } = access;
  if (defaultProviderId === "direct") return effectiveUrl;
  const availability = providers.find(
    ({ id }) => id === defaultProviderId,
  )?.availability;
  return availability?.status === "available"
    ? (availability.serverUrl ?? null)
    : null;
}

const shellQuote = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;

/** Runs on the machine: the installer finds it by host id and reinstalls from its saved server URL. */
export function hostRepairCommand(
  host: Host,
  access: ServerAccessStatus | undefined,
): string | null {
  const serverUrl = access && reachableServerUrl(access);
  if (!serverUrl) return null;
  const { href } = new URL("/install.sh", serverUrl);
  return `curl -q -fsSg ${shellQuote(href)} | sh -s -- --repair --host-id ${shellQuote(host.id)}`;
}
