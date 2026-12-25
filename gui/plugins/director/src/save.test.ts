import { createFakePluginHost } from "@cloudroom/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import directorPlugin, { DEFAULTS, directorRpc, type Config } from "../server.js";
import { directorState, isAutonomous, patchForState } from "./learn.js";

const LEARNED = { reviewed: 30, approved: 20, goal: 30, lessons: [] };
const disposers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (disposers.length > 0) await disposers.pop()!();
});

async function bootDirector(
  initialConfig: Record<string, unknown>,
  opts: { rawConfig?: boolean; remote?: Record<string, unknown>; staleLearned?: boolean; state?: Record<string, unknown> } = {},
) {
  const { bb, harness } = createFakePluginHost({
    pluginId: "director",
    sdk: {
      cloudroom: {
        status: async () => ({ ready: false, account: { id: "acct_1" } }) as never,
        director: async () => ({ ...LEARNED, ...opts.remote }),
      } as never,
      projects: { list: async () => [] as never },
      system: {
        executionOptions: async () => ({ models: [], providers: [] }) as never,
      } as never,
      threads: {
        get: async () => null as never,
        list: async () => [] as never,
      } as never,
    },
  });
  disposers.push(() => harness.dispose());
  await bb.storage.kv.set("look", 2);
  await bb.storage.kv.set("agentSet", true);
  await bb.storage.kv.set("config", opts.rawConfig ? initialConfig : { ...DEFAULTS, ...initialConfig });
  await bb.storage.kv.set("learned", { ...LEARNED, account: "acct_1", at: opts.staleLearned ? 0 : Date.now() });
  if (opts.state) await bb.storage.kv.set("state", opts.state);
  await directorPlugin(bb);
  return { harness, bb };
}

