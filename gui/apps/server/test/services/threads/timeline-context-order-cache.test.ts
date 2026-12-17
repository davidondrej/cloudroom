import { describe, expect, it } from "vitest";
import {
  THREAD_CONTEXT_CLEAR_OPERATION,
  type ThreadEventType,
} from "@cloudroom/domain";
import {
  createThread,
  deleteThreadEventSuffixInTransaction,
  getLatestCompletedThreadContextClearSequence,
  getLatestThreadSequence,
  noopNotifier,
  pruneThreadEventsBeforeSequence,
} from "@cloudroom/db";
import {
  clearTimelineOrderingContextCache,
  countTimelineOrderingContextEntries,
  forgetTimelineOrderingContext,
  getTimelineGroupingContext,
} from "../../../src/services/threads/timeline-context-order.js";
import {
  appendRows,
  createRandom,
  pick,
  randomInteger,
  withTestThread,
  type Random,
  type RowSpec,
  type TestThread,
} from "../../helpers/timeline-cache-fixture.js";

const SEEDS = 20;

function expectCachedEqualsCold(
  testThread: TestThread,
  maxSeq: number,
  sequenceStart = 0,
): ReturnType<typeof getTimelineGroupingContext> {
  const args = { maxSeq, sequenceStart, threadId: testThread.thread.id };
  const cached = getTimelineGroupingContext(testThread.db, args);
  clearTimelineOrderingContextCache(testThread.coldDb);
  expect(cached, JSON.stringify(args)).toEqual(
    getTimelineGroupingContext(testThread.coldDb, args),
  );
  return cached;
}

function captureStatementSql(db: TestThread["db"], run: () => void): string[] {
  const captured: string[] = [];
  const raw = db.$client;
  const originalPrepare = raw.prepare.bind(raw);
  Object.defineProperty(raw, "prepare", {
    configurable: true,
    writable: true,
    value: (source: string) => {
      captured.push(source);
      return originalPrepare(source);
    },
  });
  try {
    run();
  } finally {
    Object.defineProperty(raw, "prepare", {
      configurable: true,
      writable: true,
      value: originalPrepare,
    });
  }
  return captured;
}

function turnStarted(turnId: string): RowSpec {
  return { turnId, type: "turn/started" };
}

function turnCompleted(turnId: string): RowSpec {
  return { data: { status: "completed" }, turnId, type: "turn/completed" };
}

function userRequest(requestId: string): RowSpec {
  return {
    data: {
      initiator: "user",
      input: [{ text: "hello", type: "text" }],
      requestId,
      target: { kind: "new-turn" },
    },
    type: "client/turn/requested",
  };
}

function accepted(requestId: string, turnId: string): RowSpec {
  return {
    data: { clientRequestId: requestId },
    turnId,
    type: "turn/input/accepted",
  };
}

function rootToolCall(
  itemId: string,
  turnId: string,
  type: "item/started" | "item/completed",
): RowSpec {
  return { itemId, itemKind: "toolCall", turnId, type };
}

function child(parentToolCallId: string, index: number): RowSpec {
  return {
    itemId: `child-${parentToolCallId}-${index}`,
    itemKind: "agentMessage",
    parentToolCallId,
    turnId: `nested-${parentToolCallId}`,
    type: "item/started",
  };
}

function delta(turnId: string, text: string): RowSpec {
  return {
    data: { delta: text, itemId: "message-1" },
    itemId: "message-1",
    turnId,
    type: "item/agentMessage/delta",
  };
}

function reasoningDelta(turnId: string): RowSpec {
  return {
    data: { contentIndex: 0, delta: "thinking", itemId: "reasoning-1" },
    itemId: "reasoning-1",
    turnId,
    type: "item/reasoning/textDelta",
  };
}

