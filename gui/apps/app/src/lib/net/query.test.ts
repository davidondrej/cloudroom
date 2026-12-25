// @vitest-environment jsdom

import { QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SIDEBAR_NAVIGATION_QUERY_KEY } from "@/hooks/queries/query-keys";
import { HttpError } from "./http";
import { createAppQueryClient } from "./query";

describe("createAppQueryClient", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("clears the sidebar query and old rows on an auth failure, keeping local drafts", async () => {
    const queryClient = createAppQueryClient({
      defaultOptions: {
        queries: {
          retry: false,
        },
      },
      showMutationErrorToasts: false,
    });
    window.localStorage.setItem("room.sidebar-bootstrap.1", "{}");
    window.localStorage.setItem(
      "cloudroom-draft-edit:thr_1:msg_1:abc:0",
      "{}",
    );
    queryClient.setQueryData([SIDEBAR_NAVIGATION_QUERY_KEY], {
      projects: [{ name: "Cached hello" }],
    });

    const observer = new QueryObserver(queryClient, {
      queryKey: [SIDEBAR_NAVIGATION_QUERY_KEY],
      queryFn: async () => {
        throw new HttpError({ status: 401, message: "Unauthorized" });
      },
      retry: false,
      staleTime: 0,
    });
    const unsubscribe = observer.subscribe(() => {});

    await vi.waitFor(() => {
      expect(observer.getCurrentResult().isError).toBe(true);
    });

    expect(
      queryClient.getQueryData([SIDEBAR_NAVIGATION_QUERY_KEY]),
    ).toBeUndefined();
    expect(window.localStorage.getItem("room.sidebar-bootstrap.1")).toBeNull();
    expect(
      window.localStorage.getItem("cloudroom-draft-edit:thr_1:msg_1:abc:0"),
    ).not.toBeNull();

    unsubscribe();
    queryClient.unmount();
    queryClient.clear();
  });
});
