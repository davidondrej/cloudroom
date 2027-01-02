import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import {
  FULL_PERMISSION_OPTIONS,
  type FakePiBridgeHarness,
  startFakePiBridge,
} from "./test-support.js";

const THREAD_ID = "thr_compactnoop";

let harness: FakePiBridgeHarness;

beforeEach(async () => {
  harness = await startFakePiBridge({
    prefix: "bb-pi-compaction-",
    initialize: true,
  });
});

afterEach(async () => {
  await harness.teardown();
});

it("reports a refused manual compaction as skipped, after the compaction_end delivery", async () => {
  await harness.request(2, "thread/start", {
    threadId: THREAD_ID,
    cwd: harness.workspaceDir,
    instructionMode: "append",
    options: FULL_PERMISSION_OPTIONS,
  });
  await harness.request(3, "turn/start", {
    threadId: THREAD_ID,
    providerThreadId: THREAD_ID,
    clientRequestId: "creq_cmpctnpabc",
    input: [
      {
        type: "text",
        text: "/compact",
        mentions: [
          {
            start: 0,
            end: 8,
            resource: {
              kind: "command",
              trigger: "/",
              name: "compact",
              source: "command",
              origin: "builtin",
              label: "compact",
              argumentHint: null,
            },
          },
        ],
      },
    ],
    options: FULL_PERMISSION_OPTIONS,
  });
  await harness.waitFor(
    () =>
      harness.deltasOf(THREAD_ID).filter((d) => d.kind === "turn.boundary")
        .length >= 2,
    "both turn boundaries",
  );

  const kinds = harness
    .deltasOf(THREAD_ID)
    .map((d) =>
      d.kind === "turn.boundary"
        ? `turn.boundary:${String(d.status)}`
        : String(d.kind),
    );
  const warning = harness
    .deltasOf(THREAD_ID)
    .find((d) => d.kind === "provider.warning");
  expect(warning).toMatchObject({ category: "compaction-skipped" });
  expect(kinds.indexOf("provider.warning")).toBeLessThan(
    kinds.indexOf("turn.boundary:completed"),
  );
  expect(kinds.filter((k) => k.startsWith("turn.boundary"))).toEqual([
    "turn.boundary:completed",
    "turn.boundary:completed",
  ]);
}, 30_000);

it("shows Pi's estimate after /compact until the next reply ends (#4322)", async () => {
  await harness.startThread(THREAD_ID);
  const mention = {
    start: 0,
    end: 8,
    resource: {
      kind: "command",
      trigger: "/",
      name: "compact",
      source: "command",
      origin: "builtin",
      label: "compact",
      argumentHint: null,
    },
  };
  const used = () =>
    harness
      .deltasOf(THREAD_ID)
      .filter((d) => d.kind === "contextWindow")
      .map((d) => d.used);
  for (const [id, text] of [
    [3, "hello"],
    [4, "/compact"],
    [5, "after"],
    [6, "/no-usage"],
  ] as const) {
    const seen = used().length;
    await harness.request(id, "turn/start", {
      threadId: THREAD_ID,
      providerThreadId: THREAD_ID,
      clientRequestId: `creq_ringturna${id}`,
      input: [
        {
          type: "text",
          text,
          ...(text === "/compact" ? { mentions: [mention] } : {}),
        },
      ],
      options: FULL_PERMISSION_OPTIONS,
    });
    await harness.waitFor(() => used().length > seen, `the ring after ${text}`);
  }
  // The estimate covers the first reply's null; a later null clears the ring.
  expect(used()).toEqual([17, 5, 5, null]);
}, 30_000);

it.each([
  ["/overflow-fail", "failed"],
  ["/overflow-retry", "completed"],
])(
  "settles %s after Pi's overflow compaction as %s",
  async (text, status) => {
    await harness.startThread(THREAD_ID);
    await harness.request(3, "turn/start", {
      threadId: THREAD_ID,
      providerThreadId: THREAD_ID,
      clientRequestId: "creq_vrfwabcdeg",
      input: [{ type: "text", text }],
      options: FULL_PERMISSION_OPTIONS,
    });
    const settlements = () =>
      harness
        .deltasOf(THREAD_ID)
        .filter((d) => d.kind === "turn.boundary" || d.settlesTurn === true);
    await harness.waitFor(() => settlements().length >= 2, "run and prompt");

    expect(settlements().map((d) => d.status ?? "failed")).toEqual([
      status,
      status,
    ]);
    if (status === "failed") {
      expect(settlements()[0]).toMatchObject({
        detail: expect.stringContaining("Context overflow recovery failed"),
      });
    }
  },
  30_000,
);

it("pauses routine compaction for 10 minutes after the same error twice, but never overflow or /compact (#5151)", async () => {
  await harness.startThread(THREAD_ID);
  // The extension runs in a child process. Give it the same clock offset as the bridge.
  const realNow = Date.now.bind(Date);
  let shift = 0;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + shift);
  onTestFinished(() => clock.mockRestore());
  const outcomes = () =>
    harness.deltasOf(THREAD_ID).flatMap((d) =>
      d.kind === "context.compacted"
        ? ["ok"]
        : d.kind === "provider.error" && d.settlesTurn !== true && String(d.message).startsWith("Context compaction ")
          ? [String(d.message).slice(19)]
          : [],
    );
  const mention = { start: 0, end: 8, resource: { kind: "command", trigger: "/", name: "compact", source: "command", origin: "builtin", label: "compact", argumentHint: null } };
  const turn = async (index: number, text: string) => {
    const seen = outcomes().length;
    if (text === "/threshold-fail") text += ` ${shift}`;
    await harness.request(index + 3, "turn/start", {
      threadId: THREAD_ID,
      providerThreadId: THREAD_ID,
      clientRequestId: `creq_cmpctturn${"abcdefghijkmn"[index]}`,
      input: [{ type: "text", text, ...(text === "/compact" ? { mentions: [mention] } : {}) }],
      options: FULL_PERMISSION_OPTIONS,
    });
    await harness.waitFor(() => outcomes().length > seen, `the compaction after ${text}`);
  };
  // A cut-off reply's retry cut off again ends with an error but never started a compaction: it doesn't count.
  for (const [index, text] of ["/threshold-fail", "/overflow-again", "/overflow-again"].entries()) await turn(index, text);
  await turn(3, "/threshold-fail");
  // The pause holds routine compaction only. The same error again during it doesn't move its end.
  shift = 9 * 60_000;
  await turn(4, "/threshold-fail");
  await turn(5, "/overflow-fail");
  shift = 10 * 60_000;
  // After it, two failures in a row are needed again. A success lifts a pause.
  for (const [index, text] of ["/threshold-fail", "/threshold-fail", "/threshold-fail", "/compact", "/threshold-fail"].entries()) await turn(index + 6, text);
  expect(outcomes()).toEqual(["failed", "failed", "failed", "failed", "interrupted", "failed", "failed", "failed", "interrupted", "ok", "failed"]);
}, 30_000);
