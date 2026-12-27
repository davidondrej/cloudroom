import { createFakePluginHost } from "@cloudroom/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import { initLogStore } from "./logs.js";
import { createTokenUsageCache, foldUsageEvents, parseTokenTotals, type RawUsageEventRow } from "./token-usage.js";

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (disposers.length > 0) await disposers.pop()!();
});

const tok = (inputTokens: number, cachedInputTokens: number, outputTokens: number) => ({
  tokenUsage: { total: { inputTokens, cachedInputTokens, cacheReadInputTokens: cachedInputTokens, cacheWriteInputTokens: 0, outputTokens } },
});

function makeCache(opts: {
  threadId: string;
  providerId: string;
  now: number;
  listEvents: (afterSeq: number) => RawUsageEventRow[] | Promise<RawUsageEventRow[]>;
  usageLimits?: () => Promise<Record<string, unknown>>;
  executionOptions?: () => Promise<{ models: Array<{ model: string; modelInfo?: { creditsPer1M?: { input: number; cachedInput?: number; output: number } } }> }>;
  tokenUsageTotal?: number;
}) {
  const thread = { id: opts.threadId, providerId: opts.providerId, updatedAt: opts.now, latestAttentionAt: opts.now };
  const { bb, harness } = createFakePluginHost({
    pluginId: "director",
    sdk: {
      threads: {
        list: async ({ archived }: { archived?: boolean } = {}) => (archived ? [] : [thread]) as never,
        get: async () => thread as never,
        events: { list: async ({ afterSeq }: { afterSeq?: string } = {}) => (await opts.listEvents(Number(afterSeq ?? 0))) as never },
      } as never,
      plugins: { experimental_discoverRpc: async () => [], callRpc: async () => { throw new Error("none"); } } as never,
      system: {
        usageLimits: opts.usageLimits ?? (async () => ({})),
        ...(opts.executionOptions ? { executionOptions: opts.executionOptions } : {}),
      } as never,
      cloudroom: { tokenUsage: async () => ({ total: opts.tokenUsageTotal ?? 0, threads: {} }) } as never,
    },
  });
  disposers.push(() => harness.dispose());
  return createTokenUsageCache(bb, initLogStore(bb, async () => {}).db);
}

