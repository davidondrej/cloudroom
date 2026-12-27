import { describe, expect, it } from "vitest";
import {
  encodeClientTurnRequestIdNumber,
  threadScope,
  turnScope,
} from "@cloudroom/domain";
import type { ClientTurnRequestId, Thread } from "@cloudroom/domain";
import {
  createConnection,
  createProject,
  createThread,
  insertEvents,
  migrate,
  noopNotifier,
  upsertHost,
} from "@cloudroom/db";
import type { DbConnection } from "@cloudroom/db";
import { buildThreadTimelineWithProfile } from "../../../src/services/threads/timeline.js";

const providerThreadId = "provider-root";
const execution = {
  model: "gpt-5",
  serviceTier: "default",
  reasoningLevel: "medium",
  permissionMode: "full",
  source: "client/turn/requested",
} as const;

const requestId = (value: number): ClientTurnRequestId =>
  encodeClientTurnRequestIdNumber({ value });

function setup(): { db: DbConnection; thread: Thread } {
  const db = createConnection(":memory:");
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
    providerId: "claude-code",
    status: "active",
  });
  return { db, thread };
}

function seedThreadWithEarlyHeadState(
  db: DbConnection,
  thread: Thread,
  turns: number,
  itemsPerTurn: number,
  hiddenTurn?: number,
): void {
  const events: Parameters<typeof insertEvents>[2] = [];
  let sequence = 0;
  for (let turn = 1; turn <= turns; turn += 1) {
    const turnId = `turn-${turn}`;
    const clientRequestId = requestId(turn);
    events.push({
      threadId: thread.id,
      sequence: (sequence += 1),
      type: "client/turn/requested",
      scope: threadScope(),
      itemId: null,
      itemKind: null,
      parentToolCallId: null,
      data: JSON.stringify({
        direction: "outbound",
        source: "tell",
        initiator: "user",
        request: { method: "turn/start", params: {} },
        requestId: clientRequestId,
        senderThreadId: null,
        input:
          turn === hiddenTurn
            ? [
                { type: "text", text: "Continue", visibility: "agent-only" },
                {
                  type: "localFile",
                  path: "/tmp/h.md",
                  visibility: "agent-only",
                },
              ]
            : [{ type: "text", text: `Message ${turn}`, mentions: [] }],
        target: turn === 1 ? { kind: "thread-start" } : { kind: "new-turn" },
        execution,
      }),
    });
    events.push({
      threadId: thread.id,
      sequence: (sequence += 1),
      type: "turn/started",
      scope: turnScope(turnId),
      providerThreadId,
      itemId: null,
      itemKind: null,
      parentToolCallId: null,
      data: JSON.stringify({}),
    });
    events.push({
      threadId: thread.id,
      sequence: (sequence += 1),
      type: "turn/input/accepted",
      scope: turnScope(turnId),
      providerThreadId,
      itemId: null,
      itemKind: null,
      parentToolCallId: null,
      data: JSON.stringify({ clientRequestId }),
    });

    if (turn === 1) {
      events.push({
        threadId: thread.id,
        sequence: (sequence += 1),
        type: "thread/goal/updated",
        scope: threadScope(),
        itemId: null,
        itemKind: null,
        parentToolCallId: null,
        data: JSON.stringify({
          threadId: thread.id,
          providerThreadId,
          objective: "Land the timeline fix",
          status: "active",
          tokenBudget: null,
          tokensUsed: 120,
          timeUsedSeconds: 45,
        }),
      });
      events.push({
        threadId: thread.id,
        sequence: (sequence += 1),
        type: "item/completed",
        scope: turnScope(turnId),
        providerThreadId,
        itemId: "plan-1",
        itemKind: "planSteps",
        parentToolCallId: null,
        data: JSON.stringify({
          providerThreadId,
          item: {
            type: "planSteps",
            id: "plan-1",
            steps: [
              { step: "Shipping the thing", status: "active" },
              { step: "Write the docs", status: "pending" },
            ],
            status: "completed",
          },
        }),
      });
      events.push({
        threadId: thread.id,
        sequence: (sequence += 1),
        type: "item/started",
        scope: turnScope(turnId),
        providerThreadId,
        itemId: "wf-1",
        itemKind: "backgroundTask",
        parentToolCallId: null,
        data: JSON.stringify({
          providerThreadId,
          item: {
            id: "wf-1",
            type: "backgroundTask",
            taskType: "local_workflow",
            description: "long running workflow",
            status: "pending",
            taskStatus: "running",
            skipTranscript: false,
            workflowName: "fixture-mini",
            usage: { totalTokens: 100, toolUses: 2, durationMs: 1500 },
          },
        }),
      });
    }

    for (let item = 0; item < itemsPerTurn; item += 1) {
      events.push({
        threadId: thread.id,
        sequence: (sequence += 1),
        type: "item/completed",
        scope: turnScope(turnId),
        providerThreadId,
        itemId: `${turnId}-item-${item}`,
        itemKind: "agentMessage",
        parentToolCallId: null,
        data: JSON.stringify({
          item: {
            type: "agentMessage",
            id: `${turnId}-item-${item}`,
            text: `Turn ${turn} item ${item}`,
          },
        }),
      });
    }
  }
  insertEvents(db, noopNotifier, events);
}

