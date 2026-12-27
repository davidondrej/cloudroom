import { createFakePluginHost } from "@cloudroom/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBackupLoginPlugin, type Provider } from "./server.js";

const T0 = 1_700_000_000_000;

interface FakeAccount {
  id: string;
  name?: string | null;
  email?: string | null;
  inUse: boolean;
  needsSignIn?: boolean;
  signedOut?: boolean;
  localSignedOut?: boolean;
  limitedUntil?: number | null;
  windows: Array<{ usedPercent: number; resetsAt?: number | null; model?: string | null }>;
}

const acct = (id: string, o: Partial<FakeAccount> = {}): FakeAccount => ({
  id,
  name: `Account ${id}`,
  email: `${id}@example.com`,
  inUse: false,
  windows: [],
  ...o,
});

const failedEvent = (o: Record<string, unknown> = {}) => ({
  threadId: "t1",
  requestId: "r1",
  turnId: "turn1",
  errorInfo: { category: "rate-limit", providerCode: null, httpStatusCode: 429 },
  inputAccepted: false,
  rateLimits: {
    providerId: "claude-code",
    status: "blocked",
    reachedReason: "five_hour",
    windows: [{ label: "5h", providerKey: "five_hour", resetsAtMs: T0 + 3_600_000, status: "blocked" }],
  },
  attemptNumber: 1,
  interruptionReason: null,
  turnStartedBeforeBoot: false,
  ...o,
});

const reqRow = (requestId: string, model: string) => ({
  id: `ev_${requestId}`,
  type: "client/turn/requested",
  data: { requestId, execution: { model }, request: { method: "turn/start", params: {} } },
});

async function boot(opts: {
  accounts: () => FakeAccount[] | Promise<FakeAccount[]>;
  threads: Record<string, { id: string; providerId: string; executionTarget?: string }>;
  events?: Record<string, ReturnType<typeof reqRow>[]>;
  now: () => number;
  enable?: Provider[];
  kv?: Map<string, unknown>;
  onUse?: (p: Record<string, unknown>) => void;
}) {
  const used: Record<string, unknown>[] = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "backup-login",
    sdk: {
      threads: {
        get: async ({ threadId }: { threadId: string }) => (opts.threads[threadId] ?? null) as never,
        events: { list: async ({ threadId }: { threadId: string }) => (opts.events?.[threadId] ?? []) as never },
      },
      plugins: {
        callRpc: async ({ method, input }: { method: string; input: unknown }) => {
          if (method === "accounts.list") return await opts.accounts();
          if (method === "accounts.use") {
            const payload = input as Record<string, unknown>;
            used.push(payload);
            opts.onUse?.(payload);
            return null;
          }
          throw new Error(`unexpected ${method}`);
        },
      } as never,
    },
  });
  if (opts.kv) {
    const kv = opts.kv;
    bb.storage.kv.get = (async <T>(k: string) => kv.get(k) as T | undefined) as typeof bb.storage.kv.get;
    bb.storage.kv.set = async (k: string, v: unknown) => {
      kv.set(k, v);
    };
  }
  await createBackupLoginPlugin({ now: opts.now, rand: () => 0.5 })(bb);
  if (opts.enable) {
    await harness.callRpc("setConfig", { riskAccepted: true, providers: opts.enable });
  }
  return { harness, used };
}

