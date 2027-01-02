import { describe, expect, it, vi } from "vitest";
import { formatThreadTimelineText } from "@cloudroom/thread-view";
import {
  encodeClientTurnRequestIdNumber,
  LOCAL_WORKFLOW_TASK_TYPE,
  THREAD_CONTEXT_CLEAR_OPERATION,
  type ThreadEventItemType,
  type ThreadEventType,
} from "@cloudroom/domain";
import {
  createThread,
  deleteThreadEventSuffixInTransaction,
  getLatestThreadSequence,
  LiveStreamBuffer,
  noopNotifier,
  pruneContextWindowUsageEventsBeforeSequence,
  pruneResolvedItemDeltas,
} from "@cloudroom/db";
import { buildThreadTimelineWithProfile } from "../../../src/services/threads/timeline.js";
import { pruneThreadEventHistory } from "../../../src/services/system/event-pruning.js";
import {
  clearTimelineOrderingContextCache,
  getTimelineGroupingContext,
} from "../../../src/services/threads/timeline-context-order.js";
import type { ThreadTimelinePageRequest } from "../../../src/services/threads/timeline-pagination.js";
import {
  countTimelineSelectionMemoEntries,
  forgetLatestTimelineSelections,
  lookupLatestTimelineSelection,
  readTimelineSelectionMemoDataChars,
  readTimelineSelectionMemoRetainedRows,
  rememberLatestTimelineSelection,
  setTimelineSelectionMemoMaxDataCharsForTesting,
  TIMELINE_SELECTION_MEMO_MAX_ENTRIES,
  TIMELINE_SELECTION_MEMO_MAX_ROWS,
} from "../../../src/services/threads/timeline-selection-memo.js";
import { createTestProviderRegistry } from "../../helpers/provider-registry.js";
import {
  appendRows as append,
  createRandom,
  PROVIDER_THREAD_ID as providerThreadId,
  withTestThread,
  type Random,
  type RowSpec,
  type TestThread,
} from "../../helpers/timeline-cache-fixture.js";
import {
  buildRouteTimelinePage,
  clearCrossBuildTimelineCaches,
  selectionWasReused,
  type BuiltTimelinePage,
  type TimelineVariant,
} from "../../provider-corpus/corpus-harness.js";

interface BuildArgs {
  eventBudget: number;
  includeDiagnosticOperations: boolean;
  maxSeq?: number;
  page: ThreadTimelinePageRequest;
  responseByteBudget?: number;
  variant: TimelineVariant;
}

interface ClosedTurn {
  commandId: string | null;
  messageId: string | null;
  turnId: string;
}

interface SessionState {
  closedTurns: ClosedTurn[];
  itemCounter: number;
  lastCommandId: string | null;
  lastMessageId: string | null;
  openCommandId: string | null;
  openMessage: { id: string; text: string } | null;
  openReasoningId: string | null;
  openTaskId: string | null;
  openToolCallId: string | null;
  openTurnId: string | null;
  requestCounter: number;
  turnCounter: number;
}

const SEEDS = 5;
const STEPS = 70;
const execution = {
  model: "gpt-5",
  serviceTier: "default",
  reasoningLevel: "medium",
  permissionMode: "full",
  source: "client/turn/requested",
} as const;
const registry = await createTestProviderRegistry();

function userRequest(
  value: number,
  target: Record<string, unknown>,
  text: string,
): RowSpec {
  return {
    data: {
      direction: "outbound",
      source: "tell",
      initiator: "user",
      request: { method: "turn/start", params: {} },
      requestId: encodeClientTurnRequestIdNumber({ value }),
      senderThreadId: null,
      input: [{ type: "text", text, mentions: [] }],
      target,
      execution,
    },
    type: "client/turn/requested",
  };
}

function acceptedInput(value: number, turnId: string): RowSpec {
  return {
    data: { clientRequestId: encodeClientTurnRequestIdNumber({ value }) },
    turnId,
    type: "turn/input/accepted",
  };
}

function itemRow(
  type: "item/started" | "item/completed",
  turnId: string,
  item: Record<string, unknown> & { id: string; type: ThreadEventItemType },
  parentToolCallId: string | null = null,
): RowSpec {
  return {
    data: {
      item: parentToolCallId === null ? item : { ...item, parentToolCallId },
    },
    itemId: item.id,
    itemKind: item.type,
    parentToolCallId,
    turnId,
    type,
  };
}

function deltaRow(
  type: ThreadEventType,
  turnId: string,
  itemId: string,
  delta: string,
): RowSpec {
  return { data: { itemId, delta }, itemId, turnId, type };
}

function messageDelta(turnId: string, itemId: string, delta: string): RowSpec {
  return deltaRow("item/agentMessage/delta", turnId, itemId, delta);
}

function messageStarted(turnId: string, id: string): RowSpec {
  return itemRow("item/started", turnId, {
    id,
    text: "",
    type: "agentMessage",
  });
}

function agentToolCall(
  type: "item/started" | "item/completed",
  turnId: string,
  id: string,
): RowSpec {
  return itemRow(type, turnId, {
    arguments: { prompt: "Investigate" },
    id,
    ...(type === "item/started"
      ? { status: "pending" }
      : { result: "done", status: "completed" }),
    tool: "Agent",
    type: "toolCall",
  });
}

function childCommand(
  turnId: string,
  id: string,
  parentToolCallId: string,
): RowSpec {
  return itemRow(
    "item/completed",
    turnId,
    {
      aggregatedOutput: "child output\n",
      approvalStatus: null,
      command: "echo child",
      cwd: "/tmp/memo",
      exitCode: 0,
      id,
      status: "completed",
      type: "commandExecution",
    },
    parentToolCallId,
  );
}

function workflowTask(id: string, completed: boolean) {
  return {
    description: "workflow",
    id,
    skipTranscript: false,
    status: completed ? "completed" : "pending",
    taskStatus: completed ? "completed" : "running",
    taskType: LOCAL_WORKFLOW_TASK_TYPE,
    type: "backgroundTask",
    workflowName: "workflow",
  } as const;
}

function workflowTaskUpdate(id: string, completed: boolean): RowSpec {
  return {
    data: { item: workflowTask(id, completed) },
    itemId: id,
    itemKind: "backgroundTask",
    providerThreadId,
    type: completed
      ? "item/backgroundTask/completed"
      : "item/backgroundTask/progress",
  };
}

function contextUsage(
  turnId: string,
  usedTokens: number,
  parentToolCallId: string | null = null,
): RowSpec {
  return {
    data: {
      contextWindowUsage: {
        estimated: false,
        modelContextWindow: 200_000,
        usedTokens,
      },
    },
    parentToolCallId,
    turnId,
    type: "thread/contextWindowUsage/updated",
  };
}

function completeTurn(
  state: SessionState,
  turnId: string,
  status = "completed",
): RowSpec {
  closeTurn(state, turnId);
  return { data: { status }, turnId, type: "turn/completed" };
}

function startTurn(state: SessionState): RowSpec[] {
  state.turnCounter += 1;
  state.requestCounter += 1;
  const turnId = `turn-${state.turnCounter}`;
  state.openTurnId = turnId;
  state.openMessage = null;
  state.openReasoningId = null;
  state.openCommandId = null;
  state.openToolCallId = null;
  state.lastCommandId = null;
  state.lastMessageId = null;
  return [
    userRequest(
      state.requestCounter,
      state.turnCounter === 1 ? { kind: "thread-start" } : { kind: "new-turn" },
      `User message ${state.turnCounter}`,
    ),
    { data: {}, turnId, type: "turn/started" },
    acceptedInput(state.requestCounter, turnId),
  ];
}

function nextItemId(state: SessionState, prefix: string): string {
  state.itemCounter += 1;
  return `${prefix}-${state.itemCounter}`;
}

function closeTurn(state: SessionState, turnId: string): void {
  state.closedTurns.push({
    commandId: state.lastCommandId,
    messageId: state.lastMessageId,
    turnId,
  });
  state.openTurnId = null;
}

function lateDeltaRows(state: SessionState, random: Random): RowSpec[] {
  const closed =
    state.closedTurns[Math.floor(random() * state.closedTurns.length)];
  if (closed === undefined) return [];
  if (closed.commandId !== null && random() < 0.6) {
    return [
      deltaRow(
        "item/commandExecution/outputDelta",
        closed.turnId,
        closed.commandId,
        "late output\n",
      ),
    ];
  }
  return [
    messageDelta(
      closed.turnId,
      closed.messageId ?? nextItemId(state, "late-message"),
      random() < 0.5 ? "late line\n" : "late word ",
    ),
  ];
}

function contextClear(operationId: string): RowSpec {
  return {
    data: {
      operation: THREAD_CONTEXT_CLEAR_OPERATION,
      operationId,
      status: "completed",
      message: "Fresh context",
    },
    type: "system/operation",
  };
}

