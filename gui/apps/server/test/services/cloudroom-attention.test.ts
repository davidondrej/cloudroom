import { expect, it } from "vitest";
import { cloudroomCommands, cloudroomThreads, createThread, getThread, threads } from "@cloudroom/db";
import { eq } from "drizzle-orm";
import { projectRecord } from "../../src/services/cloudroom/events.js";
import { seedHostSession, seedProjectWithSource } from "../helpers/seed.js";
import { createTestAppHarness } from "../helpers/test-app.js";

// Opening a sleeping Cloud thread wakes its sandbox, and Core reports `resuming`, then `idle`. That wake moved the
// thread to the top of the sidebar as if a message came. Only a turn that ended or failed is new activity, as on Local.
it.each([
  { name: "a wake", states: ["resuming", "idle"], shown: ["idle", "idle"], moved: false },
  { name: "a turn that ended", states: ["running", "idle"], shown: ["active", "idle"], moved: true },
  { name: "a failure while asleep", states: ["process_lost"], shown: ["error"], moved: true },
  // A Core restart found an idle thread's saved conversation gone (#3399): the error shows when opened, but stays read.
  { name: "a restart that lost an idle thread's history", states: ["suspended", "process_lost"], shown: ["idle", "error"], moved: false,
    reason: "The agent's saved conversation could not be reopened, so this thread can't continue (native history missing)." },
  // An old prompt the user cancelled is done too: the thread stays read.
  { name: "a restart that lost the history of an idle thread with a cancelled prompt", prompts: ["completed", "cancelled"], states: ["suspended", "process_lost"], shown: ["idle", "error"], moved: false,
    reason: "The agent's saved conversation could not be reopened, so this thread can't continue (native history missing)." },
  // The same with a prompt that didn't complete (queued after a Stop, or cut off offline): it fails, so the thread turns unread.
  { name: "a restart that lost a queued prompt's history", prompts: ["accepted"], states: ["suspended", "process_lost", "receipt:failed"], shown: ["idle", "error", "error"], moved: true,
    reason: "The agent's saved conversation could not be reopened, so this thread can't continue (native history missing)." },
  { name: "a restart that lost a cut-off prompt's history", prompts: ["running"], states: ["receipt:unknown_after_restart", "process_lost"], shown: ["idle", "error"], moved: true,
    reason: "The agent's saved conversation could not be reopened, so this thread can't continue (native history missing)." },
  { name: "a restart that lost a reordered cut-off prompt's history", prompts: ["running", "completed"], states: ["receipt:unknown_after_restart", "process_lost"], shown: ["idle", "error"], moved: true,
    reason: "The agent's saved conversation could not be reopened, so this thread can't continue (native history missing)." },
])("moves a Cloud thread up after $name: $moved", async ({ states, shown, moved, reason, prompts = [] }) => {
  const harness = await createTestAppHarness();
  try {
    const { db, hub } = harness.deps;
    const { host } = seedHostSession(harness.deps);
    const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
    const thread = createThread(db, hub, { executionTarget: "cloud", projectId: project.id, providerId: "claude-code", status: "idle" });
    db.insert(cloudroomThreads).values({ threadId: thread.id, coreUrl: "http://core", startRequestId: "start", sessionId: "cr_attention", nativeId: "native", model: "m", reasoning: "medium" }).run();
    db.update(threads).set({ latestAttentionAt: 1 }).where(eq(threads.id, thread.id)).run();
    prompts.forEach((state, index) => db.insert(cloudroomCommands).values({ id: `p${index}`, threadId: thread.id, command: "prompt", input: "{}", state, createdAt: index + 1 }).run());
    const statuses = states.map((state, index) => {
      const receipt = state.startsWith("receipt:") ? state.slice(8) : null;
      projectRecord(db, thread.id, { sequence: index + 1, timestamp_ms: 1, session_id: "cr_attention", kind: receipt ? "receipt" : "state",
        data: receipt ? { request_id: "p0", command: "prompt", state: receipt, input: {} } : { state, reason: reason ?? null } });
      return getThread(db, thread.id)!.status;
    });
    expect(statuses).toEqual(shown);
    expect(getThread(db, thread.id)!.latestAttentionAt > 1).toBe(moved);
  } finally {
    await harness.cleanup();
  }
});
