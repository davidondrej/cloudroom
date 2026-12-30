import { useSyncExternalStore } from "react";
import type {
  ProviderCliInstallAction,
  ProviderCliKey,
  ProviderCliStatus,
  ProviderCliStatusResponse,
} from "@cloudroom/host-daemon-contract";
import { ProviderCliInstallLogDialog } from "@/components/dialogs/ProviderCliInstallLogDialog";
import {
  closeProviderCliInstallLog,
  getProviderCliInstallSnapshot,
  startProviderCliInstall,
  subscribeProviderCliInstalls,
} from "@/components/provider-cli/provider-cli-install-store";

export interface ProviderCliStatusEntry {
  provider: ProviderCliKey;
  status: ProviderCliStatus;
}

export interface ProviderCliIssue {
  provider: ProviderCliKey;
  status: ProviderCliStatus;
  action: ProviderCliStatus["installAction"];
  title: string;
  description: string;
  fingerprint: string;
}

export interface ProviderCliActionableIssue extends ProviderCliIssue {
  action: ProviderCliInstallAction;
}

export type ProviderCliInstallTarget = Pick<
  ProviderCliActionableIssue,
  "action" | "fingerprint" | "provider"
> & {
  status: Pick<ProviderCliStatus, "displayName">;
};

/** Installs an agent the host has no status for yet. */
export function missingProviderTarget({
  id,
  displayName,
}: {
  id: string;
  displayName: string;
}): ProviderCliInstallTarget {
  return {
    provider: id,
    status: { displayName },
    action: {
      kind: "install",
      label: "Install",
      command: `install ${displayName}`,
    },
    fingerprint: `${id}:missing`,
  };
}

export function providerCliEntries(
  status: ProviderCliStatusResponse,
): ProviderCliStatusEntry[] {
  return Object.entries(status).map(([provider, providerStatus]) => ({
    provider,
    status: providerStatus,
  }));
}

export function isProviderCliUpdateIssue(issue: ProviderCliIssue): boolean {
  return issue.status.installed;
}

// A toggle change can reach the UI before the next host status response. No state while on: the update waits for a
// Local thread to finish, and the user can still click Update.
export function withAutoUpdateSetting(
  status: ProviderCliStatus,
  enabled: boolean,
): ProviderCliStatus {
  const autoUpdateState =
    enabled && status.installed && status.installAction?.kind === "update"
      ? status.autoUpdateState
      : undefined;
  return autoUpdateState === status.autoUpdateState
    ? status
    : { ...status, autoUpdateState };
}

export function autoUpdateProgress(status: ProviderCliStatus): string | null {
  if (status.autoUpdateState === "updating") return "Updating…";
  if (status.autoUpdateState === "retrying") return "Retrying soon";
  return null;
}

export function buildProviderCliIssue(
  entry: ProviderCliStatusEntry,
): ProviderCliIssue | null {
  const { provider, status } = entry;
  if (!status.installed) {
    return {
      provider,
      status,
      action: status.installAction,
      title: `${status.displayName} CLI not installed`,
      description: `Install ${status.displayName} so Cloudroom can start ${status.displayName} sessions.`,
      fingerprint: `${provider}:missing:${status.latestVersion ?? "latest"}`,
    };
  }

  if (autoUpdateProgress(status) !== null) return null;

  if (status.versionUnsupported) {
    const currentVersion = status.currentVersion ?? "Installed version unknown";
    const minimumVersion = status.minimumSupportedVersion ?? "a newer version";
    const requiredDescription = status.minimumSupportedVersion
      ? `required ${status.minimumSupportedVersion}+`
      : "requires a newer version";
    return {
      provider,
      status,
      action: status.installAction,
      title: `${status.displayName} update needed`,
      description: `${currentVersion}; ${requiredDescription}`,
      fingerprint: [
        provider,
        "unsupported",
        status.installSource,
        status.currentVersion ?? "unknown",
        minimumVersion,
        status.executablePath ?? status.executableName,
      ].join(":"),
    };
  }

  if (status.needsUpdate) {
    const currentVersion = status.currentVersion ?? "Installed version unknown";
    const description =
      status.latestVersion === null
        ? `${currentVersion}; newer release available`
        : `${currentVersion} -> ${status.latestVersion}`;
    const fingerprint = [
      provider,
      "outdated",
      status.installSource,
      status.currentVersion ?? "unknown",
      status.latestVersion ?? "unknown",
      status.executablePath ?? status.executableName,
    ].join(":");
    return {
      provider,
      status,
      action: status.installAction,
      title: `${status.displayName} update available`,
      description,
      fingerprint,
    };
  }

  return null;
}

export function isProviderCliIssue(
  issue: ProviderCliIssue | null,
): issue is ProviderCliIssue {
  return issue !== null;
}

export function hasProviderCliAction(
  issue: ProviderCliIssue,
): issue is ProviderCliActionableIssue {
  return issue.action !== null;
}

/** Auto-update needs to know the newest version: from npm, or from the CLI's
 *  own release check (Cursor). */
export function canAutoUpdateProviderCli(
  status: Pick<ProviderCliStatus, "latestVersion" | "npmPackageName">,
): boolean {
  return status.npmPackageName !== null || status.latestVersion !== null;
}

export function useProviderCliInstallRunner() {
  const snapshot = useSyncExternalStore(
    subscribeProviderCliInstalls,
    getProviderCliInstallSnapshot,
  );

  return {
    busyJobKeys: snapshot.busyJobKeys,
    failuresByJobKey: snapshot.failuresByJobKey,
    queuedJobKeys: snapshot.queuedJobKeys,
    runningJob: snapshot.runningJob,
    runningJobKey: snapshot.runningJobKey,
    startInstall: startProviderCliInstall,
  };
}

export function ProviderCliInstallLogDialogHost() {
  const snapshot = useSyncExternalStore(
    subscribeProviderCliInstalls,
    getProviderCliInstallSnapshot,
  );

  return (
    <ProviderCliInstallLogDialog
      state={snapshot.logDialogState}
      onClose={closeProviderCliInstallLog}
    />
  );
}
