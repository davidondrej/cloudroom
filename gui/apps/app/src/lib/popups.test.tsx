// @vitest-environment jsdom

import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useCard, useTipsEnabled } from "./popups";

const config = vi.hoisted(() => ({
  tipsEnabled: undefined as boolean | undefined,
}));
vi.mock("@/hooks/queries/system-queries", () => ({
  useSystemConfig: () => ({
    data:
      config.tipsEnabled === undefined
        ? undefined
        : { generalSettings: { tipsEnabled: config.tipsEnabled } },
  }),
}));

describe("tips and suggestions setting", () => {
  beforeEach(() => {
    config.tipsEnabled = undefined;
  });

  it("is on until the setting says otherwise", () => {
    expect(renderHook(() => useTipsEnabled()).result.current).toBe(true);
    config.tipsEnabled = false;
    expect(renderHook(() => useTipsEnabled()).result.current).toBe(false);
  });

  it("lets a card above the chat input show only while tips are on", () => {
    config.tipsEnabled = true;
    const on = renderHook(() => useCard("update", true));
    expect(on.result.current).toBe(true);
    on.unmount();

    config.tipsEnabled = false;
    expect(renderHook(() => useCard("update", true)).result.current).toBe(
      false,
    );
  });
});