function randomSessionRows(state: SessionState, random: Random): RowSpec[] {
  const turnId = state.openTurnId;
  const outOfOrder = random();
  if (outOfOrder < 0.05 && state.closedTurns.length > 0) {
    return lateDeltaRows(state, random);
  }
  if (outOfOrder < 0.08) {
    const turnNumber = state.turnCounter + 1;
    return [
      messageDelta(
        `turn-${turnNumber}`,
        `early-message-${turnNumber}`,
        "early ",
      ),
    ];
  }
  if (turnId === null) {
    if (random() < 0.1) {
      return [contextClear(`clear-${state.itemCounter}`)];
    }
    return startTurn(state);
  }
  const choice = random();
  if (choice < 0.34) {
    const rows: RowSpec[] = [];
    if (state.openMessage === null) {
      state.openMessage = { id: nextItemId(state, "message"), text: "" };
      state.lastMessageId = state.openMessage.id;
      rows.push(messageStarted(turnId, state.openMessage.id));
    }
    const count = 1 + Math.floor(random() * 3);
    for (let index = 0; index < count; index += 1) {
      const delta = random() < 0.3 ? `line ${index}\n` : `word${index} `;
      state.openMessage.text += delta;
      rows.push(messageDelta(turnId, state.openMessage.id, delta));
    }
    return rows;
  }
  if (choice < 0.4 && state.openMessage !== null) {
    const message = state.openMessage;
    state.openMessage = null;
    return [
      itemRow("item/completed", turnId, {
        id: message.id,
        text: message.text,
        type: "agentMessage",
      }),
    ];
  }
  if (choice < 0.48) {
    const rows: RowSpec[] = [];
    if (state.openReasoningId === null) {
      state.openReasoningId = nextItemId(state, "reasoning");
      rows.push(
        itemRow("item/started", turnId, {
          content: [],
          id: state.openReasoningId,
          summary: [],
          type: "reasoning",
        }),
      );
    }
    rows.push(
      deltaRow(
        random() < 0.5
          ? "item/reasoning/textDelta"
          : "item/reasoning/summaryTextDelta",
        turnId,
        state.openReasoningId,
        "thinking ",
      ),
    );
    if (random() < 0.2) {
      rows.push(
        itemRow("item/completed", turnId, {
          content: ["thinking"],
          id: state.openReasoningId,
          summary: ["summary"],
          type: "reasoning",
        }),
      );
      state.openReasoningId = null;
    }
    return rows;
  }
  if (choice < 0.56) {
    const rows: RowSpec[] = [];
    const command = {
      approvalStatus: null,
      command: "pnpm test",
      cwd: "/tmp/memo",
      type: "commandExecution",
    } as const;
    if (state.openCommandId === null) {
      state.openCommandId = nextItemId(state, "command");
      state.lastCommandId = state.openCommandId;
      rows.push(
        itemRow("item/started", turnId, {
          ...command,
          id: state.openCommandId,
          status: "pending",
        }),
      );
    }
    rows.push(
      deltaRow(
        "item/commandExecution/outputDelta",
        turnId,
        state.openCommandId,
        "ok\n",
      ),
    );
    if (random() < 0.3) {
      rows.push(
        itemRow("item/completed", turnId, {
          ...command,
          aggregatedOutput: "ok\n",
          exitCode: 0,
          id: state.openCommandId,
          status: "completed",
        }),
      );
      state.openCommandId = null;
    }
    return rows;
  }
  if (choice < 0.64) {
    if (state.openToolCallId === null) {
      state.openToolCallId = nextItemId(state, "agent");
      return [agentToolCall("item/started", turnId, state.openToolCallId)];
    }
    const toolCallId = state.openToolCallId;
    const roll = random();
    if (roll < 0.35) {
      return [
        {
          data: { itemId: toolCallId, message: "working" },
          itemId: toolCallId,
          turnId,
          type: "item/toolCall/progress",
        },
      ];
    }
    if (roll < 0.75) {
      return [childCommand(turnId, nextItemId(state, "child"), toolCallId)];
    }
    state.openToolCallId = null;
    return [agentToolCall("item/completed", turnId, toolCallId)];
  }
  if (choice < 0.7) {
    state.requestCounter += 1;
    return [
      userRequest(
        state.requestCounter,
        { kind: "steer", expectedTurnId: turnId },
        `Steer ${state.requestCounter}`,
      ),
      acceptedInput(state.requestCounter, turnId),
    ];
  }
  if (choice < 0.8) {
    const roll = random();
    if (roll < 0.4) {
      return [contextUsage(turnId, state.itemCounter * 10)];
    }
    if (roll < 0.7) {
      const breakdown = {
        cachedInputTokens: 0,
        inputTokens: 10,
        outputTokens: 5,
        reasoningOutputTokens: 0,
        totalTokens: 15,
      };
      return [
        {
          data: {
            tokenUsage: {
              last: breakdown,
              modelContextWindow: 200_000,
              total: breakdown,
            },
          },
          turnId,
          type: "thread/tokenUsage/updated",
        },
      ];
    }
    return [
      { data: { diff: "diff --git" }, turnId, type: "turn/diff/updated" },
    ];
  }
  if (choice < 0.86) {
    if (state.openTaskId === null) {
      state.openTaskId = `task:${nextItemId(state, "wf")}`;
      return [
        itemRow("item/started", turnId, workflowTask(state.openTaskId, false)),
      ];
    }
    const taskId = state.openTaskId;
    const completed = random() < 0.4;
    if (completed) state.openTaskId = null;
    return [workflowTaskUpdate(taskId, completed)];
  }
  if (choice < 0.93) {
    return [completeTurn(state, turnId)];
  }
  closeTurn(state, turnId);
  return [
    { data: { reason: "manual-stop" }, type: "system/thread/interrupted" },
  ];
}

function expectWarmEqualsCold(
  testThread: TestThread,
  args: BuildArgs,
  label: string,
): BuiltTimelinePage {
  const build = (db: TestThread["db"]) =>
    buildRouteTimelinePage({
      ...args,
      db,
      registry,
      thread: testThread.thread,
    });
  const warm = build(testThread.db);
  clearCrossBuildTimelineCaches(testThread.coldDb);
  clearTimelineOrderingContextCache(testThread.coldDb);
  const cold = build(testThread.coldDb);
  expect(selectionWasReused(cold.profile)).toBe(false);
  expect(JSON.stringify(warm.response), label).toBe(
    JSON.stringify(cold.response),
  );
  const profileSummary = ({ profile }: BuiltTimelinePage) => ({
    eventDataBytes: profile.eventDataBytes,
    eventRowCount: profile.eventRowCount,
    selectionStrategy: profile.selectionStrategy,
  });
  expect(profileSummary(warm), label).toEqual(profileSummary(cold));
  return warm;
}

function walkOlderPages(
  testThread: TestThread,
  latest: BuiltTimelinePage,
  args: BuildArgs,
  label: string,
): void {
  let page = latest;
  for (let depth = 0; depth < 10; depth += 1) {
    const cursor = page.response.timelinePage.olderCursor;
    if (!page.response.timelinePage.hasOlderRows || cursor === null) return;
    page = expectWarmEqualsCold(
      testThread,
      {
        ...args,
        page: {
          beforeCursor: cursor,
          kind: "older",
          segmentLimit: args.page.segmentLimit,
        },
      },
      `${label} older ${depth}`,
    );
  }
}

function initialState(): SessionState {
  return {
    closedTurns: [],
    itemCounter: 0,
    lastCommandId: null,
    lastMessageId: null,
    openCommandId: null,
    openMessage: null,
    openReasoningId: null,
    openTaskId: null,
    openToolCallId: null,
    openTurnId: null,
    requestCounter: 0,
    turnCounter: 0,
  };
}

function latestArgs(
  variant: TimelineVariant,
  includeDiagnosticOperations = false,
): BuildArgs {
  return {
    eventBudget: 20,
    includeDiagnosticOperations,
    page: { kind: "latest", segmentLimit: 3 },
    variant,
  };
}

const singleSegmentArgs: BuildArgs = {
  eventBudget: 200,
  includeDiagnosticOperations: false,
  page: { kind: "latest", segmentLimit: 1 },
  variant: "default",
};

function goalRow(threadId: string, objective: string): RowSpec {
  return {
    data: {
      threadId,
      providerThreadId,
      objective,
      status: "active",
      tokenBudget: null,
      tokensUsed: 1,
      timeUsedSeconds: 1,
    },
    providerThreadId,
    type: "thread/goal/updated",
  };
}

function planStepsRow(turnId: string, id: string, step: string): RowSpec {
  return itemRow("item/completed", turnId, {
    type: "planSteps",
    id,
    steps: [
      { step, status: "active" },
      { step: `${step} docs`, status: "pending" },
    ],
    status: "completed",
  });
}

function steerTo(expectedTurnId: string, kind = "steer") {
  return { kind, expectedTurnId };
}

function rejected(value: number): RowSpec {
  return {
    data: {
      requestId: encodeClientTurnRequestIdNumber({ value }),
      reason: "turn_not_active",
      message: "Turn ended",
    },
    type: "client/turn/rejected",
  };
}

function rateLimitsRow(): RowSpec {
  return {
    data: {
      rateLimits: {
        providerId: "codex",
        status: "allowed",
        kind: "subscription-window",
        windows: [],
        reachedReason: null,
        overageStatus: null,
        overageReason: null,
      },
    },
    providerThreadId,
    type: "provider/rateLimits/updated",
  };
}

function warningRow(turnId: string): RowSpec {
  return {
    data: { category: "general", summary: "Bash was denied" },
    turnId,
    type: "provider/warning",
  };
}

