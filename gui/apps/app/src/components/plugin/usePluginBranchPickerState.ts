import { useCallback, useMemo } from "react";
import type {
  BranchesState,
  CheckoutState,
  UseBranchesArgs,
  UseCheckoutStateArgs,
} from "@cloudroom/plugin-sdk";
import { useProjectSourceBranches } from "@/hooks/queries/project-queries";
import { useSidebarNavigation } from "@/hooks/queries/sidebar-navigation-query";

function pickDefaultLocalHostId(
  projects:
    | readonly {
        id: string;
        sources: readonly {
          type: string;
          isDefault?: boolean;
          hostId: string;
        }[];
      }[]
    | undefined,
  projectId: string | null,
): string | null {
  if (!projects || projectId === null) return null;
  const project = projects.find((candidate) => candidate.id === projectId);
  if (!project) return null;
  const localSources = project.sources.filter(
    (source) => source.type === "local_path",
  );
  const preferred =
    localSources.find((source) => source.isDefault) ?? localSources[0];
  return preferred?.hostId ?? null;
}

export function usePluginBranches({
  hostId,
  projectId,
  query = "",
}: UseBranchesArgs): BranchesState {
  const needsSidebarHostLookup = hostId === null && projectId !== null;
  const sidebarNav = useSidebarNavigation({ enabled: needsSidebarHostLookup });

  const resolvedHostId =
    hostId ?? pickDefaultLocalHostId(sidebarNav.data?.projects, projectId);
  const canQuery = resolvedHostId !== null && projectId !== null;

  const branchQuery = useProjectSourceBranches(
    projectId ?? undefined,
    resolvedHostId,
    {
      enabled: canQuery,
      query,
      selectedBranch: "",
    },
  );

  const remoteRefresher = branchQuery.refreshFromRemote;
  const refresh = useCallback(async () => {
    if (!canQuery) return;
    await remoteRefresher();
  }, [canQuery, remoteRefresher]);

  return useMemo<BranchesState>(
    () => ({
      branches: canQuery ? (branchQuery.data?.branches ?? []) : [],
      remoteBranches: canQuery ? (branchQuery.data?.remoteBranches ?? []) : [],
      isLoading: canQuery && branchQuery.isFetching,
      refresh,
    }),
    [
      branchQuery.data?.branches,
      branchQuery.data?.remoteBranches,
      branchQuery.isFetching,
      canQuery,
      refresh,
    ],
  );
}

export function usePluginDefaultWorktreeBaseBranch({
  hostId,
  projectId,
}: UseCheckoutStateArgs): string | null {
  const branchQuery = useProjectSourceBranches(projectId ?? undefined, hostId, {
    enabled: hostId !== null && projectId !== null,
    query: "",
    selectedBranch: "",
  });

  return (
    branchQuery.data?.defaultWorktreeBaseBranch ??
    branchQuery.data?.defaultBranch ??
    null
  );
}

export function usePluginCheckoutState({
  hostId,
  projectId,
}: UseCheckoutStateArgs): CheckoutState {
  const branchQuery = useProjectSourceBranches(projectId ?? undefined, hostId, {
    enabled: hostId !== null && projectId !== null,
    query: "",
    selectedBranch: "",
  });

  const payload = branchQuery.data;

  return useMemo<CheckoutState>(() => {
    const checkout = payload?.checkout;
    return {
      isGit: payload === undefined ? null : checkout?.kind !== "unknown",
      unborn: checkout?.kind === "unborn",
      detached: checkout?.kind === "detached",
      dirty: payload?.hasUncommittedChanges ?? false,
      currentBranch: checkout?.kind === "branch" ? checkout.branchName : null,
      operation: payload?.operation ?? { kind: "none" },
    };
  }, [payload]);
}
