import { createContext, type ComponentType, type CSSProperties } from "react";
import { useQueries } from "@tanstack/react-query";
import {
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
} from "@/hooks/queries/cloudroom-queries";
import {
  systemExecutionOptionsQueryOptions,
  useSystemExecutionOptions,
  useSystemProviderUsageLimits,
} from "@/hooks/queries/system-queries";
import { useThreadDefaultExecutionOptions } from "@/hooks/queries/thread-default-execution-options-query";
import { useThread } from "@/hooks/queries/thread-queries";
import {
  getProviderIconInfo,
  getProviderIconTintStyle,
} from "@/lib/provider-icon";
import { reasoningLevelLabel } from "@/lib/reasoning-labels";

type ProviderIconComponent = ComponentType<{ className?: string }>;

export interface PlanLimitModel {
  model: string;
  modelLabel: string;
  reasoningLevel: ReasoningLevel;
  reasoningLabel: string;
}

export interface PlanLimitAgent extends PlanLimitModel {
  providerId: string;
  name: string;
  icon: ProviderIconComponent;
  tint: CSSProperties | undefined;
  /** Set while this agent is at its own limit. */
  resetsAt: string | null;
  /** Every model of this agent, for its own menu. */
  models: PlanLimitModel[];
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
    return (last.planLimit || last.refusal) && !running ? last.id : null;
  }
}

const SIGNED_OUT = new Set(["not_installed", "unauthenticated", "expired"]);
/** Cloudroom's own agent (plugins/provider-cloudroom-agent, docs/scopes/cloudroom-agent.md). It needs no plan of the
 *  user's, so the card offers it with a button of its own, beside the agents they already pay for. */
export const CLOUDROOM_AGENT_ID = "cloudroom-agent";

/** Every other signed-in agent this thread can switch to, each on its matching model, the Claude ↔ Codex pair first. */
export function usePlanLimitAgents(threadId: string) {
  const thread = useThread(threadId).data;
  const isCloud = thread?.executionTarget === "cloud";
  const providerId = thread?.providerId ?? "";
  const environmentId = thread?.environmentId ?? null;
  const current = useSystemExecutionOptions({
    ...(environmentId ? { environmentId } : {}),
    providerId,
    enabled: Boolean(thread),
  });
  const cloud = useCloudroomThread(threadId, isCloud);
  const local = useThreadDefaultExecutionOptions(threadId, {
    enabled: !isCloud,
  });
  const currentModelLoaded = isCloud ? cloud.isFetched : local.isFetched;
  const currentModel = (isCloud ? cloud.data?.model : local.data?.model) ?? "";
  const currentReasoning = reasoningLevelSchema.safeParse(
    isCloud ? cloud.data?.reasoning : local.data?.reasoningLevel,
  ).data;
  const providers = current.data?.providers ?? [];
  const self = providers.find((provider) => provider.id === providerId);
  const others = providers.filter(
    (provider) =>
      provider.id !== providerId &&
      provider.available &&
      (!isCloud || cloudCanRunHarness(provider.id)),
  );
  const catalogs = useQueries({
    queries: others.map((provider) =>
      systemExecutionOptionsQueryOptions({
        environmentId,
        hostId: null,
        providerId: provider.id,
        writeLastKnown: false,
      }),
    ),
  });
  const { usage, isLoading: usageLoading } = useSystemProviderUsageLimits({
    providerIds: [providerId, ...others.map((provider) => provider.id)],
    enabled: Boolean(thread),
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
      const models = isCloud
        ? catalog.models.filter((entry) => !entry.localOnly)
        : catalog.models;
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
          catalogIsVerified: true,
          formatModelLabel: (name) => name,
        });
        if (!pick.selectedModel) return null;
        const label = pick.activeModel?.displayName || pick.selectedModel;
        return {
          model: pick.selectedModel,
          modelLabel: stripModelBrandPrefix(label, provider.strings?.brandPrefix),
          reasoningLevel: pick.reasoningLevel,
          reasoningLabel: reasoningLevelLabel(pick.reasoningLevel, provider),
        };
      };
      // The same model when this agent has it (Opus 5.5 in Cursor or Antigravity), else the Claude ↔ Codex pair.
      const same = models.find(
        (entry) => baseModel(entry.model) === baseModel(currentModel),
      )?.model;
      const pick = option(
        same ??
          sameLevelModel(currentModel, providerId, provider.id, models) ??
          "",
      );
      if (!pick) return [];
      return [
        {
          providerId: provider.id,
          name: provider.displayName,
          icon: providerIcon(provider),
          tint: getProviderIconTintStyle(provider),
          ...pick,
          resetsAt: resetOf(provider.id, pick.model),
          models: models.flatMap((entry) => option(entry.model) ?? []),
        },
      ];
    })
    // The Claude ↔ Codex pair first, then agents with the same model.
    .sort(
      (a, b) =>
        Number(paired(b.providerId)) - Number(paired(a.providerId)) ||
        Number(sameAs(b)) - Number(sameAs(a)),
    );
  const ownIndex = others.findIndex(
    (provider) => provider.id === CLOUDROOM_AGENT_ID,
  );
  const own = agents.find((agent) => agent.providerId === CLOUDROOM_AGENT_ID);
  const planAgents = agents.filter((agent) => agent !== own);
  return {
    thread,
    environmentId,
    model: currentModel,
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
    permissionMode: isCloud ? null : (local.data?.permissionMode ?? null),
    agents: planAgents,
    /** Cloudroom Agent, once the thread's own model is known: the switch keeps its reasoning level. */
    cloudroomAgent: currentModelLoaded ? (own ?? null) : null,
    /** Its plugin is on, but the agent is not installed on this computer yet: the card installs it first. */
    cloudroomAgentMissing:
      catalogs[ownIndex]?.data?.modelLoadError?.code === "missing_executable",
    // The agent list, the thread's model, every agent's models, and usage: before then, `agents` can be short.
    agentsLoaded:
      current.isFetched &&
      currentModelLoaded &&
      !usageLoading &&
      catalogs.every((query) => !query.isPending),
    primary: currentModelLoaded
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
