import { describe, expect, it } from "vitest";
import { withoutBridgeRuntimeEnv } from "./bridge-runtime-env.js";

describe("bridge runtime env", () => {
  it("removes bridge-only Electron runtime flags from child env", () => {
    const sourceEnv = {
      ELECTRON_RUN_AS_NODE: "1",
      PATH: "/usr/bin",
      ROOM_THREAD_ID: "thr_123",
    };

    expect(withoutBridgeRuntimeEnv(sourceEnv)).toEqual({
      PATH: "/usr/bin",
      ROOM_THREAD_ID: "thr_123",
    });
    expect(sourceEnv.ELECTRON_RUN_AS_NODE).toBe("1");
  });

  it("keeps the record-mode directory out of provider children", () => {
    expect(
      withoutBridgeRuntimeEnv({
        ROOM_PROVIDER_BRIDGE_RECORD_DIR: "/tmp/recordings/codex",
        ROOM_CLI: "/usr/local/bin/bb",
      }),
    ).toEqual({ ROOM_CLI: "/usr/local/bin/bb" });
  });
});
