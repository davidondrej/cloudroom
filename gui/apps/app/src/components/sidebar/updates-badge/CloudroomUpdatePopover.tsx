import { useState, useSyncExternalStore, type ReactNode } from "react";
import { useNavigate } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@cloudroom/shared-ui/popover";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@cloudroom/shared-ui/tooltip";
import {
  checkErrorDescription,
  getAppUpdateCheckSnapshot,
  runAppUpdateCheck,
  subscribeAppUpdateCheck,
} from "@/components/settings/app-update-check-store";
import { getSettingsSectionRoutePath } from "@/components/settings/settings-sections";
import { appToast } from "@/components/ui/app-toast";
import { RoomLogo } from "@/components/ui/cloudroom-logo";
import { useRetryHostUpdate } from "@/hooks/mutations/host-mutations";
import type { useHostDesktopUpdate } from "@/hooks/queries/cloudroom-queries";
import { DESKTOP_DOWNLOAD_URL } from "@/hooks/useDesktopUpdateInfo";
import type {
  UpdateInventory,
  UpdateInventoryMachine,
} from "@/hooks/useUpdateInventory";
import { copyToClipboardWithToast } from "@/lib/composer/clipboard";
import type { getRoomDesktopInfo } from "@/lib/room-desktop";
import {
  getSettingsRoutePath,
  SETTINGS_ROUTE_PATH,
} from "@cloudroom/client-core";
import { openUrlInExternalBrowser } from "@/lib/links/open-url";
import {
  formatShortVersion,
  restoreFocusOnlyForKeyboard,
  UPDATE_BADGE_CHIP_CLASS,
} from "./shared";
import { UpdateProgressBar, useUpdateDownload } from "./update-download";

interface CloudroomUpdatePopoverProps {
  desktopApi: ReturnType<typeof getRoomDesktopInfo>;
  hostUpdate: ReturnType<typeof useHostDesktopUpdate>;
  inventory: UpdateInventory;
  stuckDaemons: readonly UpdateInventoryMachine[];
  updateCount: number;
  onNavigate?: () => void;
}

function buildUpdateNote(args: {
  restarting: boolean;
  canRestart: boolean;
  isDownloading: boolean;
  downloadFailed: boolean;
  isDesktop: boolean;
  appUpdateAvailable: boolean;
  desktopInfo: UpdateInventory["desktopInfo"];
  onOpenDownload: () => void;
}): ReactNode {
  const {
    restarting,
    canRestart,
    isDownloading,
    downloadFailed,
    isDesktop,
    appUpdateAvailable,
    desktopInfo,
    onOpenDownload,
  } = args;

  if (restarting) {
    return desktopInfo?.installNeedsPassword
      ? "Waiting for your Mac password…"
      : "Restarting Cloudroom…";
  }

  if (canRestart) {
    if (desktopInfo?.installFailed) {
      return (
        <>
          Previous restart didn&apos;t install. Try again, or{" "}
          <button
            type="button"
            className="underline underline-offset-2 hover:text-foreground"
            onClick={onOpenDownload}
          >
            download it
          </button>
          .
        </>
      );
    }
    return desktopInfo?.installNeedsPassword
      ? "Enter your Mac password once, then updates install by themselves."
      : "Running agents resume automatically.";
  }

  if (isDownloading) {
    return "Downloading update in the background…";
  }

  if (downloadFailed) {
    return (
      <>
        Download failed. Retry or{" "}
        <button
          type="button"
          className="underline underline-offset-2 hover:text-foreground"
          onClick={onOpenDownload}
        >
          download from the website
        </button>
        .
      </>
    );
  }

  if (desktopInfo?.installNeedsMove) {
    return "Move Cloudroom to Applications, then reopen it there.";
  }

  if (!isDesktop && appUpdateAvailable) {
    return "Copy the upgrade command to update this server.";
  }

  return null;
}

