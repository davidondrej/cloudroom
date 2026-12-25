// @vitest-environment jsdom

import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { SidebarBootstrapResponse } from "@cloudroom/server-contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpError, request } from "@/lib/net/http";
import { makeThreadListEntry } from "@cloudroom/test-helpers/domain-fixtures";
import { createQueryClientTestHarness } from "@/test/queryClientTestHarness";
import { useSidebarNavigation } from "./sidebar-navigation-query";
import {
  makeProjectWithThreadsResponse,
  makeSidebarBootstrapResponse,
} from "@/test/fixtures/projects";

vi.mock("@/lib/net/http", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/net/http")>();
  return { ...actual, request: vi.fn() };
});

vi.mock("@/lib/net/api-client", () => ({
  apiClient: { "sidebar-bootstrap": { $get: vi.fn(() => ({})) } },
}));

vi.mock("@/hooks/useRealtimeSubscription", () => ({
  useEnvironmentListRealtimeSubscription: vi.fn(),
  useHostListRealtimeSubscription: vi.fn(),
  useProjectListRealtimeSubscription: vi.fn(),
  useThreadListRealtimeSubscription: vi.fn(),
}));

const SIDEBAR_CACHE_KEY = "room.sidebar-bootstrap.1";

// H1/H38 regression: a reused browser profile must never render its cached
// `hello` row, even while the live sidebar bootstrap is still in flight.

const PERSONAL_PROJECT: SidebarBootstrapResponse["personalProject"] =
  makeProjectWithThreadsResponse({
    id: "proj_personal",
    kind: "personal",
    name: "Personal",
    createdAt: 1,
    updatedAt: 1,
  });

const EMPTY_BOOTSTRAP: SidebarBootstrapResponse = makeSidebarBootstrapResponse({
  projects: [
    makeProjectWithThreadsResponse({
      id: "proj_felt",
      kind: "standard",
      name: "Felt walk",
      createdAt: 1,
      updatedAt: 1,
    }),
  ],
  personalProject: PERSONAL_PROJECT,
});

const HELLO_BOOTSTRAP: SidebarBootstrapResponse = makeSidebarBootstrapResponse({
  projects: [
    makeProjectWithThreadsResponse({
      id: "proj_felt",
      kind: "standard",
      name: "Felt walk",
      createdAt: 1,
      updatedAt: 1,
      threads: [
        makeThreadListEntry({
          id: "thr_hello",
          projectId: "proj_felt",
          title: "hello",
        }),
      ],
    }),
  ],
  personalProject: PERSONAL_PROJECT,
});

const pendingForever = () => new Promise<never>(() => {});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

function sidebarTitles(data: SidebarBootstrapResponse | undefined): string[] {
  if (!data) return [];
  return [
    ...data.projects.flatMap((project) =>
      project.threads.map((thread) => thread.title ?? ""),
    ),
    ...data.personalProject.threads.map((thread) => thread.title ?? ""),
  ];
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  window.localStorage.clear();
});

describe("useSidebarNavigation", () => {
  it("never shows a stored hello row while the live bootstrap is pending", async () => {
    window.localStorage.setItem(SIDEBAR_CACHE_KEY, JSON.stringify(HELLO_BOOTSTRAP));
    const live = deferred<SidebarBootstrapResponse>();
    vi.mocked(request).mockImplementation(() => live.promise);

    const harness = createQueryClientTestHarness();
    const { result } = renderHook(() => useSidebarNavigation(), {
      wrapper: harness.wrapper,
    });

    expect(result.current.data).toBeUndefined();
    expect(result.current.isPlaceholderData).toBe(false);
    expect(result.current.isPending).toBe(true);
    expect(sidebarTitles(result.current.data)).not.toContain("hello");

    await act(async () => live.resolve(EMPTY_BOOTSTRAP));

    await waitFor(() => expect(result.current.data).toEqual(EMPTY_BOOTSTRAP));
    expect(sidebarTitles(result.current.data)).not.toContain("hello");
  });

  it("shows server truth after a stored hello row and never writes the cache back", async () => {
    window.localStorage.setItem(SIDEBAR_CACHE_KEY, JSON.stringify(HELLO_BOOTSTRAP));
    vi.mocked(request).mockResolvedValue(EMPTY_BOOTSTRAP);

    const harness = createQueryClientTestHarness();
    const { result } = renderHook(() => useSidebarNavigation(), {
      wrapper: harness.wrapper,
    });

    await waitFor(() => expect(result.current.data).toEqual(EMPTY_BOOTSTRAP));
    expect(sidebarTitles(result.current.data)).not.toContain("hello");
    expect(window.localStorage.getItem(SIDEBAR_CACHE_KEY)).not.toBeNull();
  });

  it("keeps a cold profile empty until the server answers", async () => {
    vi.mocked(request).mockImplementation(pendingForever);
    const harness = createQueryClientTestHarness();
    const { result } = renderHook(() => useSidebarNavigation(), {
      wrapper: harness.wrapper,
    });

    expect(result.current.data).toBeUndefined();
    expect(result.current.isPlaceholderData).toBe(false);
    expect(result.current.isPending).toBe(true);
    expect(sidebarTitles(result.current.data)).toEqual([]);
  });

  it("shows an empty error state instead of stored rows after an auth failure", async () => {
    window.localStorage.setItem(SIDEBAR_CACHE_KEY, JSON.stringify(HELLO_BOOTSTRAP));
    vi.mocked(request).mockRejectedValue(
      new HttpError({ status: 401, message: "Unauthorized" }),
    );

    const harness = createQueryClientTestHarness();
    const { result } = renderHook(() => useSidebarNavigation(), {
      wrapper: harness.wrapper,
    });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.data).toBeUndefined();
    expect(sidebarTitles(result.current.data)).not.toContain("hello");
  });
});
