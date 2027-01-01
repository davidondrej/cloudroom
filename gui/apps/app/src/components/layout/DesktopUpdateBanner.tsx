import { useEffect, useState } from "react";
import { isBusyThread } from "@cloudroom/client-core";
import type { ThreadListEntry } from "@cloudroom/domain";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { PROMPT_STACK_ON_INPUT_CLASS, PromptStackCard } from "@/components/promptbox/banner/PromptStackCard";
import { RoomLogo } from "@/components/ui/cloudroom-logo";
import {
  DESKTOP_DOWNLOAD_URL,
  useDesktopUpdateInfo,
} from "@/hooks/useDesktopUpdateInfo";
import { useHostDesktopUpdate } from "@/hooks/queries/cloudroom-queries";
import { useSidebarNavigationThreadSelection } from "@/hooks/queries/sidebar-navigation-query";
import { getRoomDesktopInfo } from "@/lib/room-desktop";
import { rawStringLocalStorage } from "@/lib/settings/storage";
import { useCard } from "@/lib/popups";
import { observeSharedResize } from "@/lib/shell/resize-observer";
import { localHostStatusAtom } from "@/lib/settings/system-config";
import { openUrlInExternalBrowser } from "@/lib/links/open-url";
import { useAsyncAtomValue } from "@/lib/settings/async-atom";

const DISMISSED_VERSION_KEY = "cloudroom.update-banner.dismissed-version";
const DISMISSED_AT_KEY = "cloudroom.update-banner.dismissed-at";
const REMIND_AFTER_MS = 8 * 60 * 60 * 1000;
const BEHIND_SINCE_KEY = "cloudroom.update-card.behind-since";
const LATER_UNTIL_KEY = "cloudroom.update-card.later-until";
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const HEIGHT_VAR = "--room-update-banner-height";
const GIT_FOR_WINDOWS_URL = "https://git-scm.com/downloads/win";

// App-wide banners fade in from the floating sidebar card instead of butting against it (`.app-banner` in theme.css).
export const BANNER_CLASS = "app-banner";

// Window-pinned controls (e.g. the home right-panel toggle) read this to sit below the banners.
const shownBanners = new Set<HTMLDivElement>();
function bannersHeight() {
  return [...shownBanners].reduce((sum, banner) => sum + banner.offsetHeight, 0);
}
function publishBannersHeight(height = bannersHeight()) {
  const style = document.documentElement.style;
  if (shownBanners.size) style.setProperty(HEIGHT_VAR, `${height}px`);
  else style.removeProperty(HEIGHT_VAR);
}

export function publishBannerHeight(element: HTMLDivElement | null) {
  if (!element) return;
  shownBanners.add(element);
  publishBannersHeight();
  // The renewal notice wraps in narrow windows and shrinks when payment succeeds.
  const stop = typeof ResizeObserver === "undefined" ? undefined
    : observeSharedResize(element, { read: bannersHeight, write: publishBannersHeight });
  return () => {
    stop?.();
    shownBanners.delete(element);
    publishBannersHeight();
  };
}

const selectAnyThreadBusy = (threads: ThreadListEntry[]) =>
  threads.some(isBusyThread);

function readDismissal() {
  return {
    version: rawStringLocalStorage.getItem(DISMISSED_VERSION_KEY, ""),
    at: Number(rawStringLocalStorage.getItem(DISMISSED_AT_KEY, "0")),
  };
}

