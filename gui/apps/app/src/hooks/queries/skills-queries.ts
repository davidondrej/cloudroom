import {
  queryOptions,
  useQuery,
  type QueryClient,
} from "@tanstack/react-query";
import {
  skillListResponseSchema,
  type DeleteSkillRequest,
  type SkillSummary,
  type TeamSkill,
} from "@cloudroom/server-contract";
import { invalidateProjectSkillsMutationQueries } from "@/hooks/cache-owners/skills-cache-effects";
import { useScopedMutation } from "@/hooks/mutations/mutation-helpers";
import {
  SKILL_CONTENT_QUERY_KEY,
  SKILL_FILES_QUERY_KEY,
  projectSkillsQueryKey,
  skillContentQueryKey,
  skillFilesQueryKey,
  teamSkillsQueryKey,
} from "@/hooks/queries/query-keys";
import { createLastKnownCache } from "@/lib/settings/caches";
import { sdk } from "@/lib/net/sdk";

const PREFETCH_STALE_MS = 5_000;
const ENTRYPOINT_FILE = "SKILL.md";

const cachedProjectSkills = createLastKnownCache({
  maxEntries: 8,
  prefix: "room.project-skills",
  schema: skillListResponseSchema,
  version: "1",
});

function skillFilesOptions(projectId: string, skillId: string) {
  return queryOptions({
    queryFn: ({ signal }) =>
      sdk.skills.listFiles({ environmentId: null, projectId, signal, skillId }),
    queryKey: skillFilesQueryKey(projectId, skillId),
  });
}

function skillContentOptions(projectId: string, skillId: string, path: string) {
  return queryOptions({
    queryFn: ({ signal }) =>
      sdk.skills.getContent({
        environmentId: null,
        path,
        projectId,
        signal,
        skillId,
      }),
    queryKey: skillContentQueryKey(projectId, skillId, path),
  });
}

/** Displays the last persisted skill list immediately while revalidating. */
export function useProjectSkills(projectId: string) {
  const cacheKey = cachedProjectSkills.key(projectId);
  return useQuery({
    enabled: projectId.length > 0,
    initialData: () => cachedProjectSkills.read(cacheKey) ?? undefined,
    initialDataUpdatedAt: 0,
    queryFn: async ({ signal }) => {
      const response = await sdk.skills.list({
        environmentId: null,
        projectId,
        signal,
      });
      cachedProjectSkills.write(cacheKey, response);
      return response;
    },
    queryKey: projectSkillsQueryKey(projectId),
    refetchOnMount: "always",
    staleTime: 0,
  });
}

export function useSkillContent(
  projectId: string,
  skill: SkillSummary | null,
  path: string,
) {
  const active = skill !== null && projectId.length > 0;
  const spec = skill
    ? skillContentOptions(projectId, skill.id, path)
    : {
        queryFn: () => {
          throw new Error("Skill content query is disabled without a skill");
        },
        queryKey: [SKILL_CONTENT_QUERY_KEY, projectId, "none", path] as const,
      };
  return useQuery({
    ...spec,
    enabled: active,
    refetchOnMount: "always",
    staleTime: 0,
  });
}

export function useSkillFiles(projectId: string, skill: SkillSummary | null) {
  const active = skill !== null && projectId.length > 0;
  const spec = skill
    ? skillFilesOptions(projectId, skill.id)
    : {
        queryFn: () => {
          throw new Error("Skill files query is disabled without a skill");
        },
        queryKey: [SKILL_FILES_QUERY_KEY, projectId, "none"] as const,
      };
  return useQuery({
    ...spec,
    enabled: active,
    refetchOnMount: "always",
    staleTime: 0,
  });
}

export function prefetchSkillDetail(
  queryClient: QueryClient,
  projectId: string,
  skill: SkillSummary,
): void {
  void queryClient.prefetchQuery({
    ...skillFilesOptions(projectId, skill.id),
    staleTime: PREFETCH_STALE_MS,
  });
  void queryClient.prefetchQuery({
    ...skillContentOptions(projectId, skill.id, ENTRYPOINT_FILE),
    staleTime: PREFETCH_STALE_MS,
  });
}

export function useDeleteSkill(projectId: string) {
  return useScopedMutation({
    meta: { errorMessage: "Failed to delete skill." },
    mutationFn: (payload: DeleteSkillRequest) =>
      sdk.skills.remove({ ...payload, projectId }),
    onSuccess: (_data, _variables, _context, queryClient) => {
      invalidateProjectSkillsMutationQueries({ projectId, queryClient });
    },
  });
}

const NO_TEAM_SKILLS: readonly TeamSkill[] = [];

/** What the user's team shares (docs/scopes/organizations.md#team-skills). The local server knows it from the
 *  Organization plugin's poll and says when it changes, so this asks the website nothing. */
export function useTeamSkills() {
  const { data } = useQuery({
    queryKey: teamSkillsQueryKey(),
    queryFn: ({ signal }) => sdk.skills.team.list({ signal }),
    staleTime: 60_000,
    retry: false,
  });
  return { inTeam: data?.inTeam ?? false, skills: data?.skills ?? NO_TEAM_SKILLS };
}

/** A teammate's skill that is not here yet, or changed since it was added. */
export const isTeamSkillWaiting = (skill: TeamSkill) =>
  skill.status === "new" || skill.status === "update";
