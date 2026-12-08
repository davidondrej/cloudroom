import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { action, CliExitError, threadNotFoundHint } from "../action.js";
import { getErrorMessage } from "../commands/helpers.js";

describe("getErrorMessage", () => {
  it("unwraps the cause chain so connect errors survive fetch failed", () => {
    const err = new TypeError("fetch failed", {
      cause: new Error("connect EPERM 127.0.0.1:38886"),
    });

    expect(getErrorMessage(err)).toBe(
      "fetch failed: connect EPERM 127.0.0.1:38886",
    );
  });

  it("unwraps every connection error in an aggregate cause", () => {
    const err = new TypeError("fetch failed", {
      cause: new AggregateError([
        new Error("connect EPERM ::1:38886"),
        new Error("connect ECONNREFUSED 127.0.0.1:38886"),
      ]),
    });

    expect(getErrorMessage(err)).toBe(
      "fetch failed: connect EPERM ::1:38886: connect ECONNREFUSED 127.0.0.1:38886",
    );
  });

  it("returns the message unchanged without a cause", () => {
    expect(getErrorMessage(new Error("plain"))).toBe("plain");
  });

  it("stringifies non-Error values", () => {
    expect(getErrorMessage("boom")).toBe("boom");
  });

  it("stops on a cyclic cause chain", () => {
    const err = new Error("loop");
    err.cause = err;

    expect(getErrorMessage(err)).toBe("loop");
  });
});

describe("threadNotFoundHint", () => {
  it("names the app asked and only the other apps this computer runs threads for (#3365)", () => {
    const home = mkdtempSync(join(tmpdir(), "room-3365-"));
    const enroll = (name: string, proxy?: string) => {
      const dir = join(home, ".cloudroom-machines", name);
      mkdirSync(dir, { recursive: true });
      if (proxy) writeFileSync(join(dir, "machine-proxy-url"), `${proxy}\n`);
      return dir;
    };
    const a = enroll("a.cloudroom.run", "http://127.0.0.1:4321");
    enroll("failed-install.cloudroom.run");
    // The launcher's fallback: the desktop's data folder, with the enrollment's saved proxy under another loopback name.
    const fallback = { ROOM_DATA_DIR: join(home, ".gui-cloudroom"), ROOM_SERVER_URL: "http://localhost:4321" };
    expect(threadNotFoundHint(fallback, home)).toBe("");
    const b = enroll("b.cloudroom.run", "http://127.0.0.1:5432");

    expect(threadNotFoundHint(fallback, home)).toBe(
      " (asked the Cloudroom app at a.cloudroom.run). This computer also runs threads for the Cloudroom app at b.cloudroom.run: a thread started in one of those is found only there, even while it runs on this computer. Look it up in that app, or from one of its threads.",
    );
    // The folder and the URL name different apps: which one answered is unknown.
    expect(threadNotFoundHint({ ROOM_DATA_DIR: b, ROOM_SERVER_URL: "http://[::1]:4321" }, home)).toBe("");
    expect(threadNotFoundHint({ ROOM_DATA_DIR: a, ROOM_SERVER_URL: "http://127.0.0.1:4321" }, home)).toContain("asked the Cloudroom app at a.cloudroom.run");
  });
});

describe("action", () => {
  it("keeps a failure's exit code when its release folder is gone (#3872)", async () => {
    vi.doMock("../plugin-cli-proxy.js", () => {
      throw new Error("Cannot find module plugin-cli-proxy-7ECIRZJM.js");
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await action(async () => {
        throw new CliExitError("children still work", 2);
      })();
      expect(process.exitCode).toBe(2);
      expect(console.error).toHaveBeenCalledWith("Error: children still work");
    } finally {
      process.exitCode = undefined;
      vi.doUnmock("../plugin-cli-proxy.js");
      vi.restoreAllMocks();
    }
  });
});
