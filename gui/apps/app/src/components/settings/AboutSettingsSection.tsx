import { useState, useSyncExternalStore } from "react";
import { Link } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { appToast } from "@/components/ui/app-toast";
import { RoomLogo } from "@/components/ui/cloudroom-logo";
import { FixPrompt } from "@/components/ui/fix-prompt";
import {
  SettingsRow,
  SettingsRowList,
  SettingsSection,
} from "@/components/ui/settings-section";
import { useHostDesktopUpdate } from "@/hooks/queries/cloudroom-queries";
import { useSystemVersion } from "@/hooks/queries/system-queries";
import {
  DESKTOP_DOWNLOAD_URL,
  useDesktopUpdateInfo,
} from "@/hooks/useDesktopUpdateInfo";
import { copyToClipboardWithToast } from "@/lib/composer/clipboard";
import { appUpdateFixPrompt } from "@/lib/fix-prompts";
import { openUrlInExternalBrowser } from "@/lib/links/open-url";
import {
  checkErrorDescription,
  getAppUpdateCheckSnapshot,
  runAppUpdateCheck,
  subscribeAppUpdateCheck,
} from "./app-update-check-store";
import { getSettingsSectionRoutePath } from "./settings-sections";

type AboutLink =
  | { label: string; href: string }
  | { label: string; to: string };

const ABOUT_LINKS: readonly AboutLink[] = [
  { label: "cloudroom.dev", href: "https://www.cloudroom.dev" },
  { label: "Changelog", to: getSettingsSectionRoutePath("changelog") },
  { label: "GitHub", href: "https://github.com/davidondrej/cloudroom" },
  { label: "Built on BB", href: "https://github.com/get-bb/bb" },
];

function shortVersion(version: string): string {
  return /^v?\d+(?:\.\d+)*/.exec(version)?.[0] ?? version;
}