const baseOptions = {
  includeDiagnosticOperations: false,
  includeNestedRows: true,
  maxInlineOutputChars: null,
  maxSeq: 0,
  page: { kind: "latest", segmentLimit: 20 } as const,
};

describe("timeline head state under a budgeted window", () => {
  it("keeps goal, todos, and a running workflow when the budget excludes the turn that set them", () => {
    const { db, thread } = setup();
    seedThreadWithEarlyHeadState(db, thread, 12, 60);

    const unbudgeted = buildThreadTimelineWithProfile(db, thread, {
      completedTurnDisplay: "collapse",
      ...baseOptions,
      eventBudget: 1_000_000,
    }).response;
    const budgeted = buildThreadTimelineWithProfile(db, thread, {
      completedTurnDisplay: "collapse",
      ...baseOptions,
      eventBudget: 100,
    }).response;

    expect(budgeted.timelinePage.returnedSegmentCount).toBeLessThan(
      unbudgeted.timelinePage.returnedSegmentCount,
    );

    expect(unbudgeted.pendingTodos?.items.map((item) => item.text)).toContain(
      "Shipping the thing",
    );
    expect(budgeted.pendingTodos?.items.map((item) => item.text)).toContain(
      "Shipping the thing",
    );

    expect(unbudgeted.goal).not.toBeNull();
    expect(budgeted.goal).toEqual(unbudgeted.goal);

    expect(unbudgeted.activeWorkflows).toHaveLength(1);
    expect(budgeted.activeWorkflows).toHaveLength(1);
  });

  it("keeps the latest page and its cursor when a hidden turn outgrows the budget", () => {
    const { db, thread } = setup();
    seedThreadWithEarlyHeadState(db, thread, 3, 60, 3);

    const budgeted = buildThreadTimelineWithProfile(db, thread, {
      completedTurnDisplay: "collapse",
      ...baseOptions,
      eventBudget: 50,
    }).response;

    // Early head state can't swallow the hidden turn, and the page stays on it (#3624).
    expect(budgeted.rows.length).toBeGreaterThan(0);
    expect(new Set(budgeted.rows.map((row) => row.turnId))).toEqual(
      new Set(["turn-3"]),
    );
    expect(budgeted.timelinePage.hasOlderRows).toBe(true);
    expect(budgeted.timelinePage.olderCursor).not.toBeNull();
  });

  it("still reports no head state when the thread never set any", () => {
    const { db, thread } = setup();
    const events: Parameters<typeof insertEvents>[2] = [];
    events.push({
      threadId: thread.id,
      sequence: 1,
      type: "client/turn/requested",
      scope: threadScope(),
      itemId: null,
      itemKind: null,
      parentToolCallId: null,
      data: JSON.stringify({
        direction: "outbound",
        source: "tell",
        initiator: "user",
        request: { method: "turn/start", params: {} },
        requestId: requestId(1),
        senderThreadId: null,
        input: [{ type: "text", text: "hello", mentions: [] }],
        target: { kind: "thread-start" },
        execution,
      }),
    });
    insertEvents(db, noopNotifier, events);

    const budgeted = buildThreadTimelineWithProfile(db, thread, {
      completedTurnDisplay: "collapse",
      ...baseOptions,
      eventBudget: 100,
    }).response;
    expect(budgeted.pendingTodos).toBeNull();
    expect(budgeted.goal).toBeNull();
    expect(budgeted.activeWorkflows).toHaveLength(0);
  });
});
