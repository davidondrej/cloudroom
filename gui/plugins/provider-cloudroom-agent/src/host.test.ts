import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  CATALOG_REFRESH_MS,
  createCloudroomHostStore,
  DEFAULT_BASE_URL,
  FALLBACK_PI_MODELS,
  PI_PROVIDER,
} from "./catalog.ts";

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), "cloudroom-host-test-"));
}

test("cached sign-in grants update token without overwriting a live /v1/models catalog", async () => {
  const dir = makeTempDir();
  try {
    let clock = 1_000_000;
    const liveModels = [
      { id: "deepseek-v4.1-flash-1214", name: "DeepSeek V4.1 Flash 1214" },
      { id: "glm-5.4", name: "GLM 5.4" },
      { id: "new-frontier-model", name: "New Frontier" },
      // The website lists the retired Auto for older apps only.
      { id: "cloudroom-agent", name: "DeepSeek V4.1 Flash 1214 (was Auto)" },
    ];
    const liveInfo = { "glm-5.4": { creator: "zai" }, "new-frontier-model": { creator: "newlab", zeroDataRetention: false } };
    let fetches = 0;
    const store = createCloudroomHostStore({
      now: () => clock,
      fetch: async () => {
        fetches++;
        return new Response(JSON.stringify({ baseUrl: DEFAULT_BASE_URL, models: liveModels, modelInfo: liveInfo }), { status: 200 });
      },
    });

    store.init(dir);
    await store.refreshCatalog(dir);
    assert.equal(fetches, 1);

    // Next turn sends a 24h-cached grant with an older model list and a fresh token.
    store.applyGrant(dir, {
      token: "cra_fresh_token",
      baseUrl: DEFAULT_BASE_URL,
      models: FALLBACK_PI_MODELS,
      modelInfo: { "gpt-6.2-sol": { creator: "openai" } },
    });

    const auth = JSON.parse(readFileSync(join(dir, "auth.json"), "utf8"));
    assert.equal(auth[PI_PROVIDER].key, "cra_fresh_token");
    const models = JSON.parse(readFileSync(join(dir, "models.json"), "utf8")).providers[PI_PROVIDER].models;
    assert.deepEqual(models.map((m: { id: string }) => m.id), ["deepseek-v4.1-flash-1214", "glm-5.4", "new-frontier-model"]);
    const meta = JSON.parse(readFileSync(join(dir, "model-meta.json"), "utf8"));
    assert.deepEqual(meta.modelInfo["new-frontier-model"], { creator: "newlab", zeroDataRetention: false });

    // External disk overwrite is still repaired on the next live refresh (no stale in-memory cache).
    writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { [PI_PROVIDER]: { baseUrl: DEFAULT_BASE_URL, models: FALLBACK_PI_MODELS } } }));
    clock += CATALOG_REFRESH_MS + 1;
    await store.refreshCatalog(dir);
    assert.equal(fetches, 2);
    const repaired = JSON.parse(readFileSync(join(dir, "models.json"), "utf8")).providers[PI_PROVIDER].models;
    assert.deepEqual(repaired.map((m: { id: string }) => m.id), ["deepseek-v4.1-flash-1214", "glm-5.4", "new-frontier-model"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("init upgrades a stale models.json that lacks adaptive thinking flags on Claude 5.5", () => {
  const dir = makeTempDir();
  try {
    writeFileSync(
      join(dir, "models.json"),
      JSON.stringify({
        providers: {
          [PI_PROVIDER]: {
            name: "Cloudroom",
            baseUrl: DEFAULT_BASE_URL,
            api: "anthropic-messages",
            models: [
              { id: "cloudroom-agent", name: "Auto", compat: { allowEmptySignature: true } },
              { id: "claude-opus-5.5", name: "Claude Opus 5.5", compat: { allowEmptySignature: true } },
            ],
          },
        },
      }),
    );
    const store = createCloudroomHostStore();
    store.init(dir);
    const models = JSON.parse(readFileSync(join(dir, "models.json"), "utf8")).providers[PI_PROVIDER].models;
    for (const id of ["claude-opus-5.5", "claude-sonnet-5.5"]) {
      const m = models.find((x: { id: string }) => x.id === id);
      assert.equal(m.compat.forceAdaptiveThinking, true);
      assert.equal(m.compat.supportsTemperature, false);
      assert.equal(m.thinkingLevelMap.off, null);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
