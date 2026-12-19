import {
  APP_SURFACE_HEADER_NAME,
  NATIVE_APP_SURFACE_HEADER_NAME,
} from "@cloudroom/config/app-surface";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRoomDesktopApi } from "@/test/room-desktop-test-utils";
import { appSurfaceRequestInit, getAppSurface } from "./app-surface";

const desktopInfo = {
  lastCheckedAt: null,
  latestVersion: null,
  pendingVersion: null,
  platform: "macos",
  updateAvailable: false,
  updateDownloaded: false,
  version: "0.0.0-test",
} as const;

describe("app surface request metadata", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("defaults browser requests to the web app surface", () => {
    const init = appSurfaceRequestInit({
      headers: { "x-existing": "kept" },
    });

    const headers = new Headers(init.headers);
    expect(getAppSurface()).toBe("web");
    expect(headers.get(APP_SURFACE_HEADER_NAME)).toBe("web");
    expect(headers.get("x-existing")).toBe("kept");
  });

  it("marks Electron preload requests as desktop", () => {
    vi.stubGlobal("window", {
      roomDesktop: createRoomDesktopApi(desktopInfo),
    });

    const init = appSurfaceRequestInit();

    expect(getAppSurface()).toBe("desktop");
    expect(new Headers(init.headers).get(APP_SURFACE_HEADER_NAME)).toBe(
      "desktop",
    );
  });

  it("marks the native app by its bridge, and keeps mobile in the old header", () => {
    vi.stubGlobal("window", { cloudroomNative: { platform: "ios" } });

    const headers = new Headers(appSurfaceRequestInit().headers);

    expect(getAppSurface()).toBe("ios_app");
    expect(headers.get(APP_SURFACE_HEADER_NAME)).toBe("mobile");
    expect(headers.get(NATIVE_APP_SURFACE_HEADER_NAME)).toBe("ios_app");

    vi.stubGlobal("window", { cloudroomNative: { platform: "android" } });
    expect(getAppSurface()).toBe("android_app");
  });

  it("marks the native app by its user agent tag when the bridge is missing", () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", {
      userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Mobile CloudroomApp/1.0.0",
    });
    expect(getAppSurface()).toBe("android_app");

    vi.stubGlobal("navigator", {
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 CloudroomApp/1.0.0",
    });
    expect(getAppSurface()).toBe("ios_app");
  });

  it("keeps a phone browser without the native tag as mobile", () => {
    vi.stubGlobal("window", { matchMedia: () => ({ matches: true }) });
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (iPhone) Mobile Safari/604.1" });

    const headers = new Headers(appSurfaceRequestInit().headers);

    expect(getAppSurface()).toBe("mobile");
    expect(headers.get(NATIVE_APP_SURFACE_HEADER_NAME)).toBeNull();
  });
});
