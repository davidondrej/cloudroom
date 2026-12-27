// @vitest-environment jsdom

import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ThreadListEntry, ThreadWithRuntime } from "@cloudroom/domain";
import { makeThreadWithRuntime as makeThreadWithRuntimeFixture } from "@cloudroom/test-helpers/domain-fixtures";
import type {
  SidebarBootstrapResponse,
  ThreadResponse,
} from "@cloudroom/server-contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sdk } from "@/lib/net/sdk";
import { createQueryClientTestHarness } from "@/test/queryClientTestHarness";
import { makeThreadListEntry as makeThreadListEntryFixture } from "@cloudroom/test-helpers/domain-fixtures";
import { makeThreadResponse as makeThreadResponseFixture } from "@/test/fixtures/thread-responses";
import {
  makeProjectWithThreadsResponse,
  makeSidebarBootstrapResponse,
} from "@/test/fixtures/projects";
import {
  sidebarNavigationQueryKey,
  threadListQueryKey,
  threadQueryKey,
} from "../queries/query-keys";
import {
  useMoveThreadToSection,
  useUnpinAndMoveThread,
  THREAD_STOP_MUTATION_KEY,
  useUpdateThread,
  useSaveThreadModel,
  waitForThreadExecutionSave,
} from "./thread-state-mutations";

vi.mock("@/lib/net/sdk", () => ({
  sdk: { threads: { unpin: vi.fn(), update: vi.fn() } },
}));

function makeThreadWithRuntime(
  thread: Partial<ThreadWithRuntime> = {},
): ThreadWithRuntime {
  return makeThreadWithRuntimeFixture({
    id: "thread-1",
    projectId: "project-1",
    environmentId: "env-1",
    title: null,
    titleFallback: null,
    status: "active",
    lastReadAt: null,
    latestAttentionAt: 50,
    createdAt: 1,
    updatedAt: 1,
    runtime: {
      displayStatus: "waiting-for-host",
      hostReconnectGraceExpiresAt: null,
    },
    ...thread,
  });
}

function makeThreadResponse(
  thread: Partial<ThreadResponse> = {},
): ThreadResponse {
  return makeThreadResponseFixture({
    ...makeThreadWithRuntime(thread),
    ...thread,
  });
}

function makeThreadListEntry(
  thread: Partial<ThreadListEntry> = {},
): ThreadListEntry {
  return makeThreadListEntryFixture({
    ...makeThreadWithRuntime(),
    environmentHostId: "host-1",
    environmentName: "Environment",
    environmentBranchName: "main",
    ...thread,
  });
}

