import { useEffect, useState } from "react";
import type { Host, MachineLifecycle } from "@cloudroom/domain";
import type { HostPlatform } from "@cloudroom/host-daemon-contract";
import { formatRelativeTime } from "@/lib/relative-time";

export type MachineStatusTone = "online" | "attention" | "failed" | "offline";

export const PRIMARY_REMOVE_DISABLED_REASON =
  "Cloudroom's primary machine can't be removed.";

export const HOST_PLATFORM_LABELS: Record<HostPlatform, string | null> = {
  darwin: "macOS",
  linux: "Linux",
  wsl: "WSL",
  win32: "Windows",
  unknown: null,
};

const RELATIVE_TIME_TICK_MS = 60_000;

export function useRelativeTimeNow(dataUpdatedAt: number): number {
  const [tickNow, setTickNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(
      () => setTickNow(Date.now()),
      RELATIVE_TIME_TICK_MS,
    );
    return () => clearInterval(timer);
  }, []);
  return Math.max(tickNow, dataUpdatedAt || 0);
}

export function machinePhaseLabel(
  lifecycle: MachineLifecycle,
): "Paused" | "Pausing" | "Resuming" | "Removing" | "Cleanup failed" | null {
  if (
    lifecycle.phase === "removing" &&
    lifecycle.teardown?.status === "failed"
  ) {
    return "Cleanup failed";
  }
  if (lifecycle.phase === "suspending") return "Pausing";
  if (lifecycle.phase === "suspended") return "Paused";
  if (lifecycle.phase === "resuming") return "Resuming";
  if (lifecycle.phase === "removing") return "Removing";
  return null;
}

export function machineStatusTone(host: Host): MachineStatusTone {
  if (machinePhaseLabel(host.lifecycle) === "Cleanup failed") return "failed";
  if (
    host.lifecycle.phase === "removing" ||
    host.lifecycle.phase === "suspending" ||
    host.lifecycle.phase === "resuming"
  )
    return "attention";
  return host.status === "connected" ? "online" : "offline";
}

export function machineStatusLabel({
  host,
  now,
}: {
  host: Host;
  now: number;
}): string {
  const parts: string[] = [];
  const phase = machinePhaseLabel(host.lifecycle);
  parts.push(phase ?? (host.status === "connected" ? "Online" : "Offline"));
  if (host.lifecycle.message !== null) parts.push(host.lifecycle.message);
  else if (host.status !== "connected" && host.lastSeenAt !== null) {
    parts.push(
      `last seen ${formatRelativeTime({ timestamp: host.lastSeenAt, now })}`,
    );
  }
  return parts.join(" · ");
}
