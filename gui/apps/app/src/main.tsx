import { Icon } from "@cloudroom/shared-ui/icon";
import {
  isStreamerModeOffered,
  setDetectedRecordingApp,
  setRecordingDetectSupported,
  streamerModeSetting,
  subscribeStreamerMode,
} from "@cloudroom/shared-ui/lib/streamer-mode";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { LaunchHandoff } from "@/components/LaunchHandoff";
import {
  lazy,
  StrictMode,
  useEffect,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
} from "react";
import { COMPUTER } from "@cloudroom/domain";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { AppBrowserRouter } from "./components/ui/app-route-anchor";
import { App } from "./App";
import {
  edgeFallbackOffline,
  isPhoneRelay,
  keepOfflineCopy,
  macIsOff,
  macOffline,
  registerPhoneWorker,
  reloadWhenMacGoesOffline,
} from "./cloud/cloud-mode";
import { viewingOtherMac } from "./cloud/mac-connection";
import { keepOtherMacOnScreen } from "./cloud/other-mac";
import {
  AppErrorBoundary,
  OptionalLazy,
  reloadForMissingCode,
} from "./components/AppErrorBoundary";
import { AppToaster } from "./components/AppToaster";
import { isFirefoxAndroid } from "./components/layout/useMobileVisualViewportHeight";
import { appToast } from "./components/ui/app-toast";
import { useCloudroomAccount } from "./hooks/queries/cloudroom-queries";
import { useThisComputer } from "./hooks/useHostDaemon";
import { sdk } from "@/lib/net/sdk";
import { registerProviderCliInstallQueryClient } from "./components/provider-cli/provider-cli-install-store";
import { initializeCloudIconStyle } from "./hooks/useCloudIconStyle";
import { initializeCorners } from "./hooks/useCorners";
import {
  getSlowBackgroundAnimations,
  subscribeSlowBackgroundAnimations,
} from "./hooks/useSlowBackgroundAnimations";
import { initializePreferredTheme } from "./hooks/useTheme";
import { initializeFavicon } from "@/lib/theme/favicon";
import { installForeignDomMutationGuard } from "@/lib/plugins/dom-guard";
import { installStreamerModeMask } from "./lib/streamer-mode-mask";
import { syncServerIdentityFromHealth } from "./lib/browser-local-data";
import { installAppQueryClientBrowserEvents } from "@/lib/net/query";
import { appQueryClient } from "@/lib/net/app-query";
import { getRoomDesktopInfo } from "./lib/room-desktop";
import { applyCachedAppThemeCss } from "@/lib/theme/app-theme";
import { installPerfMonitor } from "./lib/perf";
import { flushPendingPromptDraftPersists } from "./hooks/usePromptDraftStorage";
import {
  isVoiceInputBusy,
  subscribeVoiceRecordingActive,
} from "./lib/voice-recording-backup";
import { installNewThreadKeyboardPrimer } from "./lib/new-thread-keyboard-primer";
import { installTimeInApp } from "./lib/time-in-app";
import "./app.css";

installForeignDomMutationGuard();
// Before the first screen is drawn, so nothing private shows at launch.
installStreamerModeMask();
installPerfMonitor({
  getQueryCount: () => appQueryClient.getQueryCache().getAll().length,
});
installNewThreadKeyboardPrimer();
installTimeInApp();

Error.stackTraceLimit = 50;

window.addEventListener("vite:preloadError", (event) =>
  reloadForMissingCode(event.payload?.message ?? ""),
);

document.documentElement.toggleAttribute(
  "data-firefox-android",
  isFirefoxAndroid(navigator),
);

// Throttle/pause unfocused animations only when the user opts in (ADR 20261128-224732)
// and both Electron and the page say the window is unfocused. Either signal alone can
// be wrong: the page loses focus to the in-app browser view, and Electron's state can
// disagree with the page.
const desktopApi = getRoomDesktopInfo();
if (desktopApi?.setRecordingDetect) {
  setRecordingDetectSupported(true);
  desktopApi.onChange((info) => {
    setDetectedRecordingApp(
      streamerModeSetting() === "auto" && isStreamerModeOffered()
        ? (info.recordingApp ?? null)
        : null,
    );
  });
  let lastAutoDetect: boolean | null = null;
  const syncRecordingDetect = () => {
    const auto = streamerModeSetting() === "auto" && isStreamerModeOffered();
    setDetectedRecordingApp(auto ? (desktopApi.recordingApp ?? null) : null);
    if (auto !== lastAutoDetect) {
      lastAutoDetect = auto;
      desktopApi.setRecordingDetect?.(auto);
    }
  };
  subscribeStreamerMode(syncRecordingDetect);
  syncRecordingDetect();
}
subscribeVoiceRecordingActive((active) => {
  desktopApi?.setVoiceActive?.(active);
});
desktopApi?.onAutoReloadCheck?.(() => {
  if (isVoiceInputBusy()) return false;
  if (
    document.querySelector(
      '[aria-modal="true"]:not([inert]):not([inert] *):not([data-state="closed"]), [role="dialog"][data-state="open"]:not([inert]):not([inert] *)',
    ) !== null
  ) {
    return false;
  }
  flushPendingPromptDraftPersists();
  return true;
});
let nativeFocused: boolean | undefined;
const updateWindowBlurred = () => {
  document.documentElement.toggleAttribute(
    "data-window-blurred",
    getSlowBackgroundAnimations() &&
      nativeFocused === false &&
      !document.hasFocus(),
  );
};
subscribeSlowBackgroundAnimations(updateWindowBlurred);
const setNativeFocused = ({ isFocused }: { isFocused?: boolean }) => {
  nativeFocused = isFocused;
  updateWindowBlurred();
};
desktopApi?.onWindowStateChange?.(setNativeFocused);
void desktopApi?.getWindowState?.().then(setNativeFocused);
for (const type of ["focus", "blur", "pageshow"]) {
  window.addEventListener(type, updateWindowBlurred);
}
document.addEventListener("visibilitychange", updateWindowBlurred);

