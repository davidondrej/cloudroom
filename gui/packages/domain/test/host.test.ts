import { describe, expect, it } from "vitest";
import { COMPUTER_TITLE, computerName } from "../src/computer-name.js";
import { hostSchema, machineLifecycleSchema } from "../src/workspaces.js";

describe("host contract", () => {
  it("exposes persistent and ephemeral host types", () => {
    expect(hostSchema.shape.type.options).toEqual(["persistent", "ephemeral"]);
    expect(hostSchema.shape.type.safeParse("temporary").success).toBe(false);
  });

  it("exposes every durable machine lifecycle phase", () => {
    expect(machineLifecycleSchema.shape.phase.options).toEqual([
      "creating",
      "active",
      "suspending",
      "suspended",
      "resuming",
      "removing",
      "destroyed",
    ]);
  });

  // A Mac viewing a Windows PC's Cloudroom must not call it "This Mac" (#3984).
  it("names a host by its own OS, and by this client's guess when unknown", () => {
    expect(computerName("darwin")).toEqual({ name: "Mac", title: "Mac" });
    for (const host of ["win32", "wsl", "linux"] as const)
      expect(computerName(host)).toEqual({
        name: "computer",
        title: "Computer",
      });
    expect(computerName(null).title).toBe(COMPUTER_TITLE);
    expect(computerName("unknown").title).toBe(COMPUTER_TITLE);
  });
});