describe("timeline grouping context cache", () => {
  it("reuses the context across appended deltas and root tool-call rows without re-reading it", () => {
    withTestThread((testThread) => {
      appendRows(testThread, [
        turnStarted("turn-1"),
        userRequest("request-1"),
        accepted("request-1", "turn-1"),
        rootToolCall("call-1", "turn-1", "item/started"),
        child("call-1", 1),
        userRequest("request-2"),
      ]);
      const warm = expectCachedEqualsCold(
        testThread,
        appendRows(testThread, [child("call-1", 2)]),
      );
      expect(warm.orderingBoundarySequence).toBe(6);

      const maxSeq = appendRows(testThread, [
        delta("turn-1", "Hello"),
        delta("turn-1", " world"),
        reasoningDelta("turn-1"),
        rootToolCall("call-2", "turn-1", "item/started"),
        rootToolCall("call-2", "turn-1", "item/completed"),
      ]);
      const statements = captureStatementSql(testThread.db, () => {
        expect(expectCachedEqualsCold(testThread, maxSeq)).toBe(warm);
      });
      expect(statements).toEqual([
        expect.stringContaining('"parent_tool_call_id" is not null'),
      ]);
    });
  });

  it.each([
    {
      name: "turn/completed extends a turn past an external request",
      seed: [turnStarted("turn-1"), userRequest("request-1")],
      appended: [turnCompleted("turn-1")],
      before: null,
      after: 2,
    },
    {
      name: "an accepted steer claims the request for its turn",
      seed: [
        turnStarted("turn-1"),
        userRequest("request-1"),
        turnCompleted("turn-1"),
      ],
      appended: [accepted("request-1", "turn-1")],
      before: 2,
      after: null,
    },
    {
      name: "a late root turn/started admits a delegating parent",
      seed: [
        rootToolCall("call-1", "turn-2", "item/started"),
        userRequest("request-1"),
        child("call-1", 1),
      ],
      appended: [turnStarted("turn-2")],
      before: null,
      after: 2,
    },
    {
      name: "a user request inside an open parent span",
      seed: [
        turnStarted("turn-1"),
        rootToolCall("call-1", "turn-1", "item/started"),
        child("call-1", 1),
      ],
      appended: [userRequest("request-1"), child("call-1", 2)],
      before: null,
      after: 5,
    },
    {
      name: "a parented child extends a span past a user request",
      seed: [
        turnStarted("turn-1"),
        rootToolCall("call-1", "turn-1", "item/started"),
        child("call-1", 1),
        userRequest("request-1"),
      ],
      appended: [child("call-1", 2)],
      before: null,
      after: 4,
    },
  ])("recomputes when $name", (testCase) => {
    withTestThread((testThread) => {
      const warm = expectCachedEqualsCold(
        testThread,
        appendRows(testThread, testCase.seed),
      );
      expect(warm.orderingBoundarySequence).toBe(testCase.before);

      const maxSeq = appendRows(testThread, [
        delta("turn-1", "before"),
        ...testCase.appended,
        delta("turn-1", "after"),
      ]);
      expect(
        expectCachedEqualsCold(testThread, maxSeq).orderingBoundarySequence,
      ).toBe(testCase.after);
    });
  });

  it("reuses the context when a delegating item id is reused in a later turn", () => {
    withTestThread((testThread) => {
      const warm = expectCachedEqualsCold(
        testThread,
        appendRows(testThread, [
          turnStarted("turn-1"),
          rootToolCall("call-1", "turn-1", "item/started"),
          userRequest("request-1"),
          child("call-1", 1),
          turnCompleted("turn-1"),
          turnStarted("turn-2"),
        ]),
      );
      expect(warm.orderingBoundarySequence).toBe(3);

      const reusedMaxSeq = appendRows(testThread, [
        rootToolCall("call-1", "turn-2", "item/started"),
        rootToolCall("call-1", "turn-2", "item/completed"),
      ]);
      expect(expectCachedEqualsCold(testThread, reusedMaxSeq)).toBe(warm);
      expectCachedEqualsCold(
        testThread,
        appendRows(testThread, [userRequest("request-2")]),
      );
    });
  });

  it.each([
    {
      name: "a suffix rewrite on the same connection",
      remove: (testThread: TestThread, sequence: number) => {
        testThread.db.transaction((tx) => {
          deleteThreadEventSuffixInTransaction(tx, {
            cutoffSequence: sequence,
            oldMaxSequence: sequence,
            threadId: testThread.thread.id,
          });
        });
      },
    },
    {
      name: "another connection deletes a context row",
      remove: (testThread: TestThread, sequence: number) => {
        testThread.coldDb.$client
          .prepare("DELETE FROM events WHERE thread_id = ? AND sequence = ?")
          .run(testThread.thread.id, sequence);
      },
    },
  ])(
    "recomputes after $name leaves only appendable rows in the probed range",
    ({ remove }) => {
      withTestThread((testThread) => {
        const warmMaxSeq = appendRows(testThread, [
          turnStarted("turn-1"),
          rootToolCall("call-1", "turn-1", "item/started"),
          userRequest("request-1"),
          child("call-1", 1),
        ]);
        expect(
          expectCachedEqualsCold(testThread, warmMaxSeq)
            .orderingBoundarySequence,
        ).toBe(3);

        remove(testThread, warmMaxSeq);
        const maxSeq = appendRows(testThread, [
          delta("turn-1", "replacement"),
          delta("turn-1", " text"),
        ]);
        expect(
          expectCachedEqualsCold(testThread, maxSeq).orderingBoundarySequence,
        ).toBeNull();
      });
    },
  );

  it("serves an older snapshot below a cached entry only when no context rows lie between them", () => {
    withTestThread((testThread) => {
      const olderMaxSeq = appendRows(testThread, [
        turnStarted("turn-1"),
        userRequest("request-1"),
        delta("turn-1", "a"),
      ]);
      const latest = expectCachedEqualsCold(
        testThread,
        appendRows(testThread, [delta("turn-1", "b"), delta("turn-1", "c")]),
      );
      expect(expectCachedEqualsCold(testThread, olderMaxSeq)).toBe(latest);

      const completedMaxSeq = appendRows(testThread, [turnCompleted("turn-1")]);
      expect(
        expectCachedEqualsCold(testThread, completedMaxSeq)
          .orderingBoundarySequence,
      ).toBe(2);
      expect(
        expectCachedEqualsCold(testThread, olderMaxSeq)
          .orderingBoundarySequence,
      ).toBeNull();
    });
  });

  it("forgets only the targeted thread without retaining keys and skips caching an invalidated in-flight compute", () => {
    withTestThread((testThread) => {
      const sibling: TestThread = {
        ...testThread,
        thread: createThread(testThread.db, noopNotifier, {
          projectId: testThread.projectId,
          providerId: "codex",
          status: "active",
        }),
      };
      const seqA = appendRows(testThread, [
        turnStarted("turn-1"),
        userRequest("request-1"),
        accepted("request-1", "turn-1"),
      ]);
      const seqB = appendRows(sibling, [
        turnStarted("sib-1"),
        userRequest("sib-req-1"),
        accepted("sib-req-1", "sib-1"),
      ]);
      expectCachedEqualsCold(testThread, seqA);
      const warmB = expectCachedEqualsCold(sibling, seqB);
      expect(countTimelineOrderingContextEntries(testThread.db)).toBe(2);

      forgetTimelineOrderingContext(testThread.db, "thr_unknown");
      expect(countTimelineOrderingContextEntries(testThread.db)).toBe(2);

      forgetTimelineOrderingContext(testThread.db, testThread.thread.id);
      expect(countTimelineOrderingContextEntries(testThread.db)).toBe(1);
      const siblingSql = captureStatementSql(testThread.db, () => {
        expect(
          getTimelineGroupingContext(testThread.db, {
            maxSeq: seqB,
            sequenceStart: 0,
            threadId: sibling.thread.id,
          }),
        ).toBe(warmB);
      });
      expect(siblingSql).toEqual([]);

      // Invalidate mid-compute: result is still returned, but not cached.
      const raw = testThread.db.$client;
      const originalPrepare = raw.prepare.bind(raw);
      let invalidated = false;
      Object.defineProperty(raw, "prepare", {
        configurable: true,
        writable: true,
        value: (source: string) => {
          if (!invalidated && source.includes("json_extract")) {
            invalidated = true;
            forgetTimelineOrderingContext(testThread.db, testThread.thread.id);
          }
          return originalPrepare(source);
        },
      });
      try {
        expectCachedEqualsCold(testThread, seqA);
      } finally {
        Object.defineProperty(raw, "prepare", {
          configurable: true,
          writable: true,
          value: originalPrepare,
        });
      }
      expect(invalidated).toBe(true);
      expect(countTimelineOrderingContextEntries(testThread.db)).toBe(1);

      expectCachedEqualsCold(testThread, seqA);
      expect(countTimelineOrderingContextEntries(testThread.db)).toBe(2);
    });
  });

  it("extends cached ordering context incrementally across turn boundaries and >1024-row spans", () => {
    withTestThread((testThread) => {
      for (let turn = 1; turn <= 5; turn += 1) {
        appendRows(testThread, [
          userRequest(`req-${turn}`),
          turnStarted(`turn-${turn}`),
          accepted(`req-${turn}`, `turn-${turn}`),
          ...(turn === 2
            ? [
                rootToolCall("call-2", "turn-2", "item/started"),
                child("call-2", 1),
                rootToolCall("call-2", "turn-2", "item/completed"),
              ]
            : []),
          turnCompleted(`turn-${turn}`),
        ]);
      }
      const warmSeq = getLatestThreadSequence(testThread.db, {
        threadId: testThread.thread.id,
      });
      expectCachedEqualsCold(testThread, warmSeq);

      // New turn extends incrementally without running the full parented CTE.
      const turn6Seq = appendRows(testThread, [
        userRequest("req-6"),
        turnStarted("turn-6"),
        accepted("req-6", "turn-6"),
      ]);
      let afterTurn6!: ReturnType<typeof getTimelineGroupingContext>;
      const turn6Sql = captureStatementSql(testThread.db, () => {
        afterTurn6 = expectCachedEqualsCold(testThread, turn6Seq);
      });
      expect(turn6Sql.some((sql) => sql.includes("WITH child_ends"))).toBe(
        false,
      );

      // >1024 deltas past the reuse span still avoid the parented CTE and keep the context.
      const deltaSeq = appendRows(
        testThread,
        Array.from({ length: 1_100 }, () => delta("turn-6", "x")),
      );
      let afterDeltas!: ReturnType<typeof getTimelineGroupingContext>;
      const deltaSql = captureStatementSql(testThread.db, () => {
        afterDeltas = expectCachedEqualsCold(testThread, deltaSeq);
      });
      expect(afterDeltas).toBe(afterTurn6);
      expect(deltaSql.some((sql) => sql.includes("WITH child_ends"))).toBe(
        false,
      );

      // A late root turn/started for a turn with an earlier delegating item still recomputes the parented boundary.
      const preLateSeq = appendRows(testThread, [
        rootToolCall("call-late", "turn-late", "item/started"),
        userRequest("req-late"),
        child("call-late", 1),
      ]);
      expect(
        expectCachedEqualsCold(testThread, preLateSeq).orderingBoundarySequence,
      ).toBeNull();
      const lateStartSeq = appendRows(testThread, [turnStarted("turn-late")]);
      expect(
        expectCachedEqualsCold(testThread, lateStartSeq)
          .orderingBoundarySequence,
      ).toBe(preLateSeq - 1);
    });
  });

  it("skips the redundant parented probe when a child row is already proven, and keeps it for ambiguous ranges", () => {
    withTestThread((testThread) => {
      const isParentedProbe = (sql: string) =>
        sql.toLowerCase().includes("parent_tool_call_id") &&
        sql.toLowerCase().includes("is not null") &&
        !sql.includes("WITH child_ends") &&
        !sql.includes('"type" in');

      const warmSeq = appendRows(testThread, [
        userRequest("req-1"),
        turnStarted("turn-1"),
        accepted("req-1", "turn-1"),
        rootToolCall("call-1", "turn-1", "item/started"),
        userRequest("req-2"),
      ]);
      expect(
        expectCachedEqualsCold(testThread, warmSeq).orderingBoundarySequence,
      ).toBeNull();

      // Probed miss (span <= 1024) + empty ordering deltaRows proves a parented row exists.
      const childSeq = appendRows(testThread, [child("call-1", 1)]);
      let afterChild!: ReturnType<typeof getTimelineGroupingContext>;
      const childSql = captureStatementSql(testThread.db, () => {
        afterChild = expectCachedEqualsCold(testThread, childSeq);
      });
      expect(afterChild.orderingBoundarySequence).toBe(warmSeq);
      expect(childSql.some(isParentedProbe)).toBe(false);
      expect(childSql.some((sql) => sql.includes("WITH child_ends"))).toBe(
        true,
      );

      // Explicit parentToolCallId in deltaRows skips the probe even past the 1024-row reuse span.
      const nestedLargeSeq = appendRows(testThread, [
        ...Array.from({ length: 1_050 }, () => delta("turn-1", "x")),
        {
          data: {},
          parentToolCallId: "call-1",
          turnId: "nested-1",
          type: "turn/started",
        },
      ]);
      const nestedLargeSql = captureStatementSql(testThread.db, () => {
        expectCachedEqualsCold(testThread, nestedLargeSeq);
      });
      expect(nestedLargeSql.some(isParentedProbe)).toBe(false);
      expect(
        nestedLargeSql.some((sql) => sql.includes("WITH child_ends")),
      ).toBe(true);

      // Unprobed large empty deltas keep the probe so a hidden parented item is still caught.
      const largeRootOnlySeq = appendRows(
        testThread,
        Array.from({ length: 1_050 }, () => delta("turn-1", "y")),
      );
      const largeRootOnlySql = captureStatementSql(testThread.db, () => {
        expectCachedEqualsCold(testThread, largeRootOnlySeq);
      });
      expect(largeRootOnlySql.some(isParentedProbe)).toBe(true);
      expect(
        largeRootOnlySql.some((sql) =>
          sql.includes(
            "INDEXED BY events_parent_tool_call_thread_parent_sequence_idx",
          ),
        ),
      ).toBe(true);
      expect(
        largeRootOnlySql.some((sql) => sql.includes("WITH child_ends")),
      ).toBe(false);

      // Moderate spans (64 < span <= 1024) probe via events_thread_sequence_idx instead of scanning all historical parented rows.
      const moderateSeq = appendRows(testThread, [
        ...Array.from({ length: 120 }, () => delta("turn-1", "z")),
        turnCompleted("turn-1"),
      ]);
      const moderateSql = captureStatementSql(testThread.db, () => {
        expectCachedEqualsCold(testThread, moderateSeq);
      });
      expect(
        moderateSql.some(
          (sql) =>
            isParentedProbe(sql) &&
            sql.includes("INDEXED BY events_thread_sequence_idx"),
        ),
      ).toBe(true);
      expect(
        moderateSql.some((sql) =>
          sql.includes(
            "INDEXED BY events_parent_tool_call_thread_parent_sequence_idx",
          ),
        ),
      ).toBe(false);
    });
  });

  it("ignores inverted sequence ranges without querying or polluting the cache bucket", () => {
    withTestThread((testThread) => {
      const seq = appendRows(testThread, [
        turnStarted("turn-1"),
        userRequest("req-early"),
        turnCompleted("turn-1"),
        turnStarted("turn-2"),
        userRequest("req-late"),
        accepted("req-late", "turn-2"),
        turnCompleted("turn-2"),
      ]);
      const invertedSql = captureStatementSql(testThread.db, () => {
        expect(
          getTimelineGroupingContext(testThread.db, {
            maxSeq: 2,
            sequenceStart: 4,
            threadId: testThread.thread.id,
          }),
        ).toEqual({
          acceptedTurnIds: new Map(),
          orderingBoundarySequence: null,
        });
      });
      expect(invertedSql).toEqual([]);
      expect(countTimelineOrderingContextEntries(testThread.db)).toBe(0);

      // Subsequent valid query at sequenceStart=4 must not include overlapping turn-1 rows from 1..3.
      expect(
        expectCachedEqualsCold(testThread, seq, 4).orderingBoundarySequence,
      ).toBeNull();
    });
  });

  it("matches a cold computation over randomized appends, rewrites and prunes", () => {
    let comparisons = 0;
    let changedContexts = 0;
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const random = createRandom(seed);
      withTestThread((testThread) => {
        let previousBoundary: number | null = null;
        for (let step = 0; step < 40; step += 1) {
          applyRandomStep(testThread, random, step);
          const latest = getLatestThreadSequence(testThread.db, {
            threadId: testThread.thread.id,
          });
          const probes = [latest, latest - randomInteger(random, 1, 6), latest];
          for (const maxSeq of probes) {
            if (maxSeq < 0) continue;
            const sequenceStart =
              random() < 0.8
                ? (getLatestCompletedThreadContextClearSequence(testThread.db, {
                    atOrBeforeSequence: maxSeq,
                    threadId: testThread.thread.id,
                  }) ?? 0)
                : randomInteger(random, 0, Math.max(0, maxSeq));
            const cached = expectCachedEqualsCold(
              testThread,
              maxSeq,
              sequenceStart,
            );
            comparisons += 1;
            if (cached.orderingBoundarySequence !== previousBoundary) {
              changedContexts += 1;
              previousBoundary = cached.orderingBoundarySequence;
            }
          }
        }
      });
    }
    expect(comparisons).toBeGreaterThan(SEEDS * 100);
    expect(changedContexts).toBeGreaterThan(SEEDS * 10);
  }, 60_000);
});

