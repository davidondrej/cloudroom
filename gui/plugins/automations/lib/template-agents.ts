import { MODEL_LEVELS } from "@cloudroom/domain/model-levels";
import { permissionModeValues, supportedPermissionMode } from "@cloudroom/domain/permission-modes";
import type { RoomPluginApi } from "@cloudroom/plugin-sdk";
import type { PermissionMode, ReasoningLevel, ResolvedCreateAutomationInput } from "../src/rpc-types.js";
import { offeredAgent, parseBackoffMaxMs, templateIfChanged, type LoopTemplate, type TemplateAgent } from "../templates.js";

type Agent = Pick<LoopTemplate, "providerId" | "model" | "reasoningLevel">;
type Sdk = Pick<RoomPluginApi["sdk"], "cloudroom" | "system">;
type Models = Parameters<typeof offeredAgent>[1];

const CODEX_EFFORTS: ReasoningLevel[] = ["low", "medium", "high", "xhigh"];
// An Opus template without Claude Code connected starts on Gemini 4 Neon in Antigravity, else GPT-6.3-Astra in Codex
// (David, 2026-11-24). A loop at its plan limit uses the account's own list instead (src/fallback.ts).
const OPUS_FALLBACK: TemplateAgent[] = [
  { providerId: "acp-antigravity", model: "gemini-4-neon", reasoningLevel: "xhigh" },
  { providerId: "codex", model: "gpt-6.3-astra", reasoningLevel: "xhigh" },
];
function sameLevelAgent(execution: Agent): TemplateAgent {
  const toCodex = execution.providerId === "claude-code";
  const model = execution.model.toLowerCase();
  const level =
    MODEL_LEVELS.find((entry) =>
      model.includes(toCodex ? entry.claude : entry.codex),
    ) ?? MODEL_LEVELS[1]!;
  const efforts: readonly ReasoningLevel[] = toCodex
    ? CODEX_EFFORTS
    : level.claudeEfforts;
  return {
    providerId: toCodex ? "codex" : "claude-code",
    model: toCodex ? level.codexModel : level.claudeModel,
    ...(efforts.includes(execution.reasoningLevel)
      ? { reasoningLevel: execution.reasoningLevel }
      : {}),
  };
}

/** The agents a template starts on when its own isn't connected, in order: OPUS_FALLBACK for Opus (or an unknown or
 *  default Claude model), else the other provider's model of the same level. */
export function fallbackAgents(execution: Agent): TemplateAgent[] {
  const model = execution.model.toLowerCase();
  const level = MODEL_LEVELS.find((entry) => model.includes(entry.claude));
  if (execution.providerId === "claude-code" && (!level || level.claude === "opus"))
    return OPUS_FALLBACK;
  return [sameLevelAgent(execution)];
}

const connectAgent = "Connect an agent in Settings → Agents to enable this loop.";

/** Cloudroom's Uncensored fallback model when a user has no frontier model logged in (ADR 20261215-173216). */
export const UNCENSORED_DEEPSEEK_1214: Agent = {
  providerId: "uncensored",
  model: "uncensored/deepseek-v4-1-flash-1214-uncensored",
  reasoningLevel: "high",
};

const isAndroidApp = () =>
  (globalThis as { cloudroomNative?: { platform?: string } }).cloudroomNative?.platform === "android";

// Cloud logins belong to the account. Local readiness belongs to the actual execution host.
export async function readyAgents(
  sdk: Sdk, cloud: boolean, routing: { hostId?: string; environmentId?: string } = {},
  readCloud: () => Promise<{ connected?: string[] }> = () => sdk.cloudroom.automations({ action: "experimental_agents" }),
): Promise<Set<string>> {
  if (cloud) {
    const { connected } = await readCloud();
    if (!Array.isArray(connected)) throw new Error("Couldn’t check Cloud logins. Try again.");
    const ready = new Set(connected);
    if (isAndroidApp()) ready.delete("uncensored");
    return ready;
  }
  const { providers } = await sdk.system.providerStates({ ...routing, signal: AbortSignal.timeout(10_000) });
  const ready = new Set(providers.filter(p => p.status === "ready").map(p => p.providerId));
  if (isAndroidApp()) ready.delete("uncensored");
  // Local Uncensored registers a Pi bridge before the user upgrades or confirms the 18+ notice, so verify eligibility.
  if (ready.has("uncensored")) {
    const status = await sdk.cloudroom.uncensored?.().catch(() => null);
    if (!status?.eligible || !status?.accepted) ready.delete("uncensored");
  }
  return ready;
}

