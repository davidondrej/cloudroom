import { expect, it } from "vitest";
import type { CloudroomClient } from "../../src/services/cloudroom/client.js";
import type { CloudRuntime } from "../../src/services/cloudroom/runtime.js";
import { startCapabilities } from "../../src/services/cloudroom/start-models.js";

it("saves only the full model list, loads it once at a time, and never after the account changed or the app stopped", async () => {
  const asked: (string | undefined)[] = [], saved: string[] = [];
  let answer!: (list: string) => void;
  const rt = {
    epoch: 1, savedCapabilities: async () => null, rememberCapabilities: async (list: string) => { saved.push(list); },
    capabilities: (_client: unknown, _storage: unknown, options?: { harness?: string }) => {
      asked.push(options?.harness);
      return options?.harness ? Promise.resolve("short") : new Promise<string>((resolve) => { answer = resolve; });
    },
  };
  const start = async () => (await startCapabilities(rt as unknown as CloudRuntime, {} as CloudroomClient, true, "claude-code", 1))!.learnAll!;
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const [learn, retry] = [await start(), await start()];
  learn(); retry();
  expect([asked, saved]).toEqual([["claude-code", "claude-code", undefined], []]);
  answer("full"); await settle();
  expect(saved).toEqual(["full"]);
  // The account changes while a list loads: its answer is dropped, and no other load starts.
  learn(); rt.epoch++; answer("late"); learn(); await settle();
  expect([asked.length, saved]).toEqual([4, ["full"]]);
});
