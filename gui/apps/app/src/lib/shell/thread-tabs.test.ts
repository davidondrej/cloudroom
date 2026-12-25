// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import { RoomHttpError } from "@cloudroom/sdk/browser";
import type { ThreadTab, ThreadTabsResponse } from "@cloudroom/server-contract";
import { createElement, type PropsWithChildren } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { appToast } from "@/components/ui/app-toast";
import { getCachedThreadTabs, setCachedThreadTabs } from "@/hooks/cache-owners/thread-tabs-cache-owner";
import { useThreadTabs } from "@/hooks/queries/thread-tabs-query";
import {
  hasPendingThreadTabsWrite,
  onThreadTabsWritesDone,
  scheduleLocalThreadTabsMigration,
  scheduleThreadTabsPersistence,
} from "./thread-tabs";

const server = vi.hoisted(() => ({ get: vi.fn(), update: vi.fn() }));
vi.mock("@/lib/net/sdk", async (original) => ({
  ...(await original<object>()),
  sdk: { threads: { tabs: server } },
}));

type Tab = Extract<ThreadTab, { kind: "browser" }>;
const tab = (id: string, title = id): Tab => ({ kind: "browser", id, title, url: "", environmentId: null });
const tabs = (names: string) => names.split(" ").filter(Boolean).map((name) => tab(name));
const names = (list: readonly ThreadTab[]) => list.map(({ id }) => id).join(" ");

let queryClient: QueryClient;
const save = (before: readonly Tab[], after: readonly Tab[]) =>
  scheduleThreadTabsPersistence({ queryClient, threadId: "t", previousTabs: before, tabs: after });
const isSaving = () => hasPendingThreadTabsWrite(queryClient, "t");
const settled = () => vi.waitFor(() => expect(isSaving()).toBe(false));

beforeEach(() => {
  vi.restoreAllMocks();
  queryClient = new QueryClient();
  server.get.mockReset();
  server.update.mockReset().mockImplementation(
    async (sent: { expectedRevision: number; tabs: ThreadTab[] }): Promise<ThreadTabsResponse> => ({
      revision: sent.expectedRevision + 1,
      tabs: sent.tabs,
    }),
  );
});

it.each([
  { what: "a closed tab", other: "a b c", before: "a b", after: "a", saved: "a c" },
  { what: "a new tab, before the tab that follows it", other: "x a b", before: "a b", after: "a new b", saved: "x a new b" },
  { what: "a new tab, but none that the other window closed", other: "a", before: "a b", after: "a b new", saved: "a new" },
  { what: "a new order, around tabs from the other window", other: "a x b", before: "a b", after: "b a", saved: "b x a" },
])("saves $what and keeps the other window's changes", async ({ other, before, after, saved }) => {
  setCachedThreadTabs(queryClient, "t", { revision: 4, tabs: tabs(other) });
  save(tabs(before), tabs(after));
  await settled();
  expect(server.update).toHaveBeenCalledOnce();
  expect(server.update.mock.lastCall?.[0]).toMatchObject({ threadId: "t", expectedRevision: 4 });
  expect(names(getCachedThreadTabs(queryClient, "t")?.tabs ?? [])).toBe(saved);
});

it("keeps the other window's title of a tab that did not change here, and skips a needless save", async () => {
  setCachedThreadTabs(queryClient, "t", { revision: 1, tabs: [tab("a", "Theirs"), tab("b")] });
  save([tab("a"), tab("b")], [tab("a"), tab("b", "Mine")]);
  await settled();
  expect(getCachedThreadTabs(queryClient, "t")?.tabs).toEqual([tab("a", "Theirs"), tab("b", "Mine")]);
  save(tabs("a b c"), tabs("a b"));
  await settled();
  expect(server.update).toHaveBeenCalledOnce();
});

