// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudRestore } from "@/hooks/queries/cloudroom-queries";
import { CloudRestoreNotice } from "./CloudUsageLimitNotice";

const running = (pct: number): CloudRestore => ({ state: "running", doneMb: pct, totalMb: 100, pct });
const queued = (queuePos?: number): CloudRestore => ({ state: "queued", doneMb: 0, totalMb: 0, pct: 0, queuePos });

beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("CloudRestoreNotice", () => {
  it("shows immediately on click when restoring and steps Wake cloud -> Load files -> Start agent -> Ready without typing", () => {
    const { rerender } = render(
      <CloudRestoreNotice restore={running(48)} awake={false} waking={false} agentStarting={false} waitingForSend={false} />,
    );
    expect(screen.getByRole("status").textContent).toContain("Wake cloud");
    expect(screen.getByRole("status").textContent).toContain("48%");
    rerender(
      <CloudRestoreNotice restore={null} awake={true} waking={false} agentStarting={true} waitingForSend={false} />,
    );
    expect(screen.getByRole("status").textContent).toContain("Start agent");
    rerender(
      <CloudRestoreNotice restore={null} awake={true} waking={false} agentStarting={false} waitingForSend={false} />,
    );
    expect(screen.getByRole("status").textContent).toContain("Ready");
    act(() => { vi.advanceTimersByTime(1_200); });
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("stays hidden on fast warm wakes (< 3s) and shows Wake cloud after 3s on slow click wakes", () => {
    const { rerender } = render(
      <CloudRestoreNotice restore={null} awake={false} waking={true} agentStarting={false} waitingForSend={false} />,
    );
    act(() => { vi.advanceTimersByTime(2_900); });
    expect(screen.queryByRole("status")).toBeNull();
    act(() => { vi.advanceTimersByTime(100); });
    expect(screen.getByRole("status").textContent).toContain("Wake cloud");
    expect(document.querySelector(".animate-shine")?.textContent).toBe("Wake cloud");
    rerender(
      <CloudRestoreNotice restore={null} awake={true} waking={false} agentStarting={false} waitingForSend={false} />,
    );
    expect(screen.getByRole("status").textContent).toContain("Ready");
  });

  it("steps Wake cloud -> Load files -> Start agent -> Ready (1.2s) for a sent message", () => {
    const { rerender } = render(
      <CloudRestoreNotice restore={queued(3)} awake={false} waking={false} agentStarting={true} waitingForSend={true} />,
    );
    expect(screen.getByRole("status").textContent).toContain("#3 in queue");

    rerender(
      <CloudRestoreNotice restore={running(64)} awake={false} waking={false} agentStarting={true} waitingForSend={true} />,
    );
    expect(screen.getByRole("status").textContent).toContain("64%");
    expect(document.querySelector(".animate-shine")?.textContent).toBe("Load files");
    expect(document.querySelector(".bg-primary")).toBeNull();

    // Sandbox wakes while prompt is still being delivered -> Step 3 (Start agent).
    rerender(
      <CloudRestoreNotice restore={null} awake={true} waking={false} agentStarting={true} waitingForSend={true} />,
    );
    expect(document.querySelector(".animate-shine")?.textContent).toBe("Start agent");
    expect(screen.getByRole("status").textContent).not.toContain("64%");

    // Prompt accepted -> Ready flash for 1.2s, then gone.
    rerender(
      <CloudRestoreNotice restore={null} awake={true} waking={false} agentStarting={false} waitingForSend={false} />,
    );
    expect(screen.getByRole("status").textContent).toContain("Ready");
    act(() => { vi.advanceTimersByTime(1_200); });
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("hides immediately when restore drops while still asleep (error or 90s prune)", () => {
    const { rerender } = render(
      <CloudRestoreNotice restore={running(48)} awake={false} waking={false} agentStarting={false} waitingForSend={false} />,
    );
    expect(screen.getByRole("status").textContent).toContain("48%");

    rerender(
      <CloudRestoreNotice restore={null} awake={false} waking={false} agentStarting={false} waitingForSend={false} />,
    );
    expect(screen.queryByRole("status")).toBeNull();
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("caps Start agent at 30s without falsely flashing Ready", () => {
    const { rerender } = render(
      <CloudRestoreNotice restore={running(80)} awake={false} waking={false} agentStarting={true} waitingForSend={true} />,
    );
    rerender(
      <CloudRestoreNotice restore={null} awake={true} waking={false} agentStarting={true} waitingForSend={true} />,
    );
    expect(screen.getByRole("status").textContent).toContain("Start agent");

    act(() => { vi.advanceTimersByTime(30_000); });
    expect(screen.queryByRole("status")).toBeNull();
  });
});
