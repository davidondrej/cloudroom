import type { SystemExecutionOptionsResponse } from "@cloudroom/server-contract";
import { describe, expect, it, vi } from "vitest";
import { appQueryClient } from "@/lib/net/app-query";
import { cloudApi } from "./cloud-api";
import { CloudInteractions } from "./cloud-interactions";
import { withCloud } from "./cloud-picker";
import { defuseInstructions } from "@cloudroom/domain";
import {
  CloudThreadEvents,
  cloudPromptHistory,
  promptText,
  type CloudRecord,
} from "./cloud-timeline";

type Input = Omit<CloudRecord, "sequence" | "timestamp_ms">;

// The phone (Mac off) builds the desktop's chat items from the records the website passes on: receipts, states, text
// deltas, item records, and Codex's native frames. Desktop: gui/apps/server/test/services/cloudroom-items.test.ts.
function shown(records: Input[]) {
  const feed = new CloudThreadEvents("thr_test");
  const all: Input[] = [
    { kind: "receipt", data: { request_id: "t1", command: "prompt", state: "accepted", input: { text: "check" } } },
    { kind: "state", data: { state: "starting_turn", request_id: "t1" } },
    ...records,
  ];
  feed.add(all.map((record, index) => ({ ...record, sequence: index + 1, timestamp_ms: 1700000000000 + index })));
  return feed.events.flatMap(({ event }) => {
    if (event.type !== "item/started" && event.type !== "item/completed") return [];
    const item = event.item as { type: string; id: string; status?: string; tool?: string; text?: string };
    return [[event.type, item.type, item.id, item.status ?? item.text ?? "", item.tool ?? ""].join(" ").trim()];
  });
}

