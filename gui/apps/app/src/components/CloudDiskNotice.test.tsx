// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";

const calls = vi.hoisted(() => [] as string[]);
const disk = vi.hoisted(() => ({ use: { folders: [{ path: "/code/app/exports", bytes: 9.4e9, cache: false }], cacheBytes: 0 }, status: "idle" }));
const send = vi.hoisted(() => vi.fn(async (_message: { input: { text: string }[] }) => { calls.push("send"); }));
vi.mock("@/lib/net/sdk", () => ({ sdk: { threads: { send }, cloudroom: {
  diskUse: async () => disk.use,
  clearDisk: async () => { calls.push("clear"); return { freedBytes: 4.1e9 }; },
} } }));
vi.mock("@/hooks/queries/cloudroom-queries", () => ({ useCloudroomAccount: () => ({}), useStoringAccount: () => undefined }));
vi.mock("@/hooks/queries/thread-queries", () => ({ useThread: () => ({ data: { latestAttentionAt: 1, runtime: { displayStatus: disk.status } } }) }));
import { CloudDiskNotice } from "./CloudDiskNotice";

it("lists what fills the disk, offers to clear caches only when that helps, and else has the agent clean up", async () => {
  const click = (name: string | RegExp) => act(async () => { fireEvent.click(await screen.findByRole("button", { name })); });
  // Both places are always there, and the notice shows in one: a low disk above the composer, a full one in the chat.
  const notice = (paused: boolean, client = new QueryClient()) => (<QueryClientProvider client={client}>{[false, true].map((chat) => <CloudDiskNotice key={String(chat)} chat={chat} threadId="thr_1" disk={{ paused, reason: "disk_capacity", usedBytes: 28.3e9, totalBytes: 33.7e9 }} />)}</QueryClientProvider>);
  const client = new QueryClient(), show = (paused: boolean) => render(notice(paused, client));

  const first = show(false);
  await screen.findByText("Cloud disk 84% full");
  await click("Free up space");
  await screen.findByText("app/exports");
  expect(screen.queryByRole("button", { name: /caches/ })).toBeNull(); // nothing to clear, so no button that does nothing
  await click("Let the agent clean up");
  expect(calls).toEqual(["send"]);
  expect(send.mock.lastCall![0].input[0]!.text).toContain("- `/code/app/exports`: 9.4 GB");
  await screen.findByText("Your agent is making room");
  for (disk.status of ["active", "idle"]) first.rerender(notice(false, client)); // stopped: no reply ever comes
  await screen.findByRole("button", { name: "Free up space" });
  cleanup();

  disk.use = { folders: [{ path: "/code/app/node_modules", bytes: 4.1e9, cache: true }], cacheBytes: 4.1e9 };
  show(false);
  await click("Free up space");
  await click("Clear 4.1 GB of caches");
  expect(calls).toEqual(["send", "clear"]);
  cleanup();

  // A full disk pauses the agent, so caches make room for it first.
  show(true);
  await click("Free up space");
  await click("Let the agent clean up");
  expect(calls).toEqual(["send", "clear", "clear", "send"]);
});

it("shows one card however often the chat renders, none once there is room, and starts over for each thread (#5206)", async () => {
  cleanup();
  // In the chat it sits after the (empty) usage limit row and before the GitHub login row, which keeps the thread's key.
  const LoginRow = (_: { threadId: string }) => null, client = new QueryClient(), count = () => screen.queryAllByRole("alert").length;
  const ui = (threadId: string, usedBytes: number | null, paused = true) => (<QueryClientProvider client={client}>
    {null}
    {usedBytes !== null && <CloudDiskNotice chat={paused} threadId={threadId} disk={{ paused, reason: "disk_capacity", usedBytes, totalBytes: 33.7e9 }} />}
    <LoginRow key={threadId} threadId={threadId} />
  </QueryClientProvider>);
  const view = render(ui("thr_1", 33.6e9));
  for (let used = 1; used <= 5; used++) view.rerender(ui("thr_1", 33.6e9 + used));
  expect(count()).toBe(1);
  view.rerender(ui("thr_1", null)); // the disk recovered
  expect(count()).toBe(0);

  view.rerender(ui("thr_1", 28.3e9, false));
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Dismiss" })); });
  view.rerender(ui("thr_1", 28.4e9, false));
  expect(count()).toBe(0);
  view.rerender(ui("thr_2", 28.4e9, false));
  expect(count()).toBe(1);
});
