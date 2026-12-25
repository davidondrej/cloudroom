import { describe, expect, it } from "vitest";
import { pathToFileURL } from "node:url";
import {
  resolveContext,
  serverListenerUrl,
} from "../src/context.js";

const entrypoint = pathToFileURL("/repo/packages/bb-app/dist/bb-app.js").href;

describe("loopback server URLs", () => {
  it("uses the IPv6 loopback address for connections and ready output", () => {
    const context = resolveContext(
      entrypoint,
      { ROOM_SERVER_BIND_HOST: "::1" },
      "/home/tester",
    );

    expect(context.serverUrl).toBe("http://[::1]:39886");
    expect(serverListenerUrl("::1", 39886)).toBe("http://[::1]:39886");
  });

  it("keeps the IPv4 loopback connection URL for a wildcard bind", () => {
    const context = resolveContext(
      entrypoint,
      { ROOM_SERVER_BIND_HOST: "0.0.0.0" },
      "/home/tester",
    );

    expect(context.serverUrl).toBe("http://127.0.0.1:39886");
  });
});