it("saves one change at a time, each on top of the one before", async () => {
  server.get.mockResolvedValue({ revision: 7, tabs: tabs("a") });
  let answer = (_response: ThreadTabsResponse) => {};
  const firstSave = new Promise<void>((started) => {
    server.update.mockImplementationOnce(() => {
      started();
      return new Promise((resolve) => (answer = resolve));
    });
  });
  const done = vi.fn();
  onThreadTabsWritesDone(queryClient, "t", done);
  save(tabs("a"), tabs("a b"));
  save(tabs("a b"), tabs("a b c"));
  await firstSave;
  expect(isSaving()).toBe(true);
  answer({ revision: 8, tabs: tabs("a b") });
  await settled();
  expect(done).toHaveBeenCalledOnce();
  expect(server.get).toHaveBeenCalledOnce();
  expect(server.update.mock.calls.map(([sent]) => [sent.expectedRevision, names(sent.tabs)])).toEqual([
    [7, "a b"],
    [8, "a b c"],
  ]);
});

it.each(["get", "update"] as const)("ignores a late answer to %s when a newer revision arrived meanwhile", async (slow) => {
  if (slow === "update") setCachedThreadTabs(queryClient, "t", { revision: 1, tabs: tabs("a") });
  server[slow].mockImplementationOnce(async () => {
    setCachedThreadTabs(queryClient, "t", { revision: 5, tabs: tabs("a b theirs") });
    return { revision: 2, tabs: tabs("a b") };
  });
  save(tabs("a"), tabs("a b"));
  await settled();
  expect(getCachedThreadTabs(queryClient, "t")?.revision).toBe(5);
  save(tabs("a b"), tabs("a b c"));
  await settled();
  const sent = server.update.mock.lastCall?.[0];
  expect([sent.expectedRevision, names(sent.tabs)]).toEqual([5, "a b theirs c"]);
});

it("loads the tabs again after a failed save, and stays silent when another window was faster", async () => {
  const toast = vi.spyOn(appToast, "error").mockReturnValue("");
  const conflict = new RoomHttpError({ status: 409, code: "thread_tabs_conflict", message: "", body: null });
  for (const [error, toasts] of [[conflict, 0], [new Error("Offline"), 1]] as const) {
    setCachedThreadTabs(queryClient, "t", { revision: 1, tabs: tabs("old") });
    server.get.mockResolvedValue({ revision: 2, tabs: tabs("fresh") });
    server.update.mockRejectedValueOnce(error);
    save([], tabs("a"));
    save(tabs("a"), tabs("a b"));
    await settled();
    expect(toast).toHaveBeenCalledTimes(toasts);
    expect(names(getCachedThreadTabs(queryClient, "t")?.tabs ?? [])).toBe("fresh b");
  }
});

it("keeps newer tabs when the panel's slow read answers late, but follows a restored server after a conflict", async () => {
  let answerRead = (_response: ThreadTabsResponse) => {};
  server.get.mockReturnValueOnce(new Promise((resolve) => (answerRead = resolve)));
  const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client: queryClient }, children);
  const { result } = renderHook(() => useThreadTabs("t"), { wrapper });
  server.get.mockResolvedValue({ revision: 1, tabs: tabs("a") });
  save(tabs("a"), tabs("a b"));
  await settled();
  answerRead({ revision: 1, tabs: tabs("a") });
  await vi.waitFor(() => expect(result.current.fetchStatus).toBe("idle"));
  expect(result.current.data).toEqual({ revision: 2, tabs: tabs("a b") });

  server.update.mockRejectedValueOnce(new RoomHttpError({ status: 409, code: "thread_tabs_conflict", message: "", body: null }));
  save(tabs("a b"), tabs("a b c"));
  await vi.waitFor(() => expect(result.current.data).toEqual({ revision: 1, tabs: tabs("a") }));
});

it("sends all of this window's tabs while the server has never saved any", async () => {
  server.get.mockResolvedValue({ revision: 0, tabs: [] });
  save(tabs("x y"), tabs("x z y"));
  save(tabs("x z y"), tabs("x z y w"));
  scheduleLocalThreadTabsMigration({ queryClient, threadId: "t", tabs: tabs("x y") });
  await settled();
  expect(server.update.mock.calls.map(([sent]) => [sent.expectedRevision, names(sent.tabs)])).toEqual([
    [0, "x z y"],
    [1, "x z y w"],
  ]);
});