const RANDOM_TURN_IDS = ["turn-a", "turn-b", "turn-c"] as const;
const RANDOM_CALL_IDS = ["call-a", "call-b"] as const;
const RANDOM_REQUEST_IDS = ["request-a", "request-b", "request-c"] as const;
const RANDOM_PRUNED_TYPES = [
  "turn/started",
  "turn/completed",
  "client/turn/requested",
  "turn/input/accepted",
  "item/started",
  "item/agentMessage/delta",
] as const satisfies readonly ThreadEventType[];

function randomRow(random: Random): RowSpec {
  const turnId = pick(random, RANDOM_TURN_IDS);
  const choice = random();
  if (choice < 0.3) return delta(turnId, pick(random, ["x", "y\n"]));
  if (choice < 0.36) return reasoningDelta(turnId);
  if (choice < 0.46) {
    return rootToolCall(
      pick(random, RANDOM_CALL_IDS),
      turnId,
      pick(random, ["item/started", "item/completed"]),
    );
  }
  if (choice < 0.56) {
    return child(pick(random, RANDOM_CALL_IDS), randomInteger(random, 1, 99));
  }
  if (choice < 0.66) {
    const request = userRequest(pick(random, RANDOM_REQUEST_IDS));
    return random() < 0.8
      ? request
      : { ...request, data: { ...request.data, initiator: "agent" } };
  }
  if (choice < 0.74) {
    return accepted(pick(random, RANDOM_REQUEST_IDS), turnId);
  }
  if (choice < 0.82) return turnStarted(turnId);
  if (choice < 0.9) return turnCompleted(turnId);
  if (choice < 0.95) {
    return {
      data: { status: "completed" },
      parentToolCallId: pick(random, RANDOM_CALL_IDS),
      turnId: "nested-turn",
      type: "turn/started",
    };
  }
  return {
    data: {
      initiator: "user",
      operation: THREAD_CONTEXT_CLEAR_OPERATION,
      status: pick(random, ["completed", "running"]),
    },
    type: "system/operation",
  };
}

function applyRandomStep(testThread: TestThread, random: Random, step: number) {
  const threadId = testThread.thread.id;
  const latest = getLatestThreadSequence(testThread.db, { threadId });
  const choice = random();
  if (step > 3 && choice < 0.08) {
    const cutoffSequence = randomInteger(
      random,
      Math.max(1, latest - 4),
      latest,
    );
    testThread.db.transaction((tx) => {
      deleteThreadEventSuffixInTransaction(tx, {
        cutoffSequence,
        oldMaxSequence: latest,
        threadId,
      });
    });
    return;
  }
  if (step > 3 && choice < 0.14) {
    pruneThreadEventsBeforeSequence(testThread.db, {
      sequenceCutoff: randomInteger(random, 1, latest),
      threadId,
      types: [pick(random, RANDOM_PRUNED_TYPES)],
    });
    return;
  }
  appendRows(
    testThread,
    Array.from({ length: randomInteger(random, 1, 4) }, () =>
      randomRow(random),
    ),
  );
}
