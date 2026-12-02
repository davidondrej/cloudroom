// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  activityIconClass,
  activityMetaClass,
  activityRowClass,
  activityTextClass,
  type ActivityRowState,
} from "@cloudroom/shared-ui/activity-row-styles";
import {
  WorkflowPhaseStrip,
  WorkflowProgress,
  WorkflowStatusPill,
} from "@cloudroom/shared-ui/workflow-progress";
import { workflowRow } from "@/test/fixtures/thread-timeline-rows";
import { WorkflowWorkRowBody } from "./WorkflowWorkRowBody";

afterEach(cleanup);

const progress = {
  phases: [
    { index: 1, title: "Discover" },
    { index: 2, title: "Review" },
  ],
  agents: [
    {
      index: 1,
      label: "Inspect implementation",
      state: "done" as const,
      model: "claude-opus-4-6",
      attempt: 1,
      cached: false,
      lastProgressAt: 2_000,
      phaseIndex: 1,
      durationMs: 1_000,
    },
    {
      index: 2,
      label: "Adversarial review",
      state: "running" as const,
      model: "claude-opus-4-6",
      attempt: 1,
      cached: false,
      lastProgressAt: 3_000,
      phaseIndex: 2,
    },
  ],
};

describe("WorkflowWorkRowBody", () => {
  it("keeps the native Claude phase tree behavior through shared UI", () => {
    render(
      <WorkflowWorkRowBody
        row={workflowRow({ status: "pending", workflow: progress })}
        size="base"
        collapsiblePhases
      />,
    );

    expect(
      screen
        .getByRole("button", { name: /Review0\/1/ })
        .getAttribute("aria-expanded"),
    ).toBe("true");
    expect(screen.getByText("Adversarial review")).toBeTruthy();
    expect(screen.queryByText("Inspect implementation")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Discover1\/1/ }));
    expect(screen.getByText("Inspect implementation")).toBeTruthy();
    expect(screen.getByText("Adversarial review")).toBeTruthy();
  });

  it("auto-collapses completed phases live while manual toggles survive", () => {
    const pipelined = {
      phases: [
        { index: 1, title: "Discover" },
        { index: 2, title: "Review" },
        { index: 3, title: "Verify" },
      ],
      agents: [
        { ...progress.agents[0]!, index: 1, label: "Settled scan" },
        {
          ...progress.agents[1]!,
          index: 2,
          label: "Straggler scan",
          phaseIndex: 1,
        },
        { ...progress.agents[1]!, index: 3, label: "Adversarial review" },
      ],
    };
    const { rerender } = render(
      <WorkflowWorkRowBody
        row={workflowRow({ status: "pending", workflow: pipelined })}
        size="base"
        collapsiblePhases
      />,
    );

    expect(screen.getByText("Straggler scan")).toBeTruthy();
    expect(screen.getByText("Adversarial review")).toBeTruthy();
    expect(screen.getByText("not started")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Review0\/1/ }));
    expect(screen.queryByText("Adversarial review")).toBeNull();

    const settledDiscover = {
      ...pipelined,
      agents: pipelined.agents.map((agent) =>
        agent.phaseIndex === 1 ? { ...agent, state: "done" as const } : agent,
      ),
    };
    rerender(
      <WorkflowWorkRowBody
        row={workflowRow({ status: "pending", workflow: settledDiscover })}
        size="base"
        collapsiblePhases
      />,
    );
    expect(screen.queryByText("Straggler scan")).toBeNull();
    expect(screen.queryByText("Adversarial review")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Discover2\/2/ }));
    expect(screen.getByText("Straggler scan")).toBeTruthy();
  });

  it("keeps a phase with a failed agent open while the workflow runs", () => {
    const withFailure = {
      phases: [
        { index: 1, title: "Discover" },
        { index: 2, title: "Review" },
      ],
      agents: [
        { ...progress.agents[0]!, index: 1, label: "Settled scan" },
        {
          ...progress.agents[0]!,
          index: 2,
          label: "Broken scan",
          state: "failed" as const,
          phaseIndex: 1,
        },
        { ...progress.agents[1]!, index: 3, label: "Adversarial review" },
      ],
    };
    render(
      <WorkflowWorkRowBody
        row={workflowRow({ status: "pending", workflow: withFailure })}
        size="base"
        collapsiblePhases
      />,
    );

    expect(screen.getByText("Broken scan")).toBeTruthy();
    expect(screen.getByText("Adversarial review")).toBeTruthy();
  });

  it("still derives stopped agents when a workflow settles mid-flight", () => {
    render(
      <WorkflowWorkRowBody
        row={workflowRow({ status: "interrupted", workflow: progress })}
        size="base"
        collapsiblePhases
      />,
    );

    expect(screen.getByText("Adversarial review")).toBeTruthy();
    expect(screen.getByText("opus · stopped")).toBeTruthy();
  });

  it("renders static progress stats, actionable buttons, errors, status pills, and phase strips", () => {
    const onActivate = vi.fn();
    const richSnapshot = {
      phases: [
        { index: 1, title: "Scan" },
        { index: 2, title: "Fix" },
        { index: 3, title: "Verify" },
      ],
      agents: [
        {
          id: "a1",
          actionable: true,
          index: 1,
          label: "Static scan",
          state: "done" as const,
          model: "claude-haiku-4-5-20251001",
          attempt: 2,
          cached: true,
          lastProgressAt: 1_000,
          phaseIndex: 1,
          tokens: 1_500_000,
          toolCalls: 1,
          durationMs: 65_000,
        },
        {
          id: "a2",
          actionable: false,
          index: 2,
          label: "Patch code",
          state: "failed" as const,
          model: "gpt-5",
          attempt: 1,
          cached: false,
          lastProgressAt: 2_000,
          phaseIndex: 2,
          metadata: ["custom-meta"],
          error: "timeout",
          tokens: 12_300,
          toolCalls: 3,
          durationMs: 0,
        },
      ],
    };

    const { container } = render(
      <div>
        <WorkflowProgress
          progress={richSnapshot}
          settled={false}
          error="workflow halted"
          onAgentActivate={onActivate}
        />
        <WorkflowStatusPill state="queued" />
        <WorkflowStatusPill state="completed" />
        <WorkflowStatusPill state="failed" />
        <WorkflowStatusPill state="cancelled" />
        <WorkflowPhaseStrip progress={richSnapshot} settled={false} />
      </div>,
    );

    expect(
      screen.getByText("haiku · 1.5m tok · 1 tool · attempt 2 · cached"),
    ).toBeTruthy();
    expect(screen.getByText("1m05s")).toBeTruthy();
    expect(screen.getByText("custom-meta · 12.3k tok · 3 tools")).toBeTruthy();
    expect(screen.getByText("0s")).toBeTruthy();
    expect(screen.getByText("— timeout")).toBeTruthy();
    expect(screen.getByText("workflow halted")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Static scan/ }));
    expect(onActivate).toHaveBeenCalledTimes(1);
    expect(onActivate.mock.calls[0]?.[0]?.id).toBe("a1");
    expect(screen.getByText("Patch code").closest("button")).toBeNull();

    for (const label of ["Queued", "Complete", "Failed", "Cancelled"]) {
      expect(screen.getByText(label)).toBeTruthy();
    }
    const strip = container.querySelector('[role="presentation"]');
    expect(strip?.children).toHaveLength(3);
    expect(strip?.children[0]?.className).toContain("bg-success/60");
    expect(strip?.children[1]?.className).toContain("bg-destructive/70");
    expect(strip?.children[2]?.className).toContain("bg-muted-foreground/20");
  });

  it("preserves activity row slot classes across all states", () => {
    const states: ActivityRowState[] = [
      "active",
      "running",
      "pending",
      "completed",
      "failed",
      "muted",
    ];
    for (const state of states) {
      expect(activityRowClass(state)).toContain("rounded-md");
      expect(activityIconClass(state)).toBeTruthy();
      expect(activityTextClass(state)).toBeTruthy();
      expect(activityMetaClass(state)).toBeTruthy();
    }
    expect(activityTextClass("active")).toContain("animate-shine");
    expect(activityTextClass("running")).not.toContain("animate-shine");
    expect(activityTextClass("completed")).toContain("line-through");
    expect(activityRowClass("muted")).toContain("opacity-60");

    for (const invalid of [
      "unknown",
      "toString",
    ] as unknown as ActivityRowState[]) {
      expect(activityRowClass(invalid, "px-3")).toBe("px-3");
      expect(activityIconClass(invalid, "px-3")).toBe("px-3");
      expect(activityTextClass(invalid, "px-3")).toBe("px-3");
      expect(activityMetaClass(invalid, "px-3")).toBe("px-3");
      expect(activityRowClass(invalid)).toBe("");
    }
  });
});
