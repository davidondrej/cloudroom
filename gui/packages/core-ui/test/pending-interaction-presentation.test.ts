import { describe, expect, it } from "vitest";
import type {
  PendingInteraction,
  PendingInteractionPayload,
} from "@cloudroom/domain";
import {
  extractErrorMessage,
  formatPendingInteractionSummary,
  formatPendingInteractionUserQuestionOptionLabel,
  toRecord,
} from "../src/index.js";

function createInteraction(
  payload: PendingInteractionPayload,
): PendingInteraction {
  const base = {
    id: "pint_123456789a",
    threadId: "thr_123",
    turnId: "turn_123",
    providerId: "codex",
    providerThreadId: "provider-thread-123",
    providerRequestId: "request-123",
    status: "pending" as const,
    resolution: null,
    statusReason: null,
    createdAt: 1,
    resolvedAt: null,
  };
  switch (payload.kind) {
    case "approval":
      return { ...base, payload };
    case "user_question":
      return { ...base, payload };
    default:
      return { ...base, payload };
  }
}

describe("pending interaction presentation", () => {
  it("formats command approval summaries from the approval reason", () => {
    const interaction = createInteraction({
      kind: "approval",
      subject: {
        kind: "command",
        itemId: "item_123",
        command: "npm publish",
        cwd: "/tmp/project",
        actions: [],
        sessionGrant: null,
      },
      reason: "Needs approval to publish",
      availableDecisions: ["allow_once", "deny"],
    });

    expect(formatPendingInteractionSummary({ interaction })).toBe(
      "Needs approval to publish",
    );
  });

  it("formats permission request summaries from the tool name", () => {
    const interaction = createInteraction({
      kind: "approval",
      subject: {
        kind: "permission_grant",
        itemId: "item_123",
        toolName: "WebFetch",
        permissions: {
          network: { enabled: true },
          fileSystem: {
            read: ["/tmp/a", "/tmp/b"],
            write: [],
          },
        },
      },
      reason: null,
      availableDecisions: ["allow_once", "allow_for_session", "deny"],
    });

    expect(formatPendingInteractionSummary({ interaction })).toBe("WebFetch");
  });

  it("summarizes remaining interaction kinds and approval subject fallbacks", () => {
    expect(
      formatPendingInteractionSummary({
        interaction: createInteraction({
          kind: "user_question",
          questions: [
            {
              id: "q1",
              prompt: "Which branch?",
              multiSelect: false,
              allowFreeText: true,
            },
          ],
        }),
      }),
    ).toBe("Which branch?");

    expect(
      formatPendingInteractionSummary({
        interaction: createInteraction({
          kind: "my-plugin/confirm",
          title: "Confirm deployment",
          data: {},
        }),
      }),
    ).toBe("Confirm deployment");

    expect(
      formatPendingInteractionSummary({
        interaction: createInteraction({
          kind: "approval",
          subject: {
            kind: "command",
            itemId: "item_1",
            command: "git status",
            cwd: null,
            actions: [],
            sessionGrant: null,
          },
          reason: null,
          availableDecisions: ["allow_once", "deny"],
        }),
      }),
    ).toBe("git status");

    expect(
      formatPendingInteractionSummary({
        interaction: createInteraction({
          kind: "approval",
          subject: {
            kind: "file_change",
            itemId: "item_2",
            writeScope: null,
            sessionGrant: null,
          },
          reason: null,
          availableDecisions: ["allow_once", "deny"],
        }),
      }),
    ).toBe("File changes pending approval");

    expect(
      formatPendingInteractionSummary({
        interaction: createInteraction({
          kind: "approval",
          subject: {
            kind: "plan",
            itemId: "item_3",
            plan: "Step 1",
            planFilePath: null,
          },
          reason: null,
          availableDecisions: ["allow_once", "deny"],
        }),
      }),
    ).toBe("Plan ready for review");

    expect(
      formatPendingInteractionSummary({
        interaction: createInteraction({
          kind: "approval",
          subject: {
            kind: "permission_grant",
            itemId: "item_4",
            toolName: null,
            permissions: { network: null, fileSystem: null },
          },
          reason: null,
          availableDecisions: ["allow_once", "deny"],
        }),
      }),
    ).toBe("Permission request");
  });

  it("resolves user question option labels and falls back to raw values", () => {
    const question = {
      id: "q1",
      prompt: "Pick one",
      multiSelect: false,
      allowFreeText: false,
      options: [{ value: "prod", label: "Production" }],
    };
    expect(
      formatPendingInteractionUserQuestionOptionLabel({
        question,
        value: "prod",
      }),
    ).toBe("Production");
    expect(
      formatPendingInteractionUserQuestionOptionLabel({
        question,
        value: "other",
      }),
    ).toBe("other");
  });
});

describe("unknown helpers", () => {
  it("narrows non-array objects with toRecord (including Error instances)", () => {
    const plain = { a: 1 };
    const err = new Error("boom");
    expect(toRecord(plain)).toBe(plain);
    expect(toRecord(err)).toBe(err);
    expect(toRecord(null)).toBeNull();
    expect(toRecord(undefined)).toBeNull();
    expect(toRecord(["a"])).toBeNull();
    expect(toRecord("str")).toBeNull();
  });

  it("extracts normalized error messages with precedence, legacyKeys, cycles, and deep nesting", () => {
    expect(extractErrorMessage("  hello\n\tworld  ")).toBe("hello world");
    expect(extractErrorMessage("   ")).toBeNull();
    expect(extractErrorMessage(new Error("  boom  "))).toBe("boom");
    expect(extractErrorMessage({ message: "   ", detail: "from detail" })).toBe(
      "from detail",
    );
    expect(
      extractErrorMessage(
        { error: "from error", detail: ["  ", { error: "nested" }] },
        { legacyKeys: ["detail", "error"] },
      ),
    ).toBe("nested");
    expect(
      extractErrorMessage({ detail: "ignored" }, { legacyKeys: [] }),
    ).toBeNull();

    const cycle: Record<string, unknown> = {};
    cycle.detail = cycle;
    expect(extractErrorMessage(cycle)).toBeNull();

    let deep: Record<string, unknown> = { message: "bottom" };
    for (let i = 0; i < 5_000; i++) {
      deep = { detail: [deep] };
    }
    expect(extractErrorMessage(deep)).toBe("bottom");
  });
});
