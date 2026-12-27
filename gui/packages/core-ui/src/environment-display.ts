import { isEnvironmentParked, type Environment } from "@cloudroom/domain";

type EnvironmentDisplayLifecycle = "provisioning" | "destroyed" | "parked";

export interface EnvironmentDisplayHostContext {
  locality: "local" | "remote";
  identity: { name: string; connected: boolean } | null;
}

export interface EnvironmentDisplayProvider {
  id: string;
  displayName: string;
  icon: string | null;
}

export type EnvironmentDisplayProviderLookup =
  | { status: "loading" }
  | { status: "loaded"; provider: EnvironmentDisplayProvider | null };

export interface EnvironmentDisplayInfo {
  modeLabel: string;
  compactModeLabel: string;
  providerLabel: string | null;
  // "parked": the worktree's folder was removed to free disk space and comes back on the next message.
  lifecycle: EnvironmentDisplayLifecycle | null;
  id: string;
}

const LIFECYCLE_LABELS: Record<EnvironmentDisplayLifecycle, string> = {
  destroyed: "Destroyed",
  provisioning: "Provisioning",
  parked: "Parked",
};

export function resolveEnvironmentDisplayProvider(
  lookup: EnvironmentDisplayProviderLookup,
): EnvironmentDisplayProvider | null {
  return lookup.status === "loaded" ? lookup.provider : null;
}

function getProviderLabel(
  providerId: string | null,
  lookup: EnvironmentDisplayProviderLookup,
): string | null {
  if (providerId === null || lookup.status !== "loaded") return null;
  return lookup.provider?.displayName ?? providerId;
}

function workspaceFolderName(path: string | null): string | null {
  return (
    path
      ?.split(/[\\/]+/u)
      .filter(Boolean)
      .at(-1) ?? null
  );
}

export function resolveEnvironmentDisplayName(
  source: {
    name: string | null;
    branchName: string | null;
    path: string | null;
    environmentProviderId: string | null;
  },
  lookup: EnvironmentDisplayProviderLookup,
): string | null {
  return (
    source.name ??
    source.branchName ??
    (source.environmentProviderId === null
      ? workspaceFolderName(source.path)
      : getProviderLabel(source.environmentProviderId, lookup))
  );
}

export function formatEnvironmentDisplay({
  environment,
  host,
  providerLookup,
}: {
  environment: Environment;
  host: EnvironmentDisplayHostContext;
  providerLookup: EnvironmentDisplayProviderLookup;
}): EnvironmentDisplayInfo {
  const lifecycle: EnvironmentDisplayLifecycle | null =
    environment.status === "destroyed" || environment.status === "provisioning"
      ? environment.status
      : isEnvironmentParked(environment)
        ? "parked"
        : null;
  const providerLabel = getProviderLabel(
    environment.environmentProviderId,
    providerLookup,
  );
  const primary =
    environment.name ??
    (lifecycle ? LIFECYCLE_LABELS[lifecycle] : null) ??
    providerLabel;
  const remote = host.locality === "remote";

  return {
    modeLabel: primary ?? (remote ? "Working remotely" : "Working locally"),
    compactModeLabel: primary ?? (remote ? "Remote" : "Local"),
    providerLabel,
    lifecycle,
    id: environment.id,
  };
}
