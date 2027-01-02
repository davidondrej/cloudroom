// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CompactHeaderVersionMark } from "./CloudroomVersionMark";
import { GitForWindowsBanner, publishBannerHeight } from "./DesktopUpdateBanner";

const status = vi.hoisted(() => ({ value: null as { gitMissing?: boolean } | null }));
vi.mock("@/lib/settings/async-atom", () => ({ useAsyncAtomValue: () => status.value }));
vi.mock("@/hooks/queries/system-queries", () => ({ useSystemVersion: () => ({ data: { desktopVersion: "v123" } }) }));

const HEIGHT = "--room-update-banner-height";
const banner = (height: number) => {
  const element = document.createElement("div");
  Object.defineProperty(element, "offsetHeight", { value: height });
  return element;
};

afterEach(() => {
  cleanup();
  document.documentElement.style.removeProperty(HEIGHT);
});

describe("app-wide banners", () => {
  it("keeps the compact version below banners or at the safe area when none are shown", () => {
    render(<CompactHeaderVersionMark />);
    const mark = screen.getByText("v123");
    expect(mark.classList).toContain("top-[env(safe-area-inset-top)]");
    expect(mark.classList).toContain(`mt-[var(${HEIGHT},0px)]`);
  });

  it("offsets pinned controls by every banner shown", () => {
    const stopUpdate = publishBannerHeight(banner(48));
    const stopGit = publishBannerHeight(banner(40));
    expect(document.documentElement.style.getPropertyValue(HEIGHT)).toBe("88px");
    stopUpdate?.();
    expect(document.documentElement.style.getPropertyValue(HEIGHT)).toBe("40px");
    stopGit?.();
    expect(document.documentElement.style.getPropertyValue(HEIGHT)).toBe("");
  });

  it("asks for Git for Windows only while it is missing", () => {
    status.value = { gitMissing: true };
    render(<GitForWindowsBanner pinned={false} />);
    expect(screen.getByRole("alert").textContent).toContain("Cloudroom needs Git for Windows.");
    expect(screen.getByRole("button", { name: "Download Git" })).toBeTruthy();
    expect(document.documentElement.style.getPropertyValue(HEIGHT)).toBe("");
    cleanup();
    status.value = { gitMissing: false };
    render(<GitForWindowsBanner />);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
