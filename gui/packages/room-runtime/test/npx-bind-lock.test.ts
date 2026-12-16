import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { resolveRuntime } from "../src/context.js";

const entrypoint = pathToFileURL("/repo/packages/bb-app/dist/bb-app.js").href;
const dataDirs: string[] = [];

afterEach(() => {
  for (const dataDir of dataDirs.splice(0)) {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

function createDataDir(savedBindHost: string) {
  const dataDir = mkdtempSync(join(tmpdir(), "cloudroom-npx-bind-lock-"));
  dataDirs.push(dataDir);
  writeFileSync(
    join(dataDir, "env.json"),
    JSON.stringify({ env: { ROOM_SERVER_BIND_HOST: savedBindHost } }),
  );
  return dataDir;
}

function resolveNpxRuntime(dataDir: string, marker = true) {
  return resolveRuntime({
    entrypointUrl: entrypoint,
    env: {
      ...(marker ? { ROOM_NPX_LAUNCHER: "1" } : {}),
      ROOM_DATA_DIR: dataDir,
      ROOM_SERVER_BIND_HOST: "127.0.0.1",
    },
    homeDir: "/home/tester",
    options: { help: false },
    mode: "local",
  });
}

describe("npx loopback bind lock over saved settings", () => {
  it.each(["0.0.0.0", "::", "192.168.1.50", "example.test"])(
    "rejects a saved %s bind host for the npx launcher",
    async (bindHost) => {
      const dataDir = createDataDir(bindHost);

      await expect(resolveNpxRuntime(dataDir)).rejects.toThrow(
        /only accepts loopback bind hosts.*cloudroom-npx#loopback-only/u,
      );
    },
  );

  it("accepts a saved IPv6 loopback bind host", async () => {
    const dataDir = createDataDir("::1");

    const runtime = await resolveNpxRuntime(dataDir);

    expect(runtime.serverEnv.ROOM_SERVER_BIND_HOST).toBe("::1");
    expect(runtime.context.serverUrl).toBe("http://[::1]:39886");
  });

  it("keeps saved non-loopback bind hosts for non-npx runtimes", async () => {
    const dataDir = createDataDir("0.0.0.0");

    const runtime = await resolveNpxRuntime(dataDir, false);

    expect(runtime.serverEnv.ROOM_SERVER_BIND_HOST).toBe("0.0.0.0");
    expect(runtime.context.serverUrl).toBe("http://127.0.0.1:39886");
  });
});
