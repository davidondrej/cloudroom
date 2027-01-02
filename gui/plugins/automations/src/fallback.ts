import { clampPermissionModeToCeiling, isLoopRefusalFallback, type LoopRefusalFallback } from "@cloudroom/domain";
import type { RoomPluginApi } from "@cloudroom/plugin-sdk";
import { z } from "zod";
import type { TemplateAgent as LoopAgent } from "../templates.js";
import {
  decodeAutomationRow,
  getAutomation,
  listAutomationRuns,
  updateAutomation,
  type AutomationRow,
  type Db,
} from "./data.js";
import type { AutomationExecution } from "./rpc-types.js";
import { providerRoutingForEnvironment } from "./provider-permissions.js";

type AgentExecution = Extract<AutomationExecution, { mode: "agent" }>;
export type FallbackSdk = {
  plugins?: Pick<RoomPluginApi["sdk"]["plugins"], "callRpc">;
  providers?: Pick<RoomPluginApi["sdk"]["providers"], "list">;
  hosts?: { list(args: { signal: AbortSignal }): Promise<{ id: string; maxPermissionMode?: AgentExecution["permissionMode"] }[]> };
  environments?: Pick<RoomPluginApi["sdk"]["environments"], "get">;
  system?: Pick<RoomPluginApi["sdk"]["system"], "usageLimits" | "providerStates"> &
    Partial<Pick<RoomPluginApi["sdk"]["system"], "config">>;
  cloudroom?: Pick<RoomPluginApi["sdk"]["cloudroom"], "automations"> &
    Partial<Pick<RoomPluginApi["sdk"]["cloudroom"], "snippets" | "refusalCheck" | "uncensored">>;
  threads: {
    get?(args: { threadId: string }): Promise<unknown>;
    stop?(args: { threadId: string }): Promise<unknown>;
  } & Partial<Pick<RoomPluginApi["sdk"]["threads"], "defaultExecutionOptions" | "update">>;
};
/** The website's own preset (web/lib/automations.ts), for an app that can't read the account's list, say signed out. */
const PRESET: LoopAgent[] = [
  { providerId: "acp-antigravity", model: "gemini-4-neon", reasoningLevel: "high" },
  { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high" },
  { providerId: "codex", model: "gpt-6.3-astra", reasoningLevel: "high" },
  { providerId: "cloudroom-agent", model: "cloudroom/deepseek-v4.1-flash-1214", reasoningLevel: "high" },
];
const SOFT_REFUSAL_AGENTS: Record<"uncensored" | "gemini", LoopAgent> = {
  uncensored: {
    providerId: "uncensored",
    model: "uncensored/deepseek-v4-1-flash-1214-uncensored",
    reasoningLevel: "high",
  },
  gemini: {
    providerId: "acp-antigravity",
    model: "gemini-4-neon",
    reasoningLevel: "xhigh",
  },
};
const USAGE_CACHE_MS = 60_000;
const LIMIT_SUSPECT_MS = 10 * 60_000;
const CAN_RUN_TIMEOUT_MS = 5_000;
const usageCache = new Map<
  string,
  {
    at: number;
    windows:
      | { label: string; usedPercent: number; resetsAt: string | null; model?: unknown }[]
      | null;
  }
>();
// How long a loop passes over an agent after its run there: a week once refused (ADR 20261119-091500), a day when its
// model was unavailable, an hour once it stopped at a limit, or failed as a fallback. By loop and provider, kept until the app restarts.
const HOLD_MS = { refused: 7 * 86_400_000, model: 24 * 60 * 60_000, limit: 3_600_000, failed: 3_600_000 };
type Hold = keyof typeof HOLD_MS;
const holds = new Map<string, { until: number; why: Hold }>();
const healedAt = new Map<string, number>();
const holdsResetAt = new Map<string, number>();
const softRefusalHolds = new Map<
  string,
  { until: number; target: "uncensored" | "gemini" }
>();
const MODEL_UNAVAILABLE_CODES = new Set([
  "model_not_found",
  "modelNotFound",
  "invalid_model",
  "model_rejected",
]);
const MODEL_UNAVAILABLE_TEXT =
  /issue with the selected model|no longer offers the selected model|doesn't know the selected model|refused model |model is not supported when using Codex with a ChatGPT account|login can't use this model|\b(?:model_not_found|modelNotFound|invalid_model|model_rejected)\b|\bthe model ["'`]?[\w./:@-]+["'`]? (?:does not exist|is not (?:available|offered))|\bmodel ["'`][\w./:@-]+["'`] (?:does not exist|(?:was )?not found|is not (?:available|offered))|\bmodels\/[\w./:@-]+ (?:is )?not found/i;

/** True when a provider or host rejected the selected model as retired, unknown, or inaccessible. */
export function isModelUnavailableError(
  error?: string | null,
  errorInfo?: { providerCode?: string | null; code?: string | null } | null,
): boolean {
  return (
    MODEL_UNAVAILABLE_CODES.has(errorInfo?.providerCode ?? "") ||
    MODEL_UNAVAILABLE_CODES.has(errorInfo?.code ?? "") ||
    (typeof error === "string" && MODEL_UNAVAILABLE_TEXT.test(error))
  );
}

// When each provider last stopped a run at a limit, until the app restarts.
const stoppedAt = new Map<string, number>();
// On the X Subscription, these run other makers' models on prepaid credit, which has no bar.
const CREDIT_PROVIDERS = new Set(["acp-grok", "acp-cursor"]);
const CREDIT_HOLD_MS = 6 * 3_600_000;
const JUST_STOPPED_MS = 5 * 60_000;

export function passOver(automationId: string, providerId: string, why: Hold): void {
  if (why === "limit") stoppedAt.set(providerId, Date.now());
  holds.set(`${automationId}:${providerId}`, { until: Date.now() + HOLD_MS[why], why });
}
export function canHealModel(automationId: string, providerId: string): boolean {
  const at = healedAt.get(`${automationId}:${providerId}`);
  return at === undefined || Date.now() - at >= HOLD_MS.model;
}
export function markModelHealed(automationId: string, providerId: string): void {
  healedAt.set(`${automationId}:${providerId}`, Date.now());
}
export function clearModelHealed(automationId: string): void {
  const prefix = `${automationId}:`;
  for (const key of healedAt.keys()) if (key.startsWith(prefix)) healedAt.delete(key);
}
export function clearHolds(automationId: string): void {
  const prefix = `${automationId}:`;
  for (const key of holds.keys()) if (key.startsWith(prefix)) holds.delete(key);
  for (const key of softRefusalHolds.keys()) if (key.startsWith(prefix)) softRefusalHolds.delete(key);
  clearModelHealed(automationId);
  holdsResetAt.set(automationId, Date.now());
}
export function holdsResetTime(automationId: string): number {
  return holdsResetAt.get(automationId) ?? 0;
}
function holdOn(automationId: string, providerId: string): Hold | null {
  const hold = holds.get(`${automationId}:${providerId}`);
  return hold && hold.until > Date.now() ? hold.why : null;
}
// A provider seen at its limit stays suspect until the full window resets, or 10 minutes when the reset is unknown (#1807).
const limitedUntil = new Map<string, number>();
// Loops whose last run switched: the next one checks usage again, so an unknown reset can't send it back early.
const switched = new Set<string>();

async function safely<T>(
  call: () => Promise<T> | undefined,
): Promise<T | null> {
  try {
    return (await call()) ?? null;
  } catch {
    return null;
  }
}

// Undefined selects the primary computer's active account. Naming that host would read Codex's CLI login.
// Null means the target couldn't be resolved, so its usage is unknown.
type UsageHost = string | undefined | null;
export async function usageHost(
  sdk: FallbackSdk,
  environment: AgentExecution["environment"],
): Promise<UsageHost> {
  if (!sdk.system) return null;
  const { hostId, environmentId } = providerRoutingForEnvironment(environment);
  if (!hostId && !environmentId) return undefined;
  const [target, config] = await Promise.all([
    environmentId
      ? safely(() => sdk.environments?.get({ environmentId, signal: AbortSignal.timeout(CAN_RUN_TIMEOUT_MS) }))
      : null,
    safely(() => sdk.system?.config?.({ signal: AbortSignal.timeout(CAN_RUN_TIMEOUT_MS) })),
  ]);
  const id = hostId ?? target?.hostId;
  if (!id || (sdk.system?.config && !config)) return null;
  return id === config?.primaryHostId ? undefined : id;
}

const usageKey = (hostId: UsageHost, providerId: string, accountId?: string) =>
  JSON.stringify({ hostId, providerId, accountId });
const accountsSchema = z.array(z.object({
  id: z.string(),
  inUse: z.boolean(),
  remoteReady: z.boolean().optional(),
  limitedLogin: z.boolean().optional(),
}));

async function atLimit(
  sdk: FallbackSdk,
  host: Promise<UsageHost>,
  providerId: string,
  model: string,
  fresh: boolean,
): Promise<boolean | null> {
  const target = await host;
  if (target === null) return null;
  let accountId: string | undefined;
  if (target && sdk.plugins && (providerId === "claude-code" || providerId === "codex")) {
    const accounts = await safely(() => sdk.plugins?.callRpc({
      pluginId: "accounts", method: "accounts.list", input: { provider: providerId },
      outputSchema: accountsSchema, signal: AbortSignal.timeout(CAN_RUN_TIMEOUT_MS),
    }));
    if (!accounts) return null;
    const active = accounts.find((account) => account.inUse);
    // Paired machines follow added Codex accounts and Claude accounts with a saved one-year token.
    if (active) {
      const remote = providerId === "codex"
        ? active.id !== "local"
        : active.remoteReady ?? (active.id !== "local" && active.limitedLogin);
      if (remote) accountId = active.id;
    }
  }
  const key = usageKey(target, providerId, accountId);
  const cached = usageCache.get(key);
  let windows = cached?.windows ?? null;
  if (fresh || !cached || Date.now() - cached.at >= USAGE_CACHE_MS) {
    const hostId = accountId === undefined ? target : undefined;
    const usage = (
      await safely(() => sdk.system?.usageLimits({ hostId, providerId }))
    )?.[providerId];
    windows = usage?.status === "ok" && usage.windows.length > 0 ? usage.windows : null;
    usageCache.set(key, { at: Date.now(), windows });
  }
  if (windows === null) return null;
  // On Grok Build and Cursor, Grok, Composer and Auto keep their own pool.
  const otherMaker = !/default|auto|composer|grok/iu.test(model);
  const stopped = stoppedAt.get(providerId);
  const spendLeft = windows.some(
    (window) => window.label === "On-demand spend" && window.usedPercent < 100,
  );
  // Right after a stop (`runAgainSoon`), its bar can still be old: one at 90% or more is likely the limit it hit.
  const justStopped =
    fresh && stopped !== undefined && Date.now() - stopped < JUST_STOPPED_MS;
  const full = windows.filter((window) => {
    if (window.usedPercent < (justStopped ? 90 : 100)) return false;
    // The X Subscription's spend cap stops only other makers' models.
    if (window.model === "spend") return otherMaker;
    // So does an older plan's 3P pool, but extra spend may still pay for them. Unlimited spend has no bar, so a run must
    // have stopped there first.
    if (window.model === "3p")
      return otherMaker && !spendLeft && stopped !== undefined;
    if (typeof window.model === "string")
      return model.toLowerCase().includes(window.model);
    // Antigravity counts other makers' models apart from Gemini.
    return !(window.label.endsWith("3P") && model.startsWith("gemini"));
  });
  const resets = full.map((window) => Date.parse(window.resetsAt ?? "") || 0);
  // No bar says why a run stopped: the credit is likely gone, so wait 6 hours. The run right after a stop (`fresh`)
  // always switches, or a daily loop never would.
  if (
    !full.length &&
    otherMaker &&
    CREDIT_PROVIDERS.has(providerId) &&
    stopped !== undefined &&
    (fresh || Date.now() < stopped + CREDIT_HOLD_MS)
  )
    resets.push(stopped + CREDIT_HOLD_MS);
  if (resets.length)
    limitedUntil.set(
      usageKey(target, providerId),
      Math.max(Date.now() + LIMIT_SUSPECT_MS, ...resets),
    );
  return resets.length > 0;
}

async function machineLimit(
  sdk: FallbackSdk,
  { hostId, environmentId }: ReturnType<typeof providerRoutingForEnvironment>,
  signal: AbortSignal,
) {
  const hosts = await sdk.hosts?.list({ signal });
  if (!hosts?.length) return;
  // Avoid loading the app settings when the limit is the same on every machine.
  const first = hosts[0]!.maxPermissionMode;
  if (hosts.every((host) => host.maxPermissionMode === first)) return first;
  const id = hostId ?? (environmentId
    ? (await sdk.environments?.get({ environmentId, signal }))?.hostId
    : (await sdk.system?.config?.({ signal }))?.primaryHostId);
  return hosts.find((host) => host.id === id)?.maxPermissionMode;
}

// Usage shows without a CLI (a Mac with only a Cloud login), so only a provider ready on the loop's host takes over.
// Only that provider is checked, for at most 5 seconds; no answer in time means it doesn't take over.
async function canRun(
  sdk: FallbackSdk,
  providerId: string,
  environment: AgentExecution["environment"],
  permissionMode?: AgentExecution["permissionMode"],
): Promise<boolean> {
  const where = providerRoutingForEnvironment(environment);
  const signal = AbortSignal.timeout(CAN_RUN_TIMEOUT_MS);
  // Spawn applies the machine limit before validating the provider. Read both alongside the host's readiness check.
  const [states, providers, ceiling] = await Promise.all([
    safely(() => sdk.system?.providerStates({ ...where, providerId, signal })),
    permissionMode && safely(() => sdk.providers?.list({ providerId, signal })),
    permissionMode && safely(() => machineLimit(sdk, where, signal)),
  ]);
  const permissionModes = providers?.find((entry) => entry.id === providerId)?.capabilities.permissionModes;
  if (permissionMode && permissionModes && ceiling) {
    const mode = clampPermissionModeToCeiling({ ceiling, permissionMode, permissionModes });
    if (mode === null || !permissionModes.includes(mode)) return false;
  }
  const ready =
    states?.providers.some(
      (state) => state.providerId === providerId && state.status === "ready",
    ) ?? false;
  if (!ready) return false;
  // Local Uncensored registers its Pi bridge before the user upgrades or confirms the 18+ notice, so verify eligibility.
  if (providerId === "uncensored") {
    const status = await safely(() =>
      sdk.cloudroom?.uncensored?.({ action: "status" }),
    );
    return Boolean(status?.eligible && status?.accepted);
  }
  return true;
}

// Server caches loop settings per account and invalidates on writes and account switches.
async function readLoopSettings(sdk: FallbackSdk): Promise<{
  agents: LoopAgent[];
  refusalFallback: LoopRefusalFallback;
}> {
  const saved = await safely(() =>
    sdk.cloudroom?.automations({ action: "settings", cached: true }),
  );
  const agents =
    saved?.fallback === false
      ? []
      : (saved?.agents?.map(({ provider, model, reasoning }) => ({
          providerId: provider,
          model: model!,
          ...(reasoning
            ? { reasoningLevel: reasoning as LoopAgent["reasoningLevel"] }
            : {}),
        })) ?? PRESET);
  return {
    agents,
    refusalFallback: isLoopRefusalFallback(saved?.refusal_fallback)
      ? saved.refusal_fallback
      : "off",
  };
}

/** The agents loops fall back to, in order (docs/scopes/loop-fallback.md); none while that is off. */
function fallbackList(sdk: FallbackSdk): Promise<LoopAgent[]> {
  return readLoopSettings(sdk).then((settings) => settings.agents);
}

/** Soft-refusal fallback target ('uncensored' by default once SQL is applied, ADR 20261221-223500). */
export function refusalFallbackSetting(
  sdk: FallbackSdk,
): Promise<LoopRefusalFallback> {
  return readLoopSettings(sdk).then((settings) => settings.refusalFallback);
}

/** True when the configured soft-refusal fallback target is ready to run in this loop's environment. */
export function canRunSoftRefusalTarget(
  sdk: FallbackSdk,
  target: "uncensored" | "gemini",
  environment: AgentExecution["environment"],
  permissionMode?: AgentExecution["permissionMode"],
): Promise<boolean> {
  return canRun(sdk, SOFT_REFUSAL_AGENTS[target].providerId, environment, permissionMode);
}

/** Records a confirmed soft refusal so the loop's next runs switch to the user's chosen target. */
export function noteSoftRefusal(
  automationId: string,
  providerId: string,
  target: "uncensored" | "gemini",
): void {
  softRefusalHolds.set(`${automationId}:${providerId}`, {
    until: Date.now() + HOLD_MS.refused,
    target,
  });
}

// The last run that ended. The newest run is this one, still running.
function lastEnded(db: Db, automationId: string) {
  return listAutomationRuns(db, { automationId, limit: 2 }).find(
    (run) => run.status !== "running",
  );
}

// run.ts skips a run its plan limit stopped (ADR 0344), or a retired/unavailable model stopped.
export function limitSkipped(db: Db, automationId: string): boolean {
  return lastEnded(db, automationId)?.skipReason?.startsWith("plan limit:") === true;
}
function modelSkipped(db: Db, automationId: string): boolean {
  return lastEnded(db, automationId)?.skipReason?.startsWith("model unavailable:") === true;
}

/** A loop with several agents gives each run the next one (docs/scopes/loops.md), past any at its plan limit or not
 *  ready where the loop runs, unless all are. The run count is read before this run counts (a manual run never does). */
async function nextAgent(
  sdk: FallbackSdk,
  host: Promise<UsageHost>,
  automation: AutomationRow,
  execution: AgentExecution & { agents: LoopAgent[] },
): Promise<LoopAgent> {
  const { agents } = execution;
  const turn = automation.runCount;
  const order = agents.map((_, index) => agents[(turn + index) % agents.length]!);
  for (const agent of order) {
    if (
      (await atLimit(sdk, host, agent.providerId, agent.model, false)) !== true &&
      (await canRun(sdk, agent.providerId, execution.environment))
    )
      return agent;
  }
  return order[0]!;
}

/** Whether the loop's own agent can't take its next run: it's at its plan limit, or refused a recent run. */
async function isOut(
  sdk: FallbackSdk,
  host: Promise<UsageHost>,
  automation: AutomationRow,
  own: LoopAgent,
  failed: boolean,
): Promise<boolean> {
  const hold = holdOn(automation.id, own.providerId);
  const suspect =
    switched.delete(automation.id) ||
    failed ||
    (limitedUntil.size > 0 &&
      (limitedUntil.get(usageKey(await host, own.providerId)) ?? 0) > Date.now());
  const limit = suspect && (await atLimit(sdk, host, own.providerId, own.model, failed));
  // When usage can't be read, a run that just stopped at a limit still says so.
  return hold === "refused" || hold === "model" || limit === true || (limit === null && hold === "limit");
}

/** The first of the account's fallback agents that can run the loop: on another provider, not passed over, not at its
 *  limit, and ready where the loop runs. None while fallback is off, for the account or this loop. */
async function takeover(
  sdk: FallbackSdk,
  host: Promise<UsageHost>,
  automation: AutomationRow,
  execution: AgentExecution,
): Promise<LoopAgent | undefined> {
  if (execution.fallback === false) return undefined;
  for (const agent of await fallbackList(sdk)) {
    if (
      agent.providerId !== execution.providerId &&
      !holdOn(automation.id, agent.providerId) &&
      (await atLimit(sdk, host, agent.providerId, agent.model, false)) !== true &&
      (await canRun(sdk, agent.providerId, execution.environment, automation.targetThreadId ? undefined : execution.permissionMode))
    )
      return agent;
  }
  return undefined;
}

/** Whether a backup agent can redo a run its plan limit stopped. Not for a loop in its own thread: its next run moves it. */
export async function hasBackup(
  sdk: FallbackSdk,
  automation: AutomationRow,
): Promise<boolean> {
  const { automation: loop } = decodeAutomationRow(automation);
  if ("problem" in loop || loop.execution.mode !== "agent" || automation.targetThreadId !== null)
    return false;
  const { execution } = loop;
  return Boolean(await takeover(sdk, usageHost(sdk, execution.environment), automation, execution));
}

/** A plan-limit or dead-model skip counts as a failed run here, so the next run switches instead of retrying the same failure (#1807). */
const lastFailed = (db: Db, automation: AutomationRow) =>
  automation.lastRunStatus === "failed" ||
  (automation.lastRunStatus === "skipped" &&
    (limitSkipped(db, automation.id) || modelSkipped(db, automation.id)));

export async function loopAgent(
  sdk: FallbackSdk,
  db: Db,
  automation: AutomationRow,
  execution: AgentExecution,
  host = usageHost(sdk, execution.environment),
): Promise<LoopAgent> {
  const failed = lastFailed(db, automation);
  // The last run's retries would redo its work, so Stop cancels them before another agent takes over. A webhook run's
  // retry carries its own events, which the website no longer has: it stays, as on Cloud loops.
  const stopped = async () =>
    !failed ||
    automation.triggerType === "webhook" ||
    !automation.lastRunThreadId ||
    (await stopLastRun(sdk, automation.lastRunThreadId));
  // Agents that take turns skip to their next one instead of falling back. If the last run can't be stopped, this one
  // stays on its agent.
  if (execution.agents && execution.agents.length > 1) {
    const { agents } = execution;
    return (await stopped())
      ? nextAgent(sdk, host, automation, { ...execution, agents })
      : agents[(automation.runCount + agents.length - 1) % agents.length]!;
  }
  const own: LoopAgent = {
    providerId: execution.providerId,
    model: execution.model,
    reasoningLevel: execution.reasoningLevel,
    ...(execution.serviceTier === undefined
      ? {}
      : { serviceTier: execution.serviceTier }),
  };
  // Opt-in soft-refusal hold routes directly to Uncensored or Gemini when still enabled (ADR 20261217-090337).
  const softHold = softRefusalHolds.get(`${automation.id}:${execution.providerId}`);
  if (softHold && softHold.until > Date.now() && execution.fallback !== false) {
    if ((await refusalFallbackSetting(sdk)) === softHold.target) {
      const targetAgent = SOFT_REFUSAL_AGENTS[softHold.target];
      if (
        targetAgent.providerId !== execution.providerId &&
        !holdOn(automation.id, targetAgent.providerId) &&
        (await canRun(sdk, targetAgent.providerId, execution.environment, execution.permissionMode)) &&
        (await stopped())
      ) {
        switched.add(automation.id);
        return targetAgent;
      }
    }
  }
  if (!(await isOut(sdk, host, automation, own, failed))) return own;
  const other = await takeover(sdk, host, automation, execution);
  if (!other || !(await stopped())) return own;
  switched.add(automation.id);
  return other;
}

/** Before a repeating loop re-prompts its own thread: at its agent's limit the thread moves to a fallback agent, with
 *  its conversation, and goes back once its own is free. Never while it works. Once someone picks another agent for the
 *  thread, that one is its own. Returns the line the run's prompt starts with. */
export async function moveThread(
  sdk: FallbackSdk,
  db: Db,
  automation: AutomationRow,
  execution: AgentExecution,
  thread: { id: string; status: string; providerId?: string; environmentId?: string | null; executionTarget?: string },
  healModel?: (providerId: string, model: string, reasoningLevel?: LoopAgent["reasoningLevel"]) => Promise<LoopAgent | null>,
): Promise<string> {
  const { id: threadId, providerId, environmentId } = thread;
  const repeats = automation.triggerType === "schedule" || automation.triggerType === "interval";
  if (!repeats || !providerId || thread.executionTarget === "cloud") return "";
  const environment = environmentId ? { type: "reuse" as const, environmentId } : execution.environment;
  const host = usageHost(sdk, environment);
  const options = await safely(() => sdk.threads.defaultExecutionOptions?.({ threadId }));
  if (!options) return "";
  const now: LoopAgent = { providerId, model: options.model, reasoningLevel: options.reasoningLevel };
  const idle = thread.status === "idle" || thread.status === "error";
  const from = execution.moved?.to === providerId ? execution.moved.from : undefined;
  const own: AgentExecution = {
    ...execution,
    ...now,
    ...from,
    agents: undefined,
    environment,
  };
  // Off its own agent, it checks that one before every run, after an app restart too.
  if (from) switched.add(automation.id);
  const modelDead = idle && modelSkipped(db, automation.id);
  // A rejected fallback should give the thread back if its own agent is already free.
  const out = (modelDead && !from) || await isOut(sdk, host, automation, own, lastFailed(db, automation));
  // Step A for a dead/retired model on a same-thread loop: heal in place to this provider's default model first.
  if (modelDead && out) {
    const healed = canHealModel(automation.id, providerId)
      ? await healModel?.(providerId, now.model, now.reasoningLevel).catch(() => null)
      : null;
    if (healed && healed.model !== now.model) {
      const to = { providerId: healed.providerId, model: healed.model, reasoningLevel: healed.reasoningLevel };
      if (await safely(() => sdk.threads.update?.({ threadId, ...to }))) {
        markModelHealed(automation.id, providerId);
        if (from) return fallbackNote(automation, own, healed);
        const latest = getAutomation(db, automation.id);
        const saved = latest && decodeAutomationRow(latest).automation;
        if (saved && !("problem" in saved) && saved.execution.mode === "agent" && saved.execution.moved)
          updateAutomation(db, {
            projectId: automation.projectId,
            automationId: automation.id,
            patch: { execution: { ...saved.execution, moved: undefined } },
            keepPauseAge: true,
          });
        return "";
      }
    }
    // Already on the default model or same-provider heal failed: escalate to Step B (backup agent fallback).
    passOver(automation.id, providerId, "model");
  }
  // It stays on its own agent, or on the one it moved to while that one works.
  const stays = !idle || (from ? out && !holdOn(automation.id, providerId) : !out);
  let agent = stays ? undefined : out ? await takeover(sdk, host, automation, own) : from;
  while (agent) {
    const to = { providerId: agent.providerId, model: agent.model, reasoningLevel: agent.reasoningLevel };
    if (await safely(() => sdk.threads.update?.({ threadId, ...to }))) {
      const latest = getAutomation(db, automation.id);
      const saved = latest && decodeAutomationRow(latest).automation;
      if (saved && !("problem" in saved) && saved.execution.mode === "agent") {
        // Never save a dead model in `moved.from` so the loop doesn't revert to it once the 24h hold expires.
        const returnTo = from ?? (holdOn(automation.id, providerId) === "model" ? undefined : now);
        updateAutomation(db, {
          projectId: automation.projectId,
          automationId: automation.id,
          patch: { execution: { ...saved.execution, moved: out && returnTo ? { to: to.providerId, from: returnTo } : undefined } },
          keepPauseAge: true,
        });
      }
      return fallbackNote(automation, own, agent);
    }
    passOver(automation.id, to.providerId, "failed");
    agent = out ? await takeover(sdk, host, automation, own) : undefined;
  }
  return fallbackNote(automation, own, now);
}

const NAMES: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex", "acp-antigravity": "Antigravity", "acp-grok": "Grok Build", "acp-cursor": "Cursor", uncensored: "Uncensored", "cloudroom-agent": "Cloudroom" };

/** The line a fallback run's prompt starts with, so its agent knows why it runs and says so: a silent switch made runs
 *  that needed the loop's own agent fail with no reason anyone could see (#2153). Empty on the loop's own agent, and for
 *  agents that take turns. Cloud loops say the same (web/lib/automations.ts). */
export function fallbackNote(
  automation: AutomationRow,
  execution: AgentExecution,
  agent: LoopAgent,
): string {
  if (agent.providerId === execution.providerId || (execution.agents?.length ?? 0) > 1) return "";
  const own = NAMES[execution.providerId] ?? execution.providerId;
  const why =
    holdOn(automation.id, execution.providerId) === "refused" ||
    (softRefusalHolds.get(`${automation.id}:${execution.providerId}`)?.until ?? 0) > Date.now()
      ? `${own} refused one of its recent runs`
      : holdOn(automation.id, execution.providerId) === "model"
        ? `${own}'s model${execution.model ? ` (${execution.model})` : ""} wasn't available`
        : `${own} is at its plan limit`;
  return `Note from Cloudroom: this run is on ${NAMES[agent.providerId] ?? agent.providerId} · ${agent.model} instead of this loop's own ${own}${execution.model ? ` · ${execution.model}` : ""}, because ${why}. Say so in your reply and your report. If the task needs a tool you don't have here, report needs-you and stop instead of working around it.\n\n`;
}

// The last run's retries would redo its work on the limited provider. As after a failed run, Stop cancels them all,
// claimed or not, and pauses what the user queued there (#1807). A busy thread may already run one: then, or with a
// message mid-dispatch or a failed read or Stop, the loop leaves the thread and keeps its provider this run.
async function stopLastRun(
  sdk: FallbackSdk,
  threadId: string,
): Promise<boolean> {
  const thread = (await safely(() => sdk.threads.get?.({ threadId }))) as {
    status?: unknown;
    dispatchingMessageCount?: unknown;
  } | null;
  return (
    (thread?.status === "idle" || thread?.status === "error") &&
    thread.dispatchingMessageCount === 0 &&
    (await safely(() => sdk.threads.stop?.({ threadId }))) !== null
  );
}
