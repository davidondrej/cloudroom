import { describe, expect, it } from "vitest";
import { threadScope, turnScope, type Thread } from "@cloudroom/domain";
import {
  createConnection,
  createProject,
  createThread,
  deleteThreadEventSuffixInTransaction,
  getLatestStoredConversationOutlineSequence,
  getThread,
  getThreadConversationOutlineRecord,
  insertEvents,
  migrate,
  noopNotifier,
  threads,
  upsertHost,
  type SlowDbQueryLogFields,
} from "@cloudroom/db";
import { eq } from "drizzle-orm";
import {
  buildThreadConversationOutline,
  loadThreadConversationOutline,
} from "../../../src/services/threads/timeline.js";

function setup(status: Thread["status"] = "starting") {
  const queries: SlowDbQueryLogFields[] = [];
  const db = createConnection(":memory:", {
    slowQueryThresholdMs: 0,
    slowQueryLogger: {
      info(fields) {
        queries.push(fields);
      },
    },
  });
  migrate(db);
  const host = upsertHost(db, noopNotifier, {
    name: "test-host",
  });
  const { project } = createProject(db, noopNotifier, {
    name: "test-project",
    source: { type: "local_path", hostId: host.id, path: "/tmp/test" },
  });
  const thread = createThread(db, noopNotifier, {
    projectId: project.id,
    providerId: "codex",
    status,
  });
  return { db, queries, thread };
}

