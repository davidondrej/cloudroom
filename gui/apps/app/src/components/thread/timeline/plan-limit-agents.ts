import { createContext, type ComponentType, type CSSProperties } from "react";
import { useQueries } from "@tanstack/react-query";
import { macIsOff } from "@/cloud/cloud-mode";
import {
  NEVER_STOP_DEFAULT_MODEL,
  reasoningLevelSchema,
  sameLevelModel,
  type ProviderInfo,
  type ReasoningLevel,
} from "@cloudroom/domain";
import type { ThreadTimelineViewRow } from "@cloudroom/thread-view";
import { stripModelBrandPrefix } from "@/components/pickers/model-brand-prefix";
import { resolveModelCatalogSelection } from "@/hooks/thread-creation-options/model-catalog-selection";
import {
  cloudCanRunHarness,
  useCloudroomThread,
  useLockedModels,
} from "@/hooks/queries/cloudroom-queries";
import {
  systemExecutionOptionsQueryOptions,
  useSystemConfig,
  useSystemExecutionOptions,
  useSystemProviderUsageLimits,
} from "@/hooks/queries/system-queries";
import { useThreadDefaultExecutionOptions } from "@/hooks/queries/thread-default-execution-options-query";
import { useThread } from "@/hooks/queries/thread-queries";
import {
  getProviderIconInfo,
  getProviderIconTintStyle,
} from "@/lib/display/provider-icons";
import { reasoningLevelLabel } from "@/lib/composer/labels";

type ProviderIconComponent = ComponentType<{ className?: string }>;

export interface PlanLimitModel {
  model: string;
  modelLabel: string;
  reasoningLevel: ReasoningLevel;
  reasoningLabel: string;
  /** Optional muted right-side hint in a model menu (e.g. "Default", "Recommended"). */
  detail?: string | null;
  /** Splits fast/low-credit Cloudroom Agent models from optional API-rate frontier models. */
  tier?: "default" | "frontier";
  /** Set while this model is at its limit. */
  resetsAt: string | null;
}

export interface PlanLimitAgent extends PlanLimitModel {
  providerId: string;
  name: string;
  icon: ProviderIconComponent;
  tint: CSSProperties | undefined;
  /** Every model of this agent, for its own menu. */
  models: PlanLimitModel[];
  /** Set when a click also gives it more access than the thread has. */
  permissionMode?: "full";
}

/** The id of the timeline's last row, when a plan limit stopped that turn. */
export const LatestPlanLimitRowIdContext = createContext<string | null>(null);

/** The last row, skipping warnings after it: a late one (say Codex's "MCP server did not start") must not hide an error's card. */
export function lastRowBeforeWarnings(
  rows: readonly ThreadTimelineViewRow[],
): ThreadTimelineViewRow | undefined {
  return rows.findLast(
    (row) =>
      row.kind !== "system" ||
      row.systemKind !== "operation" ||
      row.operationKind !== "warning",
  );
}

/** The card shows while the thread is stopped, or while another agent picks up after a switch with resend. */
export function findLatestPlanLimitRowId(
  rows: readonly ThreadTimelineViewRow[],
  running: boolean,
): string | null {
  let candidates = rows;
  for (;;) {
    const last = lastRowBeforeWarnings(candidates);
    if (last?.kind === "turn" && last.children) {
      candidates = last.children;
      continue;
    }
    if (last?.kind !== "system" || last.systemKind !== "error") return null;
    if (last.planLimitAccountSwitch) return null;
    if (last.planLimitSwitch)
      return last.planLimitSwitch.resend ? last.id : null;
    return (last.planLimit || last.refusal || last.usageCreditsRequired) && !running ? last.id : null;
  }
}

const SIGNED_OUT = new Set(["not_installed", "unauthenticated", "expired"]);
/** Cloudroom's own agent (plugins/provider-cloudroom-agent, docs/scopes/cloudroom-agent.md). It needs no plan of the
 *  user's, so the card offers it with a button of its own, beside the agents they already pay for. */
export const CLOUDROOM_AGENT_ID = "cloudroom-agent";
export const CLOUDROOM_DEFAULT_MODEL = NEVER_STOP_DEFAULT_MODEL;
/** Cloudroom's Uncensored harness (plugins/provider-uncensored, docs/scopes/uncensored.md): shown as its own split
 *  button on refusals and plan limits, defaulting to DeepSeek 1214 and gated through UncensoredGateDialog. */
