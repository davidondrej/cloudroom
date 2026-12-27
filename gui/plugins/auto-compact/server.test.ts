import { createFakePluginHost, makeThreadResponse } from "@cloudroom/plugin-sdk/testing";
import { describe, expect, it, vi } from "vitest";
import { CONFIG_CHANGED_CHANNEL, createAutoCompactPlugin } from "./server.js";
import {
  TOKENS_MIN,
  evaluateAutoCompact,
  parseTokenInput,
  resolveCompactRule,
  type AutoCompactConfig,
} from "./src/config.js";

async function setup(opts?: {
  idleDelayMs?: number;
  defaultModel?: string | null;
  compactError?: Error | null;
  storedConfig?: unknown;
}) {
  let thread = makeThreadResponse({ id: "thr_1", providerId: "claude-code", status: "idle", latestAttentionAt: 1_000, lastReadAt: 1_000 });
  let usage: { usedTokens: number; modelContextWindow: number } | null = { usedTokens: 160_000, modelContextWindow: 200_000 };
  const compacted: string[] = [];
  const markedRead: string[] = [];

  const host = createFakePluginHost({
    pluginId: "auto-compact",
    sdk: {
      threads: {
        get: async () => thread,
        context: async () => ({ usage }) as never,
        defaultExecutionOptions: async () =>
          opts?.defaultModel === null ? (null as never) : ({ model: opts?.defaultModel ?? "claude-opus-5-5" } as never),
        compact: async ({ threadId }: { threadId: string }) => {
          compacted.push(threadId);
          if (opts?.compactError) throw opts.compactError;
          return { ok: true } as never;
        },
        markRead: async ({ threadId }: { threadId: string }) => {
          markedRead.push(threadId);
          return { ok: true } as never;
        },
      },
    },
  });

  if (opts?.storedConfig !== undefined) await host.bb.storage.kv.set("config", opts.storedConfig);
  await createAutoCompactPlugin({ idleDelayMs: opts?.idleDelayMs ?? 0 })(host.bb);

  async function idle(overrides: Parameters<typeof makeThreadResponse>[0] = {}, liveOverrides?: Partial<typeof thread>) {
    const t = makeThreadResponse({ id: "thr_1", providerId: "claude-code", status: "idle", latestAttentionAt: 1_000, ...overrides });
    thread = { ...t, ...liveOverrides };
    await host.harness.emitThreadEvent("thread.idle", { thread: t, lastAssistantText: null });
    return t;
  }

  return {
    ...host,
    compacted,
    markedRead,
    idle,
    setUsage: (next: typeof usage) => {
      usage = next;
    },
  };
}

describe("auto-compact config", () => {
  it("uses exact percent threshold and enforces token bounds", () => {
    const rule = { percent: 75, maxTokens: null };
    expect(evaluateAutoCompact(rule, { usedTokens: 149_000, modelContextWindow: 200_000 })).toEqual({ trigger: false });
    expect(evaluateAutoCompact(rule, { usedTokens: 150_000, modelContextWindow: 200_000 })).toEqual({ trigger: true, reason: "75% >= 75%" });
    expect(TOKENS_MIN).toBe(50_000);
    expect(parseTokenInput("49k")).toBeUndefined();
    expect(parseTokenInput("50k")).toBe(50_000);
    expect(evaluateAutoCompact({ percent: 75, maxTokens: 200_000 }, { usedTokens: 200_000, modelContextWindow: 1_000_000 }))
      .toEqual({ trigger: true, reason: "200k >= 200k" });
  });

  it("resolves precedence model > harness > default and respects Off overrides", () => {
    const config: AutoCompactConfig = {
      enabled: true,
      percent: 75,
      maxTokens: null,
      overrides: [
        { providerId: "claude-code", model: null, disabled: false, percent: 80, maxTokens: null },
        { providerId: "claude-code", model: "claude-opus-5-5", disabled: false, percent: null, maxTokens: 250_000 },
        { providerId: "codex", model: null, disabled: true, percent: null, maxTokens: null },
      ],
    };
    expect(resolveCompactRule(config, "claude-code", "claude-opus-5-5")).toEqual({ percent: null, maxTokens: 250_000 });
    expect(resolveCompactRule(config, "claude-code", "claude-sonnet-5")).toEqual({ percent: 80, maxTokens: null });
    expect(resolveCompactRule(config, "codex", "gpt-5")).toBeNull();
    expect(resolveCompactRule(config, "gemini", null)).toEqual({ percent: 75, maxTokens: null });
  });
});