function makeSidebarNavigation(
  threads: ThreadListEntry[],
): SidebarBootstrapResponse {
  return makeSidebarBootstrapResponse({
    projects: [
      makeProjectWithThreadsResponse({
        id: "project-1",
        name: "Project",
        createdAt: 1,
        updatedAt: 1,
        threads,
      }),
    ],
  });
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("thread state mutations", () => {
  it.each([
    ["sends after a model switch succeeds", true],
    ["drops the send when the model switch fails", false],
  ] as const)("%s", async (_name, succeeds) => {
    const { queryClient, wrapper } = createQueryClientTestHarness();
    let finishSwitch: () => void = () => {};
    vi.mocked(sdk.threads.update).mockImplementation(
      () =>
        new Promise<ThreadResponse>((resolve, reject) => {
          finishSwitch = () =>
            succeeds
              ? resolve(makeThreadResponse({ providerId: "claude-code" }))
              : reject(new Error("switch failed"));
        }),
    );
    const saved = vi.fn();
    const { result } = renderHook(() => useSaveThreadModel("thread-1", saved), { wrapper });
    act(() => {
      void result.current.save("claude-opus-5", "claude-code").catch(() => {});
    });
    await waitFor(() => expect(queryClient.isMutating()).toBe(1));

    const settled = vi.fn();
    const send = waitForThreadExecutionSave(queryClient, "thread-1").then(
      () => settled("sent"),
      (error: Error) => settled(error.message),
    );
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();

    act(() => finishSwitch());
    await send;
    expect(settled).toHaveBeenCalledWith(
      succeeds ? "sent" : "The model switch failed, so this message wasn't sent.",
    );
    expect(sdk.threads.update).toHaveBeenCalledWith({
      threadId: "thread-1", providerId: "claude-code", model: "claude-opus-5", idleSessionOnly: true,
    });
    // Another thread never waits for this switch.
    await expect(
      waitForThreadExecutionSave(queryClient, "thread-2"),
    ).resolves.toBeUndefined();
  });

  it("drops a send waiting for a switch when the user presses Stop", async () => {
    const { queryClient, wrapper } = createQueryClientTestHarness();
    vi.mocked(sdk.threads.update).mockImplementation(
      () => new Promise<ThreadResponse>(() => {}),
    );
    const { result } = renderHook(
      () => useUpdateThread({ threadId: "thread-1" }),
      { wrapper },
    );
    act(() => {
      result.current.mutate({ id: "thread-1", model: "claude-opus-5" });
    });
    await waitFor(() => expect(queryClient.isMutating()).toBe(1));
    const send = waitForThreadExecutionSave(queryClient, "thread-1");

    void queryClient
      .getMutationCache()
      .build(queryClient, {
        mutationKey: THREAD_STOP_MUTATION_KEY,
        mutationFn: async () => {},
      })
      .execute("thread-1");

    await expect(send).rejects.toThrow("Stopped before it was sent.");
  });

  it.each([
    ["leaves the current section unchanged", null, "sec_work", 0, 0],
    ["moves an unpinned thread to Threads", null, null, 0, 1],
    ["unpins into the stored section", 10, "sec_work", 1, 0],
    ["unpins and moves to another section", 10, "sec_personal", 1, 1],
  ] as const)("%s", async (_name, pinnedAt, sectionId, unpins, updates) => {
    const { queryClient, wrapper } = createQueryClientTestHarness();
    const thread = makeThreadListEntry({ pinnedAt, sectionId: "sec_work" });
    vi.mocked(sdk.threads.unpin).mockResolvedValue(
      makeThreadResponse({ pinnedAt: null, sectionId: "sec_work" }),
    );
    vi.mocked(sdk.threads.update).mockResolvedValue(
      makeThreadResponse({ pinnedAt: null, sectionId }),
    );
    const { result } = renderHook(() => useMoveThreadToSection(), { wrapper });

    act(() => result.current({ thread, sectionId }));

    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    expect(sdk.threads.unpin).toHaveBeenCalledTimes(unpins);
    expect(sdk.threads.update).toHaveBeenCalledTimes(updates);
    if (unpins) {
      expect(sdk.threads.unpin).toHaveBeenCalledWith({ threadId: thread.id });
    }
    if (updates) {
      expect(sdk.threads.update).toHaveBeenCalledWith({
        threadId: thread.id,
        sectionId,
      });
    }
  });

  it("optimistically renames a thread while the update request is pending", async () => {
    const { queryClient, wrapper } = createQueryClientTestHarness();
    const threadId = "thread-1";
    const thread = makeThreadWithRuntime({
      id: threadId,
      title: "Old title",
    });
    const listEntry = makeThreadListEntry({
      id: threadId,
      title: "Old title",
    });
    const threadListKey = threadListQueryKey({
      archived: false,
      projectId: "project-1",
    });
    let resolveUpdate: (thread: ThreadResponse) => void = () => {};

    queryClient.setQueryData(threadQueryKey(threadId), thread);
    queryClient.setQueryData(threadListKey, [listEntry]);
    queryClient.setQueryData(
      sidebarNavigationQueryKey(),
      makeSidebarNavigation([listEntry]),
    );
    vi.mocked(sdk.threads.update).mockImplementation(
      () =>
        new Promise<ThreadResponse>((resolve) => {
          resolveUpdate = resolve;
        }),
    );

    const { result } = renderHook(() => useUpdateThread(), { wrapper });

    act(() => {
      result.current.mutate({ id: threadId, title: "New title" });
    });

    await waitFor(() => {
      expect(
        queryClient.getQueryData<ThreadWithRuntime>(threadQueryKey(threadId))
          ?.title,
      ).toBe("New title");
    });
    expect(
      queryClient.getQueryData<ThreadListEntry[]>(threadListKey)?.[0]?.title,
    ).toBe("New title");
    expect(
      queryClient.getQueryData<SidebarBootstrapResponse>(
        sidebarNavigationQueryKey(),
      )?.projects[0]?.threads[0]?.title,
    ).toBe("New title");
    expect(sdk.threads.update).toHaveBeenCalledWith({
      threadId,
      title: "New title",
    });

    act(() => {
      resolveUpdate(
        makeThreadResponse({
          id: threadId,
          title: "New title",
          updatedAt: 2,
        }),
      );
    });

    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });
  });

  it("optimistically moves a thread between sections while the update request is pending", async () => {
    const { queryClient, wrapper } = createQueryClientTestHarness();
    const threadId = "thread-1";
    const thread = makeThreadWithRuntime({
      id: threadId,
      sectionId: "sec_work",
    });
    const listEntry = makeThreadListEntry({
      id: threadId,
      sectionId: "sec_work",
    });
    const threadListKey = threadListQueryKey({
      archived: false,
      projectId: "project-1",
    });
    let resolveUpdate: (thread: ThreadResponse) => void = () => {};

    queryClient.setQueryData(threadQueryKey(threadId), thread);
    queryClient.setQueryData(threadListKey, [listEntry]);
    queryClient.setQueryData(
      sidebarNavigationQueryKey(),
      makeSidebarNavigation([listEntry]),
    );
    vi.mocked(sdk.threads.update).mockImplementation(
      () =>
        new Promise<ThreadResponse>((resolve) => {
          resolveUpdate = resolve;
        }),
    );

    const { result } = renderHook(() => useUpdateThread(), { wrapper });

    act(() => {
      result.current.mutate({ id: threadId, sectionId: "sec_personal" });
    });

    await waitFor(() => {
      expect(
        queryClient.getQueryData<ThreadWithRuntime>(threadQueryKey(threadId))
          ?.sectionId,
      ).toBe("sec_personal");
    });
    expect(
      queryClient.getQueryData<ThreadListEntry[]>(threadListKey)?.[0]
        ?.sectionId,
    ).toBe("sec_personal");
    expect(
      queryClient.getQueryData<SidebarBootstrapResponse>(
        sidebarNavigationQueryKey(),
      )?.projects[0]?.threads[0]?.sectionId,
    ).toBe("sec_personal");
    expect(sdk.threads.update).toHaveBeenCalledWith({
      threadId,
      sectionId: "sec_personal",
    });

    act(() => {
      resolveUpdate(
        makeThreadResponse({
          id: threadId,
          sectionId: "sec_personal",
          updatedAt: 2,
        }),
      );
    });

    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });
  });

  it("serializes unpin before section move while optimistically applying both fields", async () => {
    const { queryClient, wrapper } = createQueryClientTestHarness();
    const threadId = "thread-1";
    const destinationSectionId = "sec_personal";
    const thread = makeThreadWithRuntime({
      id: threadId,
      sectionId: null,
      pinnedAt: 10,
    });
    const listEntry = makeThreadListEntry({
      id: threadId,
      sectionId: null,
      pinnedAt: 10,
      pinSortKey: "a0",
    });
    const threadListKey = threadListQueryKey({
      archived: false,
      projectId: "project-1",
    });
    let resolveUnpin: (thread: ThreadResponse) => void = () => {};
    let resolveUpdate: (thread: ThreadResponse) => void = () => {};

    queryClient.setQueryData(threadQueryKey(threadId), thread);
    queryClient.setQueryData(threadListKey, [listEntry]);
    queryClient.setQueryData(
      sidebarNavigationQueryKey(),
      makeSidebarNavigation([listEntry]),
    );
    vi.mocked(sdk.threads.unpin).mockImplementation(
      () =>
        new Promise<ThreadResponse>((resolve) => {
          resolveUnpin = resolve;
        }),
    );
    vi.mocked(sdk.threads.update).mockImplementation(
      () =>
        new Promise<ThreadResponse>((resolve) => {
          resolveUpdate = resolve;
        }),
    );

    const { result } = renderHook(() => useUnpinAndMoveThread(), { wrapper });

    act(() => {
      result.current.mutate({ id: threadId, sectionId: destinationSectionId });
    });

    await waitFor(() => {
      expect(
        queryClient.getQueryData<ThreadListEntry[]>(threadListKey)?.[0],
      ).toMatchObject({
        sectionId: destinationSectionId,
        pinnedAt: null,
        pinSortKey: null,
      });
    });
    expect(
      queryClient.getQueryData<ThreadWithRuntime>(threadQueryKey(threadId)),
    ).toMatchObject({
      sectionId: destinationSectionId,
      pinnedAt: null,
    });
    expect(sdk.threads.unpin).toHaveBeenCalledWith({ threadId });
    expect(sdk.threads.update).not.toHaveBeenCalled();

    act(() => {
      resolveUnpin(
        makeThreadResponse({
          id: threadId,
          sectionId: null,
          pinnedAt: null,
          updatedAt: 2,
        }),
      );
    });

    await waitFor(() => {
      expect(sdk.threads.update).toHaveBeenCalledWith({
        threadId,
        sectionId: destinationSectionId,
      });
    });

    act(() => {
      resolveUpdate(
        makeThreadResponse({
          id: threadId,
          sectionId: destinationSectionId,
          pinnedAt: null,
          updatedAt: 3,
        }),
      );
    });

    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });
    expect(
      queryClient.getQueryData<ThreadListEntry[]>(threadListKey)?.[0],
    ).toMatchObject({
      sectionId: destinationSectionId,
      pinnedAt: null,
      pinSortKey: null,
    });
  });
});
