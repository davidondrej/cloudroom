import {
  QueryObserver,
  type InfiniteData,
  type QueryClient,
} from "@tanstack/react-query";
import type { ThreadListEntry, ThreadWithRuntime } from "@cloudroom/domain";
import type {
  SidebarBootstrapResponse,
  SystemConfigResponse,
} from "@cloudroom/server-contract";
import {
  makeThreadListEntry as makeThreadListEntryFixture,
  makeThreadWithRuntime as makeThreadWithRuntimeFixture,
} from "@cloudroom/test-helpers/domain-fixtures";
import { describe, expect, it, vi } from "vitest";
import {
  makeProjectWithThreadsResponse,
  makeSidebarBootstrapResponse,
} from "@/test/fixtures/projects";
import { makeSystemConfig } from "@/test/fixtures/system-config";
import { createQueryClientTestHarness } from "@/test/queryClientTestHarness";
import {
  archivedThreadsListQueryKey,
  sidebarNavigationQueryKey,
  systemConfigQueryKey,
  threadListQueryKey,
  threadQueryKey,
} from "../queries/query-keys";
import { refetchFailedActiveQueryKeys } from "./cache-effect-utils";
import {
  beginKeyboardSettingsCacheTransaction,
  rollbackKeyboardSettingsCacheTransaction,
} from "./system-config-cache-owner";
import {
  beginStopThreadTransaction,
  rollbackStopThreadTransaction,
} from "./thread-runtime-cache-owner";
import {
  beginArchiveThreadAndChildrenTransaction,
  beginDeleteThreadTransaction,
  beginPinThreadTransaction,
  beginReorderPinnedThreadTransaction,
  beginThreadMetadataTransaction,
  beginThreadReadStateTransaction,
  beginUnarchiveThreadTransaction,
  beginUnpinAndMoveThreadTransaction,
  beginUnpinThreadTransaction,
  rollbackArchiveThreadsTransaction,
  rollbackDeleteThreadTransaction,
  rollbackReorderPinnedThreadTransaction,
  rollbackThreadListMutationTransaction,
  rollbackThreadReadStateTransaction,
  rollbackUnarchiveThreadTransaction,
} from "./thread-state-cache-owner";

function makeThread(
  overrides: Partial<ThreadWithRuntime> = {},
): ThreadWithRuntime {
  return makeThreadWithRuntimeFixture({
    createdAt: 1,
    environmentId: "env-1",
    id: "thread-x",
    lastReadAt: null,
    latestAttentionAt: 10,
    parentThreadId: null,
    pinnedAt: null,
    projectId: "project-1",
    runtime: {
      displayStatus: "idle",
      hostReconnectGraceExpiresAt: null,
    },
    sectionId: "sec-a",
    status: "idle",
    title: "Thread X",
    titleFallback: null,
    updatedAt: 10,
    ...overrides,
  });
}

function makeEntry(overrides: Partial<ThreadListEntry> = {}): ThreadListEntry {
  return makeThreadListEntryFixture({
    ...makeThread(overrides),
    environmentBranchName: "main",
    environmentHostId: "host-1",
    environmentName: "Env",
    pinSortKey: null,
    ...overrides,
  });
}

function makeSidebar(threads: ThreadListEntry[]): SidebarBootstrapResponse {
  return makeSidebarBootstrapResponse({
    projects: [
      makeProjectWithThreadsResponse({
        createdAt: 1,
        id: "project-1",
        name: "Project",
        threads,
        updatedAt: 1,
      }),
    ],
  });
}

interface RollbackCase {
  assertRestoredX: (args: {
    detail: ThreadWithRuntime | undefined;
    list: ThreadListEntry[] | undefined;
    sidebar: ThreadListEntry[] | undefined;
  }) => void;
  name: string;
  run: (queryClient: QueryClient) => Promise<() => void>;
  setupX?: Partial<ThreadListEntry>;
  setupY?: Partial<ThreadListEntry>;
}

const LIST_KEY = threadListQueryKey({
  archived: false,
  projectId: "project-1",
});

