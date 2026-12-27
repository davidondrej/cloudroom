import { describe, expect, it, vi } from "vitest";
import {
  createFakePluginHost,
  makeThreadResponse,
} from "@cloudroom/plugin-sdk/testing";
import plugin, {
  EMPTY_FORK_MAX_AGE_MS,
  EMPTY_FORK_SWEEP_PAGE_SIZE,
  REPLY_SEED_PREFIX,
  resolveReplySeedText,
  timelineRowsContainUserMessage,
  type SideChatTimelineRowLike,
} from "./server";

const PLUGIN_ID = "side-chat";

function conversationRow(text: string, role = "assistant") {
  return { kind: "conversation", role, text };
}

function turnRow(children: SideChatTimelineRowLike[] | null) {
  return { kind: "turn", children };
}

function timelineResult(rows: SideChatTimelineRowLike[]) {
  return { rows };
}

async function loadPlugin(sdkThreads: Record<string, unknown>) {
  const host = createFakePluginHost({
    pluginId: PLUGIN_ID,
    sdk: { threads: sdkThreads },
  });
  await plugin(host.bb);
  return host;
}

describe("resolveReplySeedText", () => {
  it("returns the trimmed anchor even when it is the latest source message", () => {
    expect(resolveReplySeedText("  latest answer  ")).toBe("latest answer");
  });

  it("returns the trimmed anchor for an earlier message", () => {
    expect(resolveReplySeedText(" earlier answer ")).toBe("earlier answer");
  });

  it("returns null for an empty anchor (tip forks carry no seed)", () => {
    expect(resolveReplySeedText("  ")).toBeNull();
  });
});

describe("createSideChat rpc", () => {
  it("starts a fresh hidden side chat with the quoted text as hidden context", async () => {
    const fork = vi.fn(async () => makeThreadResponse({ id: "thr_fork" }));
    const { harness } = await loadPlugin({ fork });

    const result = await harness.callRpc("createSideChat", {
      sourceThreadId: "thr_src",
      anchorText: " earlier answer ",
    });

    expect(result).toEqual({ threadId: "thr_fork" });
    expect(fork).toHaveBeenCalledWith({
      sourceThreadId: "thr_src",
      fresh: true,
      visibility: "hidden",
      agentContextSeed: [
        {
          type: "text",
          text: `${REPLY_SEED_PREFIX}earlier answer`,
          mentions: [],
          visibility: "agent-only",
        },
      ],
      origin: "plugin",
      originPluginId: PLUGIN_ID,
    });
  });

  it("starts without a seed for empty anchors", async () => {
    const fork = vi.fn(async () => makeThreadResponse({ id: "thr_fork" }));
    const { harness } = await loadPlugin({ fork });

    await harness.callRpc("createSideChat", {
      sourceThreadId: "thr_src",
      anchorText: "",
    });

    expect(fork).toHaveBeenCalledWith({
      sourceThreadId: "thr_src",
      fresh: true,
      visibility: "hidden",
      origin: "plugin",
      originPluginId: PLUGIN_ID,
    });
  });

  it("forwards optional harness, model, and reasoning overrides", async () => {
    const fork = vi.fn(async () => makeThreadResponse({ id: "thr_fork" }));
    const { harness } = await loadPlugin({ fork });

    await harness.callRpc("createSideChat", {
      sourceThreadId: "thr_src",
      anchorText: "",
      providerId: "codex",
      model: "gpt-5.4",
      reasoningLevel: "high",
    });

    expect(fork).toHaveBeenCalledWith({
      sourceThreadId: "thr_src",
      fresh: true,
      visibility: "hidden",
      providerId: "codex",
      model: "gpt-5.4",
      reasoningLevel: "high",
      origin: "plugin",
      originPluginId: PLUGIN_ID,
    });
  });
});