export function CloudroomUpdatePopover({
  desktopApi,
  hostUpdate,
  inventory,
  stuckDaemons,
  updateCount,
  onNavigate,
}: CloudroomUpdatePopoverProps) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const retryHostUpdate = useRetryHostUpdate();
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [relaunching, setRelaunching] = useState(false);
  const [retryingIds, setRetryingIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const checkingUpdate = useSyncExternalStore(
    subscribeAppUpdateCheck,
    getAppUpdateCheckSnapshot,
  );

  const isDesktop = desktopApi !== null;
  const { desktopInfo } = inventory;

  const appUpdatePending =
    inventory.appUpdateAvailable ||
    inventory.desktopUpdateReady ||
    desktopInfo?.updateAvailable === true;

  const title = updateCount === 1 ? "Cloudroom update" : "Cloudroom updates";
  const ariaLabel =
    updateCount === 1
      ? "Cloudroom update available"
      : "Cloudroom updates available";

  const canRelaunchDesktop =
    (inventory.desktopUpdateReady || desktopInfo?.updateDownloaded === true) &&
    desktopApi !== null;
  const canRestart = canRelaunchDesktop || hostUpdate !== null;
  const restarting = relaunching || hostUpdate?.restarting === true;
  const isDownloading = desktopInfo?.downloadState === "downloading";
  const downloadFailed = desktopInfo?.downloadState === "failed";
  const download = useUpdateDownload(
    isDownloading && !canRestart ? desktopInfo.downloadProgress : undefined,
  );
  // Stays at 100% once ready, so the pill keeps its width and the open popup doesn't move.
  const chipPercent = download
    ? Math.floor(download.percent)
    : canRelaunchDesktop && !isDownloading
      ? 100
      : null;
  const canSelfDownload =
    desktopInfo?.autoUpdateEnabled === true &&
    desktopApi !== null &&
    !desktopInfo.installNeedsMove &&
    !desktopInfo.installFailed;

  const isRunning =
    restarting || isDownloading || checkingUpdate || retryingIds.size > 0;

  const currentVersionRaw =
    desktopInfo?.version ??
    inventory.systemVersion?.desktopVersion ??
    inventory.systemVersion?.currentVersion ??
    null;
  const pendingVersionRaw =
    desktopInfo?.updateAvailable || inventory.desktopUpdateReady
      ? (desktopInfo?.pendingVersion ?? desktopInfo?.latestVersion ?? null)
      : hostUpdate !== null
        ? hostUpdate.version
        : inventory.appUpdateAvailable
          ? (inventory.systemVersion?.latestVersion ?? null)
          : null;

  const shownCurrent = currentVersionRaw
    ? formatShortVersion(currentVersionRaw)
    : null;
  const shownNext = pendingVersionRaw
    ? formatShortVersion(pendingVersionRaw)
    : null;
  const showVersionDiff = shownNext !== null && shownNext !== shownCurrent;

  // Every update button closes its popup at once: the chip shows progress, toasts show errors.
  const triggerRelaunch = () => {
    setPopoverOpen(false);
    if (hostUpdate !== null) {
      hostUpdate.restart();
      return;
    }
    if (desktopApi === null) return;
    setRelaunching(true);
    void desktopApi
      .installUpdate()
      .catch((error: unknown) => {
        appToast.error("Relaunch failed", {
          description: checkErrorDescription(error),
        });
      })
      .finally(() => setRelaunching(false));
  };

  const triggerRetryDownload = () => {
    setPopoverOpen(false);
    runAppUpdateCheck({ desktopApi, queryClient, notifyResult: true });
  };

  const openExternalDownload = () => {
    setPopoverOpen(false);
    openUrlInExternalBrowser(DESKTOP_DOWNLOAD_URL);
  };

  const copyServerUpgradeCommand = () => {
    const command = inventory.systemVersion?.upgradeCommand;
    if (!command) return;
    setPopoverOpen(false);
    void copyToClipboardWithToast(command, {
      successMessage: "Upgrade command copied",
      errorMessage: "Couldn't copy upgrade command",
    });
  };

  const retryDaemon = (hostId: string) => {
    setPopoverOpen(false);
    setRetryingIds((prev) => new Set(prev).add(hostId));
    // mutateAsync, not mutate: a second Retry must not drop the first one's cleanup. The query client already toasts errors.
    void retryHostUpdate
      .mutateAsync(hostId)
      .catch(() => {})
      .finally(() => {
        setRetryingIds((prev) => {
          const next = new Set(prev);
          next.delete(hostId);
          return next;
        });
      });
  };

  const openSettings = () => {
    setPopoverOpen(false);
    onNavigate?.();
    const targetRoute = appUpdatePending
      ? SETTINGS_ROUTE_PATH
      : getSettingsRoutePath("machines");
    void navigate(
      targetRoute,
      appUpdatePending ? { state: { settingsTarget: "About" } } : undefined,
    );
  };

  const openChangelog = () => {
    setPopoverOpen(false);
    onNavigate?.();
    void navigate(getSettingsSectionRoutePath("changelog"));
  };

  const note = buildUpdateNote({
    restarting,
    canRestart,
    isDownloading,
    downloadFailed,
    isDesktop,
    appUpdateAvailable: inventory.appUpdateAvailable,
    desktopInfo,
    onOpenDownload: openExternalDownload,
  });

  const renderPrimaryAction = () => {
    if (restarting) {
      return (
        <Icon
          name="Loading"
          aria-label="Restarting Cloudroom"
          className="size-4 animate-spin text-muted-foreground"
        />
      );
    }
    if (canRestart) {
      return (
        <Button
          size="sm"
          className="h-6 px-2 text-xs"
          onClick={triggerRelaunch}
        >
          Restart now
        </Button>
      );
    }
    if (download) {
      return (
        <span className="text-sm font-medium tabular-nums">
          {Math.floor(download.percent)}%
        </span>
      );
    }
    if (isDownloading) {
      return (
        <Icon
          name="Loading"
          aria-label="Downloading Cloudroom update"
          className="size-4 animate-spin text-muted-foreground"
        />
      );
    }
    if (downloadFailed) {
      return (
        <Button
          size="sm"
          variant="outline"
          className="h-6 px-2 text-xs"
          disabled={checkingUpdate}
          onClick={triggerRetryDownload}
        >
          Retry
        </Button>
      );
    }
    if (desktopInfo?.updateAvailable) {
      return (
        <Button
          size="sm"
          variant="outline"
          className="h-6 px-2 text-xs"
          disabled={canSelfDownload && checkingUpdate}
          onClick={
            canSelfDownload ? triggerRetryDownload : openExternalDownload
          }
        >
          Download
        </Button>
      );
    }
    if (!isDesktop && inventory.appUpdateAvailable) {
      return (
        <Button
          size="sm"
          variant="outline"
          className="h-6 px-2 text-xs"
          onClick={copyServerUpgradeCommand}
        >
          Copy command
        </Button>
      );
    }
    return null;
  };

  return (
    <Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <button
              type="button"
              aria-label={ariaLabel}
              data-testid="sidebar-updates-badge-bb"
              className={cn(
                UPDATE_BADGE_CHIP_CLASS,
                "data-[state=open]:bg-sidebar-accent",
              )}
            >
              <Icon
                name={isRunning ? "Loading" : "Download"}
                className={cn(
                  "size-3 text-muted-foreground",
                  isRunning && "animate-spin",
                )}
              />
              Cloudroom
              {chipPercent !== null ? (
                <span className="w-8 text-right text-muted-foreground tabular-nums">
                  {chipPercent}%
                </span>
              ) : null}
            </button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent side="top">{ariaLabel}</TooltipContent>
      </Tooltip>
      <PopoverContent
        side="top"
        align="start"
        sideOffset={6}
        mobileTitle={title}
        aria-label={title}
        className="w-72 p-0"
        onCloseAutoFocus={restoreFocusOnlyForKeyboard}
      >
        <p className="px-3 pt-3 pb-1 text-sm font-medium">{title}</p>
        <ul className="px-1 pb-1">
          {appUpdatePending ? (
            <li
              data-testid="sidebar-cloudroom-update-row"
              className="flex flex-col gap-1 rounded-md px-2 py-2"
            >
              <div className="flex items-center gap-2.5">
                <RoomLogo className="size-4 shrink-0" aria-hidden />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-sm">Cloudroom</span>
                  <span className="truncate text-2xs text-muted-foreground">
                    {shownCurrent && showVersionDiff ? (
                      <>
                        {shownCurrent}
                        <span className="px-1">→</span>
                        <span className="font-semibold text-version-upgrade">
                          {shownNext}
                        </span>
                      </>
                    ) : shownNext ? (
                      <span className="font-semibold text-version-upgrade">
                        {shownNext}
                      </span>
                    ) : downloadFailed ? (
                      <span className="text-destructive">Download failed</span>
                    ) : (
                      (shownCurrent ?? "Update available")
                    )}
                  </span>
                </span>
                {renderPrimaryAction()}
              </div>
              {download ? (
                <UpdateProgressBar
                  label="Cloudroom update download"
                  percent={download.percent}
                  status={download.status}
                  detail={download.left}
                  tickMs={100}
                />
              ) : note !== null ? (
                <p className="pl-6.5 text-2xs text-muted-foreground">{note}</p>
              ) : null}
            </li>
          ) : null}
          {stuckDaemons.map((machine) => {
            const retrying = retryingIds.has(machine.host.id);
            return (
              <li
                key={machine.host.id}
                data-testid="sidebar-daemon-update-row"
                className="flex items-center gap-2.5 rounded-md px-2 py-2"
              >
                <Icon
                  name="Laptop"
                  aria-hidden
                  className="size-4 shrink-0 text-muted-foreground"
                />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-sm">{machine.host.name}</span>
                  <span className="truncate text-2xs text-muted-foreground">
                    Daemon update failed
                  </span>
                </span>
                {retrying ? (
                  <Icon
                    name="Loading"
                    aria-label={`Retrying ${machine.host.name} daemon update`}
                    className="size-4 animate-spin text-muted-foreground"
                  />
                ) : (
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-6 px-2 text-xs"
                    onClick={() => retryDaemon(machine.host.id)}
                  >
                    Retry
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
        <div className="flex items-center justify-between border-t px-2 py-2">
          <Button
            size="sm"
            variant="ghost"
            className="h-7 gap-1.5 px-2 text-xs text-muted-foreground"
            onClick={openSettings}
          >
            <Icon name="Settings" className="size-3.5" />
            Settings
          </Button>
          {appUpdatePending ? (
            <Button
              size="sm"
              variant="ghost"
              className="h-7 px-2 text-xs text-muted-foreground"
              onClick={openChangelog}
            >
              Changelog
            </Button>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  );
}
