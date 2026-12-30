import { DSH, MODEL_LEVELS, type ProviderInfo } from "@cloudroom/domain";
import type { SystemExecutionOptionsResponse } from "@cloudroom/server-contract";
import { cloudHarness, cloudHarnessName, cloudroomConnectionQuery, coreHarnessId } from "@/hooks/queries/cloudroom-queries";
import { antigravityCloudModels } from "@/lib/antigravity-cloud";
import { appQueryClient } from "@/lib/net/app-query";
import {
  CLAUDE_CODE_ACTIVE_CATALOG_DATA,
  aboveOlderClaude,
} from "../../../../plugins/provider-claude-code/src/model-catalog-data";
import { cloudApi, cloudModelOptions, visibleCloudModels, type CloudModel } from "./cloud-api";

const cloudProvider = (id: string, displayName = cloudHarnessName(id)): ProviderInfo => ({
  id, pluginId: id, displayName, logoUrl: null,
  maintenance: { health: false, usage: false, installation: false },
  capabilities: {
    supportsThreadArchive: true, supportsThreadRename: true, supportsServiceTier: false,
    supportsNativeUserQuestion: false, supportsFork: false, supportsSessionRewind: false,
    permissionModes: ["full"], modelCatalogScope: "host",
  },
  composerActions: [], completedTurnDisplay: "collapse", available: true,
});
const BUILT_IN_PROVIDERS = [
  cloudProvider("claude-code"), cloudProvider("codex"), cloudProvider("acp-antigravity"),
  cloudProvider(DSH.providerId), cloudProvider("cloudroom-agent", "Cloudroom"), cloudProvider("uncensored", "Uncensored"),
];

/** The computer's harnesses, then the built-in ones and those in `cloud` that it lacks. */
export const cloudProviders = (computer: readonly ProviderInfo[], cloud: readonly string[]): ProviderInfo[] =>
  [...computer, ...BUILT_IN_PROVIDERS, ...cloud.map((id) => cloudProvider(id))]
    .filter(({ id }, index, all) => all.findIndex((other) => other.id === id) === index);

const LEVELS = ["low", "medium", "high", "xhigh"];
const CLAUDE_CODE_MODELS = CLAUDE_CODE_ACTIVE_CATALOG_DATA.map(({ model }) => ({
  model,
  reasoning_levels: [...LEVELS, "max"],
}));
/** Offered when no computer list is known and nothing is awake in Cloud. Claude Code's is the computer's own, and joins
 *  Cloud's list too: its CLI runs exact models it doesn't list. Antigravity and Pi need a real list; any other harness
 *  runs its own default. */
const BUILT_IN_MODELS: Record<string, CloudModel[]> = {
  "claude-code": [
    ...CLAUDE_CODE_MODELS,
    ...MODEL_LEVELS.map(({ claudeModel, claudeEfforts }) => ({ model: claudeModel, reasoning_levels: claudeEfforts.length ? [...claudeEfforts] : ["none"] })),
  ],
  codex: ["gpt-6.1-sol", "gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra"].map((model) => ({ model, reasoning_levels: LEVELS })),
  antigravity: [],
  pi: [],
};
/** Preselected on a built-in list: its first row until 5.6 came first. Whether it changes is still open (#5222). */
const BUILT_IN_DEFAULT: Record<string, string> = {
  "claude-code": "claude-opus-5-5[1m]",
};
/** What a Cloud thread can pick: the computer's own answer (live, or the phone's saved copy) plus what Cloud adds. */
export async function withCloud(computer: SystemExecutionOptionsResponse, providerId: string | null): Promise<SystemExecutionOptionsResponse> {
  const catalog = await cloudApi.models();
  const providers = cloudProviders(computer.providers, [...(catalog.connected ?? []), ...(providerId ? [providerId] : [])]);
  // Local dsh profiles are specific to the computer. These routes also work on a cold sandbox.
  if (providerId === DSH.providerId) return { ...computer, providers, models: DSH.cloudModels, selectedOnlyModels: [], modelLoadError: null };
  // Uncensored and Cloudroom run on Core's Pi but have lists of their own.
  if (!providerId || providerId === "uncensored" || providerId === "cloudroom-agent") return { ...computer, providers };
  const core = coreHarnessId(providerId);
  // With nothing awake in Cloud, its list as the computer last saw it.
  const rows: CloudModel[] = catalog[core as "codex"] ??
    cloudHarness(await appQueryClient.ensureQueryData(cloudroomConnectionQuery).catch(() => undefined), core)?.models ?? [];
  const live = visibleCloudModels(core, rows);
  const known = computer.models.length || core !== "antigravity"
    ? computer.models
    : antigravityCloudModels(String((await cloudApi.antigravity({ action: "status" }).catch(() => null))?.catalog ?? ""));
  // A list saved by an older app, or from a Mac on one, gets the newer Claude Code versions it lacks, each above the
  // older ones of its family. Its own rows, order and default stay (#5222).
  const listed = [...known];
  const newer =
    core === "claude-code"
      ? cloudModelOptions(CLAUDE_CODE_MODELS, "high", known).slice(known.length)
      : [];
  for (const row of newer) {
    const at = aboveOlderClaude(listed, row.model);
    if (at >= 0) listed.splice(at, 0, row);
  }
  const builtIn = known.length || (live.length && core !== "claude-code")
    ? []
    : BUILT_IN_MODELS[core] ?? [{ model: "acp-default", reasoning_levels: ["medium"] }];
  const models = cloudModelOptions([...builtIn, ...live], "high", listed);
  const preselect = builtIn.length
    ? models.find(({ model }) => model === BUILT_IN_DEFAULT[core])
    : undefined;
  return {
    ...computer,
    providers,
    models: preselect
      ? models.map((m) => ({ ...m, isDefault: m === preselect }))
      : models,
    modelLoadError: null,
  };
}