describe("sendToMain rpc", () => {
  it("queues the text on the source thread with the fork as sender", async () => {
    const create = vi.fn(async () => ({ id: "qm_1" }));
    const { harness } = await loadPlugin({ queuedMessages: { create } });

    const result = await harness.callRpc("sendToMain", {
      sourceThreadId: "thr_src",
      senderThreadId: "thr_fork",
      text: "the answer",
    });

    expect(result).toEqual({ ok: true });
    expect(create).toHaveBeenCalledWith({
      threadId: "thr_src",
      input: [{ type: "text", text: "the answer", mentions: [] }],
      senderThreadId: "thr_fork",
    });
  });
});

describe("empty-fork sweep", () => {
  it("timelineRowsContainUserMessage finds nested user rows", () => {
    expect(
      timelineRowsContainUserMessage([
        turnRow([conversationRow("hi", "user")]),
      ]),
    ).toBe(true);
    expect(
      timelineRowsContainUserMessage([conversationRow("reply", "assistant")]),
    ).toBe(false);
  });

  it("archives only old forks without user messages and logs what it drops", async () => {
    const now = Date.now();
    const old = now - EMPTY_FORK_MAX_AGE_MS - 60_000;
    const emptyOldFork = makeThreadResponse({
      id: "thr_empty_old",
      originKind: "fork",
      originPluginId: PLUGIN_ID,
      visibility: "hidden",
      createdAt: old,
    });
    const repliedOldFork = makeThreadResponse({
      id: "thr_replied_old",
      originKind: "fork",
      originPluginId: PLUGIN_ID,
      visibility: "hidden",
      createdAt: old,
    });
    const emptyYoungFork = makeThreadResponse({
      id: "thr_empty_young",
      originKind: "fork",
      originPluginId: PLUGIN_ID,
      visibility: "hidden",
      createdAt: now - 60_000,
    });
    const foreignFork = makeThreadResponse({
      id: "thr_foreign",
      originKind: "fork",
      originPluginId: "some-other-plugin",
      visibility: "hidden",
      createdAt: old,
    });
    const list = vi.fn(async () => [
      emptyOldFork,
      repliedOldFork,
      emptyYoungFork,
      foreignFork,
    ]);
    const timeline = vi.fn(async ({ threadId }: { threadId: string }) =>
      threadId === "thr_replied_old"
        ? timelineResult([turnRow([conversationRow("a reply", "user")])])
        : timelineResult([conversationRow("assistant only")]),
    );
    const archive = vi.fn(async (_args: { threadId: string }) => ({
      ok: true,
    }));
    const { harness } = await loadPlugin({
      list,
      timeline,
      archive,
      queuedMessages: { list: async () => [] },
    });

    await harness.runSchedule("empty-fork-cleanup");

    expect(list).toHaveBeenCalledWith({
      includeHidden: true,
      originKind: "fork",
      originPluginId: PLUGIN_ID,
      archived: false,
      limit: EMPTY_FORK_SWEEP_PAGE_SIZE,
      offset: 0,
    });
    expect(archive.mock.calls.map(([args]) => args)).toEqual([
      { threadId: "thr_empty_old" },
    ]);
    expect(timeline.mock.calls.map(([args]) => args.threadId)).toEqual([
      "thr_empty_old",
      "thr_replied_old",
    ]);
  });

  it("advances the page offset by the forks it left behind", async () => {
    const now = Date.now();
    const old = now - EMPTY_FORK_MAX_AGE_MS - 60_000;
    const firstPage = Array.from(
      { length: EMPTY_FORK_SWEEP_PAGE_SIZE },
      (_unused, index) =>
        makeThreadResponse({
          id: index === 0 ? "thr_replied" : `thr_empty_${index}`,
          originKind: "fork",
          originPluginId: PLUGIN_ID,
          visibility: "hidden",
          createdAt: old,
        }),
    );
    const list = vi.fn(async ({ offset }: { offset?: number }) =>
      offset === 0 ? firstPage : [],
    );
    const { harness } = await loadPlugin({
      list,
      timeline: async ({ threadId }: { threadId: string }) =>
        threadId === "thr_replied"
          ? timelineResult([turnRow([conversationRow("a reply", "user")])])
          : timelineResult([]),
      archive: async (_args: { threadId: string }) => ({ ok: true }),
      queuedMessages: { list: async () => [] },
    });

    await harness.runSchedule("empty-fork-cleanup");

    expect(list.mock.calls.map(([args]) => args.offset)).toEqual([0, 1]);
  });

  it("keeps an old empty-timeline fork that has queued-but-unsent input", async () => {
    const now = Date.now();
    const fork = makeThreadResponse({
      id: "thr_queued_only",
      originKind: "fork",
      originPluginId: PLUGIN_ID,
      visibility: "hidden",
      createdAt: now - EMPTY_FORK_MAX_AGE_MS - 60_000,
    });
    const archive = vi.fn(async (_args: { threadId: string }) => ({
      ok: true,
    }));
    const { harness } = await loadPlugin({
      list: async () => [fork],
      timeline: async () => timelineResult([]),
      archive,
      queuedMessages: {
        list: vi.fn(async () => [{ id: "qm_1" }]),
      },
    });

    await harness.runSchedule("empty-fork-cleanup");

    expect(archive).not.toHaveBeenCalled();
  });

  it("remembers a kept fork and stops re-reading its timeline", async () => {
    const now = Date.now();
    const fork = makeThreadResponse({
      id: "thr_has_work",
      originKind: "fork",
      originPluginId: PLUGIN_ID,
      visibility: "hidden",
      createdAt: now - EMPTY_FORK_MAX_AGE_MS - 60_000,
    });
    const timeline = vi.fn(async () =>
      timelineResult([turnRow([conversationRow("a reply", "user")])]),
    );
    const archive = vi.fn(async (_args: { threadId: string }) => ({
      ok: true,
    }));
    const { harness } = await loadPlugin({
      list: async () => [fork],
      timeline,
      archive,
      queuedMessages: { list: async () => [] },
    });

    await harness.runSchedule("empty-fork-cleanup");
    await harness.runSchedule("empty-fork-cleanup");

    expect(timeline).toHaveBeenCalledTimes(1);
    expect(archive).not.toHaveBeenCalled();
  });

  it("retries a fork whose timeline read failed", async () => {
    const now = Date.now();
    const fork = makeThreadResponse({
      id: "thr_unreadable",
      originKind: "fork",
      originPluginId: PLUGIN_ID,
      visibility: "hidden",
      createdAt: now - EMPTY_FORK_MAX_AGE_MS - 60_000,
    });
    const timeline = vi.fn(async () => {
      throw new Error("timeline unavailable");
    });
    const { harness } = await loadPlugin({
      list: async () => [fork],
      timeline,
      archive: async (_args: { threadId: string }) => ({ ok: true }),
      queuedMessages: { list: async () => [] },
    });

    await harness.runSchedule("empty-fork-cleanup");
    await harness.runSchedule("empty-fork-cleanup");

    expect(timeline).toHaveBeenCalledTimes(2);
  });

  it("fails closed when the queued-message read fails", async () => {
    const now = Date.now();
    const fork = makeThreadResponse({
      id: "thr_unreadable_queue",
      originKind: "fork",
      originPluginId: PLUGIN_ID,
      visibility: "hidden",
      createdAt: now - EMPTY_FORK_MAX_AGE_MS - 60_000,
    });
    const archive = vi.fn(async (_args: { threadId: string }) => ({
      ok: true,
    }));
    const { harness } = await loadPlugin({
      list: async () => [fork],
      timeline: async () => timelineResult([]),
      archive,
      queuedMessages: {
        list: vi.fn(async () => {
          throw new Error("queue read boom");
        }),
      },
    });

    await harness.runSchedule("empty-fork-cleanup");

    expect(archive).not.toHaveBeenCalled();
  });

  it("retries a fork whose archive call fails without marking it kept", async () => {
    const now = Date.now();
    const fork = makeThreadResponse({
      id: "thr_archive_flaky",
      originKind: "fork",
      originPluginId: PLUGIN_ID,
      visibility: "hidden",
      createdAt: now - EMPTY_FORK_MAX_AGE_MS - 60_000,
    });
    const archive = vi
      .fn<(_args: { threadId: string }) => Promise<{ ok: boolean }>>()
      .mockRejectedValueOnce(new Error("archive failed"))
      .mockResolvedValueOnce({ ok: true });
    const { harness } = await loadPlugin({
      list: async () => [fork],
      timeline: async () => timelineResult([]),
      archive,
      queuedMessages: { list: async () => [] },
    });

    await harness.runSchedule("empty-fork-cleanup");
    await harness.runSchedule("empty-fork-cleanup");

    expect(archive).toHaveBeenCalledTimes(2);
  });

  it("prunes stale kept-fork keys once a fork is no longer listed", async () => {
    const now = Date.now();
    const fork = makeThreadResponse({
      id: "thr_kept_then_gone",
      originKind: "fork",
      originPluginId: PLUGIN_ID,
      visibility: "hidden",
      createdAt: now - EMPTY_FORK_MAX_AGE_MS - 60_000,
    });
    let activeForks = [fork];
    const timeline = vi.fn(async () =>
      timelineResult([turnRow([conversationRow("used", "user")])]),
    );
    const { bb, harness } = await loadPlugin({
      list: async () => activeForks,
      timeline,
      archive: async () => ({ ok: true }),
      queuedMessages: { list: async () => [] },
    });

    await harness.runSchedule("empty-fork-cleanup");
    expect(await bb.storage.kv.list("kept-fork:")).toEqual([
      "kept-fork:thr_kept_then_gone",
    ]);

    activeForks = [];
    await harness.runSchedule("empty-fork-cleanup");
    expect(await bb.storage.kv.list("kept-fork:")).toEqual([]);
  });

  it("handles out-of-range and non-finite createdAt values safely", async () => {
    const outOfRangeOld = makeThreadResponse({
      id: "thr_ancient",
      originKind: "fork",
      originPluginId: PLUGIN_ID,
      visibility: "hidden",
      createdAt: -1e20,
    });
    const badTimestamp = makeThreadResponse({
      id: "thr_nan",
      originKind: "fork",
      originPluginId: PLUGIN_ID,
      visibility: "hidden",
      createdAt: Number.NaN,
    });
    const archive = vi.fn(async (_args: { threadId: string }) => ({
      ok: true,
    }));
    const { harness } = await loadPlugin({
      list: async () => [outOfRangeOld, badTimestamp],
      timeline: async () => timelineResult([]),
      archive,
      queuedMessages: { list: async () => [] },
    });

    await harness.runSchedule("empty-fork-cleanup");

    expect(archive.mock.calls.map(([args]) => args)).toEqual([
      { threadId: "thr_ancient" },
    ]);
  });

  it("keeps an old fork when its latest timeline page omits older history (hasOlderRows)", async () => {
    const now = Date.now();
    const longTurnFork = makeThreadResponse({
      id: "thr_long_turn",
      originKind: "fork",
      originPluginId: PLUGIN_ID,
      visibility: "hidden",
      createdAt: now - EMPTY_FORK_MAX_AGE_MS - 60_000,
    });
    const timeline = vi.fn(async () => ({
      rows: [conversationRow("assistant tail after 1500 rows", "assistant")],
      timelinePage: { hasOlderRows: true, olderCursor: null },
    }));
    const archive = vi.fn(async (_args: { threadId: string }) => ({
      ok: true,
    }));
    const { bb, harness } = await loadPlugin({
      list: async () => [longTurnFork],
      timeline,
      archive,
      queuedMessages: { list: async () => [] },
    });

    await harness.runSchedule("empty-fork-cleanup");
    await harness.runSchedule("empty-fork-cleanup");

    expect(archive).not.toHaveBeenCalled();
    expect(timeline).toHaveBeenCalledTimes(1);
    expect(await bb.storage.kv.list("kept-fork:")).toEqual([
      "kept-fork:thr_long_turn",
    ]);
  });

  it("keeps an old fork whose context was cleared (contextBoundarySeq set)", async () => {
    const now = Date.now();
    const clearedFork = makeThreadResponse({
      id: "thr_cleared",
      originKind: "fork",
      originPluginId: PLUGIN_ID,
      visibility: "hidden",
      createdAt: now - EMPTY_FORK_MAX_AGE_MS - 60_000,
    });
    const timeline = vi.fn(async () => ({
      rows: [{ kind: "system", text: "Context cleared" }],
      contextBoundarySeq: 2,
      timelinePage: { hasOlderRows: false, olderCursor: null },
    }));
    const archive = vi.fn(async (_args: { threadId: string }) => ({
      ok: true,
    }));
    const { bb, harness } = await loadPlugin({
      list: async () => [clearedFork],
      timeline,
      archive,
      queuedMessages: { list: async () => [] },
    });

    await harness.runSchedule("empty-fork-cleanup");

    expect(archive).not.toHaveBeenCalled();
    expect(await bb.storage.kv.list("kept-fork:")).toEqual([
      "kept-fork:thr_cleared",
    ]);
  });

  it("pages past a full page of foreign forks and continues past a 100-fork bulk-restore shift", async () => {
    const now = Date.now();
    const old = now - EMPTY_FORK_MAX_AGE_MS - 60_000;
    const keptPage = Array.from(
      { length: EMPTY_FORK_SWEEP_PAGE_SIZE },
      (_unused, index) =>
        makeThreadResponse({
          id: `thr_kept_${index}`,
          originKind: "fork",
          originPluginId: PLUGIN_ID,
          visibility: "hidden",
          createdAt: old,
        }),
    );
    const ownFork = makeThreadResponse({
      id: "thr_after_shift_empty",
      originKind: "fork",
      originPluginId: PLUGIN_ID,
      visibility: "hidden",
      createdAt: old,
    });
    const timeline = vi.fn(async ({ threadId }: { threadId: string }) =>
      threadId.startsWith("thr_kept_")
        ? timelineResult([turnRow([conversationRow("used", "user")])])
        : timelineResult([]),
    );
    const archive = vi.fn(async (_args: { threadId: string }) => ({
      ok: true,
    }));
    // Offset 0 returns keptPage; a simulated bulk restore shifts keptPage to offset 100
    // and pushes ownFork to offset 200. Cleanup must advance to offset 200 without re-reading keptPage.
    const list = vi.fn(async ({ offset }: { offset?: number }) => {
      if (offset === 0 || offset === EMPTY_FORK_SWEEP_PAGE_SIZE) {
        return keptPage;
      }
      return offset === EMPTY_FORK_SWEEP_PAGE_SIZE * 2 ? [ownFork] : [];
    });
    const { harness } = await loadPlugin({
      list,
      timeline,
      archive,
      queuedMessages: { list: async () => [] },
    });

    await harness.runSchedule("empty-fork-cleanup");

    expect(list.mock.calls.map(([args]) => args.offset)).toEqual([
      0,
      EMPTY_FORK_SWEEP_PAGE_SIZE,
      EMPTY_FORK_SWEEP_PAGE_SIZE * 2,
    ]);
    expect(timeline).toHaveBeenCalledTimes(EMPTY_FORK_SWEEP_PAGE_SIZE + 1);
    expect(archive.mock.calls.map(([args]) => args)).toEqual([
      { threadId: "thr_after_shift_empty" },
    ]);
  });

  it("handles sparse arrays and deeply nested turn rows iteratively", () => {
    const sparse = Array<SideChatTimelineRowLike>(2);
    expect(timelineRowsContainUserMessage(sparse)).toBe(false);
    expect(timelineRowsContainUserMessage([turnRow(sparse)])).toBe(false);

    let node: SideChatTimelineRowLike = conversationRow("deep", "user");
    for (let i = 0; i < 15_000; i += 1) {
      node = turnRow([node]);
    }
    expect(timelineRowsContainUserMessage([node])).toBe(true);
  });
});
