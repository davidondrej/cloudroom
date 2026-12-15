import { z } from "zod";
import { gitlabRepository } from "@cloudroom/domain";
import type { RoomPluginApi } from "@cloudroom/plugin-sdk";
import { formatModelName, PERSONAL_PROJECT_ID } from "../lib/format-schedule.js";
import {
  templateNames,
  type LoopTemplate,
  type LoopTemplatesCatalog,
} from "../templates.js";
import { agentFor, batchModels, cloudLoopId, firstRun, localTemplateInput, readyAgents, templateAgents, templatePermission } from "../lib/template-agents.js";
import { forgetCloud } from "./paused.js";
import type { AutomationService } from "./service.js";
import { bundledTemplatesCatalog, type TemplatesCatalogReader } from "./templates-catalog.js";
import { runsBetween } from "./usage.js";

// The 1-click Loops pop-up (ADR 20261201-134030, docs/scopes/loops.md#after-buying-a-plan).
// The website decides eligibility and skip backoff (web/lib/popups.ts) and passes `{ mode, day }` here.
// This plugin checks active recurring loop count (<= 2), ranks non-Personal projects,
// picks each template's agent, and turns on Cloud or Local loops.

export type PlanLoopsDeps = {
  sdk: Pick<RoomPluginApi["sdk"], "cloudroom" | "projects" | "providers" | "system">;
  service: Pick<AutomationService, "list" | "create" | "run">;
  track: (action: "viewed" | "enabled" | "later" | "closed", properties?: Record<string, string | number>) => void;
  catalog?: TemplatesCatalogReader;
};