describe("director save RPC", () => {
  it("does not inject schema defaults into partial save patches", async () => {
    const result = await directorRpc.save.input["~standard"].validate({ minutes: 10 });
    expect(result).toEqual({ value: { minutes: 10 } });
  });

  it("preserves autonomous mode and usageGuard when changing minutes or agent", async () => {
    const { harness } = await bootDirector({
      minutes: 15,
      autonomous: true,
      mode: "autonomous",
      usageGuard: "80",
    });

    const afterMinutes = (await harness.callRpc("save", { minutes: 10 })) as {
      config: Config;
      learned: typeof LEARNED | null;
    };
    expect(afterMinutes.config.minutes).toBe(10);
    expect(afterMinutes.config.mode).toBe("autonomous");
    expect(afterMinutes.config.autonomous).toBe(true);
    expect(afterMinutes.config.usageGuard).toBe("80");
    expect(isAutonomous(afterMinutes.config, afterMinutes.learned)).toBe(true);

    const afterAgent = (await harness.callRpc("save", {
      agent: { providerId: "claude-code", model: "claude-fable-5-2", reasoningLevel: "high" },
    })) as { config: Config; learned: typeof LEARNED | null };
    expect(afterAgent.config.agent.model).toBe("claude-fable-5-2");
    expect(afterAgent.config.mode).toBe("autonomous");
    expect(afterAgent.config.autonomous).toBe(true);
    expect(afterAgent.config.usageGuard).toBe("80");
    expect(isAutonomous(afterAgent.config, afterAgent.learned)).toBe(true);
  });

  it("does not flip a graduated pre-mode config to learning on unrelated saves", async () => {
    const { harness } = await bootDirector({
      minutes: 15,
      autonomous: false,
      usageGuard: "90",
    });

    const afterMinutes = (await harness.callRpc("save", { minutes: 10 })) as {
      config: Config;
      learned: typeof LEARNED | null;
    };
    expect(afterMinutes.config.minutes).toBe(10);
    expect(afterMinutes.config.mode).toBeUndefined();
    expect(afterMinutes.config.usageGuard).toBe("90");
    expect(isAutonomous(afterMinutes.config, afterMinutes.learned)).toBe(true);
  });

  it("fills defaults for sparse KV and keeps valid fields when one stored field is invalid", async () => {
    const sparse = await bootDirector({ ping: true, minutes: 15 }, { rawConfig: true });
    const sparseView = (await sparse.harness.callRpc("get", null)) as { config: Config };
    expect(sparseView.config).toMatchObject({ ping: true, minutes: 15, autonomous: false, usageGuard: "auto" });

    const corrupt = await bootDirector(
      { ping: true, minutes: 15, role: "custom role", usageGuard: "bogus" },
      { rawConfig: true },
    );
    const corruptView = (await corrupt.harness.callRpc("get", null)) as { config: Config };
    expect(corruptView.config).toMatchObject({ ping: true, minutes: 15, role: "custom role", usageGuard: "auto" });
  });

  it("merges sparse remote Cloud configs without dropping valid fields", async () => {
    const { harness } = await bootDirector(
      { minutes: 15, autonomous: true, mode: "autonomous", usageGuard: "80" },
      {
        staleLearned: true,
        remote: {
          threadId: null,
          config: { minutes: 20, usageGuard: "future-cap" },
          configUpdatedAt: Date.now() + 60_000,
        },
      },
    );

    await vi.waitFor(async () => {
      const view = (await harness.callRpc("get", null)) as { config: Config };
      expect(view.config.minutes).toBe(20);
      expect(view.config.autonomous).toBe(true);
      expect(view.config.usageGuard).toBe("80");
      expect(view.config.mode).toBeUndefined();
    });
  });

  it("prints usage for a help flag after a subcommand and never runs it (#4199)", async () => {
    const { harness } = await bootDirector({ minutes: 15 });
    const help = await harness.runCli(["set", "role", "terse", "--help"], {});
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toMatch(/^Usage:/);
    expect(
      ((await harness.callRpc("get", null)) as { config: Config }).config.role,
    ).toBe(DEFAULTS.role);
  });

  it("maps unified Off | Learning | Autonomous states and unpauses on graduate", async () => {
    const { harness } = await bootDirector({ ping: false, autonomous: false, mode: "learning" });
    const initial = (await harness.callRpc("get", null)) as { config: Config; learned: typeof LEARNED | null };
    expect(directorState(initial.config, initial.learned)).toBe("off");

    const learning = (await harness.callRpc("save", patchForState("learning"))) as {
      config: Config;
      learned: typeof LEARNED | null;
    };
    expect(directorState(learning.config, learning.learned)).toBe("learning");
    expect(learning.config).toMatchObject({ ping: true, learning: true, mode: "learning", autonomous: false });

    const paused = (await harness.callRpc("save", patchForState("off"))) as {
      config: Config;
      learned: typeof LEARNED | null;
    };
    expect(directorState(paused.config, paused.learned)).toBe("off");
    expect(paused.config.ping).toBe(false);

    const graduated = (await harness.callRpc("graduate", null)) as {
      config: Config;
      learned: typeof LEARNED | null;
    };
    expect(directorState(graduated.config, graduated.learned)).toBe("autonomous");
    expect(graduated.config).toMatchObject({ ping: true, mode: "autonomous", autonomous: true });
  });

  it.each(["none", "acp-hermes", "pi"])("keeps the Director unresolved with no eligible agent (%s)", async (providerId) => {
    const pushed: Record<string, unknown>[] = [];
    const { bb, harness } = createFakePluginHost({
      pluginId: "director",
      sdk: {
        cloudroom: {
          status: async () => ({ ready: true, account: { id: "acct_new" } }) as never,
          claudeAuth: async () => ({ state: "missing" }) as never,
          director: async (input: Record<string, unknown>) => {
            if (input.action === "sync") pushed.push(input);
            return { ...LEARNED, threadId: null, config: null, state: {}, configUpdatedAt: null };
          },
        } as never,
        projects: { list: async () => [] as never },
        system: {
          providerStates: async () => ({ providers: providerId === "none" ? [] : [{ providerId, status: "ready" }] }) as never,
          config: async () => ({ generalSettings: { hiddenProviderIds: [] } }) as never,
          executionOptions: async () => ({ models: [{
            id: "custom/opus-5.5", model: "custom/opus-5.5", displayName: "Opus", defaultReasoningEffort: "high",
            supportedReasoningEfforts: [], localOnly: providerId === "pi",
          }], providers: [] }) as never,
        } as never,
        threads: { get: async () => null as never, list: async () => [] as never } as never,
      },
    });
    disposers.push(() => harness.dispose());
    await bb.storage.kv.set("look", 3);
    await directorPlugin(bb);

    await harness.callRpc("save", { ping: true });
    expect(pushed.filter((p) => "config" in p)).toEqual([]);
    expect(await bb.storage.kv.get("agentSet")).toBeUndefined();
    await expect(harness.callRpc("open", null)).rejects.toThrow(/Sign in to an agent harness first/);
    expect(pushed.filter((p) => "config" in p)).toEqual([]);
    expect(await bb.storage.kv.get("agentSet")).toBeUndefined();
  });

  it("reads remote Cloud settings when Cloud Claude is disconnected and scopes Claude auth cache to account", async () => {
    const spawned: Record<string, unknown>[] = [];
    let claudeState = "missing";
    let accountId = "acct_a";
    let claudeAuthCalls = 0;
    let remoteConfig: Record<string, unknown> = {
      ping: false,
      agent: { providerId: "codex", model: "gpt-6.3-astra", reasoningLevel: "high" },
    };
    let remoteUpdatedAt = 1_000;
    const { bb, harness } = createFakePluginHost({
      pluginId: "director",
      sdk: {
        cloudroom: {
          status: async () => ({ ready: true, account: { id: accountId } }) as never,
          claudeAuth: async () => {
            claudeAuthCalls += 1;
            return { state: claudeState } as never;
          },
          director: async (input: Record<string, unknown>) => {
            if (input.action === "sync" && input.config && typeof input.config === "object") {
              remoteConfig = input.config as Record<string, unknown>;
              remoteUpdatedAt = typeof input.configUpdatedAt === "number" ? input.configUpdatedAt : Date.now();
            }
            return {
              ...LEARNED,
              threadId: null,
              config: remoteConfig,
              configUpdatedAt: remoteUpdatedAt,
            };
          },
        } as never,
        projects: { list: async () => [] as never },
        system: { executionOptions: async () => ({ models: [], providers: [] }) as never } as never,
        threads: {
          get: async () => null as never,
          list: async () => [] as never,
          archive: async () => undefined as never,
          spawn: async (input: Record<string, unknown>) => {
            spawned.push(input);
            return { id: `thr_dir_${spawned.length}`, latestAttentionAt: 1 } as never;
          },
        } as never,
      },
    });
    disposers.push(() => harness.dispose());
    await bb.storage.kv.set("look", 3);
    await bb.storage.kv.set("agentSet", true);
    await bb.storage.kv.set("config", { ...DEFAULTS, ping: true, learning: false });
    await directorPlugin(bb);

    await harness.callRpc("open", null);
    const view = (await harness.callRpc("get", null)) as { config: Config };
    expect(view.config.ping).toBe(false);
    expect(view.config.agent.providerId).toBe("codex");
    expect(spawned[0]?.executionTarget).toBe("cloud");
    expect(spawned[0]?.providerId).toBe("codex");

    // Switching local Director back to Claude while Cloud Claude is missing falls back to Local.
    await harness.callRpc("save", { agent: { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high" } });
    await harness.callRpc("open", null);
    expect(spawned[1]?.executionTarget).toBe("local");
    expect(spawned[1]?.providerId).toBe("claude-code");
    const callsOnAcctA = claudeAuthCalls;
    expect(callsOnAcctA).toBeGreaterThan(0);

    // Switching to another account must not reuse the previous account's cached missing Claude status.
    accountId = "acct_b";
    claudeState = "connected";
    await harness.callRpc("open", null);
    expect(claudeAuthCalls).toBeGreaterThan(callsOnAcctA);
    expect(spawned[2]?.executionTarget).toBe("cloud");
    expect(spawned[2]?.providerId).toBe("claude-code");
  });
});

it("only the Director's own bare learn skip marks every thread its ping listed (#3633)", async () => {
  const listed = { thr_a: Date.now() - 60_000, thr_b: Date.now() - 90_000 };
  const boot = () => bootDirector({ mode: "learning", autonomous: false }, { state: {
    threadId: "thr_dir", seen: {}, nextAt: Date.now() + 3_600_000, last: null,
    subject: { threadId: "", title: "All threads", project: "", at: Date.now(), open: true, listed },
  } });
  type Harness = Awaited<ReturnType<typeof boot>>["harness"];
  const after = async (skip: (harness: Harness) => Promise<unknown>) => {
    const { harness, bb } = await boot();
    await skip(harness);
    return (await bb.storage.kv.get<{ seen: Record<string, number>; subject: { open: boolean } }>("state"))!;
  };
  // The Skip button, an empty --thread, and an ID without --thread only close the ping.
  for (const skip of [(h: Harness) => h.callRpc("skip", null), (h: Harness) => h.runCli(["learn", "skip", "--thread="], { threadId: "thr_dir" }), (h: Harness) => h.runCli(["learn", "skip", "thr_x"], { threadId: "thr_dir" })]) {
    const state = await after(skip);
    expect([state.seen, state.subject.open]).toEqual([{}, false]);
  }
  expect((await after((h) => h.runCli(["learn", "skip"], { threadId: "thr_dir" }))).seen).toEqual(listed);
});