function usable(ready: ReadonlySet<string>, agent: TemplateAgent, allowUncensored = false) {
  if (!ready.has(agent.providerId) || agent.providerId === "cloudroom-agent") return false;
  if (agent.providerId === "uncensored") return allowUncensored && !isAndroidApp();
  return agent.providerId !== "pi" || /^(?!(?:uncensored|cloudroom)\/)[^/]+\/.+/u.test(agent.model);
}

export function agentFor(template: Agent, ready: ReadonlySet<string>, defaults: Agent | null): Agent | null {
  if (usable(ready, template, true)) return template;
  if (defaults && usable(ready, defaults, false)) return defaults;
  // Prefer frontier/subscription agents first; fall back to Uncensored DeepSeek 1214 only if none is ready.
  const candidates: TemplateAgent[] = [
    ...(["codex", "claude-code"].includes(template.providerId) ? fallbackAgents(template) : []),
    { providerId: "codex", model: MODEL_LEVELS[1]!.codexModel },
    { providerId: "claude-code", model: MODEL_LEVELS[1]!.claudeModel },
    { providerId: "acp-antigravity", model: "acp-default" },
    { providerId: "acp-cursor", model: "acp-default" },
    UNCENSORED_DEEPSEEK_1214,
  ];
  const other = candidates.find(a => ready.has(a.providerId) && (a.providerId !== "uncensored" || !isAndroidApp()));
  return other ? { ...other, reasoningLevel: other.reasoningLevel ?? "high" } : null;
}

/** Model catalogs may be project-specific. Share reads only within the current preview or activation. */
export function batchModels(load: Models): Models {
  const reads = new Map<string, ReturnType<Models>>();
  return id => {
    const read = reads.get(id) ?? load(id);
    reads.set(id, read);
    return read;
  };
}

export async function templateAgents(template: LoopTemplate, ready: ReadonlySet<string>, defaults: Agent | null, models?: Models) {
  const turns = template.agents?.filter(a => usable(ready, a, a.providerId === "uncensored")) ?? [];
  const selected = turns[0] ?? agentFor(template, ready, defaults);
  if (!selected) throw new Error(connectAgent);
  const offered = await Promise.all((turns.length ? turns : [selected]).map(a => models ? offeredAgent(a, models) : a));
  const first = offered[0]!;
  return {
    providerId: first.providerId, model: first.model,
    reasoningLevel: first.reasoningLevel ?? template.reasoningLevel,
    ...(offered.length > 1 ? { agents: offered } : {}),
  };
}

type Providers = Readonly<Awaited<ReturnType<RoomPluginApi["sdk"]["providers"]["list"]>>>;

/** All agents taking turns share one permission mode. */
export function templatePermission(
  providers: Providers, agent: { providerId: string; agents?: TemplateAgent[] }, ceiling: PermissionMode = "full",
) {
  const modes = (agent.agents ?? [agent]).map(a => providers.find(p => p.id === a.providerId)?.capabilities.permissionModes);
  const mode = supportedPermissionMode(ceiling, permissionModeValues.filter(m => modes.every(list => list?.includes(m))));
  if (!mode) throw new Error("No compatible permission mode. Choose another agent in Settings → Agents.");
  return mode;
}

export function localTemplateInput(
  template: LoopTemplate, agent: Awaited<ReturnType<typeof templateAgents>>,
  projectId: string, permissionMode: PermissionMode, timezone: string,
): ResolvedCreateAutomationInput {
  const ifChanged = templateIfChanged(template);
  return {
    projectId, name: template.name, origin: "human", priority: template.priority, enabled: true,
    trigger: { triggerType: "schedule", cron: template.cron, timezone },
    execution: {
      mode: "agent", prompt: template.prompt, ...agent, permissionMode, environment: { type: "project-default" },
      ...(ifChanged ? { ifChanged } : {}),
      ...(template.backoff ? { backoff: { maxMs: parseBackoffMaxMs(template.maxInterval) } } : {}),
    },
  };
}

export async function firstRun(run: Promise<unknown>) {
  try {
    await run;
  } catch (error) {
    throw new Error(`Loop saved, but its first run couldn’t start. ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function cloudLoopId(response: unknown): string {
  const loop = (response as { automation?: { id?: string; existing?: boolean } } | null)?.automation;
  if (loop?.existing) throw new Error("This loop already exists. Check its status in Overview.");
  if (!loop?.id) throw new Error("Cloud did not return a loop ID.");
  return loop.id;
}