installAppQueryClientBrowserEvents(appQueryClient);
registerProviderCliInstallQueryClient(appQueryClient);

initializePreferredTheme();
initializeCorners();
initializeCloudIconStyle();
applyCachedAppThemeCss();
initializeFavicon();

// The phone's boot checklist lives in index.html, so it shows before this file loads.
const bootStep = (step: "connect" | "open" | "offline") =>
  (window as { __roomBoot?: (step: string) => void }).__roomBoot?.(step);

function BootDone() {
  useLayoutEffect(() => {
    document.getElementById("boot")?.remove();
    delete document.documentElement.dataset.boot;
  }, []);
  return null;
}

const root = createRoot(document.getElementById("root")!, {
  onUncaughtError: (error, errorInfo) => {
    console.error(
      "[Cloudroom] uncaught render error — the app root was torn down",
      error,
      errorInfo.componentStack,
    );
  },
});

let toldCloudMode = false;

function CloudModeNotice() {
  useEffect(() => {
    if (toldCloudMode) return;
    toldCloudMode = true;
    appToast.message(
      `Your ${COMPUTER} is offline. Showing your Cloud threads.`,
    );
  }, []);
  return null;
}

const SKILLS_OWNER_NOTICE_KEY = "cloudroom:skills-owner-notice";
const SKILLS_OWNER_TOAST_ID = "cloudroom-skills-owner";

function SkillsOwnerNotice() {
  const { data } = useCloudroomAccount();
  const here = useThisComputer();
  const accountId = data?.account?.id ?? null;
  const owner = data?.skillsOwnedBy ?? null;
  useEffect(() => {
    if (!accountId || !owner) {
      appToast.dismiss(SKILLS_OWNER_TOAST_ID);
      return;
    }
    const key = `${accountId}:${owner.id}`;
    try {
      if (localStorage.getItem(SKILLS_OWNER_NOTICE_KEY) === key) return;
      localStorage.setItem(SKILLS_OWNER_NOTICE_KEY, key);
    } catch {
      // Ignore storage access errors in restricted environments.
    }
    appToast.message(`Cloud skills are synced from ${owner.name}`, {
      id: SKILLS_OWNER_TOAST_ID,
      duration: 15_000,
      description: `Skills on ${here} won’t overwrite them.`,
      action: {
        label: `Use ${here}`,
        onClick: () => {
          void sdk.cloudroom.setCloudSkills({ claim: true }).then(
            (next) => {
              void appQueryClient.invalidateQueries({ queryKey: ["cloudroom-account"] });
              void appQueryClient.invalidateQueries({ queryKey: ["cloudroom-environment"] });
              void appQueryClient.invalidateQueries({ queryKey: ["cloudroom-cloud-skills"] });
              if (next.issue) appToast.warning(`Cloud skills switched to ${here}`, { description: next.issue });
              else appToast.success(`Cloud skills now sync from ${here}`);
            },
            (error: unknown) => {
              appToast.error("Could not switch Cloud skills", {
                description: error instanceof Error ? error.message : String(error),
              });
            },
          );
        },
      },
    });
  }, [accountId, owner, here]);
  return null;
}

const subscribeOnline = (changed: () => void) => {
  window.addEventListener("online", changed);
  window.addEventListener("offline", changed);
  return () => {
    window.removeEventListener("online", changed);
    window.removeEventListener("offline", changed);
  };
};

/** A phone with no network (Airplane mode) shows its saved copy silently; this says so until the network is back: an
 *  amber banner drops in (Doop vwxL6aQxdm, design C), then after a few seconds settles into a small pill, so the
 *  header's buttons under it work again. */