describe("Cloud thread items on the phone", () => {
  it("shows an ACP agent's replies, reasoning, and tool calls", () => {
    const base = { harness: "cursor", request_id: "t1" };
    const tool = { toolCallId: "tool", title: "Run pwd", kind: "execute", rawInput: { command: "pwd" } };
    expect(shown([
      { kind: "item_completed", data: { ...base, item_id: "think", item_type: "reasoning", text: "Plan" } },
      { kind: "item_started", data: { ...base, item_id: "msg", item_type: "agentMessage" } },
      { kind: "text_delta", data: { ...base, item_id: "msg", delta: "Hello" } },
      { kind: "item_completed", data: { ...base, item_id: "msg", item_type: "agentMessage", text: "Hello" } },
      { kind: "item_started", data: { ...base, item_id: "tool", tool: { ...tool, status: "pending" } } },
      { kind: "item_completed", data: { ...base, item_id: "tool", tool: { ...tool, status: "completed", rawOutput: { output: "/code" } } } },
    ])).toEqual([
      "item/completed reasoning t1:think",
      "item/started agentMessage t1:msg",
      "item/completed agentMessage t1:msg Hello",
      "item/started toolCall t1:tool pending Run pwd",
      "item/completed toolCall t1:tool completed Run pwd",
    ]);
  });

  it("shows Claude Code tool calls, and hides its server-side tool blocks like the desktop", () => {
    const base = { harness: "claude-code", request_id: "t1" };
    expect(shown([
      { kind: "item_started", data: { ...base, item_id: "tool", item_type: "tool_use", tool_name: "Bash", input: { command: "pwd" } } },
      { kind: "item_completed", data: { ...base, item_id: "tool", item_type: "tool_use", tool_name: "Bash", result: "/code", is_error: false } },
      { kind: "item_started", data: { ...base, item_id: "search", item_type: "server_tool_use", tool_name: "web_search" } },
      { kind: "item_completed", data: { ...base, item_id: "bad", item_type: "tool_use", is_error: true } },
    ])).toEqual([
      "item/started commandExecution t1:tool pending",
      "item/completed toolCall t1:tool completed Bash",
      "item/completed toolCall t1:bad failed Claude tool",
    ]);
  });

  it("shows Codex items from its native frames", () => {
    const frame = (method: string, params: object): Input => ({ kind: "item_completed", data: {}, native: { method, params } });
    expect(shown([
      frame("item/completed", { item: { type: "userMessage", id: "user", content: [] } }),
      frame("item/completed", { item: { type: "commandExecution", id: "cmd", command: "pwd", cwd: "/code", status: "completed", exitCode: null, commandActions: [] } }),
      frame("item/completed", { item: { type: "fileChange", id: "edit", status: "declined", changes: [{ path: "a.ts", kind: { type: "update" }, diff: "" }] } }),
      frame("item/started", { item: { type: "somethingNew", id: "odd" } }),
      frame("item/completed", { item: { type: "subAgentActivity", id: "child", agentThreadId: "child-thread" } }),
    ])).toEqual([
      "item/completed commandExecution t1:cmd completed",
      "item/completed fileChange t1:edit failed",
      "item/started toolCall t1:odd pending somethingNew",
    ]);
  });

  it("groups Pi's streamed text into one reply until a tool starts", () => {
    const base = { harness: "pi", request_id: "t1" };
    expect(shown([
      { kind: "text_delta", data: { ...base, delta: "Hel" } },
      { kind: "text_delta", data: { ...base, delta: "lo" } },
      { kind: "item_started", data: { ...base, item_id: "tool", tool_name: "bash" } },
    ])).toEqual([
      "item/started agentMessage t1:pi:3",
      "item/completed agentMessage t1:pi:3 Hello",
      "item/started toolCall t1:tool pending bash",
    ]);
  });

  it("shows an agent's computer switch as the desktop does", () => {
    const feed = new CloudThreadEvents("thr_test");
    feed.add([{ kind: "computer_switched", data: { text: "Switched to Windows PC" }, sequence: 1, timestamp_ms: 1 }]);
    expect(feed.events.map(({ event }) => event)).toMatchObject([{ type: "system/operation", operation: "computer_switched", message: "Switched to Windows PC" }]);
  });

  it("hides Cloudroom's own note after a first message, never an agent's words behind its heading", () => {
    const note = "[Cloud fork]\nThis conversation was forked.";
    expect(promptText({ text: `Fix it\n\n${note}` })).toBe("Fix it");
    expect(promptText({ text: defuseInstructions(`Done.\n\n${note}`) })).toBe(`Done.\n\n${note.replace("Cloud fork", "Cloud-fork")}`);
  });

  it("builds newest-first prompt history from cloud events and queued prompts", () => {
    const feed = new CloudThreadEvents("thr_test");
    const records: Input[] = [
      {
        kind: "receipt",
        data: {
          request_id: "t1",
          command: "prompt",
          state: "accepted",
          input: {
            text: "First prompt\n<cloudroom_custom_instructions>secret</cloudroom_custom_instructions>",
          },
        },
      },
      { kind: "state", data: { state: "starting_turn", request_id: "t1" } },
      {
        kind: "receipt",
        data: {
          request_id: "t2",
          command: "prompt",
          state: "accepted",
          input: { text: "Second prompt" },
        },
      },
      { kind: "state", data: { state: "starting_turn", request_id: "t2" } },
      {
        kind: "receipt",
        data: {
          request_id: "t_handoff",
          command: "prompt",
          state: "accepted",
          input: { text: "Hidden handoff", teleport_handoff: true },
        },
      },
      {
        kind: "state",
        data: { state: "starting_turn", request_id: "t_handoff" },
      },
    ];
    feed.add(
      records.map((record, index) => ({
        ...record,
        sequence: index + 1,
        timestamp_ms: 1_700_000_000_000 + index * 1000,
      })),
    );

    const history = cloudPromptHistory(
      feed,
      [
        {
          id: "q_dup",
          createdAt: 1_700_000_004_000,
          content: [{ type: "text", text: "Second prompt", mentions: [] }],
        },
        {
          id: "q_new",
          createdAt: 1_700_000_010_000,
          content: [{ type: "text", text: "Queued prompt", mentions: [] }],
        },
      ],
      10,
    );

    expect(history.map((entry) => entry.input)).toEqual([
      [{ type: "text", text: "Queued prompt", mentions: [] }],
      [{ type: "text", text: "Second prompt", mentions: [] }],
      [{ type: "text", text: "First prompt", mentions: [] }],
    ]);
  });

  it("sends the displayed GPU volume price on phone approval and keeps failed cards open", async () => {
    const id = "11111111-1111-4111-8111-111111111111", volume = { name: "models", credits_per_gb_month: 80 };
    const cards = new CloudInteractions(() => {});
    const gpu = vi.spyOn(cloudApi, "gpu").mockResolvedValueOnce({
      approval: { id, title: "GPU", payload: { max_credits: 500, volume } },
    }).mockRejectedValueOnce(new Error("Retry")).mockResolvedValue({});
    try {
      cards.follow("thr_cloud", [{ sequence: 1, timestamp_ms: Date.now(), kind: "gpu_request", data: { id } }]);
      await vi.waitFor(() => expect(cards.hasPending("thr_cloud")).toBe(true));
      const approve = () => cards.respond("thr_cloud", cards.list("thr_cloud")[0]!.id, { approve: true, volume });
      await expect(approve()).rejects.toThrow("Retry");
      await approve();
      expect(gpu).toHaveBeenLastCalledWith({ decide: { id, approve: true, max_credits: 500, volume } });
      expect(cards.hasPending("thr_cloud")).toBe(false);
    } finally {
      gpu.mockRestore();
    }
  });

  it("tracks access_unlock_request cards in Mac-off mode and answers through cloudApi", async () => {
    const changes: string[] = [];
    const interactions = new CloudInteractions((id) => changes.push(id));
    const spy = vi.spyOn(cloudApi, "answerAccessUnlock").mockResolvedValue();
    try {
      interactions.follow("thr_loop", [{
        sequence: 1,
        kind: "access_unlock_request",
        timestamp_ms: Date.now(),
        data: { id: "unlock-1", state: "open", action: "read another thread", detail: "thr_other" },
      }]);
      const [card] = interactions.list("thr_loop");
      expect(card?.origin).toEqual({ kind: "plugin", pluginId: "connect", rendererId: "access-unlock" });
      await interactions.respond("thr_loop", card!.id, { allowed: true });
      expect(spy).toHaveBeenCalledWith("thr_loop", { request_id: "unlock-1", allowed: true });
      expect(interactions.list("thr_loop")).toEqual([]);
      // Closing or sleeping dismisses open unlock cards.
      interactions.follow("thr_loop", [{
        sequence: 2,
        kind: "access_unlock_request",
        timestamp_ms: Date.now(),
        data: { id: "unlock-2", state: "open", action: "list your projects", detail: null },
      }]);
      expect(interactions.list("thr_loop")).toHaveLength(1);
      interactions.clearSecrets("thr_loop");
      expect(interactions.list("thr_loop")).toEqual([]);
      expect(changes.length).toBeGreaterThanOrEqual(3);
    } finally {
      spy.mockRestore();
    }
  });
});

