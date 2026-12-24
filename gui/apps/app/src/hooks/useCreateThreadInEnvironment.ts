import { useCallback } from "react";
import { useRouteNavigate } from "@/components/ui/app-route-anchor";
import { getRootComposeRoutePath } from "@cloudroom/client-core";
import { useSetRootComposeProjectId } from "@/lib/composer/new-thread";

interface UseCreateThreadInEnvironmentArgs {
  projectId: string;
  environmentId: string;
}

export function useCreateThreadInEnvironment({
  projectId,
  environmentId,
}: UseCreateThreadInEnvironmentArgs): () => void {
  const navigate = useRouteNavigate();
  const setRootComposeProjectId = useSetRootComposeProjectId();
  return useCallback(() => {
    setRootComposeProjectId(projectId);
    navigate(getRootComposeRoutePath(), {
      state: { reuseEnvironmentId: environmentId },
    });
  }, [environmentId, navigate, projectId, setRootComposeProjectId]);
}
