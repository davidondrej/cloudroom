// @vitest-environment jsdom

import { QueryClient } from "@tanstack/react-query";
import type { SidebarBootstrapResponse } from "@cloudroom/server-contract";
import { afterEach, describe, expect, it } from "vitest";
import { makeThreadListEntry } from "@cloudroom/test-helpers/domain-fixtures";
import { sidebarNavigationQueryKey } from "@/hooks/queries/query-keys";
import {
  makeProjectWithThreadsResponse,
  makeSidebarBootstrapResponse,
} from "@/test/fixtures/projects";
import { findSidebarNavigationThreadPlaceholder } from "./query-cache";

const PROJECT_ID = "proj_bb";

function bootstrap(threadIds: string[]): SidebarBootstrapResponse {
  return makeSidebarBootstrapResponse({
    projects: [
      makeProjectWithThreadsResponse({
        id: PROJECT_ID,
        threads: threadIds.map((id) =>
          makeThreadListEntry({ id, projectId: PROJECT_ID }),
        ),
      }),
    ],
  });
}

afterEach(() => {
  window.localStorage.clear();
});

describe("findSidebarNavigationThreadPlaceholder", () => {
  it("resolves from the live sidebar navigation cache", () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(
      sidebarNavigationQueryKey(),
      bootstrap(["thr_live"]),
    );

    expect(
      findSidebarNavigationThreadPlaceholder(queryClient, "thr_live")?.id,
    ).toBe("thr_live");
  });

  it("does not resolve a thread from a stored sidebar bootstrap", () => {
    window.localStorage.setItem(
      "room.sidebar-bootstrap.1",
      JSON.stringify(bootstrap(["thr_persisted"])),
    );

    expect(
      findSidebarNavigationThreadPlaceholder(new QueryClient(), "thr_persisted"),
    ).toBeUndefined();
  });

  it("returns nothing for an unknown or empty thread id", () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(
      sidebarNavigationQueryKey(),
      bootstrap(["thr_live"]),
    );

    expect(
      findSidebarNavigationThreadPlaceholder(queryClient, "thr_missing"),
    ).toBeUndefined();
    expect(
      findSidebarNavigationThreadPlaceholder(queryClient, ""),
    ).toBeUndefined();
  });
});
