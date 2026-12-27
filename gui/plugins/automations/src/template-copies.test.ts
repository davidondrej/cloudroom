import { describe, expect, it } from "vitest";
import {
  LOOP_TEMPLATES,
  newCopySettings,
  type CloudLoopRow,
} from "../templates.js";
import type { AutomationReadResult, AutomationResponse } from "./rpc-types.js";

const template = LOOP_TEMPLATES.find((t) => t.id === "security-sweep")!;

function local(
  overrides: Partial<AutomationResponse> & {
    cron?: string;
    timezone?: string;
  } = {},
): AutomationResponse {
  const {
    cron = template.cron,
    timezone = "Europe/Prague",
    ...rest
  } = overrides;
  return {
    id: "auto_a",
    projectId: "proj_a",
    name: template.name,
    enabled: true,
    priority: template.priority,
    trigger: { triggerType: "schedule", cron, timezone },
    execution: {
      mode: "agent",
      prompt: template.prompt,
      providerId: template.providerId,
      model: template.model,
      reasoningLevel: template.reasoningLevel,
      permissionMode: "auto",
      environment: { type: "project-default" },
    },
    origin: "human",
    createdByThreadId: null,
    nextRunAt: null,
    lastRunAt: null,
    runCount: 0,
    lastRunStatus: null,
    lastRunThreadId: null,
    lastError: null,
    createdAt: 1,
    updatedAt: 1,
    ...rest,
  };
}

