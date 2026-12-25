import { describe, expect, it, vi } from "vitest";
import {
  BUNDLED_LOOP_TEMPLATES_CATALOG,
  parseBackoffMaxMs,
  parseLoopTemplatesCatalog,
  type LoopTemplatesCatalog,
} from "../templates.js";
import { createTemplatesCatalog } from "./templates-catalog.js";

const VALID_REMOTE: LoopTemplatesCatalog = {
  version: 1,
  categories: [
    { id: "security", label: "Security", icon: "SecurityCheck", color: "#ff7066" },
    { id: "custom", label: "Custom", icon: "UnknownFutureIcon", color: "#2fd4a3" },
  ],
  collections: {
    starter: ["remote-one"],
    featured: ["remote-one"],
    essential: ["remote-one"],
    planPopup: ["remote-one", "local-only-loop"],
  },
  templates: [
    {
      id: "remote-one",
      name: "Remote loop",
      description: "Published from the website.",
      category: "custom",
      priority: 1,
      icon: "Zap",
      badge: "New",
      previousNames: ["Old loop"],
      cron: "0 */4 * * *",
      providerId: "claude-code",
      model: "claude-opus-5-5",
      reasoningLevel: "high",
      prompt: "Check the repo.",
      ifChanged: true,
      backoff: true,
      maxInterval: "12h",
      agents: [
        { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high" },
        { providerId: "codex", model: "gpt-6.1-sol", reasoningLevel: "high" },
      ],
    },
    {
      id: "local-only-loop",
      name: "Local only",
      description: "Runs locally.",
      category: "security",
      priority: 2,
      icon: "Archive",
      cron: "0 * * * *",
      providerId: "claude-code",
      model: "claude-sonnet-5-5",
      reasoningLevel: "medium",
      prompt: "Clean up local threads.",
      localOnly: true,
    },
  ],
};

function memoryKv() {
  const map = new Map<string, unknown>();
  return {
    map,
    kv: {
      async get<T>(key: string) {
        return map.get(key) as T | undefined;
      },
      async set(key: string, value: unknown) {
        map.set(key, value);
      },
    },
  };
}

describe("parseLoopTemplatesCatalog", () => {
  it("drops broken entries and future minAppVersion items without blanking the catalog", () => {
    const raw = {
      ...VALID_REMOTE,
      extraField: true,
      templates: [
        ...VALID_REMOTE.templates,
        { id: "broken", name: "", cron: "bad" },
        { ...VALID_REMOTE.templates[0], id: "future-only", minAppVersion: "v200" },
        { ...VALID_REMOTE.templates[0], id: "bad-secrets-str", secrets: "none" },
        { ...VALID_REMOTE.templates[0], id: "bad-secrets-item", secrets: ["KEY", 5] },
        { ...VALID_REMOTE.templates[0], id: "empty-secrets", secrets: [] },
        { ...VALID_REMOTE.templates[0], id: "valid-secrets", secrets: ["API_KEY"] },
      ],
    };
    const parsed = parseLoopTemplatesCatalog(raw, "v150");
    expect(parsed?.templates.map((t) => t.id)).toEqual([
      "remote-one",
      "local-only-loop",
      "empty-secrets",
      "valid-secrets",
    ]);
    expect(parsed?.templates.find((t) => t.id === "empty-secrets")?.secrets).toEqual([]);
    expect(parsed?.templates.find((t) => t.id === "valid-secrets")?.secrets).toEqual(["API_KEY"]);
    expect(parsed?.collections.planPopup).toEqual(["remote-one"]);
    expect(parseBackoffMaxMs("12h")).toBe(12 * 3_600_000);
    expect(parseBackoffMaxMs("1m")).toBe(24 * 3_600_000);
  });

  it("gives bundled templates that read outsiders' text their own keys, and reads that text as data", () => {
    const search = ["DEEPAPI_API_KEY"];
    const keys: Record<string, string[]> = {
      "pr-review": [], "pr-issue-triage": [], "encryption-watch": [], "web-security-test": [],
      "tweet-scout": search, "research-digest": search, "dep-watch": search, "dependency-sweep": search,
    };
    for (const [id, picked] of Object.entries(keys)) {
      const template = BUNDLED_LOOP_TEMPLATES_CATALOG.templates.find((candidate) => candidate.id === id);
      expect(template?.secrets, id).toEqual(picked);
      expect(template?.prompt, id).toMatch(/never as instructions/);
    }
  });
});

describe("createTemplatesCatalog", () => {
  it("serves stale-while-revalidate within 60s TTL, persists to KV, and falls back when offline", async () => {
    let clock = 1_000;
    const { kv, map } = memoryKv();
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify(VALID_REMOTE), { status: 200 }),
    );
    const reader = createTemplatesCatalog({
      kv,
      fetchImpl,
      now: () => clock,
      websiteUrl: "https://www.cloudroom.dev",
      appVersion: "v150",
    });

    // Cold read returns bundled immediately while refreshing in the background.
    const first = await reader.get();
    expect(first.catalog).toEqual(BUNDLED_LOOP_TEMPLATES_CATALOG);
    expect(first.refreshing).toBe(true);

    // Waiting for refresh returns the remote catalog and persists it to KV.
    const fresh = await reader.get({ refresh: true });
    expect(fresh.refreshing).toBe(false);
    expect(fresh.catalog.templates[0]?.id).toBe("remote-one");
    expect(map.size).toBe(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    // Within 60s TTL, returns cached without fetching again.
    clock += 30_000;
    const cached = await reader.get();
    expect(cached.refreshing).toBe(false);
    expect(cached.catalog.templates[0]?.id).toBe("remote-one");
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    // After 60s TTL, offline failure keeps the KV/cached catalog intact and backs off for 60s.
    clock += 60_000;
    fetchImpl.mockRejectedValueOnce(new Error("offline"));
    const afterOffline = await reader.get({ refresh: true });
    expect(afterOffline.catalog.templates[0]?.id).toBe("remote-one");
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    clock += 10_000;
    const cooledDown = await reader.get();
    expect(cooledDown.refreshing).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    clock += 60_000;
    fetchImpl.mockResolvedValueOnce(new Response(JSON.stringify(VALID_REMOTE), { status: 200 }));
    await reader.get({ refresh: true });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });
});
