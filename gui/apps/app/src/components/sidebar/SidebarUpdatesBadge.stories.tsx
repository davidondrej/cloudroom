import { useEffect, useState, type ReactNode } from "react";
import type { RoomDesktopInfo } from "@cloudroom/desktop-contract";
import type { ProviderCliInstallAction } from "@cloudroom/host-daemon-contract";
import { SettingsStoryFixtures } from "../../../.ladle/settings-story-fixtures";
import {
  HOST_IDS,
  makeProviderCliStatus,
} from "../../../.ladle/story-fixtures";
import type { ProviderCliActionableIssue } from "@/components/provider-cli/provider-cli-install";
import { startProviderCliInstall } from "@/components/provider-cli/provider-cli-install-store";
import { SidebarMenu } from "@/components/ui/sidebar";
import { sdk } from "@/lib/net/sdk";
import { SidebarUpdatesBadge } from "./SidebarUpdatesBadge";

export default { title: "sidebar/Updates badge" };

const action: ProviderCliInstallAction = {
  kind: "update",
  label: "Update",
  command: "codex update",
};
const status = makeProviderCliStatus("codex", {
  currentVersion: "0.150.0",
  latestVersion: "0.151.0",
  needsUpdate: true,
  installAction: action,
});
const issue: ProviderCliActionableIssue = {
  provider: "codex",
  status,
  action,
  title: "Codex update available",
  description: "0.150.0 -> 0.151.0",
  fingerprint: "codex:story",
};

function BadgeStage({ children }: { children?: ReactNode }) {
  return (
    <SettingsStoryFixtures>
      <div className="flex min-h-32 w-80 flex-col rounded-md border border-sidebar-border bg-sidebar p-4 text-sidebar-foreground">
        {children}
        <SidebarMenu className="mt-auto">
          <SidebarUpdatesBadge />
        </SidebarMenu>
      </div>
    </SettingsStoryFixtures>
  );
}

function ActiveProviderUpdate() {
  useEffect(() => {
    const originalInstallProviderCli = sdk.hosts.installProviderCli;
    let finishInstall: (() => void) | null = null;
    const startTimer = window.setTimeout(() => {
      sdk.hosts.installProviderCli = () =>
        new Promise((resolve) => {
          finishInstall = () => {
            resolve([
              {
                type: "completed",
                provider: "codex",
                exitCode: 0,
                signal: null,
                success: true,
              },
            ]);
          };
        });
      startProviderCliInstall({ hostId: HOST_IDS.local, issue });
    }, 0);

    return () => {
      window.clearTimeout(startTimer);
      sdk.hosts.installProviderCli = originalInstallProviderCli;
      finishInstall?.();
    };
  }, []);

  return <BadgeStage />;
}

export function ProviderUpdateAvailable() {
  return <BadgeStage />;
}

export function ProviderUpdateDownloading() {
  return <ActiveProviderUpdate />;
}

const READY_DESKTOP_INFO: RoomDesktopInfo = {
  platform: "macos",
  version: "v183",
  latestVersion: "v184",
  pendingVersion: "184.0.0",
  updateAvailable: true,
  updateDownloaded: true,
  downloadState: "downloaded",
  autoUpdateEnabled: true,
  lastCheckedAt: null,
};

function DesktopUpdateStage() {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    window.roomDesktop = {
      ...READY_DESKTOP_INFO,
      getInfo: async () => READY_DESKTOP_INFO,
      checkForUpdates: async () => READY_DESKTOP_INFO,
      installUpdate: async () => {},
      onChange: () => () => {},
    } as unknown as NonNullable<typeof window.roomDesktop>;
    const frame = window.requestAnimationFrame(() => setReady(true));
    return () => {
      window.cancelAnimationFrame(frame);
      delete window.roomDesktop;
    };
  }, []);

  return <div className="pt-52">{ready ? <BadgeStage /> : null}</div>;
}

export function CloudroomUpdateReady() {
  return <DesktopUpdateStage />;
}
