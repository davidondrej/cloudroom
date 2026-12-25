import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { experimental_createBridgeJsonRpcTestHarness as createBridgeJsonRpcTestHarness } from "@cloudroom/plugin-sdk/provider-bridge/testing";
import { CodexAppServerExitedError } from "./app-server-connection.js";
import { experimental_killAllChildrenForTests, handleLine } from "./bridge.js";
import { classifyCodexLaunchError } from "./error-classification.js";
import { stubFakeCodexAppServer } from "./fake-codex-app-server-harness.js";

let harness: ReturnType<typeof createBridgeJsonRpcTestHarness>;
const temporaryDirectories: string[] = [];

beforeEach(() => {
  stubFakeCodexAppServer();
  harness = createBridgeJsonRpcTestHarness(handleLine);
});

afterEach(async () => {
  experimental_killAllChildrenForTests();
  harness.restore();
  vi.unstubAllEnvs();
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});

it("starts a fresh app-server for each model catalog request, so an upgraded Codex is picked up", async () => {
  harness.sendRequest(1, "model/list", {});
  const first = await harness.waitForResponse(1);
  harness.sendRequest(2, "model/list", {});
  const second = await harness.waitForResponse(2);

  expect(first.error).toBeUndefined();
  expect(second.error).toBeUndefined();
  expect(second.result).not.toEqual(first.result);
});

it("recovers on the next model catalog request after a failure", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "bb-codex-model-list-"));
  temporaryDirectories.push(workDir);
  const scriptPath = join(workDir, "script.json");
  await writeFile(
    scriptPath,
    JSON.stringify({
      modelListFailOnceMarkerPath: join(workDir, "failed-once"),
      turns: [],
    }),
  );
  stubFakeCodexAppServer(scriptPath);

  harness.sendRequest(1, "model/list", {});
  const failed = await harness.waitForResponse(1);
  harness.sendRequest(2, "model/list", {});
  const recovered = await harness.waitForResponse(2);

  expect(failed.error?.message).toContain(
    "Codex model/list returned no supported models.",
  );
  expect(recovered.error).toBeUndefined();
  expect(recovered.result).toMatchObject({
    models: [
      {
        displayName: "Fake model",
      },
    ],
  });
});

it("classifies ENOENT model/list failures as missing_executable and gates macOS .app wording", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "bb-codex-model-list-"));
  temporaryDirectories.push(workDir);
  vi.stubEnv("ROOM_CODEX_BRIDGE_APP_SERVER_COMMAND", join(workDir, "missing"));
  vi.stubEnv("ROOM_CODEX_BRIDGE_APP_SERVER_ARGS", "[]");

  harness.sendRequest(1, "model/list", {});
  const failed = await harness.waitForResponse(1);

  expect(failed.error?.message).toMatch(
    /^Cloudroom could not find the Codex CLI/,
  );
  expect(failed.error?.data).toEqual({ reason: "missing_executable" });
  expect(failed.error?.message.includes("Codex.app")).toBe(
    process.platform === "darwin",
  );
});

it("surfaces non-ENOENT spawn error details without classifying them as missing_executable", () => {
  const missingOnWin = classifyCodexLaunchError(
    new CodexAppServerExitedError("codex is not installed", {
      spawnFailed: true,
      spawnErrorCode: "ENOENT",
    }),
    "win32",
  );
  expect(missingOnWin.reason).toBe("missing_executable");
  expect(missingOnWin.message).toMatch(
    /^Cloudroom could not find the Codex CLI/,
  );
  expect(missingOnWin.message).not.toContain("Codex.app");

  const missingOnMac = classifyCodexLaunchError(
    new CodexAppServerExitedError("codex is not installed", {
      spawnFailed: true,
      spawnErrorCode: "ENOENT",
    }),
    "darwin",
  );
  expect(missingOnMac.reason).toBe("missing_executable");
  expect(missingOnMac.message).toContain("Codex.app");

  const accessDenied = classifyCodexLaunchError(
    new CodexAppServerExitedError(
      "codex app-server exited (code null, signal null): spawn C:\\codex.cmd EACCES",
      { spawnFailed: true, spawnErrorCode: "EACCES" },
    ),
    "win32",
  );
  expect(accessDenied.reason).toBeUndefined();
  expect(accessDenied.message).not.toContain(
    "Cloudroom could not find the Codex CLI",
  );
  expect(accessDenied.message).toContain("EACCES");
  expect(accessDenied.message).toContain("spawn C:\\codex.cmd EACCES");
});
