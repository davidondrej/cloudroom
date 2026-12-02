import { z } from "zod";
import type { RoomPluginApi } from "@cloudroom/plugin-sdk";
import { formatModelName, PERSONAL_PROJECT_ID } from "../lib/format-schedule.js";
import { LOOP_TEMPLATES, type LoopTemplate } from "../templates.js";
import { forgetCloud } from "./paused.js";
import type { AutomationService } from "./service.js";
import { runsBetween } from "./usage.js";

// The 1-click Loops pop-up (ADR 20261201-134030, docs/scopes/loops.md#after-buying-a-plan).
// The website decides eligibility and skip backoff (web/lib/popups.ts) and passes `{ mode, day }` here.
// This plugin checks active recurring loop count (<= 2), ranks non-Personal projects,
// picks each template's agent, and turns on Cloud or Local loops.

export type PlanLoopsDeps = {
  sdk: Pick<RoomPluginApi["sdk"], "cloudroom" | "projects" | "providers">;
  service: Pick<AutomationService, "list" | "create">;
  track: (action: "viewed" | "enabled" | "later" | "closed", properties?: Record<string, string | number>) => void;
};

const PLANS = new Set(["free", "pro", "super", "ultra"]);
const DAY = 86_400_000;
const MAX_EXISTING_LOOPS = 2;
const TICKETS = ["security-sweep", "dependency-sweep", "side-effects-review"];
const ESSENTIAL = TICKETS.flatMap((id) => LOOP_TEMPLATES.filter((template) => template.id === id && !template.localOnly));
const GITHUB = /^(?:https:\/\/github\.com\/|git@github\.com:)[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+\/?$/u;

export const planLoopsModeSchema = z.enum(["new-paid", "existing-paid", "free"]);
export type PlanLoopsMode = z.output<typeof planLoopsModeSchema>;
export const planLoopsInputSchema = z.object({ mode: planLoopsModeSchema, day: z.number().int().min(1) }).strict();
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
      isGitHub: z.boolean(),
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
    timezone: z.string().min(1),
    execution: z.enum(["cloud", "local"]).default("cloud"),
    mode: planLoopsModeSchema.optional(),
  })
  .strict();
export const planLoopsEnableOutputSchema = z.object({ added: z.number(), failed: z.number(), error: z.string().nullable() }).strict();
export const planLoopsEventInputSchema = z.object({ event: z.enum(["viewed", "later", "closed"]), mode: planLoopsModeSchema.optional() }).strict();

type Status = Awaited<ReturnType<PlanLoopsDeps["sdk"]["cloudroom"]["status"]>>;
type Providers = Awaited<ReturnType<PlanLoopsDeps["sdk"]["providers"]["list"]>>;
type Defaults = Awaited<ReturnType<PlanLoopsDeps["sdk"]["projects"]["defaultExecutionOptions"]>>;
type Agent = Pick<LoopTemplate, "providerId" | "model" | "reasoningLevel">;
type CloudLoop = { name: string; thread_id: string; project_id?: string | null; enabled?: boolean; cron?: string | null; run_at?: string | null };
type LocalLoop = { name: string; enabled?: boolean; trigger?: { triggerType?: string } };

async function account(deps: PlanLoopsDeps) {
  const status = await deps.sdk.cloudroom.status().catch(() => null);
  const plan = status?.plan, id = status?.account?.id;
  return status && plan && id && PLANS.has(plan) ? { id, plan, status } : null;
}

const running = (local: readonly LocalLoop[], cloud: CloudLoop[], projectId: string) =>
  new Set([
    ...cloud.filter((loop) => loop.thread_id === projectId || loop.project_id === projectId).map((loop) => loop.name),
    ...local.map((loop) => loop.name),
  ]);

/** Count enabled recurring loops only (excludes finished/one-shot Wake timers). */
const isRecurringCloud = (loop: CloudLoop) => loop.enabled !== false && !(loop.run_at && !loop.cron);
const isRecurringLocal = (loop: LocalLoop) => loop.enabled !== false && loop.trigger?.triggerType !== "once";

const harnessesSchema = z.object({ harnesses: z.array(z.object({ id: z.string() })) });
function inCloud(status: Status, providerId: string): boolean {
  const offered = harnessesSchema.safeParse(status);
  return !offered.success || offered.data.harnesses.some((harness) => providerId === harness.id || providerId.startsWith(`acp-${harness.id}`));
}

/** The agent a template's loop gets: the template's own when available, else the project's default. */
export function agentFor(template: LoopTemplate, providers: Providers, defaults: Defaults, status: Status, cloud = true): Agent | null {
  if (providers.some((provider) => provider.id === template.providerId && provider.available)) return template;
  if (!defaults) return null;
  if (cloud) {
    if (!inCloud(status, defaults.providerId) || (defaults.providerId === "pi" && !/^[^/]+\/.+/u.test(defaults.model))) return null;
  } else if (providers.length > 0 && !providers.some((provider) => provider.id === defaults.providerId && provider.available)) {
    return null;
  }
  return defaults;
}

function agentsMap(providers: Providers, defaults: Defaults, status: Status, cloud: boolean) {
  return Object.fromEntries(ESSENTIAL.map((template) => {
    const agent = agentFor(template, providers, defaults, status, cloud);
    const levels = providers.find((provider) => provider.id === agent?.providerId)?.reasoningLevels;
    return [template.id, agent && { providerId: agent.providerId, model: formatModelName(agent.model), level: levels?.find((level) => level.id === agent.reasoningLevel)?.label ?? agent.reasoningLevel }];
  }));
}

