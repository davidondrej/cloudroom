import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ROOM_PI_EXTENSION_SOURCE } from "./room-pi-extension.js";
import {
  closeAllPiCatalogs,
  currentPiModel,
  getPiCatalog,
  getSupportedThinkingLevels,
} from "./catalog.js";
import { PI_BRIDGE_ARGS_ENV, PI_BRIDGE_COMMAND_ENV } from "./rpc-child.js";
import { fakePiPath } from "./test-support.js";

const originalEnv = { ...process.env };
const tempDirs: string[] = [];

afterEach(async () => {
  await closeAllPiCatalogs();
  process.env = { ...originalEnv };
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("pi catalog child generations", () => {
  it("re-reads model scope after the catalog child restarts", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "bb-pi-catalog-"));
    tempDirs.push(workspace);
    const extensionPath = join(workspace, "bb-extension.mjs");
    const spawnCounterPath = join(workspace, "spawns.txt");
    const processLogPath = join(workspace, "processes.txt");
    writeFileSync(extensionPath, ROOM_PI_EXTENSION_SOURCE);

    process.env[PI_BRIDGE_COMMAND_ENV] = process.execPath;
    process.env[PI_BRIDGE_ARGS_ENV] = JSON.stringify([fakePiPath]);
    process.env.FAKE_PI_SPAWN_COUNTER_FILE = spawnCounterPath;
    process.env.FAKE_PI_PROCESS_LOG = processLogPath;
    process.env.FAKE_PI_SCOPE_BY_SPAWN = "1";
    process.env.FAKE_PI_EXIT_AFTER_FIRST_AVAILABLE = "1";

    const catalog = await getPiCatalog(workspace, extensionPath);
    const first = await catalog.listModels();
    expect(first.models.map((model) => model.id)).toEqual([
      "fake-provider/fake-model",
    ]);

    await vi.waitFor(() => {
      expect(readFileSync(processLogPath, "utf8")).toContain("exit:");
    });

    const second = await catalog.listModels();
    expect(second.models.map((model) => model.id)).toEqual([
      "fake-provider/fake-mini",
    ]);
    expect(second.models[0]?.isDefault).toBe(true);
    expect(readFileSync(spawnCounterPath, "utf8")).toBe("2");
  }, 60_000);

  it("applies the readiness timeout and PI_TIMING=1 hint to catalog get_state (#183)", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "bb-pi-catalog-timeout-"));
    tempDirs.push(workspace);
    const extensionPath = join(workspace, "bb-extension.mjs");
    writeFileSync(extensionPath, ROOM_PI_EXTENSION_SOURCE);

    const script = `
      process.stderr.write("warming slow-catalog-ext...\\n");
      process.stdin.resume();
      process.stdin.on("end", () => process.exit(0));
    `;
    process.env[PI_BRIDGE_COMMAND_ENV] = process.execPath;
    process.env[PI_BRIDGE_ARGS_ENV] = JSON.stringify(["-e", script, "--"]);
    process.env.ROOM_PI_BRIDGE_READINESS_TIMEOUT_MS = "1500";

    await expect(getPiCatalog(workspace, extensionPath)).rejects.toThrow(
      /Pi took more than 2 s to start\..*PI_TIMING=1.*warming slow-catalog-ext\.\.\./su,
    );
  }, 15_000);
});

describe("getSupportedThinkingLevels", () => {
  it("hides thinking levels for local models when supportsReasoningEffort is false on openai format", () => {
    expect(
      getSupportedThinkingLevels({
        provider: "ollama",
        reasoning: true,
        compat: { supportsReasoningEffort: false },
      }),
    ).toEqual(["off"]);
    expect(
      getSupportedThinkingLevels({
        provider: "llamacpp",
        reasoning: true,
        compat: { supportsReasoningEffort: false, thinkingFormat: "openai" },
      }),
    ).toEqual(["off"]);
  });

  it("keeps thinking levels for hosted providers or non-openai thinking formats", () => {
    expect(
      getSupportedThinkingLevels({
        provider: "together",
        reasoning: true,
        compat: { supportsReasoningEffort: false },
      }),
    ).toEqual(["off", "minimal", "low", "medium", "high"]);
    expect(
      getSupportedThinkingLevels({
        provider: "ollama",
        reasoning: true,
        compat: { supportsReasoningEffort: false, thinkingFormat: "qwen" },
      }),
    ).toEqual(["off", "minimal", "low", "medium", "high"]);
    expect(
      getSupportedThinkingLevels({
        provider: "ollama",
        reasoning: true,
        compat: {
          supportsReasoningEffort: false,
          supportsThinkingTokenBudget: true,
        },
      }),
    ).toEqual(["off", "minimal", "low", "medium", "high"]);
  });
});

it("runs retired Uncensored IDs on DeepSeek 1214", () => {
  expect(currentPiModel("uncensored/deepseek-v4-1-flash-1017-uncensored")).toBe("uncensored/deepseek-v4-1-flash-1214-uncensored");
  expect(currentPiModel("uncensored/qwen4-35b-a3b-abliterated")).toBe("uncensored/deepseek-v4-1-flash-1214-uncensored");
  expect(currentPiModel("fake-provider/fake-model")).toBe("fake-provider/fake-model");
});
