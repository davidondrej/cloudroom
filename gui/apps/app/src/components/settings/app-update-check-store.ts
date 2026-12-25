import type { QueryClient } from "@tanstack/react-query";
import type { RoomDesktopApi } from "@cloudroom/desktop-contract";
import { appToast } from "@/components/ui/app-toast";
import { hydrateSystemVersionCache } from "@/hooks/cache-owners/system-version-cache-owner";
import {
  applyWebsiteRelease,
  LATEST_DESKTOP_RELEASE_QUERY_KEY,
} from "@/hooks/useDesktopUpdateInfo";
import { sdk } from "@/lib/net/sdk";

let isChecking = false;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function subscribeAppUpdateCheck(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getAppUpdateCheckSnapshot(): boolean {
  return isChecking;
}

export function checkErrorDescription(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return "The update check did not complete.";
}

export function startAppUpdateCheck(check: () => Promise<void>): void {
  if (isChecking) {
    return;
  }
  isChecking = true;
  notify();

  void check()
    .catch((error: unknown) => {
      appToast.error("Update check failed", {
        description: checkErrorDescription(error),
      });
    })
    .finally(() => {
      isChecking = false;
      notify();
    });
}

export function runAppUpdateCheck({
  desktopApi,
  queryClient,
  notifyResult = false,
}: {
  desktopApi: RoomDesktopApi | null;
  queryClient: QueryClient;
  notifyResult?: boolean;
}): void {
  startAppUpdateCheck(async () => {
    if (desktopApi !== null) {
      const [info] = await Promise.all([
        desktopApi.checkForUpdates(),
        queryClient.refetchQueries({
          queryKey: LATEST_DESKTOP_RELEASE_QUERY_KEY,
        }),
      ]);
      if (!notifyResult) return;
      const latest = queryClient.getQueryData<string | null>(
        LATEST_DESKTOP_RELEASE_QUERY_KEY,
      );
      const effective = applyWebsiteRelease(info, latest);
      if (!effective) return;
      const next = effective.pendingVersion ?? effective.latestVersion;
      if (effective.updateDownloaded) {
        appToast.success(
          next ? `Cloudroom ${next} is ready` : "Update ready",
          { description: "Restart to finish updating." },
        );
      } else if (effective.downloadState === "downloading") {
        appToast.message(
          next ? `Downloading Cloudroom ${next}…` : "Downloading update…",
        );
      } else if (effective.updateAvailable) {
        appToast.message(
          next ? `Cloudroom ${next} is available` : "Update available",
        );
      } else {
        appToast.success("Cloudroom is up to date", {
          description: effective.version,
        });
      }
      return;
    }

    const version = await sdk.system.version({ force: true });
    hydrateSystemVersionCache({ queryClient, version });
    if (!notifyResult) return;
    if (version.updateAvailable) {
      appToast.message(`Cloudroom ${version.latestVersion} is available`);
    } else {
      appToast.success("Cloudroom is up to date", {
        description: version.desktopVersion ?? version.currentVersion,
      });
    }
  });
}

export function resetAppUpdateCheckStoreForTests(): void {
  isChecking = false;
  listeners.clear();
}
