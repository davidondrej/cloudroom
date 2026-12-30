import { useCallback } from "react";
import { useAtom } from "jotai";
import { atomWithStorage } from "jotai/utils";
import type { ThreadPullRequest } from "@cloudroom/domain";
import type { PullRequestMergeMethod } from "@cloudroom/server-contract";
import { appToast } from "@/components/ui/app-toast";
import { getMutationErrorMessage } from "@/lib/display/errors";
import {
  createJsonLocalStorage,
  createLocalStorageEnumStorage,
} from "@/lib/settings/storage";
import type { RequestEnvironmentActionMutationLike } from "./threadDetailMutationTypes";

const MAX_DISMISSED = 200;

const isMergeMethod = (v: string): v is PullRequestMergeMethod =>
  v === "merge" || v === "squash" || v === "rebase";

const isStringList = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((item) => typeof item === "string");

const mergeMethodAtom = atomWithStorage<PullRequestMergeMethod>(
  "room.pullRequest.mergeMethod",
  "merge",
  createLocalStorageEnumStorage<PullRequestMergeMethod>(isMergeMethod),
  { getOnInit: true },
);

const dismissedBannersAtom = atomWithStorage<string[]>(
  "room.pullRequest.dismissedBanners",
  [],
  createJsonLocalStorage<string[]>(isStringList),
  { getOnInit: true },
);

const MERGE_TITLES: Record<PullRequestMergeMethod, string> = {
  merge: "Merging pull request",
  squash: "Squash merging pull request",
  rebase: "Rebase merging pull request",
};

export function useThreadPullRequestActions({
  threadId,
  environmentId,
  pullRequest,
  requestAction,
}: {
  threadId: string | undefined;
  environmentId: string | null | undefined;
  pullRequest: ThreadPullRequest | null;
  requestAction: RequestEnvironmentActionMutationLike;
}) {
  const [mergeMethod, setMergeMethod] = useAtom(mergeMethodAtom);
  const [dismissed, setDismissed] = useAtom(dismissedBannersAtom);

  const bannerKey = threadId && pullRequest ? `${threadId}:${pullRequest.url}` : null;
  const visiblePullRequest =
    pullRequest && bannerKey && dismissed.includes(bannerKey)
      ? null
      : pullRequest;

  const dismissBanner = useCallback(() => {
    if (!bannerKey) return;
    setDismissed((cur) => {
      if (cur.includes(bannerKey)) return cur;
      const next = [...cur, bannerKey];
      return next.length > MAX_DISMISSED ? next.slice(-MAX_DISMISSED) : next;
    });
  }, [bannerKey, setDismissed]);

  const runAction = useCallback(
    async (
      action: "pull_request_ready" | "pull_request_draft" | "pull_request_merge",
      loadingTitle: string,
      errorTitle: string,
      fallback: string,
      options?: { method: PullRequestMergeMethod },
    ) => {
      if (!environmentId) return;
      const toastId = appToast.loading(loadingTitle);
      try {
        const res = await requestAction.mutateAsync(
          action === "pull_request_merge"
            ? {
                id: environmentId,
                action,
                options: options ?? { method: mergeMethod },
              }
            : { id: environmentId, action },
        );
        if (res.action !== action) {
          appToast.error(errorTitle, {
            id: toastId,
            description: `Expected ${action.replaceAll("_", " ")} action response.`,
          });
          return;
        }
        appToast.success(res.message, { id: toastId });
      } catch (error) {
        appToast.error(errorTitle, {
          id: toastId,
          description: getMutationErrorMessage({
            error,
            fallbackMessage: fallback,
          }),
        });
      }
    },
    [environmentId, mergeMethod, requestAction],
  );

  const onReady = useCallback(
    () =>
      runAction(
        "pull_request_ready",
        "Marking pull request ready",
        "Failed to update pull request",
        "Pull request was not updated",
      ),
    [runAction],
  );
  const onDraft = useCallback(
    () =>
      runAction(
        "pull_request_draft",
        "Converting pull request to draft",
        "Failed to update pull request",
        "Pull request was not updated",
      ),
    [runAction],
  );
  const onMerge = useCallback(
    (method: PullRequestMergeMethod) => {
      setMergeMethod(method);
      return runAction(
        "pull_request_merge",
        MERGE_TITLES[method],
        "Failed to merge pull request",
        "Pull request was not merged",
        { method },
      );
    },
    [runAction, setMergeMethod],
  );

  return {
    dismissBanner,
    mergeMethod,
    onDraft,
    onMerge,
    onReady,
    visiblePullRequest,
  };
}
