import { describe, expect, it } from "vitest";
import { experimental_createDeltaAssembler as createDeltaAssembler } from "@cloudroom/plugin-sdk/provider-bridge/testing";
import { createCodexEventTranslator } from "./translator.js";

function createHarness() {
  const translator = createCodexEventTranslator({
    additionalWorkspaceWriteRoots: [],
  });
  const assembler = createDeltaAssembler({
    providerId: "codex",
    entropyPrefix: "hooks",
    textDeltaFlushMs: 0,
  });
  return (method: string, params: Record<string, unknown>) =>
    assembler.assemble({
      threadId: "thread-test",
      deltas: translator.translateEvent({ jsonrpc: "2.0", method, params }),
    });
}

describe("Codex lifecycle notification diagnostics", () => {
  it.each(["hook/started", "hook/completed"])(
    "suppresses routine %s notifications",
    (method) => {
      const translate = createHarness();
      const events = translate(method, {
        threadId: "thread-test",
        turnId: null,
        run: {
          id: "hook-test",
          eventName: "sessionStart",
          handlerType: "command",
          executionMode: "sync",
          scope: "thread",
          sourcePath: "/tmp/hooks.json",
          source: "user",
          displayOrder: 0,
          status: method === "hook/started" ? "running" : "completed",
          statusMessage: null,
          startedAt: 1,
          completedAt: method === "hook/completed" ? 2 : null,
          durationMs: method === "hook/completed" ? 1 : null,
          entries: [],
        },
      });
      expect(events).toEqual([]);
    },
  );

  it.each(["thread-test", null])(
    "normalizes a warning with threadId %s exactly once",
    (threadId) => {
      const translate = createHarness();
      const events = translate("warning", {
        threadId,
        message: "Provider context budget notice",
      });
      expect(events).toEqual([
        expect.objectContaining({
          type: "provider/warning",
          category: "general",
          summary: "Provider context budget notice",
        }),
      ]);
    },
  );

  it.each([
    ["sessionFlags", "<session-flags>", "Cloudroom Command Guard"],
    ["user", String.raw`Users\me\.codex`, "preToolUse hook in config.toml"],
  ])("identifies the %s hook that timed out", (source, folder, label) => {
    const events = createHarness()("hook/completed", {
      run: {
        eventName: "preToolUse",
        source,
        sourcePath: `C:\\${folder}\\config.toml`,
        status: "failed",
        entries: [{ kind: "error", text: "hook timed out after 30s" }],
      },
    });
    expect(events).toMatchObject([
      {
        type: "provider/warning",
        summary: `${label} failed: hook timed out after 30s`,
      },
    ]);
  });

  it.each([
    ["failed", "error", "thread"],
    ["blocked", "feedback", "turn"],
    ["stopped", "stop", "thread"],
  ])(
    "shows a %s hook as one warning with its raw notification",
    (status, kind, scope) => {
      const translate = createHarness();
      translate("turn/started", {
        threadId: "thread-test",
        turn: { id: "turn-1", items: [], status: "inProgress", error: null },
      });
      const run = {
        status,
        eventName: "preToolUse",
        sourcePath: "/tmp/hooks.json",
        statusMessage: "Checking lint",
        entries: [
          { kind: "context", text: "Remember the lint rules" },
          { kind, text: "lint-guard: not found\nstack" },
        ],
      };
      const timing = { id: "r1", startedAt: 1, completedAt: 2, durationMs: 1 };
      const [event] = translate("hook/completed", {
        turnId: "turn-1",
        run: { ...run, ...timing },
      });
      expect(event).toMatchObject({
        type: "provider/warning",
        scope: { kind: scope },
        summary: `preToolUse hook in hooks.json ${status}: lint-guard: not found`,
      });
      expect(
        JSON.parse(event?.type === "provider/warning" ? event.details! : ""),
      ).toEqual({
        method: "hook/completed",
        params: { turnId: "turn-1", run },
      });
    },
  );

  it.each([
    ["account/updated", { authMode: "chatgpt", planType: "pro" }],
    ["item/reasoning/summaryPartAdded", { itemId: "i1", summaryIndex: 1 }],
    ["thread/readState/changed", { readState: { firstUnread: null } }],
  ])("suppresses routine %s notifications", (method, params) => {
    expect(
      createHarness()(method, { threadId: "thread-test", ...params }),
    ).toEqual([]);
  });

  it("preserves unknown notifications as diagnostics", () => {
    const translate = createHarness();
    expect(translate("future/notification", { value: 1 })).toEqual([
      expect.objectContaining({
        type: "provider/unhandled",
        rawType: "future/notification",
      }),
    ]);
  });

  it("preserves malformed warnings as diagnostics", () => {
    const translate = createHarness();
    expect(translate("warning", { threadId: null, message: 42 })).toEqual([
      expect.objectContaining({
        type: "provider/unhandled",
        rawType: "warning",
      }),
    ]);
  });
});
