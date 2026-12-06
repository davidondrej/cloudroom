import { lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FALLBACK_STARTER_LOCAL_MODELS,
  fetchStarterLocalModels,
  isLocalProviderId,
  isValidStarterLocalModel,
  streamToFile,
  stripLocalHermesConfigYaml,
  syncHermesLocalProvidersConfig,
  type LocalInferenceState,
} from "../src/local-models.js";

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cloudroom-local-models-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function sampleDetection(): LocalInferenceState {
  return {
    totalRamGb: 64,
    engines: [],
    preferredDownloadEngine: "ollama",
    models: [
      {
        id: "qwen3:8b",
        name: "qwen3:8b",
        engine: "ollama",
        baseUrl: "http://127.0.0.1:11434/v1",
        apiKey: "ollama",
        contextWindow: 32768,
        maxTokens: 8192,
        reasoning: true,
        vision: false,
        tools: true,
      },
    ],
  };
}

describe("local-models", () => {
  it("validates starter catalog entries and blocks path traversal", () => {
    for (const model of FALLBACK_STARTER_LOCAL_MODELS) {
      expect(isValidStarterLocalModel(model)).toBe(true);
    }
    expect(
      isValidStarterLocalModel({
        ...FALLBACK_STARTER_LOCAL_MODELS[0],
        ggufFile: "../../etc/evil.gguf",
      }),
    ).toBe(false);
    expect(
      isValidStarterLocalModel({
        ...FALLBACK_STARTER_LOCAL_MODELS[0],
        hfRepo: "bad/repo/extra",
      }),
    ).toBe(false);
  });

  it("returns all starter models and marks oversized ones as not recommended", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    const for16Gb = await fetchStarterLocalModels(16);
    expect(for16Gb).toHaveLength(FALLBACK_STARTER_LOCAL_MODELS.length);
    expect(for16Gb.filter((m) => m.recommended).every((m) => m.minRamGb <= 16)).toBe(true);
    expect(for16Gb.filter((m) => !m.recommended).every((m) => m.minRamGb > 16)).toBe(true);

    const for4Gb = await fetchStarterLocalModels(4);
    expect(for4Gb).toHaveLength(FALLBACK_STARTER_LOCAL_MODELS.length);
    expect(for4Gb.every((m) => m.recommended === false)).toBe(true);
  });

  it("syncs Hermes providers into inline providers: {} and preserves symlinks", async () => {
    const dir = makeTmpDir();
    const realFile = join(dir, "real-config.yaml");
    const linkFile = join(dir, "config.yaml");
    writeFileSync(realFile, "model:\n  provider: openrouter\nproviders: {}\n");
    symlinkSync(realFile, linkFile);

    const changed = await syncHermesLocalProvidersConfig(sampleDetection(), linkFile);
    expect(changed).toBe(true);
    expect(lstatSync(linkFile).isSymbolicLink()).toBe(true);

    const synced = readFileSync(realFile, "utf8");
    expect(synced).toContain("providers:\n  # cloudroom-local-start");
    expect(synced).toContain("qwen3:8b");
    expect(synced).not.toContain("providers: {}");
  });

  it("strips local providers and localhost defaults for Cloud Hermes sync", () => {
    const yaml = [
      "model:",
      "  provider: ollama",
      "  base_url: http://127.0.0.1:11434/v1",
      "providers:",
      "  # cloudroom-local-start",
      "  ollama:",
      "    api_key: ollama",
      "    base_url: http://127.0.0.1:11434/v1",
      "  # cloudroom-local-end",
      "  openrouter:",
      "    api_key: sk-or-real",
      "  custom_local:",
      "    base_url: http://localhost:8080/v1",
      "    api_key: local",
    ].join("\n");

    const stripped = stripLocalHermesConfigYaml(yaml);
    expect(stripped).toContain("sk-or-real");
    expect(stripped).not.toContain("ollama");
    expect(stripped).not.toContain("127.0.0.1");
    expect(stripped).not.toContain("custom_local");
  });

  it("rejects checksum mismatch in streamToFile and cleans up .part file", async () => {
    const dir = makeTmpDir();
    const dest = join(dir, "test.bin");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 }),
    );
    await expect(
      streamToFile("https://example.test/test.bin", dest, {
        expectedSha256: "0".repeat(64),
      }),
    ).rejects.toThrow(/checksum mismatch/i);
    expect(() => readFileSync(dest)).toThrow();
    expect(() => readFileSync(`${dest}.part`)).toThrow();
  });

  it("identifies local provider IDs accurately", () => {
    expect(isLocalProviderId("ollama")).toBe(true);
    expect(isLocalProviderId("custom:llamacpp")).toBe(true);
    expect(isLocalProviderId("anthropic")).toBe(false);
  });
});
