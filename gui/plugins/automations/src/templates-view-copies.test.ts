import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { CloudAutomation } from "../cloud-view.js";
import { BUNDLED_LOOP_TEMPLATES_CATALOG } from "../templates.js";
import { LoopTemplatesView, repoRank, templateCopies } from "../templates-view.js";
import type { AutomationsOverviewResponse } from "./rpc-types.js";

type Entry = AutomationsOverviewResponse["automations"][number];
const projects = [
  { id: "a", name: "alpha", path: null, github: null },
  { id: "b", name: "beta", path: null, github: null },
];
const local = (projectId: string, enabled: boolean, lastRunStatus: string | null) =>
  ({
    automation: { name: "Bug hunt", enabled, lastRunStatus, trigger: { triggerType: "schedule", cron: "0 9 * * *" } },
    project: { id: projectId, name: projects.find(p => p.id === projectId)!.name },
  }) as unknown as Entry;
const cloud = (project_id: string, enabled: boolean, last_error: string | null, name = "Bug hunt") => ({
  name, project_id, enabled, last_error, cron: null,
});
const catalog = [{ name: "Bug hunt" }, { name: "Thread cleanup", localOnly: true as const }];

it("shows a paused copy's custom schedule only when no repo is running (#4143)", () => {
  const bundled = BUNDLED_LOOP_TEMPLATES_CATALOG;
  const template = bundled.templates.find(t => t.id === "dep-watch")!;
  const usage = { [template.id]: { limit: "Codex", percent: 6 } };
  const card = (cloudRows: CloudAutomation[]) => renderToStaticMarkup(createElement(LoopTemplatesView, {
    entries: [], cloudRows,
    templates: { projects, usage, catalog: { ...bundled, templates: [template] }, onAdd: async () => {}, onAddProject: () => {} },
  }));
  const daily = { ...cloud("a", false, null, template.name), cron: "0 9 * * *", timezone: "UTC" } as CloudAutomation;
  const paused = card([daily]);
  expect(paused).toContain("Daily 9AM");
  expect(paused).toContain(">Off<");
  expect(paused).not.toContain("%/wk");
  const running = { ...daily, project_id: "b", enabled: true, cron: template.cron };
  for (const html of [card([]), card([daily, running])]) {
    expect(html).toContain("Every 30m");
    expect(html).toContain("~6%/wk");
  }
  const afternoon = { ...running, cron: "0 15 * * *" };
  expect(card([daily, afternoon])).toContain("Daily 3PM");
  for (const other of [running, afternoon]) {
    const mixed = card([{ ...daily, enabled: true }, other]);
    expect(mixed).toContain("Varies by repo");
    expect(mixed).not.toContain("Every 30m");
    expect(mixed).not.toContain("%/wk");
  }
  const noCron = card([{ ...daily, cron: null }]);
  expect(noCron).toContain("Custom schedule");
  expect(noCron).not.toContain("%/wk");
});

describe("templateCopies", () => {
  it("marks an enabled copy whose last run failed as failing, not on", () => {
    const repos = templateCopies(
      [local("a", true, "completed")],
      [cloud("b", true, "Run failed: sandbox crashed")],
      projects,
      catalog,
    ).get("Bug hunt")!;
    expect(repos.get("a")).toEqual({ name: "alpha", enabled: true, failing: false, cron: "0 9 * * *" });
    expect(repos.get("b")).toEqual({ name: "beta", enabled: true, failing: true, cron: null });
    expect(["Off", "Failing", "On"][repoRank(repos.get("b"))]).toBe("Failing");
  });

  it("treats a skipped Cloud run as waiting, and a failed Local run as failing", () => {
    const skipped = templateCopies(null, [cloud("a", true, "Skipped: plan limit")], projects, catalog);
    expect(skipped.get("Bug hunt")!.get("a")!.failing).toBe(false);
    const failed = templateCopies([local("a", true, "failed")], [], projects, catalog);
    expect(failed.get("Bug hunt")!.get("a")!.failing).toBe(true);
  });

  it("keeps a repo's best copy: working beats failing beats off", () => {
    const repos = templateCopies(
      [local("a", false, null), local("b", true, "failed")],
      [cloud("a", true, "Run failed"), cloud("b", true, null)],
      projects,
      catalog,
    ).get("Bug hunt")!;
    expect(repoRank(repos.get("a"))).toBe(1);
    expect(repoRank(repos.get("b"))).toBe(2);
  });

  it("ignores retired Cloud copies of a Local-only template so the repo can take the Local copy", () => {
    const copies = templateCopies(null, [cloud("a", false, null, "Thread cleanup")], projects, catalog);
    expect(copies.get("Thread cleanup")).toBeUndefined();
  });
});

describe("templateCopies for projects this Mac doesn't show", () => {
  const known = [...projects, { id: "old", name: "old-api", path: null, github: null, hidden: true }];

  it("keeps Cloud copies in hidden, Personal, and unknown projects, named as in the Overview", () => {
    const repos = templateCopies(
      null,
      [cloud("old", true, null), cloud("proj_personal", true, null), cloud("proj_gone", true, null)],
      known,
      catalog,
    ).get("Bug hunt")!;
    expect(repos.get("old")).toEqual({ name: "old-api", enabled: true, failing: false, cron: null, hidden: true });
    expect(repos.get("proj_personal")!.name).toBe("Personal");
    expect(repos.get("proj_gone")!.name).toBe("Other");
  });

  it("names no Cloud copy until the projects load", () => {
    expect(templateCopies(null, [cloud("a", true, null)], null, catalog).size).toBe(0);
  });
});

describe("templateCopies for a Local copy in a hidden project", () => {
  it("marks it hidden", () => {
    const entry = {
      automation: { name: "Bug hunt", enabled: true, lastRunStatus: null },
      project: { id: "old", name: "old-api" },
    } as unknown as Entry;
    const known = [{ id: "old", name: "old-api", path: null, github: null, hidden: true }];
    expect(templateCopies([entry], [], known, catalog).get("Bug hunt")!.get("old")!.hidden).toBe(true);
  });
});
