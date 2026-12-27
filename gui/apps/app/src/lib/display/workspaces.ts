import {
  resolveEnvironmentDisplayProvider,
  type EnvironmentDisplayInfo,
  type EnvironmentDisplayProviderLookup,
} from "@cloudroom/core-ui";
import type { GitCheckoutRef, Host } from "@cloudroom/domain";
import type { SystemEnvironmentProvider } from "@cloudroom/server-contract";
import type { IconName } from "@cloudroom/shared-ui/icon";
import type { MachineLabelHost } from "@/components/machines/MachineLabel";
import type { MachineProviderPresentation } from "@/components/plugin/MachineProviderIcon";
import { pluginIconName } from "@/components/plugin/PluginIcon";
import {
  CLOUDROOM_LOCAL_PRIMARY,
  CLOUDROOM_LOCAL_WORKTREE,
  cloudroomEnvironmentPresentation,
} from "@/lib/cloudroom-environment-label";

export const UNNAMED_ENVIRONMENT_LABEL = "Environment";
export const REUSE_ENVIRONMENT_ICON_NAME: IconName = "Folder02";

type ProviderLookup =
  | { status: "loading" }
  | {
      status: "loaded";
      environmentProviderId: string | null;
      provider: SystemEnvironmentProvider | null;
    };

export function findEnvironmentDisplayProvider(
  providers: readonly SystemEnvironmentProvider[] | undefined,
  environmentProviderId: string | null,
): ProviderLookup {
  if (environmentProviderId !== null && !providers) {
    return { status: "loading" };
  }
  const provider = providers?.find(({ id }) => id === environmentProviderId);
  return {
    status: "loaded",
    environmentProviderId,
    provider: provider ?? null,
  };
}

export const getEnvironmentDisplayIconName = (
  providerLookup: EnvironmentDisplayProviderLookup,
): IconName | null => {
  const found = resolveEnvironmentDisplayProvider(providerLookup);
  return found ? pluginIconName(found.icon) : null;
};

export const getEnvironmentLabelIconName = (
  providerLookup: EnvironmentDisplayProviderLookup,
): IconName => getEnvironmentDisplayIconName(providerLookup) ?? "Laptop";

/** A lone persistent machine needs no name: there is nothing to confuse it with. */
export const isHostAmbiguous = (
  hasMultipleMachines: boolean,
  hostType: Host["type"] | null,
): boolean => hasMultipleMachines || hostType !== "persistent";

interface WorkspaceArgs {
  display: EnvironmentDisplayInfo;
  environmentName: string | null;
  providerLookup: ProviderLookup;
}

const LIFECYCLE_LABELS = {
  provisioning: "Provisioning",
  destroyed: "Destroyed",
  parked: "Parked",
};

function providerDisplayName(lookup: ProviderLookup): string | null {
  if (lookup.status === "loading") return null;
  const { environmentProviderId: id, provider } = lookup;
  return (
    provider?.displayName ?? (id === null ? null : `${id} (not installed)`)
  );
}

/** Our own label and icon for a built-in provider, else the provider's. */
function providerDisplay(lookup: ProviderLookup) {
  const provider = resolveEnvironmentDisplayProvider(lookup);
  return (
    cloudroomEnvironmentPresentation(provider?.id, "local") ?? {
      icon: getEnvironmentLabelIconName(lookup),
      label: providerDisplayName(lookup),
    }
  );
}

interface SummaryDisplay {
  compactLabel: string;
  icon: string;
  label: string;
  providerName: string | null;
}

function getSummaryDisplay({
  display,
  environmentName,
  hasMultipleMachines,
  hostName,
  hostType,
  isWorktree,
  providerLookup,
}: WorkspaceArgs & {
  hasMultipleMachines: boolean;
  hostName: string | null;
  hostType: Host["type"] | null;
  isWorktree?: boolean;
}): SummaryDisplay | null {
  const summary = (
    label: string,
    changes?: Partial<SummaryDisplay>,
  ): SummaryDisplay => ({
    compactLabel: label,
    icon: getEnvironmentLabelIconName(providerLookup),
    label,
    providerName: providerDisplayName(providerLookup),
    ...changes,
  });

  if (display.lifecycle) {
    const label = LIFECYCLE_LABELS[display.lifecycle];
    switch (display.lifecycle) {
      case "provisioning":
        return summary(label, { icon: "Loading", providerName: null });
      case "destroyed":
        return summary(label);
      case "parked":
        return summary("Parked to save disk. Returns on your next message.", {
          compactLabel: label,
        });
    }
  }
  if (environmentName !== null) return summary(environmentName);
  if (providerLookup.status === "loading") return null;
  if (hostName !== null && isHostAmbiguous(hasMultipleMachines, hostType)) {
    return summary(hostName);
  }
  const { icon, label: providerName } = providerDisplay(providerLookup);
  // A folder an agent moved the thread into has no provider. It still gets a
  // label, so the chip never vanishes.
  const label =
    providerName ??
    (isWorktree && display.compactModeLabel === CLOUDROOM_LOCAL_PRIMARY
      ? CLOUDROOM_LOCAL_WORKTREE
      : display.compactModeLabel);
  return summary(label, { icon, providerName: label });
}

