import { useMemo } from "react";
import type { PromptDraftState } from "@cloudroom/client-core";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { Button } from "@cloudroom/shared-ui/button";
import {
  FollowUpPromptBox,
  type FollowUpComposerProps,
  type FollowUpPromptBoxProps,
  type FollowUpSubmitMode,
} from "@/components/promptbox/FollowUpPromptBox";
import type { ExecutionControlsProps } from "@/components/promptbox/ExecutionControls";
import type { PluginComposerHost } from "@/components/plugin/plugin-composer-host";
import { PromptDraftContextsContext } from "@/components/promptbox/editor/prompt-context-chip";
import type { PromptVoiceTarget } from "@/hooks/useUnsentVoice";
import type { InlineQueuedMessageEditState } from "./useInlineQueuedMessageEditing";

export interface InlineDraftComposerProps {
  attachments: FollowUpPromptBoxProps["attachments"];
  canModifierSubmit: boolean;
  collapseResetKey: string;
  compactPromptPlaceholder: string;
  composerId?: string;
  draft: PromptDraftState;
  execution: FollowUpPromptBoxProps["execution"];
  executionReadOnly?: boolean;
  hideExecutionControls?: boolean;
  focusEndKey: string;
  historyResetKey?: string;
  isSubmitting: boolean;
  onChangeMessage: FollowUpComposerProps["onChangeMessage"];
  onEscape?: FollowUpComposerProps["onEscape"];
  onSelectHistoryEntry: (draft: PromptDraftState) => void;
  permission: FollowUpPromptBoxProps["permission"];
  pluginComposerHost: PluginComposerHost | null;
  promptActions: FollowUpPromptBoxProps["promptActions"];
  promptPlaceholder: string;
  submit: () => void;
  submitMode: FollowUpSubmitMode;
  submitTitle?: string;
  suppressPluginComposerCustomizations?: boolean;
  textEffects: FollowUpPromptBoxProps["textEffects"];
  threadRuntimeDisplayStatus: FollowUpComposerProps["threadRuntimeDisplayStatus"];
  typeahead: FollowUpPromptBoxProps["typeahead"];
  voiceTarget: PromptVoiceTarget;
}

export function InlineDraftComposer({
  attachments,
  canModifierSubmit,
  collapseResetKey,
  compactPromptPlaceholder,
  composerId,
  draft,
  execution,
  executionReadOnly = true,
  hideExecutionControls = false,
  focusEndKey,
  historyResetKey,
  isSubmitting,
  onChangeMessage,
  onEscape,
  onSelectHistoryEntry,
  permission,
  pluginComposerHost,
  promptActions,
  promptPlaceholder,
  submit,
  submitMode,
  submitTitle,
  suppressPluginComposerCustomizations,
  textEffects,
  threadRuntimeDisplayStatus,
  typeahead,
  voiceTarget,
}: InlineDraftComposerProps) {
  return (
    <PromptDraftContextsContext.Provider value={draft.contexts}>
      <FollowUpPromptBox
        id={composerId}
        attachments={attachments}
        stack={null}
        composer={{
          history: {
            currentDraft: draft,
            entries: [],
            onSelectEntry: onSelectHistoryEntry,
            ...(historyResetKey ? { resetKey: historyResetKey } : {}),
          },
          isFollowUpSubmitting: isSubmitting,
          message: draft.text,
          mentionRanges: draft.mentions,
          onChangeMessage,
          onModifierSubmit: submit,
          onSubmit: submit,
          onEscape,
          submitTitle,
          compactPromptPlaceholder,
          promptPlaceholder,
          canModifierSubmit,
          steerActiveThreadOnEnter: false,
          submitMode,
          threadRuntimeDisplayStatus,
          voiceTarget,
        }}
        pluginComposerHost={pluginComposerHost}
        pluginComposerScope={pluginComposerHost?.scope ?? null}
        suppressPluginComposerCustomizations={
          suppressPluginComposerCustomizations
        }
        textEffects={textEffects}
        environmentSummary={null}
        contextWindowUsage={null}
        execution={execution}
        executionReadOnly={executionReadOnly}
        hideExecutionControls={hideExecutionControls}
        permission={permission}
        permissionReadOnly
        permissionInToolbar
        typeahead={typeahead}
        promptActions={promptActions}
        collapseResetKey={collapseResetKey}
        focusEndKey={focusEndKey}
        isPrimaryComposer={false}
        showScrollToBottomButton={false}
      />
    </PromptDraftContextsContext.Provider>
  );
}

export function useQueuedInlineExecutionConfig(
  compactExecution: ExecutionControlsProps,
  inlineEdit: InlineQueuedMessageEditState | null,
): ExecutionControlsProps | null {
  return useMemo(() => {
    if (!inlineEdit) return null;
    return {
      ...compactExecution,
      model: {
        ...compactExecution.model,
        active: { model: inlineEdit.model },
        selected: inlineEdit.model,
      },
      ...(compactExecution.serviceTier
        ? {
            serviceTier: {
              ...compactExecution.serviceTier,
              value: inlineEdit.serviceTier,
            },
          }
        : {}),
      reasoning: {
        ...compactExecution.reasoning,
        value: inlineEdit.reasoningLevel,
      },
    };
  }, [compactExecution, inlineEdit]);
}

export function PendingInteractionsQueryNotice(
  props:
    | { state: "loading" }
    | { state: "error"; isRetrying: boolean; onRetry: () => void },
) {
  const isError = props.state === "error";
  return (
    <div
      className={cn(
        "mb-2 flex min-w-0 max-w-full items-center justify-between gap-3 rounded-lg border border-border bg-surface-recessed px-4 py-3 text-xs text-muted-foreground",
        isError &&
          "border-surface-destructive-border bg-surface-destructive text-destructive-text",
      )}
      role={isError ? "alert" : "status"}
    >
      <span>
        {isError
          ? "Couldn't check pending interactions."
          : "Checking pending interactions…"}
      </span>
      {props.state === "error" && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={props.isRetrying}
          onClick={props.onRetry}
          className="h-7 cursor-pointer px-2"
        >
          {props.isRetrying ? "Retrying…" : "Retry"}
        </Button>
      )}
    </div>
  );
}