function cloud(overrides: Partial<CloudLoopRow> = {}): CloudLoopRow {
  return {
    name: template.name,
    cron: template.cron,
    timezone: "Europe/Prague",
    priority: template.priority,
    updated_at: "2026-11-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("newCopySettings", () => {
  // The copies, as the Templates tab and the CLI read them, in a place whose timezone is Europe/Prague.
  const settings = (
    localLoops: AutomationReadResult[],
    cloudLoops: CloudLoopRow[] = [],
  ) =>
    newCopySettings(template, {
      local: localLoops,
      cloud: cloudLoops,
      timezone: "Europe/Prague",
    });
  const defaults = {
    cron: template.cron,
    timezone: "Europe/Prague",
    priority: template.priority,
  };

  it("gives a template's first repo the template's schedule in the local timezone, and its priority", () => {
    expect(settings([])).toEqual(defaults);
    // Copies that kept the template's settings change nothing.
    expect(settings([local()], [cloud()])).toEqual(defaults);
  });

  it("gives a new repo a copy's schedule and priority when they are unlike the template's", () => {
    expect(
      settings(
        [],
        [
          cloud({
            cron: "0 9 * * *",
            timezone: "America/New_York",
            priority: 2,
          }),
        ],
      ),
    ).toEqual({ cron: "0 9 * * *", timezone: "America/New_York", priority: 2 });
    expect(settings([local({ cron: "30 6 * * 1-5", priority: 4 })])).toEqual({
      cron: "30 6 * * 1-5",
      timezone: "Europe/Prague",
      priority: 4,
    });
  });

  it("reads the schedule as the cron with its timezone", () => {
    // Only another timezone: the copy runs at other times, so the new copy runs with it.
    expect(settings([], [cloud({ timezone: "America/New_York" })])).toEqual({
      ...defaults,
      timezone: "America/New_York",
    });
    // A copy set back to the template's cron here gives nothing; another copy still unlike it does.
    const setBack = local({ updatedAt: Date.parse("2026-11-05T00:00:00Z") });
    const changed = cloud({
      cron: "0 9 * * *",
      updated_at: "2026-11-01T00:00:00.000Z",
    });
    expect(settings([setBack], [changed])).toEqual({
      ...defaults,
      cron: "0 9 * * *",
    });
  });

  it("keeps a changed copy's schedule when an unchanged copy ran after the change", () => {
    // Runs move a copy's update time, so the copy updated last is often one nobody edited.
    const edited = local({
      cron: "0 9 * * *",
      updatedAt: Date.parse("2026-11-01T00:00:00Z"),
    });
    const ranLater = cloud({ updated_at: "2026-11-06T00:00:00.000Z" });
    expect(settings([edited], [ranLater])).toMatchObject({ cron: "0 9 * * *" });
  });

  it("lets the copy updated last win between copies changed differently, so a run can change the winner", () => {
    const weekly = local({
      cron: "0 9 * * 1",
      priority: 4,
      updatedAt: Date.parse("2026-11-01T00:00:00Z"),
    });
    const daily = cloud({
      cron: "0 18 * * *",
      timezone: "UTC",
      priority: 2,
      updated_at: "2026-11-02T00:00:00.000Z",
    });
    expect(settings([weekly], [daily])).toEqual({
      cron: "0 18 * * *",
      timezone: "UTC",
      priority: 2,
    });
    // The weekly copy runs on Nov 3: it is now the one updated last.
    const ran = { ...weekly, updatedAt: Date.parse("2026-11-03T00:00:00Z") };
    expect(settings([ran], [daily])).toEqual({
      cron: "0 9 * * 1",
      timezone: "Europe/Prague",
      priority: 4,
    });
  });

  it("gives ties to Local copies, then list order, and dates missing Cloud update times as the oldest", () => {
    const at = Date.parse("2026-11-01T00:00:00Z");
    expect(
      settings(
        [local({ cron: "0 1 * * *", updatedAt: at })],
        [cloud({ cron: "0 2 * * *", updated_at: new Date(at).toISOString() })],
      ),
    ).toMatchObject({ cron: "0 1 * * *" });
    expect(
      settings(
        [],
        [cloud({ cron: "0 2 * * *" }), cloud({ cron: "0 3 * * *" })],
      ),
    ).toMatchObject({ cron: "0 2 * * *" });
    expect(
      settings(
        [local({ cron: "0 18 * * *", updatedAt: 1 })],
        [cloud({ cron: "0 9 * * *", updated_at: undefined })],
      ),
    ).toMatchObject({ cron: "0 18 * * *" });
  });

  it("takes the schedule and the priority each from the copy unlike the template in it", () => {
    const scheduleChanged = cloud({
      cron: "0 9 * * *",
      updated_at: "2026-11-01T00:00:00.000Z",
    });
    const priorityChanged = local({
      priority: 4,
      updatedAt: Date.parse("2026-11-05T00:00:00Z"),
    });
    expect(settings([priorityChanged], [scheduleChanged])).toEqual({
      ...defaults,
      cron: "0 9 * * *",
      priority: 4,
    });
    // A Cloud row from before the website saved priorities still gives its schedule.
    expect(
      settings([], [cloud({ cron: "0 9 * * *", priority: undefined })]),
    ).toEqual({ ...defaults, cron: "0 9 * * *" });
  });

  it("takes a one-time or webhook copy's priority, but no schedule from it", () => {
    const webhook = local({ priority: 4 });
    webhook.trigger = { triggerType: "webhook" };
    expect(settings([webhook])).toEqual({ ...defaults, priority: 4 });
    const once = local({ priority: 2 });
    once.trigger = { triggerType: "once", runAt: 5 };
    expect(settings([once])).toEqual({ ...defaults, priority: 2 });
    expect(settings([], [cloud({ cron: null, priority: 3 })])).toEqual({
      ...defaults,
      priority: 3,
    });
  });

  it("joins copies made before priorities were saved at their P3", () => {
    // Local and Cloud migrations gave every older loop P3; Security sweep is P1.
    expect(template.priority).toBe(1);
    expect(settings([local({ priority: 3 })])).toEqual({
      ...defaults,
      priority: 3,
    });
  });

  it("reads only readable loops with the template's name", () => {
    const unreadable: AutomationReadResult = {
      id: "auto_bad",
      projectId: "proj_a",
      name: template.name,
      problem: "invalid-stored-data",
    };
    const otherName = local({
      name: "My own sweep",
      cron: "0 9 * * *",
      priority: 4,
    });
    expect(
      settings(
        [unreadable, otherName],
        [cloud({ name: "Other", cron: "0 9 * * *", priority: 4 })],
      ),
    ).toEqual(defaults);
  });

  it("counts copies made under a template's previous name", () => {
    const renamed = newCopySettings({ ...template, name: "Security sweep v2", previousNames: [template.name] }, {
      local: [local({ cron: "0 9 * * *", priority: 4 })],
      cloud: [],
      timezone: "Europe/Prague",
    });
    expect(renamed).toEqual({ cron: "0 9 * * *", timezone: "Europe/Prague", priority: 4 });
  });
});