export function AboutSettingsSection() {
  const queryClient = useQueryClient();
  const { desktopApi, desktopInfo, isDesktop } = useDesktopUpdateInfo();
  const systemVersion = useSystemVersion().data;
  const hostUpdate = useHostDesktopUpdate(!isDesktop);
  const isChecking = useSyncExternalStore(
    subscribeAppUpdateCheck,
    getAppUpdateCheckSnapshot,
  );
  const [isRelaunching, setIsRelaunching] = useState(false);

  const currentVersion =
    desktopInfo?.version ??
    systemVersion?.desktopVersion ??
    systemVersion?.currentVersion ??
    null;
  const pendingVersion =
    desktopInfo?.updateAvailable
      ? (desktopInfo.pendingVersion ?? desktopInfo.latestVersion)
      : hostUpdate !== null
        ? hostUpdate.version
        : !isDesktop && systemVersion?.updateAvailable
          ? systemVersion.latestVersion
          : null;
  const shownCurrent = currentVersion ? shortVersion(currentVersion) : null;
  const shownNext = pendingVersion ? shortVersion(pendingVersion) : null;
  const showUpgrade = shownNext !== null && shownNext !== shownCurrent;

  const canRelaunchDesktop =
    desktopInfo?.updateDownloaded === true && desktopApi !== null;
  const isDownloading = desktopInfo?.downloadState === "downloading";
  const downloadFailed = desktopInfo?.downloadState === "failed";
  const showFixPrompt =
    desktopInfo !== null &&
    (downloadFailed ||
      (desktopInfo.updateAvailable && !desktopInfo.updateDownloaded && !isDownloading));

  function handleRelaunch(): void {
    if (hostUpdate !== null) {
      hostUpdate.restart();
      return;
    }
    if (desktopApi === null) return;
    setIsRelaunching(true);
    void desktopApi
      .installUpdate()
      .catch((error) => {
        appToast.error("Relaunch failed", {
          description: checkErrorDescription(error),
        });
      })
      .finally(() => setIsRelaunching(false));
  }

  function handleCheckForUpdates(): void {
    runAppUpdateCheck({ desktopApi, queryClient, notifyResult: true });
  }

  return (
    <SettingsSection title="About">
      <SettingsRowList>
        <SettingsRow className="flex-wrap justify-between gap-2">
          <span className="flex min-w-0 items-center gap-2.5">
            <RoomLogo className="size-4 shrink-0" aria-hidden />
            <span className="font-medium text-foreground">Cloudroom</span>
            {shownCurrent !== null ? (
              <span
                title={
                  showUpgrade && currentVersion && pendingVersion
                    ? `${currentVersion} → ${pendingVersion}`
                    : (currentVersion ?? undefined)
                }
                className="text-xs text-muted-foreground"
              >
                {shownCurrent}
                {showUpgrade ? (
                  <>
                    <span className="px-1">→</span>
                    <span className="font-semibold text-version-upgrade">
                      {shownNext}
                    </span>
                  </>
                ) : null}
              </span>
            ) : null}
            {downloadFailed ? (
              <span className="text-xs font-medium text-destructive">
                Download failed
              </span>
            ) : null}
          </span>

          <span className="flex shrink-0 items-center gap-2">
            {canRelaunchDesktop || hostUpdate !== null ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 gap-1.5 px-2.5 text-xs"
                disabled={isRelaunching || hostUpdate?.restarting === true}
                onClick={handleRelaunch}
              >
                {isRelaunching || hostUpdate?.restarting === true ? (
                  <Icon aria-hidden name="Loading" className="size-3 animate-spin" />
                ) : (
                  <RoomLogo className="size-3" aria-hidden />
                )}
                Relaunch
              </Button>
            ) : isDownloading ? (
              <span
                role="status"
                className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"
              >
                <Icon aria-hidden name="Loading" className="size-3.5 animate-spin" />
                Downloading…
              </span>
            ) : downloadFailed ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 gap-1.5 px-2.5 text-xs"
                disabled={isChecking}
                onClick={handleCheckForUpdates}
              >
                <Icon aria-hidden name="RotateCcw" className="size-3" />
                Retry
              </Button>
            ) : desktopInfo?.updateAvailable ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 gap-1.5 px-2.5 text-xs"
                onClick={() => openUrlInExternalBrowser(DESKTOP_DOWNLOAD_URL)}
              >
                <Icon aria-hidden name="Download" className="size-3" />
                Download
              </Button>
            ) : !isDesktop && systemVersion?.updateAvailable ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 gap-1.5 px-2.5 text-xs"
                onClick={() => {
                  void copyToClipboardWithToast(systemVersion.upgradeCommand, {
                    successMessage: "Upgrade command copied",
                    errorMessage: "Couldn't copy upgrade command",
                  });
                }}
              >
                <Icon aria-hidden name="Copy" className="size-3" />
                Copy command
              </Button>
            ) : (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 gap-1.5 px-2.5 text-xs"
                disabled={isChecking}
                onClick={handleCheckForUpdates}
              >
                {isChecking ? (
                  <Icon aria-hidden name="Loading" className="size-3 animate-spin" />
                ) : null}
                {isChecking ? "Checking…" : "Check for updates"}
              </Button>
            )}
          </span>
        </SettingsRow>

        {showFixPrompt ? (
          <div className="py-2">
            <FixPrompt
              prompt={appUpdateFixPrompt(
                desktopInfo.version,
                desktopInfo.pendingVersion ?? desktopInfo.latestVersion,
              )}
            />
          </div>
        ) : null}

        <SettingsRow className="flex-wrap gap-x-2 gap-y-1 text-xs text-muted-foreground">
          {ABOUT_LINKS.map((link, index) => (
            <span key={link.label} className="inline-flex items-center gap-2">
              {index > 0 ? <span aria-hidden>·</span> : null}
              {"to" in link ? (
                <Link
                  to={link.to}
                  className="rounded-sm hover:text-foreground hover:underline hover:underline-offset-2 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  {link.label}
                </Link>
              ) : (
                <a
                  href={link.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="rounded-sm hover:text-foreground hover:underline hover:underline-offset-2 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  onClick={(event) => {
                    event.preventDefault();
                    openUrlInExternalBrowser(link.href);
                  }}
                >
                  {link.label}
                </a>
              )}
            </span>
          ))}
        </SettingsRow>
      </SettingsRowList>
    </SettingsSection>
  );
}
