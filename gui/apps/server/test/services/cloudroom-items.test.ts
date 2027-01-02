import { expect, it } from "vitest";
import { cloudroomThreads, createThread, events } from "@cloudroom/db";
import { and, asc, eq } from "drizzle-orm";
import type { Json } from "../../src/services/cloudroom/client.js";
import { projectRecord } from "../../src/services/cloudroom/events.js";
import { getTurnOutputs, listThreadEventRows } from "../../src/services/threads/thread-data.js";
import { seedHostSession, seedProjectWithSource } from "../helpers/seed.js";
import { createTestAppHarness } from "../helpers/test-app.js";

type Send = (kind: string, data: Json, native?: object) => void;

// What the desktop shows for each harness's messages, reasoning, and tool calls. The phone builds the same items from
// the same records (gui/apps/app/src/cloud/cloud-timeline.ts), so a change here usually belongs there too.
it.each([
  {
    providerId: "claude-code",
    records: (send: Send) => {
      const base = { harness: "claude-code", request_id: "t1" };
      send("item_started", { ...base, item_id: "think", item_type: "thinking" });
      send("thinking_delta", { ...base, item_id: "think", delta: "Plan" });
      send("item_completed", { ...base, item_id: "think", item_type: "thinking", text: "Plan" });
      send("item_started", { ...base, item_id: "msg", item_type: "text" });
      send("text_delta", { ...base, item_id: "msg", delta: "Hello" });
      send("item_completed", { ...base, item_id: "msg", item_type: "text", text: "Hello" });
      send("item_started", { ...base, item_id: "tool", item_type: "tool_use", tool_name: "Bash", input: { command: "pwd" } });
      send("item_completed", { ...base, item_id: "tool", item_type: "tool_use", tool_name: "Bash", result: "/code", is_error: false });
      send("item_started", { ...base, item_id: "bad", item_type: "tool_use", input: { command: "false" } });
      send("item_completed", { ...base, item_id: "bad", item_type: "tool_use", result: null, is_error: true });
    },
  },
  {
    providerId: "acp-cursor",
    records: (send: Send) => {
      const base = { harness: "cursor", request_id: "t1" };
      send("item_started", { ...base, item_id: "think", item_type: "reasoning" });
      send("thinking_delta", { ...base, item_id: "think", delta: "Plan" });
      send("item_completed", { ...base, item_id: "think", item_type: "reasoning", text: "Plan" });
      send("item_started", { ...base, item_id: "msg", item_type: "agentMessage" });
      send("text_delta", { ...base, item_id: "msg", delta: "Hello" });
      send("item_completed", { ...base, item_id: "msg", item_type: "agentMessage", text: "Hello" });
      const tool = { toolCallId: "tool", title: "Run pwd", kind: "execute", rawInput: { command: "pwd" } };
      send("item_started", { ...base, item_id: "tool", tool: { ...tool, status: "pending" } });
      send("tool_snapshot", { ...base, item_id: "tool", tool: { ...tool, status: "in_progress", content: [{ type: "content", content: { type: "text", text: "/co" } }] } });
      send("item_completed", { ...base, item_id: "tool", tool: { ...tool, status: "completed", rawOutput: { output: "/code" } } });
      send("item_completed", { ...base, item_id: "bad", tool: { toolCallId: "bad", kind: "edit", status: "failed" } });
      send("warning", { ...base, message: "Slow tool" });
    },
  },
  {
    providerId: "codex",
    records: (send: Send) => {
      const frame = (method: string, params: object) => send("native_event", { harness: "codex" }, { method, params: { threadId: "native", ...params } });
      frame("turn/started", { turn: { id: "turn" } });
      // A follow-up that becomes the newest request before its turn starts leaves this turn's output here (#2022).
      send("state", { state: "starting_turn", request_id: "t2" });
      frame("item/started", { item: { type: "userMessage", id: "user", content: [] } });
      frame("item/started", { item: { type: "commandExecution", id: "cmd", command: "pwd", cwd: "/code", status: "inProgress", exitCode: null, durationMs: null, aggregatedOutput: null, commandActions: [] } });
      frame("item/commandExecution/outputDelta", { itemId: "cmd", delta: "/code" });
      frame("item/completed", { item: { type: "commandExecution", id: "cmd", command: "pwd", cwd: "/code", status: "completed", exitCode: 0, durationMs: 5, aggregatedOutput: "/code", commandActions: [] } });
      frame("item/started", { item: { type: "fileChange", id: "edit", status: "inProgress", changes: [{ path: "a.ts", kind: { type: "update" }, diff: "" }] } });
      frame("item/completed", { item: { type: "fileChange", id: "edit", status: "declined", changes: [{ path: "a.ts", kind: { type: "update" }, diff: "" }] } });
      frame("item/started", { item: { type: "somethingNew", id: "odd", detail: 1 } });
      frame("item/reasoning/summaryTextDelta", { itemId: "why", delta: "Because" });
      frame("item/started", { item: { type: "agentMessage", id: "msg", text: "" } });
      frame("item/agentMessage/delta", { itemId: "msg", delta: "Done" });
      frame("item/completed", { item: { type: "agentMessage", id: "msg", text: "Done" } });
      frame("item/completed", { item: { type: "subAgentActivity", id: "child", agentThreadId: "child-thread", agentPath: "explorer" } });
      frame("turn/completed", { turn: { id: "turn", status: "completed" } });
    },
  },
])("shows Cloud $providerId messages, reasoning, and tools like the desktop always has", async ({ providerId, records }) => {
  const harness = await createTestAppHarness();
  try {
    const { db, hub } = harness.deps;
    const { host } = seedHostSession(harness.deps);
    const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
    const thread = createThread(db, hub, { executionTarget: "cloud", projectId: project.id, providerId, status: "idle" });
    db.insert(cloudroomThreads).values({ threadId: thread.id, coreUrl: "http://core", startRequestId: "start", sessionId: "cr_items", nativeId: "native", model: "m", reasoning: "medium" }).run();
    let sequence = 0;
    const send: Send = (kind, data, native) => void projectRecord(db, thread.id, {
      sequence: ++sequence, timestamp_ms: 1700000000000 + sequence, session_id: "cr_items", kind, data,
      ...(native ? { native: JSON.stringify(native) } : {}),
    });
    send("receipt", { request_id: "t1", command: "prompt", state: "accepted", input: { text: "check" } });
    send("state", { state: "starting_turn", request_id: "t1" });
    records(send);

    const stored = db.select({ data: events.data }).from(events).where(eq(events.threadId, thread.id)).orderBy(asc(events.sequence)).all();
    const shown = stored.map((row) => JSON.parse(row.data.replaceAll(thread.id, "THREAD")) as Record<string, unknown>)
      .filter((event) => String(event.type).startsWith("item/") || event.type === "provider/warning");
    expect(shown).toMatchSnapshot();
  } finally {
    await harness.cleanup();
  }
});

