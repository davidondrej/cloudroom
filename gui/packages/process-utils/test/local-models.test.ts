import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { connect, Socket } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FALLBACK_STARTER_LOCAL_MODELS,
  detectLocalInference,
  downloadLocalModel,
  ensureLocalEngineForModel,
  ensureManagedLlamaRunning,
  ensurePinnedManagedGguf,
  fetchStarterLocalModels,
  LocalModelLoadError,
  findDetectedStarterModel,
  isLocalBaseUrl,
  isLocalProviderId,
  isValidStarterLocalModel,
  listOllamaManifestModels,
  localEngineForModel,
  managedLlamaContextWindow,
  managedLlamaWindowCap,
  parseLmStudioRuntimes,
  startLocalEngine,
  stopManagedLlamaServer,
  streamToFile,
  stripLocalHermesConfigYaml,
  syncHermesLocalProvidersConfig,
  syncLmStudioGgufFallbacks,
  verifyLocalModelLoadable,
  type LocalInferenceState,
} from "../src/local-models.js";

vi.mock("node:net", async (importOriginal) => {
  const net = await importOriginal<typeof import("node:net")>();
  return { ...net, connect: vi.fn(() => new net.Socket()) };
});

// Node's homedir() ignores worker-local environment changes in Vitest's thread pool.
vi.mock("node:os", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:os")>(),
  homedir: () => process.env.HOME!,
}));

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cloudroom-local-models-"));
  tempDirs.push(dir);
  return dir;
}

