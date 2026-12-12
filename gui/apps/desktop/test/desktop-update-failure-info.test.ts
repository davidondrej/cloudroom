import { describe, expect, it } from "vitest";
import type { RoomDesktopInfo } from "@cloudroom/desktop-contract";
import { mergeDesktopUpdateInfo } from "../src/desktop-update-info.js";

function info(overrides: Partial<RoomDesktopInfo> = {}): RoomDesktopInfo {
  return {
    lastCheckedAt: "2026-07-19T00:00:00.000Z",
    latestVersion: "0.0.32",
    pendingVersion: null,
    platform: "macos",
    updateAvailable: true,
    updateDownloaded: false,
    version: "0.0.31",
    ...overrides,
  };
}

describe("mergeDesktopUpdateInfo installFailureReason", () => {
  it("passes Squirrel.Mac's reason into the update info", () => {
    const merged = mergeDesktopUpdateInfo({
      autoInfo: info({
        installFailed: true,
        installFailureReason:
          'Error Domain=NSPOSIXErrorDomain Code=66 "Directory not empty"',
      }),
      feedInfo: info(),
    });

    expect(merged).toMatchObject({
      installFailed: true,
      installFailureReason:
        'Error Domain=NSPOSIXErrorDomain Code=66 "Directory not empty"',
    });
  });

  it("leaves the field absent on a normal update", () => {
    const merged = mergeDesktopUpdateInfo({
      autoInfo: info(),
      feedInfo: info(),
    });

    expect(merged).not.toHaveProperty("installFailureReason");
  });
});