// Mac off with no saved list: Opus 5.6 comes first, and Opus 5.5 (1M) stays preselected as on main (#5222).
it.each([
  ["nothing is awake", {}],
  [
    "Cloud lists its own models",
    {
      "claude-code": [{ model: "claude-opus-5-6", reasoning_levels: ["high"] }],
    },
  ],
])("keeps the built-in Claude Code default when %s", async (_case, catalog) => {
  const models = vi.spyOn(cloudApi, "models").mockResolvedValue(catalog);
  const connection = vi
    .spyOn(appQueryClient, "ensureQueryData")
    .mockRejectedValue(new Error("offline"));
  try {
    const computer = {
      providers: [],
      models: [],
      selectedOnlyModels: [],
      modelLoadError: null,
    } as unknown as SystemExecutionOptionsResponse;
    const offered = (await withCloud(computer, "claude-code")).models;
    expect(offered[0]?.model).toBe("claude-opus-5-6");
    expect(
      offered.filter((model) => model.isDefault).map((model) => model.model),
    ).toEqual(["claude-opus-5-5[1m]"]);
  } finally {
    models.mockRestore();
    connection.mockRestore();
  }
});

it("adds newer built-in Claude Code versions to an older list above their family, keeping its default (#5222)", async () => {
  const models = vi.spyOn(cloudApi, "models").mockResolvedValue({});
  const connection = vi
    .spyOn(appQueryClient, "ensureQueryData")
    .mockRejectedValue(new Error("offline"));
  try {
    const row = (model: string, isDefault = false) => ({ id: model, model, isDefault });
    const computer = {
      providers: [],
      models: [
        row("claude-opus-5-5[1m]", true),
        row("claude-fable-5-2"),
        row("claude-sonnet-5"),
        row("opus"),
      ],
      selectedOnlyModels: [],
      modelLoadError: null,
    } as unknown as SystemExecutionOptionsResponse;
    const offered = (await withCloud(computer, "claude-code")).models;
    expect(
      offered.map(({ model, isDefault }) => (isDefault ? `${model}*` : model)),
    ).toEqual([
      "claude-opus-5-6",
      "claude-opus-5-5[1m]*",
      "claude-fable-5-2",
      "claude-sonnet-5-6",
      "claude-sonnet-5",
      "opus",
    ]);
  } finally {
    models.mockRestore();
    connection.mockRestore();
  }
});
