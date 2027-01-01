import {
  createFakePluginHost,
  makeThreadResponse,
} from "@cloudroom/plugin-sdk/testing";
import { describe, expect, it, vi } from "vitest";
import type { Interaction, Thread } from "./rules.js";
import { createPushNotificationsPlugin } from "./server.js";

const COALESCE_MS = 10;

function question(threadId: string, prompt: string): Interaction {
  return {
    id: `interaction-${threadId}`,
    threadId,
    status: "pending",
    statusReason: null,
    createdAt: 1,
    expiresAt: null,
    resolvedAt: null,
    turnId: `turn-${threadId}`,
    providerId: "codex",
    providerThreadId: `provider-${threadId}`,
    providerRequestId: `request-${threadId}`,
    origin: {
      kind: "provider",
      providerId: "codex",
      providerThreadId: `provider-${threadId}`,
      providerRequestId: `request-${threadId}`,
    },
    payload: {
      kind: "user_question",
      questions: [
        { id: "question-1", prompt, multiSelect: false, allowFreeText: true },
      ],
    },
    resolution: null,
  };
}

const LOOP = "0123456789ab4cde8f0123456789abcd";
// Each thread's run reports needs-you, unless a test swaps the lookup.
const needsYou = async (threads: string[]) => ({
  reports: threads.map((thread_id) => ({ request: `auto_${LOOP}_${thread_id.replace(/\D/g, "")}`, thread_id, outcome: "needs_you", reason: "Pick a base branch\nmore" })),
});

async function setup() {
  let lookup: (threads: string[]) => Promise<unknown> = needsYou;
  const threads = new Map<string, Thread>();
  const interactions = new Map<string, Interaction[]>();
  const phone: unknown[] = [];
  const account = { phones: 0 };
  const fake = createFakePluginHost({
    pluginId: "push-notifications",
    sdk: {
      cloudroom: {
        phonePush: async (input: unknown) => {
          phone.push(input);
          return { sent: 1, phones: account.phones };
        },
        automations: (input: { threads?: string[] }) => lookup(input.threads ?? []),
      } as never,
      threads: {
        get: async ({ threadId }) => {
          const thread = threads.get(threadId);
          if (!thread) throw new Error("Thread not found");
          return thread;
        },
        interactions: {
          list: async ({ threadId }) => interactions.get(threadId) ?? [],
        },
      },
    },
  });
  await createPushNotificationsPlugin({ coalesceMs: COALESCE_MS })(fake.bb);
  const service = fake.harness.behavior.runService("notifier");
  const { behavior } = fake.harness;
  return {
    behavior,
    interactions,
    phone,
    account,
    lookup: (next: typeof lookup) => (lookup = next),
    loopRun: (overrides: Partial<Thread> = {}) => ({ executionTarget: "cloud" as const, titleFallback: "Loop run", title: "Nightly sweep · repo", latestAttentionAt: 0, lastReadAt: 1, ...overrides }),
    signals: fake.harness.realtimeSignals,
    setThread(overrides: Partial<Thread> = {}) {
      const thread = makeThreadResponse({
        id: `thread-${threads.size + 1}`,
        status: "idle",
        title: "Fix the flaky test",
        latestAttentionAt: Date.now() + 60_000,
        ...overrides,
      });
      threads.set(thread.id, thread);
      return thread;
    },
    idle: (thread: Thread, text = "Done", notify?: false) =>
      behavior.emitThreadEvent("thread.idle", {
        thread,
        lastAssistantText: text,
        ...(notify === false ? { notify } : {}),
      }),
    settle: () =>
      new Promise((resolve) => setTimeout(resolve, COALESCE_MS * 4)),
    async cleanup() {
      service.controller.abort();
      await service.done;
      await fake.harness.lifecycle.dispose();
    },
  };
}

