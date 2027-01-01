import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { matchPath, useLocation, useNavigate, useParams } from "react-router";
import {
  keepPreviousData,
  useInfiniteQuery,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { PERSONAL_PROJECT_ID } from "@cloudroom/domain";
import { buildSkillEditThreadPrompt } from "@cloudroom/shared-ui/resource-edit-prompt";
import type {
  EditableSkillScope,
  SkillSummary,
  RegistrySkill,
} from "@cloudroom/server-contract";
import {
  ResourceListState,
  useResourceRouteLabel,
} from "@cloudroom/shared-ui/resource-list";
import {
  FEATURED_SKILLS,
  FEATURED_SKILLS_REPOSITORY,
  RegistrySkillDetailView,
  RegistrySkillsBrowsePage,
} from "@/components/tools/SkillsBrowse";
import { RangeToggle } from "@/components/settings/UsageSection";
import { getToolsOwnedCollectionRoutePath } from "@/components/tools/tools-navigation";
import {
  SkillDetailDialogView,
  SkillsOverview,
  type ProviderRoster,
} from "@/components/tools/SkillsCollection";
import { useSystemProviders } from "@/hooks/queries/system-queries";
import {
  groupSkillCopies,
  isSkillEditable,
} from "@/components/tools/skill-taxonomy";
import {
  CREATE_SKILL_PROMPT,
  getRegistrySkillDetailRoutePath,
  getRegistrySkillsRoutePath,
  getRootComposeRoutePath,
  getSkillDetailRoutePath,
  getSkillsRoutePath,
} from "@cloudroom/client-core";
import { usePrimaryHost } from "@/hooks/queries/host-queries";
import { useHostFilePreview } from "@/hooks/queries/host-file-preview-query";
import { getAbsoluteDirname } from "@/lib/links/paths";
import { buildMarkdownLeaseImageRouting } from "@/components/ui/markdown-file-image-routing";
import {
  fetchRegistrySkillDetail,
  fetchRegistrySkillEntries,
  fetchRegistrySkillEntry,
  fetchRegistryRepositoryStars,
  fetchRegistrySkills,
  installRegistrySkill,
  isRegistrySkillAdded,
  registryRepositoryKey,
  resolveInstalledRegistrySkill,
} from "@/lib/display/skills";
import { invalidateProjectSkillsMutationQueries } from "@/hooks/cache-owners/skills-cache-effects";
import { appToast } from "@/components/ui/app-toast";
import type {} from "@cloudroom/server-contract";
import {
  prefetchSkillDetail,
  useDeleteSkill,
  useProjectSkills,
  useSkillContent,
  useSkillFiles,
  useTeamSkills,
} from "@/hooks/queries/skills-queries";
import {
  teamSkillBadge,
  TeamSkillPage,
  TeamSkillsShelf,
  useTeamSkillMenuItem,
} from "@/components/tools/TeamSkills";
import { CreateWithTemplatesButton } from "@/components/create-via-prompt-examples";
import { useLocalOpenTargets } from "@/hooks/useLocalOpenTargets";

const EMPTY_SKILLS: readonly SkillSummary[] = [];

function useProviderRoster(): ProviderRoster {
  const providers = useSystemProviders().data;
  return useMemo(
    () => new Map((providers ?? []).map((provider) => [provider.id, provider])),
    [providers],
  );
}
const REGISTRY_LIST_STALE_TIME_MS = 30 * 60_000;

function SkillDetailPage({
  projectId,
  skill,
  copies,
  onSelectCopy,
  onClose,
  onEdit,
}: {
  projectId: string;
  skill: SkillSummary | null;
  copies: readonly SkillSummary[];
  onSelectCopy: (copy: SkillSummary) => void;
  onClose: () => void;
  onEdit: (skill: SkillSummary) => void;
}) {
  const providerRoster = useProviderRoster();
  const [selectedPath, setSelectedPath] = useState("SKILL.md");
  useEffect(() => {
    setSelectedPath("SKILL.md");
  }, [skill?.id]);
  const filesQuery = useSkillFiles(projectId, skill);
  const contentQuery = useSkillContent(projectId, skill, selectedPath);
  const primaryHost = usePrimaryHost({ enabled: skill !== null });
  const previewHostId =
    primaryHost?.status === "connected" ? primaryHost.id : null;
  const skillFilePreview = useHostFilePreview(
    previewHostId,
    skill?.filePath ?? null,
    { enabled: skill !== null && previewHostId !== null },
  );
  const deleteSkill = useDeleteSkill(projectId);
  const { canOpenPreferredFileTarget, openPathInPreferredFileTarget } =
    useLocalOpenTargets({ enabled: skill !== null });
  const teamSkills = useTeamSkills().skills;
  const teamItem = useTeamSkillMenuItem(skill, filesQuery.data?.files ?? []);

  const deletableScope: EditableSkillScope | null =
    skill && skill.manageable && isSkillEditable(skill) ? skill.scope : null;
  const editableScope: EditableSkillScope | null =
    skill && isSkillEditable(skill) ? skill.scope : null;
  const markdownLinkRouting = useMemo(() => {
    if (skill === null) return undefined;
    return buildMarkdownLeaseImageRouting({
      path: selectedPath,
      rootPath: getAbsoluteDirname({ path: skill.filePath }),
      previewUrl: skillFilePreview.data?.url,
    });
  }, [selectedPath, skill, skillFilePreview.data?.url]);

  return (
    <SkillDetailDialogView
      skill={skill}
      copies={copies}
      onSelectCopy={onSelectCopy}
      teamBadge={skill ? teamSkillBadge(teamSkills, skill.name) : undefined}
      teamItem={teamItem}
      providerRoster={providerRoster}
      files={filesQuery.data?.files ?? ["SKILL.md"]}
      selectedPath={selectedPath}
      onSelectPath={setSelectedPath}
      content={contentQuery.data?.content ?? ""}
      isLoadingContent={contentQuery.isLoading}
      isContentError={contentQuery.isError}
      canEdit={editableScope !== null}
      canDelete={deletableScope !== null}
      canOpenInEditor={editableScope !== null && canOpenPreferredFileTarget}
      isDeleting={deleteSkill.isPending}
      markdownLinkRouting={markdownLinkRouting}
      onEdit={() => {
        if (skill) onEdit(skill);
      }}
      onRetry={() => {
        void filesQuery.refetch();
        void contentQuery.refetch();
      }}
      onDelete={() => {
        if (!skill || deletableScope === null) return;
        deleteSkill.mutate(
          { skillId: skill.id, environmentId: null },
          { onSuccess: onClose },
        );
      }}
      onOpenInEditor={() => {
        if (!skill) return;
        void openPathInPreferredFileTarget({
          path: skill.filePath,
          lineNumber: null,
        });
      }}
    />
  );
}

export function SkillsLibrary() {
  const providerRoster = useProviderRoster();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const { skillId: routeSkillId, registrySkillId: routeRegistrySkillId } =
    useParams<{
      skillId?: string;
      registrySkillId?: string;
    }>();
  const [libraryQuery, setLibraryQuery] = useState("");
  const [registrySearch, setRegistrySearch] = useState("");
  const skillsQuery = useProjectSkills(PERSONAL_PROJECT_ID);
  const skills = skillsQuery.data?.skills ?? EMPTY_SKILLS;
  const skillGroups = useMemo(() => groupSkillCopies(skills), [skills]);
  const teamSkills = useTeamSkills().skills;
  const teamSkillName = new URLSearchParams(location.search).get("team");
  const hasError = skillsQuery.isError && skillsQuery.data === undefined;
  const isLoading =
    skillsQuery.isFetching && skillsQuery.data === undefined && !hasError;
  const isRegistryBrowseRoute =
    location.pathname === getRegistrySkillsRoutePath() ||
    (matchPath(getSkillsRoutePath(), location.pathname) !== null &&
      new URLSearchParams(location.search).get("view") !== "library");
  const trimmedRegistrySearch = registrySearch.trim();
  const skillName = trimmedRegistrySearch.replace(/^\/(?=[^/]+$)/, "").trim();
  const registryQuery = useInfiniteQuery({
    queryKey: ["skills-registry", trimmedRegistrySearch],
    initialPageParam: { query: trimmedRegistrySearch, page: 0 },
    queryFn: async ({ pageParam, signal }) => {
      const result = await fetchRegistrySkills({ ...pageParam, signal });
      // Keep literal repository matches first. Skip straight to the command on an empty result.
      if (
        pageParam.query !== skillName &&
        !result.pagination.hasMore &&
        result.skills.length === 0
      ) {
        const fallback = await fetchRegistrySkills({
          query: skillName,
          page: 0,
          signal,
        });
        return { ...fallback, query: skillName };
      }
      return { ...result, query: pageParam.query };
    },
    getNextPageParam: ({ query, pagination }) => {
      if (pagination.hasMore) return { query, page: pagination.page + 1 };
      if (query !== skillName) return { query: skillName, page: 0 };
      return undefined;
    },
    enabled: isRegistryBrowseRoute,
    refetchOnWindowFocus: false,
    staleTime: REGISTRY_LIST_STALE_TIME_MS,
  });
  const featuredQuery = useQuery({
    queryKey: [
      "skills-registry-entries",
      FEATURED_SKILLS.map((featured) => featured.id),
    ],
    queryFn: ({ signal }) =>
      fetchRegistrySkillEntries(
        FEATURED_SKILLS.map((featured) => featured.id),
        signal,
      ),
    enabled: isRegistryBrowseRoute,
    staleTime: REGISTRY_LIST_STALE_TIME_MS,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const featuredStarsQuery = useQuery({
    queryKey: [
      "skills-registry-repository-stars",
      registryRepositoryKey(FEATURED_SKILLS_REPOSITORY),
    ],
    queryFn: ({ signal }) =>
      fetchRegistryRepositoryStars(FEATURED_SKILLS_REPOSITORY, signal),
    enabled: isRegistryBrowseRoute,
    staleTime: 6 * 60 * 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const featuredStars = featuredStarsQuery.data ?? null;
  // The shelf header shows the repository's stars once, so cards skip them.
  const featuredSkills = useMemo(
    () =>
      FEATURED_SKILLS.flatMap(({ id, icon, category }) => {
        const skill = featuredQuery.data?.find((entry) => entry.id === id);
        return skill === undefined
          ? []
          : [{ skill: { ...skill, stars: null }, icon, category }];
      }),
    [featuredQuery.data],
  );
  const pages = registryQuery.data?.pages;
  const registryRanking = pages?.at(-1)?.ranking ?? "trending";
  const { loadedRegistrySkills, literalCount } = useMemo(() => {
    let literalCount = 0;
    const results = new Map<string, RegistrySkill>();
    for (const page of pages ?? []) {
      if (page.ranking !== registryRanking) {
        results.clear();
        literalCount = 0;
        continue;
      }
      for (const skill of page.skills) {
        if (!results.has(skill.id)) results.set(skill.id, skill);
      }
      if (page.query === trimmedRegistrySearch) literalCount = results.size;
    }

    // Append missing Starter pack matches only once all registry pages are in.
    if (pages && skillName && !registryQuery.hasNextPage) {
      const term = skillName.toLowerCase();
      for (const skill of featuredQuery.data ?? []) {
        if (
          !results.has(skill.id) &&
          (skill.name.toLowerCase().includes(term) ||
            skill.skillId.toLowerCase().includes(term))
        ) {
          results.set(skill.id, skill);
        }
      }
    }
    return { loadedRegistrySkills: [...results.values()], literalCount };
  }, [
    pages,
    trimmedRegistrySearch,
    registryRanking,
    skillName,
    registryQuery.hasNextPage,
    featuredQuery.data,
  ]);
  const registryRepositorySources = useMemo(() => {
    const sources = new Map<string, string>();
    for (const skill of loadedRegistrySkills) {
      if (skill.stars === null) {
        const repositoryKey = registryRepositoryKey(skill.source);
        if (!sources.has(repositoryKey)) {
          sources.set(repositoryKey, skill.source);
        }
      }
    }
    return [...sources.entries()].map(([repositoryKey, source]) => ({
      repositoryKey,
      source,
    }));
  }, [loadedRegistrySkills]);
  const registryRepositoryStars = useQueries({
    queries: registryRepositorySources.map(({ repositoryKey, source }) => ({
      queryKey: ["skills-registry-repository-stars", repositoryKey],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        fetchRegistryRepositoryStars(source, signal),
      enabled: isRegistryBrowseRoute,
      staleTime: 6 * 60 * 60_000,
      retry: false,
      refetchOnWindowFocus: false,
    })),
    combine: (results) => ({
      values: new Map(
        registryRepositorySources.flatMap(({ repositoryKey }, index) => {
          const value = results[index]?.data;
          return value === undefined ? [] : ([[repositoryKey, value]] as const);
        }),
      ),
      pendingRepositoryKeys: new Set(
        registryRepositorySources.flatMap(({ repositoryKey }, index) =>
          results[index]?.isPending ? [repositoryKey] : [],
        ),
      ),
    }),
  });
  const registryDescriptionSkillIds = useMemo(
    () =>
      loadedRegistrySkills
        .filter(
          (skill) => skill.summary === null || registryRanking === "trending",
        )
        .map((skill) => skill.id)
        .sort(),
    [loadedRegistrySkills, registryRanking],
  );
  const registryEntriesQuery = useQuery({
    queryKey: ["skills-registry-entries", registryDescriptionSkillIds],
    queryFn: ({ signal }) =>
      fetchRegistrySkillEntries(registryDescriptionSkillIds, signal),
    enabled: isRegistryBrowseRoute && registryDescriptionSkillIds.length > 0,
    staleTime: 30 * 60_000,
    retry: false,
    refetchOnWindowFocus: false,
    placeholderData: keepPreviousData,
  });
  const registryDescriptions = useMemo(() => {
    const values = new Map(
      (registryEntriesQuery.data ?? []).map(
        (entry) => [entry.id, entry] as const,
      ),
    );
    return {
      values,
      pendingSkillIds: new Set(
        registryEntriesQuery.isFetching
          ? registryDescriptionSkillIds.filter((id) => !values.has(id))
          : [],
      ),
    };
  }, [
    registryEntriesQuery.data,
    registryEntriesQuery.isFetching,
    registryDescriptionSkillIds,
  ]);
  const registrySkills = useMemo(
    () =>
      loadedRegistrySkills.map((skill) => {
        const entry = registryDescriptions.values.get(skill.id);
        const describedSkill =
          entry === undefined
            ? skill
            : {
                ...skill,
                ...(registryRanking === "trending"
                  ? { installs: entry.installs }
                  : {}),
                topic: entry.topic,
                summary: entry.summary,
              };
        if (describedSkill.stars !== null) return describedSkill;
        const stars = registryRepositoryStars.values.get(
          registryRepositoryKey(describedSkill.source),
        );
        return stars === undefined
          ? describedSkill
          : { ...describedSkill, stars };
      }),
    [
      loadedRegistrySkills,
      registryDescriptions.values,
      registryRepositoryStars.values,
      registryRanking,
    ],
  );
  const unknownInstallSkillIds = useMemo(
    () =>
      new Set(
        registryRanking === "trending"
          ? loadedRegistrySkills.flatMap((skill) =>
              registryDescriptions.values.has(skill.id) ? [] : [skill.id],
            )
          : [],
      ),
    [registryRanking, loadedRegistrySkills, registryDescriptions.values],
  );
  const pendingRegistrySkillIds = useMemo(
    () =>
      new Set(
        loadedRegistrySkills.flatMap((skill) =>
          registryDescriptions.pendingSkillIds.has(skill.id) ||
          registryRepositoryStars.pendingRepositoryKeys.has(
            registryRepositoryKey(skill.source),
          )
            ? [skill.id]
            : [],
        ),
      ),
    [
      registryDescriptions.pendingSkillIds,
      loadedRegistrySkills,
      registryRepositoryStars.pendingRepositoryKeys,
    ],
  );
  const selectedSkill = useMemo(() => {
    if (routeSkillId === undefined) return null;
    return skills.find((skill) => skill.id === routeSkillId) ?? null;
  }, [routeSkillId, skills]);
  const selectedSkillCopies = useMemo(
    () =>
      skillGroups.find((group) =>
        group.copies.some((copy) => copy.id === routeSkillId),
      )?.copies ?? EMPTY_SKILLS,
    [routeSkillId, skillGroups],
  );
  const registrySkillOnPage = useMemo(() => {
    if (routeRegistrySkillId === undefined) {
      return null;
    }
    return (
      registrySkills.find(
        (skill) =>
          skill.id === routeRegistrySkillId ||
          skill.skillId === routeRegistrySkillId,
      ) ?? null
    );
  }, [registrySkills, routeRegistrySkillId]);
  const registryEntryQuery = useQuery({
    queryKey: ["skills-registry-entry", routeRegistrySkillId ?? "none"],
    queryFn: ({ signal }) =>
      fetchRegistrySkillEntry(routeRegistrySkillId!, signal),
    enabled: routeRegistrySkillId !== undefined && registrySkillOnPage === null,
    staleTime: 5 * 60_000,
  });
  const selectedRegistrySkill =
    registrySkillOnPage ?? registryEntryQuery.data ?? null;
  useResourceRouteLabel(
    selectedSkill?.name ?? selectedRegistrySkill?.name ?? teamSkillName,
  );
  const registryDetailQuery = useQuery({
    queryKey: ["skills-registry-detail", selectedRegistrySkill?.id ?? "none"],
    queryFn: ({ signal }) =>
      fetchRegistrySkillDetail({
        source: selectedRegistrySkill!.source,
        skillId: selectedRegistrySkill!.skillId,
        signal,
      }),
    enabled: selectedRegistrySkill !== null,
    staleTime: 5 * 60_000,
  });
  const findLocalRegistrySkill = useCallback(
    (skill: RegistrySkill): SkillSummary | null =>
      resolveInstalledRegistrySkill(skill, skills),
    [skills],
  );
  const openSkill = useCallback(
    (skill: SkillSummary) => {
      navigate(
        getSkillDetailRoutePath({
          skillId: skill.id,
        }),
      );
    },
    [navigate],
  );
  const editSkillViaThread = useCallback(
    (skill: SkillSummary) => {
      navigate(getRootComposeRoutePath(), {
        state: {
          focusPrompt: true,
          initialPrompt: buildSkillEditThreadPrompt({
            id: skill.id,
            name: skill.name,
            path: skill.filePath,
          }),
          replaceInitialPrompt: true,
        },
      });
    },
    [navigate],
  );
  const openRegistrySkill = useCallback(
    (skill: RegistrySkill) => {
      const localSkill = findLocalRegistrySkill(skill);
      if (localSkill !== null) {
        navigate(
          getSkillDetailRoutePath({
            skillId: localSkill.id,
          }),
        );
        return;
      }
      navigate(getRegistrySkillDetailRoutePath({ registrySkillId: skill.id }));
    },
    [findLocalRegistrySkill, navigate],
  );
  const closeSkillDetail = useCallback(() => {
    navigate(getToolsOwnedCollectionRoutePath("skills"));
  }, [navigate]);
  const handleCreateSkill = useCallback(
    (prompt?: string) => {
      navigate(getRootComposeRoutePath(), {
        state: {
          focusPrompt: true,
          initialPrompt: prompt ?? CREATE_SKILL_PROMPT,
          replaceInitialPrompt: true,
          createDraftKind: "skill",
        },
      });
    },
    [navigate],
  );
  const addingSkillIdsRef = useRef(new Set<string>());
  const [addingSkillIds, setAddingSkillIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const addRegistrySkill = useCallback(
    async (skill: RegistrySkill) => {
      if (addingSkillIdsRef.current.has(skill.id)) return;
      addingSkillIdsRef.current.add(skill.id);
      setAddingSkillIds(new Set(addingSkillIdsRef.current));
      try {
        const result = await installRegistrySkill(skill.id);
        invalidateProjectSkillsMutationQueries({
          projectId: PERSONAL_PROJECT_ID,
          queryClient,
        });
        await skillsQuery.refetch();
        appToast.success(
          `Added ${skill.name}`,
          result.cloudSkippedOwner
            ? {
                description: `Added locally — Cloud skills sync from ${result.cloudSkippedOwner}.`,
              }
            : undefined,
        );
      } catch (error) {
        const code =
          typeof error === "object" && error !== null && "code" in error
            ? (error as { code?: unknown }).code
            : undefined;
        if (code === "skill_already_installed") {
          invalidateProjectSkillsMutationQueries({
            projectId: PERSONAL_PROJECT_ID,
            queryClient,
          });
        }
        appToast.error(`Couldn't add ${skill.name}`, {
          description:
            error instanceof Error && error.message
              ? error.message
              : "Try again.",
        });
      } finally {
        addingSkillIdsRef.current.delete(skill.id);
        setAddingSkillIds(new Set(addingSkillIdsRef.current));
      }
    },
    [queryClient, skillsQuery],
  );
  const addManyRegistrySkills = useCallback(
    async (targets: readonly RegistrySkill[]) => {
      const pending = targets.filter(
        (skill) => !addingSkillIdsRef.current.has(skill.id),
      );
      if (pending.length === 0) return;
      for (const skill of pending) addingSkillIdsRef.current.add(skill.id);
      setAddingSkillIds(new Set(addingSkillIdsRef.current));
      let addedCount = 0;
      let skippedOwner: string | undefined;
      const failed: string[] = [];
      try {
        await Promise.all(
          pending.map(async (skill) => {
            try {
              const result = await installRegistrySkill(skill.id);
              addedCount += 1;
              if (result.cloudSkippedOwner) {
                skippedOwner = result.cloudSkippedOwner;
              }
            } catch {
              failed.push(skill.name);
            } finally {
              addingSkillIdsRef.current.delete(skill.id);
              setAddingSkillIds(new Set(addingSkillIdsRef.current));
            }
          }),
        );
        if (addedCount > 0) {
          invalidateProjectSkillsMutationQueries({
            projectId: PERSONAL_PROJECT_ID,
            queryClient,
          });
          await skillsQuery.refetch();
          appToast.success(
            `Added ${addedCount} ${addedCount === 1 ? "skill" : "skills"}`,
            skippedOwner
              ? {
                  description: `Added locally — Cloud skills sync from ${skippedOwner}.`,
                }
              : undefined,
          );
        }
        if (failed.length > 0) {
          appToast.error(`Couldn't add ${failed.join(", ")}`);
        }
      } finally {
        for (const skill of pending) addingSkillIdsRef.current.delete(skill.id);
        setAddingSkillIds(new Set(addingSkillIdsRef.current));
      }
    },
    [queryClient, skillsQuery],
  );
  const addedSkillIds = useMemo(() => {
    const ids = new Set<string>();
    for (const skill of registrySkills) {
      if (isRegistrySkillAdded(skill, skills)) ids.add(skill.id);
    }
    for (const { skill } of featuredSkills) {
      if (isRegistrySkillAdded(skill, skills)) ids.add(skill.id);
    }
    return ids;
  }, [featuredSkills, registrySkills, skills]);
  const modeToggle = (
    <RangeToggle
      label="Skills view"
      value={isRegistryBrowseRoute ? "browse" : "library"}
      options={[
        { value: "browse", label: "Browse" },
        {
          value: "library",
          label: (
            <span className="inline-flex items-center gap-1.5">
              My skills
              {skillsQuery.data === undefined ? null : (
                <span className="text-2xs text-subtle-foreground">
                  {skillGroups.length}
                </span>
              )}
            </span>
          ),
        },
      ]}
      onChange={(mode) =>
        navigate(
          mode === "library"
            ? getToolsOwnedCollectionRoutePath("skills")
            : getSkillsRoutePath(),
        )
      }
    />
  );
  const registryDetail = registryDetailQuery.data ?? null;
  const selectedLocalRegistrySkill = selectedRegistrySkill
    ? findLocalRegistrySkill(selectedRegistrySkill)
    : null;
  return (
    <>
      {routeSkillId !== undefined && hasError ? (
        <ResourceListState
          state="error"
          message="Couldn't load skill."
          layout="detail"
          onRetry={() => void skillsQuery.refetch()}
        />
      ) : routeSkillId !== undefined && isLoading ? (
        <ResourceListState
          state="loading"
          message="Loading skill"
          layout="detail"
        />
      ) : routeSkillId !== undefined && selectedSkill === null ? (
        <ResourceListState
          state="empty"
          message="Skill not found."
          layout="detail"
        />
      ) : selectedSkill ? (
        <SkillDetailPage
          projectId={PERSONAL_PROJECT_ID}
          skill={selectedSkill}
          copies={selectedSkillCopies}
          onSelectCopy={(copy) =>
            navigate(getSkillDetailRoutePath({ skillId: copy.id }), {
              replace: true,
            })
          }
          onClose={closeSkillDetail}
          onEdit={editSkillViaThread}
        />
      ) : routeRegistrySkillId !== undefined &&
        selectedRegistrySkill === null ? (
        <ResourceListState
          state={registryEntryQuery.isError ? "error" : "loading"}
          message={
            registryEntryQuery.isError
              ? "This registry skill could not be loaded."
              : "Loading registry skill"
          }
          layout="detail"
          onRetry={() => void registryEntryQuery.refetch()}
        />
      ) : selectedRegistrySkill && registryDetailQuery.isLoading ? (
        <ResourceListState
          state="loading"
          message="Checking skill source"
          layout="detail"
        />
      ) : selectedRegistrySkill &&
        (registryDetailQuery.isError || registryDetail === null) ? (
        <ResourceListState
          state="error"
          message="This registry skill is no longer available from its source."
          layout="detail"
          onRetry={() => void registryDetailQuery.refetch()}
        />
      ) : selectedRegistrySkill && registryDetail ? (
        <RegistrySkillDetailView
          skill={selectedRegistrySkill}
          detail={registryDetail}
          localSkill={selectedLocalRegistrySkill}
          localPath={selectedLocalRegistrySkill?.filePath ?? null}
          added={isRegistrySkillAdded(selectedRegistrySkill, skills)}
          adding={addingSkillIds.has(selectedRegistrySkill.id)}
          onRetry={() => void registryDetailQuery.refetch()}
          onAdd={addRegistrySkill}
          onEditLocalSkill={editSkillViaThread}
        />
      ) : teamSkillName !== null ? (
        <TeamSkillPage name={teamSkillName} />
      ) : (
        <SkillsOverview
          skills={skills}
          teamSkills={teamSkills}
          providerRoster={providerRoster}
          isLoading={isLoading}
          hasError={hasError}
          query={libraryQuery}
          activeMode={isRegistryBrowseRoute ? "browse" : "library"}
          toolbarLeading={modeToggle}
          browseContent={
            <RegistrySkillsBrowsePage
              skills={registrySkills}
              literalCount={literalCount}
              featuredSkills={featuredSkills}
              featuredStars={featuredStars}
              leading={modeToggle}
              teamShelf={<TeamSkillsShelf />}
              action={
                <CreateWithTemplatesButton
                  label="New skill"
                  onCreate={handleCreateSkill}
                />
              }
              pendingSkillIds={pendingRegistrySkillIds}
              unknownInstallSkillIds={unknownInstallSkillIds}
              addedSkillIds={addedSkillIds}
              addingSkillIds={addingSkillIds}
              isLoading={
                registryQuery.isFetching && loadedRegistrySkills.length === 0
              }
              loadingMore={
                registryQuery.isFetching && loadedRegistrySkills.length > 0
              }
              hasMore={registryQuery.hasNextPage}
              hasError={registryQuery.isError}
              query={registrySearch}
              onRetry={() => {
                if (registryQuery.isFetchNextPageError) {
                  void registryQuery.fetchNextPage();
                } else {
                  void registryQuery.refetch();
                }
              }}
              onQueryChange={setRegistrySearch}
              onLoadMore={() => {
                if (!registryQuery.isFetching) {
                  void registryQuery.fetchNextPage();
                }
              }}
              onAdd={addRegistrySkill}
              onAddMany={addManyRegistrySkills}
              onSelect={openRegistrySkill}
            />
          }
          onCreateSkill={handleCreateSkill}
          onSelectSkill={openSkill}
          onPrefetchSkill={(skill) =>
            prefetchSkillDetail(queryClient, PERSONAL_PROJECT_ID, skill)
          }
          onQueryChange={setLibraryQuery}
          onRetry={() => void skillsQuery.refetch()}
        />
      )}
    </>
  );
}