it("a Cloud Claude Code turn's earlier replies are kept for its images, not just its last (#3771)", async () => {
  const harness = await createTestAppHarness();
  try {
    const { db, hub } = harness.deps;
    const { host } = seedHostSession(harness.deps);
    const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
    const thread = createThread(db, hub, { executionTarget: "cloud", projectId: project.id, providerId: "claude-code", status: "idle" });
    db.insert(cloudroomThreads).values({ threadId: thread.id, coreUrl: "http://core", startRequestId: "start", sessionId: "cr_items", nativeId: "native", model: "m", reasoning: "medium" }).run();
    let sequence = 0;
    const send: Send = (kind, data) => void projectRecord(db, thread.id, { sequence: ++sequence, timestamp_ms: 1700000000000 + sequence, session_id: "cr_items", kind, data });
    for (const [turn, replies] of [["t0", ["![Zero](/code/zero.png)", "Earlier turn"]], ["t1", ["![Shot](/code/a.png)", "Done"]]] as const) {
      const base = { harness: "claude-code", request_id: turn };
      send("receipt", { request_id: turn, command: "prompt", state: "accepted", input: { text: "go" } });
      send("state", { state: "starting_turn", request_id: turn });
      replies.forEach((text, index) => {
        send("item_completed", { ...base, item_id: `${turn}-${index}`, item_type: "text", text });
        send("item_completed", { ...base, item_id: `${turn}-tool-${index}`, item_type: "tool_use", tool_name: "Bash", result: "ok", is_error: false });
      });
      send("receipt", { request_id: turn, command: "prompt", state: "completed" });
    }
    // Replaying the first turn's end with both turns loaded gives that turn's replies, not the newest turn's.
    expect(getTurnOutputs(db, thread.id, "t0")).toEqual(["![Zero](/code/zero.png)", "Earlier turn"]);
    expect(getTurnOutputs(db, thread.id, "t1")).toEqual(["![Shot](/code/a.png)", "Done"]);
    // A turn ID no saved reply has (a receipt without one, older rows) gives only the thread's last reply, as main did.
    expect(getTurnOutputs(db, thread.id, "42")).toEqual(["Done"]);
  } finally {
    await harness.cleanup();
  }
});

