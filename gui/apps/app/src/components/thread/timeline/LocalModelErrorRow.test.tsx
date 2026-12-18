// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { buildThreadTimelineFromEvents } from "@cloudroom/thread-view";
import type { ThreadEvent } from "@cloudroom/domain";
import { afterEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  thread: {
    providerId: "pi",
    model: "llamacpp/qwen3-32b",
    executionTarget: "local" as "local" | "cloud",
  },
  updateMutate: vi.fn(),
  checkUncensoredGate: vi.fn(),
}));

const agentStub = (providerId: string, name: string) => ({
  providerId,
  name,
  icon: () => null,
  tint: undefined,
  model: `${providerId}/default`,
  modelLabel: name,
  reasoningLevel: "high" as const,
  reasoningLabel: "High",
  resetsAt: null,
  models: [],
});

vi.mock("./plan-limit-agents", () => ({
  usePlanLimitAgents: () => ({
    thread: h.thread,
    cloudroomAgent: agentStub("cloudroom-agent", "Cloudroom Agent"),
    uncensoredAgent: agentStub("uncensored", "Uncensored"),
    primary: null,
    agents: [agentStub("claude-code", "Claude Code")],
    environmentId: null,
  }),
}));
vi.mock("@/hooks/mutations/thread-state-mutations", () => ({
  useUpdateThread: () => ({ mutate: h.updateMutate, isPending: false }),
}));
vi.mock("@/components/pickers/UncensoredGateDialog", () => ({
  checkUncensoredGate: () => h.checkUncensoredGate(),
  UncensoredGateDialog: () => null,
}));
vi.mock("./PlanLimitRow", () => ({
  ContinuePicker: ({
    disabled,
    label,
  }: {
    disabled?: boolean;
    label?: string;
  }) => (
    <button type="button" disabled={disabled}>
      {label}
    </button>
  ),
}));

import {
  LocalModelErrorRow,
  findLatestLocalModelErrorRowId,
  isLocalModelLoadErrorRow,
} from "./LocalModelErrorRow";

afterEach(() => {
  cleanup();
  h.thread = {
    providerId: "pi",
    model: "llamacpp/qwen3-32b",
    executionTarget: "local",
  };
  h.updateMutate.mockReset();
  h.checkUncensoredGate.mockReset();
});

function timelineFor(events: ThreadEvent[]) {
  const all: ThreadEvent[] = [
    {
      type: "turn/started",
      threadId: "thr_1",
      providerThreadId: "p1",
      scope: { kind: "turn", turnId: "turn_1" },
    },
    ...events,
    {
      type: "turn/completed",
      threadId: "thr_1",
      providerThreadId: "p1",
      scope: { kind: "turn", turnId: "turn_1" },
      status: "failed",
    },
  ];
  return buildThreadTimelineFromEvents({
    acceptedClientRequestContext: {
      acceptedClientRequestEvents: [],
      rejectedClientRequestEvents: [],
    },
    contextWindowEvents: [],
    events: all.map((event, index) => ({
      event,
      meta: { id: `evt_${index + 1}`, seq: index + 1, createdAt: 1_000 + index * 10 },
    })),
    options: {
      completedTurnDisplay: "flat",
      includeDiagnosticOperations: false,
      includeNestedRows: true,
      isLatestPage: true,
      threadStatus: "error",
      threadName: "Test",
      turnMessageDetail: "full",
      workspaceRoot: null,
    },
  }).rows;
}

it("matches real thread-view local output-limit and compaction errors even before trailing compaction", () => {
  const localThinkingRows = timelineFor([
    {
      type: "provider/error",
      threadId: "thr_1",
      providerThreadId: "p1",
      scope: { kind: "turn", turnId: "turn_1" },
      message: "Thinking used the full output limit",
      detail:
        "The local model spent its entire output budget thinking before answering. Try a simpler prompt or switch models.",
      errorInfo: {
        category: "max-output-tokens",
        providerCode: null,
        httpStatusCode: null,
      },
    },
    {
      type: "item/started",
      threadId: "thr_1",
      providerThreadId: "p1",
      scope: { kind: "turn", turnId: "turn_1" },
      item: { type: "contextCompaction", id: "cmp_1" },
    },
  ]);
  expect(findLatestLocalModelErrorRowId(localThinkingRows, false)).not.toBeNull();

  const cloudOutputLimitRows = timelineFor([
    {
      type: "provider/error",
      threadId: "thr_1",
      providerThreadId: "p1",
      scope: { kind: "turn", turnId: "turn_1" },
      message: "Output limit reached",
      detail:
        'The model hit its output token limit before it finished. Send "continue" to resume.',
      errorInfo: {
        category: "max-output-tokens",
        providerCode: null,
        httpStatusCode: null,
      },
    },
  ]);
  expect(findLatestLocalModelErrorRowId(cloudOutputLimitRows, false)).toBeNull();

  const compactionFailRows = timelineFor([
    {
      type: "provider/error",
      threadId: "thr_1",
      providerThreadId: "p1",
      scope: { kind: "turn", turnId: "turn_1" },
      message: "Context compaction failed",
      detail: "Context compaction failed: 400 context size exceeded",
    },
  ]);
  expect(findLatestLocalModelErrorRowId(compactionFailRows, false)).not.toBeNull();
  expect(
    isLocalModelLoadErrorRow({
      title: "Provider output token limit reached",
      detail:
        'The local model hit its output token limit before it finished. Send "continue" to resume.',
    }),
  ).toBe(true);
});

it("scopes generic compaction fallbacks to local Pi threads", () => {
  h.thread = {
    providerId: "pi",
    model: "anthropic/claude-sonnet-4-6",
    executionTarget: "local",
  };
  render(
    <LocalModelErrorRow
      threadId="thr_1"
      title="Context compaction failed: 400 context size exceeded"
      detail={null}
      latest={true}
    />,
  );
  expect(screen.queryByRole("button")).toBeNull();
});

it("disables all fallback actions during Uncensored gate check and cancels if latest turns false", async () => {
  let resolveGate!: (value: "ready") => void;
  h.checkUncensoredGate.mockImplementation(
    () =>
      new Promise<"ready">((resolve) => {
        resolveGate = resolve;
      }),
  );

  const { rerender } = render(
    <LocalModelErrorRow
      threadId="thr_1"
      title="Provider output token limit reached"
      detail="The local model spent its entire output budget thinking before answering."
      latest={true}
    />,
  );

  const primaryBtn = screen.getByRole("button", {
    name: "Continue with Cloudroom Agent",
  }) as HTMLButtonElement;
  const uncensoredBtn = screen.getByRole("button", {
    name: "Continue with Uncensored",
  }) as HTMLButtonElement;
  const otherBtn = screen.getByRole("button", {
    name: "Other agent",
  }) as HTMLButtonElement;

  fireEvent.click(uncensoredBtn);
  expect(primaryBtn.disabled).toBe(true);
  expect(uncensoredBtn.disabled).toBe(true);
  expect(otherBtn.disabled).toBe(true);

  rerender(
    <LocalModelErrorRow
      threadId="thr_1"
      title="Provider output token limit reached"
      detail="The local model spent its entire output budget thinking before answering."
      latest={false}
    />,
  );
  resolveGate("ready");
  await Promise.resolve();
  expect(h.updateMutate).not.toHaveBeenCalled();
});
