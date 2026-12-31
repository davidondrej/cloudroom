// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ThreadListEntry } from "@cloudroom/domain";
import { makeThreadListEntry } from "@cloudroom/test-helpers/domain-fixtures";
import { SubagentLine } from "./SubagentLine";

const stop = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/mutations/thread-runtime-mutations", () => ({
  useStopThread: () => ({ mutate: stop }),
}));

afterEach(() => {
  cleanup();
  stop.mockClear();
});

/** Started at `from`; a finished one ended at `to`. */
const child = (
  title: string,
  state: "working" | "waiting" | "done" | "failed",
  from = 1_000,
  to = 60_000,
) => {
  const status =
    state === "failed" ? "error" : state === "done" ? "idle" : "active";
  return makeThreadListEntry({
    id: `thr_${title}`,
    title,
    parentThreadId: "thr_parent",
    createdAt: from,
    latestAttentionAt: status === "active" ? from : to,
    updatedAt: status === "active" ? from : to,
    status,
    hasPendingInteraction: state === "waiting",
    runtime: { displayStatus: status, hostReconnectGraceExpiresAt: null },
  });
};

const show = (childThreads: ThreadListEntry[]) =>
  render(<SubagentLine childThreads={childThreads} sentAt={0} />);

describe("SubagentLine", () => {
  it("shows nothing without a live subagent, and ignores forks", () => {
    const fork = { ...child("fork", "working"), originKind: "fork" as const };
    expect(show([fork, child("hooks", "done")]).container.firstChild).toBeNull();
  });

  it("folds an open list when the user sends, and stays in the chat", () => {
    const agents = [child("hooks", "working"), child("sidebar", "working")];
    const { rerender } = show(agents);
    const toggle = screen.getByRole("button", { name: /2 agents working/ });
    fireEvent.click(toggle);
    // New data alone, as when the main agent wakes by itself, folds nothing.
    rerender(<SubagentLine childThreads={[...agents]} sentAt={0} />);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    rerender(<SubagentLine childThreads={agents} sentAt={5} />);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
  });

  it("leaves once every subagent is back", () => {
    const { container, rerender } = show([child("hooks", "working")]);
    rerender(<SubagentLine childThreads={[child("hooks", "done")]} sentAt={0} />);
    expect(container.firstElementChild!.hasAttribute("inert")).toBe(true);
  });

  it("opens a lone agent directly, also when its computer is offline", () => {
    const offline = makeThreadListEntry({
      ...child("sidebar", "working"),
      runtime: {
        displayStatus: "waiting-for-host",
        hostReconnectGraceExpiresAt: null,
      },
    });
    show([offline]);
    const link = screen.getByRole("link", { name: /1 agent working.*sidebar/ });
    expect(link.getAttribute("href")).toContain("thr_sidebar");
  });

  it("counts the group at work, not agents from earlier jobs", () => {
    show([
      child("last week", "done", 1_000, 2_000),
      child("hooks", "failed", 19_000, 25_000),
      // An old agent, used again: it counts, and must not bring its old neighbours back.
      child("dialogs", "done", 500, 30_000),
      child("sidebar", "working", 20_000),
      child("settings", "waiting", 21_000),
    ]);
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    expect(
      screen.getAllByRole("link").map((link) => link.getAttribute("aria-label")),
    ).toEqual([
      "dialogs, done",
      "hooks, failed",
      "sidebar, working",
      "settings, needs you",
    ]);
  });

  it("stops every live agent, also one whose last stop never went through", () => {
    show([
      child("dialogs", "done"),
      { ...child("sidebar", "working"), status: "stopping" },
      child("settings", "waiting"),
    ]);
    fireEvent.click(screen.getAllByRole("button", { name: "Stop all" })[0]!);
    expect(stop.mock.calls).toEqual([["thr_sidebar"], ["thr_settings"]]);
  });
});