// A closed banner returns after REMIND_AFTER_MS once no agent is working; the minute poll survives Mac sleep.
function useDismissal(version: string | null | undefined) {
  const [dismissal, setDismissal] = useState(readDismissal);
  const [now, setNow] = useState(Date.now);
  const agentsIdle =
    useSidebarNavigationThreadSelection(selectAnyThreadBusy).data === false;
  const hidden = Boolean(version) && version === dismissal.version;
  const remindDue = hidden && now >= dismissal.at + REMIND_AFTER_MS;

  useEffect(() => {
    if (!hidden || remindDue) return;
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [hidden, remindDue]);

  useEffect(() => {
    if (!remindDue || !agentsIdle) return;
    rawStringLocalStorage.removeItem(DISMISSED_VERSION_KEY);
    rawStringLocalStorage.removeItem(DISMISSED_AT_KEY);
    setDismissal({ version: "", at: 0 });
  }, [remindDue, agentsIdle]);

  const dismiss = (dismissedVersion: string) => {
    const at = Date.now();
    rawStringLocalStorage.setItem(DISMISSED_VERSION_KEY, dismissedVersion);
    rawStringLocalStorage.setItem(DISMISSED_AT_KEY, String(at));
    setDismissal({ version: dismissedVersion, at });
    setNow(at);
  };
  return { hidden, dismiss };
}

export function GitForWindowsBanner({ pinned = true }: { pinned?: boolean }) {
  const status = useAsyncAtomValue(localHostStatusAtom, null);
  if (!status?.gitMissing) return null;
  return (
    <div
      ref={pinned ? publishBannerHeight : undefined}
      role="alert"
      data-testid="git-for-windows-banner"
      className={cn(
        "flex shrink-0 items-center gap-3 px-4 py-2 text-sm",
        pinned
          ? `${BANNER_CLASS} [--banner-color:var(--destructive)]`
          : "border-b border-destructive/30 bg-destructive/10",
      )}
    >
      <Icon name="AlertTriangle" className="size-4 shrink-0 text-destructive-text" />
      <span className="min-w-0 flex-1 truncate">
        <strong>Cloudroom needs Git for Windows.</strong> Install it, then
        restart Cloudroom.
      </span>
      <Button size="sm" onClick={() => openUrlInExternalBrowser(GIT_FOR_WINDOWS_URL)}>
        Download Git
      </Button>
    </div>
  );
}

// "<installed version>@<ms>": when this app first saw an update it hasn't installed yet.
function readBehindSince(installed: string | undefined): number | null {
  const [savedFor, at] = rawStringLocalStorage.getItem(BEHIND_SINCE_KEY, "").split("@");
  return installed && savedFor === installed && Number(at) > 0 ? Number(at) : null;
}

// Shared by the top banner and the card above the chat input.
function useDesktopUpdate() {
  const { desktopApi, desktopInfo } = useDesktopUpdateInfo();
  const host = useHostDesktopUpdate(desktopApi === null);
  const [clicked, setRestarting] = useState(false);
  const restarting = clicked || host?.restarting === true;
  // One key for the updater's "139.0.0" and the website's or other windows' "v139", so a dismissal sticks.
  const version = (
    host?.version ??
    desktopInfo?.pendingVersion ??
    desktopInfo?.latestVersion
  )?.replace(/^(\d+)\.0\.0$/u, "v$1");
  const ready =
    host !== null ||
    (desktopInfo?.updateDownloaded === true && desktopApi !== null);
  const cannotSelfUpdate =
    desktopInfo?.autoUpdateEnabled !== true ||
    desktopInfo.downloadState === "failed";
  // The last Restart to update left the old version: say so, and offer the website too.
  const failed = desktopInfo?.installFailed === true;
  const offered = !(
    (host === null && !desktopInfo?.updateAvailable) ||
    !version ||
    (!ready && !cannotSelfUpdate && !failed)
  );
  const installed = desktopInfo?.version;

  useEffect(() => {
    if (offered && installed && readBehindSince(installed) === null) {
      rawStringLocalStorage.setItem(BEHIND_SINCE_KEY, `${installed}@${Date.now()}`);
    }
  }, [offered, installed]);

  // A failed download (e.g. Wi-Fi still off after sleep) retries in-app; the website is only for apps that can't self-update.
  const download = () => {
    if (
      !failed &&
      desktopInfo?.autoUpdateEnabled === true &&
      desktopApi !== null
    ) {
      void desktopApi.checkForUpdates().catch(() => undefined);
      return;
    }
    openUrlInExternalBrowser(DESKTOP_DOWNLOAD_URL);
  };
  const restart = () => {
    if (host !== null) {
      host.restart();
      return;
    }
    setRestarting(true);
    void desktopApi
      ?.installUpdate()
      .catch(() => undefined)
      .finally(() => setRestarting(false));
  };
  return { desktopInfo, version, ready, failed, offered, restarting, restart, download };
}

// App-wide notice: Restart once the in-app update is ready; the website link only when the app can't update itself.
export function DesktopUpdateBanner() {
  const { desktopInfo, version, ready, failed, offered, restarting, restart, download } =
    useDesktopUpdate();
  const dismissal = useDismissal(version);
  // The app retries a failed download by itself. This bar would look like a finished one, then vanish on the retry.
  const retrying = !ready && !failed && desktopInfo?.downloadState === "failed";
  if (!offered || !version || dismissal.hidden || retrying) return null;
  const dismiss = () => dismissal.dismiss(version);

  return (
    <div
      ref={publishBannerHeight}
      role="status"
      data-testid="desktop-update-banner"
      className={cn(
        "relative flex h-9 shrink-0 items-center justify-center gap-3 px-11 text-sm",
        BANNER_CLASS,
      )}
    >
      <span
        aria-hidden
        className="size-1.5 shrink-0 rounded-full bg-primary shadow-[0_0_0_3px_color-mix(in_oklab,var(--primary)_18%,transparent)]"
      />
      <span className="min-w-0 truncate">
        <strong className="font-semibold text-foreground">
          {failed
            ? "Update didn't install"
            : ready
              ? "Update ready"
              : `Cloudroom ${version} is available`}
        </strong>
        <span>
          {" · "}
          {failed
            ? ready
              ? "Restart to try again, or download it."
              : "Download it from the website."
            : ready
              ? desktopInfo?.installNeedsPassword
                ? "Enter your Mac password once, then updates install by themselves."
                : "Running agents resume automatically."
              : desktopInfo?.installNeedsMove
                ? "Move Cloudroom to Applications, then reopen it there."
                : `You have ${desktopInfo?.version}.`}
        </span>
      </span>
      {ready ? (
        <Button
          size="sm"
          className="h-6 px-2.5 font-semibold"
          disabled={restarting}
          onClick={restart}
        >
          {!restarting
            ? "Restart to update"
            : desktopInfo?.installNeedsPassword
              ? "Waiting for password…"
              : "Restarting…"}
        </Button>
      ) : null}
      {!ready || failed ? (
        <Button
          size="sm"
          className="h-6 px-2.5 font-semibold"
          variant={ready ? "outline" : "default"}
          onClick={download}
        >
          Download
        </Button>
      ) : null}
      <Button
        size="icon"
        variant="ghost"
        aria-label="Dismiss update notice"
        className="absolute right-2 size-6 text-muted-foreground hover:text-foreground [&_[data-icon-root]]:size-3.5"
        onClick={dismiss}
      >
        <Icon name="X" />
      </Button>
    </div>
  );
}

// Above the chat input once this app has skipped updates for 3+ days, and only while no agent works (ADR 20261107-213711).
export function DesktopUpdateCard({ attached }: { attached: boolean }) {
  const update = useDesktopUpdate();
  const agentsIdle =
    useSidebarNavigationThreadSelection(selectAnyThreadBusy).data === false;
  const [now, setNow] = useState(Date.now);
  const [laterUntil, setLaterUntil] = useState(() =>
    Number(rawStringLocalStorage.getItem(LATER_UNTIL_KEY, "0")),
  );
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), HOUR_MS);
    return () => clearInterval(timer);
  }, []);
  const since = readBehindSince(update.desktopInfo?.version);
  const days = since === null ? 0 : Math.floor((now - since) / DAY_MS);
  const wants = update.offered && agentsIdle && days >= 3 && now >= laterUntil;
  const first = useCard("update", wants ? true : update.desktopInfo === null && getRoomDesktopInfo() !== null ? null : false);
  if (!first) return null;

  const later = () => {
    const until = Date.now() + (days >= 7 ? 4 * HOUR_MS : DAY_MS);
    rawStringLocalStorage.setItem(LATER_UNTIL_KEY, String(until));
    setLaterUntil(until);
  };
  return (
    <PromptStackCard
      ariaLabel="Update Cloudroom"
      className={cn(
        "mx-3 overflow-hidden rounded-xl border-border bg-[color-mix(in_oklab,var(--primary)_10%,var(--surface-raised-solid))] sm:mx-4",
        attached && PROMPT_STACK_ON_INPUT_CLASS,
      )}
    >
      <div
        data-testid="desktop-update-card"
        className="flex min-h-9 items-center gap-2 px-3 py-1.5 text-xs"
      >
        <RoomLogo className="size-4.5 shrink-0 rounded-[4px]" />
        <span className="min-w-0 flex-1 truncate">
          <span className="font-semibold text-foreground">
            Your version is {days} days behind.
          </span>{" "}
          <span className="text-muted-foreground">Agents keep running.</span>
        </span>
        <button
          type="button"
          className="shrink-0 cursor-pointer rounded-md px-2 py-0.5 font-medium text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground"
          onClick={later}
        >
          Later
        </button>
        <button
          type="button"
          disabled={update.restarting}
          className="shrink-0 cursor-pointer rounded-md bg-primary px-2.5 py-0.5 font-semibold text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
          onClick={update.ready ? update.restart : update.download}
        >
          {update.restarting ? "Restarting…" : "Update now"}
        </button>
      </div>
    </PromptStackCard>
  );
}
