import { describe, expect, it, vi } from "vitest";
import { CloudThreadEvents, type CloudRecord } from "./cloud-timeline";
import {
  CloudPromptSuggestions,
  extractCloudPromptContext,
  extractCloudStyleSamples,
} from "./cloud-prompt-suggestion";

type Input = Omit<CloudRecord, "sequence" | "timestamp_ms">;

function feedWith(threadId: string, records: Input[]) {
  const feed = new CloudThreadEvents(threadId);
  feed.add(
    records.map((record, index) => ({
      ...record,
      sequence: index + 1,
      timestamp_ms: 1_700_000_000_000 + index,
    })),
  );
  return feed;
}

function completedTurn(requestId: string, prompt: string, reply: string, state = "completed"): Input[] {
  return [
    { kind: "receipt", data: { request_id: requestId, command: "prompt", state: "accepted", input: { text: prompt } } },
    { kind: "state", data: { state: "starting_turn", request_id: requestId } },
    { kind: "item_completed", data: { harness: "claude-code", request_id: requestId, item_id: "msg", item_type: "agentMessage", text: reply } },
    { kind: "receipt", data: { request_id: requestId, command: "prompt", state } },
    { kind: "state", data: { state: "idle" } },
  ];
}

describe("Cloud prompt suggestions (Mac-off)", () => {
  it("extracts the last completed turn and ignores failed, active, or cleared turns", () => {
    const ok = feedWith("thr_1", completedTurn("t1", "fix the bug", "Fixed it. Want me to run tests?"));
    expect(extractCloudPromptContext(ok.events)).toMatchObject({
      userMessage: "fix the bug",
      agentReply: "Fixed it. Want me to run tests?",
    });

    const failed = feedWith("thr_2", completedTurn("t1", "fix the bug", "Oops", "failed"));
    expect(extractCloudPromptContext(failed.events)).toBeNull();

    const cleared = feedWith("thr_3", [
      ...completedTurn("t1", "old prompt", "old reply"),
      { kind: "context_cleared", data: { request_id: "clr1" } },
    ]);
    expect(extractCloudPromptContext(cleared.events)).toBeNull();

    for (const automated of [
      "[room-cli automation due: check]",
      '[Cloudroom automation "Daily" due: loop_1]\n\nCheck status',
      "[message from thread:thr_dir; the user's Director]\n\nrun tests",
      "[bb message from thread:thr_parent]\n\ncheck diff",
    ]) {
      const machine = feedWith("thr_4", completedTurn("t1", automated, "Checked."));
      expect(extractCloudPromptContext(machine.events)).toBeNull();
    }
  });

  it("extracts recent style samples from other loaded threads only", () => {
    const a = feedWith("thr_a", completedTurn("t1", "ship it", "Done"));
    const b = feedWith("thr_b", completedTurn("t1", "run the tests", "Passed"));
    expect(
      extractCloudStyleSamples(
        [
          { id: "thr_a", events: a.events },
          { id: "thr_b", events: b.events },
        ],
        "thr_a",
      ),
    ).toEqual(["run the tests"]);
  });

  it("caches per turn, aborts previous thread on switch, and skips caching failures", async () => {
    const t1 = feedWith("thr_1", completedTurn("r1", "fix bug", "Fixed."));
    const t2 = feedWith("thr_2", completedTurn("r2", "add feature", "Added."));
    const eventsByThread = new Map([
      ["thr_1", t1.events],
      ["thr_2", t2.events],
    ]);

    const aborted: boolean[] = [];
    let failFirst = true;
    const request = vi.fn((_body, signal?: AbortSignal) => {
      if (failFirst) {
        failFirst = false;
        return Promise.reject(new Error("network"));
      }
      return new Promise<{ suggestion: string | null }>((resolve) => {
        signal?.addEventListener("abort", () => {
          aborted.push(true);
          resolve({ suggestion: null });
        });
        setTimeout(() => resolve({ suggestion: "run the tests" }), 20);
      });
    });

    const service = new CloudPromptSuggestions({
      getPreferences: async () => ({ enabled: true }),
      getPurpose: async () => "Fix auth",
      getStyleSamples: () => [],
      getThreadEvents: async (id) => eventsByThread.get(id) ?? null,
      isIdle: () => true,
      request,
    });

    // Failure is not cached.
    expect(await service.suggest("thr_1")).toBeNull();

    // Switching threads aborts the in-flight request for thr_1.
    const first = service.suggest("thr_1");
    await Promise.resolve();
    await Promise.resolve();
    const second = await service.suggest("thr_2");
    expect(await first).toBeNull();
    expect(aborted).toEqual([true]);
    expect(second).toBe("run the tests");

    // Subsequent call for thr_2 hits cache without another network call.
    const callsBefore = request.mock.calls.length;
    expect(await service.suggest("thr_2")).toBe("run the tests");
    expect(request.mock.calls.length).toBe(callsBefore);
  });
});