describe("thread conversation outline performance", () => {
  it("loads an exact materialized stable outline without event history", () => {
    const { db, queries, thread } = setup("idle");
    insertEvents(db, noopNotifier, [
      {
        threadId: thread.id,
        sequence: 1,
        type: "system/manager/user_message",
        scope: threadScope(),
        itemId: null,
        itemKind: null,
        parentToolCallId: null,
        data: JSON.stringify({ text: "Persisted response" }),
      },
    ]);
    const outlineSequence = getLatestStoredConversationOutlineSequence(db, {
      threadId: thread.id,
    });
    const first = loadThreadConversationOutline(db, thread, {
      completedTurnDisplay: "collapse",
      maxSeq: 1,
      outlineSequence,
    });
    queries.length = 0;

    const second = loadThreadConversationOutline(db, thread, {
      completedTurnDisplay: "collapse",
      maxSeq: 2,
      outlineSequence,
    });

    expect(second).toEqual({ items: first.items, maxSeq: 2 });
    expect(queries.some((query) => query.sql.includes('from "events"'))).toBe(
      false,
    );
    expect(
      queries.some((query) =>
        query.sql.includes('from "thread_conversation_outlines"'),
      ),
    ).toBe(true);
    db.$client.close();
  });

  it("rejects materialized outlines after metadata changes and rewinds", () => {
    const { db, queries, thread } = setup("idle");
    insertEvents(db, noopNotifier, [
      {
        threadId: thread.id,
        sequence: 1,
        type: "system/manager/user_message",
        scope: threadScope(),
        itemId: null,
        itemKind: null,
        parentToolCallId: null,
        data: JSON.stringify({ text: "Original response" }),
      },
    ]);
    loadThreadConversationOutline(db, thread, {
      completedTurnDisplay: "collapse",
      maxSeq: 1,
      outlineSequence: 1,
    });
    db.update(threads)
      .set({ title: "Renamed thread" })
      .where(eq(threads.id, thread.id))
      .run();
    const renamedThread = getThread(db, thread.id);
    if (renamedThread === null) {
      throw new Error("Expected renamed thread");
    }
    queries.length = 0;

    loadThreadConversationOutline(db, renamedThread, {
      completedTurnDisplay: "collapse",
      maxSeq: 1,
      outlineSequence: 1,
    });

    expect(queries.some((query) => query.sql.includes('from "events"'))).toBe(
      true,
    );
    db.transaction((tx) =>
      deleteThreadEventSuffixInTransaction(tx, {
        cutoffSequence: 1,
        oldMaxSequence: 1,
        threadId: thread.id,
      }),
    );
    queries.length = 0;

    const rewound = loadThreadConversationOutline(db, renamedThread, {
      completedTurnDisplay: "collapse",
      maxSeq: 0,
      outlineSequence: 0,
    });

    expect(rewound).toEqual({ items: [], maxSeq: 0 });
    expect(queries.some((query) => query.sql.includes('from "events"'))).toBe(
      true,
    );
    db.$client.close();
  });

  it("does not materialize active thread revisions", () => {
    const { db, thread } = setup("active");
    insertEvents(db, noopNotifier, [
      {
        threadId: thread.id,
        sequence: 1,
        type: "system/manager/user_message",
        scope: threadScope(),
        itemId: null,
        itemKind: null,
        parentToolCallId: null,
        data: JSON.stringify({ text: "Live response" }),
      },
    ]);

    loadThreadConversationOutline(db, thread, {
      completedTurnDisplay: "collapse",
      maxSeq: 1,
      outlineSequence: 1,
    });

    expect(getThreadConversationOutlineRecord(db, thread.id)).toBeNull();
    db.$client.close();
  });

  it("selects only events that can produce conversation rows", () => {
    const { db, queries, thread } = setup();
    insertEvents(db, noopNotifier, [
      {
        threadId: thread.id,
        sequence: 1,
        type: "system/manager/user_message",
        scope: threadScope(),
        itemId: null,
        itemKind: null,
        parentToolCallId: null,
        data: JSON.stringify({ text: "Visible response" }),
      },
      {
        threadId: thread.id,
        sequence: 2,
        type: "item/completed",
        scope: turnScope("turn-1"),
        providerThreadId: "provider-thread-1",
        itemId: "command-1",
        itemKind: "commandExecution",
        parentToolCallId: null,
        data: JSON.stringify({
          item: {
            id: "command-1",
            type: "commandExecution",
            command: "printf noise",
            cwd: "/tmp/test",
            status: "completed",
            approvalStatus: null,
            aggregatedOutput: "Timeline-only noise",
            exitCode: 0,
          },
        }),
      },
    ]);
    queries.length = 0;

    const outline = buildThreadConversationOutline(db, thread, {
      completedTurnDisplay: "collapse",
      maxSeq: 2,
    });

    expect(outline.items).toEqual([
      expect.objectContaining({ preview: "Visible response" }),
    ]);
    const eventSelectQueries = queries.filter((query) =>
      query.sql.includes('"events"."type" in'),
    );
    expect(eventSelectQueries).toHaveLength(1);
    expect(eventSelectQueries[0]?.sql).toContain('"events"."type" in');
    expect(eventSelectQueries[0]?.sql).not.toContain('"events"."type" not in');
    db.$client.close();
  });

  it("previews long and whitespace-heavy messages exactly", () => {
    const { db, thread } = setup("idle");
    const texts = [
      `  \n${"日本語 🚀\t\t text  ".repeat(500)}`,
      `${" \n\u3000".repeat(400)}late ${"word ".repeat(100)}`,
      `${"x".repeat(399)}${" ".repeat(5_000)}${"y ".repeat(300)}`,
      `short${"\t ".repeat(60_000)}tail \n`,
      // A whitespace-free start whose 200-char cut splits an emoji's surrogate pair.
      `日本語${"a😀".repeat(400)}`,
    ];
    insertEvents(
      db,
      noopNotifier,
      texts.map((text, index) => ({
        threadId: thread.id,
        sequence: index + 1,
        type: "system/manager/user_message" as const,
        scope: threadScope(),
        itemId: null,
        itemKind: null,
        parentToolCallId: null,
        data: JSON.stringify({ text }),
      })),
    );

    const outline = buildThreadConversationOutline(db, thread, {
      completedTurnDisplay: "collapse",
      maxSeq: texts.length,
    });

    expect(outline.items.map((item) => item.preview)).toEqual(
      texts.map((text) =>
        text.replace(/\s+/g, " ").trim().slice(0, 200).trimEnd(),
      ),
    );
    db.$client.close();
  });

  it("preserves errored-turn conversation visibility", () => {
    const { db, thread } = setup();
    insertEvents(db, noopNotifier, [
      {
        threadId: thread.id,
        sequence: 1,
        type: "turn/started",
        scope: turnScope("turn-1"),
        providerThreadId: "provider-thread-1",
        itemId: null,
        itemKind: null,
        parentToolCallId: null,
        data: JSON.stringify({}),
      },
      {
        threadId: thread.id,
        sequence: 2,
        type: "item/completed",
        scope: turnScope("turn-1"),
        providerThreadId: "provider-thread-1",
        itemId: "message-1",
        itemKind: "agentMessage",
        parentToolCallId: null,
        data: JSON.stringify({
          item: {
            id: "message-1",
            type: "agentMessage",
            text: "Failed answer collapsed behind the turn summary",
          },
        }),
      },
      {
        threadId: thread.id,
        sequence: 3,
        type: "provider/error",
        scope: turnScope("turn-1"),
        providerThreadId: "provider-thread-1",
        itemId: null,
        itemKind: null,
        parentToolCallId: null,
        data: JSON.stringify({ message: "Provider failed" }),
      },
      {
        threadId: thread.id,
        sequence: 4,
        type: "turn/completed",
        scope: turnScope("turn-1"),
        providerThreadId: "provider-thread-1",
        itemId: null,
        itemKind: null,
        parentToolCallId: null,
        data: JSON.stringify({ status: "failed" }),
      },
    ]);

    const outline = buildThreadConversationOutline(db, thread, {
      completedTurnDisplay: "collapse",
      maxSeq: 4,
    });

    expect(outline.items).toEqual([]);
    db.$client.close();
  });

  it("preserves outline parity for stripped tool calls, legacy suppressed tools, steers, and malformed rows", () => {
    const { db, thread } = setup("active");
    insertEvents(db, noopNotifier, [
      {
        threadId: thread.id,
        sequence: 1,
        type: "client/turn/requested",
        scope: threadScope(),
        itemId: null,
        itemKind: null,
        parentToolCallId: null,
        data: JSON.stringify({
          direction: "outbound",
          requestId: "creq_23456789ab",
          source: "tell",
          initiator: "user",
          input: [{ type: "text", text: "Initial prompt" }],
          target: { kind: "thread-start" },
          request: { method: "thread/start", params: {} },
          execution: {
            model: "gpt-5",
            reasoningLevel: "medium",
            permissionMode: "workspace-write",
            source: "client/turn/requested",
            serviceTier: "default",
          },
        }),
      },
      {
        threadId: thread.id,
        sequence: 2,
        type: "turn/started",
        scope: turnScope("turn-1"),
        providerThreadId: "provider-thread-1",
        itemId: null,
        itemKind: null,
        parentToolCallId: null,
        data: JSON.stringify({}),
      },
      {
        threadId: thread.id,
        sequence: 3,
        type: "turn/input/accepted",
        scope: turnScope("turn-1"),
        providerThreadId: "provider-thread-1",
        itemId: null,
        itemKind: null,
        parentToolCallId: null,
        data: JSON.stringify({ clientRequestId: "creq_23456789ab" }),
      },
      {
        threadId: thread.id,
        sequence: 4,
        type: "item/completed",
        scope: turnScope("turn-1"),
        providerThreadId: "provider-thread-1",
        itemId: "msg-1",
        itemKind: "agentMessage",
        parentToolCallId: null,
        data: JSON.stringify({
          item: {
            type: "agentMessage",
            id: "msg-1",
            text: "First reply before suppressed TodoWrite",
          },
        }),
      },
      // Legacy suppressed toolCall (must fall back so presentation.suppress=true keeps msg-1 adjacent to msg-2)
      {
        threadId: thread.id,
        sequence: 5,
        type: "item/started",
        scope: turnScope("turn-1"),
        providerThreadId: "provider-thread-1",
        itemId: "todo-1",
        itemKind: "toolCall",
        parentToolCallId: null,
        data: JSON.stringify({
          item: {
            type: "toolCall",
            id: "todo-1",
            tool: "TodoWrite",
            status: "pending",
          },
        }),
      },
      {
        threadId: thread.id,
        sequence: 6,
        type: "item/completed",
        scope: turnScope("turn-1"),
        providerThreadId: "provider-thread-1",
        itemId: "msg-2",
        itemKind: "agentMessage",
        parentToolCallId: null,
        data: JSON.stringify({
          item: {
            type: "agentMessage",
            id: "msg-2",
            text: "Second reply adjacent through suppressed tool",
          },
        }),
      },
      // Normal toolCall separates msg-2 from msg-3 (so msg-2 collapses when turn completes, unless adjacent)
      {
        threadId: thread.id,
        sequence: 7,
        type: "item/started",
        scope: turnScope("turn-1"),
        providerThreadId: "provider-thread-1",
        itemId: "write-1",
        itemKind: "toolCall",
        parentToolCallId: null,
        data: JSON.stringify({
          item: {
            type: "toolCall",
            id: "write-1",
            tool: "Write",
            arguments: { content: "x".repeat(200) },
            status: "pending",
          },
        }),
      },
      {
        threadId: thread.id,
        sequence: 8,
        type: "item/agentMessage/delta",
        scope: turnScope("turn-1"),
        providerThreadId: "provider-thread-1",
        itemId: "msg-3",
        itemKind: "agentMessage",
        parentToolCallId: null,
        data: JSON.stringify({ itemId: "msg-3", delta: "Final " }),
      },
      {
        threadId: thread.id,
        sequence: 9,
        type: "item/completed",
        scope: turnScope("turn-1"),
        providerThreadId: "provider-thread-1",
        itemId: "msg-3",
        itemKind: "agentMessage",
        parentToolCallId: null,
        data: JSON.stringify({
          item: {
            type: "agentMessage",
            id: "msg-3",
            text: "Final answer",
          },
        }),
      },
      {
        threadId: thread.id,
        sequence: 10,
        type: "client/turn/requested",
        scope: threadScope(),
        itemId: null,
        itemKind: null,
        parentToolCallId: null,
        data: JSON.stringify({
          direction: "outbound",
          requestId: "creq_23456789ac",
          source: "tell",
          initiator: "user",
          input: [{ type: "text", text: "Rejected steer" }],
          target: { kind: "steer", expectedTurnId: "turn-1" },
          request: { method: "turn/start", params: {} },
          execution: {
            model: "gpt-5",
            reasoningLevel: "medium",
            permissionMode: "workspace-write",
            source: "client/turn/requested",
            serviceTier: "default",
          },
        }),
      },
      {
        threadId: thread.id,
        sequence: 11,
        type: "client/turn/rejected",
        scope: threadScope(),
        itemId: null,
        itemKind: null,
        parentToolCallId: null,
        data: JSON.stringify({
          requestId: "creq_23456789ac",
          reason: "rejected",
          message: "Rejected",
        }),
      },
      {
        threadId: thread.id,
        sequence: 12,
        type: "turn/completed",
        scope: turnScope("turn-1"),
        providerThreadId: "provider-thread-1",
        itemId: null,
        itemKind: null,
        parentToolCallId: null,
        data: JSON.stringify({ status: "completed" }),
      },
    ]);

    const outline = buildThreadConversationOutline(db, thread, {
      completedTurnDisplay: "collapse",
      maxSeq: 12,
    });
    expect(outline.items.map((item) => `${item.role}:${item.preview}`)).toEqual(
      [
        "user:Initial prompt",
        "assistant:First reply before suppressed TodoWrite",
        "assistant:Final answer",
        "user:Rejected steer",
      ],
    );

    // Rejected legacy clientRequestSequence still falls back to Zod and throws
    insertEvents(db, noopNotifier, [
      {
        threadId: thread.id,
        sequence: 13,
        type: "turn/input/accepted",
        scope: turnScope("turn-1"),
        providerThreadId: "provider-thread-1",
        itemId: null,
        itemKind: null,
        parentToolCallId: null,
        data: JSON.stringify({
          clientRequestId: "creq_23456789ad",
          clientRequestSequence: 1,
        }),
      },
    ]);
    expect(() =>
      buildThreadConversationOutline(db, thread, {
        completedTurnDisplay: "collapse",
        maxSeq: 13,
      }),
    ).toThrow(/legacy request sequence/u);
    db.$client.close();
  });
});