export function getEnvironmentSummaryChrome({
  host,
  machineProviders,
  ...args
}: WorkspaceArgs & {
  hasMultipleMachines: boolean;
  host: MachineLabelHost | null;
  isWorktree?: boolean;
  machineProviders: readonly MachineProviderPresentation[] | undefined;
}) {
  const summary = getSummaryDisplay({
    ...args,
    hostName: host?.name ?? null,
    hostType: host?.type ?? null,
  });
  // The machine belongs next to its own name only, not next to another label.
  const showsMachineName =
    args.environmentName === null && summary?.label === host?.name;
  const environmentHost = (showsMachineName && host) || undefined;
  return {
    environmentCompactLabel: summary?.compactLabel,
    environmentHost,
    environmentIcon: summary?.icon,
    environmentLabel: summary?.label,
    environmentMachineProvider:
      environmentHost &&
      machineProviders?.find(
        ({ id }) => id === environmentHost.machineProviderId,
      ),
    environmentProviderName: summary?.providerName ?? undefined,
  };
}

export function getEnvironmentWorkspaceInfoDisplay({
  display,
  environmentName,
  hostName,
  providerLookup,
}: WorkspaceArgs & { hostName: string | null }): {
  icon: string;
  label: string;
  machineName: string | null;
} {
  const name =
    (display.lifecycle && LIFECYCLE_LABELS[display.lifecycle]) ??
    environmentName;
  const { icon, label } = providerDisplay(providerLookup);
  return {
    icon,
    label: name ?? label ?? display.compactModeLabel,
    machineName: hostName,
  };
}

export interface WorkspaceCheckoutDisplay {
  copyErrorMessage: string | null;
  copyLabel: string | null;
  copySuccessMessage: string | null;
  copyValue: string | null;
  label: string;
  rowLabel: "Branch" | "Checkout";
  stale?: boolean;
  title: string;
}

function checkoutDisplay(
  rowLabel: WorkspaceCheckoutDisplay["rowLabel"],
  label: string,
  title: string,
  copy?: { value: string; what: string },
): WorkspaceCheckoutDisplay {
  return {
    copyErrorMessage: copy ? `Failed to copy ${copy.what}` : null,
    copyLabel: copy ? `Copy ${copy.what}` : null,
    copySuccessMessage: copy
      ? `${copy.what.replace(/^./u, (first) => first.toUpperCase())} copied`
      : null,
    copyValue: copy?.value ?? null,
    label,
    rowLabel,
    title,
  };
}

export function formatWorkspaceCheckoutDisplay({
  checkout,
}: {
  checkout: GitCheckoutRef;
}): WorkspaceCheckoutDisplay {
  switch (checkout.kind) {
    case "branch": {
      const { branchName } = checkout;
      return checkoutDisplay(
        "Branch",
        branchName,
        `Copy branch name: ${branchName}`,
        { value: branchName, what: "branch name" },
      );
    }
    case "detached": {
      const { headSha } = checkout;
      if (headSha === null) {
        return checkoutDisplay("Checkout", "detached HEAD", "Detached HEAD");
      }
      return checkoutDisplay(
        "Checkout",
        `detached ${headSha.slice(0, 7)}`,
        `Detached HEAD: ${headSha}`,
        { value: headSha, what: "commit SHA" },
      );
    }
    case "unborn":
      return checkout.branchName !== null
        ? checkoutDisplay(
            "Checkout",
            `${checkout.branchName} (empty)`,
            `Empty branch: ${checkout.branchName}`,
          )
        : checkoutDisplay("Checkout", "empty repo", "Empty repository");
    case "unknown":
      return checkoutDisplay(
        "Checkout",
        "unknown checkout",
        `Unknown checkout: ${checkout.reason}`,
      );
  }
}
