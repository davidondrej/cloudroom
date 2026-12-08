import os from "node:os";
import { describe, expect, it } from "vitest";
import { fillAccountHome, resolveHostPlatform } from "./host-platform.js";

describe("resolveHostPlatform", () => {
  it("reports each supported operating system", () => {
    expect(resolveHostPlatform("darwin", {})).toBe("darwin");
    expect(resolveHostPlatform("linux", {})).toBe("linux");
    expect(resolveHostPlatform("win32", {})).toBe("win32");
  });

  it("reports WSL for Linux inside Windows Subsystem for Linux", () => {
    expect(resolveHostPlatform("linux", { WSL_DISTRO_NAME: "Ubuntu" })).toBe(
      "wsl",
    );
    expect(resolveHostPlatform("linux", { WSL_INTEROP: "/run/WSL/1" })).toBe(
      "wsl",
    );
  });

  it("reports unknown for other operating systems", () => {
    expect(resolveHostPlatform("freebsd", {})).toBe("unknown");
  });
});

describe("fillAccountHome", () => {
  it("fills a missing or relative HOME from passwd on POSIX only (#3834)", () => {
    const home = os.userInfo().homedir;
    const unset: NodeJS.ProcessEnv = {};
    const relative: NodeJS.ProcessEnv = { HOME: "home" };
    const kept: NodeJS.ProcessEnv = { HOME: "/custom/home" };
    const windows: NodeJS.ProcessEnv = {};
    fillAccountHome(unset, "linux");
    fillAccountHome(relative, "darwin");
    fillAccountHome(kept, "linux");
    fillAccountHome(windows, "win32");

    expect([unset.HOME, relative.HOME, kept.HOME, windows.HOME]).toEqual([
      home,
      home,
      "/custom/home",
      undefined,
    ]);
  });
});
