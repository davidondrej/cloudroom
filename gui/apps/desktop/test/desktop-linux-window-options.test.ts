import { describe, expect, it, vi } from "vitest";
vi.mock("electron", () => ({ app: {} }));
import { detectDesktopGraphicsEnv } from "../src/desktop-crash-report.js";
import {
  hasLinuxWindowArgument,
  LINUX_FRAMELESS_WINDOW_ARGUMENT,
  LINUX_TRANSPARENT_WINDOW_ARGUMENT,
} from "../src/desktop-linux-window-options.js";

describe.each([
  {
    argument: LINUX_FRAMELESS_WINDOW_ARGUMENT,
    otherArgument: LINUX_TRANSPARENT_WINDOW_ARGUMENT,
  },
  {
    argument: LINUX_TRANSPARENT_WINDOW_ARGUMENT,
    otherArgument: LINUX_FRAMELESS_WINDOW_ARGUMENT,
  },
])("desktop Linux window option $argument", ({ argument, otherArgument }) => {
  it("enables the option on Linux when requested", () => {
    expect(
      hasLinuxWindowArgument({
        argument,
        argv: ["bb-nightly", argument],
        platform: "linux",
      }),
    ).toBe(true);
  });

  it("keeps the option off on Linux unless its own argument is passed", () => {
    expect(
      hasLinuxWindowArgument({
        argument,
        argv: ["bb-nightly", otherArgument],
        platform: "linux",
      }),
    ).toBe(false);
  });

  it("ignores the Linux-only option on macOS and Windows", () => {
    for (const platform of ["darwin", "win32"] as const) {
      expect(
        hasLinuxWindowArgument({
          argument,
          argv: ["bb", argument],
          platform,
        }),
      ).toBe(false);
    }
  });
});

describe("detectDesktopGraphicsEnv", () => {
  it("detects hardware vs software compositing and Linux display server only on Linux", () => {
    expect(
      detectDesktopGraphicsEnv(
        { gpu_compositing: "enabled" },
        "linux",
        { XDG_SESSION_TYPE: "wayland" },
      ),
    ).toEqual({ gpuMode: "hardware", displayServer: "wayland" });
    expect(
      detectDesktopGraphicsEnv(
        { gpu_compositing: "disabled_software" },
        "linux",
        { DISPLAY: ":0" },
      ),
    ).toEqual({ gpuMode: "software", displayServer: "x11" });
    expect(
      detectDesktopGraphicsEnv(
        { gpu_compositing: "enabled_force" },
        "win32",
        { XDG_SESSION_TYPE: "wayland" },
      ),
    ).toEqual({ gpuMode: "hardware" });
  });
});
