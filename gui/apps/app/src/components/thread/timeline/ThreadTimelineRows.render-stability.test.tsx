// @vitest-environment jsdom

import { Profiler, type ProfilerOnRenderCallback } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DIRECTOR_PLUGIN_ID, PERSONAL_PROJECT_ID } from "@cloudroom/domain";
import type { TimelineSenderThread } from "@cloudroom/server-contract";
import { threadsQueryKey } from "@/hooks/queries/query-keys";
import { makeThreadListEntry } from "@cloudroom/test-helpers/domain-fixtures";
import { conversationRow } from "@/test/fixtures/thread-timeline-rows";
import { ThreadTimelineRows } from "./ThreadTimelineRows";
import { sdk } from "@/lib/net/sdk";

function flushCacheNotifications(): Promise<void> {
  return act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
}

function timelineRowsFixture(sender?: TimelineSenderThread) {
  const rows = [
    conversationRow({
      id: "agent_sourced_message",
      role: "user",
      initiator: "agent",
      senderThreadId: "thr_sender",
      sender,
      text: "Message from the sender thread.",
      sourceSeqStart: 1,
      sourceSeqEnd: 1,
      threadId: "thr_main",
    }),
  ];
  for (let index = 0; index < 20; index += 1) {
    rows.push(
      conversationRow({
        id: `assistant_message_${index}`,
        role: "assistant",
        text: `Assistant answer number ${index}.`,
        sourceSeqStart: 10 + index,
        sourceSeqEnd: 10 + index,
        threadId: "thr_main",
      }),
    );
  }
  return rows;
}

function renderProfiledTimeline(
  queryClient: QueryClient,
  sender?: TimelineSenderThread,
) {
  const commits: { phase: string }[] = [];
  const onRender: ProfilerOnRenderCallback = (_id, phase) => {
    commits.push({ phase });
  };
  const view = render(
    <MemoryRouter>
      <QueryClientProvider client={queryClient}>
        <Profiler id="timeline" onRender={onRender}>
          <ThreadTimelineRows
            threadId="thr_main"
            timelineRows={timelineRowsFixture(sender)}
            threadRuntimeDisplayStatus="idle"
            workspaceRootPath={undefined}
          />
        </Profiler>
      </QueryClientProvider>
    </MemoryRouter>,
  );
  return { commits, view };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ThreadTimelineRows render stability", () => {
  it("routes a personal-project sender pill directly from row sender metadata", async () => {
    const getThread = vi.spyOn(sdk.threads, "get");
    const queryClient = new QueryClient();
    const { view } = renderProfiledTimeline(queryClient, {
      projectId: PERSONAL_PROJECT_ID,
      title: "Personal sender",
      pluginId: null,
      isSideChat: false,
    });

    expect(
      view.getByRole("link", { name: "Personal sender" }).getAttribute("href"),
    ).toBe("/threads/thr_sender");
    await flushCacheNotifications();
    expect(getThread).not.toHaveBeenCalled();
  });

  it("renders a Director message directly from row sender metadata even with an empty cache", () => {
    const { view } = renderProfiledTimeline(new QueryClient(), {
      projectId: PERSONAL_PROJECT_ID,
      title: "Director",
      pluginId: DIRECTOR_PLUGIN_ID,
      isSideChat: false,
    });

    const row = view.container.querySelector('[data-plugin-sender="director"]');
    expect(row).not.toBeNull();
    expect(
      view.getByRole("link", { name: "Director" }).getAttribute("href"),
    ).toBe("/threads/thr_sender");
  });

  it("does not re-render the timeline on unrelated thread cache updates", async () => {
    const queryClient = new QueryClient();
    const { commits, view } = renderProfiledTimeline(queryClient, {
      projectId: "proj_1",
      title: "Sender thread",
      pluginId: null,
      isSideChat: false,
    });
    expect(view.getByText("Sender thread")).toBeTruthy();
    await flushCacheNotifications();
    const settledCommitCount = commits.length;

    for (let round = 0; round < 10; round += 1) {
      await act(async () => {
        queryClient.setQueryData(threadsQueryKey(), [
          makeThreadListEntry({ id: "thr_sender", title: `Round ${round}` }),
        ]);
      });
    }
    await flushCacheNotifications();

    expect(commits.length).toBe(settledCommitCount);
  });
});
