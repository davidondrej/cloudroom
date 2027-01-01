import { threadScope, turnScope } from "@cloudroom/domain";
import { afterEach, describe, expect, it } from "vitest";
import { CloudHostBridge } from "../../src/services/cloudroom/host-bridge.js";
import { setPluginAgentContributions } from "../../src/services/plugins/plugin-agent-contributions.js";
import {
  cloudPluginInstructions,
  dueCustomInstructions,
  markCustomInstructionsLost,
  prepareCustomInstructionInput,
} from "../../src/services/threads/custom-instructions.js";
import { textInput } from "../helpers/prompt-input.js";
import { seedStoredEvent, seedThread, seedThreadFixture } from "../helpers/seed.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";

const REMOVED = /^None now\./u;

/** A thread whose user has `text` as custom instructions; `set` changes them. */
function setup(harness: TestAppHarness, text: string) {
  const { thread } = seedThreadFixture(harness);
  let current = text;
  setPluginAgentContributions({
    listInstructionContributions: () => [
      { pluginId: "custom-instructions", provider: () => current },
    ],
  } as never);
  const context = { threadId: thread.id, projectId: thread.projectId };
  return {
    thread,
    due: (fresh = false) => dueCustomInstructions(harness.deps.db, context, fresh),
    lost: () => markCustomInstructionsLost(harness.deps.db, thread.id),
    set: (next: string) => void (current = next),
  };
}

describe("custom instructions go out once per thread", () => {
  afterEach(() => setPluginAgentContributions(undefined));

  it("keeps slash arguments intact and sends instructions with the next Local or Cloud message", () =>
    withTestHarness(async (harness) => {
      const { thread } = setup(harness, "Be concise.");
      const context = { threadId: thread.id, projectId: thread.projectId };
      const host = new CloudHostBridge(harness.deps);
      const cloud = seedThread(harness.deps, { projectId: thread.projectId });
      const localInput = (text: string) => prepareCustomInstructionInput(harness.db, context, { input: textInput(text) }).input;
      const snapshot = (text: string) => host.snapshotInstructions(harness.db, cloud, "prompt", { text });

      for (const text of ["/goal clear", "/my-command arg", "/plugin:review"]) {
        expect(localInput(text)).toEqual(textInput(text));
        expect(snapshot(text)).toEqual({ text, customInstructions: "" });
      }
      const path = "/Users/me/file.ts is broken";
      expect(localInput(path).at(-1)).toMatchObject({ text: expect.stringContaining("Be concise.") });
      expect(snapshot(path)).toEqual({ text: path, customInstructions: "Be concise." });
    }));

  it("sends them on the first message, after a change, and every 20 messages", () =>
    withTestHarness(async (harness) => {
      const { due, set } = setup(harness, "Be concise.");
      expect(due()).toBe("Be concise.");
      expect(due()).toBe("");
      set("Be very concise.");
      expect(due()).toBe("Be very concise.");
      const next = Array.from({ length: 20 }, () => due());
      expect(next.filter(Boolean)).toEqual(["Be very concise."]);
      expect(next[19]).toBe("Be very concise.");
    }));

  it("sends them again after a compaction, however the harness reports it", () =>
    withTestHarness(async (harness) => {
      const { thread, due } = setup(harness, "Be concise.");
      due();
      seedStoredEvent(harness.deps, { threadId: thread.id, sequence: 1, scope: threadScope(), type: "thread/compacted", data: {} });
      expect(due()).toBe("Be concise.");
      expect(due()).toBe("");
      // Codex reports a compaction as a finished item.
      seedStoredEvent(harness.deps, { threadId: thread.id, sequence: 2, scope: turnScope("turn_1"), type: "item/completed", itemKind: "contextCompaction", data: {} });
      expect(due()).toBe("Be concise.");
      expect(due()).toBe("");
    }));

  it("sends them again when the copy may be lost, and for a new session", () =>
    withTestHarness(async (harness) => {
      const { due, lost } = setup(harness, "Be concise.");
      due();
      lost();
      expect(due()).toBe("Be concise.");
      expect(due()).toBe("");
      expect(due(true)).toBe("Be concise.");
    }));

  it("tells a thread once that they were removed, and again if that may be lost", () =>
    withTestHarness(async (harness) => {
      const { due, lost, set } = setup(harness, "Be concise.");
      due();
      set("");
      expect(due()).toMatch(REMOVED);
      expect(Array.from({ length: 25 }, () => due()).filter(Boolean)).toEqual([]);
      lost();
      expect(due()).toMatch(REMOVED);
      expect(due(true)).toMatch(REMOVED);
    }));

  it("sends nothing to a thread that never had any", () =>
    withTestHarness(async (harness) => {
      const { due, lost } = setup(harness, "");
      lost();
      expect(due()).toBe("");
      expect(due(true)).toBe("");
    }));
});

// #5018: Core and the website end the Director's role at a blank line before these, so a role's own such line gets a space.
it("writes no line in a Director's role where Core or the website would end it, and leaves other plugins alone", () =>
  withTestHarness(async (harness) => {
    const { thread } = seedThreadFixture(harness);
    const plugin = "The following instructions come from the Cloudroom plugin";
    const role = `\n## Limited access\nA.\n\n## Warm start\nB.\n\n${plugin} "x":\nC.\n\nThis project has no supported Git remote.\n\n## Warm started\n\n## Limited access`;
    setPluginAgentContributions({
      listInstructionContributions: () =>
        ["director", "organization"].map((pluginId) => ({
          pluginId,
          provider: () => role,
        })),
    } as never);
    try {
      expect(
        cloudPluginInstructions(
          harness.deps.db,
          { threadId: thread.id, projectId: thread.projectId },
          { organization: "include" },
        ),
      ).toBe(
        `${plugin} "director":\n \n## Limited access\nA.\n \n## Warm start\nB.\n \n${plugin} "x":\nC.\n \nThis project has no supported Git remote.\n\n## Warm started\n \n## Limited access\n\n${plugin} "organization":\n${role}`,
      );
    } finally {
      setPluginAgentContributions(undefined);
    }
  }));