describe("backup-login plugin", () => {
  afterEach(() => vi.useRealTimers());

  it("stays inert until risk is accepted and normalizes opt-out", async () => {
    vi.useFakeTimers();
    const accounts = [acct("a", { inUse: true, limitedUntil: T0 + 60_000 }), acct("b")];
    const { harness, used } = await boot({
      accounts: () => accounts,
      threads: { t1: { id: "t1", providerId: "claude-code", executionTarget: "local" } },
      now: () => T0,
    });
    await harness.emitThreadEvent("turn.failed", failedEvent() as never);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(used).toHaveLength(0);
    expect(
      await harness.callRpc("setConfig", { riskAccepted: false, providers: ["claude-code"] }),
    ).toEqual({ riskAccepted: false, providers: [] });
  });

  it("coalesces bursts, waits randomized delay, and omits threadId to protect Local Stop", async () => {
    vi.useFakeTimers();
    let now = T0;
    const accounts = [
      acct("a", { inUse: true, limitedUntil: T0 + 3_600_000 }),
      acct("b", { limitedUntil: T0 + 3_600_000 }),
      acct("c"),
    ];
    const { harness, used } = await boot({
      accounts: () => accounts,
      threads: {
        tl: { id: "tl", providerId: "claude-code", executionTarget: "local" },
        tc: { id: "tc", providerId: "claude-code", executionTarget: "cloud" },
      },
      now: () => now,
      enable: ["claude-code"],
    });
    await harness.emitThreadEvent("turn.failed", failedEvent({ threadId: "tl" }) as never);
    await harness.emitThreadEvent(
      "turn.failed",
      failedEvent({
        threadId: "tc",
        errorInfo: { category: "rate-limit", providerCode: "cloud_plan_limit", httpStatusCode: null },
        rateLimits: null,
      }) as never,
    );
    await vi.advanceTimersByTimeAsync(29_000);
    expect(used).toHaveLength(0);
    now += 30_000;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(used).toEqual([{ provider: "claude-code", id: "c", cloud: true }]);
  });

  it("aborts in-flight switch when consent is withdrawn while accounts.list is pending", async () => {
    vi.useFakeTimers();
    let now = T0;
    const accounts = [acct("a", { inUse: true, limitedUntil: T0 + 3_600_000 }), acct("b")];
    let calls = 0;
    let release!: (v: FakeAccount[]) => void;
    const { harness, used } = await boot({
      accounts: () => (++calls === 1 ? accounts : new Promise((r) => (release = r))),
      threads: { t1: { id: "t1", providerId: "claude-code", executionTarget: "cloud" } },
      now: () => now,
      enable: ["claude-code"],
    });
    await harness.emitThreadEvent("turn.failed", failedEvent() as never);
    now += 30_000;
    await vi.advanceTimersByTimeAsync(30_000);
    await harness.callRpc("setConfig", { riskAccepted: true, providers: [] });
    release(accounts);
    await vi.advanceTimersByTimeAsync(100);
    expect(used).toHaveLength(0);
  });

  it("checks every failed turn's actual model and skips model-limited backups", async () => {
    vi.useFakeTimers();
    let now = T0;
    const accounts = [
      acct("a", { inUse: true, limitedUntil: T0 + 3_600_000 }),
      acct("b", { windows: [{ usedPercent: 100, resetsAt: T0 + 86_400_000, model: "fable" }] }),
      acct("c"),
    ];
    const { harness, used } = await boot({
      accounts: () => accounts,
      threads: {
        t1: { id: "t1", providerId: "claude-code", executionTarget: "local" },
        t2: { id: "t2", providerId: "claude-code", executionTarget: "local" },
      },
      events: { t1: [reqRow("r1", "claude-opus-5-5")], t2: [reqRow("r2", "claude-fable-5-2")] },
      now: () => now,
      enable: ["claude-code"],
    });
    await harness.emitThreadEvent("turn.failed", failedEvent({ threadId: "t1", requestId: "r1" }) as never);
    await harness.emitThreadEvent("turn.failed", failedEvent({ threadId: "t2", requestId: "r2" }) as never);
    now += 30_000;
    await vi.advanceTimersByTimeAsync(31_000);
    expect(used).toEqual([{ provider: "claude-code", id: "c", cloud: false }]);
  });

  it("ignores ambiguous 429 throttles without a plan-limit signal or 100% window", async () => {
    vi.useFakeTimers();
    let now = T0;
    const accounts = [
      acct("a", { inUse: true, limitedUntil: T0 + 3_600_000, windows: [{ usedPercent: 20 }] }),
      acct("b"),
    ];
    const { harness, used } = await boot({
      accounts: () => accounts,
      threads: { t1: { id: "t1", providerId: "claude-code", executionTarget: "local" } },
      now: () => now,
      enable: ["claude-code"],
    });
    await harness.emitThreadEvent("turn.failed", failedEvent({ rateLimits: null }) as never);
    now += 30_000;
    await vi.advanceTimersByTimeAsync(31_000);
    expect(used).toHaveLength(0);
  });

  it("aborts if the initial snapshot fails", async () => {
    vi.useFakeTimers();
    let now = T0;
    let calls = 0;
    const { harness, used } = await boot({
      accounts: () => {
        if (++calls === 1) throw new Error("offline");
        return [acct("b", { inUse: true, limitedUntil: T0 + 3_600_000 }), acct("c")];
      },
      threads: { t1: { id: "t1", providerId: "claude-code", executionTarget: "cloud" } },
      now: () => now,
      enable: ["claude-code"],
    });
    await harness.emitThreadEvent("turn.failed", failedEvent() as never);
    now += 30_000;
    await vi.advanceTimersByTimeAsync(31_000);
    expect(used).toHaveLength(0);
  });

  it("persists the 10-minute cooldown across plugin reloads", async () => {
    vi.useFakeTimers();
    let now = T0;
    const kv = new Map<string, unknown>();
    let accounts = [acct("a", { inUse: true, limitedUntil: T0 + 3_600_000 }), acct("b"), acct("c")];
    const threads = { t1: { id: "t1", providerId: "claude-code", executionTarget: "cloud" } };

    const first = await boot({
      accounts: () => accounts,
      threads,
      now: () => now,
      enable: ["claude-code"],
      kv,
      onUse: (p) => (accounts = accounts.map((a) => ({ ...a, inUse: a.id === p.id }))),
    });
    await first.harness.emitThreadEvent("turn.failed", failedEvent() as never);
    now += 30_000;
    await vi.advanceTimersByTimeAsync(31_000);
    expect(first.used).toHaveLength(1);

    accounts = [acct("a", { limitedUntil: now + 3_600_000 }), acct("b", { inUse: true, limitedUntil: now + 3_600_000 }), acct("c")];
    now += 60_000;
    const second = await boot({ accounts: () => accounts, threads, now: () => now, kv });
    await second.harness.emitThreadEvent("turn.failed", failedEvent() as never);
    now += 30_000;
    await vi.advanceTimersByTimeAsync(31_000);
    expect(second.used).toHaveLength(0);
  });

  it("checks localSignedOut for Local and signedOut for Cloud separately", async () => {
    vi.useFakeTimers();
    let now = T0;
    const accounts = [
      acct("a", { inUse: true, limitedUntil: T0 + 3_600_000 }),
      acct("b", { signedOut: true, localSignedOut: false }),
      acct("c", { signedOut: false, localSignedOut: true }),
    ];

    const local = await boot({
      accounts: () => accounts,
      threads: { tl: { id: "tl", providerId: "claude-code", executionTarget: "local" } },
      now: () => now,
      enable: ["claude-code"],
    });
    await local.harness.emitThreadEvent("turn.failed", failedEvent({ threadId: "tl" }) as never);
    now += 30_000;
    await vi.advanceTimersByTimeAsync(31_000);
    expect(local.used).toEqual([{ provider: "claude-code", id: "b", cloud: false }]);

    const cloud = await boot({
      accounts: () => accounts,
      threads: { tc: { id: "tc", providerId: "claude-code", executionTarget: "cloud" } },
      now: () => now,
      enable: ["claude-code"],
    });
    await cloud.harness.emitThreadEvent(
      "turn.failed",
      failedEvent({
        threadId: "tc",
        errorInfo: { category: "rate-limit", providerCode: "cloud_plan_limit", httpStatusCode: null },
        rateLimits: null,
      }) as never,
    );
    now += 30_000;
    await vi.advanceTimersByTimeAsync(31_000);
    expect(cloud.used).toEqual([{ provider: "claude-code", id: "c", cloud: true }]);
  });
});