describe("push-notifications server", () => {
  it("sends one notification per thread and prefers an open question", async () => {
    const host = await setup();
    try {
      const thread = host.setThread({ status: "active", title: "Release" });
      const open = question(thread.id, "Ship to staging or production?");
      host.interactions.set(thread.id, [open]);
      await host.idle({ ...thread, status: "idle" });
      await host.behavior.emitThreadEvent("interaction.pending", {
        thread,
        interaction: open,
      });

      const answered = host.setThread();
      const closed = question(answered.id, "Continue?");
      await host.behavior.emitThreadEvent("interaction.pending", {
        thread: answered,
        interaction: closed,
      });
      await host.idle(host.setThread({ parentThreadId: "parent-1" }));
      await host.settle();

      expect(host.signals).toEqual([
        {
          channel: "notification",
          payload: {
            id: expect.any(String),
            title: "Release",
            body: "Ship to staging or production?",
            kind: "question",
            threadId: thread.id,
            channels: ["web", "desktop"],
          },
        },
      ]);
    } finally {
      await host.cleanup();
    }
  });

  it("sends Local threads to phones only when the account has one, text only when allowed", async () => {
    const host = await setup();
    try {
      await host.idle(host.setThread({ executionTarget: "cloud" }));
      const local = host.setThread({ title: "Refactor" });
      // No phone: only the question, with no thread data, and not again for a while.
      await host.idle(local, "First");
      await host.settle();
      await host.idle(local, "Second");
      await host.settle();
      // A phone turned push on: the Mac asks again at once.
      host.account.phones = 1;
      await host.behavior.callRpc("notifications.phonesChanged", {});
      await host.idle(local, "All green");
      await host.settle();
      await host.behavior.setSettings({
        phoneText: true,
        webEnabled: false,
        desktopEnabled: false,
      });
      await host.idle(local, "Still green");
      await host.settle();
      expect(host.phone).toEqual([
        { action: "phones" },
        { action: "phones" },
        {
          request_id: expect.stringMatching(/^local_[a-f0-9]{32}$/),
          thread: local.id,
          kind: "finished",
        },
        {
          request_id: expect.any(String),
          thread: local.id,
          kind: "finished",
          title: "Refactor",
          text: "Still green",
        },
      ]);
    } finally {
      await host.cleanup();
    }
  });

  it("alerts once per Cloud loop run this computer handles, managed runs too, after it is published (#704)", async () => {
    const host = await setup();
    try {
      const run = host.setThread(host.loopRun());
      await host.idle(run, "Done", false);
      await host.settle(); // another computer sent this turn: quiet
      expect(host.signals).toEqual([]);
      host.setThread({ ...run, status: "active" });
      await host.idle(run);
      await host.settle(); // resumed before the flush: quiet, and not recorded
      host.setThread({ ...run, status: "idle" });
      await host.idle(run);
      await host.settle();
      await host.idle(run);
      await host.settle(); // already alerted
      const managed = host.setThread(host.loopRun({ parentThreadId: "manager-1" }));
      await host.idle(managed);
      await host.settle();
      expect(host.signals.map((signal) => signal.payload)).toEqual([
        expect.objectContaining({ body: "Loop Nightly sweep needs you: Pick a base branch", threadId: run.id }),
        expect.objectContaining({ body: "Loop Nightly sweep needs you: Pick a base branch", threadId: managed.id }),
      ]);
    } finally {
      await host.cleanup();
    }
  });

  it("keeps the usual alert and its timing when the loop report is slow, and a managed run quiet (#704)", async () => {
    const host = await setup();
    try {
      host.lookup(() => new Promise(() => {}));
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const unread = { latestAttentionAt: Date.now() + 60_000, lastReadAt: null };
      await host.idle(host.setThread(unread), "Plain turn");
      await host.idle(host.setThread(host.loopRun(unread)), "Opened a PR");
      await host.idle(host.setThread(host.loopRun({ ...unread, parentThreadId: "manager-1" })), "Managed");
      const bodies = () => host.signals.map((signal) => (signal.payload as { body: string }).body);
      await vi.advanceTimersByTimeAsync(COALESCE_MS - 1);
      expect(bodies()).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(bodies()).toEqual(["Plain turn", "Opened a PR"]); // both at the usual time
      await vi.advanceTimersByTimeAsync(COALESCE_MS * 4);
      expect(bodies()).toEqual(["Plain turn", "Opened a PR"]);
    } finally {
      vi.useRealTimers();
      await host.cleanup();
    }
  });

  it("follows the web and desktop switches", async () => {
    const host = await setup();
    try {
      const thread = host.setThread();
      await host.behavior.setSettings({ webEnabled: false });
      await host.idle(thread);
      await host.settle();
      expect(host.signals.at(-1)?.payload).toMatchObject({
        channels: ["desktop"],
      });
      await host.behavior.setSettings({ desktopEnabled: false });
      await host.idle(thread);
      await host.settle();
      expect(host.signals).toHaveLength(1);
      expect(await host.behavior.runCli(["status", "--json"])).toMatchObject({
        exitCode: 0,
        stdout: JSON.stringify({ webEnabled: false, desktopEnabled: false }),
      });
    } finally {
      await host.cleanup();
    }
  });

  it("routes CLI and RPC tests only to the selected enabled channel", async () => {
    const host = await setup();
    try {
      expect(await host.behavior.runCli(["test", "web"])).toMatchObject({
        exitCode: 0,
      });
      expect(host.signals.at(-1)?.payload).toMatchObject({
        channels: ["web"],
        threadId: null,
      });
      await host.behavior.callRpc("notifications.test", { channel: "desktop" });
      expect(host.signals.at(-1)?.payload).toMatchObject({
        channels: ["desktop"],
      });
      await host.behavior.setSettings({ desktopEnabled: false });
      expect(await host.behavior.runCli(["test", "desktop"])).toMatchObject({
        exitCode: 1,
      });
      await expect(
        host.behavior.callRpc("notifications.test", { channel: "desktop" }),
      ).rejects.toThrow("disabled");
      await expect(
        host.behavior.callRpc("notifications.test", { channel: "ios" }),
      ).rejects.toMatchObject({ code: "invalid_input" });
      expect(await host.behavior.runCli(["add"])).toMatchObject({
        exitCode: 1,
      });
      expect(host.signals).toHaveLength(2);
    } finally {
      await host.cleanup();
    }
  });
});