const PLANS = new Set(["free", "pro", "super", "ultra"]);
const DAY = 86_400_000;
const MAX_EXISTING_LOOPS = 2;
// Free 1-click Loops run once daily at 9am local time so they don't burn a $20 Claude/Codex plan (ADR 20261215-173300).
const FREE_DAILY_CRON = "0 9 * * *";
const cronFor = (template: LoopTemplate, mode?: PlanLoopsMode) => (mode === "free" ? FREE_DAILY_CRON : template.cron);
const GITHUB = /^(?:https:\/\/github\.com\/|git@github\.com:)[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+\/?$/u;

function popupTemplates(catalog: LoopTemplatesCatalog): LoopTemplate[] {
  return catalog.collections.planPopup.flatMap((id) => {
    const match = catalog.templates.find((template) => template.id === id && !template.localOnly);
    return match ? [match] : [];
  });
}

export const planLoopsModeSchema = z.enum(["new-paid", "existing-paid", "free"]);
export type PlanLoopsMode = z.output<typeof planLoopsModeSchema>;
export const planLoopsInputSchema = z.object({ mode: planLoopsModeSchema, day: z.number().int().min(1), zeroOnly: z.boolean().optional() }).strict();
export type PlanLoopsOffer = z.output<typeof planLoopsInputSchema>;

const agentSchema = z.object({ providerId: z.string(), model: z.string(), level: z.string() }).strict();
export const planLoopsSchema = z
  .object({
    account: z.string(),
    plan: z.string(),
    mode: planLoopsModeSchema,
    day: z.number(),
    activeLoops: z.number(),
    loops: z.array(z.object({ id: z.string(), name: z.string(), description: z.string(), runsPerDay: z.number(), needs: z.string() }).strict()),
    projects: z.array(z.object({
      id: z.string(),
      name: z.string(),
      gitHost: z.enum(["github", "gitlab"]).nullable(),
      on: z.array(z.string()),
      agents: z.record(z.string(), agentSchema.nullable()),
    }).strict()),
  })
  .strict();
export type PlanLoops = z.output<typeof planLoopsSchema>;

export const planLoopsEnableInputSchema = z
  .object({
    projectId: z.string().min(1),
    templates: z.array(z.string()).min(1).max(10),
    providers: z.record(z.string(), z.string()).optional(),
    timezone: z.string().min(1),
    execution: z.enum(["cloud", "local"]).default("cloud"),
    mode: planLoopsModeSchema.optional(),
  })
  .strict();
export const planLoopsEnableOutputSchema = z.object({ added: z.number(), failed: z.number(), error: z.string().nullable() }).strict();
export const planLoopsEventInputSchema = z.object({ event: z.enum(["viewed", "later", "closed"]), mode: planLoopsModeSchema.optional() }).strict();

type CloudLoop = { name: string; thread_id: string; project_id?: string | null; enabled?: boolean; cron?: string | null; run_at?: string | null };
type LocalLoop = { name: string; enabled?: boolean; trigger?: { triggerType?: string } };

async function account(deps: PlanLoopsDeps) {
  const status = await deps.sdk.cloudroom.status().catch(() => null);
  const plan = status?.plan, id = status?.account?.id;
  return status && plan && id && PLANS.has(plan) ? { id, plan } : null;
}

const running = (local: readonly LocalLoop[], cloud: CloudLoop[], projectId: string) =>
  new Set([
    ...cloud.filter((loop) => loop.thread_id === projectId || loop.project_id === projectId).map((loop) => loop.name),
    ...local.map((loop) => loop.name),
  ]);

/** Count enabled recurring loops only (excludes finished/one-shot Wake timers). */
const isRecurringCloud = (loop: CloudLoop) => loop.enabled !== false && !(loop.run_at && !loop.cron);
const isRecurringLocal = (loop: LocalLoop) => loop.enabled !== false && loop.trigger?.triggerType !== "once";

/** Builds the pop-up payload for a server-approved offer, or null when the user already has >2 loops or all tickets are on. */
export async function planLoops(deps: PlanLoopsDeps, offer: PlanLoopsOffer, now = Date.now()): Promise<PlanLoops | null> {
  const mine = await account(deps);
  if (!mine || (offer.mode === "free") !== (mine.plan === "free")) return null;
  const sorted = (await deps.sdk.projects.list())
    .filter((project) => project.id !== PERSONAL_PROJECT_ID)
    .sort((a, b) => b.updatedAt - a.updatedAt);
  if (sorted.length === 0) return null;
  const localByProject = new Map(sorted.map((project) => [project.id, deps.service.list({ projectId: project.id })]));
  const localActiveCount = [...localByProject.values()].flat().filter(isRecurringLocal).length;
  const maxActiveLoops = offer.zeroOnly ? 0 : offer.mode === "new-paid" ? null : MAX_EXISTING_LOOPS;
  if (maxActiveLoops !== null && localActiveCount > maxActiveLoops) return null;

  const [cloud, providers, { catalog }] = await Promise.all([
    deps.sdk.cloudroom.automations({ action: "list" }),
    deps.sdk.providers.list().catch(() => []),
    (deps.catalog ?? bundledTemplatesCatalog).get({ refresh: true }),
  ]);
  const essential = popupTemplates(catalog);
  if (essential.length === 0) return null;
  const cloudList = (cloud.automations ?? []) as CloudLoop[];
  const activeLoops = localActiveCount + cloudList.filter(isRecurringCloud).length;
  if (maxActiveLoops !== null && activeLoops > maxActiveLoops) return null;
  const onByProject = new Map(
    sorted.map((project) => {
      const names = running(
        localByProject.get(project.id) ?? [],
        cloudList,
        project.id,
      );
      return [
        project.id,
        essential
          .filter((template) =>
            templateNames(template).some((name) => names.has(name)),
          )
          .map((template) => template.id),
      ];
    }),
  );
  // A pop-up that won't show lists no models (#3907).
  if (
    sorted.every(
      (project) => onByProject.get(project.id)!.length === essential.length,
    )
  )
    return null;
  // One status read per destination and one model lookup per provider across all tickets.
  const checks = new Map<boolean, Promise<Set<string>>>();
  const models = batchModels(providerId => deps.sdk.providers.models({ providerId }));
  const projects = await Promise.all(
    sorted.map(async (project) => {
      const gitHost: "github" | "gitlab" | null = GITHUB.test(project.gitRemoteUrl ?? "")
        ? "github"
        : gitlabRepository(project.gitRemoteUrl ?? null)
          ? "gitlab"
          : null;
      const cloud = offer.mode !== "free" && gitHost !== null;
      const check = checks.get(cloud) ?? readyAgents(deps.sdk, cloud);
      checks.set(cloud, check);
      const ready = await check;
      const defaults = essential.every(t => ready.has(t.providerId)) ? null :
        await deps.sdk.projects.defaultExecutionOptions({ projectId: project.id }).catch(() => null);
      const agents = await Promise.all(essential.map(async template => {
        if (!agentFor(template, ready, defaults)) return [template.id, null] as const;
        const agent = await templateAgents(template, ready, defaults, models);
        const levels = providers.find(p => p.id === agent.providerId)?.reasoningLevels;
        const level = levels?.find(l => l.id === agent.reasoningLevel)?.label ?? agent.reasoningLevel;
        return [template.id, { providerId: agent.providerId, model: formatModelName(agent.model), level }] as const;
      }));
      return {
        id: project.id,
        name: project.name,
        gitHost,
        on: onByProject.get(project.id)!,
        agents: Object.fromEntries(agents),
      };
    }),
  );
  const open = projects.filter((project) => project.on.length < essential.length);

  return {
    account: mine.id,
    plan: mine.plan,
    mode: offer.mode,
    day: offer.day,
    activeLoops,
    loops: essential.map((template) => ({
      id: template.id,
      name: template.name,
      description: template.description.split(". ")[0]!.replace(/\.?$/u, "."),
      runsPerDay: runsBetween(cronFor(template, offer.mode), "UTC", now, now + DAY),
      needs: providers.find((provider) => provider.id === template.providerId)?.displayName ?? template.providerId,
    })),
    projects: [...open, ...projects.filter((project) => !open.includes(project))],
  };
}

/** Turns the picked loops on (Cloud or Local) for one project and fires Run #1 right away. */
export async function enablePlanLoops(deps: PlanLoopsDeps, input: z.output<typeof planLoopsEnableInputSchema>): Promise<z.output<typeof planLoopsEnableOutputSchema>> {
  const mine = await account(deps);
  if (!mine) throw new Error("Sign in to enable loops.");
  const cloudMode = input.execution === "cloud";
  const [cloud, ready, defaults, { catalog }, providers] = await Promise.all([
    cloudMode ? deps.sdk.cloudroom.automations({ action: "list" }) : deps.sdk.cloudroom.automations({ action: "list" }).catch(() => ({ automations: [] })),
    readyAgents(deps.sdk, cloudMode),
    deps.sdk.projects.defaultExecutionOptions({ projectId: input.projectId }),
    (deps.catalog ?? bundledTemplatesCatalog).get(),
    cloudMode ? [] : deps.sdk.providers.list(),
  ]);
  const essential = popupTemplates(catalog);
  const names = running(deps.service.list({ projectId: input.projectId }), (cloud.automations ?? []) as CloudLoop[], input.projectId);
  const todo = essential.filter((template) => input.templates.includes(template.id) && !templateNames(template).some((name) => names.has(name)));
  const models = batchModels(providerId => deps.sdk.providers.models({ providerId, projectId: input.projectId }));
  const picks = await Promise.all(todo.map(template => templateAgents(template, ready, defaults, models)));
  if (input.providers && todo.some((t, i) => input.providers?.[t.id] !== picks[i]!.providerId))
    throw new Error("Connected agents changed. Check the selection and try again.");
  const results = await Promise.allSettled(
    todo.map(async (template, i) => {
      const agent = picks[i]!;
      const useTurns = agent.agents;
      if (cloudMode) {
        const agentFields = useTurns
          ? { agents: useTurns.map((a) => ({ harness: a.providerId, model: a.model, ...(a.reasoningLevel ? { reasoning: a.reasoningLevel } : {}) })) }
          : { harness: agent.providerId, model: agent.model, reasoning: agent.reasoningLevel };
        const created = await deps.sdk.cloudroom.automations({
          action: "create", experimental_template: true, project: input.projectId, name: template.name, prompt: template.prompt, cron: template.cron, timezone: input.timezone,
          ...agentFields, priority: template.priority,
          ...(template.secrets !== undefined ? { secrets: [...template.secrets] } : {}),
          ...(template.ifChanged !== undefined ? { if_changed: template.ifChanged } : {}),
          ...(template.backoff ? { backoff: true } : {}),
          ...(template.backoff && template.maxInterval ? { max_interval: template.maxInterval } : {}),
        });
        const id = cloudLoopId(created);
        return firstRun(deps.sdk.cloudroom.automations({ action: "run", id }));
      }
      const { projectId, timezone } = input;
      const mode = templatePermission(providers, agent, defaults?.permissionMode);
      const created = await deps.service.create(localTemplateInput({ ...template, cron: cronFor(template, input.mode) }, agent, projectId, mode, timezone));
      return firstRun(deps.service.run({ projectId, automationId: created.id }));
    }),
  );
  if (cloudMode) forgetCloud();
  const failed = results.flatMap((result) => (result.status === "rejected" ? [result.reason as unknown] : []));
  const added = results.length - failed.length;
  deps.track("enabled", { plan: mine.plan, execution: input.execution, ...(input.mode ? { mode: input.mode } : {}), added, failed: failed.length });
  return { added, failed: failed.length, error: failed[0] === undefined ? null : failed[0] instanceof Error ? failed[0].message : String(failed[0]) };
}

/** Records a pop-up telemetry event (DB persistence lives in /api/v1/cloudroom/plan-loops). */
export async function planLoopsEvent(deps: PlanLoopsDeps, input: z.output<typeof planLoopsEventInputSchema>): Promise<null> {
  const mine = await account(deps);
  if (!mine) return null;
  deps.track(input.event, { plan: mine.plan, ...(input.mode ? { mode: input.mode } : {}) });
  return null;
}
