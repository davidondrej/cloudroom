import { useState, useSyncExternalStore } from "react";
import { useNavigate } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import type { ProviderInfo } from "@cloudroom/domain";
import type { ProviderCliKey } from "@cloudroom/host-daemon-contract";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { isLastInputKeyboard } from "@cloudroom/shared-ui/overlay-trigger";
import { Popover, PopoverContent, PopoverTrigger } from "@cloudroom/shared-ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@cloudroom/shared-ui/tooltip";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  hasProviderCliAction,
  useProviderCliInstallRunner,
  type ProviderCliIssue,
} from "@/components/provider-cli/provider-cli-install";
import { providerCliJobKey } from "@/components/provider-cli/provider-cli-install-store";
import {
  checkErrorDescription,
  getAppUpdateCheckSnapshot,
  runAppUpdateCheck,
  subscribeAppUpdateCheck,
} from "@/components/settings/app-update-check-store";
import { ProviderIconMark } from "@/components/settings/ProviderIconMark";
import { getSettingsSectionRoutePath } from "@/components/settings/settings-sections";
import { appToast } from "@/components/ui/app-toast";
import { RoomLogo } from "@/components/ui/cloudroom-logo";
import { SidebarMenuItem } from "@/components/ui/sidebar.js";
import { useRetryHostUpdate } from "@/hooks/mutations/host-mutations";
import { useHostDesktopUpdate } from "@/hooks/queries/cloudroom-queries";
import { useSystemProviders } from "@/hooks/queries/system-queries";
import { DESKTOP_DOWNLOAD_URL } from "@/hooks/useDesktopUpdateInfo";
import { useUpdateInventory } from "@/hooks/useUpdateInventory";
import { copyToClipboardWithToast } from "@/lib/clipboard";
import { getProviderIconInfo } from "@/lib/provider-icon";
import { getRoomDesktopInfo } from "@/lib/room-desktop";
import { getSettingsRoutePath, SETTINGS_ROUTE_PATH } from "@/lib/route-paths";
import { openUrlInExternalBrowser } from "@/lib/url-open-routing";

interface SidebarUpdatesBadgeProps {
  onNavigate?: () => void;
}

const CHIP_CLASS = cn(
  "flex h-6 shrink-0 items-center gap-1.5 rounded-full border border-sidebar-border px-2",
  "text-xs font-medium text-sidebar-foreground transition-colors hover:bg-sidebar-accent",
);