describe("auto-compact plugin", () => {
  it("debounces idle, cancels on thread.active, and restores read state after compact", async () => {
    const t = await setup({ idleDelayMs: 30 });
    await t.harness.runCli(["on"]);

    vi.useFakeTimers();
    try {
      const first = await t.idle({ latestAttentionAt: 1_000, lastReadAt: 500 });
      await t.harness.emitThreadEvent("thread.active", { thread: { ...first, status: "active" } });
      await vi.advanceTimersByTimeAsync(60);
      expect(t.compacted).toEqual([]);

      await t.idle({ latestAttentionAt: 2_000, lastReadAt: 1_500 }, { lastReadAt: 2_000 });
      await vi.advanceTimersByTimeAsync(30);
    } finally {
      vi.useRealTimers();
    }
    await vi.waitFor(() => expect(t.compacted).toEqual(["thr_1"]));

    t.setUsage({ usedTokens: 40_000, modelContextWindow: 200_000 });
    await t.idle({ latestAttentionAt: 3_000, lastReadAt: 2_000 });
    expect(t.markedRead).toEqual(["thr_1"]);
  });

  it("pauses after a stalled compaction until config changes", async () => {
    const t = await setup();
    await t.harness.runCli(["on"]);
    await t.idle({ latestAttentionAt: 1_000 });
    await t.idle({ latestAttentionAt: 2_000 }); // post-compact still >75% -> stalls
    await t.idle({ latestAttentionAt: 3_000 }); // skipped while stalled
    expect(t.compacted).toEqual(["thr_1"]);

    await t.harness.runCli(["set", "--percent", "70"]);
    await t.idle({ latestAttentionAt: 4_000 });
    expect(t.compacted).toEqual(["thr_1", "thr_1"]);
  });

  it("fails closed when model overrides exist and model is unknown", async () => {
    const t = await setup({ defaultModel: null });
    await t.harness.runCli(["on"]);
    await t.harness.runCli(["set", "--provider", "claude-code", "--model", "claude-opus-5-5", "--disable"]);
    await t.idle();
    expect(t.compacted).toEqual([]);
  });

  it("caches Cloud cloudroom_unsupported rejections per harness", async () => {
    const err = Object.assign(new Error("Cloud compaction is not enabled for this harness."), { code: "cloudroom_unsupported" });
    const t = await setup({ compactError: err });
    await t.harness.runCli(["on"]);
    await t.idle({ id: "thr_c1", providerId: "codex", executionTarget: "cloud", latestAttentionAt: 1_000 });
    await t.idle({ id: "thr_c2", providerId: "codex", executionTarget: "cloud", latestAttentionAt: 2_000 });
    expect(t.compacted).toEqual(["thr_c1"]);
  });

  it("validates CLI flags, publishes config.changed, and falls back on corrupt storage", async () => {
    const t = await setup({ storedConfig: { enabled: "bad" } });
    expect((await t.harness.runCli(["set"])).exitCode).toBe(2);
    expect((await t.harness.runCli(["set", "--percent", "--json"])).exitCode).toBe(2);
    expect((await t.harness.runCli(["set", "--disable"])).exitCode).toBe(2);

    const saved = await t.harness.runCli(["set", "--percent", "80", "--json"]);
    expect(saved.exitCode).toBe(0);
    expect(JSON.parse(saved.stdout)).toMatchObject({ enabled: false, percent: 80 });
    expect(t.harness.realtimeSignals.some((s) => s.channel === CONFIG_CHANGED_CHANNEL)).toBe(true);
  });
});
