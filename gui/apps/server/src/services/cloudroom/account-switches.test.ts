import { describe, expect, test, vi } from "vitest";
import { cloudAccountSwitch, forgetCloudAccountSwitch, noteCloudAccountSwitch } from "./account-switches.js";

describe("Cloud account switches", () => {
  test("a Claude continuation shows the switch made before it, even after a later switch", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000);
      noteCloudAccountSwitch("claude-code", { from: "A", to: "B" });
      vi.setSystemTime(2_000);
      noteCloudAccountSwitch("claude-code", { from: "B", to: "C" });
      expect(cloudAccountSwitch("claude-code", 1_500)).toMatchObject({ from: "A", to: "B" });
      expect(cloudAccountSwitch("claude-code", 2_500)).toMatchObject({ from: "B", to: "C" });
      // Core's clock behind this Mac's still finds a switch.
      expect(cloudAccountSwitch("claude-code", 500)).toMatchObject({ from: "A", to: "B" });
    } finally {
      vi.useRealTimers();
    }
  });

  test("a failed upload removes only its own switch", () => {
    noteCloudAccountSwitch("claude-code", { from: "X", to: "Y" });
    const undo = noteCloudAccountSwitch("claude-code", { from: "Y", to: "Z" });
    undo?.();
    expect(cloudAccountSwitch("claude-code", Date.now() + 1)).toMatchObject({ from: "X", to: "Y" });
  });

  test("other agents keep only their latest switch", () => {
    noteCloudAccountSwitch("acp-cursor", { from: "A", to: "B" });
    noteCloudAccountSwitch("acp-cursor", { from: "B", to: "C" });
    forgetCloudAccountSwitch("acp-cursor");
    expect(cloudAccountSwitch("acp-cursor", Date.now())).toBeNull();
  });
});
