import { describe, expect, it, vi } from "vitest";

const readCliVersion = vi.hoisted(() =>
  vi.fn<(command: string) => Promise<string | null>>(),
);
vi.mock("@cloudroom/plugin-sdk/provider-bridge", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@cloudroom/plugin-sdk/provider-bridge")
  >()),
  experimental_readCliVersion: readCliVersion,
}));

import { claudeModelCliVersionError } from "../model-list.js";

describe("claudeModelCliVersionError", () => {
  it("refuses Fable 5.2 on an older Claude Code, never on a newer or unknown one (#2235)", async () => {
    readCliVersion.mockResolvedValueOnce("2.1.311");
    await expect(
      claudeModelCliVersionError("claude-fable-5-2", "/old/claude"),
    ).resolves.toBe(
      "Fable 5.2 needs Claude Code 2.1.321 or newer; this computer has 2.1.311. Update Claude Code, or run this thread in Cloud.",
    );
    readCliVersion.mockResolvedValueOnce(null);
    await expect(
      claudeModelCliVersionError("claude-fable-5-2", "/unknown/claude"),
    ).resolves.toBeNull();
    readCliVersion.mockResolvedValueOnce("2.1.321");
    await expect(
      claudeModelCliVersionError("claude-fable-5-2", "/new/claude"),
    ).resolves.toBeNull();
    await expect(
      claudeModelCliVersionError("claude-opus-5-5[1m]", "/old/claude"),
    ).resolves.toBeNull();
    expect(readCliVersion).toHaveBeenCalledTimes(3);
  });
});
