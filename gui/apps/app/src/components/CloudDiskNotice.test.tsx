// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";

const clearDisk = vi.hoisted(() => vi.fn(async () => ({ freedBytes: 1e9 })));
vi.mock("@/lib/net/sdk", () => ({ sdk: { cloudroom: { clearDisk } } }));
vi.mock("@/hooks/queries/cloudroom-queries", () => ({ useCloudroomAccount: () => ({}), useStoringAccount: () => undefined }));
vi.mock("@/hooks/queries/thread-queries", () => ({ useThread: () => ({}) }));
import { CloudDiskNotice } from "./CloudDiskNotice";

it("asks before clearing while the agent works or after a clear, and a quick second click or a stale ask doesn't answer (#4169)", async () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  const client = new QueryClient();
  let refreshed = () => {};
  let refreshing = Promise.withResolvers<void>();
  vi.spyOn(client, "invalidateQueries").mockImplementation(() => new Promise((done) => { refreshed = done; refreshing.resolve(); }));
  const settle = async () => { await act(async () => { await refreshing.promise; }); refreshing = Promise.withResolvers<void>(); await act(async () => refreshed()); };
  const click = (name: RegExp, ms = 0) => act(async () => { vi.advanceTimersByTime(ms); fireEvent.click(screen.getByRole("button", { name })); });
  // Both places are always there, and the notice shows in one: a low disk above the composer, a full one in the chat.
  const notice = (paused: boolean) => <QueryClientProvider client={client}>{[false, true].map((chat) => <CloudDiskNotice key={String(chat)} chat={chat} threadId="thr_1" disk={{ paused, reason: "disk_capacity", usedBytes: 45e9, totalBytes: 50e9 }} />)}</QueryClientProvider>;
  const show = (paused: boolean) => render(notice(paused));
  const first = show(false);
  await click(/Clear caches/);
  first.rerender(notice(true)); // low → full → low while the thread stays open: the old ask doesn't count
  first.rerender(notice(false));
  await click(/Clear caches/, 600);
  expect(clearDisk).not.toHaveBeenCalled();
  await click(/node_modules/, 70); // a quick second click
  expect(clearDisk).not.toHaveBeenCalled();
  await click(/node_modules/, 600);
  expect(clearDisk).toHaveBeenCalledOnce();
  expect(screen.getByRole("button", { name: /Clearing/ })).toHaveProperty("disabled", true); // until the disk status refreshes
  await settle();
  first.unmount();
  const second = show(true);
  await click(/Clear caches/);
  expect(clearDisk).toHaveBeenCalledTimes(2);
  await settle();
  expect(client.invalidateQueries).toHaveBeenCalledTimes(2);
  await screen.findByRole("button", { name: /Clear caches/ });
  await click(/Clear caches/); // still says paused after the clear: asks first
  expect(clearDisk).toHaveBeenCalledTimes(2);
  second.unmount();
  show(true);
  clearDisk.mockRejectedValueOnce(new Error("down"));
  await click(/Clear caches/);
  expect(clearDisk).toHaveBeenCalledTimes(3);
  await settle();
  expect(client.invalidateQueries).toHaveBeenCalledTimes(3);
  await screen.findByRole("button", { name: /Clear caches/ });
  await click(/Clear caches/); // a failed clear doesn't add a confirmation
  expect(clearDisk).toHaveBeenCalledTimes(4);
  vi.useRealTimers();
});
