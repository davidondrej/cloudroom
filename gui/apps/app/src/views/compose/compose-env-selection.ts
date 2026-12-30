import { PERSONAL_WORKSPACE_ENVIRONMENT_PROVIDER_ID, PROJECT_CHECKOUT_ENVIRONMENT_PROVIDER_ID } from "@cloudroom/client-core";
import { findLocalPathProjectSourceForHost, type ProjectSource, type ThreadListEntry } from "@cloudroom/domain";
import type { SystemEnvironmentProvider } from "@cloudroom/server-contract";
import { encodeProviderValue, parseEnvironmentValue } from "@/components/pickers/environment-picker-value";
import type { ReuseThreadOption } from "@/components/pickers/ReuseEnvironmentPicker";
import { getThreadDisplayTitle } from "@/lib/threads/threads";

export function resolveHostEnvironmentProvider({
  currentProvider,
  providers,
}: {
  currentProvider: SystemEnvironmentProvider | null;
  providers: readonly SystemEnvironmentProvider[];
}): SystemEnvironmentProvider | null {
  const available = providers.filter((p) => p.machineProviderId === null && p.availability?.status !== "unavailable");
  return (
    (currentProvider && available.find((p) => p.id === currentProvider.id)) ||
    available[0] ||
    (currentProvider?.machineProviderId === null ? currentProvider : null)
  );
}

export function buildReuseThreadOptions(
  threads: readonly ThreadListEntry[],
  hostNameById: ReadonlyMap<string, string> | null = null,
): ReuseThreadOption[] {
  const byEnv = new Map<string, { lead: ThreadListEntry; list: ThreadListEntry[] }>();
  for (const t of threads) {
    if (t.environmentId === null) continue;
    const group = byEnv.get(t.environmentId);
    if (group) group.list.push(t);
    else byEnv.set(t.environmentId, { lead: t, list: [t] });
  }

  return Array.from(byEnv, ([environmentId, { lead, list }]) => {
    list.sort((a, b) => b.latestAttentionAt - a.latestAttentionAt);
    return {
      environmentId,
      branchName: lead.environmentBranchName,
      name: lead.environmentName,
      path: lead.environmentPath,
      environmentProviderId: lead.environmentProviderId,
      hostName: hostNameById && lead.environmentHostId !== null ? (hostNameById.get(lead.environmentHostId) ?? null) : null,
      threads: list.map((t) => ({ id: t.id, title: getThreadDisplayTitle(t) })),
    };
  }).sort((a, b) => {
    const la = a.name ?? a.branchName;
    const lb = b.name ?? b.branchName;
    return la && lb ? la.localeCompare(lb) : a.environmentId.localeCompare(b.environmentId);
  });
}

export function resolveProjectlessDefaultEnvironmentProvider(
  providers: readonly SystemEnvironmentProvider[],
): SystemEnvironmentProvider | null {
  return providers.find((p) => p.id === PERSONAL_WORKSPACE_ENVIRONMENT_PROVIDER_ID && p.requires.projectless) ?? null;
}

export function resolveRootComposeEffectiveEnvironmentValue(args: {
  environmentSelectionValue: string;
  environmentProviders?: readonly SystemEnvironmentProvider[];
  isProjectless: boolean;
  knownHostIds: ReadonlySet<string>;
  connectedHostIds?: ReadonlySet<string>;
  primaryHostId: string | null;
  projectGitRemoteUrl?: string | null;
  projectSources: readonly ProjectSource[];
  reuseThreadOptions: readonly ReuseThreadOption[];
  reuseThreadOptionsLoading: boolean;
}): string {
  const {
    environmentSelectionValue: rawValue,
    environmentProviders: providers,
    isProjectless,
    knownHostIds,
    connectedHostIds,
    primaryHostId,
    projectGitRemoteUrl,
    projectSources,
    reuseThreadOptions: reuseOptions,
    reuseThreadOptionsLoading: reuseLoading,
  } = args;
  const parsed = parseEnvironmentValue(rawValue);
  const matchesReuse = (id: string) => reuseOptions.some((o) => o.environmentId === id);

  if (isProjectless) {
    if (parsed?.type === "reuse" && parsed.environmentId !== null && (reuseLoading || matchesReuse(parsed.environmentId))) {
      return rawValue;
    }
    if (!providers || primaryHostId === null) return "";
    const eligible = providers.filter((p) => p.requires.projectless);
    if (parsed?.type === "provider" && eligible.some((p) => p.id === parsed.environmentProviderId)) {
      return rawValue;
    }
    const def = resolveProjectlessDefaultEnvironmentProvider(eligible);
    return def ? encodeProviderValue(def.id) : "";
  }

  if (!providers) return "";

  const hostPool = primaryHostId !== null ? [primaryHostId, ...(connectedHostIds ?? [])] : [];
  const hasCheckoutSource =
    projectGitRemoteUrl != null ||
    hostPool.some((id) => knownHostIds.has(id) && findLocalPathProjectSourceForHost(projectSources, id) !== undefined);
  const fallback =
    primaryHostId !== null &&
    knownHostIds.has(primaryHostId) &&
    hasCheckoutSource &&
    providers.some((p) => p.id === PROJECT_CHECKOUT_ENVIRONMENT_PROVIDER_ID)
      ? encodeProviderValue(PROJECT_CHECKOUT_ENVIRONMENT_PROVIDER_ID)
      : "";

  if (parsed?.type === "reuse") {
    if (reuseLoading) return rawValue;
    const valid = parsed.environmentId === null ? reuseOptions.length > 0 : matchesReuse(parsed.environmentId);
    return valid ? rawValue : fallback;
  }

  if (parsed?.type === "provider") {
    const picked = providers.find((p) => p.id === parsed.environmentProviderId);
    if (picked && (picked.machineProviderId !== null || primaryHostId !== null)) return rawValue;
  }

  return fallback;
}
