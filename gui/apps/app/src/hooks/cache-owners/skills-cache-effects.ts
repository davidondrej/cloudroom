import type { QueryClientArg } from "../cache-effect-types";
import {
  allProjectCommandsQueryKeyPrefix,
  projectSkillsQueryKey,
  teamSkillsQueryKey,
} from "../queries/query-keys";
import { invalidateQueryKeys } from "./cache-effect-utils";

export function invalidateProjectSkillsMutationQueries({
  projectId,
  queryClient,
}: QueryClientArg & { projectId: string }): void {
  invalidateQueryKeys({
    queryClient,
    queryKeys: [
      projectSkillsQueryKey(projectId),
      teamSkillsQueryKey(),
      allProjectCommandsQueryKeyPrefix(),
    ],
  });
}
