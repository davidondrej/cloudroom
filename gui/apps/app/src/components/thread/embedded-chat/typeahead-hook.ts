import { useMemo } from "react";
import type { ProviderComposerAction } from "@cloudroom/domain";
import { buildProviderPromptActionProps } from "@cloudroom/client-core";
import { withAppPromptActions, type PromptBoxAction } from "@/components/promptbox/PromptBoxActionsMenu";
import type { LiveTypeaheadConfig } from "@/components/promptbox/PromptBoxInternal";
import type { PromptMentionLinkResolver } from "@/components/promptbox/editor/prompt-mention-link";

export function useComposerTypeahead({
  projectId,
  mentionsProjectId,
  hasMentionsProject = true,
  providerId,
  commandScope = "thread",
  environmentId,
  hostId = null,
  currentThreadId,
  threadStorageThreadId,
  selectedProviderComposerActions,
  resolveMentionLink,
}: {
  projectId: string | undefined;
  mentionsProjectId?: string | undefined;
  hasMentionsProject?: boolean;
  providerId: string | undefined;
  commandScope?: LiveTypeaheadConfig["commandScope"];
  environmentId: string | null;
  hostId?: string | null;
  currentThreadId?: string;
  threadStorageThreadId?: string | undefined;
  selectedProviderComposerActions: readonly ProviderComposerAction[] | undefined;
  resolveMentionLink: PromptMentionLinkResolver;
}): { typeaheadConfig: LiveTypeaheadConfig; promptActions: readonly PromptBoxAction[] } {
  const providerActions = useMemo(
    () => buildProviderPromptActionProps(selectedProviderComposerActions ?? []),
    [selectedProviderComposerActions],
  );
  const promptActions = useMemo(() => withAppPromptActions(providerActions.promptActions), [providerActions.promptActions]);

  // Cloud threads have no host environment, so thread storage queries would fail.
  const storageThreadId =
    threadStorageThreadId !== undefined ? threadStorageThreadId : environmentId ? currentThreadId : undefined;
  const resolvedMentionsProject = hasMentionsProject ? (mentionsProjectId ?? projectId) : undefined;

  const typeaheadConfig = useMemo<LiveTypeaheadConfig>(
    () => ({
      kind: "live",
      projectId,
      mentionsProjectId: resolvedMentionsProject,
      providerId,
      commandScope,
      environmentId,
      hostId,
      currentThreadId,
      threadStorageThreadId: storageThreadId,
      skillsTrigger: providerActions.skillsTrigger,
      promptActions,
      resolveLink: resolveMentionLink,
    }),
    [
      commandScope,
      currentThreadId,
      environmentId,
      hostId,
      projectId,
      promptActions,
      providerActions.skillsTrigger,
      providerId,
      resolveMentionLink,
      resolvedMentionsProject,
      storageThreadId,
    ],
  );

  return { typeaheadConfig, promptActions };
}