// Keep the developer's LM Studio port out of the default-port fixtures.
let testHome: string;
beforeEach(() => {
  testHome = makeTmpDir();
  vi.stubEnv("HOME", testHome);
  vi.stubEnv("USERPROFILE", testHome);
});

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

  it("requires every starter entry to pin its commit and SHA-256", () => {
    const base = FALLBACK_STARTER_LOCAL_MODELS[0]!;
    const { revision: _revision, ...noRevision } = base;
    const { sha256: _sha256, ...noSha256 } = base;
    const { ollamaSha256: _ollama, ...noOllama } = base;
    expect(isValidStarterLocalModel(noRevision)).toBe(false);
    expect(isValidStarterLocalModel(noSha256)).toBe(false);
    expect(isValidStarterLocalModel({ ...base, revision: "main" })).toBe(false);
    expect(isValidStarterLocalModel({ ...base, sha256: base.sha256.toUpperCase() })).toBe(false);
    expect(isValidStarterLocalModel({ ...base, ollamaSha256: ["not-a-hash"] })).toBe(false);
    expect(isValidStarterLocalModel({ ...base, ollamaSha256: Array(17).fill(base.sha256) })).toBe(false);
    expect(isValidStarterLocalModel(noOllama)).toBe(true);
  });

  it("ships the same pinned catalog on the website and in the app", () => {
    const web = JSON.parse(
      readFileSync(new URL("../../../../web/public/local-models.json", import.meta.url), "utf8"),
    ) as unknown[];
    expect(web).toEqual(FALLBACK_STARTER_LOCAL_MODELS);
    expect(web.every(isValidStarterLocalModel)).toBe(true);
  });

  it("drops website catalog entries without pins and uses the built-in list", async () => {
    const unpinned = FALLBACK_STARTER_LOCAL_MODELS.map(
      ({ revision: _revision, sha256: _sha256, ollamaSha256: _ollama, ...rest }) => rest,
    );
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(unpinned));
    const models = await fetchStarterLocalModels(64);
    expect(models.map((m) => m.sha256)).toEqual(FALLBACK_STARTER_LOCAL_MODELS.map((m) => m.sha256));
  });

  describe("pinned GGUF for the built-in engine", () => {
    const bytes = Buffer.from("pinned gguf bytes");
    const sha256 = createHash("sha256").update(bytes).digest("hex");

    function setup() {
      const root = makeTmpDir();
      const home = makeTmpDir();
      vi.stubEnv("ROOM_LOCAL_MODELS_DIR", root);
      vi.stubEnv("HOME", home);
      vi.stubEnv("USERPROFILE", home);
      const model = { ...FALLBACK_STARTER_LOCAL_MODELS[0]!, sha256, sizeGb: 0.001 };
      const urls: string[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        urls.push(String(input));
        return new Response(bytes, { status: 200 });
      });
      const lmStudioCopy = (modelsDir = join(home, ".lmstudio", "models")) => {
        const dir = join(modelsDir, ...model.hfRepo.split("/"));
        mkdirSync(dir, { recursive: true });
        return join(dir, model.ggufFile);
      };
      return { model, dest: join(root, "models", model.ggufFile), home, urls, lmStudioCopy };
    }

    it("downloads the file at the pinned commit and keeps it only when its SHA-256 matches", async () => {
      const { model, dest, urls } = setup();
      await ensurePinnedManagedGguf(model, () => {});
      expect(urls).toEqual([
        `https://huggingface.co/${model.hfRepo}/resolve/${model.revision}/${model.ggufFile}`,
      ]);
      expect(readFileSync(dest)).toEqual(bytes);

      rmSync(dest);
      await expect(ensurePinnedManagedGguf({ ...model, sha256: "0".repeat(64) }, () => {})).rejects.toThrow(
        /checksum mismatch/iu,
      );
      expect(existsSync(dest)).toBe(false);
    });

    it("reuses a file already in place only when it matches the pin", async () => {
      const { model, dest, urls } = setup();
      mkdirSync(join(dest, ".."), { recursive: true });
      writeFileSync(dest, bytes);
      await ensurePinnedManagedGguf(model, () => {});
      expect(urls).toHaveLength(0);

      writeFileSync(dest, "swapped upstream");
      await ensurePinnedManagedGguf(model, () => {});
      expect(urls).toHaveLength(1);
      expect(readFileSync(dest)).toEqual(bytes);
    });

    it.skipIf(process.platform === "win32")("links LM Studio's copy only when it matches the pin", async () => {
      const { model, dest, home, urls, lmStudioCopy } = setup();
      const bad = lmStudioCopy();
      writeFileSync(bad, "swapped upstream");
      await ensurePinnedManagedGguf(model, () => {});
      expect(urls).toHaveLength(1);
      expect(lstatSync(dest).isSymbolicLink()).toBe(false);
      expect(readFileSync(bad, "utf8")).toBe("swapped upstream");

      rmSync(dest);
      // LM Studio's models folder can be moved in its settings.
      const moved = join(home, "elsewhere");
      writeFileSync(join(home, ".lmstudio", "settings.json"), JSON.stringify({ downloadsFolder: moved }));
      writeFileSync(lmStudioCopy(moved), bytes);
      await ensurePinnedManagedGguf(model, () => {});
      expect(urls).toHaveLength(1);
      expect(lstatSync(dest).isSymbolicLink()).toBe(true);
    });
  });

  describe.skipIf(process.platform === "win32")("LM Studio one-click downloads", () => {
    const bytes = Buffer.from("pinned gguf bytes");
    const model = {
      ...FALLBACK_STARTER_LOCAL_MODELS[0]!,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      sizeGb: 0.001,
    };
    const key = "gemma-4-e4b-uncensored-hauhaucs-aggressive";

    /**
     * Fakes LM Studio with its home moved by ~/.lmstudio-home-pointer and its models folder moved
     * in settings. Hugging Face serves `served`. `lms ls --json` lists `others`, plus the model once
     * its file is in place and `lms ls` ran `listedFrom` times.
     */
    function fakeLmStudio(served: Buffer, others: Array<{ modelKey: string; path: string }> = [], listedFrom = 1) {
      const home = makeTmpDir();
      vi.stubEnv("HOME", home);
      vi.stubEnv("ROOM_LOCAL_MODELS_DIR", makeTmpDir());
      const lmHome = join(home, "lm-home");
      mkdirSync(lmHome, { recursive: true });
      writeFileSync(join(home, ".lmstudio-home-pointer"), `${lmHome}\n`);
      writeFileSync(join(lmHome, "settings.json"), JSON.stringify({ downloadsFolder: join(home, "models") }));
      const folder = join(home, "models", ...model.hfRepo.split("/"));
      const bin = makeTmpDir();
      const lmsCalls = join(bin, "calls.txt");
      const listed = JSON.stringify([...others, { modelKey: key, path: `${model.hfRepo}/${model.ggufFile}` }]);
      writeFileSync(
        join(bin, "lms"),
        [
          "#!/bin/sh",
          `echo "$@" >> "${lmsCalls}"`,
          'if [ "$1" = runtime ]; then echo "llama.cpp-linux-x86_64 1.0.0"; exit 0; fi',
          `if [ "$1" = ls ] && [ -f "${join(folder, model.ggufFile)}" ] && [ "$(grep -c '^ls' "${lmsCalls}")" -ge ${listedFrom} ]; then echo '${listed}'; exit 0; fi`,
          `if [ "$1" = ls ]; then echo '${JSON.stringify(others)}'; fi`,
          "exit 0",
        ].join("\n"),
        { mode: 0o755 },
      );
      vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH ?? ""}`);
      const urls: string[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = new URL(String(input));
        urls.push(url.href);
        if (url.hostname === "huggingface.co") return new Response(new Uint8Array(served), { status: 200 });
        if (url.port !== "1234") return new Response("not found", { status: 404 });
        if (url.pathname === "/api/v1/models") return Response.json({ models: [] });
        if (url.pathname === "/v1/models") return Response.json({ data: [] });
        if (url.pathname === "/v1/chat/completions") return Response.json({ choices: [] });
        return new Response("not found", { status: 404 });
      });
      return { folder, urls, lmsCalls };
    }

    it("puts the pinned file in LM Studio's models folder and never runs lms get", async () => {
      const { folder, urls, lmsCalls } = fakeLmStudio(bytes);
      await expect(downloadLocalModel(model, { engine: "lmstudio" })).resolves.toEqual({
        engine: "lmstudio",
        modelId: key,
      });
      expect(readFileSync(join(folder, model.ggufFile))).toEqual(bytes);
      expect(urls).toContain(`https://huggingface.co/${model.hfRepo}/resolve/${model.revision}/${model.ggufFile}`);
      expect(readFileSync(lmsCalls, "utf8")).not.toMatch(/^get\b/mu);
    });

    it("keeps nothing from a download that fails the pin, and moves to the built-in engine", async () => {
      const { folder } = fakeLmStudio(Buffer.from("swapped upstream"));
      const progress: string[] = [];
      await expect(
        downloadLocalModel(model, { engine: "lmstudio", onProgress: (p) => progress.push(p.detail) }),
      ).rejects.toThrow();
      expect(existsSync(join(folder, model.ggufFile))).toBe(false);
      expect(existsSync(join(folder, `${model.ggufFile}.part`))).toBe(false);
      expect(progress.some((d) => /checksum mismatch.*built-in engine/u.test(d))).toBe(true);
    });

    it("leaves a copy the user already had, even when it does not match", async () => {
      const { folder, urls } = fakeLmStudio(bytes);
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, model.ggufFile), "an older download");
      await expect(downloadLocalModel(model, { engine: "lmstudio" })).rejects.toThrow();
      expect(readFileSync(join(folder, model.ggufFile), "utf8")).toBe("an older download");
      expect(urls.some((url) => url.includes("huggingface.co"))).toBe(false);
    });

    it("waits for the model made from this exact file, not another model that appeared first", async () => {
      fakeLmStudio(bytes, [{ modelKey: "someone-elses-model", path: "someone/else/model.gguf" }], 2);
      await expect(downloadLocalModel(model, { engine: "lmstudio" })).resolves.toMatchObject({ modelId: key });
    });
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

  it("matches a 4-space Hermes providers block and keeps the user's own lmstudio", async () => {
    const file = join(makeTmpDir(), "config.yaml");
    const user =
      "providers:\n    lmstudio:\n        base_url: http://127.0.0.1:1234/v1\n";
    writeFileSync(file, user);
    const detection = sampleDetection();
    detection.models.push({
      ...detection.models[0]!,
      id: "qwen3-8b",
      engine: "lmstudio",
      baseUrl: "http://127.0.0.1:1234/v1",
    });

    await syncHermesLocalProvidersConfig(detection, file);
    const synced = readFileSync(file, "utf8");
    expect(synced).toBe(
      `${user}    # cloudroom-local-start\n    ollama:\n        name: ollama\n        base_url: http://127.0.0.1:11434/v1\n        api_key: ollama\n        discover_models: true\n        models:\n            - qwen3:8b\n    # cloudroom-local-end\n`,
    );
    expect(stripLocalHermesConfigYaml(synced)).toBe("providers:\n");
  });

  it("treats a quoted Hermes provider key as the user's own", async () => {
    const file = join(makeTmpDir(), "config.yaml");
    writeFileSync(file, "providers:\n  'ollama':\n    base_url: http://x/v1\n");
    expect(await syncHermesLocalProvidersConfig(sampleDetection(), file)).toBe(
      false,
    );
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

  interface OllamaBlobs {
    model: string;
    config: string;
    others: string[];
  }

  const OLLAMA_MANIFEST = "application/vnd.docker.distribution.manifest.v2+json";

  /** The blobs Hugging Face serves Ollama for FALLBACK_STARTER_LOCAL_MODELS[0]: other layers first, the config last. */
  function pinnedOllamaBlobs(): OllamaBlobs {
    const starter = FALLBACK_STARTER_LOCAL_MODELS[0]!;
    const pins = starter.ollamaSha256 ?? [];
    return { model: starter.sha256, config: pins.at(-1)!, others: pins.slice(0, -1) };
  }

  /** The manifest Hugging Face serves Ollama for these blobs. */
  function ollamaManifest(blobs: OllamaBlobs) {
    return {
      schemaVersion: 2,
      mediaType: OLLAMA_MANIFEST,
      config: { mediaType: "application/vnd.docker.container.image.v1+json", digest: `sha256:${blobs.config}`, size: 1 },
      layers: [
        { mediaType: "application/vnd.ollama.image.model", digest: `sha256:${blobs.model}`, size: 1 },
        ...blobs.others.map((digest) => ({ mediaType: "application/vnd.ollama.image.template", digest: `sha256:${digest}`, size: 1 })),
      ],
    };
  }

  /** Writes a manifest for the tag in Ollama's current or older manifest folder. Returns its path. */
  function writeOllamaManifest(
    modelsDir: string,
    tag: string,
    manifest: object,
    folder: "manifests-v2" | "manifests" = "manifests-v2",
  ): string {
    const colon = tag.lastIndexOf(":");
    const file = join(modelsDir, folder, ...tag.slice(0, colon).split("/"), tag.slice(colon + 1));
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, JSON.stringify(manifest));
    return file;
  }

  /**
   * Stores a pull the way current Ollama does: the manifest as a blob (which can be older than the
   * pull), a link to it in manifests-v2 (a copy on Windows), and a downgrade anchor in manifests.
   */
  function storeOllamaPull(modelsDir: string, tag: string, blobs: OllamaBlobs): void {
    const manifest = ollamaManifest(blobs);
    const bytes = Buffer.from(JSON.stringify(manifest));
    const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    const blob = join(modelsDir, "blobs", digest.replace(":", "-"));
    mkdirSync(join(blob, ".."), { recursive: true });
    writeFileSync(blob, bytes);
    const old = new Date(Date.now() - 60_000);
    utimesSync(blob, old, old);
    const link = writeOllamaManifest(modelsDir, tag, manifest);
    if (process.platform !== "win32") {
      rmSync(link);
      symlinkSync(blob, link);
    }
    writeOllamaManifest(
      modelsDir,
      tag,
      { ...manifest, layers: [...manifest.layers, { mediaType: OLLAMA_MANIFEST, digest, size: bytes.length }] },
      "manifests",
    );
  }

  /**
   * Fakes Ollama; `show` is the model's /api/show reply. A pull stores `pulled` (by default the
   * pinned blobs of FALLBACK_STARTER_LOCAL_MODELS[0]; null stores nothing), then runs `afterPull`.
   * `listed` are the models Ollama has; null leaves the list out. `deleteStatus` answers /api/delete.
   * Change `options` to change later requests. Returns the request bodies by path.
   */
  function fakeOllama(
    show: object,
    onShow?: () => void,
    options: {
      pulled?: OllamaBlobs | null;
      listed?: string[] | null;
      failPull?: boolean;
      afterPull?: (modelsDir: string) => void;
      deleteStatus?: number;
    } = {},
  ): Map<string, unknown> {
    vi.stubEnv("ROOM_LOCAL_MODELS_DIR", makeTmpDir());
    const ollamaModels = makeTmpDir();
    vi.stubEnv("OLLAMA_MODELS", ollamaModels);
    const starter = FALLBACK_STARTER_LOCAL_MODELS[0]!;
    const bodies = new Map<string, unknown>();
    // What Ollama has: a pull adds the model, a delete that works removes it.
    const installed = new Set(options.listed ?? []);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (typeof init?.body === "string") bodies.set(path, JSON.parse(init.body));
      if (path === "/api/tags") {
        // Answers (so Ollama counts as running) but without a model list.
        if (options.listed === null) return Response.json({});
        return Response.json({ models: [...installed].map((name) => ({ name })) });
      }
      if (path === "/api/version") return Response.json({ version: "0.40.16" });
      if (path === "/api/delete") {
        const status = options.deleteStatus ?? 200;
        if (status === 200) installed.delete(starter.ollamaTag);
        return new Response(null, { status });
      }
      if (path === "/api/pull") {
        const pulled = options.pulled === undefined ? pinnedOllamaBlobs() : options.pulled;
        if (pulled) {
          storeOllamaPull(ollamaModels, starter.ollamaTag, pulled);
          installed.add(starter.ollamaTag);
        }
        options.afterPull?.(ollamaModels);
        if (!options.failPull) return new Response('{"status":"success"}\n');
        // The connection breaks (as when the download is cancelled) after Ollama stored the model.
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"status":"pulling"}\n'));
              controller.error(new Error("connection reset"));
            },
          }),
        );
      }
      if (path === "/api/show") {
        onShow?.();
        return Response.json(show);
      }
      if (path === "/api/generate") return Response.json({ done: true, done_reason: "load" });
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

  it("deletes an Ollama pull that is not all pinned, or that breaks off, and moves to the built-in engine", async () => {
    const model = FALLBACK_STARTER_LOCAL_MODELS[0]!;
    const pinned = pinnedOllamaBlobs();
    const cases: Array<[OllamaBlobs | null, boolean]> = [
      [{ ...pinned, model: "e".repeat(64) }, false],
      [{ ...pinned, others: [...pinned.others, "f".repeat(64)] }, false],
      [{ ...pinned, config: "f".repeat(64) }, false],
      [null, false],
      [pinned, true],
    ];
    for (const [pulled, failPull] of cases) {
      vi.restoreAllMocks();
      const progress: string[] = [];
      const bodies = fakeOllama({ parameters: "" }, undefined, { pulled, failPull });
      await expect(
        downloadLocalModel(model, { engine: "ollama", onProgress: (p) => progress.push(p.detail) }),
      ).rejects.toThrow();
      expect(bodies.get("/api/delete")).toEqual({ model: model.ollamaTag, name: model.ollamaTag });
      expect(bodies.has("/api/create")).toBe(false);
      expect(progress.some((d) => /built-in engine/u.test(d))).toBe(true);
    }
  });

  it("checks only the manifests Ollama wrote for this pull, and all of them", async () => {
    const model = FALLBACK_STARTER_LOCAL_MODELS[0]!;
    const pinned = pinnedOllamaBlobs();
    const old = new Date(Date.now() - 60_000);
    const unchecked = { mediaType: OLLAMA_MANIFEST, digest: `sha256:${"f".repeat(64)}`, size: 1 };
    const tampered: Array<(modelsDir: string) => void> = [
      // A pinned manifest from earlier (another Ollama, or an old pull) does not vouch for this pull.
      (dir) => {
        rmSync(join(dir, "manifests-v2"), { recursive: true, force: true });
        rmSync(join(dir, "manifests"), { recursive: true, force: true });
        utimesSync(writeOllamaManifest(dir, model.ollamaTag, ollamaManifest(pinned)), old, old);
      },
      // Ollama's older folder must hold pinned blobs too.
      (dir) => writeOllamaManifest(dir, model.ollamaTag, ollamaManifest({ ...pinned, model: "e".repeat(64) }), "manifests"),
      // A downgrade anchor may name only a manifest that was checked.
      (dir) => {
        const manifest = ollamaManifest(pinned);
        writeOllamaManifest(dir, model.ollamaTag, { ...manifest, layers: [...manifest.layers, unchecked] }, "manifests");
      },
      // A manifest list makes Ollama load another manifest.
      (dir) => writeOllamaManifest(dir, model.ollamaTag, { ...ollamaManifest(pinned), manifests: [unchecked] }, "manifests"),
    ];
    for (const afterPull of tampered) {
      vi.restoreAllMocks();
      const bodies = fakeOllama({ parameters: "" }, undefined, { afterPull });
      await expect(downloadLocalModel(model, { engine: "ollama" })).rejects.toThrow();
      expect(bodies.has("/api/delete")).toBe(true);
      expect(bodies.has("/api/create")).toBe(false);
    }
  });

  it("hides a pull whose check failed until Ollama confirms it is gone, then pulls and checks it again", async () => {
    const model = FALLBACK_STARTER_LOCAL_MODELS[0]!;
    const pinned = pinnedOllamaBlobs();
    const options = { pulled: { ...pinned, model: "e".repeat(64) }, deleteStatus: 500 };
    const bodies = fakeOllama({ parameters: "" }, undefined, options);
    await expect(downloadLocalModel(model, { engine: "ollama" })).rejects.toThrow();
    const listed = async () => (await detectLocalInference()).models.some((m) => m.id === model.ollamaTag);
    // Ollama still has the rejected model: detection hides it and "Use" refuses it.
    expect(await listed()).toBe(false);
    await expect(verifyLocalModelLoadable("ollama", model.ollamaTag, { starter: model })).rejects.toThrow(
      LocalModelLoadError,
    );
    // The next download does not trust it: it pulls the model again and checks it.
    bodies.clear();
    Object.assign(options, { pulled: pinned, deleteStatus: 200 });
    await expect(downloadLocalModel(model, { engine: "ollama" })).resolves.toMatchObject({ engine: "ollama" });
    expect(bodies.has("/api/pull")).toBe(true);
    expect(await listed()).toBe(true);
  });

  it("uses an Ollama model the user already has as it is, without pulling over it", async () => {
    const model = FALLBACK_STARTER_LOCAL_MODELS[0]!;
    const bodies = fakeOllama({ parameters: "" }, undefined, { listed: [model.ollamaTag.toUpperCase()] });
    await expect(downloadLocalModel(model, { engine: "ollama" })).resolves.toEqual({
      engine: "ollama",
      modelId: model.ollamaTag,
    });
    expect(bodies.has("/api/pull")).toBe(false);
    expect(bodies.has("/api/delete")).toBe(false);
  });

  it("does not pull when Ollama does not list its models or runs on another computer", async () => {
    const model = FALLBACK_STARTER_LOCAL_MODELS[0]!;
    let bodies = fakeOllama({ parameters: "" }, undefined, { listed: null });
    await expect(downloadLocalModel(model, { engine: "ollama" })).rejects.toThrow();
    expect(bodies.has("/api/pull")).toBe(false);

    vi.restoreAllMocks();
    bodies = fakeOllama({ parameters: "" });
    vi.stubEnv("OLLAMA_HOST", "http://192.168.1.20:11434");
    await expect(downloadLocalModel(model, { engine: "ollama" })).rejects.toThrow();
    expect(bodies.has("/api/pull")).toBe(false);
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
    // Ollama's output cap is half the context up to 16k, not a quarter of it (#4111, #4372).
    expect(state.models.find((m) => m.id === "gemma4:e4b")?.maxTokens).toBe(
      16384,
    );
    expect(state.models.find((m) => m.id === "tiny:4k")?.maxTokens).toBe(2048);
  });

  it("leaves room for Pi's prompt in small local windows (#4372)", async () => {
    vi.stubEnv("ROOM_LOCAL_MODELS_DIR", makeTmpDir());
    const data = [2048, 4096, 8191, 8192, 16384, 32768, 131072].map((n_ctx) => ({
      id: `model-${n_ctx}`,
      meta: { n_ctx },
    }));
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
      String(input).endsWith(":9931/v1/models")
        ? Response.json({ data })
        : new Response(null, { status: 404 }),
    );
    const { models } = await detectLocalInference();
    const llama = models.filter((m) => m.engine === "llamacpp");
    expect(llama.map((m) => m.maxTokens)).toEqual([
      1024, 2048, 4095, 4096, 8192, 16384, 16384,
    ]);
  });

  it("lists only the first shard of each split GGUF on the managed llama.cpp router", async () => {
    vi.stubEnv("ROOM_LOCAL_MODELS_DIR", makeTmpDir());
    const data = [
      { id: "chat-00002-of-00002" },
      { id: "chat-00001-of-00002" },
      { id: "reason-00001-of-00003.gguf" },
      { id: "reason-00003-of-00003.gguf" },
      { id: "single.gguf" },
    ];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
      String(input).endsWith(":9931/v1/models")
        ? Response.json({ data })
        : new Response(null, { status: 404 }),
    );
    const { models } = await detectLocalInference();
    expect(models.filter((m) => m.engine === "llamacpp").map((m) => m.id)).toEqual([
      "chat-00001-of-00002", "reason-00001-of-00003.gguf", "single.gguf",
    ]);
  });

  it.each([
    [1235, 1235],
    [65536, 1234],
  ])("uses LM Studio's server port for local threads (configured %i)", async (port, expected) => {
    vi.stubEnv("ROOM_LOCAL_MODELS_DIR", testHome);
    vi.stubEnv("PATH", testHome);
    const config = join(testHome, ".lmstudio", ".internal");
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, "http-server-config.json"), JSON.stringify({ port }));
    writeFileSync(join(testHome, "lms"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const baseUrl = `http://127.0.0.1:${expected}/v1`;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (input === `${baseUrl}/models`) return Response.json({ data: [{ id: "gemma-4" }] });
      if (input === `${baseUrl}/chat/completions`) return Response.json({ choices: [] });
      return new Response(null, { status: 404 });
    });

    await expect(ensureLocalEngineForModel("lmstudio/gemma-4")).resolves.toBe("lmstudio");
    const { models } = await detectLocalInference();
    expect(models.find((m) => m.engine === "lmstudio")?.baseUrl).toBe(baseUrl);
    await verifyLocalModelLoadable("lmstudio", "gemma-4");
  });

  it("uses localModelMaxTokens in the LM Studio OpenAI-compatible fallback", async () => {
    vi.stubEnv("ROOM_LOCAL_MODELS_DIR", makeTmpDir());
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.port === "1234" && url.pathname === "/v1/models") {
        return Response.json({ data: [{ id: "qwen3-32b" }] });
      }
      return new Response(null, { status: 404 });
    });
    const { models } = await detectLocalInference();
    const lm = models.find((m) => m.engine === "lmstudio" && m.id === "qwen3-32b");
    expect(lm?.contextWindow).toBe(32768);
    expect(lm?.maxTokens).toBe(16384);
  });

  const managedCtx = managedLlamaContextWindow();
  it("reports the context a local server runs with, not the model's trained size", async () => {
    vi.stubEnv("ROOM_LOCAL_MODELS_DIR", makeTmpDir());
    const urls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(String(input));
      const route = `${url.port}${url.pathname}`;
      urls.push(route);
      // A current llama-server started with -c 32768.
      if (route === "8080/v1/models") {
        return Response.json({
          data: [
            { id: "new.gguf", meta: { n_ctx: 32768, n_ctx_train: 262144 } },
            { id: "max.gguf", meta: { n_ctx: 0 }, max_model_len: 65536 },
            { id: "mlx-model", owned_by: "mlx_lm", context_length: 1048576 },
            { id: "vllm-8080", owned_by: "vllm", context_length: 65536 },
            {
              id: "vllm-zero",
              owned_by: "vllm",
              meta: { n_ctx: 0 },
              context_length: 65536,
            },
            { id: "nomic-embed-text" },
            { id: " " },
          ],
        });
      }
      // Unloaded siblings need /props even when the loaded model lists a size.
      if (route === "9931/v1/models") {
        return Response.json({
          data: [
            { id: "loaded.gguf", meta: {}, max_model_len: 131072 },
            { id: "unloaded.gguf", meta: null },
            { id: "no-meta.gguf" },
            { id: "other-mlx", owned_by: "MLX-community", meta: { n_ctx: 0 } },
          ],
        });
      }
      if (route === "9931/props")
        return Response.json({ default_generation_settings: { n_ctx: 65536 } });
      if (route === "8000/v1/models") {
        return Response.json({
          data: [
            { id: "vllm-model", max_model_len: 16384 },
            { id: "vllm-2", context_length: 65536 },
            { id: "vllm-3", max_model_len: 0, context_length: 65536 },
            { id: "vllm-8000", owned_by: "vllm", context_length: 65536 },
            { id: "mlx-8000", owned_by: "mlx_lm", context_length: 1048576 },
          ],
        });
      }
      if (route === "1234/api/v1/models") {
        return Response.json({
          models: [
            {
              key: "lms-loaded",
              max_context_length: 262144,
              loaded_instances: [
                { id: "lms-loaded", config: { context_length: 4096 } },
              ],
            },
          ],
        });
      }
      return new Response("not found", { status: 404 });
    });

    const state = await detectLocalInference();
    const ctx = (id: string) =>
      state.models.find((m) => m.id === id)?.contextWindow;
    expect([
      ctx("new.gguf"),
      ctx("max.gguf"),
      ctx("loaded.gguf"),
      ctx("unloaded.gguf"),
      ctx("no-meta.gguf"),
      ctx("vllm-model"),
      ctx("lms-loaded"),
    ]).toEqual([32768, 65536, 131072, 65536, 65536, 16384, 4096]);
    expect(urls.filter((url) => url.endsWith("/props"))).toEqual([
      "9931/props",
    ]);
    expect(ctx("mlx-model")).toBe(262144);
    expect(ctx("mlx-8000")).toBe(262144);
    expect(ctx("vllm-8080")).toBe(65536);
    expect(ctx("vllm-8000")).toBe(65536);
    expect(ctx("vllm-zero")).toBe(managedCtx);
    expect(ctx("other-mlx")).toBe(managedCtx);
    expect(ctx("vllm-2")).toBe(65536);
    expect(ctx("vllm-3")).toBe(managedCtx);
    // LM Studio reloads at another size, so only servers fixed at start mark their window.
    const marked = state.models.filter((m) => m.runtimeContext).map((m) => m.id);
    expect(marked.sort()).toEqual([
      "loaded.gguf",
      "max.gguf",
      "new.gguf",
      "no-meta.gguf",
      "unloaded.gguf",
      "vllm-model",
    ]);
  });

  it.each([
    ["9931", 65536, 0, 65536, true],
    ["9931", 0, 131072, 131072, true],
    ["8080", undefined, 0, managedCtx, undefined],
    ["8080", 0, 0, managedCtx, undefined],
    ["8080", 0, 65536.5, 4096, undefined, 4096],
    ["9931", undefined, 131072, 131072, true],
    ["9931", undefined, 0, managedCtx, undefined],
    ["9931", 65536.5, 0, managedCtx, undefined],
  ])(
    "discovers llama.cpp on %s with meta.n_ctx %s and /props n_ctx %s",
    async (serverPort, n_ctx, props, expected, runtime, train = 1048576) => {
      vi.stubEnv("ROOM_LOCAL_MODELS_DIR", makeTmpDir());
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const { port, pathname } = new URL(String(input));
        if (port === serverPort && pathname === "/v1/models") {
          return Response.json({
            data: [{ id: "test.gguf", meta: { n_ctx, n_ctx_train: train } }],
          });
        }
        if (port === serverPort && pathname === "/props")
          return Response.json({
            default_generation_settings: { n_ctx: props },
          });
        return new Response(null, { status: 404 });
      });
      const { models } = await detectLocalInference();
      const model = models.find((m) => m.id === "test.gguf");
      expect(model?.contextWindow).toBe(expected);
      expect(model?.runtimeContext).toBe(runtime);
    },
  );

  it("reads the size a newer llama.cpp router gives a model with a pinned --ctx-size (#4372)", async () => {
    const dir = makeTmpDir();
    vi.stubEnv("ROOM_LOCAL_MODELS_DIR", dir);
    let build_info: string | undefined;
    const router = (id: string, args: string[], context_length: number) => ({
      id,
      owned_by: "llamacpp",
      context_length,
      status: { value: "unloaded", args: ["llama-server", ...args] },
    });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const { port, pathname } = new URL(String(input));
      const props = {
        role: "router",
        build_info,
        default_generation_settings: { n_ctx: 0 },
      };
      if (pathname === "/props") return Response.json(props);
      if (pathname !== "/v1/models") return new Response(null, { status: 404 });
      const ours = router("ours", ["--ctx-size", `${managedCtx}`], managedCtx);
      if (port === "9931") return Response.json({ data: [ours] });
      if (port !== "8080") return new Response(null, { status: 404 });
      const data = [
        router("pinned", ["--ctx-size", "131072", "--parallel", "2"], 65536),
        router("unpinned", [], 1048576), // --fit may shrink it at load
        router("zero", ["--ctx-size", "0"], 1048576),
        router("trained", ["--ctx-size", "65536"], 1048576), // mislabeled build
      ];
      return Response.json({ data });
    });
    const windows = async (build?: string) => {
      build_info = build;
      const { models } = await detectLocalInference();
      return Object.fromEntries(
        models.map((m) => [m.id, [m.contextWindow, m.runtimeContext]]),
      );
    };
    const guess = [managedCtx, undefined];
    expect(await windows("b13515-3e3b48794")).toEqual({
      ours: [managedCtx, true],
      pinned: [65536, true],
      unpinned: guess,
      zero: guess,
      trained: guess,
    });
    // Older builds list the trained size there, and one built without Git can't tell.
    for (const build of ["b13514-d01252fb5", "b0-unknown", undefined]) {
      expect(await windows(build)).toEqual({
        ours: guess,
        pinned: guess,
        unpinned: guess,
        zero: guess,
        trained: guess,
      });
    }
    // A step-down ours hasn't restarted for yet wins, as every restart uses it.
    writeFileSync(join(dir, "llama-server.ctx-size"), `${managedCtx / 2}\n`);
    const { ours } = await windows("b13759-fb64e154a");
    expect(ours).toEqual([managedCtx / 2, true]);
  });

  it("reads the smaller window our llama.cpp server starts with, for its endpoint only (#4372)", () => {
    const dir = makeTmpDir();
    vi.stubEnv("ROOM_LOCAL_MODELS_DIR", dir);
    const managed = "http://127.0.0.1:9931/v1";
    const cap = { contextWindow: 4096, maxTokens: 2048 };
    writeFileSync(join(dir, "llama-server.ctx-size"), "4096\n");
    expect(managedLlamaWindowCap(managed)).toEqual(cap); // stopped: the next start uses it
    // A pid file left by a crash, with no process behind it, changes nothing.
    writeFileSync(join(dir, "llama-server.pid"), "2147483646\n");
    expect(managedLlamaWindowCap(managed)).toEqual(cap);
    expect(managedLlamaWindowCap("http://127.0.0.1:8080/v1")).toBeNull();
    writeFileSync(join(dir, "llama-server.ctx-size"), `${managedCtx}\n`);
    expect(managedLlamaWindowCap(managed)).toBeNull(); // no smaller cap
  });

  it("gives Hermes the llama.cpp window it runs with, but no guess and none it refuses on ours (#4279)", async () => {
    vi.stubEnv("ROOM_LOCAL_MODELS_DIR", makeTmpDir());
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(String(input));
      const route = `${url.port}${url.pathname}`;
      // Cloudroom's router (--ctx-size 32768) with nothing loaded reports no window.
      if (route === "9931/v1/models") return Response.json({ data: [{ id: "managed.gguf" }] });
      // A user's router reports only the trained size, and 0 in /props.
      if (route === "8080/v1/models") {
        return Response.json({
          data: [{ id: "user.gguf", context_length: 1048576, meta: { n_ctx_train: 1048576 } }],
        });
      }
      if (route === "8080/props")
        return Response.json({ default_generation_settings: { n_ctx: 0 } });
      return new Response("not found", { status: 404 });
    });
    const file = join(makeTmpDir(), "config.yaml");
    const state = await detectLocalInference();
    await syncHermesLocalProvidersConfig(state, file);
    // Hermes refuses windows under 64K, and the user can't restart our server with a bigger one.
    expect(readFileSync(file, "utf8")).toContain(
      "    models:\n      - managed.gguf\n      - user.gguf\n",
    );

    // The user restarts theirs with -c 32768 (Hermes then says how to fix it) and ours gets 64K+.
    state.models = state.models.map((m) => ({
      ...m,
      contextWindow: m.id === "user.gguf" ? 32768 : 65536,
      runtimeContext: true,
    }));
    await syncHermesLocalProvidersConfig(state, file);
    expect(readFileSync(file, "utf8")).toContain(
      "      - id: managed.gguf\n        context_length: 65536\n      - id: user.gguf\n        context_length: 32768\n",
    );
  });

  it("tells apart models that share a name within one engine (#4054)", async () => {
    vi.stubEnv("ROOM_LOCAL_MODELS_DIR", makeTmpDir());
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(String(input));
      const route = `${url.port}${url.pathname}`;
      const lms = (key: string, display_name: string) => ({
        key,
        display_name,
        loaded_instances: [{}],
      });
      if (route === "1234/api/v1/models") {
        return Response.json({
          models: [
            lms("qwen/qwen3-coder-30b@4bit", "Qwen3 Coder 30B"),
            lms("qwen/qwen3-coder-30b@8bit", "Qwen3 Coder 30B"),
            lms("mlx/qwen3-coder-30b@8bit", "Qwen3 Coder 30B"),
            lms("qwen/qwen3-coder-30b", "Qwen3 Coder 30B"),
            lms("google/gemma-3-12b", "Gemma 3 12B"),
          ],
        });
      }
      if (route === "8000/v1/models")
        return Response.json({ data: [{ id: "Gemma 3 12B" }] });
      return new Response("not found", { status: 404 });
    });

    const state = await detectLocalInference();
    const names = state.models.map((m) => [`${m.engine}:${m.id}`, m.name]);
    expect(Object.fromEntries(names)).toMatchObject({
      "lmstudio:qwen/qwen3-coder-30b@4bit": "Qwen3 Coder 30B @4bit",
      "lmstudio:qwen/qwen3-coder-30b@8bit":
        "Qwen3 Coder 30B (qwen/qwen3-coder-30b@8bit)",
      "lmstudio:mlx/qwen3-coder-30b@8bit":
        "Qwen3 Coder 30B (mlx/qwen3-coder-30b@8bit)",
      "lmstudio:qwen/qwen3-coder-30b": "Qwen3 Coder 30B (qwen/qwen3-coder-30b)",
      "lmstudio:google/gemma-3-12b": "Gemma 3 12B",
      "vllm:Gemma 3 12B": "Gemma 3 12B",
    });
  });

  it("recognizes LAN endpoints without treating numeric hostname prefixes as IP addresses", () => {
    for (const host of ["gpu.local", "host.docker.internal", "10.1.2.3", "172.31.0.1", "[::ffff:127.0.0.1]", "[fd00::1]"]) {
      expect(isLocalBaseUrl(`http://${host}/v1`), host).toBe(true);
    }
    for (const host of ["10.api.example.org", "127.api.example.org", "172.32.0.1"]) {
      expect(isLocalBaseUrl(`https://${host}/v1`), host).toBe(false);
    }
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

  /** A stopped Ollama on this computer with `llama3.2:3b` on disk. Returns its folder. */
  function stoppedLocalOllama(): string {
    const root = makeTmpDir();
    // Windows finds commands only by their PATHEXT extension.
    if (process.platform === "win32") {
      writeFileSync(join(root, "ollama.cmd"), '@type nul > "%~dp0ollama.ran"\r\n');
    } else {
      writeFileSync(join(root, "ollama"), '#!/bin/sh\ntouch "$0.ran"\n', {
        mode: 0o755,
      });
    }
    const library = join(root, "manifests", "registry.ollama.ai", "library");
    mkdirSync(join(library, "llama3.2"), { recursive: true });
    writeFileSync(join(library, "llama3.2", "3b"), "{}");
    vi.stubEnv("PATH", `${root}${delimiter}${process.env.PATH ?? ""}`);
    vi.stubEnv("OLLAMA_MODELS", root);
    vi.stubEnv("ROOM_LOCAL_MODELS_DIR", makeTmpDir());
    return root;
  }
  const ollamaModels = async () =>
    (await detectLocalInference()).models.filter((m) => m.engine === "ollama");
  const ollamaIds = async () => (await ollamaModels()).map((m) => m.id);

  it("only inspects changed Ollama tags again and still reads the live context", async () => {
    vi.stubEnv("ROOM_LOCAL_MODELS_DIR", makeTmpDir());
    vi.stubEnv("OLLAMA_HOST", "127.0.0.1");
    const models = Array.from({ length: 24 }, (_, i) => ({ name: `chat:${i}`, digest: `v${i}` }));
    let context = 4096;
    const shown: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/tags") return Response.json({ models });
      if (path === "/api/ps") return Response.json({ models: [{ name: "chat:0", context_length: context }] });
      if (path === "/api/show") {
        shown.push(JSON.parse(String(init?.body)).name);
        return Response.json({ capabilities: ["completion", "vision"] });
      }
      return new Response(null, { status: 404 });
    });

    await ollamaModels();
    expect(shown).toHaveLength(24);
    shown.length = 0;
    context = 8192;
    expect((await ollamaModels())[0]).toMatchObject({ contextWindow: 8192, vision: true });
    expect(shown).toEqual([]);
    models[1]!.digest = "updated";
    await ollamaModels();
    expect(shown).toEqual(["chat:1"]);
  });

  it.skipIf(process.platform === "win32")("starts a new Windows Ollama install but prefers PATH", async () => {
    const root = stoppedLocalOllama();
    const installed = join(root, "Programs", "Ollama");
    const programs = join(root, "Program Files");
    const marker = join(root, "started");
    for (const dir of [installed, join(programs, "Ollama"), root]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "ollama.exe"), '#!/bin/sh\necho "$0 $1" > "$OLLAMA_MODELS/started"\n', { mode: 0o755 });
    }
    vi.stubEnv("LOCALAPPDATA", root);
    vi.stubEnv("ProgramFiles", programs);
    vi.stubEnv("OLLAMA_HOST", "127.0.0.1");
    vi.stubEnv("PATHEXT", ".exe");
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      if (!existsSync(marker)) throw new Error("ECONNREFUSED");
      return Response.json({ models: [] });
    });
    const platform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      for (const [path, expected] of [["", installed], [root, root]] as const) {
        vi.stubEnv("PATH", path);
        await expect(startLocalEngine("ollama")).resolves.toBe(true);
        expect(readFileSync(marker, "utf8").trim()).toBe(`${join(expected, "ollama.exe")} serve`);
        rmSync(marker);
      }
      vi.stubEnv("PATH", "");
      vi.stubEnv("LOCALAPPDATA", undefined);
      expect(await ollamaIds()).toEqual(["llama3.2:3b"]);
    } finally {
      Object.defineProperty(process, "platform", { value: platform });
    }
  });

  it.each([
    ["127.0.0.1", "http://127.0.0.1:11434"],
    ["http://127.0.0.1/", "http://127.0.0.1"],
    ["0.0.0.0", "http://127.0.0.1:11434"],
    ["http://0.0.0.0", "http://0.0.0.0"],
    ["[::]", "http://[::1]:11434"],
    ["localhost", "http://localhost:11434"],
    ["[::1]", "http://[::1]:11434"],
    ["127.0.0.1:80", "http://127.0.0.1:80"],
    ["https://localhost", "https://localhost"],
  ])("uses the Ollama port for probes and Hermes with OLLAMA_HOST=%s", async (host, origin) => {
    const config = join(stoppedLocalOllama(), "config.yaml");
    vi.stubEnv("OLLAMA_HOST", host);
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));

    await syncHermesLocalProvidersConfig(await detectLocalInference(), config);
    expect(readFileSync(config, "utf8")).toContain(`${origin}/v1`);
    expect(fetch).toHaveBeenCalledWith(`${origin}/api/tags`, expect.anything());
  });

  it("waits longer for a remote Ollama, keeps its last list when it misses, and never lists this disk", async () => {
    const root = stoppedLocalOllama();
    vi.stubEnv("OLLAMA_HOST", "10.20.30.40:11434");
    const down = async (): Promise<string[]> => {
      throw new Error("ECONNREFUSED");
    };
    // Slower than the 450 ms a local probe waits, and the 800 ms a local start waits, as over a VPN.
    const slow = (ms: number, names: string[]) => () =>
      new Promise<string[]>((resolve) => setTimeout(resolve, ms, names));
    let tags = down;
    let stall = false;
    const requests: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.host !== "10.20.30.40:11434") throw new Error("ECONNREFUSED");
      requests.push(url.pathname);
      if (url.pathname === "/api/tags") {
        const names = await tags();
        init?.signal?.throwIfAborted();
        return Response.json({ models: names.map((name) => ({ name })) });
      }
      if (stall) {
        init?.signal?.throwIfAborted();
        return new Promise((_, reject) =>
          init?.signal?.addEventListener("abort", () =>
            reject(init.signal?.reason),
          ),
        );
      }
      return Response.json({
        capabilities: ["completion"],
        model_info: { "x.context_length": 8192 },
      });
    });

    expect(await ollamaIds()).toEqual([]);
    tags = slow(600, ["qwen3:32b"]);
    expect(await ollamaIds()).toEqual(["qwen3:32b"]);
    tags = down;
    expect(await ollamaIds()).toEqual(["qwen3:32b"]);
    // Callers at the same time share one probe.
    tags = slow(600, ["qwen3:8b"]);
    requests.length = 0;
    const both = await Promise.all([ollamaIds(), ollamaIds()]);
    expect(both).toEqual([["qwen3:8b"], ["qwen3:8b"]]);
    expect(requests.filter((path) => path === "/api/tags")).toHaveLength(1);
    // A stalled /api/ps and /api/show end at one deadline, and the model keeps its details.
    tags = async () => ["qwen3:8b"];
    stall = true;
    const startedAt = Date.now();
    const stalled = await ollamaModels();
    const stalledAt = Date.now();
    expect(stalledAt - startedAt).toBeLessThan(4_500);
    expect(stalled.map((m) => [m.id, m.contextWindow])).toEqual([
      ["qwen3:8b", 8192],
    ]);
    // After a missed deadline, probes answer from the list without waiting, until the window ends.
    requests.length = 0;
    expect(await ollamaIds()).toEqual(["qwen3:8b"]);
    expect(requests).toEqual([]);
    vi.spyOn(Date, "now").mockReturnValue(stalledAt + 31_000);
    tags = down;
    expect(await ollamaIds()).toEqual(["qwen3:8b"]);
    expect(requests).toContain("/api/tags");
    vi.mocked(Date.now).mockRestore();
    // Sending a prompt checks the remote Ollama answers, and never starts one here.
    stall = false;
    tags = slow(900, []);
    await expect(startLocalEngine("ollama")).resolves.toBe(true);
    expect(existsSync(join(root, "ollama.ran"))).toBe(false);
    vi.stubEnv("OLLAMA_HOST", "http://10.20.30.41:11434");
    expect(await ollamaIds()).toEqual([]);
  }, 15_000);

  const lanAddress = Object.values(networkInterfaces())
    .flat()
    .find((a) => a?.family === "IPv4" && !a.internal)?.address;
  it.skipIf(!lanAddress)(
    "treats an OLLAMA_HOST on this computer's own address as local",
    async () => {
      stoppedLocalOllama();
      vi.stubEnv("OLLAMA_HOST", `${lanAddress}:11434`);
      vi.spyOn(globalThis, "fetch").mockRejectedValue(
        new Error("ECONNREFUSED"),
      );
      expect(await ollamaIds()).toEqual(["llama3.2:3b"]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps a busy llama-server when its model list times out and starts one when stopped",
    async () => {
      const root = makeTmpDir();
      vi.stubEnv("ROOM_LOCAL_MODELS_DIR", root);
      mkdirSync(join(root, "bin"));
      mkdirSync(join(root, "models"));
      writeFileSync(join(root, "models", "m.gguf"), "");
      writeFileSync(join(root, "bin", "llama-server"), "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
      const pidFile = join(root, "llama-server.pid");
      vi.mocked(connect).mockImplementationOnce(() => {
        const socket = new Socket();
        setImmediate(() => socket.emit("connect"));
        return socket;
      });
      vi.spyOn(globalThis, "fetch")
        .mockImplementationOnce((_, init) => new Promise((_, reject) =>
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
        ))
        .mockResolvedValueOnce(Response.json({ data: [] }))
        .mockImplementation(async () => {
          if (!existsSync(pidFile)) throw new Error("ECONNREFUSED");
          return Response.json({ data: [] });
        });
      try {
        await expect(ensureManagedLlamaRunning()).resolves.toBe(true);
        expect(existsSync(pidFile)).toBe(false);
        await expect(ensureManagedLlamaRunning()).resolves.toBe(true);
        expect(existsSync(pidFile)).toBe(true);
      } finally {
        await stopManagedLlamaServer();
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "spawns one llama-server when starts overlap",
    async () => {
      const root = makeTmpDir();
      vi.stubEnv("ROOM_LOCAL_MODELS_DIR", root);
      mkdirSync(join(root, "bin"));
      mkdirSync(join(root, "models"));
      writeFileSync(join(root, "models", "m.gguf"), "");
      const spawnLog = join(root, "spawns.log");
      writeFileSync(
        join(root, "bin", "llama-server"),
        `#!/bin/sh\necho $$ >> "${spawnLog}"\nexec sleep 30\n`,
        { mode: 0o755 },
      );
      // The fake server answers once its pid is recorded.
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        if (
          String(input).includes(":9931/") &&
          existsSync(join(root, "llama-server.pid"))
        )
          return Response.json({ data: [] });
        throw new Error("ECONNREFUSED");
      });
      const spawned = () => readFileSync(spawnLog, "utf8").trim().split("\n");
      try {
        const starts = [new AbortController(), new AbortController()].map((c) =>
          startLocalEngine("llamacpp", c.signal),
        );
        await expect(Promise.all(starts)).resolves.toEqual([true, true]);
        expect(spawned()).toHaveLength(1);
      } finally {
        await stopManagedLlamaServer();
        for (const pid of existsSync(spawnLog) ? spawned() : []) {
          try {
            process.kill(Number(pid), "SIGKILL");
          } catch {}
        }
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "shutdown ends a slow llama-server start at once, and no start spawns after it",
    async () => {
      const root = makeTmpDir();
      vi.stubEnv("ROOM_LOCAL_MODELS_DIR", root);
      mkdirSync(join(root, "bin"));
      mkdirSync(join(root, "models"));
      writeFileSync(join(root, "models", "m.gguf"), "");
      const spawnLog = join(root, "spawns.log");
      writeFileSync(
        join(root, "bin", "llama-server"),
        `#!/bin/sh\necho $$ >> "${spawnLog}"\nexec sleep 30\n`,
        { mode: 0o755 },
      );
      // The fake server never answers, like a slow model load.
      vi.spyOn(globalThis, "fetch").mockRejectedValue(
        new Error("ECONNREFUSED"),
      );
      // A fresh module, since shutdown is final for the module that sees it.
      vi.resetModules();
      const lm = await import("../src/local-models.js");
      const spawned = () =>
        existsSync(spawnLog)
          ? readFileSync(spawnLog, "utf8").trim().split("\n")
          : [];
      try {
        const starts = [new AbortController(), new AbortController()].map((c) =>
          lm.startLocalEngine("llamacpp", c.signal),
        );
        await vi.waitFor(() => expect(spawned()).toHaveLength(1), {
          timeout: 5_000,
        });
        const shutdownAt = Date.now();
        await lm.shutdownManagedLlamaServer();
        expect(Date.now() - shutdownAt).toBeLessThan(2_000);
        expect(() => process.kill(Number(spawned()[0]), 0)).toThrow();
        await expect(Promise.all(starts)).resolves.toEqual([false, false]);
        await expect(lm.ensureManagedLlamaRunning()).resolves.toBe(false);
        expect(spawned()).toHaveLength(1);
      } finally {
        for (const pid of spawned()) {
          try {
            process.kill(Number(pid), "SIGKILL");
          } catch {}
        }
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "never stops a program that took over a stale llama-server pid",
    async () => {
      const root = makeTmpDir();
      vi.stubEnv("ROOM_LOCAL_MODELS_DIR", root);
      const other = spawn("sleep", ["30"], { stdio: "ignore" });
      const pidFile = join(root, "llama-server.pid");
      writeFileSync(pidFile, `${other.pid}\n`);
      // Written before a crash or reboot, long before this program started.
      const writtenAt = new Date(Date.now() - 60_000);
      utimesSync(pidFile, writtenAt, writtenAt);
      try {
        await stopManagedLlamaServer();
        expect(other.exitCode === null && other.signalCode === null).toBe(true);
        expect(existsSync(pidFile)).toBe(false);
      } finally {
        other.kill("SIGKILL");
      }
    },
  );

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

  it.skipIf(process.platform === "win32")(
    "strips Cloudroom thread attribution env vars when invoking lms, ollama, and llama-server (#4059)",
    async () => {
      const root = makeTmpDir();
      const bin = join(root, "bin");
      mkdirSync(bin);
      mkdirSync(join(root, "models"));
      writeFileSync(join(root, "models", "m.gguf"), "");
      const envLog = join(root, "env.log");
      const makeFake = (name: string, extra = "") => {
        writeFileSync(
          join(bin, name),
          [
            "#!/bin/sh",
            `printf '%s:%s:%s:%s:%s\\n' "${name} $*" "\${ROOM_THREAD_ID:-}" "\${ROOM_SERVER_URL:-}" "\${ROOM_PROJECT_ID:-}" "\${BB_THREAD_ID:-}" >> "${envLog}"`,
            `touch "${join(root, `${name}.started`)}"`,
            extra,
          ].join("\n"),
          { mode: 0o755 },
        );
      };
      makeFake(
        "lms",
        'if [ "$1" = runtime ]; then echo "llama.cpp-linux-x86_64 1.0.0"; fi',
      );
      makeFake("ollama");
      makeFake("llama-server", "exec sleep 30");

      vi.stubEnv("ROOM_LOCAL_MODELS_DIR", root);
      vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH ?? ""}`);
      vi.stubEnv("ROOM_THREAD_ID", "thr_h8avjfwqgf");
      vi.stubEnv("ROOM_SERVER_URL", "http://127.0.0.1:39886");
      vi.stubEnv("ROOM_PROJECT_ID", "proj_zwsw4fhxys");
      vi.stubEnv("BB_THREAD_ID", "thr_legacy");

      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes(":1234/") && existsSync(join(root, "lms.started"))) {
          return url.includes("/api/v1/models")
            ? Response.json({ models: [] })
            : Response.json({ data: [] });
        }
        if (
          url.includes(":11434/") &&
          existsSync(join(root, "ollama.started"))
        ) {
          return Response.json({ models: [] });
        }
        if (
          url.includes(":9931/") &&
          existsSync(join(root, "llama-server.started"))
        ) {
          return Response.json({ data: [] });
        }
        throw new Error("ECONNREFUSED");
      });

      try {
        await expect(
          startLocalEngine("lmstudio", new AbortController().signal),
        ).resolves.toBe(true);
        await expect(
          startLocalEngine("ollama", new AbortController().signal),
        ).resolves.toBe(true);
        await expect(
          startLocalEngine("llamacpp", new AbortController().signal),
        ).resolves.toBe(true);
        await detectLocalInference();

        const lines = readFileSync(envLog, "utf8").trim().split("\n");
        expect(lines.some((line) => line.startsWith("lms server start:"))).toBe(
          true,
        );
        expect(lines.some((line) => line.startsWith("lms runtime ls:"))).toBe(
          true,
        );
        expect(lines.some((line) => line.startsWith("ollama serve:"))).toBe(
          true,
        );
        expect(lines.some((line) => line.startsWith("llama-server "))).toBe(
          true,
        );
        for (const line of lines) {
          expect(line).toMatch(/:{4}$/u);
        }
      } finally {
        await stopManagedLlamaServer().catch(() => {});
      }
    },
  );
});
