// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { systemRow } from "@/test/fixtures/thread-timeline-rows";

const h = vi.hoisted(() => ({ retry: vi.fn(async () => ({})), openUrl: vi.fn() }));
vi.mock("@/hooks/queries/cloudroom-queries", () => ({ useCloudroomAccount: () => ({ data: { plan: "free" } }) }));
vi.mock("@/lib/net/sdk", () => ({ sdk: { threads: { retry: h.retry } } }));
vi.mock("@/lib/shell/surface", () => ({ fetchWithAppSurface: async () => new Response() }));
vi.mock("@/lib/links/open-url", () => ({ openUrlInExternalBrowser: h.openUrl }));

import { OutOfCreditsRow } from "./OutOfCreditsRow";

afterEach(() => {
  cleanup();
  h.retry.mockClear();
  h.openUrl.mockClear();
});

it("sells $20 of credits, then continues the task, even after leaving the thread", async () => {
  const row = systemRow({ id: "row", threadId: "thr_1", systemKind: "error" });
  const show = () => render(<QueryClientProvider client={new QueryClient()}><OutOfCreditsRow row={row}>Another agent</OutOfCreditsRow></QueryClientProvider>);
  show();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(h.retry).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByRole("button", { name: "Add $20" }));
  expect(h.openUrl).toHaveBeenCalledWith("https://www.cloudroom.dev/billing?buy=20000&from=credits_empty");

  cleanup();
  show();
  expect(screen.queryByRole("button", { name: "Add $20" })).toBeNull();
  expect(screen.getByText(/Another agent/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  await waitFor(() => expect(h.retry).toHaveBeenCalledTimes(2));
  expect(h.retry).toHaveBeenLastCalledWith({ threadId: "thr_1", reason: "Credits added" });
});

it("supports custom prompt tag, copy, and Cloud retry callback for free_cap", () => {
  const onRetry = vi.fn();
  const row = systemRow({ id: "row-free-cap", threadId: "thr_2", systemKind: "error" });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <OutOfCreditsRow
        row={row}
        prompt="free_cap"
        title="Cloudroom's free usage for today is used up"
        description="It's back at midnight UTC."
        onRetry={onRetry}
      />
    </QueryClientProvider>,
  );
  expect(screen.getByText("Cloudroom's free usage for today is used up")).toBeTruthy();
  expect(screen.getByText("It's back at midnight UTC.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /Upgrade to Pro/ }));
  expect(h.openUrl).toHaveBeenCalledWith("https://www.cloudroom.dev/billing?from=free_cap");
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  expect(onRetry).toHaveBeenCalledOnce();
  expect(h.retry).not.toHaveBeenCalled();
});