it("a Cloud Codex steer into a turn Codex never started joins the running turn, so history still restores (#4703)", async () => {
  const harness = await createTestAppHarness();
  try {
    const { db, hub } = harness.deps;
    const { host } = seedHostSession(harness.deps);
    const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
    const thread = createThread(db, hub, { executionTarget: "cloud", projectId: project.id, providerId: "codex", status: "idle" });
    db.insert(cloudroomThreads).values({ threadId: thread.id, coreUrl: "http://core", startRequestId: "start", sessionId: "cr_items", nativeId: "native", model: "m", reasoning: "medium" }).run();
    let sequence = 0;
    const send: Send = (kind, data, native) => void projectRecord(db, thread.id, {
      sequence: ++sequence, timestamp_ms: 1700000000000 + sequence, session_id: "cr_items", kind, data,
      ...(native ? { native: JSON.stringify(native) } : {}),
    });
    send("receipt", { request_id: "t1", command: "prompt", state: "accepted", input: { text: "check" } });
    send("state", { state: "starting_turn", request_id: "t1" });
    send("native_event", { harness: "codex" }, { method: "turn/started", params: { threadId: "native", turn: { id: "turn" } } });
    // A child's notice becomes the newest request, but Codex takes it into the running turn: no turn/started of its own.
    send("receipt", { request_id: "notice_abc", command: "prompt", state: "accepted", input: { text: "child done" } });
    send("state", { state: "starting_turn", request_id: "notice_abc" });
    const steer = { request_id: "steer-1", command: "steer", input: { target_request_id: "notice_abc", text: "course correct" } };
    send("receipt", { ...steer, state: "accepted" });
    send("receipt", { ...steer, state: "completed" });
    const accepted = db.select({ turnId: events.turnId }).from(events).where(and(eq(events.threadId, thread.id), eq(events.type, "turn/input/accepted"))).all();
    expect(accepted.map((row) => row.turnId)).toEqual(["t1", "t1"]);
    // The steer names that turn too, so it stays a steer, not an editable message.
    const requested = db.select({ data: events.data }).from(events).where(and(eq(events.threadId, thread.id), eq(events.type, "client/turn/requested"))).all()
      .map((row) => JSON.parse(row.data)).find((event) => event.target.kind === "steer");
    expect(requested?.target.expectedTurnId).toBe("t1");
  } finally {
    await harness.cleanup();
  }
});

// Multiplayer threads: a teammate the owner tagged types through the website (web/lib/org-guests.ts `say`). The chat
// shows it like the owner's message, but it is marked, so it never counts as the owner's own words. Each computer reads
// the mark from Core's records, also when one of the owner's computers sent the message on under its own ID.
it("marks a tagged teammate's Cloud message and keeps the owner's own unmarked", async () => {
  const harness = await createTestAppHarness();
  try {
    const { db, hub } = harness.deps;
    const { host } = seedHostSession(harness.deps);
    const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
    const thread = createThread(db, hub, { executionTarget: "cloud", projectId: project.id, providerId: "claude-code", status: "idle" });
    db.insert(cloudroomThreads).values({ threadId: thread.id, coreUrl: "http://core", startRequestId: "start", sessionId: "cr_guest", nativeId: "native", model: "m", reasoning: "medium" }).run();
    let sequence = 0;
    const send = (kind: string, data: Json) => void projectRecord(db, thread.id, { sequence: ++sequence, timestamp_ms: 1700000000000 + sequence, session_id: "cr_guest", kind, data });
    for (const [id, text] of [["owner-turn", "Run the tests first"], ["guest_5b0f7c1e-3d4a-4c8e-9f21-6a7b8c9d0e1f", "Maty: Run the tests first"], ["app_0a1b2c3d4e5f_guest_7c2d9e4f-1a3b-4c5d-8e6f-0a1b2c3d4e5f", "Maty: Then deploy"]] as const) {
      send("receipt", { request_id: id, command: "prompt", state: "accepted", input: { text } });
      send("state", { state: "starting_turn", request_id: id });
    }
    // Read back the way plugins read it, so the mark survives the stored event schema.
    const requested = listThreadEventRows(db, { threadId: thread.id, types: ["client/turn/requested"] }).map(({ data }) => data as Record<string, unknown>);
    expect(requested.map(({ initiator, senderThreadId, guest }) => ({ initiator, senderThreadId, guest }))).toEqual([
      { initiator: "user", senderThreadId: null, guest: undefined },
      { initiator: "user", senderThreadId: null, guest: true },
      { initiator: "user", senderThreadId: null, guest: true },
    ]);
  } finally {
    await harness.cleanup();
  }
});
