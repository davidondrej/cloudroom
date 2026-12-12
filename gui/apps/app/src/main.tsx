import { StrictMode, useEffect, useLayoutEffect } from "react";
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
import { installCloudServer } from "./cloud/cloud-server";
import { viewingOtherMac } from "./cloud/mac-connection";
import { keepOtherMacOnScreen } from "./cloud/other-mac";
import {
  AppErrorBoundary,
  reloadForMissingCode,
} from "./components/AppErrorBoundary";
import { AppToaster } from "./components/AppToaster";
import { HumanClickRequests } from "./components/plugin/HumanClickRequests";
import { isFirefoxAndroid } from "./components/layout/useMobileVisualViewportHeight";
import { appToast } from "./components/ui/app-toast";
import { useCloudroomAccount } from "./hooks/queries/cloudroom-queries";
import { useThisComputer } from "./hooks/useHostDaemon";
import { sdk } from "./lib/sdk";
import { registerProviderCliInstallQueryClient } from "./components/provider-cli/provider-cli-install-store";
import { initializeCloudIconStyle } from "./hooks/useCloudIconStyle";
import { initializeCorners } from "./hooks/useCorners";
import {
  getSlowBackgroundAnimations,
  subscribeSlowBackgroundAnimations,
} from "./hooks/useSlowBackgroundAnimations";
import { initializePreferredTheme } from "./hooks/useTheme";
import { initializeFavicon } from "./lib/favicon-color-preference";
import { installForeignDomMutationGuard } from "./lib/foreign-dom-mutation-guard";
import { installAppQueryClientBrowserEvents } from "./lib/query-client";
import { appQueryClient } from "./lib/app-query-client";
import { getRoomDesktopInfo } from "./lib/room-desktop";
import { applyCachedAppThemeCss } from "./lib/themes";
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
installPerfMonitor({
  getQueryCount: () => appQueryClient.getQueryCache().getAll().length,
});
installNewThreadKeyboardPrimer();
installTimeInApp();

Error.stackTraceLimit = 50;

window.addEventListener("vite:preloadError", reloadForMissingCode);

document.documentElement.toggleAttribute(
  "data-firefox-android",
  isFirefoxAndroid(navigator),
);

// Throttle/pause unfocused animations only when the user opts in (ADR 20261128-224732)
// and both Electron and the page say the window is unfocused. Either signal alone can
// be wrong: the page loses focus to the in-app browser view, and Electron's state can
// disagree with the page.
const desktopApi = getRoomDesktopInfo();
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
            {macIsOff() ? (
              <CloudModeNotice />
            ) : (
              // Only the desktop app on this computer can answer, so a phone or another Mac never asks.
              !isPhoneRelay() &&
              !viewingOtherMac() && (
                <>
                  <HumanClickRequests />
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

if (viewingOtherMac()) {
  // The desktop app showing another Mac stays on it through a drop. It never reloads into Cloud threads like a phone.
  keepOfflineCopy();
  keepOtherMacOnScreen();
  render();
} else if (isPhoneRelay()) {
  document.documentElement.dataset.cloudroomPhone = "true";
  if (edgeFallbackOffline()) {
    bootStep("offline");
    installCloudServer();
    registerPhoneWorker();
    render();
  } else {
    bootStep("connect");
    void macOffline().then((offline) => {
      bootStep(offline ? "offline" : "open");
      if (offline) {
        installCloudServer();
        registerPhoneWorker();
      } else {
        keepOfflineCopy();
        reloadWhenMacGoesOffline();
      }
      render();
    });
  }
} else {
  render();
}