function OfflinePill() {
  const online = useSyncExternalStore(subscribeOnline, () => navigator.onLine, () => true);
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    setSettled(false);
    if (online) return;
    const timer = window.setTimeout(() => setSettled(true), 5000);
    return () => window.clearTimeout(timer);
  }, [online]);
  if (online) return null;
  // Wide windows get the small pill only. The phone banner lets taps through to the header under it, and settles on its own.
  return (
    <>
      <div role="status" className={cn("pointer-events-none fixed left-1/2 top-[calc(env(safe-area-inset-top)+50px)] z-50 flex -translate-x-1/2 items-center gap-1.5 whitespace-nowrap rounded-full border border-amber-400/40 bg-[color-mix(in_oklch,var(--color-amber-400)_16%,var(--background))] px-3 py-1 text-xs font-medium text-amber-600 dark:text-amber-300 shadow-sm duration-200 animate-in fade-in motion-reduce:animate-none", !settled && "max-md:hidden")}>
        <Icon name="WifiOff" className="size-3.5" aria-hidden />
        Offline
      </div>
      {settled ? null : (
        <div
          role="status"
          className="pointer-events-none fixed inset-x-3 top-[calc(env(safe-area-inset-top)+8px)] z-50 flex items-start gap-3 rounded-2xl border border-amber-400/40 bg-[color-mix(in_oklch,var(--color-amber-400)_16%,var(--background))] px-4 py-3 shadow-lg duration-300 animate-in fade-in slide-in-from-top-8 motion-reduce:animate-none md:hidden"
        >
          <Icon name="WifiOff" className="mt-0.5 size-5 shrink-0 text-amber-600 dark:text-amber-300" aria-hidden />
          <span className="min-w-0">
            <span className="block text-sm font-semibold text-amber-600 dark:text-amber-300">You're offline</span>
            <span className="block text-sm text-amber-700/90 dark:text-amber-200/80">Showing what you saw last. You can send again once you're back.</span>
          </span>
        </div>
      )}
    </>
  );
}

const LazyHumanClickRequests = lazy(() =>
  import("./components/plugin/HumanClickRequests").then((m) => ({
    default: m.HumanClickRequests,
  })),
);

function render() {
  root.render(
    <StrictMode>
      {/* Outside the error boundary, so a crash screen is never left under the checklist. */}
      <BootDone />
      <AppErrorBoundary>
        <QueryClientProvider client={appQueryClient}>
          <AppBrowserRouter>
            <App />
            <AppToaster />
            {isPhoneRelay() && !viewingOtherMac() && <OfflinePill />}
            <LaunchHandoff />
            {macIsOff() ? (
              <CloudModeNotice />
            ) : (
              // Only the desktop app on this computer can answer, so a phone or another Mac never asks.
              !isPhoneRelay() &&
              !viewingOtherMac() && (
                <>
                  <OptionalLazy>
                    <LazyHumanClickRequests />
                  </OptionalLazy>
                  <SkillsOwnerNotice />
                </>
              )
            )}
          </AppBrowserRouter>
        </QueryClientProvider>
      </AppErrorBoundary>
    </StrictMode>,
  );
}

function BootCrash({ error }: { error: unknown }): never {
  throw error instanceof Error ? error : new Error(String(error));
}

function renderBootError(error: unknown) {
  reloadForMissingCode(error instanceof Error ? error.message : String(error));
  root.render(
    <StrictMode>
      <BootDone />
      <AppErrorBoundary>
        <BootCrash error={error} />
      </AppErrorBoundary>
    </StrictMode>,
  );
}

async function bootCloudServer() {
  const { installCloudServer } = await import("./cloud/cloud-server");
  installCloudServer();
}

async function start() {
  if (viewingOtherMac()) {
    // The desktop app showing another Mac stays on it through a drop. It never reloads into Cloud threads like a phone.
    await syncServerIdentityFromHealth();
    keepOfflineCopy();
    keepOtherMacOnScreen();
    render();
    return;
  }

  if (isPhoneRelay()) {
    document.documentElement.dataset.cloudroomPhone = "true";
    await syncServerIdentityFromHealth();
    if (edgeFallbackOffline()) {
      bootStep("offline");
      registerPhoneWorker();
      void bootCloudServer().then(render, renderBootError);
    } else {
      bootStep("connect");
      void macOffline().then(async (offline) => {
        bootStep(offline ? "offline" : "open");
        if (offline) {
          try {
            await bootCloudServer();
          } catch (error) {
            renderBootError(error);
            return;
          }
          registerPhoneWorker();
        } else {
          keepOfflineCopy();
          reloadWhenMacGoesOffline();
        }
        render();
      });
    }
    return;
  }

  // Bind browser-local drafts/voice to this server launch before any composer reads them.
  await syncServerIdentityFromHealth();
  render();
}

void start();
