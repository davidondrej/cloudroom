import { createFakePluginHost } from "@cloudroom/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBackupLoginPlugin } from "./server.js";
import type { AccountEntry } from "./src/policy.js";

function makeAccount(
  id: string,
  overrides: Partial<AccountEntry> = {},
): AccountEntry {
  return {
    id,
    name: `Account ${id}`,
    email: `${id}@example.com`,
    inUse: false,
    needsSignIn: false,
    signedOut: false,
    localSignedOut: false,
    limitedUntil: null,
    windows: [],
    ...overrides,
  };
}

function makeTurnEvent(overrides: Record<string, unknown> = {}) {
  return {
    threadId: "thr_1",
    requestId: "req_1",
    turnId: "turn_1",
    errorInfo: { category: "rate-limit", providerCode: null, httpStatusCode: 429 },
    inputAccepted: false,
    rateLimits: {
      providerId: "claude-code",
      status: "blocked",
      reachedReason: "five_hour",
      windows: [
        {
          label: "5h",
          providerKey: "five_hour",
          resetsAtMs: 1_700_003_600_000,
          status: "blocked",
        },
      ],
    },
    attemptNumber: 1,
    interruptionReason: null,
    turnStartedBeforeBoot: false,
    ...overrides,
  };
}

function makeRequestRow(requestId: string, model: string) {
  return {
    id: `ev_${requestId}`,
    type: "client/turn/requested",
    data: {
      requestId,
      execution: { model },
      request: { method: "turn/start", params: {} },
    },
  };
}

function setupHarness(args: {
  accounts: () => Promise<AccountEntry[]> | AccountEntry[];
  threads: Record<string, { id: string; providerId: string; executionTarget?: string }>;
  threadEvents?: Record<string, Array<{ id: string; type: string; data: unknown }>>;
  onUse?: (input: Record<string, unknown>) => void;
  now?: () => number;
  minDelayMs?: number;
  maxDelayMs?: number;
  cooldownMs?: number;
}) {
  const used: Array<Record<string, unknown>> = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "backup-login",
    sdk: {
      threads: {
        get: async ({ threadId }: { threadId: string }) =>
          (args.threads[threadId] ?? null) as never,
        events: {
          list: async ({ threadId }: { threadId: string }) =>
            (args.threadEvents?.[threadId] ?? []) as never,
        },
      },
      plugins: {
        callRpc: async ({ pluginId, method, input }: { pluginId: string; method: string; input: unknown }) => {
          expect(pluginId).toBe("accounts");
          if (method === "accounts.list") return await args.accounts();
          if (method === "accounts.use") {
            const payload = input as Record<string, unknown>;
            used.push(payload);
            args.onUse?.(payload);
            return null;
          }
          throw new Error(`unexpected rpc ${method}`);
        },
      } as never,
    },
  });

  const plugin = createBackupLoginPlugin({
    minDelayMs: args.minDelayMs ?? 15_000,
    maxDelayMs: args.maxDelayMs ?? 45_000,
    cooldownMs: args.cooldownMs ?? 10 * 60_000,
    now: args.now,
    rand: () => 0.5,
  });

  return { bb, harness, used, plugin };
}

