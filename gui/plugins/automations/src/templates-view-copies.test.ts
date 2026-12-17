import { describe, expect, it } from "vitest";
import { repoRank, templateCopies } from "../templates-view.js";
import type { AutomationsOverviewResponse } from "./rpc-types.js";

type Entry = AutomationsOverviewResponse["automations"][number];
const projects = [
  { id: "a", name: "alpha", path: null, github: null },
  { id: "b", name: "beta", path: null, github: null },
];
const local = (projectId: string, enabled: boolean, lastRunStatus: string | null) =>
  ({
    automation: { name: "Bug hunt", enabled, lastRunStatus },
    project: { id: projectId, name: projects.find(p => p.id === projectId)!.name },
  }) as unknown as Entry;
const cloud = (project_id: string, enabled: boolean, last_error: string | null, name = "Bug hunt") => ({
  name, project_id, enabled, last_error,
});
const catalog = [{ name: "Bug hunt" }, { name: "Thread cleanup", localOnly: true as const }];

describe("templateCopies", () => {
  it("marks an enabled copy whose last run failed as failing, not on", () => {
    const repos = templateCopies(
      [local("a", true, "completed")],
      [cloud("b", true, "Run failed: sandbox crashed")],
      projects,
      catalog,
    ).get("Bug hunt")!;
    expect(repos.get("a")).toEqual({ name: "alpha", enabled: true, failing: false });
    expect(repos.get("b")).toEqual({ name: "beta", enabled: true, failing: true });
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
    expect(repos.get("old")).toEqual({ name: "old-api", enabled: true, failing: false, hidden: true });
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
