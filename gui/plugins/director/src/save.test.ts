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
  opts: { rawConfig?: boolean; remote?: Record<string, unknown>; staleLearned?: boolean } = {},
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
  await directorPlugin(bb);
  return { harness };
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
});