describe("backup-login plugin", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("does nothing until risk is accepted and the provider is enabled", async () => {
    vi.useFakeTimers();
    const now = 1_700_000_000_000;
    const accounts = [
      makeAccount("a", { inUse: true, limitedUntil: now + 60_000 }),
      makeAccount("b"),
    ];
    const { bb, harness, used, plugin } = setupHarness({
      accounts: () => accounts,
      threads: { thr_1: { id: "thr_1", providerId: "claude-code", executionTarget: "local" } },
      now: () => now,
    });
    await plugin(bb);

    await harness.emitThreadEvent("turn.failed", makeTurnEvent() as never);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(used).toHaveLength(0);

    const saved = (await harness.callRpc("setConfig", {
      riskAccepted: false,
      providers: { "claude-code": true, codex: false, "acp-cursor": false, "acp-antigravity": false },
    })) as { config: { riskAccepted: boolean; providers: Record<string, boolean> } };
    expect(saved.config.providers["claude-code"]).toBe(false);
  });

  it("coalesces concurrent hits, waits randomized delay, and omits threadId so Stop is never overridden", async () => {
    vi.useFakeTimers();
    let now = 1_700_000_000_000;
    let accounts = [
      makeAccount("a", { inUse: true, limitedUntil: now + 3_600_000 }),
      makeAccount("b", { limitedUntil: now + 3_600_000 }),
      makeAccount("c"),
    ];
    const { bb, harness, used, plugin } = setupHarness({
      accounts: () => accounts,
      threads: {
        thr_local: { id: "thr_local", providerId: "claude-code", executionTarget: "local" },
        thr_cloud: { id: "thr_cloud", providerId: "claude-code", executionTarget: "cloud" },
      },
      threadEvents: {
        thr_local: [makeRequestRow("req_l", "claude-opus-5-5")],
        thr_cloud: [makeRequestRow("req_c", "claude-opus-5-5")],
      },
      now: () => now,
      onUse: (payload) => {
        accounts = accounts.map((a) => ({ ...a, inUse: a.id === payload.id }));
      },
    });
    await plugin(bb);
    await harness.callRpc("setConfig", {
      riskAccepted: true,
      providers: { "claude-code": true, codex: false, "acp-cursor": false, "acp-antigravity": false },
    });

    await harness.emitThreadEvent("turn.failed", makeTurnEvent({ threadId: "thr_local", requestId: "req_l" }) as never);
    await harness.emitThreadEvent("turn.failed", makeTurnEvent({
      threadId: "thr_cloud",
      requestId: "req_c",
      errorInfo: { category: "rate-limit", providerCode: "cloud_plan_limit", httpStatusCode: null },
      rateLimits: null,
    }) as never);

    await vi.advanceTimersByTimeAsync(29_000);
    expect(used).toHaveLength(0);

    now += 30_000;
    await vi.advanceTimersByTimeAsync(2_000);
    // Must omit threadId so Accounts never clears the Stop guard on Local threads.
    expect(used).toEqual([{ provider: "claude-code", id: "c", cloud: true }]);
    expect(used[0]).not.toHaveProperty("threadId");

    const state = (await harness.callRpc("getState", null)) as {
      history: Array<{ provider: string; from: string; to: string }>;
    };
    expect(state.history).toHaveLength(1);
    expect(state.history[0]).toMatchObject({
      provider: "claude-code",
      from: "Account a",
      to: "Account c",
    });
  });

  it("cancels an in-flight switch if consent is withdrawn while accounts.list is pending", async () => {
    vi.useFakeTimers();
    let now = 1_700_000_000_000;
    const accounts = [
      makeAccount("a", { inUse: true, limitedUntil: now + 3_600_000 }),
      makeAccount("b"),
    ];
    let listCalls = 0;
    let releaseFinalList: ((value: AccountEntry[]) => void) | null = null;
    const { bb, harness, used, plugin } = setupHarness({
      accounts: () => {
        listCalls += 1;
        if (listCalls === 1) return accounts;
        return new Promise<AccountEntry[]>((resolve) => {
          releaseFinalList = resolve;
        });
      },
      threads: { thr_1: { id: "thr_1", providerId: "claude-code", executionTarget: "cloud" } },
      now: () => now,
    });
    await plugin(bb);
    await harness.callRpc("setConfig", {
      riskAccepted: true,
      providers: { "claude-code": true, codex: false, "acp-cursor": false, "acp-antigravity": false },
    });

    await harness.emitThreadEvent("turn.failed", makeTurnEvent() as never);
    now += 30_000;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(releaseFinalList).not.toBeNull();

    // User disables Claude Code while the final accounts.list RPC is still in flight.
    await harness.callRpc("setConfig", {
      riskAccepted: true,
      providers: { "claude-code": false, codex: false, "acp-cursor": false, "acp-antigravity": false },
    });
    releaseFinalList!(accounts);
    await vi.advanceTimersByTimeAsync(100);
    expect(used).toHaveLength(0);
  });

  it("checks actual failed models across the whole batch and skips model-limited backups", async () => {
    vi.useFakeTimers();
    let now = 1_700_000_000_000;
    const accounts = [
      makeAccount("a", { inUse: true, limitedUntil: now + 3_600_000 }),
      // Account b has Fable at 100%, so it must be skipped when any turn in the batch ran Fable.
      makeAccount("b", {
        windows: [{ usedPercent: 100, resetsAt: now + 86_400_000, model: "fable" }],
      }),
      makeAccount("c"),
    ];
    const { bb, harness, used, plugin } = setupHarness({
      accounts: () => accounts,
      threads: {
        thr_opus: { id: "thr_opus", providerId: "claude-code", executionTarget: "local" },
        thr_fable: { id: "thr_fable", providerId: "claude-code", executionTarget: "local" },
      },
      threadEvents: {
        thr_opus: [makeRequestRow("req_opus", "claude-opus-5-5")],
        thr_fable: [makeRequestRow("req_fable", "claude-fable-5-2")],
      },
      now: () => now,
    });
    await plugin(bb);
    await harness.callRpc("setConfig", {
      riskAccepted: true,
      providers: { "claude-code": true, codex: false, "acp-cursor": false, "acp-antigravity": false },
    });

    // Even with a generic `five_hour` quota key, the failed Fable turn must skip Account b.
    await harness.emitThreadEvent("turn.failed", makeTurnEvent({ threadId: "thr_opus", requestId: "req_opus" }) as never);
    await harness.emitThreadEvent("turn.failed", makeTurnEvent({ threadId: "thr_fable", requestId: "req_fable" }) as never);
    now += 30_000;
    await vi.advanceTimersByTimeAsync(31_000);
    expect(used).toEqual([{ provider: "claude-code", id: "c", cloud: false }]);
  });

  it("ignores ambiguous transient 429s when no plan-limit signal or 100% window is present", async () => {
    vi.useFakeTimers();
    let now = 1_700_000_000_000;
    const accounts = [
      // Synthetic 1-hour limitedUntil from an unscoped 429, but usage bar is only at 20%.
      makeAccount("a", {
        inUse: true,
        limitedUntil: now + 3_600_000,
        windows: [{ usedPercent: 20, resetsAt: now + 3_600_000 }],
      }),
      makeAccount("b"),
    ];
    const { bb, harness, used, plugin } = setupHarness({
      accounts: () => accounts,
      threads: { thr_1: { id: "thr_1", providerId: "claude-code", executionTarget: "local" } },
      now: () => now,
    });
    await plugin(bb);
    await harness.callRpc("setConfig", {
      riskAccepted: true,
      providers: { "claude-code": true, codex: false, "acp-cursor": false, "acp-antigravity": false },
    });

    await harness.emitThreadEvent("turn.failed", makeTurnEvent({ rateLimits: null }) as never);
    now += 30_000;
    await vi.advanceTimersByTimeAsync(31_000);
    expect(used).toHaveLength(0);
  });

  it("aborts if the initial active-account snapshot fails", async () => {
    vi.useFakeTimers();
    let now = 1_700_000_000_000;
    let calls = 0;
    const accounts = [
      makeAccount("b", { inUse: true, limitedUntil: now + 3_600_000 }),
      makeAccount("c"),
    ];
    const { bb, harness, used, plugin } = setupHarness({
      accounts: () => {
        calls += 1;
        if (calls === 1) throw new Error("accounts unavailable");
        return accounts;
      },
      threads: { thr_1: { id: "thr_1", providerId: "claude-code", executionTarget: "cloud" } },
      now: () => now,
    });
    await plugin(bb);
    await harness.callRpc("setConfig", {
      riskAccepted: true,
      providers: { "claude-code": true, codex: false, "acp-cursor": false, "acp-antigravity": false },
    });

    await harness.emitThreadEvent("turn.failed", makeTurnEvent() as never);
    now += 30_000;
    await vi.advanceTimersByTimeAsync(31_000);
    expect(used).toHaveLength(0);
  });

  it("persists the 10-minute cooldown across plugin reloads and history clears", async () => {
    vi.useFakeTimers();
    let now = 1_700_000_000_000;
    const sharedKv = new Map<string, unknown>();
    let accounts = [
      makeAccount("a", { inUse: true, limitedUntil: now + 3_600_000 }),
      makeAccount("b"),
      makeAccount("c"),
    ];

    const boot = async () => {
      const used: Array<Record<string, unknown>> = [];
      const { bb, harness } = createFakePluginHost({
        pluginId: "backup-login",
        sdk: {
          threads: {
            get: async () =>
              ({ id: "thr_1", providerId: "claude-code", executionTarget: "cloud" }) as never,
            events: { list: async () => [] as never },
          },
          plugins: {
            callRpc: async ({ method, input }: { method: string; input: unknown }) => {
              if (method === "accounts.list") return accounts;
              if (method === "accounts.use") {
                const payload = input as Record<string, unknown>;
                used.push(payload);
                accounts = accounts.map((a) => ({ ...a, inUse: a.id === payload.id }));
                return null;
              }
              throw new Error(`unexpected ${method}`);
            },
          } as never,
        },
      });
      // Share KV store across reloads.
      const origGet = bb.storage.kv.get.bind(bb.storage.kv);
      const origSet = bb.storage.kv.set.bind(bb.storage.kv);
      bb.storage.kv.get = (async <T>(key: string) =>
        (sharedKv.has(key) ? sharedKv.get(key) : await origGet<T>(key)) as T | undefined) as typeof bb.storage.kv.get;
      bb.storage.kv.set = async (key: string, value: unknown) => {
        sharedKv.set(key, value);
        await origSet(key, value);
      };
      const plugin = createBackupLoginPlugin({ now: () => now, rand: () => 0.5 });
      await plugin(bb);
      return { harness, used };
    };

    const first = await boot();
    await first.harness.callRpc("setConfig", {
      riskAccepted: true,
      providers: { "claude-code": true, codex: false, "acp-cursor": false, "acp-antigravity": false },
    });
    await first.harness.emitThreadEvent("turn.failed", makeTurnEvent() as never);
    now += 30_000;
    await vi.advanceTimersByTimeAsync(31_000);
    expect(first.used).toHaveLength(1);

    // Clear history and reload plugin: cooldown must still block a second switch 1m later.
    await first.harness.callRpc("clearHistory", null);
    accounts = [
      makeAccount("a", { limitedUntil: now + 3_600_000 }),
      makeAccount("b", { inUse: true, limitedUntil: now + 3_600_000 }),
      makeAccount("c"),
    ];
    now += 60_000;

    const second = await boot();
    await second.harness.emitThreadEvent("turn.failed", makeTurnEvent() as never);
    now += 30_000;
    await vi.advanceTimersByTimeAsync(31_000);
    expect(second.used).toHaveLength(0);
  });

  it("checks localSignedOut for Local batches and signedOut for Cloud batches separately", async () => {
    vi.useFakeTimers();
    let now = 1_700_000_000_000;
    const accounts = [
      makeAccount("a", { inUse: true, limitedUntil: now + 3_600_000 }),
      // Cloud one-year token rejected, but Local full login still healthy.
      makeAccount("b", { signedOut: true, localSignedOut: false }),
      // Local full login expired, but Cloud one-year token still healthy.
      makeAccount("c", { signedOut: false, localSignedOut: true }),
    ];

    const localRun = setupHarness({
      accounts: () => accounts,
      threads: { thr_local: { id: "thr_local", providerId: "claude-code", executionTarget: "local" } },
      now: () => now,
    });
    await localRun.plugin(localRun.bb);
    await localRun.harness.callRpc("setConfig", {
      riskAccepted: true,
      providers: { "claude-code": true, codex: false, "acp-cursor": false, "acp-antigravity": false },
    });
    await localRun.harness.emitThreadEvent("turn.failed", makeTurnEvent({ threadId: "thr_local" }) as never);
    now += 30_000;
    await vi.advanceTimersByTimeAsync(31_000);
    expect(localRun.used).toEqual([{ provider: "claude-code", id: "b", cloud: false }]);

    const cloudRun = setupHarness({
      accounts: () => accounts,
      threads: { thr_cloud: { id: "thr_cloud", providerId: "claude-code", executionTarget: "cloud" } },
      now: () => now,
    });
    await cloudRun.plugin(cloudRun.bb);
    await cloudRun.harness.callRpc("setConfig", {
      riskAccepted: true,
      providers: { "claude-code": true, codex: false, "acp-cursor": false, "acp-antigravity": false },
    });
    await cloudRun.harness.emitThreadEvent("turn.failed", makeTurnEvent({
      threadId: "thr_cloud",
      errorInfo: { category: "rate-limit", providerCode: "cloud_plan_limit", httpStatusCode: null },
      rateLimits: null,
    }) as never);
    now += 30_000;
    await vi.advanceTimersByTimeAsync(31_000);
    expect(cloudRun.used).toEqual([{ provider: "claude-code", id: "c", cloud: true }]);
  });
});
