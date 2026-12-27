import { useEffect, type ReactNode } from "react";
import type {
  RoomDesktopApi,
  RoomDesktopBrowserApi,
  RoomDesktopBrowserState,
  RoomDesktopInfo,
} from "@cloudroom/desktop-contract";

const DESKTOP_STUB: RoomDesktopInfo = {
  lastCheckedAt: null,
  latestVersion: null,
  pendingVersion: null,
  platform: "macos",
  updateAvailable: false,
  updateDownloaded: false,
  version: "0.0.0-story",
};

const noop = () => {};
const unsub = () => noop;

function stubBrowserApi(
  state: RoomDesktopBrowserState | null,
): RoomDesktopBrowserApi {
  return {
    attach: noop,
    detach: noop,
    navigate: noop,
    goBack: noop,
    goForward: noop,
    reload: noop,
    stop: noop,
    setBounds: noop,
    setVisible: noop,
    onOpenTab: unsub,
    onState(listener) {
      let active = true;
      if (state !== null) {
        queueMicrotask(() => {
          if (active) listener(state);
        });
      }
      return () => {
        active = false;
      };
    },
  };
}

function stubDesktopApi(state: RoomDesktopBrowserState | null): RoomDesktopApi {
  return {
    ...DESKTOP_STUB,
    browser: stubBrowserApi(state),
    checkForUpdates: async () => DESKTOP_STUB,
    getInfo: async () => DESKTOP_STUB,
    installUpdate: async () => {},
    onChange: unsub,
    setTheme: noop,
    openExternalUrl: noop,
  };
}

export function WithDesktopBrowser({
  browserState = null,
  children,
}: {
  browserState?: RoomDesktopBrowserState | null;
  children: ReactNode;
}) {
  if (typeof window !== "undefined" && window.roomDesktop === undefined) {
    window.roomDesktop = stubDesktopApi(browserState);
  }
  useEffect(
    () => () => {
      if (typeof window !== "undefined") delete window.roomDesktop;
    },
    [],
  );
  return <>{children}</>;
}
