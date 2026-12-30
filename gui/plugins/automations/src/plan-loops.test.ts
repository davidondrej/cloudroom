import { beforeEach, describe, expect, it } from "vitest";
import { BUNDLED_LOOP_TEMPLATES_CATALOG, LOOP_TEMPLATES } from "../templates.js";
import { agentFor } from "../lib/template-agents.js";
import { enablePlanLoops, planLoops, planLoopsEvent, planLoopsSchema, type PlanLoopsDeps } from "./plan-loops.js";

// The 1-click Loops pop-up plugin payload and creation (ADR 20261201-134030, docs/scopes/loops.md#after-buying-a-plan).
const T0 = Date.UTC(2026, 11, 2, 12);
const ALL = ["security-sweep", "dependency-sweep", "side-effects-review"];
const NAMES = ["Security sweep", "Supply-chain security sweep", "Side effects review"];
const capabilities = { permissionModes: ["accept-edits", "auto", "full"] };
const CLAUDE = { id: "claude-code", displayName: "Claude Code", available: true, capabilities, reasoningLevels: [{ id: "max", label: "Max" }, { id: "xhigh", label: "XHigh" }] };
const CODEX = { id: "codex", displayName: "Codex", available: true, capabilities, reasoningLevels: [{ id: "max", label: "Max" }] };
const PROJECTS = [
  { id: "proj_personal", name: "Personal", gitRemoteUrl: null, updatedAt: 9 },
  { id: "p_local", name: "notes", gitRemoteUrl: null, updatedAt: 8 },
  { id: "p_gitlab", name: "lab", gitRemoteUrl: "https://gitlab.com/a/lab", updatedAt: 7 },
  { id: "p_old", name: "old", gitRemoteUrl: "git@github.com:a/old", updatedAt: 1 },
  { id: "p_new", name: "app", gitRemoteUrl: "https://github.com/a/app", updatedAt: 5 },
];

function world() {
  const state = {
    plan: "free" as string | null, user: "u1", projects: PROJECTS, providers: [CLAUDE, CODEX] as unknown[], harnesses: [{ id: "claude-code" }, { id: "codex" }, { id: "pi" }] as { id: string }[] | undefined,
    defaults: null as { providerId: string; model: string; reasoningLevel: string; permissionMode?: string } | null,
    cloud: [] as { name: string; thread_id: string; project_id?: string | null; enabled?: boolean; cron?: string | null; run_at?: string | null }[],
    local: {} as Record<string, { name: string; enabled?: boolean; trigger?: { triggerType?: string } }[]>,
    failCreate: null as string | null, failList: false,
    createdCloud: [] as Record<string, unknown>[], createdLocal: [] as Record<string, unknown>[],
    ranCloud: [] as string[], ranLocal: [] as { projectId: string; automationId: string }[],
    tracked: [] as Record<string, unknown>[], lists: 0, modelReads: 0,
    models: {} as Record<string, { model: string; isDefault: boolean; supportedReasoningEfforts: { reasoningEffort: string }[]; defaultReasoningEffort: string }[] | "fail">,
  };
  const deps = {
    service: {
      list: ({ projectId }: { projectId: string }) => state.local[projectId] ?? [],
      create: async (input: Record<string, unknown>) => {
        if (input.name === state.failCreate) throw new Error("boom");
        const id = `loc_${state.createdLocal.length + 1}`;
        state.createdLocal.push(input);
        const pid = input.projectId as string;
        state.local[pid] = [...(state.local[pid] ?? []), { name: input.name as string, enabled: true, trigger: { triggerType: "schedule" } }];
        return { id };
      },
      run: async (input: { projectId: string; automationId: string }) => {
        state.ranLocal.push(input);
        return {};
      },
    },
    track: (action: string, properties: object = {}) => state.tracked.push({ action, ...properties }),
    sdk: {
      system: { providerStates: async () => ({ providers: [CLAUDE, CODEX].map(p => ({ providerId: p.id, status: "ready" })) }) },
      cloudroom: {
        status: async () => ({ plan: state.plan, account: state.plan ? { id: state.user, email: "" } : null, ...(state.harnesses ? { harnesses: state.harnesses } : {}) }),
        automations: async (input: Record<string, unknown>) => {
          if (input.action === "experimental_agents") return { connected: ["claude-code", "codex"] };
          if (input.action === "run") {
            state.ranCloud.push(input.id as string);
            return {};
          }
          if (input.action !== "create") {
            state.lists += 1;
            if (state.failList) throw new Error("offline");
            return { automations: state.cloud };
          }
          if (input.name === state.failCreate) throw new Error("boom");
          const id = `cld_${state.createdCloud.length + 1}`;
          state.createdCloud.push(input);
          state.cloud.push({ name: input.name as string, thread_id: input.project as string, enabled: true, cron: input.cron as string });
          return { automation: { id } };
        },
      },
      projects: { list: async () => state.projects, defaultExecutionOptions: async () => state.defaults },
      providers: {
        list: async () => state.providers,
        models: async ({ providerId }: { providerId: string }) => {
          state.modelReads += 1;
          const models = state.models[providerId];
          if (models === "fail") throw new Error("offline");
          return {
            models: models ?? [],
            selectedOnlyModels: [],
            modelLoadError: null,
          };
        },
      },
    },
  } as unknown as PlanLoopsDeps;
  return { state, deps };
}

