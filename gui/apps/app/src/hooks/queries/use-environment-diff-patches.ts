import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { WorkspaceDiffTarget } from "@cloudroom/domain";
import type { DiffPatchEntry } from "@cloudroom/server-contract";
import { retainDiffPatchQueries } from "../cache-owners/environment-diff-patch-cache-owner";
import {
  DiffPatchBatchSession,
  type DiffPatchViewState,
} from "./diff-patch-batch-state";
import { environmentDiffTargetKey } from "./query-keys";

export type DiffPatchState = DiffPatchViewState;
export type RetryDiffPatchPath = (path: string) => void;
export type LoadDiffPatchPath = (path: string) => void;

export function useEnvironmentDiffPatches(
  environmentId: string,
  { target }: { target?: WorkspaceDiffTarget },
): {
  getPatchState: (path: string) => DiffPatchState;
  loadPath: LoadDiffPatchPath;
  prunePaths: (paths: readonly string[]) => void;
  requestPaths: (args: { overscan: string[]; visible: string[] }) => void;
  retry: RetryDiffPatchPath;
  seedInitialPatches: (entries: DiffPatchEntry[]) => void;
} {
  const queryClient = useQueryClient();
  const targetType = target?.type ?? null;
  const targetKey = environmentDiffTargetKey(target);

  const session = useMemo(
    () => new DiffPatchBatchSession(queryClient, environmentId, target),
    // targetType + targetKey uniquely identify the diff target; syncTarget updates object identity below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, environmentId, targetType, targetKey],
  );

  useEffect(() => {
    session.syncTarget(target);
  }, [session, target]);

  useEffect(() => () => session.dispose(), [session]);

  useEffect(() => {
    if (!environmentId) {
      return;
    }
    return retainDiffPatchQueries({ environmentId, queryClient });
  }, [environmentId, queryClient]);

  const version = useSyncExternalStore(
    session.subscribe,
    session.getVersion,
    session.getVersion,
  );

  const getPatchState = useCallback(
    (path: string): DiffPatchState => {
      void version;
      return session.getPatchState(path);
    },
    [session, version],
  );

  return {
    getPatchState,
    loadPath: session.loadPath,
    prunePaths: session.prunePaths,
    requestPaths: session.requestPaths,
    retry: session.retry,
    seedInitialPatches: session.seedInitialPatches,
  };
}
