import { describe, expect, it } from "vitest";
import type {
  TimelineRow,
  TimelineUserConversationRow,
} from "@cloudroom/server-contract";
import { paginateTimelineRows } from "../../../src/services/threads/timeline-pagination.js";

function userRow(args: {
  id: string;
  seq: number;
  text: string;
}): TimelineUserConversationRow {
  return {
    id: args.id,
    kind: "conversation",
    role: "user",
    threadId: "thread-1",
    turnId: "turn-1",
    sourceSeqStart: args.seq,
    sourceSeqEnd: args.seq,
    startedAt: args.seq,
    createdAt: args.seq,
    text: args.text,
    mentions: [],
    attachments: null,
    initiator: "user",
    senderThreadId: null,
    systemMessageKind: "unlabeled",
    systemMessageSubject: null,
    turnRequest: { isGrouped: false, kind: "message", status: "accepted" },
  };
}

describe("paginateTimelineRows", () => {
  it("keeps grouped user rows from one request in the same segment", () => {
    const rows: TimelineRow[] = [
      userRow({
        id: "thread-1:user-seed:1",
        seq: 1,
        text: "older",
      }),
      userRow({
        id: "thread-1:user-seed:2",
        seq: 2,
        text: "group first",
      }),
      userRow({
        id: "thread-1:user-seed:2-1",
        seq: 2,
        text: "group second",
      }),
      userRow({
        id: "thread-1:user-seed:3",
        seq: 3,
        text: "newer",
      }),
    ];

    const page = paginateTimelineRows({
      contextBoundarySeq: null,
      knownHasOlderSegments: null,
      maxLeaves: 1_000,
      maxBytes: 1_000_000,
      ownedSequenceStart: 0,
      ownedSequenceEnd: 4,
      page: { kind: "latest", segmentLimit: 2 },
      rows,
    });

    expect(page.rows.map((row) => row.id)).toEqual([
      "thread-1:user-seed:2",
      "thread-1:user-seed:2-1",
      "thread-1:user-seed:3",
    ]);
    expect(page.olderCursor).toEqual({
      anchorId: "thread-1:user-seed:2",
      anchorSeq: 2,
    });
  });

  it("anchors a group at its message when rows recorded after the request display before it", () => {
    const providerEnvironment: TimelineRow = {
      id: "thread-1:op:provider-environment:15",
      kind: "system",
      threadId: "thread-1",
      turnId: null,
      sourceSeqStart: 15,
      sourceSeqEnd: 15,
      startedAt: 15,
      createdAt: 15,
      systemKind: "operation",
      operationKind: "generic",
      title: "Provider environment resolved",
      detail: null,
      status: "completed",
      completedAt: 15,
    };
    const rows: TimelineRow[] = [
      providerEnvironment,
      userRow({ id: "thread-1:user-seed:13", seq: 13, text: "follow-up" }),
      userRow({ id: "thread-1:user-seed:20", seq: 20, text: "newer" }),
    ];

    const page = paginateTimelineRows({
      contextBoundarySeq: null,
      knownHasOlderSegments: true,
      maxLeaves: 1_000,
      maxBytes: 1_000_000,
      ownedSequenceStart: 13,
      ownedSequenceEnd: 21,
      page: { kind: "latest", segmentLimit: 20 },
      rows,
    });

    expect(page.rows.map((row) => row.id)).toEqual(rows.map((row) => row.id));
    expect(page.olderRowsSourceSeqEnd).toBeNull();
    expect(page.returnedSegmentCount).toBe(2);
    expect(page.olderCursor).toEqual({
      anchorId: "thread-1:user-seed:13",
      anchorSeq: 13,
    });
  });

  it("reports the newest source sequence among context-only older groups", () => {
    const olderUser = userRow({
      id: "thread-1:user-seed:1",
      seq: 1,
      text: "older",
    });
    const lateOlderRow: TimelineRow = {
      ...userRow({ id: "thread-1:late-older-row", seq: 2, text: "late" }),
      sourceSeqEnd: 31,
      turnRequest: { isGrouped: false, kind: "steer", status: "accepted" },
    };
    const latestUser = userRow({
      id: "thread-1:user-seed:20",
      seq: 20,
      text: "latest",
    });

    const page = paginateTimelineRows({
      contextBoundarySeq: null,
      knownHasOlderSegments: true,
      maxLeaves: 1_000,
      maxBytes: 1_000_000,
      ownedSequenceStart: 20,
      ownedSequenceEnd: 32,
      page: { kind: "latest", segmentLimit: 20 },
      rows: [olderUser, lateOlderRow, latestUser],
    });

    expect(page.rows.map((row) => row.id)).toEqual(["thread-1:user-seed:20"]);
    expect(page.olderRowsSourceSeqEnd).toBe(31);
  });

  it("reports rows a content cut omitted from the oldest returned group", () => {
    const steer = (
      id: string,
      seq: number,
      sourceSeqEnd: number,
    ): TimelineRow => ({
      ...userRow({ id, seq, text: id }),
      sourceSeqEnd,
      turnRequest: { isGrouped: false, kind: "steer", status: "accepted" },
    });

    const page = paginateTimelineRows({
      contextBoundarySeq: null,
      knownHasOlderSegments: null,
      maxLeaves: 2,
      maxBytes: 1_000_000,
      ownedSequenceStart: 1,
      ownedSequenceEnd: 31,
      page: { kind: "latest", segmentLimit: 20 },
      rows: [
        userRow({ id: "thread-1:user-seed:1", seq: 1, text: "prompt" }),
        steer("thread-1:running-item", 2, 30),
        steer("thread-1:item-3", 3, 3),
        steer("thread-1:item-4", 4, 4),
      ],
    });

    expect(page.rows.map((row) => row.id)).toEqual([
      "thread-1:item-3",
      "thread-1:item-4",
    ]);
    expect(page.contentPage).toMatchObject({ start: 2, total: 4 });
    expect(page.olderRowsSourceSeqEnd).toBe(30);
  });

  it("reports owned groups a budget cut left out of the page", () => {
    const page = paginateTimelineRows({
      contextBoundarySeq: null,
      knownHasOlderSegments: null,
      maxLeaves: 1,
      maxBytes: 1_000_000,
      ownedSequenceStart: 1,
      ownedSequenceEnd: 21,
      page: { kind: "latest", segmentLimit: 20 },
      rows: [
        {
          ...userRow({ id: "thread-1:user-seed:1", seq: 1, text: "older" }),
          sourceSeqEnd: 25,
        },
        userRow({ id: "thread-1:user-seed:20", seq: 20, text: "latest" }),
      ],
    });

    expect(page.rows.map((row) => row.id)).toEqual(["thread-1:user-seed:20"]);
    expect(page.olderRowsSourceSeqEnd).toBe(25);
  });

  it("opens the window's group at a hidden prompt's turn and keeps a cursor (#3624)", () => {
    const row = (id: string, seq: number, turnId: string): TimelineRow => ({
      ...userRow({ id, seq, text: id }),
      turnId,
      turnRequest: { isGrouped: false, kind: "steer", status: "accepted" },
    });
    const page = (rows: TimelineRow[]) =>
      paginateTimelineRows({
        contextBoundarySeq: null,
        knownHasOlderSegments: true,
        maxLeaves: 1_000,
        maxBytes: 1_000_000,
        ownedSequenceStart: 28,
        ownedSequenceEnd: 40,
        page: { kind: "latest", segmentLimit: 20 },
        rows,
      });
    const headState = row("head-state", 5, "turn-1");
    const earlier = row("earlier", 20, "turn-3");
    const late = row("late", 30, "turn-3");
    const hidden = row("hidden", 31, "turn-4");

    // The earlier turn's late row stays with that turn.
    expect(page([headState, earlier, late, hidden])).toMatchObject({
      rows: [hidden],
      olderCursor: { anchorSeq: 28, anchorId: "hidden" },
    });
    // Steered into the running turn: split it at the first newer row.
    expect(page([headState, earlier, late])).toMatchObject({
      rows: [late],
      olderCursor: { anchorSeq: 28 },
    });
    // No rows after the prompt yet: still page back from it.
    expect(page([headState, earlier])).toMatchObject({
      rows: [],
      hasOlderRows: true,
      olderCursor: { anchorSeq: 28 },
    });
  });

  it("keeps a thread-level row after a hidden prompt on the page (#3624)", () => {
    const row = (
      id: string,
      seq: number,
      turnId: string | null,
    ): TimelineRow => ({
      ...userRow({ id, seq, text: id }),
      turnId,
      turnRequest: { isGrouped: false, kind: "steer", status: "accepted" },
    });
    const page = paginateTimelineRows({
      contextBoundarySeq: null,
      knownHasOlderSegments: true,
      maxLeaves: 1_000,
      maxBytes: 1_000_000,
      ownedSequenceStart: 28,
      ownedSequenceEnd: 40,
      page: { kind: "latest", segmentLimit: 20 },
      rows: [
        row("head-state", 5, "turn-1"),
        row("interrupted", 20, null),
        row("error", 29, null),
        row("hidden", 31, "turn-4"),
      ],
    });

    // Older pages read only below the prompt, so the error must land here.
    expect(page).toMatchObject({
      rows: [{ id: "error" }, { id: "hidden" }],
      olderCursor: { anchorSeq: 28, anchorId: "error" },
    });
  });

  it("keeps rows recorded before the first message as their own group", () => {
    const provisioning: TimelineRow = {
      id: "thread-1:op:thread-provisioning:1",
      kind: "system",
      threadId: "thread-1",
      turnId: null,
      sourceSeqStart: 1,
      sourceSeqEnd: 1,
      startedAt: 1,
      createdAt: 1,
      systemKind: "operation",
      operationKind: "generic",
      title: "Provisioned thread",
      detail: null,
      status: "completed",
      completedAt: 1,
    };

    const page = paginateTimelineRows({
      contextBoundarySeq: null,
      knownHasOlderSegments: null,
      maxLeaves: 1_000,
      maxBytes: 1_000_000,
      ownedSequenceStart: 0,
      ownedSequenceEnd: 4,
      page: { kind: "latest", segmentLimit: 1 },
      rows: [
        provisioning,
        userRow({ id: "thread-1:user-seed:3", seq: 3, text: "first" }),
      ],
    });

    expect(page.rows.map((row) => row.id)).toEqual(["thread-1:user-seed:3"]);
    expect(page.olderCursor).toEqual({
      anchorId: "thread-1:user-seed:3",
      anchorSeq: 3,
    });
  });
});
