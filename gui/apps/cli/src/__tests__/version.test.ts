import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveRoomAppVersion } from "../version.js";

describe("resolveRoomAppVersion", () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "room-cli-version-"));
  });

  afterEach(async () => {
    await rm(tempRoot, { recursive: true, force: true });
  });

  it("prefers ROOM_APP_VERSION from the env", () => {
    expect(
      resolveRoomAppVersion({
        env: { ROOM_APP_VERSION: "1.2.3" },
        fromDir: tempRoot,
      }),
    ).toBe("1.2.3");
  });

  it("trims whitespace around ROOM_APP_VERSION", () => {
    expect(
      resolveRoomAppVersion({
        env: { ROOM_APP_VERSION: "  4.5.6  " },
        fromDir: tempRoot,
      }),
    ).toBe("4.5.6");
  });

  it("reads the room-runtime package.json adjacent to the binary", async () => {
    const packageRoot = join(tempRoot, "package-root");
    const binDir = join(packageRoot, "host-daemon", "dist");
    await mkdir(binDir, { recursive: true });
    await writeFile(
      join(packageRoot, "package.json"),
      JSON.stringify({ name: "room-runtime", version: "0.0.7" }),
    );
    expect(
      resolveRoomAppVersion({
        env: {},
        fromDir: binDir,
      }),
    ).toBe("0.0.7");
  });

  it("ignores adjacent package.json files that are not room-runtime", async () => {
    const repoRoot = join(tempRoot, "repo");
    const cliDistDir = join(repoRoot, "apps", "cli", "dist");
    await mkdir(cliDistDir, { recursive: true });
    await writeFile(
      join(repoRoot, "package.json"),
      JSON.stringify({ name: "cloudroom-gui", version: "0.0.0", private: true }),
    );
    await writeFile(
      join(repoRoot, "apps", "cli", "package.json"),
      JSON.stringify({ name: "@cloudroom/cli", version: "0.0.1" }),
    );
    const roomAppDir = join(repoRoot, "packages", "room-runtime");
    await mkdir(roomAppDir, { recursive: true });
    await writeFile(
      join(roomAppDir, "package.json"),
      JSON.stringify({ name: "room-runtime", version: "0.1.2" }),
    );
    expect(
      resolveRoomAppVersion({
        env: {},
        fromDir: cliDistDir,
      }),
    ).toBe("0.1.2");
  });

  it("falls back to the dev sentinel when no room-runtime package.json is found", () => {
    expect(
      resolveRoomAppVersion({
        env: {},
        fromDir: tempRoot,
      }),
    ).toBe("0.0.0-dev");
  });
});