export const UNCENSORED_AGENT_ID = "uncensored";
export const UNCENSORED_DEFAULT_MODEL =
  "uncensored/deepseek-v4-1-flash-1214-uncensored";

export const GEMINI_AGENT_ID = "acp-antigravity";

/** API-rate frontier models in Cloudroom Agent stay optional under a divider, never default. */
export function isCloudroomFrontierModel(model: string): boolean {
  const slug = model.replace(/^cloudroom\//u, "").toLowerCase();
  return (
    slug.startsWith("claude-") ||
    slug.startsWith("gpt-") ||
    slug.startsWith("gemini-")
  );
}

/** Splits Cloudroom Agent models into fast/low-credit (DeepSeek 1214 first) and API-rate frontier models. */
export function splitCloudroomModels<T extends { model: string }>(
  models: readonly T[],
): { fast: T[]; frontier: T[] } {
  const fast = [
    ...models.filter((entry) => entry.model === CLOUDROOM_DEFAULT_MODEL),
    ...models.filter(
      (entry) =>
        entry.model !== CLOUDROOM_DEFAULT_MODEL &&
        !isCloudroomFrontierModel(entry.model),
    ),
  ];
  const frontier = models.filter((entry) =>
    isCloudroomFrontierModel(entry.model),
  );
  return { fast, frontier };
}
export function cloudroomModelLabel(
  model: string,
  displayName?: string,
): string {
  const slug = model.replace(/^cloudroom\//u, "");
  if (slug === "deepseek-v4.1-flash-1214") return "DeepSeek 1214";
  if (displayName) {
    return displayName
      .replace(/^DeepSeek V4\.1 Flash 1214$/iu, "DeepSeek 1214")
      .replace(/^Claude\s+/iu, "")
      .trim();
  }
  return slug;
}

/** Every other signed-in agent this thread can switch to, each on its matching model.
 *  On refusals, Gemini (Antigravity) is preferred second right after Uncensored (ADR 20261216-230236);
 *  otherwise the Claude ↔ Codex pair comes first. */
export function usePlanLimitAgents(
  threadId: string,
  /** `only`: just these agents, so no other model list loads. */
  options: { refusal?: boolean; refusalModel?: string; enabled?: boolean; only?: readonly string[] } = {},
) {
  const enabled = options.enabled ?? true;
  const thread = useThread(threadId, { enabled }).data;
  const neverStopModel =
    useSystemConfig({ enabled }).data?.generalSettings?.neverStopModel ??
    CLOUDROOM_DEFAULT_MODEL;
  const isCloud = thread?.executionTarget === "cloud";
  const providerId = thread?.providerId ?? "";
  const environmentId = thread?.environmentId ?? null;
  const current = useSystemExecutionOptions({
    ...(environmentId ? { environmentId } : {}),
    providerId,
    enabled: enabled && Boolean(thread),
  });
  const cloud = useCloudroomThread(threadId, enabled && isCloud);
  const local = useThreadDefaultExecutionOptions(threadId, {
    enabled: enabled && !isCloud,
  });
  const currentModelLoaded = isCloud ? cloud.isFetched : local.isFetched;
  const currentModel = (isCloud ? cloud.data?.model : local.data?.model) ?? "";
  const currentReasoning = reasoningLevelSchema.safeParse(
    isCloud ? cloud.data?.reasoning : local.data?.reasoningLevel,
  ).data;
  const providers = current.data?.providers ?? [];
  const self = providers.find((provider) => provider.id === providerId);
  const others = enabled
    ? providers.filter(
        (provider) =>
          provider.id !== providerId &&
          provider.available &&
          (options.only?.includes(provider.id) ?? true) &&
          (!isCloud || cloudCanRunHarness(provider.id)),
      )
    : [];
  const catalogs = useQueries({
    queries: others.map((provider) =>
      systemExecutionOptionsQueryOptions({
        environmentId,
        hostId: null,
        providerId: provider.id,
      }),
    ),
  });
  const { usage, isLoading: usageLoading } = useSystemProviderUsageLimits({
    providerIds: [providerId, ...others.map((provider) => provider.id)],
    enabled: enabled && Boolean(thread),
  });
  const resetOf = (id: string, model: string): string | null => {
    const limits = usage[id];
    if (limits?.status !== "ok") return null;
    const full = limits.windows.filter(
      (window) =>
        window.usedPercent >= 100 &&
        (typeof window.model !== "string" ||
          model.toLowerCase().includes(window.model)),
    );
    if (full.length === 0) return null;
    return (
      full
        .map((window) => window.resetsAt ?? "")
        .sort()
        .at(-1) || ""
    );
  };
  /** The full window that resets last names the limit: "5-hour limit", "weekly limit", else "plan limit". */
  const selfLimit = (() => {
    const limits = usage[providerId];
    if (limits?.status !== "ok") return "plan limit";
    const label =
      limits.windows
        .filter(
          (window) =>
            window.usedPercent >= 100 &&
            (typeof window.model !== "string" ||
              currentModel.toLowerCase().includes(window.model)),
        )
        .sort((a, b) => (a.resetsAt ?? "").localeCompare(b.resetsAt ?? ""))
        .at(-1)?.label ?? "";
    if (/^(five-hour|5 hours)/iu.test(label)) return "5-hour limit";
    if (/^weekly/iu.test(label)) return "weekly limit";
    if (/^daily/iu.test(label)) return "daily limit";
    return "plan limit";
  })();
  const lockedModels = useLockedModels();
  const paired = (id: string) => sameLevelModel("", providerId, id) !== null;
  const sameAs = (agent: PlanLimitAgent) => baseModel(agent.model) === baseModel(currentModel);
  const agents = others
    .flatMap((provider, index): PlanLimitAgent[] => {
      const catalog = catalogs[index]?.data;
      if (
        !catalog ||
        catalog.modelLoadError !== null ||
        SIGNED_OUT.has(usage[provider.id]?.status ?? "")
      ) {
        return [];
      }
      const models = catalog.models.filter(
        (entry) => !(isCloud && entry.localOnly) && !lockedModels.includes(entry.model),
      );
      const selectedOnlyModels = isCloud
        ? catalog.selectedOnlyModels.filter((entry) => !entry.localOnly)
        : catalog.selectedOnlyModels;
      const option = (selectedModel: string): PlanLimitModel | null => {
        const pick = resolveModelCatalogSelection({
          models,
          selectedOnlyModels,
          selectedModel,
          preferredReasoningLevel: currentReasoning,
          provider,
          formatModelLabel: (name) => name,
        });
        if (!pick.selectedModel) return null;
        const label = pick.activeModel?.displayName || pick.selectedModel;
        const isUncensored = provider.id === UNCENSORED_AGENT_ID;
        const isCloudroom = provider.id === CLOUDROOM_AGENT_ID;
        return {
          model: pick.selectedModel,
          modelLabel: isUncensored
            ? uncensoredModelLabel(pick.selectedModel, label)
            : isCloudroom
              ? cloudroomModelLabel(pick.selectedModel, label)
              : stripModelBrandPrefix(label, provider.strings?.brandPrefix),
          reasoningLevel: pick.reasoningLevel,
          reasoningLabel: reasoningLevelLabel(pick.reasoningLevel, provider),
          resetsAt: resetOf(provider.id, pick.selectedModel),
          ...(isUncensored
            ? { detail: uncensoredModelDetail(pick.selectedModel) }
            : isCloudroom
              ? {
                  detail:
                    pick.selectedModel === CLOUDROOM_DEFAULT_MODEL
                      ? "Default"
                      : null,
                  tier: isCloudroomFrontierModel(pick.selectedModel)
                    ? ("frontier" as const)
                    : ("default" as const),
                }
              : {}),
        };
      };
      // Cloudroom Agent defaults to Never Stop's chosen model (DeepSeek 1214); Uncensored defaults to DeepSeek 1214;
      // other agents prefer the same model or Claude ↔ Codex pair.
      const preferredModel =
        provider.id === CLOUDROOM_AGENT_ID
          ? (models.find((entry) => entry.model === neverStopModel)?.model ??
            models.find((entry) => entry.model === CLOUDROOM_DEFAULT_MODEL)
              ?.model ??
            "")
          : provider.id === UNCENSORED_AGENT_ID
            ? (models.find((entry) => entry.model === UNCENSORED_DEFAULT_MODEL)
                ?.model ?? "")
            : (models.find(
                (entry) => baseModel(entry.model) === baseModel(currentModel),
              )?.model ??
              sameLevelModel(currentModel, providerId, provider.id, models) ??
              "");
      const pick = option(preferredModel);
      if (!pick) return [];
      const orderedModels =
        provider.id === CLOUDROOM_AGENT_ID
          ? (() => {
              const { fast, frontier } = splitCloudroomModels(models);
              return [...fast, ...frontier];
            })()
          : provider.id === UNCENSORED_AGENT_ID
            ? [
                ...models.filter(
                  (entry) => entry.model === UNCENSORED_DEFAULT_MODEL,
                ),
                ...models.filter(
                  (entry) => entry.model !== UNCENSORED_DEFAULT_MODEL,
                ),
              ]
            : models;
      return [
        {
          providerId: provider.id,
          name: provider.displayName,
          icon: providerIcon(provider),
          tint: getProviderIconTintStyle(provider),
          ...pick,
          models: orderedModels.flatMap((entry) => option(entry.model) ?? []),
        },
      ];
    })
    // On refusals, prefer Gemini (Antigravity) first among other harnesses; otherwise Claude ↔ Codex first.
    .sort(
      (a, b) =>
        (options.refusal
          ? Number(b.providerId === GEMINI_AGENT_ID) -
            Number(a.providerId === GEMINI_AGENT_ID)
          : 0) ||
        Number(paired(b.providerId)) - Number(paired(a.providerId)) ||
        Number(sameAs(b)) - Number(sameAs(a)),
    );
  const ownIndex = others.findIndex(
    (provider) => provider.id === CLOUDROOM_AGENT_ID,
  );
  const own = agents.find((agent) => agent.providerId === CLOUDROOM_AGENT_ID);
  const uncensored = agents.find(
    (agent) => agent.providerId === UNCENSORED_AGENT_ID,
  );
  const planAgents = agents.filter(
    (agent) => agent !== own && agent !== uncensored,
  );
  const selfModelId = options.refusalModel || currentModel;
  const selfModel =
    current.data?.models.find((entry) => entry.model === selfModelId) ??
    current.data?.selectedOnlyModels.find(
      (entry) => entry.model === selfModelId,
    ) ??
    null;
  const canSwitchAgent = !macIsOff();
  // Our own agents run with full access only, so on a thread with less, the button says it gives them that.
  const permissionMode = isCloud ? null : (local.data?.permissionMode ?? null);
  const withAccess = (agent: PlanLimitAgent | undefined): PlanLimitAgent | null =>
    agent && permissionMode !== null && permissionMode !== "full"
      ? { ...agent, name: `${agent.name} (full access)`, modelLabel: `${agent.modelLabel}, full access`, permissionMode: "full" }
      : (agent ?? null);
  return {
    thread,
    environmentId,
    model: currentModel,
    selfModel,
    self: self
      ? {
          name: self.displayName,
          icon: providerIcon(self),
          tint: getProviderIconTintStyle(self),
        }
      : null,
    selfResetsAt: resetOf(providerId, currentModel),
    selfLimit,
    reasoningLevel: currentReasoning ?? null,
    permissionMode,
    agents: canSwitchAgent ? planAgents : [],
    /** Cloudroom Agent, once the thread's own model is known: the switch keeps its reasoning level. */
    cloudroomAgent: canSwitchAgent && currentModelLoaded ? withAccess(own) : null,
    /** Uncensored harness, shown as its own split button on refusals and plan limits. */
    uncensoredAgent:
      canSwitchAgent && currentModelLoaded ? withAccess(uncensored) : null,
    /** Its plugin is on, but the agent is not installed on this computer yet: the card installs it first. */
    cloudroomAgentMissing:
      canSwitchAgent &&
      catalogs[ownIndex]?.data?.modelLoadError?.code === "missing_executable",
    // The agent list, the thread's model, every agent's models, and usage: before then, `agents` can be short.
    agentsLoaded:
      current.isFetched &&
      currentModelLoaded &&
      !usageLoading &&
      catalogs.every((query) => !query.isPending),
    primary:
      canSwitchAgent && currentModelLoaded
        ? (planAgents.find((agent) => agent.resetsAt === null) ?? null)
        : null,
  };
}

/** "claude-opus-5-5[1m]" and "claude-opus-5-5" are the same model. */
function baseModel(model: string): string {
  return model.toLowerCase().replace(/\[1m\]$/u, "");
}

function providerIcon(provider: ProviderInfo): ProviderIconComponent {
  return getProviderIconInfo("agent", provider.id, provider).icon;
}

function uncensoredModelLabel(model: string, displayName: string): string {
  if (model === UNCENSORED_DEFAULT_MODEL) return "DeepSeek 1214";
  return displayName.replace(/\s+(?:Uncensored|Abliterated)$/iu, "").trim();
}

function uncensoredModelDetail(model: string): string | null {
  return model === UNCENSORED_DEFAULT_MODEL ? "Recommended" : null;
}