/** Builds the pop-up payload for a server-approved offer, or null when the user already has >2 loops or all 3 are on. */
export async function planLoops(deps: PlanLoopsDeps, offer: PlanLoopsOffer, now = Date.now()): Promise<PlanLoops | null> {
  const mine = await account(deps);
  if (!mine || (offer.mode === "free") !== (mine.plan === "free")) return null;
  const sorted = (await deps.sdk.projects.list())
    .filter((project) => project.id !== PERSONAL_PROJECT_ID)
    .sort((a, b) => b.updatedAt - a.updatedAt);
  if (sorted.length === 0) return null;
  const localByProject = new Map(sorted.map((project) => [project.id, deps.service.list({ projectId: project.id })]));
  const localActiveCount = [...localByProject.values()].flat().filter(isRecurringLocal).length;
  if (offer.mode !== "new-paid" && localActiveCount > MAX_EXISTING_LOOPS) return null;

  const [cloud, providers] = await Promise.all([
    deps.sdk.cloudroom.automations({ action: "list" }),
    deps.sdk.providers.list().catch(() => []),
  ]);
  const cloudList = (cloud.automations ?? []) as CloudLoop[];
  const activeLoops = localActiveCount + cloudList.filter(isRecurringCloud).length;
  if (offer.mode !== "new-paid" && activeLoops > MAX_EXISTING_LOOPS) return null;

  const ownAll = ESSENTIAL.every((template) => providers.some((provider) => provider.id === template.providerId && provider.available));
  const projects = await Promise.all(
    sorted.map(async (project) => {
      const isGitHub = GITHUB.test(project.gitRemoteUrl ?? "");
      const names = running(localByProject.get(project.id) ?? [], cloudList, project.id);
      const defaults = ownAll ? null : await deps.sdk.projects.defaultExecutionOptions({ projectId: project.id }).catch(() => null);
      return {
        id: project.id,
        name: project.name,
        isGitHub,
        on: ESSENTIAL.filter((template) => names.has(template.name)).map((template) => template.id),
        agents: agentsMap(providers, defaults, mine.status, offer.mode !== "free" && isGitHub),
      };
    }),
  );
  const open = projects.filter((project) => project.on.length < ESSENTIAL.length);
  if (open.length === 0) return null;

  return {
    account: mine.id,
    plan: mine.plan,
    mode: offer.mode,
    day: offer.day,
    activeLoops,
    loops: ESSENTIAL.map((template) => ({
      id: template.id,
      name: template.name,
      description: template.description.split(". ")[0]!.replace(/\.?$/u, "."),
      runsPerDay: runsBetween(template.cron, "UTC", now, now + DAY),
      needs: providers.find((provider) => provider.id === template.providerId)?.displayName ?? template.providerId,
    })),
    projects: [...open, ...projects.filter((project) => !open.includes(project))],
  };
}

/** Turns the picked loops on (Cloud or Local) for one project. Loops the project already runs are skipped. */
export async function enablePlanLoops(deps: PlanLoopsDeps, input: z.output<typeof planLoopsEnableInputSchema>): Promise<z.output<typeof planLoopsEnableOutputSchema>> {
  const mine = await account(deps);
  if (!mine) throw new Error("Sign in to enable loops.");
  const cloudMode = input.execution === "cloud";
  const [cloud, providers, defaults] = await Promise.all([
    cloudMode ? deps.sdk.cloudroom.automations({ action: "list" }) : deps.sdk.cloudroom.automations({ action: "list" }).catch(() => ({ automations: [] })),
    deps.sdk.providers.list().catch(() => []),
    deps.sdk.projects.defaultExecutionOptions({ projectId: input.projectId }).catch(() => null),
  ]);
  const names = running(deps.service.list({ projectId: input.projectId }), (cloud.automations ?? []) as CloudLoop[], input.projectId);
  const todo = ESSENTIAL.filter((template) => input.templates.includes(template.id) && !names.has(template.name));
  const results = await Promise.allSettled(
    todo.map(async (template) => {
      const agent = agentFor(template, providers, defaults, mine.status, cloudMode);
      if (!agent) throw new Error(`${template.name} needs an agent${cloudMode ? " that runs in the Cloud" : ""}.`);
      if (cloudMode) {
        return deps.sdk.cloudroom.automations({
          action: "create", project: input.projectId, name: template.name, prompt: template.prompt, cron: template.cron, timezone: input.timezone,
          harness: agent.providerId, model: agent.model, reasoning: agent.reasoningLevel, priority: template.priority,
        });
      }
      return deps.service.create({
        projectId: input.projectId,
        name: template.name,
        enabled: true,
        origin: "human",
        priority: template.priority,
        trigger: { triggerType: "schedule", cron: template.cron, timezone: input.timezone },
        execution: {
          mode: "agent",
          prompt: template.prompt,
          providerId: agent.providerId,
          model: agent.model,
          reasoningLevel: agent.reasoningLevel,
          permissionMode: defaults?.permissionMode ?? "full",
          environment: { type: "project-default" },
        },
      });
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