const SEVEN_MUTATION_CASES: readonly RollbackCase[] = [
  {
    assertRestoredX: ({ detail, list, sidebar }) => {
      expect(detail).toMatchObject({
        parentThreadId: "parent-1",
        sectionId: "sec-a",
        title: "Thread X",
      });
      expect(list?.find((t) => t.id === "thread-x")).toMatchObject({
        parentThreadId: "parent-1",
        sectionId: "sec-a",
        title: "Thread X",
      });
      expect(sidebar?.find((t) => t.id === "thread-x")).toMatchObject({
        parentThreadId: "parent-1",
        sectionId: "sec-a",
        title: "Thread X",
      });
    },
    name: "rename / move / reparent",
    run: async (queryClient) => {
      const tx = await beginThreadMetadataTransaction({
        parentThreadId: null,
        queryClient,
        sectionId: "sec-b",
        threadId: "thread-x",
        title: "Renamed X",
      });
      return () =>
        rollbackThreadListMutationTransaction({
          queryClient,
          threadId: "thread-x",
          transaction: tx,
        });
    },
    setupX: {
      parentThreadId: "parent-1",
      sectionId: "sec-a",
      title: "Thread X",
    },
  },
  {
    assertRestoredX: ({ detail, list, sidebar }) => {
      const restored = { parentThreadId: "thread-y", pinnedAt: null };
      expect(detail).toMatchObject(restored);
      for (const rows of [list, sidebar]) {
        expect(rows?.find((t) => t.id === "thread-x")).toMatchObject({
          ...restored,
          pinSortKey: null,
        });
      }
    },
    name: "pin",
    setupX: { parentThreadId: "thread-y" },
    run: async (queryClient) => {
      const tx = await beginPinThreadTransaction({
        detachFromParentId: "thread-y",
        pinnedAt: 999,
        position: { nextThreadId: null, previousThreadId: null },
        queryClient,
        threadId: "thread-x",
      });
      expect(
        queryClient.getQueryData(threadQueryKey("thread-x")),
      ).toMatchObject({
        parentThreadId: null,
        pinnedAt: 999,
      });
      return () =>
        rollbackThreadListMutationTransaction({
          queryClient,
          threadId: "thread-x",
          transaction: tx,
        });
    },
  },
  {
    assertRestoredX: ({ detail, list, sidebar }) => {
      expect(detail?.pinnedAt).toBe(50);
      expect(list?.find((t) => t.id === "thread-x")).toMatchObject({
        pinSortKey: "a0",
        pinnedAt: 50,
      });
      expect(sidebar?.find((t) => t.id === "thread-x")).toMatchObject({
        pinSortKey: "a0",
        pinnedAt: 50,
      });
    },
    name: "unpin",
    run: async (queryClient) => {
      const tx = await beginUnpinThreadTransaction({
        queryClient,
        threadId: "thread-x",
      });
      return () =>
        rollbackThreadListMutationTransaction({
          queryClient,
          threadId: "thread-x",
          transaction: tx,
        });
    },
    setupX: { pinSortKey: "a0", pinnedAt: 50 },
  },
  {
    assertRestoredX: ({ detail, list, sidebar }) => {
      expect(detail).toMatchObject({ pinnedAt: 50, sectionId: "sec-a" });
      expect(list?.find((t) => t.id === "thread-x")).toMatchObject({
        pinSortKey: "a0",
        pinnedAt: 50,
        sectionId: "sec-a",
      });
      expect(sidebar?.find((t) => t.id === "thread-x")).toMatchObject({
        pinSortKey: "a0",
        pinnedAt: 50,
        sectionId: "sec-a",
      });
    },
    name: "unpin-and-move",
    run: async (queryClient) => {
      const tx = await beginUnpinAndMoveThreadTransaction({
        queryClient,
        sectionId: "sec-b",
        threadId: "thread-x",
      });
      return () =>
        rollbackThreadListMutationTransaction({
          queryClient,
          threadId: "thread-x",
          transaction: tx,
        });
    },
    setupX: { pinSortKey: "a0", pinnedAt: 50, sectionId: "sec-a" },
  },
  {
    assertRestoredX: ({ list, sidebar }) => {
      expect(list?.find((t) => t.id === "thread-x")?.pinSortKey).toBe("a0");
      expect(list?.find((t) => t.id === "thread-y")?.pinSortKey).toBe("a1");
      expect(sidebar?.find((t) => t.id === "thread-x")?.pinSortKey).toBe("a0");
      expect(sidebar?.find((t) => t.id === "thread-y")?.pinSortKey).toBe("a1");
    },
    name: "pinned reorder",
    run: async (queryClient) => {
      const tx = await beginReorderPinnedThreadTransaction({
        queryClient,
        request: {
          id: "thread-x",
          nextThreadId: null,
          previousThreadId: "thread-y",
        },
      });
      return () =>
        rollbackReorderPinnedThreadTransaction({
          queryClient,
          transaction: tx,
        });
    },
    setupX: { pinSortKey: "a0", pinnedAt: 50 },
    setupY: { pinSortKey: "a1", pinnedAt: 60 },
  },
  {
    assertRestoredX: ({ detail, list, sidebar }) => {
      expect(detail?.archivedAt).toBeNull();
      expect(list?.find((t) => t.id === "thread-x")?.title).toBe("Thread X");
      expect(sidebar?.find((t) => t.id === "thread-x")?.title).toBe("Thread X");
    },
    name: "archive",
    run: async (queryClient) => {
      const tx = await beginArchiveThreadAndChildrenTransaction({
        queryClient,
        threadId: "thread-x",
      });
      return () =>
        rollbackArchiveThreadsTransaction({ queryClient, transaction: tx });
    },
  },
  {
    assertRestoredX: ({ detail, list, sidebar }) => {
      expect(detail?.id).toBe("thread-x");
      expect(list?.find((t) => t.id === "thread-x")?.title).toBe("Thread X");
      expect(sidebar?.find((t) => t.id === "thread-x")?.title).toBe("Thread X");
    },
    name: "delete",
    run: async (queryClient) => {
      const tx = await beginDeleteThreadTransaction({
        queryClient,
        threadId: "thread-x",
      });
      return () =>
        rollbackDeleteThreadTransaction({
          queryClient,
          threadId: "thread-x",
          transaction: tx,
        });
    },
  },
];

