import { events, projects, threads } from "@cloudroom/db";
import { THREAD_EDIT_MESSAGE_OPERATION, THREAD_HARNESS_SWITCH_OPERATION } from "@cloudroom/domain";
import { expect, it } from "vitest";
import { localTokenUse } from "../../src/services/system/token-telemetry.js";
import { tokenTotals } from "../../src/services/system/usage-analytics.js";
import { createTestDb } from "../helpers/test-app.js";

// #4933: Read tokens spiked by millions after a harness switch or an agent restart.
const day = 86_400_000, now = Date.UTC(2026, 11, 10, 12), range = { start: now - 5 * day, days: 7, offset: 0 };

function setup(providerId: string) {
  const db = createTestDb();
  db.insert(projects).values({ id: "proj_1", name: "p", createdAt: 1, updatedAt: 1 } as never).run();
  db.insert(threads).values({ id: "thr_1", projectId: "proj_1", providerId, status: "idle", latestAttentionAt: 1, createdAt: 1, updatedAt: now } as never).run();
  let sequence = 0;
  const add = (type: string, data: object, providerThreadId: string | null = null) => {
    sequence += 1;
    db.insert(events).values({ id: `evt_${sequence}`, threadId: "thr_1", scopeKind: "thread", sequence, type, providerThreadId, data: JSON.stringify(data), createdAt: now - day + sequence } as never).run();
  };
  const usage = (session: string, total: object, last?: object) => add("thread/tokenUsage/updated", { tokenUsage: { total, ...(last ? { last } : {}) } }, session);
  return { db, add, usage };
}

it("stops counting Codex cache reads as Read after switching to Claude Code", () => {
  const { db, add, usage } = setup("claude-code");
  usage("codex_1", { inputTokens: 1_000, cachedInputTokens: 800, outputTokens: 10 });
  add("system/operation", { operation: THREAD_HARNESS_SWITCH_OPERATION, status: "completed", metadata: { from: "codex", to: "claude-code" } });
  usage("claude_1", { inputTokens: 50, cacheReadInputTokens: 900, cacheWriteInputTokens: 0, outputTokens: 20 });
  // Codex read 200 new tokens (cache reads sit inside its input); Claude read 50.
  expect(tokenTotals(db, range)).toEqual({ written: 30, read: 250, cached: 1_700 });
  const use = localTokenUse(db, null, now).use;
  expect(use.map(({ provider, input, cached }) => ({ provider, input, cached }))).toEqual([
    { provider: "codex", input: 200, cached: 800 },
    { provider: "claude-code", input: 50, cached: 900 },
  ]);
});

it("counts only the last turn when an agent restarts its count in the same session", () => {
  const { db, usage } = setup("claude-code");
  usage("s1", { inputTokens: 100, outputTokens: 1_000 });
  usage("s1", { inputTokens: 200, outputTokens: 2_000 });
  usage("s1", { inputTokens: 10, outputTokens: 30 }, { inputTokens: 10, outputTokens: 30 });
  expect(tokenTotals(db, range)).toEqual({ written: 2_030, read: 210, cached: 0 });
  expect(localTokenUse(db, null, now).use.reduce((sum, row) => sum + row.output, 0)).toBe(2_030);
});

it("counts only the new turn after a Codex message edit forks the session", () => {
  const { db, add, usage } = setup("codex");
  usage("codex_1", { inputTokens: 10_000_000, cachedInputTokens: 9_000_000, outputTokens: 10_000 });
  add("system/operation", { operation: THREAD_EDIT_MESSAGE_OPERATION, status: "completed", metadata: { replacementProviderThreadId: "codex_2" } });
  // The fork brings back the kept turns' totals; only its last request is new.
  usage("codex_2", { inputTokens: 11_000_000, cachedInputTokens: 9_900_000, outputTokens: 11_000 }, { inputTokens: 1_000_000, cachedInputTokens: 900_000, outputTokens: 1_000 });
  expect(tokenTotals(db, range)).toEqual({ written: 11_000, read: 1_100_000, cached: 9_900_000 });
});
