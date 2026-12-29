// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TryCloudHint } from "./TryCloudHint";

const laptop = vi.hoisted(() => ({ hidden: false }));
const viewed = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/queries/cloudroom-queries", () => ({
  useCloudroomConnection: () => ({ data: { ready: true, cloudQueue: null, cloudCapacity: null, lastCloudAt: null } }),
}));
vi.mock("@/lib/laptop-hints", async (original) => ({
  ...(await original<object>()),
  useLaptopHint: () => ({ hint: null, hidden: laptop.hidden, dismiss: () => {} }),
}));
vi.mock("@/lib/upgrade-prompt", () => ({ reportUpgradePromptClick: () => {}, useUpgradePromptViewed: viewed }));

afterEach(() => {
  cleanup();
  localStorage.clear();
  viewed.mockClear();
});

describe("TryCloudHint", () => {
  it.each([false, true])("generic bubble follows the Cloud suggestions switch (hidden: %s)", (hidden) => {
    laptop.hidden = hidden;
    render(<TryCloudHint draftLength={40} github={false} onUseCloud={() => {}} />);
    expect(!!screen.queryByText("Run this one in Cloud?")).toBe(!hidden);
    expect(!!localStorage.getItem("cloudroom.tryCloudHint.shownAt")).toBe(!hidden);
    expect(viewed).toHaveBeenLastCalledWith(hidden ? null : "new_thread_cloud");
  });
});