describe("Goal 1: scoped optimistic rollbacks", () => {
  it.each(SEVEN_MUTATION_CASES)(
    "$name rollback restores X while keeping concurrent patch on Y and inserted Z",
    async (testCase) => {
      const { queryClient } = createQueryClientTestHarness();
      const threadX = makeEntry({
        id: "thread-x",
        title: "Thread X",
        ...testCase.setupX,
      });
      const threadY = makeEntry({
        id: "thread-y",
        status: "idle",
        title: "Thread Y",
        ...testCase.setupY,
      });

      queryClient.setQueryData(threadQueryKey("thread-x"), makeThread(threadX));
      queryClient.setQueryData(LIST_KEY, [threadX, threadY]);
      queryClient.setQueryData(
        sidebarNavigationQueryKey(),
        makeSidebar([threadX, threadY]),
      );

      const rollback = await testCase.run(queryClient);

      // Interleaving concurrent updates: patch thread Y and insert new thread Z.
      const patchedYFields = {
        runtime: {
          displayStatus: "active" as const,
          hostReconnectGraceExpiresAt: null,
        },
        status: "active" as const,
        title: "Thread Y Live Patch",
      };
      const threadZ = makeEntry({ id: "thread-z", title: "New Thread Z" });

      queryClient.setQueryData<ThreadListEntry[]>(LIST_KEY, (rows = []) => [
        ...rows.map((row) =>
          row.id === "thread-y" ? { ...row, ...patchedYFields } : row,
        ),
        threadZ,
      ]);
      queryClient.setQueryData<SidebarBootstrapResponse>(
        sidebarNavigationQueryKey(),
        (nav) => {
          if (!nav) return nav;
          const proj = nav.projects[0]!;
          return {
            ...nav,
            projects: [
              {
                ...proj,
                threads: [
                  ...proj.threads.map((row) =>
                    row.id === "thread-y" ? { ...row, ...patchedYFields } : row,
                  ),
                  threadZ,
                ],
              },
            ],
          };
        },
      );

      rollback();

      const detail = queryClient.getQueryData<ThreadWithRuntime>(
        threadQueryKey("thread-x"),
      );
      const list = queryClient.getQueryData<ThreadListEntry[]>(LIST_KEY);
      const sidebar = queryClient.getQueryData<SidebarBootstrapResponse>(
        sidebarNavigationQueryKey(),
      )?.projects[0]?.threads;

      testCase.assertRestoredX({ detail, list, sidebar });

      // Thread Y's concurrent patch and newly inserted Thread Z must survive in both caches.
      for (const collection of [list, sidebar]) {
        expect(collection?.find((t) => t.id === "thread-y")).toMatchObject(
          patchedYFields,
        );
        expect(collection?.find((t) => t.id === "thread-z")).toMatchObject({
          id: "thread-z",
          title: "New Thread Z",
        });
      }
    },
  );

  it("preserves concurrent updates on a different field of the same thread and does not clobber a newer write to the same field", async () => {
    const { queryClient } = createQueryClientTestHarness();
    const threadX = makeEntry({
      id: "thread-x",
      status: "idle",
      title: "Original",
    });
    queryClient.setQueryData(threadQueryKey("thread-x"), makeThread(threadX));
    queryClient.setQueryData(LIST_KEY, [threadX]);
    queryClient.setQueryData(
      sidebarNavigationQueryKey(),
      makeSidebar([threadX]),
    );

    const tx = await beginThreadMetadataTransaction({
      queryClient,
      sectionId: "sec-b",
      threadId: "thread-x",
      title: "Optimistic Title",
    });

    // Realtime patches status (different field) and overrides sectionId (same field).
    const concurrent = { sectionId: "sec-server", status: "active" as const };
    queryClient.setQueryData<ThreadWithRuntime>(
      threadQueryKey("thread-x"),
      (t) => (t ? { ...t, ...concurrent } : t),
    );
    queryClient.setQueryData<ThreadListEntry[]>(LIST_KEY, (rows = []) =>
      rows.map((r) => (r.id === "thread-x" ? { ...r, ...concurrent } : r)),
    );

    rollbackThreadListMutationTransaction({
      queryClient,
      threadId: "thread-x",
      transaction: tx,
    });

    const detail = queryClient.getQueryData<ThreadWithRuntime>(
      threadQueryKey("thread-x"),
    );
    const row = queryClient
      .getQueryData<ThreadListEntry[]>(LIST_KEY)
      ?.find((t) => t.id === "thread-x");

    // Title still held optimistic value -> restored; sectionId moved -> kept; status untouched -> kept.
    for (const target of [detail, row]) {
      expect(target).toMatchObject({
        sectionId: "sec-server",
        status: "active",
        title: "Original",
      });
    }
  });

  it("stop-thread rollback preserves concurrent patches to Y and inserted Z", async () => {
    const { queryClient } = createQueryClientTestHarness();
    const threadX = makeEntry({
      id: "thread-x",
      runtime: { displayStatus: "active", hostReconnectGraceExpiresAt: null },
      status: "active",
      updatedAt: 10,
    });
    const threadY = makeEntry({ id: "thread-y", status: "idle", title: "Y" });
    queryClient.setQueryData(threadQueryKey("thread-x"), makeThread(threadX));
    queryClient.setQueryData(LIST_KEY, [threadX, threadY]);

    const tx = await beginStopThreadTransaction({
      queryClient,
      requestedAt: 25,
      threadId: "thread-x",
    });

    const threadZ = makeEntry({ id: "thread-z", title: "Z" });
    queryClient.setQueryData<ThreadListEntry[]>(LIST_KEY, (rows = []) => [
      ...rows.map((r) =>
        r.id === "thread-y" ? { ...r, title: "Y Updated" } : r,
      ),
      threadZ,
    ]);

    rollbackStopThreadTransaction({
      queryClient,
      threadId: "thread-x",
      transaction: tx,
    });

    expect(queryClient.getQueryData(threadQueryKey("thread-x"))).toMatchObject({
      runtime: { displayStatus: "active" },
      status: "active",
      updatedAt: 10,
    });
    const list = queryClient.getQueryData<ThreadListEntry[]>(LIST_KEY);
    expect(list?.find((r) => r.id === "thread-x")).toMatchObject({
      runtime: { displayStatus: "active" },
      status: "active",
      updatedAt: 10,
    });
    expect(list?.find((r) => r.id === "thread-y")?.title).toBe("Y Updated");
    expect(list?.find((r) => r.id === "thread-z")?.title).toBe("Z");
  });

  it("archive-with-children rollback restores parent and descendants in order while keeping sibling Y and new Z", async () => {
    const { queryClient } = createQueryClientTestHarness();
    const parent = makeEntry({ id: "parent-1", title: "Parent" });
    const child = makeEntry({
      id: "child-1",
      parentThreadId: "parent-1",
      title: "Child",
    });
    const siblingY = makeEntry({ id: "thread-y", title: "Y" });
    queryClient.setQueryData(threadQueryKey("parent-1"), makeThread(parent));
    queryClient.setQueryData(threadQueryKey("child-1"), makeThread(child));
    queryClient.setQueryData(LIST_KEY, [parent, child, siblingY]);
    queryClient.setQueryData(
      sidebarNavigationQueryKey(),
      makeSidebar([parent, child, siblingY]),
    );

    const tx = await beginArchiveThreadAndChildrenTransaction({
      includeLive: true,
      queryClient,
      threadId: "parent-1",
    });

    const threadZ = makeEntry({ id: "thread-z", title: "Z" });
    queryClient.setQueryData<ThreadListEntry[]>(LIST_KEY, (rows = []) => [
      ...rows.map((r) => (r.id === "thread-y" ? { ...r, title: "Y Live" } : r)),
      threadZ,
    ]);

    rollbackArchiveThreadsTransaction({ queryClient, transaction: tx });

    const list = queryClient.getQueryData<ThreadListEntry[]>(LIST_KEY);
    expect(list?.map((r) => r.id)).toEqual([
      "parent-1",
      "child-1",
      "thread-y",
      "thread-z",
    ]);
    expect(list?.find((r) => r.id === "thread-y")?.title).toBe("Y Live");
    expect(
      queryClient.getQueryData<ThreadWithRuntime>(threadQueryKey("child-1"))
        ?.archivedAt,
    ).toBeNull();
  });

  it("unarchive rollback restores archived row inside paginated InfiniteData without touching sibling rows", async () => {
    const { queryClient } = createQueryClientTestHarness();
    const archivedKey = archivedThreadsListQueryKey({ projectId: "project-1" });
    const archivedX = makeEntry({
      archivedAt: 100,
      id: "thread-x",
      title: "Archived X",
    });
    const archivedY = makeEntry({
      archivedAt: 90,
      id: "thread-y",
      title: "Archived Y",
    });
    queryClient.setQueryData(threadQueryKey("thread-x"), makeThread(archivedX));
    queryClient.setQueryData<InfiniteData<ThreadListEntry[]>>(archivedKey, {
      pageParams: [null],
      pages: [[archivedX, archivedY]],
    });

    const tx = await beginUnarchiveThreadTransaction({
      queryClient,
      threadId: "thread-x",
    });

    const archivedZ = makeEntry({
      archivedAt: 110,
      id: "thread-z",
      title: "Archived Z",
    });
    queryClient.setQueryData<InfiniteData<ThreadListEntry[]>>(
      archivedKey,
      (existing) =>
        existing
          ? {
              ...existing,
              pages: [
                [
                  ...(existing.pages[0] ?? []).map((r) =>
                    r.id === "thread-y"
                      ? { ...r, title: "Archived Y Patched" }
                      : r,
                  ),
                  archivedZ,
                ],
              ],
            }
          : existing,
    );

    rollbackUnarchiveThreadTransaction({
      queryClient,
      threadId: "thread-x",
      transaction: tx,
    });

    const pages =
      queryClient.getQueryData<InfiniteData<ThreadListEntry[]>>(archivedKey)
        ?.pages ?? [];
    expect(pages[0]?.map((r) => r.id)).toEqual([
      "thread-x",
      "thread-y",
      "thread-z",
    ]);
    expect(pages[0]?.find((r) => r.id === "thread-y")?.title).toBe(
      "Archived Y Patched",
    );
    expect(
      queryClient.getQueryData<ThreadWithRuntime>(threadQueryKey("thread-x"))
        ?.archivedAt,
    ).toBe(100);
  });

  it("read-state rollback restores lastReadAt while preserving sibling patches", async () => {
    const { queryClient } = createQueryClientTestHarness();
    const threadX = makeEntry({
      id: "thread-x",
      lastReadAt: null,
      latestAttentionAt: 50,
    });
    const threadY = makeEntry({ id: "thread-y", title: "Y" });
    queryClient.setQueryData(threadQueryKey("thread-x"), makeThread(threadX));
    queryClient.setQueryData(LIST_KEY, [threadX, threadY]);

    const tx = await beginThreadReadStateTransaction({
      lastReadAt: 100,
      queryClient,
      threadId: "thread-x",
    });

    queryClient.setQueryData<ThreadListEntry[]>(LIST_KEY, (rows = []) =>
      rows.map((r) => (r.id === "thread-y" ? { ...r, title: "Y Patched" } : r)),
    );

    rollbackThreadReadStateTransaction({
      queryClient,
      threadId: "thread-x",
      transaction: tx,
    });

    expect(
      queryClient.getQueryData<ThreadWithRuntime>(threadQueryKey("thread-x"))
        ?.lastReadAt,
    ).toBeNull();
    const list = queryClient.getQueryData<ThreadListEntry[]>(LIST_KEY);
    expect(list?.find((r) => r.id === "thread-x")?.lastReadAt).toBeNull();
    expect(list?.find((r) => r.id === "thread-y")?.title).toBe("Y Patched");
  });

  it("overlapping transactions on one thread do not clobber a newer write on rollback", async () => {
    const { queryClient } = createQueryClientTestHarness();
    const threadX = makeEntry({ id: "thread-x", title: "V0" });
    queryClient.setQueryData(threadQueryKey("thread-x"), makeThread(threadX));
    queryClient.setQueryData(LIST_KEY, [threadX]);

    const tx1 = await beginThreadMetadataTransaction({
      queryClient,
      threadId: "thread-x",
      title: "V1",
    });
    const tx2 = await beginThreadMetadataTransaction({
      queryClient,
      threadId: "thread-x",
      title: "V2",
    });

    // Earlier tx1 fails and rolls back; V2 must remain intact.
    rollbackThreadListMutationTransaction({
      queryClient,
      threadId: "thread-x",
      transaction: tx1,
    });
    expect(
      queryClient.getQueryData<ThreadWithRuntime>(threadQueryKey("thread-x"))
        ?.title,
    ).toBe("V2");

    // Later tx2 fails and rolls back to V1.
    rollbackThreadListMutationTransaction({
      queryClient,
      threadId: "thread-x",
      transaction: tx2,
    });
    expect(
      queryClient.getQueryData<ThreadWithRuntime>(threadQueryKey("thread-x"))
        ?.title,
    ).toBe("V1");
  });

  it("exact-key rollback does not cross-contaminate project lists with a global list's previous value", async () => {
    const { queryClient } = createQueryClientTestHarness();
    const globalKey = threadListQueryKey({ archived: false });
    const projectKey = threadListQueryKey({
      archived: false,
      projectId: "project-1",
    });

    const staleGlobalRow = makeEntry({
      id: "thread-x",
      runtime: { displayStatus: "idle", hostReconnectGraceExpiresAt: null },
      status: "idle",
      updatedAt: 10,
    });
    const freshProjectRow = makeEntry({
      id: "thread-x",
      runtime: { displayStatus: "active", hostReconnectGraceExpiresAt: null },
      status: "active",
      updatedAt: 20,
    });
    queryClient.setQueryData(globalKey, [staleGlobalRow]);
    queryClient.setQueryData(projectKey, [freshProjectRow]);

    const tx = await beginStopThreadTransaction({
      queryClient,
      requestedAt: 50,
      threadId: "thread-x",
    });

    rollbackStopThreadTransaction({
      queryClient,
      threadId: "thread-x",
      transaction: tx,
    });

    expect(
      queryClient.getQueryData<ThreadListEntry[]>(globalKey)?.[0],
    ).toMatchObject({ status: "idle", updatedAt: 10 });
    expect(
      queryClient.getQueryData<ThreadListEntry[]>(projectKey)?.[0],
    ).toMatchObject({ status: "active", updatedAt: 20 });
  });

  it("refetchFailedActiveQueryKeys only refetches errored active queries that are idle (not already fetching)", async () => {
    const { queryClient } = createQueryClientTestHarness();
    const keyIdle = ["test-errored-idle"] as const;
    const keyFetching = ["test-errored-fetching"] as const;

    let idleAttempts = 0;
    const idleRecovered = Promise.withResolvers<void>();
    const idleFn = vi.fn(async () => {
      idleAttempts += 1;
      if (idleAttempts === 1) {
        throw new Error("boom");
      }
      idleRecovered.resolve();
      return "recovered";
    });
    const idleObserver = new QueryObserver(queryClient, {
      queryFn: idleFn,
      queryKey: keyIdle,
      retry: false,
    });
    const stopIdle = idleObserver.subscribe(() => {});

    let fetchingAttempts = 0;
    const resolvers: Array<() => void> = [];
    const fetchingFn = vi.fn(() => {
      fetchingAttempts += 1;
      if (fetchingAttempts === 1) {
        return Promise.reject(new Error("boom"));
      }
      return new Promise<string>((resolve) => {
        resolvers.push(() => resolve("in-flight-ok"));
      });
    });
    const fetchingObserver = new QueryObserver(queryClient, {
      queryFn: fetchingFn,
      queryKey: keyFetching,
      retry: false,
    });
    const stopFetching = fetchingObserver.subscribe(() => {});

    // Wait for both initial failures to settle.
    await vi.waitFor(() => {
      expect(queryClient.getQueryState(keyIdle)?.status).toBe("error");
      expect(queryClient.getQueryState(keyFetching)?.status).toBe("error");
    });

    // Start an in-flight refetch on keyFetching so its status is still "error" while fetchStatus is "fetching".
    void queryClient.refetchQueries({ queryKey: keyFetching });
    expect(queryClient.getQueryState(keyFetching)?.fetchStatus).toBe(
      "fetching",
    );
    expect(fetchingFn).toHaveBeenCalledTimes(2);

    refetchFailedActiveQueryKeys({
      queryClient,
      queryKeys: [keyIdle, keyFetching],
    });

    await idleRecovered.promise;
    expect(idleFn).toHaveBeenCalledTimes(2);
    // Must not have cancelled/restarted the already-fetching query.
    expect(fetchingFn).toHaveBeenCalledTimes(2);

    resolvers.shift()?.();
    stopIdle();
    stopFetching();
  });

  it("keyboard-settings rollback restores prior overrides on matching dataUpdateCount and skips when fenced", async () => {
    const { queryClient } = createQueryClientTestHarness();
    const key = systemConfigQueryKey();
    const baseConfig = makeSystemConfig();
    queryClient.setQueryData(key, baseConfig);

    const nextOverrides: SystemConfigResponse["keybindingOverrides"] = [
      {
        command: "thread.new",
        shortcut: {
          alt: false,
          control: false,
          key: "n",
          meta: false,
          mod: true,
          shift: true,
        },
      },
    ];
    const tx = await beginKeyboardSettingsCacheTransaction({
      overrides: nextOverrides,
      queryClient,
    });
    expect(
      queryClient.getQueryData<SystemConfigResponse>(key)?.keybindingOverrides,
    ).toEqual(nextOverrides);

    rollbackKeyboardSettingsCacheTransaction({ queryClient, transaction: tx });
    expect(
      queryClient.getQueryData<SystemConfigResponse>(key)?.keybindingOverrides,
    ).toEqual(baseConfig.keybindingOverrides);

    // Concurrent update fence: a newer config write must not be reverted.
    const tx2 = await beginKeyboardSettingsCacheTransaction({
      overrides: nextOverrides,
      queryClient,
    });
    const newerOverrides: SystemConfigResponse["keybindingOverrides"] = [
      {
        command: "thread.new",
        shortcut: {
          alt: true,
          control: false,
          key: "n",
          meta: false,
          mod: false,
          shift: false,
        },
      },
    ];
    queryClient.setQueryData<SystemConfigResponse>(key, (cur) =>
      cur ? { ...cur, keybindingOverrides: newerOverrides } : cur,
    );

    rollbackKeyboardSettingsCacheTransaction({ queryClient, transaction: tx2 });
    expect(
      queryClient.getQueryData<SystemConfigResponse>(key)?.keybindingOverrides,
    ).toEqual(newerOverrides);
  });
});