describe("planLoops and enablePlanLoops", () => {
  let state: ReturnType<typeof world>["state"], deps: PlanLoopsDeps;
  beforeEach(() => ({ state, deps } = world()));

  it("shows new-paid and existing-paid with <= 2 active recurring loops, ignoring Wakes and disabled loops", async () => {
    state.plan = "pro";
    state.cloud = [
      { name: "Loop A", thread_id: "p_new", enabled: true, cron: "0 * * * *" },
      { name: "Loop B", thread_id: "p_new", enabled: true, cron: "0 * * * *" },
      { name: "Wake: check deploy", thread_id: "p_new", enabled: true, run_at: "2026-12-01T00:00:00Z", cron: null },
      { name: "Disabled loop", thread_id: "p_new", enabled: false, cron: "0 * * * *" },
    ];
    state.local = { p_local: [{ name: "Wake: local", enabled: true, trigger: { triggerType: "once" } }] };
    expect(planLoopsSchema.parse(await planLoops(deps, { mode: "new-paid", day: 3 }, T0))).toMatchObject({ mode: "new-paid", day: 3, activeLoops: 2 });
    expect(await planLoops(deps, { mode: "new-paid", day: 3, zeroOnly: true }, T0)).toBeNull();
    expect(await planLoops(deps, { mode: "existing-paid", day: 1 }, T0)).toMatchObject({ mode: "existing-paid", activeLoops: 2 });
    state.local.p_local.push({ name: "Local 3", enabled: true, trigger: { triggerType: "schedule" } });
    expect(await planLoops(deps, { mode: "existing-paid", day: 1 }, T0)).toBeNull();
    // Only the two pop-ups that show list models, Codex's and Claude Code's (#3907).
    expect(state.modelReads).toBe(4);
  });

  it("ranks non-Personal projects by recency, marks GitHub and GitLab repos, uses a 1x/day cadence on Free, and skips Personal-only accounts", async () => {
    state.plan = "free";
    const shown = await planLoops(deps, { mode: "free", day: 1 }, T0);
    expect(shown?.projects.map((project) => [project.id, project.gitHost])).toEqual([
      ["p_local", null], ["p_gitlab", "gitlab"], ["p_new", "github"], ["p_old", "github"],
    ]);
    expect(shown?.loops.map((loop) => loop.runsPerDay)).toEqual([1, 1, 1]);
    state.projects = [PROJECTS[0]!];
    expect(await planLoops(deps, { mode: "free", day: 1 }, T0)).toBeNull();
  });

  it("enables Cloud/Local loops (once daily on Free) and fires Run #1 immediately", async () => {
    state.plan = "free";
    expect(await enablePlanLoops(deps, { projectId: "p_local", templates: ["security-sweep"], timezone: "Europe/Warsaw", execution: "local", mode: "free" }))
      .toEqual({ added: 1, failed: 0, error: null });
    expect(state.createdLocal[0]).toMatchObject({ projectId: "p_local", name: NAMES[0], enabled: true, origin: "human", priority: 1, trigger: { triggerType: "schedule", cron: "0 9 * * *", timezone: "Europe/Warsaw" } });
    expect(state.ranLocal).toEqual([{ projectId: "p_local", automationId: "loc_1" }]);
    expect(state.createdCloud).toHaveLength(0);

    state.plan = "pro";
    expect(await enablePlanLoops(deps, { projectId: "p_gitlab", templates: ALL, timezone: "UTC", execution: "cloud", mode: "existing-paid" }))
      .toEqual({ added: 3, failed: 0, error: null });
    expect(state.createdCloud).toHaveLength(3);
    expect(state.ranCloud).toEqual(["cld_1", "cld_2", "cld_3"]);
    expect(state.tracked.at(-1)).toEqual({ action: "enabled", plan: "pro", execution: "cloud", mode: "existing-paid", added: 3, failed: 0 });
  });

  it("reviews commits since the last reviewed SHA on both daily Free and four-hour paid schedules", async () => {
    const input = { templates: ["side-effects-review"], timezone: "UTC" };
    await enablePlanLoops(deps, { ...input, projectId: "p_local", execution: "local", mode: "free" });
    const prompt = expect.stringContaining("git log <last-reviewed-sha>..<remote-tip>");
    expect(state.createdLocal[0]).toMatchObject({ trigger: { cron: "0 9 * * *" }, execution: { prompt } });

    state.plan = "pro";
    await enablePlanLoops(deps, { ...input, projectId: "p_new", execution: "cloud", mode: "existing-paid" });
    expect(state.createdCloud[0]).toMatchObject({ cron: "0 */4 * * *", prompt });
  });

  it("gives a template the provider's default model when the signed-in account doesn't list its own (#3907)", async () => {
    state.plan = "pro";
    state.models.codex = [
      {
        model: "gpt-6.1-terra",
        isDefault: false,
        supportedReasoningEfforts: [{ reasoningEffort: "max" }],
        defaultReasoningEffort: "medium",
      },
      {
        model: "gpt-6.2-sol",
        isDefault: true,
        supportedReasoningEfforts: [{ reasoningEffort: "high" }],
        defaultReasoningEffort: "high",
      },
    ];
    const shown = await planLoops(deps, { mode: "existing-paid", day: 1 }, T0);
    expect(shown?.projects[0]?.agents["side-effects-review"]).toEqual({
      providerId: "codex",
      model: "GPT-6.2 Sol",
      level: "high",
    });
    // Turn-taking agents get the same check.
    const turns = [
      { providerId: "codex", model: "gpt-6.1-sol", reasoningLevel: "max" },
      { providerId: "claude-code", model: "claude-opus-5-5" },
    ];
    deps.catalog = {
      get: async () => ({
        catalog: {
          ...BUNDLED_LOOP_TEMPLATES_CATALOG,
          templates: BUNDLED_LOOP_TEMPLATES_CATALOG.templates.map((t) =>
            t.id === "side-effects-review" ? { ...t, agents: turns } : t,
          ),
        },
      }),
    } as never;
    await enablePlanLoops(deps, {
      projectId: "p_new",
      templates: ["side-effects-review"],
      timezone: "UTC",
      execution: "cloud",
    });
    expect(state.createdCloud[0]?.agents).toEqual([
      { harness: "codex", model: "gpt-6.2-sol", reasoning: "high" },
      { harness: "claude-code", model: "claude-opus-5-5" },
    ]);
  });

  it("keeps the template's model when the model list can't load", async () => {
    state.plan = "pro";
    state.models.codex = "fail";
    await enablePlanLoops(deps, {
      projectId: "p_new",
      templates: ["side-effects-review"],
      timezone: "UTC",
      execution: "local",
    });
    expect(state.createdLocal[0]?.execution).toMatchObject({
      providerId: "codex",
      model: "gpt-6.1-sol",
      reasoningLevel: "max",
    });
  });

  it("tracks viewed / later / closed events with mode", async () => {
    state.plan = "free";
    await planLoopsEvent(deps, { event: "later", mode: "free" });
    expect(state.tracked).toEqual([{ action: "later", plan: "free", mode: "free" }]);
  });
});

describe("the agent a ticket's loop gets", () => {
  const [template] = LOOP_TEMPLATES;
  const project = { providerId: "acp-antigravity", model: "m", reasoningLevel: "high" } as const;

  it("uses the template, then a connected project default, then a compatible subscription", () => {
    expect(agentFor(template!, new Set(["claude-code", "codex"]), project)?.providerId).toBe("claude-code");
    expect(agentFor(template!, new Set(), project)).toBeNull();
    expect(agentFor(template!, new Set(["acp-antigravity", "codex"]), project)).toBe(project);
    expect(agentFor(template!, new Set(["codex"]), project)?.providerId).toBe("codex");
  });
});