describe("latest timeline selection memo", () => {
  it("keeps a tell recorded inside an open turn before its reply in a limited log", () => {
    for (const initiator of ["user", "agent"]) {
      withTestThread((testThread) => {
        const state = initialState();
        const tell = userRequest(2, { kind: "new-turn" }, "Check changes");
        tell.data!.initiator = initiator;
        if (initiator === "agent") tell.data!.senderThreadId = "thr_parent";
        append(testThread, [
          ...startTurn(state),
          completeTurn(state, "turn-1"),
          { type: "turn/started", turnId: "turn-2" },
          tell,
          agentToolCall("item/completed", "turn-2", "tool"),
          itemRow("item/completed", "turn-2", {
            id: "reply", type: "agentMessage", text: "Changes checked",
          }),
          { type: "turn/completed", turnId: "turn-2", data: { status: "completed" } },
        ]);
        for (const completedTurnDisplay of ["collapse", "flat"] as const) {
          for (const segmentLimit of [1, 2]) {
            const { response } = buildThreadTimelineWithProfile(testThread.db, testThread.thread, {
              completedTurnDisplay,
              eventBudget: 200,
              includeDiagnosticOperations: false,
              maxInlineOutputChars: 32_000,
              maxSeq: 0,
              page: { kind: "latest", segmentLimit },
            });
            const log = formatThreadTimelineText(response.rows);
            expect.soft(log, `${initiator} ${completedTurnDisplay} ${segmentLimit}`)
              .toMatch(/Check changes.*Changes checked/s);
          }
        }
      });
    }
  });

  it("matches a cold build over randomized streaming, out-of-order deltas, rewrites, prunes and context clears", () => {
    let reused = 0;
    let rebuilt = 0;
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const random = createRandom(seed);
      withTestThread((testThread) => {
        const state = initialState();
        for (let step = 0; step < STEPS; step += 1) {
          const roll = random();
          const latest = getLatestThreadSequence(testThread.db, {
            threadId: testThread.thread.id,
          });
          if (step > 8 && roll < 0.05) {
            testThread.db.transaction((tx) => {
              deleteThreadEventSuffixInTransaction(tx, {
                cutoffSequence: Math.max(1, latest - Math.floor(random() * 3)),
                oldMaxSequence: latest,
                threadId: testThread.thread.id,
              });
            });
            Object.assign(state, {
              ...initialState(),
              closedTurns: state.closedTurns,
              itemCounter: state.itemCounter,
              requestCounter: state.requestCounter,
              turnCounter: state.turnCounter,
            });
          } else if (step > 8 && roll < 0.1) {
            pruneThreadEventHistory(
              { db: testThread.db },
              { mode: "active", threadId: testThread.thread.id },
            );
            pruneContextWindowUsageEventsBeforeSequence(testThread.db, {
              sequenceCutoff: latest,
              threadId: testThread.thread.id,
            });
          } else {
            append(testThread, randomSessionRows(state, random));
          }
          const label = JSON.stringify({ seed, step });
          const includeDiagnosticOperations = random() < 0.2;
          const warm = expectWarmEqualsCold(
            testThread,
            latestArgs("default", includeDiagnosticOperations),
            label,
          );
          if (selectionWasReused(warm.profile)) {
            reused += 1;
          } else {
            rebuilt += 1;
          }
          expectWarmEqualsCold(
            testThread,
            latestArgs("nested", includeDiagnosticOperations),
            `${label} nested`,
          );
          if (step % 10 === 9) {
            walkOlderPages(
              testThread,
              warm,
              latestArgs("default", includeDiagnosticOperations),
              label,
            );
          }
        }
      });
    }
    expect(reused).toBeGreaterThan(SEEDS * 10);
    expect(rebuilt).toBeGreaterThan(SEEDS * 15);
  }, 120_000);

  it("reads the append range only when the latest sequence advances", () => {
    withTestThread((testThread) => {
      const args = latestArgs("default");
      append(testThread, [
        ...startTurn(initialState()),
        messageStarted("turn-1", "message-1"),
      ]);
      expectWarmEqualsCold(testThread, args, "initial");
      const prepare = vi.spyOn(testThread.db.$client, "prepare");
      const range = expect.stringContaining(
        '"sequence" > ? and "events"."sequence" <= ?',
      );
      try {
        const same = expectWarmEqualsCold(testThread, args, "unchanged");
        expect(selectionWasReused(same.profile)).toBe(true);
        expect(prepare).not.toHaveBeenCalledWith(range);

        append(testThread, [messageDelta("turn-1", "message-1", "Hello")]);
        expectWarmEqualsCold(testThread, args, "appended");
        expect(prepare).toHaveBeenCalledWith(range);
      } finally {
        prepare.mockRestore();
      }
    });
  });

  it("reuses the selection for root deltas, plain items, tool calls and their child rows, and rebuilds for a child row past a user request", () => {
    withTestThread((testThread) => {
      const args = latestArgs("default");
      append(testThread, [
        ...startTurn(initialState()),
        messageStarted("turn-1", "message-1"),
      ]);
      const initial = expectWarmEqualsCold(testThread, args, "initial");
      expect(selectionWasReused(initial.profile)).toBe(false);

      append(testThread, [
        messageDelta("turn-1", "message-1", "Hello"),
        messageDelta("turn-1", "message-1", " world\n"),
        contextUsage("turn-1", 12),
      ]);
      const delta = expectWarmEqualsCold(testThread, args, "delta");
      expect(selectionWasReused(delta.profile)).toBe(true);
      const nested = expectWarmEqualsCold(
        testThread,
        latestArgs("nested"),
        "nested at the same sequence",
      );
      expect(selectionWasReused(nested.profile)).toBe(true);

      append(testThread, [
        itemRow("item/started", "turn-1", {
          approvalStatus: null,
          command: "ls",
          cwd: "/tmp/memo",
          id: "command-1",
          status: "pending",
          type: "commandExecution",
        }),
      ]);
      const lifecycle = expectWarmEqualsCold(testThread, args, "lifecycle");
      expect(selectionWasReused(lifecycle.profile)).toBe(true);

      const search = {
        id: "search-1",
        mode: "content",
        query: "TODO",
      } as const;
      append(testThread, [
        itemRow("item/started", "turn-1", {
          ...search,
          status: "pending",
          type: "search",
        }),
        itemRow("item/completed", "turn-1", {
          ...search,
          status: "completed",
          type: "search",
        }),
        itemRow("item/started", "turn-1", {
          id: "plan-1",
          text: "",
          type: "plan",
        }),
        itemRow("item/completed", "turn-1", {
          id: "compaction-1",
          type: "contextCompaction",
        }),
      ]);
      const plainKinds = expectWarmEqualsCold(
        testThread,
        args,
        "search, plan, compaction",
      );
      expect(selectionWasReused(plainKinds.profile)).toBe(true);

      append(testThread, [agentToolCall("item/started", "turn-1", "agent-1")]);
      const toolCall = expectWarmEqualsCold(
        testThread,
        args,
        "childless tool call",
      );
      expect(selectionWasReused(toolCall.profile)).toBe(true);

      append(testThread, [
        deltaRow(
          "item/commandExecution/outputDelta",
          "turn-1",
          "command-1",
          "file\n",
        ),
      ]);
      const outputDelta = expectWarmEqualsCold(testThread, args, "output");
      expect(selectionWasReused(outputDelta.profile)).toBe(true);

      append(testThread, [
        {
          ...messageDelta("turn-1", "message-1", "nested"),
          parentToolCallId: "agent-1",
        },
      ]);
      const parented = expectWarmEqualsCold(testThread, args, "parented");
      expect(selectionWasReused(parented.profile)).toBe(true);

      append(testThread, [
        agentToolCall("item/completed", "turn-1", "agent-1"),
      ]);
      const delegatingCompleted = expectWarmEqualsCold(
        testThread,
        args,
        "tool call with child rows",
      );
      expect(selectionWasReused(delegatingCompleted.profile)).toBe(true);

      append(testThread, [agentToolCall("item/started", "turn-1", "agent-2")]);
      expectWarmEqualsCold(testThread, args, "agent-2 started");
      // A system notice and a steer at the running turn don't move the boundary.
      const notice = userRequest(2, { kind: "new-turn" }, "Task finished");
      notice.data!.initiator = "system";
      append(testThread, [
        notice,
        userRequest(3, { kind: "steer", expectedTurnId: "turn-1" }, "Steer"),
      ]);
      expectWarmEqualsCold(testThread, args, "notice and steer");
      append(testThread, [childCommand("turn-1", "child-2", "agent-2")]);
      const pastNotice = expectWarmEqualsCold(testThread, args, "past notice");
      expect(selectionWasReused(pastNotice.profile)).toBe(true);
      append(testThread, [userRequest(4, { kind: "new-turn" }, "Next")]);
      expectWarmEqualsCold(testThread, args, "user request");
      append(testThread, [childCommand("turn-1", "child-3", "agent-2")]);
      const pastRequest = expectWarmEqualsCold(
        testThread,
        args,
        "child row past a user request",
      );
      expect(selectionWasReused(pastRequest.profile)).toBe(false);
    });
  });

  it("rebuilds when a root delta arrives for an earlier turn outside the latest window", () => {
    withTestThread((testThread) => {
      const state = initialState();
      const args = latestArgs("default");
      append(testThread, [
        ...startTurn(state),
        messageStarted("turn-1", "message-1"),
        messageDelta("turn-1", "message-1", "old\n"),
        messageDelta("turn-1", "message-1", "partial"),
        completeTurn(state, "turn-1", "interrupted"),
        ...startTurn(state),
        messageStarted("turn-2", "message-2"),
        ...Array.from({ length: 40 }, (_, index) =>
          messageDelta("turn-2", "message-2", `w${index}\n`),
        ),
      ]);
      const before = expectWarmEqualsCold(testThread, args, "before");
      expect(before.response.timelinePage.returnedSegmentCount).toBe(1);
      append(testThread, [messageDelta("turn-2", "message-2", "tick\n")]);
      const tick = expectWarmEqualsCold(testThread, args, "tick");
      expect(selectionWasReused(tick.profile)).toBe(true);

      append(testThread, [messageDelta("turn-1", "message-1", " late\n")]);
      const late = expectWarmEqualsCold(testThread, args, "late delta");
      expect(selectionWasReused(late.profile)).toBe(false);
      append(testThread, [
        deltaRow(
          "item/commandExecution/outputDelta",
          "turn-1",
          "command-9",
          "late output\n",
        ),
      ]);
      const fetchedLate = expectWarmEqualsCold(
        testThread,
        args,
        "late delta for a fetched turn",
      );
      expect(selectionWasReused(fetchedLate.profile)).toBe(true);
    });
  });

  it("rebuilds when deltas arrive before their turn/started", () => {
    withTestThread((testThread) => {
      const args = latestArgs("default");
      append(testThread, [
        ...startTurn(initialState()),
        messageStarted("turn-1", "message-1"),
        messageDelta("turn-1", "message-1", "one\n"),
      ]);
      expectWarmEqualsCold(testThread, args, "initial");
      append(testThread, [messageDelta("turn-1", "message-1", "two\n")]);
      const tick = expectWarmEqualsCold(testThread, args, "tick");
      expect(selectionWasReused(tick.profile)).toBe(true);

      append(testThread, [messageDelta("turn-2", "message-9", "early\n")]);
      const early = expectWarmEqualsCold(testThread, args, "early delta");
      expect(selectionWasReused(early.profile)).toBe(false);
      append(testThread, [messageDelta("turn-2", "message-9", "again\n")]);
      const earlyAgain = expectWarmEqualsCold(testThread, args, "early again");
      expect(selectionWasReused(earlyAgain.profile)).toBe(false);

      append(testThread, [{ turnId: "turn-2", type: "turn/started" }]);
      expectWarmEqualsCold(testThread, args, "late started");
    });
  });

  it.each([
    { row: messageDelta("turn-1", "message-1", "after\n"), reuse: true },
    { row: planStepsRow("turn-1", "plan", "Ship it"), reuse: false },
  ])(
    "checks a concurrent $row.type append on the next refresh",
    ({ row, reuse }) => {
      withTestThread((testThread) => {
        const maxSeq = append(testThread, [
          ...startTurn(initialState()),
          messageStarted("turn-1", "message-1"),
          messageDelta("turn-1", "message-1", "before\n"),
        ]);
        const args = latestArgs("default");
        const initial = expectWarmEqualsCold(testThread, args, "initial");
        append({ db: testThread.coldDb, thread: testThread.thread }, [row]);
        const lagging = expectWarmEqualsCold(
          testThread,
          { ...args, maxSeq },
          "lagging",
        );
        expect(lagging.response).toEqual(initial.response);
        const head = expectWarmEqualsCold(testThread, args, "head");
        expect(head.response.maxSeq).toBe(maxSeq + 1);
        expect(selectionWasReused(head.profile)).toBe(reuse);
      });
    },
  );

  it("keeps the live selection when an earlier snapshot is requested", () => {
    withTestThread((testThread) => {
      const earlier = append(testThread, startTurn(initialState()));
      const head = append(testThread, [
        agentToolCall("item/started", "turn-1", "agent-1"),
      ]);
      const read = (maxSeq: number) =>
        expectWarmEqualsCold(
          testThread,
          { ...singleSegmentArgs, maxSeq },
          String(maxSeq),
        );
      expect(read(head + 1).response.maxSeq).toBe(head);
      expect(read(earlier).response.maxSeq).toBe(earlier);
      expect(selectionWasReused(read(0).profile)).toBe(true);
    });
  });

  it("rebuilds a snapshot below the head without leaking later head state, and reuses at the head", () => {
    withTestThread((testThread) => {
      const state = initialState();
      append(testThread, [
        ...startTurn(state),
        goalRow(testThread.thread.id, "first goal"),
        planStepsRow("turn-1", "plan-1", "Ship it"),
        itemRow("item/started", "turn-1", workflowTask("task:wf-1", false)),
        messageStarted("turn-1", "message-1"),
        messageDelta("turn-1", "message-1", "one\n"),
        itemRow("item/completed", "turn-1", {
          id: "message-1",
          text: "one\n",
          type: "agentMessage",
        }),
        completeTurn(state, "turn-1"),
        ...startTurn(state),
        messageStarted("turn-2", "message-2"),
        messageDelta("turn-2", "message-2", "two\n"),
      ]);
      const initial = expectWarmEqualsCold(
        testThread,
        singleSegmentArgs,
        "initial",
      );
      expect({
        goal: initial.response.goal?.objective,
        todos: initial.response.pendingTodos?.items.map((item) => item.text),
        workflows: initial.response.activeWorkflows.map((row) => row.itemId),
      }).toEqual({
        goal: "first goal",
        todos: ["Ship it", "Ship it docs"],
        workflows: ["task:wf-1"],
      });

      const laggingSeq = append(testThread, [
        messageDelta("turn-2", "message-2", "three\n"),
      ]);
      append(testThread, [
        goalRow(testThread.thread.id, "second goal"),
        planStepsRow("turn-2", "plan-2", "Ship again"),
        workflowTaskUpdate("task:wf-1", true),
      ]);
      const lagging = expectWarmEqualsCold(
        testThread,
        { ...singleSegmentArgs, maxSeq: laggingSeq },
        "lagging snapshot",
      );
      expect(selectionWasReused(lagging.profile)).toBe(false);
      expect({
        activeWorkflows: lagging.response.activeWorkflows,
        goal: lagging.response.goal,
        maxSeq: lagging.response.maxSeq,
        pendingTodos: lagging.response.pendingTodos,
      }).toEqual({
        activeWorkflows: [],
        goal: null,
        maxSeq: laggingSeq,
        pendingTodos: null,
      });

      expectWarmEqualsCold(testThread, singleSegmentArgs, "head snapshot");
      append(testThread, [messageDelta("turn-2", "message-2", "four\n")]);
      const head = expectWarmEqualsCold(testThread, singleSegmentArgs, "head");
      expect(selectionWasReused(head.profile)).toBe(true);
    });
  });

  it("rebuilds and reorders rows when a parented excluded row extends a delegating span past a user request", () => {
    withTestThread((testThread) => {
      const state = initialState();
      const args = latestArgs("default");
      const boundary = (maxSeq: number) =>
        getTimelineGroupingContext(testThread.coldDb, {
          maxSeq,
          sequenceStart: 0,
          threadId: testThread.thread.id,
        }).orderingBoundarySequence;
      const rowStarts = (page: BuiltTimelinePage) =>
        page.response.rows.map((row) => row.sourceSeqStart);
      const message = (id: string) =>
        itemRow("item/completed", "turn-1", {
          id,
          text: id,
          type: "agentMessage",
        });
      const steerSeq = append(testThread, [
        ...startTurn(state),
        agentToolCall("item/started", "turn-1", "agent-1"),
        userRequest(2, { kind: "new-turn" }, "Steer"),
      ]);
      const requestSeq = append(testThread, [
        acceptedInput(2, "turn-1"),
        message("message-1"),
        agentToolCall("item/started", "turn-1", "agent-2"),
        userRequest(3, { kind: "new-turn" }, "Queued"),
      ]);
      const beforeSeq = append(testThread, [
        message("message-2"),
        completeTurn(state, "turn-1"),
      ]);
      const before = expectWarmEqualsCold(testThread, args, "before");
      expect(boundary(beforeSeq)).toBe(requestSeq);
      expect(rowStarts(before)).toEqual([1, 4, 5, 8, 7, 9, 10]);

      const maxSeq = append(testThread, [
        contextUsage("turn-1", 42, "agent-1"),
      ]);
      const after = expectWarmEqualsCold(testThread, args, "after");
      expect(boundary(maxSeq)).toBe(steerSeq);
      expect(rowStarts(after)).toEqual([1, 4, 5, 7, 8, 9, 10]);
      expect(selectionWasReused(after.profile)).toBe(false);
    });
  });

  it.each([
    { itemId: "task:wf-1", itemKind: "backgroundTask" },
    { itemId: "agent-1", itemKind: "toolCall" },
  ] as const)(
    "rebuilds for a delta row whose item kind is $itemKind",
    (testCase) => {
      withTestThread((testThread) => {
        const args = latestArgs("default");
        append(testThread, [
          ...startTurn(initialState()),
          messageStarted("turn-1", "message-1"),
        ]);
        expectWarmEqualsCold(testThread, args, "before");
        append(testThread, [
          {
            data: { itemId: testCase.itemId, message: "working" },
            itemId: testCase.itemId,
            itemKind: testCase.itemKind,
            turnId: "turn-1",
            type: "item/toolCall/progress",
          },
        ]);
        const after = expectWarmEqualsCold(testThread, args, "after");
        expect(selectionWasReused(after.profile)).toBe(false);
      });
    },
  );

  it("rebuilds when appended deltas move the budget floor past an anchor", () => {
    withTestThread((testThread) => {
      const state = initialState();
      const args = latestArgs("default");
      append(testThread, [
        ...startTurn(state),
        completeTurn(state, "turn-1"),
        ...startTurn(state),
        messageStarted("turn-2", "message-2"),
      ]);
      const before = expectWarmEqualsCold(testThread, args, "before floor");
      expect(before.response.timelinePage.returnedSegmentCount).toBe(2);

      let crossed = false;
      for (let index = 0; index < 20 && !crossed; index += 1) {
        append(testThread, [messageDelta("turn-2", "message-2", "word ")]);
        const page = expectWarmEqualsCold(testThread, args, `delta ${index}`);
        crossed = page.response.timelinePage.returnedSegmentCount === 1;
        if (crossed) {
          expect(selectionWasReused(page.profile)).toBe(false);
        }
      }
      expect(crossed).toBe(true);
    });
  });

  it.each([
    {
      name: "resolved deltas are pruned",
      rewrite: (testThread: TestThread) =>
        pruneResolvedItemDeltas(testThread.db, {
          threadId: testThread.thread.id,
        }),
    },
    {
      name: "another connection deletes a delta",
      rewrite: (testThread: TestThread, sequence: number) =>
        testThread.coldDb.$client
          .prepare("DELETE FROM events WHERE thread_id = ? AND sequence = ?")
          .run(testThread.thread.id, sequence).changes,
    },
  ])("rebuilds after $name", ({ rewrite }) => {
    withTestThread((testThread) => {
      const args = latestArgs("nested");
      append(testThread, [
        ...startTurn(initialState()),
        messageStarted("turn-1", "message-1"),
        messageStarted("turn-1", "message-2"),
        messageDelta("turn-1", "message-1", "one\n"),
      ]);
      const deletedSeq = append(testThread, [
        messageDelta("turn-1", "message-1", "two\n"),
      ]);
      append(testThread, [
        itemRow("item/completed", "turn-1", {
          id: "message-1",
          text: "one\ntwo\n",
          type: "agentMessage",
        }),
      ]);
      expectWarmEqualsCold(testThread, args, "completed");

      expect(rewrite(testThread, deletedSeq)).toBe(1);
      append(testThread, [messageDelta("turn-1", "message-2", "three")]);
      const rewritten = expectWarmEqualsCold(testThread, args, "rewritten");
      expect(selectionWasReused(rewritten.profile)).toBe(false);
    });
  });

  it("forgets only the invalidated thread and ignores a late in-flight remember", () => {
    withTestThread((testThread) => {
      const args = latestArgs("default");
      const sibling: TestThread = {
        ...testThread,
        thread: createThread(testThread.db, noopNotifier, {
          projectId: testThread.projectId,
          providerId: "codex",
          status: "active",
        }),
      };
      const maxSeq = append(testThread, [
        ...startTurn(initialState()),
        messageStarted("turn-1", "message-1"),
      ]);
      append(sibling, [
        ...startTurn(initialState()),
        messageStarted("turn-1", "sibling-message"),
      ]);
      expectWarmEqualsCold(sibling, args, "sibling warm");

      const memoArgs = {
        behindHead: false,
        epochSequenceStart: 0,
        eventBudget: args.eventBudget,
        excludeDiagnosticEvents: !args.includeDiagnosticOperations,
        maxInlineOutputChars: 16_000,
        maxSeq,
        page: args.page,
        threadId: testThread.thread.id,
      };
      const inFlight = lookupLatestTimelineSelection(testThread.db, memoArgs);
      expect(inFlight.selection).toBeNull();

      forgetLatestTimelineSelections(testThread.db, testThread.thread.id);
      rememberLatestTimelineSelection(testThread.db, memoArgs, inFlight, {
        anchors: [],
        budgetFloorDefined: false,
        count: 1,
        fetchedTurnIds: new Set(["turn-1"]),
        selection: {
          contextOnlyInterruptionSequences: new Set(),
          knownHasOlderSegments: null,
          orderingBoundarySequence: null,
          ownedSequenceEnd: maxSeq + 1,
          ownedSequenceStart: 0,
          paginationPage: args.page,
          responsePageKind: "latest",
          rows: [],
          strategy: "full",
        },
      });
      expect(countTimelineSelectionMemoEntries(testThread.db)).toBe(1);
      expect(
        selectionWasReused(
          expectWarmEqualsCold(testThread, args, "rebuilt cleanly").profile,
        ),
      ).toBe(false);
      expect(
        selectionWasReused(
          expectWarmEqualsCold(sibling, args, "sibling reused").profile,
        ),
      ).toBe(true);
    });
  });

  it("builds cold for idle threads and forgets a thread once it stops being active", () => {
    withTestThread((testThread) => {
      append(testThread, [
        ...startTurn(initialState()),
        messageStarted("turn-1", "message-1"),
      ]);
      expectWarmEqualsCold(testThread, latestArgs("default"), "active");
      expect(countTimelineSelectionMemoEntries(testThread.db)).toBe(1);

      const idle: TestThread = {
        ...testThread,
        thread: { ...testThread.thread, status: "idle" },
      };
      append(idle, [messageDelta("turn-1", "message-1", "word")]);
      const page = expectWarmEqualsCold(idle, latestArgs("default"), "idle");
      expect(selectionWasReused(page.profile)).toBe(false);
      expect(countTimelineSelectionMemoEntries(idle.db)).toBe(0);
    });
  });

  it("keeps one entry per thread across a context clear", () => {
    withTestThread((testThread) => {
      const state = initialState();
      append(testThread, startTurn(state));
      expectWarmEqualsCold(testThread, latestArgs("default"), "first epoch");
      append(testThread, [
        completeTurn(state, "turn-1"),
        contextClear("clear-1"),
        ...startTurn(state),
      ]);
      const second = expectWarmEqualsCold(
        testThread,
        latestArgs("default"),
        "second epoch",
      );
      expect(second.response.contextBoundarySeq).not.toBeNull();
      expect(countTimelineSelectionMemoEntries(testThread.db)).toBe(1);
    });
  });

  it("skips budget-floor and context-window queries on warm hits and older pages, and refreshes on usage or compaction updates", () => {
    withTestThread((testThread) => {
      const state = initialState();
      const args = latestArgs("default");
      append(testThread, [
        ...startTurn(state),
        contextUsage("turn-1", 1_000),
        completeTurn(state, "turn-1"),
        ...startTurn(state),
        messageStarted("turn-2", "message-2"),
        ...Array.from({ length: 30 }, (_, index) =>
          messageDelta("turn-2", "message-2", `w${index} `),
        ),
      ]);
      const initial = expectWarmEqualsCold(testThread, args, "initial");
      expect(initial.response.timelinePage.returnedSegmentCount).toBe(1);
      expect(initial.response.contextWindowUsage?.usedTokens).toBe(1_000);

      const budgetFloorSql = expect.stringContaining("offset ?");
      const usageHistorySql = expect.stringContaining(
        "contextWindowUsage.usedTokens",
      );
      const compactionSql = expect.stringContaining(
        'union all select "turn_id" from "events"',
      );
      const usageLatestSql = expect.stringContaining(
        'json_extract("events"."data", ?) IS NOT NULL',
      );

      const prepare = vi.spyOn(testThread.db.$client, "prepare");
      try {
        // Unchanged maxSeq skips budget-floor, usage, history, and compaction queries.
        const unchanged = expectWarmEqualsCold(testThread, args, "unchanged");
        expect(selectionWasReused(unchanged.profile)).toBe(true);
        expect(prepare).not.toHaveBeenCalledWith(budgetFloorSql);
        expect(prepare).not.toHaveBeenCalledWith(usageLatestSql);
        expect(prepare).not.toHaveBeenCalledWith(usageHistorySql);
        expect(prepare).not.toHaveBeenCalledWith(compactionSql);

        // Appending a delta when budgetFloorDefined && count === 1 also skips those queries.
        prepare.mockClear();
        append(testThread, [messageDelta("turn-2", "message-2", "more ")]);
        const afterDelta = expectWarmEqualsCold(testThread, args, "delta");
        expect(selectionWasReused(afterDelta.profile)).toBe(true);
        expect(prepare).not.toHaveBeenCalledWith(budgetFloorSql);
        expect(prepare).not.toHaveBeenCalledWith(usageLatestSql);
        expect(prepare).not.toHaveBeenCalledWith(usageHistorySql);
        expect(prepare).not.toHaveBeenCalledWith(compactionSql);

        // Appending context usage refreshes usage and history while keeping compaction count cached.
        prepare.mockClear();
        append(testThread, [contextUsage("turn-2", 9_000)]);
        const afterUsage = expectWarmEqualsCold(testThread, args, "usage");
        expect(selectionWasReused(afterUsage.profile)).toBe(true);
        expect(afterUsage.response.contextWindowUsage?.usedTokens).toBe(9_000);
        expect(prepare).toHaveBeenCalledWith(usageHistorySql);
        expect(prepare).not.toHaveBeenCalledWith(compactionSql);

        // Appending a completed contextCompaction item refreshes compaction count while keeping usage cached.
        prepare.mockClear();
        append(testThread, [
          itemRow("item/completed", "turn-2", {
            id: "compact-2",
            type: "contextCompaction",
          }),
        ]);
        const afterCompact = expectWarmEqualsCold(testThread, args, "compact");
        expect(selectionWasReused(afterCompact.profile)).toBe(true);
        expect(afterCompact.response.contextWindowUsage?.compactions).toBe(1);
        expect(prepare).toHaveBeenCalledWith(compactionSql);
        expect(prepare).not.toHaveBeenCalledWith(usageHistorySql);

        // A selection-memo miss (new turn) still reuses cached usage and compaction counts.
        prepare.mockClear();
        append(testThread, [
          completeTurn(state, "turn-2"),
          ...startTurn(state),
        ]);
        const afterNewTurn = expectWarmEqualsCold(
          testThread,
          args,
          "new turn miss",
        );
        expect(selectionWasReused(afterNewTurn.profile)).toBe(false);
        expect(afterNewTurn.response.contextWindowUsage?.usedTokens).toBe(
          9_000,
        );
        expect(afterNewTurn.response.contextWindowUsage?.compactions).toBe(1);
        expect(prepare).not.toHaveBeenCalledWith(usageLatestSql);
        expect(prepare).not.toHaveBeenCalledWith(usageHistorySql);
        expect(prepare).not.toHaveBeenCalledWith(compactionSql);

        // A nested turn/started invalidates cached usage and compaction counts (isNotNestedTurnUsageEvent).
        prepare.mockClear();
        append(testThread, [
          {
            data: {},
            parentToolCallId: "agent-nested",
            turnId: "turn-2",
            type: "turn/started",
          },
        ]);
        const afterNestedStart = expectWarmEqualsCold(
          testThread,
          args,
          "nested turn/started",
        );
        expect(afterNestedStart.response.contextWindowUsage?.usedTokens).toBe(
          1_000,
        );
        expect(
          afterNestedStart.response.contextWindowUsage?.compactions,
        ).toBeUndefined();
        expect(prepare).toHaveBeenCalledWith(usageHistorySql);
        expect(prepare).toHaveBeenCalledWith(compactionSql);

        // Older pages skip unused context-window queries.
        prepare.mockClear();
        const olderCursor = afterNestedStart.response.timelinePage.olderCursor!;
        expect(olderCursor).not.toBeNull();
        expectWarmEqualsCold(
          testThread,
          {
            ...args,
            page: {
              beforeCursor: olderCursor,
              kind: "older",
              segmentLimit: args.page.segmentLimit,
            },
          },
          "older page",
        );
        expect(prepare).not.toHaveBeenCalledWith(usageLatestSql);
        expect(prepare).not.toHaveBeenCalledWith(usageHistorySql);
      } finally {
        prepare.mockRestore();
      }
    });
  });

  it("skips budget-floor queries within sequence headroom, accounts for cached usage rows, and reuses compacted prepared events", () => {
    withTestThread((testThread) => {
      const state = initialState();
      const args: BuildArgs = {
        eventBudget: 25,
        includeDiagnosticOperations: false,
        page: { kind: "latest", segmentLimit: 3 },
        variant: "default",
      };
      // Seed 3 turns so budgetFloorDefined === true and count === 2 with sequence headroom.
      append(testThread, [
        ...startTurn(state),
        ...Array.from({ length: 18 }, (_, i) =>
          messageDelta("turn-1", "m1", `a${i}`),
        ),
        completeTurn(state, "turn-1"),
        ...startTurn(state),
        completeTurn(state, "turn-2"),
        ...startTurn(state),
        messageStarted("turn-3", "m3"),
      ]);
      const initial = expectWarmEqualsCold(testThread, args, "multi-segment");
      expect(initial.response.timelinePage.returnedSegmentCount).toBe(2);
      const charsWithoutUsage = readTimelineSelectionMemoDataChars(
        testThread.db,
      );
      append(testThread, [contextUsage("turn-3", 4_000)]);
      expectWarmEqualsCold(testThread, args, "usage accounted");
      const charsWithUsage = readTimelineSelectionMemoDataChars(testThread.db);
      expect(charsWithUsage).toBeGreaterThan(charsWithoutUsage);

      const budgetFloorSql = expect.stringContaining("offset ?");
      const prepare = vi.spyOn(testThread.db.$client, "prepare");
      try {
        append(testThread, [messageDelta("turn-3", "m3", "within-headroom")]);
        const withinHeadroom = expectWarmEqualsCold(
          testThread,
          args,
          "within sequence headroom",
        );
        expect(selectionWasReused(withinHeadroom.profile)).toBe(true);
        expect(prepare).not.toHaveBeenCalledWith(budgetFloorSql);
      } finally {
        prepare.mockRestore();
      }

      // Cross the 1,000-delta compaction threshold and verify incremental warm refreshes match cold builds.
      const largeArgs: BuildArgs = {
        eventBudget: 2_000,
        includeDiagnosticOperations: false,
        page: { kind: "latest", segmentLimit: 3 },
        variant: "default",
      };
      append(testThread, [
        ...Array.from({ length: 1_010 }, (_, i) =>
          messageDelta("turn-3", "m3", `d${i} `),
        ),
        itemRow("item/completed", "turn-3", {
          id: "m3",
          text: "completed body",
          type: "agentMessage",
        }),
        messageStarted("turn-3", "m4"),
      ]);
      const compacted = expectWarmEqualsCold(
        testThread,
        largeArgs,
        "compacted initial",
      );
      expect(compacted.profile.compactedEventCount).toBeLessThan(
        compacted.profile.decodedEventCount,
      );
      append(testThread, [messageDelta("turn-3", "m4", "streaming-after ")]);
      const afterOpenDelta = expectWarmEqualsCold(
        testThread,
        largeArgs,
        "compacted warm delta",
      );
      expect(selectionWasReused(afterOpenDelta.profile)).toBe(true);
      append(testThread, [messageDelta("turn-3", "m3", "late-delta")]);
      const afterLateDelta = expectWarmEqualsCold(
        testThread,
        largeArgs,
        "compacted late delta for completed message",
      );
      expect(selectionWasReused(afterLateDelta.profile)).toBe(true);

      // Transient live-stream deltas extend compacted prepared events without mutating the cached entry.
      const liveStreamBuffer = new LiveStreamBuffer();
      liveStreamBuffer.push({
        createdAt: Date.now(),
        data: JSON.stringify({ delta: "ephemeral\n", itemId: "m4" }),
        itemId: "m4",
        itemKind: null,
        parentToolCallId: null,
        providerThreadId,
        scopeKind: "turn",
        threadId: testThread.thread.id,
        turnId: "turn-3",
        type: "item/agentMessage/delta",
      });
      const headSeq = getLatestThreadSequence(testThread.db, {
        threadId: testThread.thread.id,
      });
      const liveOptions = {
        completedTurnDisplay: "collapse" as const,
        eventBudget: largeArgs.eventBudget,
        includeDiagnosticOperations: false,
        liveStreamBuffer,
        maxInlineOutputChars: 32_000,
        maxSeq: headSeq,
        page: largeArgs.page,
      };
      const liveBuilt = buildThreadTimelineWithProfile(
        testThread.db,
        testThread.thread,
        liveOptions,
      );
      clearCrossBuildTimelineCaches(testThread.coldDb);
      const liveCold = buildThreadTimelineWithProfile(
        testThread.coldDb,
        testThread.thread,
        liveOptions,
      );
      expect(selectionWasReused(liveBuilt.profile)).toBe(true);
      expect(JSON.stringify(liveBuilt.response)).toBe(
        JSON.stringify(liveCold.response),
      );
      expect(JSON.stringify(liveBuilt.response)).toContain("ephemeral");
      expectWarmEqualsCold(testThread, largeArgs, "after transient live tick");

      // Accounting: forgetting clears tracked dataChars and retainedRows back to 0.
      forgetLatestTimelineSelections(testThread.db, testThread.thread.id);
      expect(readTimelineSelectionMemoDataChars(testThread.db)).toBe(0);
      expect(readTimelineSelectionMemoRetainedRows(testThread.db)).toBe(0);
    });
  });

  it("caps total retained rows across small-row threads and shrinks retained rows on compaction", () => {
    withTestThread((testThread) => {
      const args: BuildArgs = {
        eventBudget: 2_000,
        includeDiagnosticOperations: false,
        page: { kind: "latest", segmentLimit: 3 },
        variant: "default",
      };
      const deltaRowsPerThread = 5_500;
      const threadCount =
        Math.ceil(TIMELINE_SELECTION_MEMO_MAX_ROWS / deltaRowsPerThread) + 2;
      const threads = Array.from({ length: threadCount }, () =>
        createThread(testThread.db, noopNotifier, {
          projectId: testThread.projectId,
          providerId: "codex",
          status: "active",
        }),
      );
      const insertStmt = testThread.db.$client.prepare(
        `INSERT INTO events (id, thread_id, environment_id, scope_kind, turn_id, provider_thread_id, sequence, type, item_id, item_kind, parent_tool_call_id, data, created_at)
         VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      testThread.db.$client.transaction(() => {
        for (const thread of threads) {
          const baseRows = [
            ...startTurn(initialState()),
            messageStarted("turn-1", "m1"),
          ];
          baseRows.forEach((spec, index) => {
            const seq = index + 1;
            const turnId = spec.turnId ?? null;
            insertStmt.run(
              `evt_${thread.id}_${seq}`,
              thread.id,
              turnId === null ? "thread" : "turn",
              turnId,
              turnId === null ? null : providerThreadId,
              seq,
              spec.type,
              spec.itemId ?? null,
              spec.itemKind ?? null,
              null,
              JSON.stringify(spec.data ?? {}),
              1_800_000_000_000 + seq * 1_000,
            );
          });
          for (let i = 0; i < deltaRowsPerThread; i += 1) {
            const seq = baseRows.length + i + 1;
            insertStmt.run(
              `evt_${thread.id}_${seq}`,
              thread.id,
              "turn",
              "turn-1",
              providerThreadId,
              seq,
              "item/agentMessage/delta",
              "m1",
              null,
              null,
              '{"delta":"a","itemId":"m1"}',
              1_800_000_000_000 + seq * 1_000,
            );
          }
        }
      })();

      for (const thread of threads) {
        buildRouteTimelinePage({
          ...args,
          db: testThread.db,
          registry,
          thread,
        });
      }
      expect(countTimelineSelectionMemoEntries(testThread.db)).toBeLessThan(
        threadCount,
      );
      expect(
        readTimelineSelectionMemoRetainedRows(testThread.db),
      ).toBeLessThanOrEqual(TIMELINE_SELECTION_MEMO_MAX_ROWS);

      // Completing the newest thread compacts its retained rows down from >5,500 to <20.
      const newest = threads[threads.length - 1]!;
      const retainedBeforeCompact = readTimelineSelectionMemoRetainedRows(
        testThread.db,
      );
      append({ db: testThread.db, thread: newest }, [
        itemRow("item/completed", "turn-1", {
          id: "m1",
          text: "done",
          type: "agentMessage",
        }),
      ]);
      const afterCompact = buildRouteTimelinePage({
        ...args,
        db: testThread.db,
        registry,
        thread: newest,
      });
      expect(selectionWasReused(afterCompact.profile)).toBe(true);
      expect(readTimelineSelectionMemoRetainedRows(testThread.db)).toBeLessThan(
        retainedBeforeCompact - 5_000,
      );
    });
  });

  it("compacts incrementally across threshold crossing, new completions, 0-delta late deltas, and decode failures", () => {
    withTestThread((testThread) => {
      const args: BuildArgs = {
        eventBudget: 2_000,
        includeDiagnosticOperations: false,
        page: { kind: "latest", segmentLimit: 3 },
        variant: "default",
      };
      append(testThread, [
        ...startTurn(initialState()),
        messageStarted("turn-1", "m1"),
        ...Array.from({ length: 995 }, (_, i) =>
          messageDelta("turn-1", "m1", `a${i} `),
        ),
        itemRow("item/completed", "turn-1", {
          id: "m1",
          text: "m1 full",
          type: "agentMessage",
        }),
        messageStarted("turn-1", "m2"),
        ...Array.from({ length: 4 }, (_, i) =>
          messageDelta("turn-1", "m2", `b${i} `),
        ),
      ]);
      const belowThreshold = expectWarmEqualsCold(
        testThread,
        args,
        "below threshold",
      );
      expect(belowThreshold.profile.compactedEventCount).toBe(
        belowThreshold.profile.decodedEventCount,
      );

      // Warm delta #1,000 crosses the compaction threshold incrementally.
      append(testThread, [messageDelta("turn-1", "m2", "cross ")]);
      const crossed = expectWarmEqualsCold(testThread, args, "crossed 1000");
      expect(selectionWasReused(crossed.profile)).toBe(true);
      expect(crossed.profile.compactedEventCount).toBeLessThan(
        crossed.profile.decodedEventCount,
      );

      // Completing m2 after compaction drops its extra deltas while keeping parity.
      append(testThread, [
        itemRow("item/completed", "turn-1", {
          id: "m2",
          text: "m2 full",
          type: "agentMessage",
        }),
      ]);
      const completedM2 = expectWarmEqualsCold(
        testThread,
        args,
        "post-compaction completion",
      );
      expect(selectionWasReused(completedM2.profile)).toBe(true);

      // A completed message with zero prior deltas keeps its first late delta and drops the second.
      append(testThread, [
        itemRow("item/completed", "turn-1", {
          id: "m3",
          text: "m3 instant",
          type: "agentMessage",
        }),
      ]);
      expectWarmEqualsCold(testThread, args, "0-delta completion");
      append(testThread, [
        messageDelta("turn-1", "m3", "late-1"),
        messageDelta("turn-1", "m3", "late-2"),
      ]);
      const lateM3 = expectWarmEqualsCold(
        testThread,
        args,
        "0-delta late pair",
      );
      expect(selectionWasReused(lateM3.profile)).toBe(true);
      append(testThread, [messageDelta("turn-1", "m3", "late-3")]);
      const lateM3Again = expectWarmEqualsCold(
        testThread,
        args,
        "already-kept late delta",
      );
      expect(selectionWasReused(lateM3Again.profile)).toBe(true);

      // A corrupt appended row fails decode without advancing or corrupting the memo entry.
      const charsBefore = readTimelineSelectionMemoDataChars(testThread.db);
      const rowsBefore = readTimelineSelectionMemoRetainedRows(testThread.db);
      const badSeq =
        getLatestThreadSequence(testThread.db, {
          threadId: testThread.thread.id,
        }) + 1;
      testThread.db.$client
        .prepare(
          `INSERT INTO events (id, thread_id, environment_id, scope_kind, turn_id, provider_thread_id, sequence, type, item_id, item_kind, parent_tool_call_id, data, created_at)
           VALUES (?, ?, NULL, 'turn', 'turn-1', ?, ?, 'item/agentMessage/delta', 'm4', NULL, NULL, '{bad json', ?)`,
        )
        .run(
          `evt_bad_${badSeq}`,
          testThread.thread.id,
          providerThreadId,
          badSeq,
          1_800_000_000_000 + badSeq * 1_000,
        );
      expect(() =>
        buildRouteTimelinePage({
          ...args,
          db: testThread.db,
          registry,
          thread: testThread.thread,
        }),
      ).toThrow(/not valid JSON/u);
      expect(readTimelineSelectionMemoDataChars(testThread.db)).toBe(
        charsBefore,
      );
      expect(readTimelineSelectionMemoRetainedRows(testThread.db)).toBe(
        rowsBefore,
      );
      testThread.db.$client
        .prepare("DELETE FROM events WHERE thread_id = ? AND sequence = ?")
        .run(testThread.thread.id, badSeq);
      append(testThread, [messageDelta("turn-1", "m4", "recovered")]);
      const recovered = expectWarmEqualsCold(
        testThread,
        args,
        "recovered after decode error",
      );
      expect(selectionWasReused(recovered.profile)).toBe(true);
    });
  });

  it("skips repeat child and parent probes for tool calls whose rows are in the selection", () => {
    withTestThread((testThread) => {
      const args = latestArgs("default");
      append(testThread, [
        ...startTurn(initialState()),
        messageStarted("turn-1", "message-1"),
      ]);
      expectWarmEqualsCold(testThread, args, "initial");

      const childProbeSql = expect.stringContaining(
        "events_parent_tool_call_thread_parent_sequence_idx",
      );
      const prepare = vi.spyOn(testThread.db.$client, "prepare");
      try {
        append(testThread, [agentToolCall("item/started", "turn-1", "tc-1")]);
        const started = expectWarmEqualsCold(testThread, args, "tc-1 started");
        expect(selectionWasReused(started.profile)).toBe(true);
        expect(prepare).toHaveBeenCalledWith(childProbeSql);

        prepare.mockClear();
        append(testThread, [agentToolCall("item/completed", "turn-1", "tc-1")]);
        const completed = expectWarmEqualsCold(
          testThread,
          args,
          "tc-1 completed",
        );
        expect(selectionWasReused(completed.profile)).toBe(true);
        expect(prepare).not.toHaveBeenCalledWith(childProbeSql);

        append(testThread, [agentToolCall("item/started", "turn-1", "tc-2")]);
        expect(
          selectionWasReused(
            expectWarmEqualsCold(testThread, args, "tc-2 started").profile,
          ),
        ).toBe(true);
        append(testThread, [childCommand("turn-1", "child-1", "tc-2")]);
        expect(
          selectionWasReused(
            expectWarmEqualsCold(testThread, args, "tc-2 child").profile,
          ),
        ).toBe(true);

        prepare.mockClear();
        append(testThread, [agentToolCall("item/completed", "turn-1", "tc-2")]);
        const completedWithChild = expectWarmEqualsCold(
          testThread,
          args,
          "tc-2 completed",
        );
        expect(selectionWasReused(completedWithChild.profile)).toBe(true);
        expect(prepare).not.toHaveBeenCalledWith(childProbeSql);

        // A parent the cold build read is confirmed once, then trusted.
        append(testThread, [agentToolCall("item/started", "turn-1", "tc-3")]);
        clearCrossBuildTimelineCaches(testThread.db);
        expectWarmEqualsCold(testThread, args, "tc-3 cold");
        const parentProbeSql = expect.stringContaining(
          "events_delegating_item_lookup_idx",
        );
        prepare.mockClear();
        append(testThread, [childCommand("turn-1", "child-2", "tc-3")]);
        const probed = expectWarmEqualsCold(testThread, args, "tc-3 child");
        expect(selectionWasReused(probed.profile)).toBe(true);
        expect(prepare).toHaveBeenCalledWith(parentProbeSql);
        prepare.mockClear();
        append(testThread, [childCommand("turn-1", "child-3", "tc-3")]);
        const trusted = expectWarmEqualsCold(testThread, args, "tc-3 child 2");
        expect(selectionWasReused(trusted.profile)).toBe(true);
        expect(prepare).not.toHaveBeenCalledWith(parentProbeSql);
      } finally {
        prepare.mockRestore();
      }
    });
  });

  it("lets an oversized entry drop output far above its page, and rebuilds cold once a page reaches it", () => {
    const cap = 250_000;
    setTimelineSelectionMemoMaxDataCharsForTesting(cap);
    try {
      withTestThread((testThread) => {
        const args = latestArgs("default");
        const command = (index: number): RowSpec[] => {
          const output = `${index} `.padEnd(2_000, "x");
          const item = {
            approvalStatus: null,
            command: `cat file-${index}`,
            cwd: "/tmp/memo",
            id: `command-${index}`,
            type: "commandExecution",
          } as const;
          return [
            itemRow("item/started", "turn-1", { ...item, status: "pending" }),
            deltaRow(
              "item/commandExecution/outputDelta",
              "turn-1",
              item.id,
              output,
            ),
            itemRow("item/completed", "turn-1", {
              ...item,
              aggregatedOutput: output,
              exitCode: 0,
              status: "completed",
            }),
          ];
        };
        append(testThread, [
          ...startTurn(initialState()),
          agentToolCall("item/started", "turn-1", "agent-1"),
        ]);
        for (let index = 0; index < 100; index += 1) {
          append(testThread, command(index));
        }
        expectWarmEqualsCold(testThread, args, "initial");
        expect(
          readTimelineSelectionMemoDataChars(testThread.db),
        ).toBeGreaterThan(0);
        expect(
          readTimelineSelectionMemoDataChars(testThread.db),
        ).toBeLessThanOrEqual(cap);

        append(testThread, [
          ...command(100),
          childCommand("turn-1", "child-1", "agent-1"),
        ]);
        const appended = expectWarmEqualsCold(testThread, args, "appended");
        expect(selectionWasReused(appended.profile)).toBe(true);

        // A one-row page lets more go; the next full page reaches that output.
        forgetLatestTimelineSelections(testThread.db, testThread.thread.id);
        expectWarmEqualsCold(
          testThread,
          { ...args, responseByteBudget: 1 },
          "one row",
        );
        const reached = expectWarmEqualsCold(testThread, args, "reached");
        expect(
          reached.profile.stageTimings.filter(
            (timing) => timing.stage === "selection-memo-lookup",
          ),
        ).toHaveLength(2);
        append(testThread, command(101));
        const after = expectWarmEqualsCold(testThread, args, "after");
        expect(selectionWasReused(after.profile)).toBe(true);
      });
    } finally {
      setTimelineSelectionMemoMaxDataCharsForTesting(null);
    }
  });

  it("lets go of every output shape off the page across parallel subagents, and charges what stays by its decoded size", () => {
    const cap = 200_000;
    setTimelineSelectionMemoMaxDataCharsForTesting(cap);
    try {
      withTestThread((testThread) => {
        const args = latestArgs("default");
        // Escaped Windows output: its stored JSON is much longer than its text.
        let windowsOutput = "";
        while (windowsOutput.length < 2_000) {
          windowsOutput += 'C:\\code\\app\\src\\file.ts "ok"\r\n';
        }
        const round = (index: number): RowSpec[] => {
          const command = {
            approvalStatus: null,
            command: "dir",
            cwd: "C:\\code",
            id: `command-${index}`,
            type: "commandExecution",
          } as const;
          const acp = {
            arguments: { cmd: "run" },
            id: `acp-${index}`,
            server: "acp",
            tool: "terminal",
            type: "toolCall",
          } as const;
          return [
            itemRow(
              "item/started",
              "turn-1",
              { ...command, status: "pending" },
              "agent-a",
            ),
            {
              ...deltaRow(
                "item/commandExecution/outputDelta",
                "turn-1",
                command.id,
                windowsOutput,
              ),
              parentToolCallId: "agent-a",
            },
            itemRow(
              "item/completed",
              "turn-1",
              {
                ...command,
                aggregatedOutput: windowsOutput,
                exitCode: 0,
                status: "completed",
              },
              "agent-a",
            ),
            itemRow(
              "item/completed",
              "turn-1",
              {
                ...acp,
                result: { exitCode: 0, stdout: `${index} `.padEnd(2_000, "x") },
                status: "completed",
              },
              "agent-b",
            ),
          ];
        };
        append(testThread, [
          ...startTurn(initialState()),
          agentToolCall("item/started", "turn-1", "agent-a"),
          agentToolCall("item/started", "turn-1", "agent-b"),
        ]);
        for (let index = 0; index < 100; index += 1) {
          append(testThread, round(index));
        }
        expectWarmEqualsCold(testThread, args, "initial");
        const memoChars = readTimelineSelectionMemoDataChars(testThread.db);
        expect(memoChars).toBeGreaterThan(0);
        expect(memoChars).toBeLessThanOrEqual(cap);
        append(testThread, round(100));
        const appended = expectWarmEqualsCold(testThread, args, "appended");
        expect(selectionWasReused(appended.profile)).toBe(true);
      });
    } finally {
      setTimelineSelectionMemoMaxDataCharsForTesting(null);
    }
  });

  it("keeps two entries over half the cap warm, and lets one that doesn't fit go of off-page output only when that makes room", () => {
    const cap = 250_000;
    setTimelineSelectionMemoMaxDataCharsForTesting(cap);
    try {
      withTestThread((testThread) => {
        const args = { ...latestArgs("default"), eventBudget: 4 };
        const other = (): TestThread => ({
          ...testThread,
          thread: createThread(testThread.db, noopNotifier, {
            projectId: testThread.projectId,
            providerId: "codex",
            status: "active",
          }),
        });
        // Two turns of messages, which have no output to let go of.
        const chatty = [testThread, other()];
        for (const thread of chatty) {
          append(thread, startTurn(initialState()));
          for (let index = 0; index < 32; index += 1) {
            append(thread, [
              itemRow("item/completed", "turn-1", {
                id: `message-${index}`,
                text: `${index} `.padEnd(5_000, "m"),
                type: "agentMessage",
              }),
            ]);
          }
        }
        const busy = other();
        append(busy, startTurn(initialState()));
        for (let index = 0; index < 45; index += 1) {
          const output = `${index} `.padEnd(2_000, "x");
          const item = {
            approvalStatus: null,
            command: `cat file-${index}`,
            cwd: "/tmp/memo",
            id: `command-${index}`,
            type: "commandExecution",
          } as const;
          append(busy, [
            itemRow("item/started", "turn-1", { ...item, status: "pending" }),
            deltaRow(
              "item/commandExecution/outputDelta",
              "turn-1",
              item.id,
              output,
            ),
            itemRow("item/completed", "turn-1", {
              ...item,
              aggregatedOutput: output,
              exitCode: 0,
              status: "completed",
            }),
          ]);
        }
        const threads = [...chatty, busy];
        for (const thread of threads)
          expectWarmEqualsCold(thread, args, "cold");
        expect(
          readTimelineSelectionMemoDataChars(testThread.db),
        ).toBeGreaterThan(cap);
        expect(
          readTimelineSelectionMemoDataChars(testThread.db),
        ).toBeLessThanOrEqual(2 * cap);
        for (const thread of threads) {
          append(thread, [messageDelta("turn-1", "message-live", "more ")]);
          const warm = expectWarmEqualsCold(thread, args, "warm");
          expect(selectionWasReused(warm.profile)).toBe(true);
        }
        // A verbose command's small rows decode to more than their stored
        // JSON, so letting go of older output would push it over its cap.
        const verbose = other();
        const live = {
          approvalStatus: null,
          command: "pnpm test",
          cwd: "/tmp/memo",
          id: "command-live",
          type: "commandExecution",
        } as const;
        append(verbose, [
          ...startTurn(initialState()),
          ...Array.from({ length: 30 }, (_, index) =>
            itemRow("item/completed", "turn-1", {
              ...live,
              aggregatedOutput: `${index} `.padEnd(1_000, "x"),
              exitCode: 0,
              id: `command-${index}`,
              status: "completed",
            }),
          ),
          itemRow("item/started", "turn-1", { ...live, status: "pending" }),
        ]);
        const pass = (index: number): RowSpec =>
          deltaRow(
            "item/commandExecution/outputDelta",
            "turn-1",
            live.id,
            `PASS ${index}\n`,
          );
        append(
          verbose,
          Array.from({ length: 4_000 }, (_, index) => pass(index)),
        );
        expectWarmEqualsCold(verbose, args, "verbose cold");
        append(verbose, [pass(4_000)]);
        const warm = expectWarmEqualsCold(verbose, args, "verbose warm");
        expect(selectionWasReused(warm.profile)).toBe(true);
        expect(
          readTimelineSelectionMemoDataChars(testThread.db),
        ).toBeLessThanOrEqual(2 * cap);
      });
    } finally {
      setTimelineSelectionMemoMaxDataCharsForTesting(null);
    }
  });

  it("covers a parent from its first child row on, and uncovers it at its completion in the same batch", () => {
    withTestThread((testThread) => {
      const args = latestArgs("default");
      append(testThread, [
        ...startTurn(initialState()),
        agentToolCall("item/started", "turn-1", "agent-1"),
      ]);
      expectWarmEqualsCold(testThread, args, "initial");
      append(testThread, [
        childCommand("turn-1", "child-1", "agent-1"),
        agentToolCall("item/completed", "turn-1", "agent-1"),
      ]);
      const batch = expectWarmEqualsCold(testThread, args, "child, completion");
      expect(selectionWasReused(batch.profile)).toBe(true);
      const prepare = vi.spyOn(testThread.db.$client, "prepare");
      try {
        append(testThread, [childCommand("turn-1", "child-2", "agent-1")]);
        expectWarmEqualsCold(testThread, args, "late child");
        expect(prepare).toHaveBeenCalledWith(
          expect.stringContaining("events_delegating_item_lookup_idx"),
        );
      } finally {
        prepare.mockRestore();
      }
    });
  });

  it("reuses the selection for notices and for pending, accepted, rejected and system steers", () => {
    withTestThread((testThread) => {
      const args = latestArgs("default");
      append(testThread, [
        ...startTurn(initialState()),
        agentToolCall("item/started", "turn-1", "agent-1"),
      ]);
      expectWarmEqualsCold(testThread, args, "initial");
      const notice = userRequest(3, steerTo("turn-1", "auto"), "Task done");
      notice.data!.initiator = "system";
      const steps: [string, RowSpec[]][] = [
        [
          "notices",
          [
            rateLimitsRow(),
            warningRow("turn-1"),
            { ...warningRow("turn-1"), parentToolCallId: "agent-1" },
          ],
        ],
        ["pending", [userRequest(2, steerTo("turn-1"), "Steer")]],
        ["accepted", [acceptedInput(2, "turn-1")]],
        ["system", [notice, acceptedInput(3, "turn-1")]],
        ["pending again", [userRequest(5, steerTo("turn-1"), "More")]],
        ["accepted from rows", [acceptedInput(5, "turn-1")]],
        ["rejected", [userRequest(4, steerTo("turn-1"), "Late"), rejected(4)]],
      ];
      for (const [label, rows] of steps) {
        const sent = getLatestThreadSequence(testThread.db, {
          threadId: testThread.thread.id,
        });
        append(testThread, rows);
        if (label === "accepted from rows") {
          // A lagging read leaves an entry of rows, not prepared events.
          clearCrossBuildTimelineCaches(testThread.db);
          expectWarmEqualsCold(testThread, { ...args, maxSeq: sent }, "lag");
        }
        const warm = expectWarmEqualsCold(testThread, args, label);
        expect(selectionWasReused(warm.profile), label).toBe(true);
      }
    });
  });

  it("rebuilds for a steer that moves the boundary, an accepted request before the window, or a request another turn accepted", () => {
    withTestThread((testThread) => {
      const args = singleSegmentArgs;
      const state = initialState();
      append(testThread, [...startTurn(state), acceptedInput(9, "turn-1")]);
      const notice = userRequest(8, steerTo("turn-1", "auto"), "Task done");
      notice.data!.initiator = "system";
      append(testThread, [notice, userRequest(5, steerTo("turn-1"), "Wait")]);
      expectWarmEqualsCold(testThread, args, "pending");
      append(testThread, [
        userRequest(6, steerTo("turn-1"), "Steer"),
        acceptedInput(6, "turn-1"),
      ]);
      const boundary = expectWarmEqualsCold(testThread, args, "boundary");
      expect(selectionWasReused(boundary.profile)).toBe(false);
      state.requestCounter = 10;
      append(testThread, [completeTurn(state, "turn-1"), ...startTurn(state)]);
      expectWarmEqualsCold(testThread, args, "turn 2");
      append(testThread, [acceptedInput(8, "turn-2")]);
      const late = expectWarmEqualsCold(testThread, args, "before window");
      expect(selectionWasReused(late.profile)).toBe(false);
      append(testThread, [userRequest(9, steerTo("turn-2"), "Again")]);
      const other = expectWarmEqualsCold(testThread, args, "other turn");
      expect(selectionWasReused(other.profile)).toBe(false);
    });
  });

  it("bounds the memo to its entry cap across threads", () => {
    withTestThread((testThread) => {
      for (
        let index = 0;
        index < TIMELINE_SELECTION_MEMO_MAX_ENTRIES + 4;
        index += 1
      ) {
        const thread = createThread(testThread.db, noopNotifier, {
          projectId: testThread.projectId,
          providerId: "codex",
          status: "active",
        });
        append({ db: testThread.db, thread }, startTurn(initialState()));
        buildRouteTimelinePage({
          ...latestArgs("default"),
          db: testThread.db,
          registry,
          thread,
        });
      }
      expect(countTimelineSelectionMemoEntries(testThread.db)).toBe(
        TIMELINE_SELECTION_MEMO_MAX_ENTRIES,
      );
    });
  });
});
