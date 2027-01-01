import { describe, expect, it } from "vitest";
import type { RoomDesktopInfo } from "@cloudroom/desktop-contract";
import { createRoomDesktopApi } from "@/test/room-desktop-test-utils";
import {
  CHROME_ROW_HEIGHT_CLASS,
  MACOS_COLLAPSED_TOP_LEFT_RESERVE_CLASS,
  MACOS_SIDEBAR_MIN_WIDTH,
  shouldReserveMacosTrafficLights,
} from "./room-desktop";

const desktopInfo: RoomDesktopInfo = {
  lastCheckedAt: null,
  latestVersion: null,
  pendingVersion: null,
  platform: "macos",
  updateAvailable: false,
  updateDownloaded: false,
  version: "0.0.0-test",
};

describe("desktop chrome geometry", () => {
  it("sizes chrome rows from the shared token, zoom-locked in their own scope", () => {
    expect(CHROME_ROW_HEIGHT_CLASS).toBe(
      "room-zoom h-[calc(var(--room-app-chrome-row-height)/var(--room-desktop-zoom,1))]",
    );
  });

  it("reserves macOS traffic-light space only when lights are visible", () => {
    const desktopApi = createRoomDesktopApi(desktopInfo);

    expect(
      shouldReserveMacosTrafficLights({
        desktopInfo: desktopApi,
        windowState: { isFullScreen: false },
      }),
    ).toBe(true);
    expect(
      shouldReserveMacosTrafficLights({
        desktopInfo: desktopApi,
        windowState: { isFullScreen: true },
      }),
    ).toBe(false);
    expect(
      shouldReserveMacosTrafficLights({
        desktopInfo: null,
        windowState: { isFullScreen: false },
      }),
    ).toBe(false);
  });

  it("clears the same window-controls width for the title and the sidebar", () => {
    const controlsWidth = (value: string): number => {
      const match =
        /calc\(\(?(\d+)px(?:\+var\(--room-back-chip-w,0px\)\))? ?\/ ?var\(--room-desktop-zoom, ?1\)/.exec(
          value,
        );
      if (match === null) {
        throw new Error(`no zoom-locked width in "${value}"`);
      }
      return Number(match[1]);
    };

    expect(controlsWidth(MACOS_COLLAPSED_TOP_LEFT_RESERVE_CLASS)).toBe(
      controlsWidth(MACOS_SIDEBAR_MIN_WIDTH),
    );
    expect(MACOS_COLLAPSED_TOP_LEFT_RESERVE_CLASS).toContain("-1rem)");
  });
});
