// @vitest-environment jsdom

import { createElement, type ComponentProps } from "react";
import { cleanup, render } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TimelineRow } from "@cloudroom/server-contract";
import { makeThreadWithRuntime } from "@cloudroom/test-helpers/domain-fixtures";
import {
  systemProvidersQueryKey,
  threadQueryKey,
} from "@/hooks/queries/query-keys";
import {
  conversationRow,
  systemRow,
} from "@/test/fixtures/thread-timeline-rows";
import { ThreadTimelineRows } from "./ThreadTimelineRows";

const renderedMessageTexts = vi.hoisted(() => [] as string[]);

vi.mock("./ConversationMessageContent.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./ConversationMessageContent.js")>();
  const Actual = actual.ConversationMessageContent;
  return {
    ...actual,
    ConversationMessageContent: (props: ComponentProps<typeof Actual>) => {
      renderedMessageTexts.push(props.text);
      return createElement(Actual, props);
    },
  };
});

function assistantRow(index: number) {
  return conversationRow({
    id: `assistant_message_${index}`,
    role: "assistant",
    text: `Assistant answer number ${index}.`,
    sourceSeqStart: 10 + index,
    sourceSeqEnd: 10 + index,
    threadId: "thr_main",
  });
}

afterEach(() => {
  cleanup();
  renderedMessageTexts.length = 0;
});

describe("ThreadTimelineRows row isolation", () => {
  it("re-renders only the rows whose mobile action display flips when a message is appended", () => {
    const queryClient = new QueryClient();
    const rows = Array.from({ length: 12 }, (_, index) => assistantRow(index));
    const renderTimeline = (timelineRows: typeof rows) => (
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <ThreadTimelineRows
            threadId="thr_main"
            timelineRows={timelineRows}
            threadRuntimeDisplayStatus="idle"
            workspaceRootPath={undefined}
          />
        </QueryClientProvider>
      </MemoryRouter>
    );
    const view = render(renderTimeline(rows));
    expect(renderedMessageTexts).toHaveLength(12);
    renderedMessageTexts.length = 0;

    view.rerender(renderTimeline([...rows, assistantRow(12)]));
    expect([...renderedMessageTexts].sort()).toEqual([
      "Assistant answer number 11.",
      "Assistant answer number 12.",
    ]);
  });

  it("re-renders a plan-limit row after provider and account switches", () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    const baseThread = makeThreadWithRuntime({
      id: "thr_main",
      providerId: "claude-code",
      status: "error",
    });
    queryClient.setQueryData(threadQueryKey("thr_main"), baseThread);
    queryClient.setQueryData(systemProvidersQueryKey(), []);

    const baseErrorRow: TimelineRow = {
      ...systemRow({
        id: "thr_main:error:18",
        systemKind: "error",
        status: "error",
        title: "Provider rate limit reached",
        detail: "You've hit your weekly limit · resets 1am (America/New_York)",
        seq: 18,
        threadId: "thr_main",
      }),
      planLimit: true,
    };
    const historicalCodexLimit: TimelineRow = {
      ...systemRow({
        id: "thr_main:error:17",
        systemKind: "error",
        status: "error",
        title: "Provider rate limit reached",
        detail:
          "You've hit your 5-hour limit · resets 1am (UTC). See https://chatgpt.com/codex/settings/usage",
        seq: 17,
        threadId: "thr_main",
      }),
      planLimit: true,
    };

    const renderTimeline = (timelineRows: TimelineRow[]) => (
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <ThreadTimelineRows
            threadId="thr_main"
            timelineRows={[historicalCodexLimit, ...timelineRows]}
            threadRuntimeDisplayStatus="error"
            workspaceRootPath={undefined}
          />
        </QueryClientProvider>
      </MemoryRouter>
    );

    const view = render(renderTimeline([baseErrorRow]));
    expect(view.container.textContent).toContain("Codex hit its 5-hour limit");

    // User switches provider in the composer (resend: false) without sending a turn yet.
    queryClient.setQueryData(threadQueryKey("thr_main"), {
      ...baseThread,
      providerId: "acp-antigravity",
    });
    view.rerender(
      renderTimeline([
        {
          ...baseErrorRow,
          planLimitSwitch: {
            from: "claude-code",
            to: "acp-antigravity",
            resend: false,
            at: 1_000,
          },
        },
      ]),
    );

    expect(view.container.textContent).toContain(
      "Claude Code hit its weekly limit",
    );
    expect(view.container.textContent).toContain("Antigravity took over");
    expect(view.container.textContent).not.toContain(
      "Antigravity hit its weekly limit",
    );

    // Switching again in the composer updates the takeover target too.
    queryClient.setQueryData(threadQueryKey("thr_main"), {
      ...baseThread,
      providerId: "codex",
    });
    view.rerender(
      renderTimeline([
        {
          ...baseErrorRow,
          planLimitSwitch: {
            from: "claude-code",
            to: "codex",
            resend: false,
            at: 2_000,
          },
        },
      ]),
    );

    expect(view.container.textContent).toContain(
      "Claude Code hit its weekly limit",
    );
    expect(view.container.textContent).toContain("Codex took over");
    expect(view.container.textContent).not.toContain(
      "Codex hit its weekly limit",
    );

    const accountSwitch = {
      provider: "claude-code",
      from: "Personal",
      to: "Work",
    };
    view.rerender(
      renderTimeline([
        { ...baseErrorRow, planLimitAccountSwitch: accountSwitch },
      ]),
    );

    expect(view.container.textContent).toContain(
      "Personal hit its weekly limit",
    );
    expect(view.container.textContent).toContain("Continued on Work");

    view.rerender(
      renderTimeline([
        {
          ...baseErrorRow,
          planLimitAccountSwitch: { ...accountSwitch, to: "Team" },
        },
      ]),
    );

    expect(view.container.textContent).toContain("Continued on Team");
  });
});
