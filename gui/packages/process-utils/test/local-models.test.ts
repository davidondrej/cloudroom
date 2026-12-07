import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FALLBACK_STARTER_LOCAL_MODELS,
  detectLocalInference,
  downloadLocalModel,
  fetchStarterLocalModels,
  LocalModelLoadError,
  findDetectedStarterModel,
  isLocalProviderId,
  isValidStarterLocalModel,
  listOllamaManifestModels,
  localEngineForModel,
  parseLmStudioRuntimes,
  streamToFile,
  stripLocalHermesConfigYaml,
  syncHermesLocalProvidersConfig,
  syncLmStudioGgufFallbacks,
  verifyLocalModelLoadable,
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
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A minimal GGUF v3 file: string metadata (u32 when the value is a number) and tensor names. */
function ggufBytes(meta: Record<string, string | number>, tensors: string[], padding = 0): Buffer {
  const parts: Buffer[] = [Buffer.from("GGUF")];
  const u32 = (n: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n);
    parts.push(b);
  };
  const u64 = (n: number) => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(BigInt(n));
    parts.push(b);
  };
  const str = (value: string) => {
    u64(Buffer.byteLength(value));
    parts.push(Buffer.from(value));
  };
  u32(3);
  u64(tensors.length);
  u64(Object.keys(meta).length);
  for (const [key, value] of Object.entries(meta)) {
    str(key);
    if (typeof value === "string") {
      u32(8);
      str(value);
    } else {
      u32(4);
      u32(value);
    }
  }
  for (const name of tensors) {
    str(name);
    u32(1);
    u64(16);
    u32(0);
    u64(0);
  }
  parts.push(Buffer.alloc(padding));
  return Buffer.concat(parts);
}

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

  /** Fakes Ollama; `show` is the model's /api/show reply. Returns the request bodies by path. */
  function fakeOllama(show: object, onShow?: () => void): Map<string, unknown> {
    vi.stubEnv("ROOM_LOCAL_MODELS_DIR", makeTmpDir());
    const bodies = new Map<string, unknown>();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (typeof init?.body === "string") bodies.set(path, JSON.parse(init.body));
      if (path === "/api/tags") return Response.json({ models: [] });
      if (path === "/api/version") return Response.json({ version: "0.40.16" });
      if (path === "/api/pull") return new Response('{"status":"success"}\n');
      if (path === "/api/show") {
        onShow?.();
        return Response.json(show);
      }
      if (path === "/api/create") return Response.json({ status: "success" });
      return new Response("not found", { status: 404 });
    });
    return bodies;
  }

  it("bakes the context size into a model pulled through Ollama and keeps its stop tokens", async () => {
    const model = FALLBACK_STARTER_LOCAL_MODELS[0]!;
    const bodies = fakeOllama({
      model_info: { "qwen35.context_length": 262144 },
      parameters: 'stop                           "<turn|>"\nstop                           "\\n\\nUser:"',
    });

    await expect(downloadLocalModel(model, { engine: "ollama" })).resolves.toEqual({
      engine: "ollama",
      modelId: model.ollamaTag,
    });
    expect(bodies.get("/api/create")).toEqual({
      model: model.ollamaTag,
      from: model.ollamaTag,
      parameters: { num_ctx: model.contextWindow, stop: ["<turn|>", "\n\nUser:"] },
      stream: false,
    });
  });

  it("caps the Ollama context at the model's trained size", async () => {
    const bodies = fakeOllama({ model_info: { "tiny.context_length": 4096 }, parameters: "" });
    await downloadLocalModel(FALLBACK_STARTER_LOCAL_MODELS[0]!, { engine: "ollama" });
    expect(bodies.get("/api/create")).toMatchObject({ parameters: { num_ctx: 4096 } });
  });

  it("does not rewrite the Ollama model after the download is cancelled", async () => {
    const abort = new AbortController();
    const bodies = fakeOllama({ parameters: "" }, () => abort.abort());
    await expect(
      downloadLocalModel(FALLBACK_STARTER_LOCAL_MODELS[0]!, { engine: "ollama", signal: abort.signal }),
    ).rejects.toThrow();
    expect(bodies.has("/api/create")).toBe(false);
  });

  it("repairs the context of an installed Ollama starter on Use, and only when needed", async () => {
    const starter = FALLBACK_STARTER_LOCAL_MODELS[0]!;
    let bodies = fakeOllama({ parameters: 'stop                           "<turn|>"' });
    await verifyLocalModelLoadable("ollama", starter.ollamaTag, { starter });
    expect(bodies.get("/api/create")).toMatchObject({ parameters: { num_ctx: starter.contextWindow } });

    vi.restoreAllMocks();
    bodies = fakeOllama({ parameters: `num_ctx                        ${starter.contextWindow}` });
    await verifyLocalModelLoadable("ollama", starter.ollamaTag, { starter });
    expect(bodies.has("/api/create")).toBe(false);
  });

  it("hides an Ollama starter whose context cannot be set, so Use falls back", async () => {
    const starter = FALLBACK_STARTER_LOCAL_MODELS[0]!;
    fakeOllama({ parameters: "" });
    const fetchMock = vi.mocked(globalThis.fetch);
    const fake = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) =>
      String(input).endsWith("/api/create") ? new Response("no", { status: 500 }) : fake(input, init),
    );
    const error = await verifyLocalModelLoadable("ollama", starter.ollamaTag, { starter }).catch((e) => e);
    expect(error).toBeInstanceOf(LocalModelLoadError);
    expect((error as LocalModelLoadError).definitive).toBe(true);

    fetchMock.mockImplementation(async (input) => {
      const path = new URL(String(input)).pathname;
      if (!String(input).includes(":11434")) return new Response("down", { status: 503 });
      if (path === "/api/tags") return Response.json({ models: [{ name: starter.ollamaTag }] });
      if (path === "/api/show") return Response.json({ capabilities: ["completion"] });
      return Response.json({});
    });
    const state = await detectLocalInference();
    expect(state.models.some((m) => m.id === starter.ollamaTag)).toBe(false);
  });

  it("reports an Ollama model's num_ctx, capped at its trained size, over the loaded context", async () => {
    vi.stubEnv("ROOM_LOCAL_MODELS_DIR", makeTmpDir());
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (!String(input).includes(":11434")) return new Response("down", { status: 503 });
      if (path === "/api/tags") {
        return Response.json({ models: [{ name: "gemma4:e4b" }, { name: "tiny:4k" }] });
      }
      if (path === "/api/ps") {
        return Response.json({ models: [{ name: "gemma4:e4b", context_length: 4096 }] });
      }
      if (path === "/api/show") {
        const tiny = String(init?.body).includes("tiny:4k");
        return Response.json({
          capabilities: ["completion", "tools"],
          model_info: { "x.context_length": tiny ? 4096 : 131072 },
          parameters: 'num_ctx                        32768\nstop                           "<turn|>"',
        });
      }
      return new Response("not found", { status: 404 });
    });

    const state = await detectLocalInference();
    expect(state.models.find((m) => m.id === "gemma4:e4b")?.contextWindow).toBe(32768);
    expect(state.models.find((m) => m.id === "tiny:4k")?.contextWindow).toBe(4096);
  });

  it("identifies local provider IDs accurately", () => {
    expect(isLocalProviderId("ollama")).toBe(true);
    expect(isLocalProviderId("custom:llamacpp")).toBe(true);
    expect(isLocalProviderId("anthropic")).toBe(false);
  });

  it("parses lms runtime ls output and fails open on empty or unknown text", () => {
    expect(parseLmStudioRuntimes("\nNo runtimes found.\n")).toEqual({ gguf: false, mlx: false });
    expect(parseLmStudioRuntimes("llama.cpp-mac-arm64 2.86.1")).toEqual({ gguf: true, mlx: false });
    expect(parseLmStudioRuntimes("mlx-llm-mac-arm64 1.16.0")).toEqual({ gguf: false, mlx: true });
    expect(parseLmStudioRuntimes("")).toBeNull();
    expect(parseLmStudioRuntimes("unexpected warning output")).toBeNull();
  });

  it("prefers built-in llama.cpp when a starter model exists on multiple engines", () => {
    const starter = FALLBACK_STARTER_LOCAL_MODELS[0]!;
    const picked = findDetectedStarterModel(starter, [
      {
        id: "gemma-4-e4b-uncensored-hauhaucs-aggressive",
        name: starter.displayName,
        engine: "lmstudio",
        baseUrl: "http://127.0.0.1:1234/v1",
        apiKey: "lm-studio",
        contextWindow: 32768,
        maxTokens: 8192,
        reasoning: true,
        vision: false,
        tools: true,
      },
      {
        id: starter.ggufFile,
        name: starter.displayName,
        engine: "llamacpp",
        baseUrl: "http://127.0.0.1:9931/v1",
        apiKey: "llamacpp",
        contextWindow: 32768,
        maxTokens: 8192,
        reasoning: true,
        vision: false,
        tools: true,
      },
    ]);
    expect(picked?.engine).toBe("llamacpp");
  });

  function ggufWithType(type: string): Buffer {
    const str = (value: string) => {
      const len = Buffer.alloc(8);
      len.writeBigUInt64LE(BigInt(Buffer.byteLength(value)));
      return Buffer.concat([len, Buffer.from(value)]);
    };
    const header = Buffer.alloc(24);
    header.write("GGUF", 0, "latin1");
    header.writeUInt32LE(3, 4);
    header.writeBigUInt64LE(0n, 8);
    header.writeBigUInt64LE(1n, 16);
    const valueType = Buffer.alloc(4);
    valueType.writeUInt32LE(8);
    return Buffer.concat([header, str("general.type"), valueType, str(type)]);
  }

  it("syncs LM Studio GGUF fallback symlinks via manifest without deleting other symlinks", async () => {
    const root = makeTmpDir();
    const sourceDir = join(root, "lmstudio-models");
    const modelsDir = join(root, "managed-models");
    const manifestPath = join(root, "lmstudio-fallbacks.json");

    // Clean single-model folder + mmproj -> directory symlink.
    const cleanRepo = join(sourceDir, "pub", "Qwen-4B");
    mkdirSync(cleanRepo, { recursive: true });
    writeFileSync(join(cleanRepo, "Qwen-4B-Q4.gguf"), "gguf");
    writeFileSync(join(cleanRepo, "mmproj-BF16.gguf"), "mmproj");

    // Multi-file folder with helper GGUFs -> only runnable model file symlinked.
    const mixedRepo = join(sourceDir, "custom", "Mixed");
    mkdirSync(mixedRepo, { recursive: true });
    writeFileSync(join(mixedRepo, "Main-Model.gguf"), "gguf");
    writeFileSync(join(mixedRepo, "helper-lora.gguf"), "lora");
    writeFileSync(join(mixedRepo, "extra-imatrix.gguf"), "imatrix");
    // LoRA adapter whose name the filename rules miss -> detected from the GGUF header.
    writeFileSync(join(mixedRepo, "Main-Model-RepairLoRA220-f16.gguf"), ggufWithType("adapter"));
    writeFileSync(join(mixedRepo, "Other-Model.gguf"), ggufWithType("model"));

    // Pre-existing symlink created outside fallback sync (e.g. reused download) must never be deleted.
    mkdirSync(modelsDir, { recursive: true });
    const preservedLink = join(modelsDir, "reused-download.gguf");
    symlinkSync(join(cleanRepo, "Qwen-4B-Q4.gguf"), preservedLink);

    // Keep the preset file in the temp folder, not ~/.cloudroom.
    const presetPath = join(root, "lmstudio-presets.ini");
    const added = await syncLmStudioGgufFallbacks(true, { sourceDir, modelsDir, manifestPath, presetPath });
    expect(added).toBe(true);
    expect(lstatSync(join(modelsDir, "Qwen-4B")).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(modelsDir, "Main-Model.gguf")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(modelsDir, "helper-lora.gguf"))).toBe(false);
    expect(existsSync(join(modelsDir, "Main-Model-RepairLoRA220-f16.gguf"))).toBe(false);
    expect(lstatSync(join(modelsDir, "Other-Model.gguf")).isSymbolicLink()).toBe(true);
    expect(existsSync(preservedLink)).toBe(true);

    // Turning exposure off removes only manifest-owned symlinks and keeps reused-download.gguf.
    const removed = await syncLmStudioGgufFallbacks(false, { sourceDir, modelsDir, manifestPath, presetPath });
    expect(removed).toBe(true);
    expect(existsSync(join(modelsDir, "Qwen-4B"))).toBe(false);
    expect(existsSync(join(modelsDir, "Main-Model.gguf"))).toBe(false);
    expect(lstatSync(preservedLink).isSymbolicLink()).toBe(true);
  });

  it("serves LM Studio models with a separate PLE file through a router preset", async () => {
    const root = makeTmpDir();
    const sourceDir = join(root, "lmstudio-models");
    const modelsDir = join(root, "managed-models");
    const manifestPath = join(root, "lmstudio-fallbacks.json");
    const presetPath = join(root, "lmstudio-presets.ini");
    const repo = join(sourceDir, "custom", "Heretic");
    mkdirSync(repo, { recursive: true });
    const pleModel = { "general.architecture": "qwen4exp", "general.type": "model", "qwen4exp.embedding_length_per_layer_input": 128 };
    writeFileSync(join(repo, "Heretic-APEX.gguf"), ggufBytes(pleModel, ["output.weight", "blk.0.attn_q.weight"]));
    writeFileSync(join(repo, "Heretic-Full.gguf"), ggufBytes(pleModel, ["output.weight", "per_layer_token_embd.weight"]));
    writeFileSync(join(repo, "ple-q8.gguf"), ggufBytes(pleModel, ["per_layer_token_embd.weight"], 4096));
    writeFileSync(join(repo, "ple-q2.gguf"), ggufBytes(pleModel, ["per_layer_token_embd.weight"]));
    writeFileSync(join(repo, "Heretic-RepairLoRA220-f16.gguf"), ggufBytes({ "general.type": "adapter" }, ["blk.0.lora_a"]));
    writeFileSync(join(repo, "im_blend_50_50.gguf"), ggufBytes({ "general.type": "imatrix" }, ["blk.0.in_sum"]));
    writeFileSync(join(repo, "mmproj-BF16.gguf"), "mmproj");
    // A PLE-only file with another name is a PLE source, not a model.
    writeFileSync(join(repo, "embeddings-only.gguf"), ggufBytes(pleModel, ["per_layer_token_embd.weight"], 8192));
    // A per-layer width of 0 means the model has no PLE.
    const noPle = { ...pleModel, "qwen4exp.embedding_length_per_layer_input": 0 };
    writeFileSync(join(repo, "Heretic-NoPle.gguf"), ggufBytes(noPle, ["output.weight"]));
    // The same file name in another folder must not add a second [Heretic-APEX] section.
    const copy = join(sourceDir, "custom", "Zcopy");
    mkdirSync(copy, { recursive: true });
    writeFileSync(join(copy, "Heretic-APEX.gguf"), ggufBytes(pleModel, ["output.weight"]));
    writeFileSync(join(copy, "ple-q2.gguf"), ggufBytes(pleModel, ["per_layer_token_embd.weight"]));

    const paths = { sourceDir, modelsDir, manifestPath, presetPath };
    expect(await syncLmStudioGgufFallbacks(true, paths)).toBe(true);
    expect(readFileSync(presetPath, "utf8")).toContain(
      [
        "[Heretic-APEX]",
        `model = ${join(repo, "Heretic-APEX.gguf")}`,
        `ple = ${join(repo, "ple-q2.gguf")}`,
        `mmproj = ${join(repo, "mmproj-BF16.gguf")}`,
      ].join("\n"),
    );
    expect(readFileSync(presetPath, "utf8").match(/\[Heretic-APEX\]/gu)).toHaveLength(1);
    expect(lstatSync(join(modelsDir, "Heretic-Full.gguf")).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(modelsDir, "Heretic-NoPle.gguf")).isSymbolicLink()).toBe(true);
    for (const name of [
      "Heretic-APEX.gguf",
      "Heretic-RepairLoRA220-f16.gguf",
      "im_blend_50_50.gguf",
      "embeddings-only.gguf",
    ]) {
      expect(existsSync(join(modelsDir, name))).toBe(false);
    }
    expect(await syncLmStudioGgufFallbacks(true, paths)).toBe(false);

    expect(await syncLmStudioGgufFallbacks(false, paths)).toBe(true);
    expect(existsSync(presetPath)).toBe(false);
  });

  it("lists stopped Ollama models from manifests without waking the daemon", () => {
    const manifests = join(makeTmpDir(), "manifests");
    const touch = (...parts: string[]) => {
      const full = join(manifests, ...parts);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, "{}");
    };
    touch("registry.ollama.ai", "library", "qwen3", "8b");
    touch("registry.ollama.ai", "library", "nomic-embed-text", "latest");
    touch("registry.ollama.ai", "alice", "coder", "q4");
    touch("hf.co", "HauhauCS", "Gemma-4-E4B-Uncensored-HauhauCS-Aggressive", "Q4_K_M");
    touch("registry.ollama.ai", "library", ".hidden", "latest");

    const models = listOllamaManifestModels(manifests, "http://127.0.0.1:11434/v1");
    expect(models.map((m) => m.id).sort()).toEqual([
      "alice/coder:q4",
      "hf.co/HauhauCS/Gemma-4-E4B-Uncensored-HauhauCS-Aggressive:Q4_K_M",
      "qwen3:8b",
    ]);
    expect(models.every((m) => m.engine === "ollama" && m.baseUrl === "http://127.0.0.1:11434/v1")).toBe(true);
  });

  it("maps Pi and Hermes local model ids to their engine", () => {
    expect(localEngineForModel("ollama/qwen3:8b")).toBe("ollama");
    expect(localEngineForModel("custom:ollama:gemma4:e4b")).toBe("ollama");
    expect(localEngineForModel("lmstudio/gemma-4")).toBe("lmstudio");
    expect(localEngineForModel("lm-studio/gemma-4")).toBe("lmstudio");
    expect(localEngineForModel("llamacpp/model.gguf")).toBe("llamacpp");
    expect(localEngineForModel("custom:llama.cpp:model.gguf")).toBe("llamacpp");
    expect(localEngineForModel("anthropic/claude-opus-5-5")).toBeNull();
    expect(localEngineForModel("uncensored/kimi-k3-1-pro-abliterated")).toBeNull();
    expect(localEngineForModel(null)).toBeNull();
  });
});
