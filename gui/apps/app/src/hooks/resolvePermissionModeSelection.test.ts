import { describe, expect, it } from "vitest";
import { resolvePermissionModeSelection } from "./thread-creation-options/selection-state";

describe("resolvePermissionModeSelection", () => {
  it("chooses the raw permission mode when supported", () => {
    expect(
      resolvePermissionModeSelection({
        rawPermissionMode: "accept-edits",
        permissionModes: ["accept-edits", "auto", "full"],
      }),
    ).toBe("accept-edits");
    expect(
      resolvePermissionModeSelection({
        rawPermissionMode: "full",
        permissionModes: ["accept-edits", "full"],
      }),
    ).toBe("full");
  });

  it("steps down to the highest supported mode at or below the raw mode", () => {
    expect(
      resolvePermissionModeSelection({
        rawPermissionMode: "auto",
        permissionModes: ["accept-edits", "full"],
      }),
    ).toBe("accept-edits");
    expect(
      resolvePermissionModeSelection({
        rawPermissionMode: "full",
        permissionModes: ["accept-edits", "auto"],
      }),
    ).toBe("auto");
  });

  it("picks the narrowest supported mode instead of escalating to full", () => {
    expect(
      resolvePermissionModeSelection({
        rawPermissionMode: "accept-edits",
        permissionModes: ["auto", "full"],
      }),
    ).toBe("auto");
  });

  it("uses the only supported mode for full-only providers and keeps raw when empty", () => {
    expect(
      resolvePermissionModeSelection({
        rawPermissionMode: "accept-edits",
        permissionModes: ["full"],
      }),
    ).toBe("full");
    expect(
      resolvePermissionModeSelection({
        rawPermissionMode: "accept-edits",
        permissionModes: [],
      }),
    ).toBe("accept-edits");
  });
});