describe("director token usage", () => {
  it("keeps Claude fresh input separate from cache reads, while Codex and Antigravity subtract", () => {
    expect(parseTokenTotals(tok(1000, 200, 50), "claude-code")).toEqual({ fresh: 1000, cached: 200, cacheWrite: 0, output: 50 });
    expect(parseTokenTotals(tok(1000, 200, 50), "codex")).toEqual({ fresh: 800, cached: 200, cacheWrite: 0, output: 50 });
    expect(parseTokenTotals(tok(1000, 200, 50), "acp-antigravity")).toEqual({ fresh: 800, cached: 200, cacheWrite: 0, output: 50 });
  });

  it("ignores account_switch operations and only switches provider on harness_switch", () => {
    const now = Date.now();
    const rows: RawUsageEventRow[] = [
      { seq: 1, createdAt: now, type: "client/turn/requested" },
      { seq: 2, createdAt: now, type: "system/operation", data: { operation: "account_switch", metadata: { from: "#1", to: "#3 - Ultra $200" } } },
      { seq: 3, createdAt: now, type: "client/turn/requested" },
      { seq: 4, createdAt: now, type: "thread/tokenUsage/updated", data: tok(500, 100, 20) },
      { seq: 5, createdAt: now, type: "system/operation", data: { operation: "harness_switch", metadata: { from: "claude-code", to: "codex" } } },
      { seq: 6, createdAt: now, type: "client/turn/requested" },
      { seq: 7, createdAt: now, type: "thread/tokenUsage/updated", data: tok(300, 100, 10) },
    ];
    const { entries } = foldUsageEvents(rows, "codex", null);
    expect(entries.map((e) => [e.providerId, e.turns, e.tokens])).toEqual([
      ["claude-code", 1, 0],
      ["claude-code", 1, 0],
      ["claude-code", 0, 620],
      ["codex", 1, 0],
      ["codex", 0, 310],
    ]);
  });

  it("persists synced deltas in SQLite across event pruning and returns null weeklyPercent when turns have 0 tokens", async () => {
    const now = Date.now();
    const usageLimits = async () => ({
      "acp-antigravity": { status: "ok", planLabel: "Ultra", windows: [{ label: "Weekly limit", usedPercent: 20, resetsAt: new Date(now + 864e5).toISOString() }] },
    });
    let storedRows: RawUsageEventRow[] = [
      { seq: 1, createdAt: now - 1000, type: "client/turn/requested" },
      { seq: 2, createdAt: now - 500, type: "thread/tokenUsage/updated", data: tok(1000, 400, 50) },
    ];
    const cache = makeCache({
      threadId: "thr_dir",
      providerId: "acp-antigravity",
      now,
      listEvents: (after) => storedRows.filter((r) => r.seq > after),
      usageLimits,
      tokenUsageTotal: 10000,
    });

    await cache.syncThread("thr_dir", "acp-antigravity");
    // Simulate pruning wiping earlier token events, followed by a new turn with no token event.
    storedRows = [{ seq: 3, createdAt: now, type: "client/turn/requested" }];
    cache.invalidate();
    const res = await cache.read("acp-antigravity", ["thr_dir"]);
    const agy = res.providers.find((p) => p.providerId === "acp-antigravity")!;
    expect(agy.turns7d).toBe(2);
    expect(agy.tokens7d).toBe(1050);
    expect(agy.weeklyPercent).not.toBeNull();

    // A separate thread with turns and 0 recorded tokens yields null weeklyPercent (never 0%).
    const cache2 = makeCache({
      threadId: "thr_zero",
      providerId: "acp-antigravity",
      now,
      listEvents: (after) => [{ seq: 1, createdAt: now, type: "client/turn/requested" }].filter((r) => r.seq > after),
      usageLimits,
      tokenUsageTotal: 10000,
    });
    const res2 = await cache2.read("acp-antigravity", ["thr_zero"]);
    expect(res2.providers[0]!.turns7d).toBe(1);
    expect(res2.providers[0]!.tokens7d).toBe(0);
    expect(res2.providers[0]!.weeklyPercent).toBeNull();
  });

  it("does not commit partial cursors when a page fetch fails mid-backfill", async () => {
    const now = Date.now();
    const rows: RawUsageEventRow[] = [
      ...Array.from({ length: 99 }, (_, i) => ({ seq: i + 1, createdAt: now - 2000, type: "client/turn/requested" })),
      { seq: 100, createdAt: now - 1500, type: "thread/tokenUsage/updated", data: tok(500, 100, 20) },
      { seq: 101, createdAt: now - 1000, type: "system/operation", data: { operation: "harness_switch", metadata: { from: "claude-code", to: "codex" } } },
      { seq: 102, createdAt: now - 500, type: "client/turn/requested" },
      { seq: 103, createdAt: now - 100, type: "thread/tokenUsage/updated", data: tok(300, 100, 10) },
    ];
    let failPage2 = true;
    const cache = makeCache({
      threadId: "thr_paged",
      providerId: "codex",
      now,
      listEvents: (after) => {
        if (after >= 100 && failPage2) throw new Error("transient network error");
        return rows.filter((r) => r.seq > after).slice(0, 100);
      },
    });

    expect((await cache.read("codex", ["thr_paged"])).providers).toEqual([]);

    failPage2 = false;
    cache.invalidate();
    const second = await cache.read("codex", ["thr_paged"]);
    expect(second.providers.find((p) => p.providerId === "claude-code")).toMatchObject({ turns7d: 99, tokens7d: 620 });
    expect(second.providers.find((p) => p.providerId === "codex")).toMatchObject({ turns7d: 1, tokens7d: 310 });
  });

  it("computes Uncensored credits on read after pre-sync switches, transient rate failures, and price updates", async () => {
    const now = Date.now();
    const rows: RawUsageEventRow[] = [
      { seq: 1, createdAt: now - 3000, type: "client/turn/requested", data: { execution: { model: "venice/qwen" } } },
      { seq: 2, createdAt: now - 2000, type: "thread/tokenUsage/updated", data: tok(1_000_000, 500_000, 100_000) },
      { seq: 3, createdAt: now - 1000, type: "system/operation", data: { operation: "harness_switch", metadata: { from: "uncensored", to: "codex" } } },
      { seq: 4, createdAt: now - 500, type: "client/turn/requested" },
    ];
    let rate: { input: number; cachedInput: number; output: number } | null = null;
    const cache = makeCache({
      threadId: "thr_unc",
      providerId: "codex",
      now,
      listEvents: (after) => rows.filter((r) => r.seq > after),
      executionOptions: async () => {
        if (!rate) throw new Error("offline");
        return { models: [{ model: "venice/qwen", modelInfo: { creditsPer1M: rate } }] };
      },
    });
    const todayCredits = (res: Awaited<ReturnType<typeof cache.read>>) =>
      res.providers.find((p) => p.providerId === "uncensored")?.days.at(-1)?.credits;

    expect(todayCredits(await cache.read("codex", ["thr_unc"]))).toBeNull();

    rate = { input: 2, cachedInput: 0.5, output: 10 };
    cache.invalidate();
    expect(todayCredits(await cache.read("codex", ["thr_unc"]))).toBeCloseTo(3.25);

    rate = { input: 4, cachedInput: 1, output: 20 };
    cache.invalidate();
    expect(todayCredits(await cache.read("codex", ["thr_unc"]))).toBeCloseTo(6.5);
  });
});