function joinNames(names: string[]): string {
  if (names.length <= 1) {
    return names[0] ?? "";
  }
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

function formatCloudroomVersion(version: string): string {
  const short = /^v?\d+(?:\.\d+)*/.exec(version)?.[0] ?? version;
  return short.replace(/^(\d+)\.0\.0$/u, "v$1");
}

// A CLI found on disk that can't run (e.g. Codex without its native binary) is broken, not missing (#3403).
function isBroken(issue: ProviderCliIssue): boolean {
  return !issue.status.installed && issue.status.executablePath !== null;
}

// Like the shared dropdown: a mouse click must not leave a focus ring on the chip.
function returnFocusForKeyboardOnly(event: Event): void {
  if (!isLastInputKeyboard()) event.preventDefault();
}

interface ProviderUpdateEntry {
  hostId: string;
  hostName: string;
  issue: ProviderCliIssue;
}

function ProviderMark({
  providerId,
  providers,
  className,
}: {
  providerId: ProviderCliKey;
  providers: ProviderInfo[] | undefined;
  className: string;
}) {
  const provider = providers?.find((candidate) => candidate.id === providerId);
  const iconInfo = getProviderIconInfo("agent", providerId, provider ?? null);
  if (iconInfo === undefined) {
    return null;
  }
  return (
    <span
      data-provider-icon={providerId}
      aria-hidden
      className={cn("flex shrink-0 items-center justify-center", className)}
    >
      {provider === undefined ? (
        <iconInfo.icon className={className} />
      ) : (
        <ProviderIconMark
          provider={provider}
          icon={iconInfo.icon}
          className={className}
        />
      )}
    </span>
  );
}

export function SidebarUpdatesBadge({ onNavigate }: SidebarUpdatesBadgeProps) {
  const queryClient = useQueryClient();
  const inventory = useUpdateInventory();
  const providers = useSystemProviders().data;
  const { busyJobKeys, failuresByJobKey, startInstall } =
    useProviderCliInstallRunner();
  const retryHostUpdate = useRetryHostUpdate();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [roomOpen, setRoomOpen] = useState(false);
  const [isRelaunching, setIsRelaunching] = useState(false);
  const [retryingHostIds, setRetryingHostIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const isCheckingAppUpdate = useSyncExternalStore(
    subscribeAppUpdateCheck,
    getAppUpdateCheckSnapshot,
  );
  const desktopApi = getRoomDesktopInfo();
  const isDesktop = desktopApi !== null;
  const hostUpdate = useHostDesktopUpdate(!isDesktop);

  const stuckDaemons = inventory.machines.filter(
    (machine) => machine.canRetryDaemonUpdate,
  );
  const stuckDaemonCount = stuckDaemons.length;
  const roomUpdateCount =
    (inventory.appUpdateAvailable ? 1 : 0) +
    (inventory.desktopUpdateReady || inventory.desktopInfo?.updateAvailable
      ? 1
      : 0) +
    stuckDaemonCount;

  const entries: ProviderUpdateEntry[] = inventory.machines.flatMap((machine) =>
    machine.issues
      .filter((issue) => issue.status.installed || isBroken(issue))
      .map((issue) => ({
        hostId: machine.host.id,
        hostName: machine.host.name,
        issue,
      })),
  );
  const staleProviders = [
    ...new Map(
      entries.map(({ issue }) => [issue.provider, issue.status.displayName]),
    ),
  ].map(([provider, displayName]) => ({ provider, displayName }));
  const namesOf = (broken: boolean) => [
    ...new Set(
      entries
        .filter(({ issue }) => isBroken(issue) === broken)
        .map(({ issue }) => issue.status.displayName),
    ),
  ];
  const isBusy = (entry: ProviderUpdateEntry) =>
    busyJobKeys.has(providerCliJobKey(entry.hostId, entry.issue.provider));
  // Spins until the status refetch after an update lands, not just while the command runs.
  const providerUpdateRunning = entries.some(isBusy);
  const idleActionable = entries.filter(
    (entry) => hasProviderCliAction(entry.issue) && !isBusy(entry),
  );
  const showHostNames = new Set(entries.map((entry) => entry.hostId)).size > 1;

  if (roomUpdateCount === 0 && staleProviders.length === 0) {
    return null;
  }

  const desktopInfo = inventory.desktopInfo;
  const appUpdatePending =
    inventory.appUpdateAvailable ||
    inventory.desktopUpdateReady ||
    desktopInfo?.updateAvailable === true;
  const roomUpdateTo = appUpdatePending
    ? SETTINGS_ROUTE_PATH
    : getSettingsRoutePath("machines");
  const roomUpdateState = appUpdatePending
    ? { settingsTarget: "About" }
    : undefined;
  const roomTitle =
    roomUpdateCount === 1 ? "Cloudroom update" : "Cloudroom updates";
  const roomLabel =
    roomUpdateCount === 1 ? "Cloudroom update available" : "Cloudroom updates available";
  const canRelaunchDesktop =
    (inventory.desktopUpdateReady || desktopInfo?.updateDownloaded === true) &&
    desktopApi !== null;
  const canRestart = canRelaunchDesktop || hostUpdate !== null;
  const restarting = isRelaunching || hostUpdate?.restarting === true;
  const isDownloading = desktopInfo?.downloadState === "downloading";
  const downloadFailed = desktopInfo?.downloadState === "failed";
  const canSelfDownload =
    desktopInfo?.autoUpdateEnabled === true &&
    desktopApi !== null &&
    !desktopInfo.installNeedsMove &&
    !desktopInfo.installFailed;
  const roomUpdateRunning =
    restarting ||
    isDownloading ||
    isCheckingAppUpdate ||
    retryingHostIds.size > 0;
  const currentVersion =
    desktopInfo?.version ??
    inventory.systemVersion?.desktopVersion ??
    inventory.systemVersion?.currentVersion ??
    null;
  const pendingVersion =
    desktopInfo?.updateAvailable || inventory.desktopUpdateReady
      ? (desktopInfo?.pendingVersion ?? desktopInfo?.latestVersion ?? null)
      : hostUpdate !== null
        ? hostUpdate.version
        : inventory.appUpdateAvailable
          ? (inventory.systemVersion?.latestVersion ?? null)
          : null;
  const shownCurrent = currentVersion
    ? formatCloudroomVersion(currentVersion)
    : null;
  const shownNext = pendingVersion
    ? formatCloudroomVersion(pendingVersion)
    : null;
  const showUpgrade = shownNext !== null && shownNext !== shownCurrent;

  const outdatedNames = namesOf(false);
  const brokenNames = namesOf(true);
  const providerLabel = [
    outdatedNames.length > 0 &&
      `${joinNames(outdatedNames)} ${outdatedNames.length === 1 ? "update" : "updates"} available`,
    brokenNames.length > 0 &&
      `${joinNames(brokenNames)} ${brokenNames.length === 1 ? "needs" : "need"} a reinstall`,
  ]
    .filter(Boolean)
    .join("; ");

  // Every update button closes its popup at once: the chip shows progress, toasts show errors.
  function handleRelaunch(): void {
    setRoomOpen(false);
    if (hostUpdate !== null) {
      hostUpdate.restart();
      return;
    }
    if (desktopApi === null) return;
    setIsRelaunching(true);
    void desktopApi
      .installUpdate()
      .catch((error: unknown) => {
        appToast.error("Relaunch failed", {
          description: checkErrorDescription(error),
        });
      })
      .finally(() => setIsRelaunching(false));
  }

  function handleRetryDownload(): void {
    setRoomOpen(false);
    runAppUpdateCheck({ desktopApi, queryClient, notifyResult: true });
  }

  function handleOpenDownload(): void {
    setRoomOpen(false);
    openUrlInExternalBrowser(DESKTOP_DOWNLOAD_URL);
  }

  function handleCopyUpgradeCommand(): void {
    const command = inventory.systemVersion?.upgradeCommand;
    if (!command) return;
    setRoomOpen(false);
    void copyToClipboardWithToast(command, {
      successMessage: "Upgrade command copied",
      errorMessage: "Couldn't copy upgrade command",
    });
  }

  function handleRetryDaemon(hostId: string): void {
    setRoomOpen(false);
    setRetryingHostIds((current) => new Set(current).add(hostId));
    // mutateAsync, not mutate: a second Retry must not drop the first one's cleanup. The query client already toasts errors.
    void retryHostUpdate
      .mutateAsync(hostId)
      .catch(() => {})
      .finally(() => {
        setRetryingHostIds((current) => {
          const next = new Set(current);
          next.delete(hostId);
          return next;
        });
      });
  }

  function openRoomSettings(): void {
    setRoomOpen(false);
    onNavigate?.();
    void navigate(
      roomUpdateTo,
      roomUpdateState ? { state: roomUpdateState } : undefined,
    );
  }

  function openChangelog(): void {
    setRoomOpen(false);
    onNavigate?.();
    void navigate(getSettingsSectionRoutePath("changelog"));
  }

  function updateEntry(entry: ProviderUpdateEntry): void {
    setOpen(false);
    if (hasProviderCliAction(entry.issue)) {
      startInstall({ hostId: entry.hostId, issue: entry.issue });
    }
  }

  function openSettings(): void {
    setOpen(false);
    onNavigate?.();
    void navigate(getSettingsRoutePath("providers"));
  }

  const roomNote = restarting ? (
    desktopInfo?.installNeedsPassword ? (
      "Waiting for your Mac password…"
    ) : (
      "Restarting Cloudroom…"
    )
  ) : canRestart ? (
    desktopInfo?.installFailed ? (
      <>
        Previous restart didn&apos;t install. Try again, or{" "}
        <button
          type="button"
          className="underline underline-offset-2 hover:text-foreground"
          onClick={handleOpenDownload}
        >
          download it
        </button>
        .
      </>
    ) : desktopInfo?.installNeedsPassword ? (
      "Enter your Mac password once, then updates install by themselves."
    ) : (
      "Running agents resume automatically."
    )
  ) : isDownloading ? (
    "Downloading update in the background…"
  ) : downloadFailed ? (
    <>
      Download failed. Retry or{" "}
      <button
        type="button"
        className="underline underline-offset-2 hover:text-foreground"
        onClick={handleOpenDownload}
      >
        download from the website
      </button>
      .
    </>
  ) : desktopInfo?.installNeedsMove ? (
    "Move Cloudroom to Applications, then reopen it there."
  ) : !isDesktop && inventory.appUpdateAvailable ? (
    "Copy the upgrade command to update this server."
  ) : null;

  return (
    <SidebarMenuItem className="flex min-w-0 items-center gap-1">
      {roomUpdateCount > 0 ? (
        <Popover open={roomOpen} onOpenChange={setRoomOpen}>
          <Tooltip>
            <TooltipTrigger asChild>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  aria-label={roomLabel}
                  data-testid="sidebar-updates-badge-bb"
                  className={cn(CHIP_CLASS, "data-[state=open]:bg-sidebar-accent")}
                >
                  <Icon
                    name={roomUpdateRunning ? "Loading" : "Download"}
                    className={cn(
                      "size-3 text-muted-foreground",
                      roomUpdateRunning && "animate-spin",
                    )}
                  />
                  Cloudroom
                </button>
              </PopoverTrigger>
            </TooltipTrigger>
            <TooltipContent side="top">{roomLabel}</TooltipContent>
          </Tooltip>
          <PopoverContent
            side="top"
            align="start"
            sideOffset={6}
            mobileTitle={roomTitle}
            aria-label={roomTitle}
            className="w-72 p-0"
            onCloseAutoFocus={returnFocusForKeyboardOnly}
          >
            <p className="px-3 pt-3 pb-1 text-sm font-medium">{roomTitle}</p>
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
                        {shownCurrent && showUpgrade ? (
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
                          <span className="text-destructive">
                            Download failed
                          </span>
                        ) : (
                          shownCurrent ?? "Update available"
                        )}
                      </span>
                    </span>
                    {restarting ? (
                      <Icon
                        name="Loading"
                        aria-label="Restarting Cloudroom"
                        className="size-4 animate-spin text-muted-foreground"
                      />
                    ) : canRestart ? (
                      <Button
                        size="sm"
                        className="h-6 px-2 text-xs"
                        onClick={handleRelaunch}
                      >
                        Restart now
                      </Button>
                    ) : isDownloading ? (
                      <Icon
                        name="Loading"
                        aria-label="Downloading Cloudroom update"
                        className="size-4 animate-spin text-muted-foreground"
                      />
                    ) : downloadFailed ? (
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-6 px-2 text-xs"
                        disabled={isCheckingAppUpdate}
                        onClick={handleRetryDownload}
                      >
                        Retry
                      </Button>
                    ) : desktopInfo?.updateAvailable ? (
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-6 px-2 text-xs"
                        disabled={canSelfDownload && isCheckingAppUpdate}
                        onClick={
                          canSelfDownload
                            ? handleRetryDownload
                            : handleOpenDownload
                        }
                      >
                        Download
                      </Button>
                    ) : !isDesktop && inventory.appUpdateAvailable ? (
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-6 px-2 text-xs"
                        onClick={handleCopyUpgradeCommand}
                      >
                        Copy command
                      </Button>
                    ) : null}
                  </div>
                  {roomNote !== null ? (
                    <p className="pl-6.5 text-2xs text-muted-foreground">
                      {roomNote}
                    </p>
                  ) : null}
                </li>
              ) : null}
              {stuckDaemons.map((machine) => {
                const retrying = retryingHostIds.has(machine.host.id);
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
                      <span className="truncate text-sm">
                        {machine.host.name}
                      </span>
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
                        onClick={() => handleRetryDaemon(machine.host.id)}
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
                onClick={openRoomSettings}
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
      ) : null}
      {staleProviders.length > 0 ? (
        <Popover open={open} onOpenChange={setOpen}>
          <Tooltip>
            <TooltipTrigger asChild>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  aria-label={providerLabel}
                  data-testid="sidebar-updates-badge-providers"
                  className={cn(CHIP_CLASS, "data-[state=open]:bg-sidebar-accent")}
                >
                  <Icon
                    name={providerUpdateRunning ? "Loading" : "Download"}
                    className={cn(
                      "size-3 text-muted-foreground",
                      providerUpdateRunning && "animate-spin",
                    )}
                  />
                  <span className="flex items-center gap-1">
                    {staleProviders.map((stale) => (
                      <ProviderMark
                        key={stale.provider}
                        providerId={stale.provider}
                        providers={providers}
                        className="size-3"
                      />
                    ))}
                  </span>
                </button>
              </PopoverTrigger>
            </TooltipTrigger>
            <TooltipContent side="top">{providerLabel}</TooltipContent>
          </Tooltip>
          <PopoverContent
            side="top"
            align="start"
            sideOffset={6}
            mobileTitle="Provider updates"
            aria-label="Provider updates"
            className="w-72 p-0"
            onCloseAutoFocus={returnFocusForKeyboardOnly}
          >
            <p className="px-3 pt-3 pb-1 text-sm font-medium">
              Provider updates
            </p>
            <ul className="px-1 pb-1">
              {entries.map((entry) => {
                const { issue } = entry;
                const jobKey = providerCliJobKey(entry.hostId, issue.provider);
                const failed = issue.status.autoUpdateState === "failed" ||
                  failuresByJobKey.get(jobKey)?.issueFingerprint ===
                  issue.fingerprint;
                return (
                  <li
                    key={jobKey}
                    data-testid="sidebar-provider-update-row"
                    className="flex items-center gap-2.5 rounded-md px-2 py-2"
                  >
                    <ProviderMark
                      providerId={issue.provider}
                      providers={providers}
                      className="size-4"
                    />
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate text-sm">
                        {issue.status.displayName}
                        {showHostNames ? (
                          <span className="text-muted-foreground">
                            {" "}
                            · {entry.hostName}
                          </span>
                        ) : null}
                      </span>
                      <span className="truncate text-2xs text-muted-foreground">
                        {isBroken(issue) ? "Install is broken" : issue.status.currentVersion ?? "unknown"}
                        {isBroken(issue) || issue.status.latestVersion === null ? null : (
                          <>
                            <span className="px-1">→</span>
                            <span className="font-semibold text-version-upgrade">
                              {issue.status.latestVersion}
                            </span>
                          </>
                        )}
                      </span>
                    </span>
                    {isBusy(entry) ? (
                      <Icon
                        name="Loading"
                        aria-label={`Updating ${issue.status.displayName}`}
                        className="size-4 animate-spin text-muted-foreground"
                      />
                    ) : hasProviderCliAction(issue) ? (
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-6 px-2 text-xs"
                        onClick={() => updateEntry(entry)}
                      >
                        {failed ? "Retry" : isBroken(issue) ? "Reinstall" : issue.action.label}
                      </Button>
                    ) : (
                      <span className="text-2xs text-muted-foreground">
                        Update manually
                      </span>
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
              {idleActionable.length > 1 ? (
                <Button
                  size="sm"
                  className="h-7 px-2.5 text-xs"
                  onClick={() => idleActionable.forEach(updateEntry)}
                >
                  Update all
                </Button>
              ) : null}
            </div>
          </PopoverContent>
        </Popover>
      ) : null}
    </SidebarMenuItem>
  );
}
