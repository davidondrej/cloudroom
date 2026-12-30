import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
// @vitest-environment jsdom

import type {
  PendingInteraction,
  PermissionMode,
  PromptTextMention,
  ReasoningLevel,
  ResolvedThreadExecutionOptions,
  ThreadQueuedMessage,
  ThreadTimelineActivePromptMode,
  ThreadTimelineGoal,
  ThreadTimelineModelFallback,
  ThreadWithRuntime,
} from "@cloudroom/domain";
import {
  cleanup,
  fireEvent,
  act,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type {
  ExistingThreadExecutionInputSources,
  TimelineWorkflowWorkRow,
} from "@cloudroom/server-contract";
import { createDeferredPromise } from "@cloudroom/test-helpers";
import {
  makeThreadQueuedMessage as makeThreadQueuedMessageFixture,
  makeThreadWithRuntime as makeThreadWithRuntimeFixture,
} from "@cloudroom/test-helpers/domain-fixtures";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { workflowRow } from "@/test/fixtures/thread-timeline-rows";
import type {
  PromptDraftAttachment,
  PromptDraftContext,
} from "@cloudroom/client-core";
import { RoomHttpError, sdk } from "@/lib/net/sdk";
import { CURSOR_ONE_WAY, teleportLocalLabel } from "@/components/thread/ThreadActionsMenu";
import type { TypeaheadConfig } from "@/components/promptbox/PromptBoxInternal";
import type { PluginComposerHost } from "@/components/plugin/plugin-composer-host";
import { setComposerTextEffect } from "@/lib/composer/registry";
import {
  resetPluginSlotStoreForTest,
  setPluginSlotRegistrations,
} from "@/lib/plugins/slots";
import type { ChildThreadPendingAttention } from "@/hooks/queries/child-thread-pending-interactions";
import {
  ThreadDetailPromptArea,
  type ThreadDetailSentMessageEdit,
} from "./ThreadDetailPromptArea";
import { makePluginRegistrationSet } from "@/test/fixtures/plugins";

const mocks = vi.hoisted(() => ({
  cancelThreadPlanMutate: vi.fn(),
  clearThreadGoalMutate: vi.fn(),
  createQueuedMessageMutateAsync: vi.fn(),
  createThreadMutateAsync: vi.fn(),
  updateThreadMutate: vi.fn(),
  saveThreadModel: vi.fn().mockResolvedValue(undefined),
  defaultExecutionOptions: null as ResolvedThreadExecutionOptions | null,
  executionInputSources: {} as ExistingThreadExecutionInputSources,
  deleteQueuedMessageMutateAsync: vi.fn(),
  navigate: vi.fn(),
  pluginComposerHost: null as PluginComposerHost | null,
  promptDraft: {
    addAttachment: vi.fn(),
    attachments: [] as PromptDraftAttachment[],
    clearIfCurrentMatches: vi.fn(),
    contexts: undefined as PromptDraftContext[] | undefined,
    getCurrent: vi.fn(),
    mentions: [] as PromptTextMention[],
    removeAttachment: vi.fn(),
    restoreFailedSend: vi.fn(),
    restoreIfEmpty: vi.fn(),
    setDraft: vi.fn(),
    setTextAndMentions: vi.fn(),
    storageKey: "room.promptbox.contents-proj_1-thr_1-3",
    subscribe: vi.fn(() => () => {}),
    text: "",
  },
  queuedMessages: [] as ThreadQueuedMessage[] | undefined,
  reorderQueuedMessageMutateAsync: vi.fn(),
  sendMessageMutateAsync: vi.fn(),
  sendQueuedMessageMutateAsync: vi.fn(),
  stopThreadMutate: vi.fn(),
  serviceTier: undefined as "default" | "fast" | undefined,
  supportsServiceTier: false,
  toastError: vi.fn(),
  unarchiveThreadMutate: vi.fn(),
  uploadPromptAttachmentMutateAsync: vi.fn(),
  updateQueuedMessageMutateAsync: vi.fn(),
  useThreadDefaultExecutionOptions: vi.fn(),
  useThreadCreationOptions: vi.fn(),
  useThreadPromptHistory: vi.fn(),
  useThreadQueuedMessages: vi.fn(),
}));

vi.mock("react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router")>();
  return {
    ...actual,
    useNavigate: () => mocks.navigate,
  };
});

vi.mock("@/components/promptbox/FollowUpPromptBox", async () => {
  const { useContext } = await import("react");
  const { ComposerBannersSlot } = await vi.importActual<
    typeof import("@/components/plugin/PluginComposerBanners")
  >("@/components/plugin/PluginComposerBanners");
  const { PromptDraftContextsContext } = await vi.importActual<
    typeof import("@/components/promptbox/editor/prompt-context-chip")
  >("@/components/promptbox/editor/prompt-context-chip");
  return {
    FollowUpPromptBox: ({
      activePromptMode,
      typeahead,
      threadProviderId,
      cloudShortcutModels,
      attachments,
      composer,
      environmentSummary,
      execution,
      executionReadOnly,
      pendingInteraction,
      permission,
      permissionReadOnly,
      pluginComposerHost,
      showScrollToBottomButton,
      stack,
      suppressPluginComposerCustomizations,
      textEffects,
    }: {
      activePromptMode?: ThreadTimelineActivePromptMode | null;
      typeahead: TypeaheadConfig;
      threadProviderId?: string;
      cloudShortcutModels?: string[];
      attachments: {
        items: readonly unknown[];
        onAttachFiles: (files: File[]) => void | Promise<void>;
      };
      composer: {
        canModifierSubmit: boolean;
        isFollowUpSubmitting: boolean;
        message: string;
        onChangeMessage: (message: string, mentions: []) => void;
        onEscape?: () => void;
        onHardQueueSubmit?: () => void;
        onModifierSubmit: () => void;
        onSubmit: () => void;
        submitLabel?: string;
        submitIcon?: string;
        submitTitle?: string;
        submitMode: { kind: string; reason?: string };
      } | null;
      environmentSummary?: ReactNode;
      execution: {
        disabled?: boolean;
        providerSwitchDisabledReason?: string;
        modelSwitchDisabledReason?: string;
        lockModelSelection?: boolean;
        providerRouting: { environmentId?: string; hostId?: string };
        model: {
          active?: { model: string } | null;
          options: readonly { value: string; label: string }[];
        };
        provider: {
          selectedId: string;
          onChange?: (value: string) => void;
        };
        selectModel?: (selection: { providerId: string; model: string }) => Promise<void>;
        onSelectModel?: (selection: {
          providerId: string;
          model: string;
          previewReasoningLevel?: ReasoningLevel;
          reasoningLevel?: ReasoningLevel | null;
        }) => void;
        reasoning: { value: string; onChange: (value: ReasoningLevel) => void };
        serviceTier?: { value?: string };
      };
      executionReadOnly?: boolean;
      pendingInteraction?: ReactNode;
      permission: { value?: string };
      permissionReadOnly?: boolean;
      pluginComposerHost?: PluginComposerHost | null;
      showScrollToBottomButton?: boolean;
      stack: ReactNode;
      suppressPluginComposerCustomizations?: boolean;
      textEffects?: readonly {
        effect: { className: string };
      }[];
    }) => {
      const promptDraftContexts = useContext(PromptDraftContextsContext);
      return (
      <div data-testid="follow-up-prompt-box">
        {environmentSummary}
        <div data-testid="prompt-stack">
          {pluginComposerHost ? (
            <ComposerBannersSlot
              view={{
                scope: pluginComposerHost.scope,
                layout: "expanded",
                draft: { text: "", isEmpty: true, attachmentCount: 0 },
                run: { isRunning: false, isSubmitting: false },
              }}
            >
              {stack}
            </ComposerBannersSlot>
          ) : (
            stack
          )}
          {pendingInteraction}
        </div>
        <div data-testid="composer-boundary" />
        <div data-testid="composer-hidden">
          {pendingInteraction ? "true" : "false"}
        </div>
        <div data-testid="submit-mode">
          {composer?.submitMode.kind}:{composer?.submitMode.reason ?? ""}
        </div>
        <div data-testid="submit-title">
          {composer?.submitTitle ?? "Submit"}
        </div>
        <div data-testid="submit-label">{composer?.submitLabel ?? ""}</div>
        <div data-testid="submit-icon">{composer?.submitIcon ?? ""}</div>
        <div data-testid="plugin-customizations-suppressed">
          {suppressPluginComposerCustomizations ? "true" : "false"}
        </div>
        <div data-testid="active-permission-mode">{activePromptMode?.mode}</div>
        <div data-testid="selected-provider">
          {execution.provider.selectedId}
        </div>
        <div data-testid="preview-environment">
          {execution.providerRouting.environmentId}
        </div>
        <div data-testid="command-suggestions">
          {typeahead.kind === "live"
            ? `${typeahead.providerId}:${typeahead.commandScope}`
            : typeahead.command.suggestions
                .map((command) => command.name)
                .join(",")}
        </div>
        <div data-testid="selected-model">{execution.model.active?.model}</div>
        <div data-testid="selected-model-label">
          {execution.model.options.find(
            (option) => option.value === execution.model.active?.model,
          )?.label}
        </div>
        <div data-testid="selected-reasoning">{execution.reasoning.value}</div>
        <div data-testid="model-selection-locked">{String(execution.lockModelSelection ?? false)}</div>
        <button
          disabled={executionReadOnly || execution.disabled}
          onClick={() => execution.reasoning.onChange("low")}
        >
          Select low reasoning
        </button>
        <div data-testid="selected-service-tier">
          {execution.serviceTier?.value}
        </div>
        <div data-testid="selected-permission">{permission.value}</div>
        <div data-testid="execution-read-only">
          {executionReadOnly ? "true" : "false"}
        </div>
        <div data-testid="permission-read-only">
          {permissionReadOnly ? "true" : "false"}
        </div>
        <div data-testid="attachment-count">{attachments.items.length}</div>
        <div data-testid="composer-text-effect">
          {textEffects && textEffects.length > 0
            ? textEffects.map(({ effect }) => effect.className).join(",")
            : "none"}
        </div>
        <div data-testid="composer-location">
          {showScrollToBottomButton === false ? "inline" : "bottom"}
        </div>
        <div data-testid="prompt-draft-contexts">
          {JSON.stringify(promptDraftContexts ?? [])}
        </div>
        <div data-testid="plugin-composer-scope">
          {pluginComposerHost
            ? `${pluginComposerHost.scope.kind}:${
                pluginComposerHost.scope.kind === "queued-message"
                  ? pluginComposerHost.scope.queuedMessageId
                  : pluginComposerHost.scope.kind === "thread"
                    ? pluginComposerHost.scope.threadId
                    : (pluginComposerHost.scope.projectId ?? "null")
              }`
            : "route"}
        </div>
        {pluginComposerHost ? (
          <>
            <button
              type="button"
              onClick={() =>
                pluginComposerHost.setDraft({
                  ...pluginComposerHost.getCurrent(),
                  text: "Plugin-enhanced queued message",
                })
              }
            >
              Simulate plugin replacement
            </button>
            <button
              type="button"
              onClick={() => {
                pluginComposerHost.setDraft({
                  ...pluginComposerHost.getCurrent(),
                  text: "First plugin update",
                });
                const current = pluginComposerHost.getCurrent();
                pluginComposerHost.setDraft({
                  ...current,
                  text: `${current.text} + second plugin update`,
                });
              }}
            >
              Simulate chained plugin updates
            </button>
            <button
              type="button"
              onClick={() => {
                mocks.pluginComposerHost = pluginComposerHost;
              }}
            >
              Capture plugin host
            </button>
          </>
        ) : null}
        {composer ? (
          <>
            <input
              aria-label="Composer message"
              data-busy={composer.isFollowUpSubmitting}
              value={composer.message}
              onChange={(event) =>
                composer.onChangeMessage(event.currentTarget.value, [])
              }
            />
            <button type="button" onClick={composer.onSubmit}>
              Submit composer
            </button>
            {composer.canModifierSubmit ? (
              <button type="button" onClick={composer.onModifierSubmit}>
                Modifier submit
              </button>
            ) : null}
            {composer.onHardQueueSubmit ? (
              <button type="button" onClick={composer.onHardQueueSubmit}>
                Hard queue
              </button>
            ) : null}
            {composer.onEscape ? (
              <button type="button" onClick={composer.onEscape}>
                Escape composer
              </button>
            ) : null}
            <button
              type="button"
              onClick={() =>
                void attachments.onAttachFiles([
                  new File(["queued"], "queued.txt", { type: "text/plain" }),
                ])
              }
            >
              Attach file
            </button>
          </>
        ) : null}
        {execution.provider.onChange ? (
          <>
            <button
              type="button"
              onClick={() => execution.provider.onChange?.("claude-code")}
            >
              Switch provider
            </button>
            <button
              type="button"
              onClick={() => execution.provider.onChange?.("codex")}
            >
              Switch provider back
            </button>
          </>
        ) : null}
        {execution.selectModel && threadProviderId && (!cloudShortcutModels || cloudShortcutModels.length > 0) && (
          <button onClick={() => execution.selectModel?.({ providerId: threadProviderId, model: cloudShortcutModels?.[0] ?? "gpt-6-astra" })}>Pick model shortcut</button>
        )}
        <div data-testid="provider-switch-disabled-reason">
          {execution.providerSwitchDisabledReason ?? ""}
        </div>
        <div data-testid="model-switch-disabled-reason">
          {execution.modelSwitchDisabledReason ?? ""}
        </div>
        {execution.onSelectModel ? (
          <>
            <button
              type="button"
              onClick={() =>
                execution.onSelectModel?.({
                  providerId: "claude-code",
                  model: "claude-opus-5",
                  previewReasoningLevel: "medium",
                })
              }
            >
              Switch harness
            </button>
            <button
              type="button"
              onClick={() =>
                execution.onSelectModel?.({
                  providerId: "claude-code",
                  model: "claude-opus-5",
                  reasoningLevel: "high",
                })
              }
            >
              Switch harness explicit effort
            </button>
            <button
              type="button"
              onClick={() =>
                execution.onSelectModel?.({
                  providerId: "claude-code",
                  model: "claude-opus-5",
                  reasoningLevel: null,
                })
              }
            >
              Switch harness reset effort
            </button>
          </>
        ) : null}
      </div>
      );
    },
  };
});

vi.mock("@/components/promptbox/ThreadEnvironmentSummary", () => ({
  ThreadEnvironmentSummary: ({ projectName, environmentLabel, environmentCheckout }: { projectName?: string; environmentLabel?: string; environmentCheckout?: { label: string } }) => (
    <div data-testid="thread-environment-summary">{projectName} · {environmentLabel} · {environmentCheckout?.label}</div>
  ),
}));

vi.mock(
  "@/components/promptbox/banner/QueuedMessagesList",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/components/promptbox/banner/QueuedMessagesList")
    >()),
    QueuedMessagesList: ({
      inlineEditor,
      queuedMessages,
      onEdit,
      onSend,
      sendAction,
      sendDisabled,
    }: {
      inlineEditor?: { content: ReactNode; onDismiss: () => void };
      queuedMessages: readonly ThreadQueuedMessage[];
      onEdit: (request: {
        queuedMessageId: string;
        queuedMessageIndex: number;
      }) => void;
      onSend: (queuedMessageId: string) => void;
      sendAction: "send-now" | "steer-when-ready";
      sendDisabled: boolean;
    }) => (
      <div
        data-testid="queued-message-list"
        data-send-action={sendAction}
        data-send-disabled={sendDisabled ? "" : undefined}
      >
        <div data-testid="queued-message-count">{queuedMessages.length}</div>
        {queuedMessages.map((message, index) => (
          <div key={message.id}>
            <button type="button" onClick={() => onSend(message.id)}>
              {sendAction === "steer-when-ready"
                ? `Steer queued message ${index + 1} when ready`
                : `Send queued message ${index + 1} now`}
            </button>
            <button
              type="button"
              onClick={() =>
                onEdit({
                  queuedMessageId: message.id,
                  queuedMessageIndex: index,
                })
              }
            >
              Edit queued message {index + 1}
            </button>
          </div>
        ))}
        {inlineEditor ? (
          <div data-testid="inline-queued-message-editor">
            {inlineEditor.content}
            <button type="button" onClick={inlineEditor.onDismiss}>
              Cancel queued edit
            </button>
          </div>
        ) : null}
      </div>
    ),
  }),
);

vi.mock("@/components/promptbox/banner/ThreadBackgroundCommandsCard", () => ({
  ThreadBackgroundCommandsCard: () => null,
}));

vi.mock("@/components/promptbox/banner/ThreadGoalCard", () => ({
  ThreadGoalCard: ({
    goal,
    onClearGoal,
  }: {
    goal: ThreadTimelineGoal | null;
    onClearGoal?: () => void;
  }) =>
    goal ? (
      <div data-testid="composer-stack-item">
        Goal banner
        {onClearGoal ? (
          <button
            type="button"
            aria-label="Clear active Goal"
            onClick={onClearGoal}
          />
        ) : null}
      </div>
    ) : null,
}));

vi.mock("@/components/promptbox/banner/ThreadPromptContextBanner", () => ({
  ThreadPromptContextBanner: () => null,
}));

vi.mock("@/components/promptbox/banner/ThreadPromptModeCard", () => ({
  ThreadPromptModeCard: ({
    activePromptMode,
    onExitPlanMode,
  }: {
    activePromptMode: ThreadTimelineActivePromptMode | null;
    onExitPlanMode?: () => void;
  }) =>
    activePromptMode ? (
      <div data-testid="composer-stack-item">
        Plan banner
        {onExitPlanMode ? (
          <button
            type="button"
            aria-label="Exit plan mode"
            onClick={onExitPlanMode}
          />
        ) : null}
      </div>
    ) : null,
}));

vi.mock("@/components/promptbox/banner/ThreadTodoCard", () => ({
  ThreadTodoCard: () => null,
}));

vi.mock("@/components/promptbox/banner/ThreadWorkflowCard", () => ({
  ThreadWorkflowCard: ({
    workflow,
    isExpanded,
    onToggle,
  }: {
    workflow: TimelineWorkflowWorkRow;
    isExpanded: boolean;
    onToggle: () => void;
  }) => (
    <button
      type="button"
      data-testid="workflow-card"
      data-expanded={isExpanded}
      onClick={onToggle}
    >
      {workflow.workflowName}
    </button>
  ),
}));

vi.mock(
  "@/components/thread/pending-interactions/ThreadPendingInteractionBanner",
  () => ({
    ThreadPendingInteractionBanner: () => (
      <div data-testid="composer-stack-item">Pending interaction</div>
    ),
  }),
);

vi.mock("@/components/plugin/PluginPendingInteractionComposer", () => ({
  PluginPendingInteractionComposer: () => (
    <div data-testid="composer-stack-item">Plugin pending interaction</div>
  ),
}));

vi.mock("@/components/ui/app-toast", () => ({
  appToast: { error: mocks.toastError },
}));

vi.mock("@/hooks/useCommandSuggestions", () => ({
  useCommandSuggestions: ({
    providerId,
    commandScope,
  }: {
    providerId: string;
    commandScope: string;
  }) => ({
    catalog: [{ name: `${providerId}:${commandScope}` }],
    isError: false,
    isLoading: false,
    suggestions: [{ name: `${providerId}:${commandScope}` }],
    trigger: null,
  }),
}));

vi.mock("@/hooks/usePromptDraftStorage", () => ({
  flushPromptDraftNotifies: () => false,
  hasPendingPromptDraftNotifies: () => false,
  holdPendingPromptMessage: () => () => undefined,
  usePromptDraftStorage: () => mocks.promptDraft,
  useFailedPromptMessages: () => ({ message: null, count: 0, restore: vi.fn(), dismiss: vi.fn() }),
}));

vi.mock("@/hooks/usePromptMentions", () => ({
  usePromptMentions: () => ({
    isError: false,
    isLoading: false,
    setQuery: vi.fn(),
    suggestions: [],
  }),
}));

vi.mock("@/hooks/useThreadCreationOptions", async () => {
  const { useState } = await import("react");
  return {
    useThreadCreationOptions: (options: {
      initialProviderId: string;
      initialPermissionMode?: PermissionMode;
    }) => {
      mocks.useThreadCreationOptions(options);
      const [selectedProviderId, setSelectedProviderId] = useState(
        options.initialProviderId,
      );
      const [explicitModel, setExplicitModel] = useState<string | null>(null);
      const isClaude = selectedProviderId === "claude-code";
      return {
        activeModel: null,
        executionInputSources: mocks.executionInputSources,
        executionOptionsRouting: { hostId: "host_1" },
        providers: [],
        hasMultipleProviders: true,
        isLoadingModels: false,
        modelLoadError: null,
        modelLoadFailed: false,
        modelCatalogIsVerified: true,
        modelOptions: [
          { value: "openai-codex/gpt-6-astra", label: "GPT-6 Astra" },
          { value: "gpt-6-astra", label: "GPT-6 Astra" },
        ],
        moreModelOptions: [
          { value: "anthropic/claude-opus-4-20250514", label: "Claude Opus 4" },
        ],
        permissionMode: options.initialPermissionMode ?? "auto",
        permissionModeOptions: [],
        providerOptions: [
          { value: "codex", label: "Codex" },
          { value: "claude-code", label: "Claude Code" },
        ],
        reasoningLevel: "medium",
        reasoningOptions: [],
        selectedModel: explicitModel ?? (isClaude ? "claude-opus-5" : "gpt-5"),
        selectedProviderComposerActions: [],
        selectedProviderDisplayName: isClaude ? "Claude Code" : "Codex",
        selectedProviderId,
        serviceTier: mocks.serviceTier,
        serviceTierSupportByProvider: {},
        setPermissionMode: vi.fn(),
        setReasoningLevel: vi.fn(),
        setProviderModelReasoning: ({
          providerId,
          model,
        }: {
          providerId: string;
          model: string;
        }) => {
          setSelectedProviderId(providerId);
          setExplicitModel(model);
        },
        setSelectedModel: setExplicitModel,
        setSelectedProviderId: (providerId: string) => {
          setSelectedProviderId(providerId);
          setExplicitModel(null);
        },
        setServiceTier: vi.fn(),
        supportsPermissionModeSelection: true,
        supportsServiceTier: mocks.supportsServiceTier,
      };
    },
  };
});

vi.mock("@/hooks/mutations/project-mutations", () => ({
  useUploadPromptAttachment: () => ({
    isPending: false,
    mutateAsync: mocks.uploadPromptAttachmentMutateAsync,
  }),
}));

vi.mock("@/hooks/useFreshThread", () => ({
  useFreshThread: () => ({ isPending: false, start: vi.fn() }),
}));

vi.mock("@/hooks/mutations/thread-runtime-mutations", () => ({
  useCompactThread: () => ({ isPending: false, mutate: vi.fn() }),
  useCancelThreadPlan: () => ({
    isPending: false,
    mutate: mocks.cancelThreadPlanMutate,
  }),
  useClearThreadGoal: () => ({
    isPending: false,
    mutate: mocks.clearThreadGoalMutate,
  }),
  useSetThreadGoalStatus: () => ({ isPending: false, mutate: vi.fn() }),
  useCreateThread: () => ({
    isPending: false,
    mutateAsync: mocks.createThreadMutateAsync,
  }),
  useCreateThreadQueuedMessage: () => ({
    isPending: false,
    mutateAsync: mocks.createQueuedMessageMutateAsync,
  }),
  useDeleteThreadQueuedMessage: () => ({
    isPending: false,
    mutateAsync: mocks.deleteQueuedMessageMutateAsync,
  }),
  useReorderThreadQueuedMessage: () => ({
    isPending: false,
    mutateAsync: mocks.reorderQueuedMessageMutateAsync,
  }),
  useSendThreadQueuedMessage: () => ({
    isPending: false,
    mutateAsync: mocks.sendQueuedMessageMutateAsync,
  }),
  useStopThread: () => ({
    isPending: false,
    mutate: mocks.stopThreadMutate,
    variables: null,
  }),
  useUpdateThreadQueuedMessage: () => ({
    isPending: false,
    mutateAsync: mocks.updateQueuedMessageMutateAsync,
  }),
}));

vi.mock("@/hooks/mutations/thread-state-mutations", () => ({
  useSaveThreadModel: () => ({ save: mocks.saveThreadModel, pendingModel: null }),
  useThreadSpeed: (_id: string, saved: unknown) => [saved, vi.fn()],
  useUpdateThread: () => ({ mutate: mocks.updateThreadMutate }),
  useUnarchiveThread: () => ({
    isPending: false,
    mutate: mocks.unarchiveThreadMutate,
    variables: null,
  }),
}));

vi.mock("@/hooks/queries/sidebar-navigation-query", () => ({
  useProjectDisplayName: () => "CEO",
  // The update card above the composer asks whether any thread is busy.
  useSidebarNavigationThreadSelection: () => ({
    data: undefined,
    isBootstrapPending: false,
  }),
}));

vi.mock("@/hooks/queries/thread-default-execution-options-query", () => ({
  useThreadDefaultExecutionOptions: (threadId: string, options: unknown) => {
    mocks.useThreadDefaultExecutionOptions(threadId, options);
    return {
      data: mocks.defaultExecutionOptions,
      isError: false,
    };
  },
}));

vi.mock("@/hooks/queries/thread-queries", () => ({
  getLatestPendingInteraction: (interactions: readonly PendingInteraction[]) =>
    interactions.at(-1) ?? null,
  useThread: () => ({ data: undefined }),
  useThreadPromptHistory: (threadId: string, options: unknown) => {
    mocks.useThreadPromptHistory(threadId, options);
    return { data: [] };
  },
  useThreadQueuedMessages: (threadId: string, options: unknown) => {
    mocks.useThreadQueuedMessages(threadId, options);
    return { data: mocks.queuedMessages };
  },
}));

function makeQueuedMessage(
  overrides: Partial<ThreadQueuedMessage> = {},
): ThreadQueuedMessage {
  return makeThreadQueuedMessageFixture({
    id: "qmsg_1",
    threadId: "thr_1",
    content: [{ type: "text", text: "Already queued", mentions: [] }],
    model: "gpt-5",
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  });
}

function makeThread(
  overrides: Partial<ThreadWithRuntime> = {},
): ThreadWithRuntime {
  return makeThreadWithRuntimeFixture({
    environmentId: null,
    id: "thr_1",
    projectId: "proj_1",
    ...overrides,
  });
}

const activePlan = {
  mode: "plan",
  providerId: "codex",
  prompt: "Plan the work",
} satisfies ThreadTimelineActivePromptMode;

const activeGoal = {
  sourceSeq: 1,
  updatedAt: 100,
  objective: "Finish the work",
  status: "active",
  tokenBudget: null,
  tokensUsed: 100,
  timeUsedSeconds: 10,
} satisfies ThreadTimelineGoal;

function makePendingInteraction(): PendingInteraction {
  return {
    id: "interaction-1",
    threadId: "thr_1",
    turnId: "turn-1",
    providerId: "codex",
    providerThreadId: "provider-thread-1",
    providerRequestId: "provider-request-1",
    origin: {
      kind: "provider",
      providerId: "codex",
      providerThreadId: "provider-thread-1",
      providerRequestId: "provider-request-1",
    },
    payload: {
      kind: "user_question",
      questions: [
        {
          id: "question-1",
          prompt: "Continue?",
          multiSelect: false,
          allowFreeText: true,
        },
      ],
    },
    resolution: null,
    status: "pending",
    statusReason: null,
    createdAt: 1,
    resolvedAt: null,
  };
}

function makePluginPendingInteraction(): PendingInteraction {
  return {
    id: "plugin-interaction-1",
    threadId: "thr_1",
    turnId: null,
    origin: {
      kind: "plugin",
      pluginId: "example-plugin",
      rendererId: "example-form",
    },
    payload: {
      kind: "plugin",
      title: "Plugin input",
      data: null,
    },
    resolution: null,
    status: "pending",
    statusReason: null,
    createdAt: 1,
    resolvedAt: null,
  };
}

interface RenderPromptAreaOptions {
  activePromptMode?: ThreadTimelineActivePromptMode | null;
  activeWorkflows?: TimelineWorkflowWorkRow[];
  goal?: ThreadTimelineGoal | null;
  modelFallback?: ThreadTimelineModelFallback | null;
  pendingInteractions?: readonly PendingInteraction[];
  childPendingInteractions?: readonly ChildThreadPendingAttention[];
  pendingInteractionsInitialLoading?: boolean;
  queuedMessageCount?: number;
  sentMessageEdit?: ThreadDetailSentMessageEdit;
  thread?: ThreadWithRuntime;
}

let testQueryClient: QueryClient;

function buildPromptAreaElement({
  activePromptMode = null,
  activeWorkflows = [],
  goal = null,
  modelFallback = null,
  pendingInteractions = [],
  childPendingInteractions = [],
  pendingInteractionsInitialLoading = false,
  queuedMessageCount = 0,
  sentMessageEdit,
  thread = makeThread(),
}: RenderPromptAreaOptions = {}) {
  return (
    <QueryClientProvider client={testQueryClient}>
      <ThreadDetailPromptArea
        activeBackgroundAgentCount={0}
        activeBackgroundCommands={[]}
        activePromptMode={activePromptMode}
        activeWorkflows={activeWorkflows}
        canUseGitUi={false}
        childPendingInteractions={childPendingInteractions}
        composerFocusRequestNonce={0}
        contextBannerMergeBase={null}
        environmentGoneStatus={null}
        goal={goal}
        modelFallback={modelFallback}
        isEnvironmentActionPending={false}
        onChangedFileClick={vi.fn()}
        pendingInteractions={pendingInteractions}
        pendingInteractionsInitialLoading={pendingInteractionsInitialLoading}
        queuedMessageCount={queuedMessageCount}
        pendingTodos={null}
        projectId="proj_1"
        pullRequest={null}
        pullRequestMergeMethod="squash"
        resolveMentionLink={() => null}
        sendMessage={{
          isPending: false,
          mutateAsync: mocks.sendMessageMutateAsync,
        }}
        sentMessageEdit={sentMessageEdit}
        steerActiveThreadOnEnter={false}
        thread={thread}
        workspaceChangedFilesSection={null}
        workspaceStatusPending={false}
      />
    </QueryClientProvider>
  );
}

function renderPromptArea(options: RenderPromptAreaOptions = {}) {
  return render(buildPromptAreaElement(options));
}

beforeEach(() => {
  testQueryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  mocks.defaultExecutionOptions = null;
  mocks.executionInputSources = {};
  mocks.pluginComposerHost = null;
  mocks.promptDraft.text = "";
  mocks.promptDraft.mentions = [];
  mocks.promptDraft.attachments = [];
  mocks.promptDraft.contexts = undefined;
  mocks.promptDraft.getCurrent.mockImplementation(() => ({
    attachments: mocks.promptDraft.attachments,
    ...(mocks.promptDraft.contexts ? { contexts: mocks.promptDraft.contexts } : {}),
    mentions: mocks.promptDraft.mentions,
    text: mocks.promptDraft.text,
  }));
  mocks.promptDraft.setDraft.mockImplementation(
    (draft: {
      attachments: PromptDraftAttachment[];
      mentions: PromptTextMention[];
      text: string;
    }) => {
      mocks.promptDraft.attachments = draft.attachments;
      mocks.promptDraft.mentions = draft.mentions;
      mocks.promptDraft.text = draft.text;
    },
  );
  mocks.queuedMessages = [];
  mocks.serviceTier = undefined;
  mocks.supportsServiceTier = false;
  mocks.updateQueuedMessageMutateAsync.mockResolvedValue(undefined);
  mocks.useThreadCreationOptions.mockClear();
  mocks.useThreadDefaultExecutionOptions.mockClear();
  mocks.useThreadPromptHistory.mockClear();
  mocks.useThreadQueuedMessages.mockClear();
});

afterEach(() => {
  cleanup();
  document
    .querySelectorAll("[data-sent-message-editor-test-host]")
    .forEach((element) => element.remove());
  resetPluginSlotStoreForTest();
  vi.clearAllMocks();
});

describe("environment follow-up summary", () => {
  it("renders for a thread with an environment even when it has no environment label", () => {
    renderPromptArea({ thread: makeThread({ environmentId: "env_1" }) });

    expect(screen.getByTestId("thread-environment-summary")).toBeTruthy();
  });

  it.each([
    [{ path: "/code/CEO", branch: "cloud-feature", head: "abc1234" }, "cloud-feature"],
    [{ path: "/code/CEO", branch: "cloud-feature", head: null }, "cloud-feature (empty)"],
    [{ path: "/code/CEO", branch: null, head: "abc123456789" }, "detached abc1234"],
    [undefined, ""],
  ])("shows the cloud project, checkout and branch without a local environment", (workspace, branchLabel) => {
    const queryKey = ["cloudroom-thread-workspace", "thr_1"];
    testQueryClient.setQueryDefaults(queryKey, { staleTime: Infinity });
    if (workspace) testQueryClient.setQueryData(queryKey, workspace);
    renderPromptArea({ thread: makeThread({ executionTarget: "cloud", environmentId: null }) });

    expect(screen.getByTestId("thread-environment-summary").textContent).toBe(
      `CEO · Cloud · ${branchLabel}`,
    );
  });

  it("shows no environment row for an errored thread with no environment", () => {
    renderPromptArea({
      thread: makeThread({ environmentId: null, status: "error" }),
    });

    expect(screen.queryByTestId("thread-environment-summary")).toBeNull();
  });
});

describe("ThreadDetailPromptArea", () => {
  it("keeps the composer usable while a new cloud thread starts, so follow-ups can be queued", () => {
    const queryKey = ["cloudroom-thread", "thr_1"];
    testQueryClient.setQueryDefaults(queryKey, { staleTime: Infinity });
    testQueryClient.setQueryData(queryKey, { sessionId: null, starting: true, paused: false, model: "gpt-6-astra", reasoning: "medium", error: null, pendingDelivery: 1 });
    renderPromptArea({ thread: makeThread({ executionTarget: "cloud", status: "pending" }) });
    expect(screen.getByTestId("submit-mode").textContent).not.toBe(":");
  });

  it("shows the reconnect notice only after 15 s, clears it at once, and keeps genuine errors visible", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const queryKey = ["cloudroom-thread", "thr_1"];
      testQueryClient.setQueryDefaults(queryKey, { staleTime: Infinity });
      const status = { sessionId: "cloud-session", paused: false, model: "gpt-6-astra", reasoning: "medium", error: null, pendingDelivery: 0, reconnecting: true };
      const advance = (ms: number, data?: object) => act(async () => { if (data) testQueryClient.setQueryData(queryKey, data); vi.advanceTimersByTime(ms); });
      testQueryClient.setQueryData(queryKey, status);
      renderPromptArea({ thread: makeThread({ executionTarget: "cloud", status: "idle" }) });
      // A sandbox going to sleep reconnects within seconds, so no pill flashes.
      await advance(14_000);
      expect(screen.queryByText("Reconnecting…")).toBeNull();
      await advance(1_000);
      expect(screen.getByRole("status").textContent).toBe("Reconnecting…");
      expect(screen.queryByRole("alert")).toBeNull();
      await advance(0, { ...status, reconnecting: false });
      expect(screen.queryByText("Reconnecting…")).toBeNull();
      await advance(0, { ...status, error: "Cloudroom authentication failed" });
      expect(screen.getByRole("alert").textContent).toBe("Cloudroom authentication failed");
      expect(screen.queryByText("Reconnecting…")).toBeNull();
      expect(mocks.sendMessageMutateAsync).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("suppresses CloudRestoreNotice during a network reconnect blip and on stale cached data", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const queryKey = ["cloudroom-thread", "thr_1"];
      testQueryClient.setQueryDefaults(queryKey, { staleTime: Infinity });
      testQueryClient.setQueryData(queryKey, {
        sessionId: "cloud-session",
        paused: false,
        awake: false,
        model: "gpt-6-astra",
        reasoning: "medium",
        error: null,
        pendingDelivery: 1,
        reconnecting: true,
        restore: null,
      });
      const { unmount } = renderPromptArea({ thread: makeThread({ executionTarget: "cloud", status: "active" }) });
      // During seconds 3-15 of a reconnect blip, neither Load files nor Reconnecting should show.
      await act(async () => { vi.advanceTimersByTime(5_000); });
      expect(screen.queryByLabelText("Workspace restore progress")).toBeNull();
      unmount();

      // Stale cached restore from an earlier visit must not flash before a fresh poll returns.
      testQueryClient.setQueryDefaults(queryKey, { staleTime: 0, enabled: false });
      testQueryClient.setQueryData(queryKey, {
        sessionId: "cloud-session",
        paused: false,
        awake: false,
        model: "gpt-6-astra",
        reasoning: "medium",
        error: null,
        pendingDelivery: 1,
        reconnecting: false,
        restore: { state: "running", doneMb: 50, totalMb: 100, pct: 50 },
      });
      renderPromptArea({ thread: makeThread({ executionTarget: "cloud", status: "active" }) });
      expect(screen.queryByLabelText("Workspace restore progress")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["pi", "openai-codex/gpt-6-astra", "GPT-6 Astra"],
    ["codex", "openai-codex/gpt-6-astra", "GPT-6 Astra"],
    ["codex", "gpt-6-astra", "GPT-6 Astra"],
    ["pi", "anthropic/claude-opus-4-20250514", "Claude Opus 4"],
    ["claude-code", "anthropic/claude-opus-4-20250514", "Claude Opus 4"],
  ])(
    "keeps the %s agent and model label for %s in a cloud follow-up",
    (providerId, model, label) => {
      const queryKey = ["cloudroom-thread", "thr_1"];
      testQueryClient.setQueryDefaults(queryKey, { staleTime: Infinity });
      testQueryClient.setQueryData(queryKey, {
        sessionId: "cloud-session",
        paused: false,
        failedStart: false,
        model,
        reasoning: "medium",
        error: null,
        pendingDelivery: 0,
      });

      testQueryClient.setQueryData(["cloudroom-connection"], { harnesses: [{
        id: providerId, idle_set_model: providerId === "claude-code", models: [{ model: "claude-fable-5-2" }],
      }] });
      renderPromptArea({
        thread: makeThread({ executionTarget: "cloud", providerId }),
      });

      expect(screen.getByTestId("selected-provider").textContent).toBe(
        providerId,
      );
      expect(screen.getByTestId("selected-model").textContent).toBe(model);
      expect(screen.getByTestId("selected-model-label").textContent).toBe(label);
      if (providerId === "claude-code") {
        fireEvent.click(screen.getByText("Pick model shortcut"));
        expect(mocks.saveThreadModel).toHaveBeenCalledWith("claude-fable-5-2", "claude-code");
      } else {
        expect(screen.queryByText("Pick model shortcut")).toBeNull();
      }
    },
  );

  it("preserves plugin submission data through a follow-up composer", async () => {
    mocks.defaultExecutionOptions = {
      model: "gpt-5",
      permissionMode: "auto",
      reasoningLevel: "medium",
      serviceTier: "default",
      source: "client/turn/requested",
    };
    mocks.promptDraft.text = "Keep this follow-up queued";
    renderPromptArea();
    fireEvent.click(
      screen.getByRole("button", { name: "Capture plugin host" }),
    );
    const pluginSubmission = {
      pluginId: "drafts",
      data: { kind: "draft" } as const,
    };

    await act(async () => {
      await mocks.pluginComposerHost?.submit?.(
        { experimental_data: pluginSubmission.data },
        pluginSubmission,
      );
    });

    expect(mocks.sendMessageMutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        executionInputSources: {},
        id: "thr_1",
        pluginSubmission,
      }),
    );
  });

  it("shows queued work while its message details are loading", () => {
    mocks.queuedMessages = undefined;

    renderPromptArea({ queuedMessageCount: 1 });

    expect(screen.getByRole("status").textContent).toContain(
      "Loading queued message details",
    );
    expect(
      screen.getByLabelText("Queued messages").contains(screen.getByRole("status")),
    ).toBe(true);
    expect(screen.queryByText("Queue")).toBeNull();
  });

  it.each(["checking", "uploading", "error"] as const)(
    "keeps the composer and its draft while Teleport to Cloud is %s, with sending held (#2575)",
    (phase) => {
      mocks.promptDraft.text = "half typed prompt";
      renderPromptArea({
        thread: makeThread({
          teleport: { id: "tp_1", owner: "thr_1", phase, completed: 0, total: 1 },
        }),
      });

      const composer = screen.getByLabelText("Composer message") as HTMLInputElement;
      expect(composer.value).toBe("half typed prompt");
      expect(composer.dataset.busy).toBe("true");
      expect(screen.getByTestId("execution-read-only").textContent).toBe(
        "true",
      );
      expect(screen.getByTestId("permission-read-only").textContent).toBe(
        "true",
      );
    },
  );

  it("keeps sent-message edit submission out of the normal send path", () => {
    mocks.defaultExecutionOptions = {
      model: "gpt-5",
      permissionMode: "auto",
      reasoningLevel: "medium",
      serviceTier: "default",
      source: "client/turn/requested",
    };
    mocks.promptDraft.text = "Untouched follow-up draft";
    const onSubmit = vi.fn();
    const onCancel = vi.fn();
    const updateDraft = vi.fn();
    const hostElement = document.createElement("div");
    hostElement.dataset.sentMessageEditorTestHost = "";
    document.body.append(hostElement);

    renderPromptArea({
      sentMessageEdit: {
        draft: {
          text: "Edited request",
          mentions: [],
          attachments: [],
        },
        hostElement,
        isSubmitting: false,
        operationId: "edit-operation-1",
        onCancel,
        onSubmit,
        updateDraft,
      },
    });

    const inlineEditor = within(hostElement);
    const editingLabel = inlineEditor.getByText("Editing message");
    const editingFrame = editingLabel.closest(
      '[data-inline-message-editor-frame="cap"]',
    );
    expect(editingFrame).not.toBeNull();
    expect(inlineEditor.getByTestId("submit-title").textContent).toBe(
      "Submit edit (Enter)",
    );
    expect(
      inlineEditor.getByTestId("plugin-customizations-suppressed").textContent,
    ).toBe("true");
    expect(
      (
        inlineEditor.getByRole("textbox", {
          name: "Composer message",
        }) as HTMLInputElement
      ).value,
    ).toBe("Edited request");
    const bottomComposer = screen
      .getAllByTestId("follow-up-prompt-box")
      .find((element) => !hostElement.contains(element));
    expect(bottomComposer).toBeDefined();
    expect(
      (
        within(bottomComposer!).getByRole("textbox", {
          name: "Composer message",
        }) as HTMLInputElement
      ).value,
    ).toBe("Untouched follow-up draft");
    fireEvent.click(
      inlineEditor.getByRole("button", {
        name: "Simulate plugin replacement",
      }),
    );
    expect(updateDraft).toHaveBeenCalledTimes(1);
    expect(mocks.promptDraft.setDraft).not.toHaveBeenCalled();

    fireEvent.click(
      inlineEditor.getByRole("button", { name: "Submit composer" }),
    );

    expect(onSubmit).toHaveBeenCalledWith({
      execution: {
        model: "gpt-5",
        permissionMode: "auto",
        reasoningLevel: "medium",
        serviceTier: "default",
        supportsServiceTier: false,
        executionInputSources: {},
      },
      input: [{ type: "text", text: "Edited request", mentions: [] }],
    });
    expect(mocks.promptDraft.clearIfCurrentMatches).not.toHaveBeenCalled();
    expect(mocks.createQueuedMessageMutateAsync).not.toHaveBeenCalled();

    fireEvent.click(
      inlineEditor.getByRole("button", {
        name: "Stop editing sent message",
      }),
    );
    expect(onCancel).toHaveBeenCalledTimes(1);

    expect(
      within(bottomComposer!).queryByRole("button", {
        name: "Escape composer",
      }),
    ).toBeNull();
    fireEvent.click(
      inlineEditor.getByRole("button", { name: "Escape composer" }),
    );
    expect(onCancel).toHaveBeenCalledTimes(2);
  });

  it.each(["local", "cloud"] as const)("edits %s reasoning without unlocking the model or leaking the choice to another draft", (executionTarget) => {
    mocks.defaultExecutionOptions = {
      model: "gpt-5", permissionMode: "auto", reasoningLevel: "medium",
      serviceTier: "default", source: "client/turn/requested",
    };
    const thread = makeThread({ executionTarget });
    if (executionTarget === "cloud") {
      const key = ["cloudroom-thread", thread.id];
      testQueryClient.setQueryDefaults(key, { staleTime: Infinity });
      testQueryClient.setQueryData(key, {
        sessionId: "cloud-session", paused: false, failedStart: false,
        model: "gpt-6-astra", reasoning: "medium", error: null, pendingDelivery: 0,
      });
    }
    const hostElement = document.createElement("div");
    hostElement.dataset.sentMessageEditorTestHost = "";
    document.body.append(hostElement);
    const edit: ThreadDetailSentMessageEdit = {
      draft: { text: "Edited request", mentions: [], attachments: [] },
      hostElement, isSubmitting: false, operationId: "reasoning-edit-1",
      onCancel: vi.fn(), onSubmit: vi.fn(), updateDraft: vi.fn(),
    };
    const { rerender } = renderPromptArea({ thread, sentMessageEdit: edit });
    const editor = within(hostElement);
    const bottomComposer = screen.getAllByTestId("follow-up-prompt-box").find((element) => !hostElement.contains(element))!;
    expect(editor.getByTestId("model-selection-locked").textContent).toBe("true");
    expect(editor.getByTestId("permission-read-only").textContent).toBe("true");
    fireEvent.click(editor.getByRole("button", { name: "Select low reasoning" }));
    expect(editor.getByTestId("selected-reasoning").textContent).toBe("low");
    expect(within(bottomComposer).getByTestId("selected-reasoning").textContent).toBe("medium");
    fireEvent.click(editor.getByRole("button", { name: "Submit composer" }));
    expect(edit.onSubmit).toHaveBeenCalledWith({
      execution: expect.objectContaining({
        model: executionTarget === "cloud" ? "gpt-6-astra" : "gpt-5",
        permissionMode: executionTarget === "cloud" ? "full" : "auto",
        reasoningLevel: "low", executionInputSources: { reasoningLevel: "explicit" },
      }),
      input: [{ type: "text", text: "Edited request", mentions: [] }],
    });
    expect(mocks.sendMessageMutateAsync).not.toHaveBeenCalled();
    rerender(buildPromptAreaElement({ thread }));
    rerender(buildPromptAreaElement({ thread, sentMessageEdit: { ...edit, operationId: "reasoning-edit-2" } }));
    expect(editor.getByTestId("selected-reasoning").textContent).toBe("medium");
  });

  it("blocks a staged sent-message edit when the thread becomes ineligible", () => {
    mocks.defaultExecutionOptions = {
      model: "gpt-5",
      permissionMode: "auto",
      reasoningLevel: "medium",
      serviceTier: "default",
      source: "client/turn/requested",
    };
    mocks.queuedMessages = [makeQueuedMessage()];
    const hostElement = document.createElement("div");
    hostElement.dataset.sentMessageEditorTestHost = "";
    document.body.append(hostElement);
    const onSubmit = vi.fn();

    renderPromptArea({
      sentMessageEdit: {
        draft: { text: "Edited request", mentions: [], attachments: [] },
        hostElement,
        isSubmitting: false,
        operationId: "edit-operation-1",
        onCancel: vi.fn(),
        onSubmit,
        updateDraft: vi.fn(),
      },
    });

    const inlineEditor = within(hostElement);
    expect(inlineEditor.getByTestId("submit-mode").textContent).toBe(
      "blocked:unavailable",
    );
    fireEvent.click(
      inlineEditor.getByRole("button", { name: "Submit composer" }),
    );
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("keeps the queued drawer adjacent to the bottom composer", () => {
    mocks.queuedMessages = [makeQueuedMessage()];

    renderPromptArea();

    const stack = screen.getByTestId("prompt-stack");
    const queue = screen.getByTestId("queued-message-list");
    const composer = screen.getByTestId("composer-boundary");
    expect(stack.lastElementChild).toBe(queue);
    expect(stack.nextElementSibling).toBe(composer);
  });

  it("hard-queues a Cloud follow-up with the Cloud model and settings, not this Mac's", async () => {
    mocks.defaultExecutionOptions = {
      model: "gpt-5", permissionMode: "auto", reasoningLevel: "medium",
      serviceTier: "default", source: "client/turn/requested",
    };
    mocks.promptDraft.text = "After the children finish";
    const thread = makeThread({ executionTarget: "cloud", status: "idle" });
    const key = ["cloudroom-thread", thread.id];
    testQueryClient.setQueryDefaults(key, { staleTime: Infinity });
    testQueryClient.setQueryData(key, {
      sessionId: "cloud-session", paused: false, failedStart: false,
      model: "gpt-6-astra", reasoning: "high", error: null, pendingDelivery: 0,
    });
    renderPromptArea({ thread });

    fireEvent.click(screen.getByRole("button", { name: "Hard queue" }));

    await waitFor(() => {
      expect(mocks.createQueuedMessageMutateAsync).toHaveBeenCalledWith(expect.objectContaining({
        id: thread.id, model: "gpt-6-astra", reasoningLevel: "high", permissionMode: "full", hardQueue: true,
      }));
    });
  });

  it("sends the next queued message with the modifier shortcut after a stopped thread becomes idle", async () => {
    mocks.queuedMessages = [makeQueuedMessage()];

    renderPromptArea({
      thread: makeThread({
        runtime: {
          displayStatus: "idle",
          hostReconnectGraceExpiresAt: null,
        },
        status: "idle",
      }),
    });

    expect(screen.getByTestId("submit-mode").textContent).toBe("ready:");
    fireEvent.click(screen.getByRole("button", { name: "Modifier submit" }));

    await waitFor(() => {
      expect(mocks.sendQueuedMessageMutateAsync).toHaveBeenCalledWith({
        id: "thr_1",
        mode: "steer",
        queuedMessageId: "qmsg_1",
      });
    });
  });

  it("steers a queued row once a provisioning thread is ready", async () => {
    mocks.queuedMessages = [
      makeQueuedMessage({ waitingOn: { kind: "provisioning" } }),
    ];

    renderPromptArea({
      thread: makeThread({
        runtime: {
          displayStatus: "provisioning",
          hostReconnectGraceExpiresAt: null,
        },
        status: "starting",
      }),
    });

    const queue = screen.getByTestId("queued-message-list");
    expect(queue.dataset.sendAction).toBe("steer-when-ready");
    expect(queue.dataset.sendDisabled).toBeUndefined();
    fireEvent.click(
      screen.getByRole("button", {
        name: "Steer queued message 1 when ready",
      }),
    );

    await waitFor(() => {
      expect(mocks.sendQueuedMessageMutateAsync).toHaveBeenCalledWith({
        id: "thr_1",
        mode: "steer",
        queuedMessageId: "qmsg_1",
      });
    });
  });

  it("uses the real thread cache keys immediately", () => {
    mocks.queuedMessages = [makeQueuedMessage()];

    renderPromptArea();

    expect(mocks.useThreadDefaultExecutionOptions).toHaveBeenCalledWith(
      "thr_1",
      expect.objectContaining({ enabled: true }),
    );
    expect(mocks.useThreadPromptHistory).toHaveBeenCalledWith(
      "thr_1",
      expect.objectContaining({ enabled: true }),
    );
    expect(mocks.useThreadQueuedMessages).toHaveBeenCalledWith(
      "thr_1",
      expect.objectContaining({ enabled: true }),
    );
    expect(mocks.useThreadCreationOptions).toHaveBeenCalledWith(
      expect.objectContaining({
        enabled: true,
        environmentId: undefined,
        scope: "component-local",
      }),
    );
    expect(screen.getByTestId("queued-message-count").textContent).toBe("1");
  });

  it("binds the normal plugin composer host to the rendered pane thread", () => {
    renderPromptArea({ thread: makeThread({ id: "thr_nonfocused" }) });

    expect(screen.getByTestId("plugin-composer-scope").textContent).toBe(
      "thread:thr_nonfocused",
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Simulate plugin replacement" }),
    );
    expect(mocks.promptDraft.setDraft).toHaveBeenCalledWith(
      expect.objectContaining({ text: "Plugin-enhanced queued message" }),
    );
  });

  it("updates an inline-edited queue item without touching the bottom draft", async () => {
    mocks.defaultExecutionOptions = {
      model: "gpt-5",
      permissionMode: "auto",
      reasoningLevel: "medium",
      serviceTier: "default",
      source: "client/turn/requested",
    };
    mocks.promptDraft.text = "Keep this bottom draft";
    mocks.queuedMessages = [makeQueuedMessage()];

    renderPromptArea();
    expect(screen.getByTestId("composer-location").textContent).toBe("bottom");
    fireEvent.click(
      screen.getByRole("button", { name: "Edit queued message 1" }),
    );

    const inlineEditor = within(
      screen.getByTestId("inline-queued-message-editor"),
    );
    expect(screen.getByTestId("queued-message-count").textContent).toBe("1");
    expect(
      (
        inlineEditor.getByRole("textbox", {
          name: "Composer message",
        }) as HTMLTextAreaElement
      ).value,
    ).toBe("Already queued");
    const bottomComposer = screen
      .getAllByRole("textbox", { name: "Composer message" })
      .find(
        (element) =>
          element.closest('[data-testid="inline-queued-message-editor"]') ===
          null,
      ) as HTMLInputElement;
    expect(bottomComposer.value).toBe("Keep this bottom draft");
    fireEvent.change(bottomComposer, {
      target: { value: "Still-usable bottom draft" },
    });
    expect(mocks.promptDraft.setTextAndMentions).toHaveBeenCalledWith(
      "Still-usable bottom draft",
      [],
    );
    fireEvent.change(
      inlineEditor.getByRole("textbox", { name: "Composer message" }),
      { target: { value: "Edited queued message" } },
    );
    fireEvent.click(
      inlineEditor.getByRole("button", { name: "Submit composer" }),
    );

    await waitFor(() => {
      expect(mocks.updateQueuedMessageMutateAsync).toHaveBeenCalledWith({
        expectedUpdatedAt: 1,
        id: "thr_1",
        input: [{ type: "text", text: "Edited queued message", mentions: [] }],
        queuedMessageId: "qmsg_1",
      });
    });
    expect(mocks.deleteQueuedMessageMutateAsync).not.toHaveBeenCalled();
    expect(mocks.promptDraft.setDraft).not.toHaveBeenCalled();
    expect(mocks.promptDraft.text).toBe("Keep this bottom draft");
    await waitFor(() => {
      expect(
        (
          screen.getByRole("textbox", {
            name: "Composer message",
          }) as HTMLTextAreaElement
        ).value,
      ).toBe("Keep this bottom draft");
    });
    expect(screen.getByTestId("composer-location").textContent).toBe("bottom");
  });

  it("exposes the inline queued draft to plugins without dropping attachments", async () => {
    mocks.queuedMessages = [
      makeQueuedMessage({
        content: [
          { type: "text", text: "Already queued", mentions: [] },
          {
            type: "localFile",
            path: "uploads/queued-spec.md",
            name: "queued-spec.md",
            sizeBytes: 42,
          },
        ],
      }),
    ];

    renderPromptArea();
    fireEvent.click(
      screen.getByRole("button", { name: "Edit queued message 1" }),
    );
    const inlineEditor = within(
      screen.getByTestId("inline-queued-message-editor"),
    );

    expect(inlineEditor.getByTestId("plugin-composer-scope").textContent).toBe(
      "queued-message:qmsg_1",
    );
    expect(inlineEditor.getByTestId("attachment-count").textContent).toBe("1");

    fireEvent.click(
      inlineEditor.getByRole("button", {
        name: "Simulate plugin replacement",
      }),
    );
    expect(
      (
        inlineEditor.getByRole("textbox", {
          name: "Composer message",
        }) as HTMLInputElement
      ).value,
    ).toBe("Plugin-enhanced queued message");
    expect(inlineEditor.getByTestId("attachment-count").textContent).toBe("1");

    fireEvent.click(
      inlineEditor.getByRole("button", { name: "Submit composer" }),
    );
    await waitFor(() => {
      expect(mocks.updateQueuedMessageMutateAsync).toHaveBeenCalledWith({
        expectedUpdatedAt: 1,
        id: "thr_1",
        input: [
          {
            mentions: [],
            text: "Plugin-enhanced queued message",
            type: "text",
          },
          {
            name: "queued-spec.md",
            path: "uploads/queued-spec.md",
            sizeBytes: 42,
            type: "localFile",
          },
        ],
        queuedMessageId: "qmsg_1",
      });
    });
  });

  it("keeps back-to-back plugin updates in the active queued draft", () => {
    mocks.queuedMessages = [makeQueuedMessage()];

    renderPromptArea();
    fireEvent.click(
      screen.getByRole("button", { name: "Edit queued message 1" }),
    );
    const inlineEditor = within(
      screen.getByTestId("inline-queued-message-editor"),
    );
    fireEvent.click(
      inlineEditor.getByRole("button", {
        name: "Simulate chained plugin updates",
      }),
    );

    expect(
      (
        inlineEditor.getByRole("textbox", {
          name: "Composer message",
        }) as HTMLInputElement
      ).value,
    ).toBe("First plugin update + second plugin update");
  });

  it("renders text effects only for the active queued edit session", () => {
    mocks.queuedMessages = [
      makeQueuedMessage({ id: "qmsg_1" }),
      makeQueuedMessage({ id: "qmsg_2" }),
    ];

    renderPromptArea();
    fireEvent.click(
      screen.getByRole("button", { name: "Edit queued message 1" }),
    );
    let inlineEditor = within(
      screen.getByTestId("inline-queued-message-editor"),
    );
    fireEvent.click(
      inlineEditor.getByRole("button", { name: "Capture plugin host" }),
    );
    const firstHost = mocks.pluginComposerHost!;
    act(() => {
      setComposerTextEffect(firstHost.textEffectKey, "composer-effect-test", {
        className: "queued-test-effect",
      });
    });
    expect(inlineEditor.getByTestId("composer-text-effect").textContent).toBe(
      "queued-test-effect",
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Edit queued message 2" }),
    );
    inlineEditor = within(screen.getByTestId("inline-queued-message-editor"));
    expect(inlineEditor.getByTestId("composer-text-effect").textContent).toBe(
      "none",
    );
    fireEvent.click(
      inlineEditor.getByRole("button", { name: "Capture plugin host" }),
    );
    const secondHost = mocks.pluginComposerHost!;
    expect(secondHost.textEffectKey).not.toBe(firstHost.textEffectKey);

    act(() => {
      setComposerTextEffect(firstHost.textEffectKey, "composer-effect-test", {
        className: "stale-queued-test-effect",
      });
    });
    expect(inlineEditor.getByTestId("composer-text-effect").textContent).toBe(
      "none",
    );
    act(() => {
      setComposerTextEffect(secondHost.textEffectKey, "composer-effect-test", {
        className: "queued-test-effect",
      });
    });
    expect(inlineEditor.getByTestId("composer-text-effect").textContent).toBe(
      "queued-test-effect",
    );

    act(() => {
      setComposerTextEffect(
        firstHost.textEffectKey,
        "composer-effect-test",
        null,
      );
      setComposerTextEffect(
        secondHost.textEffectKey,
        "composer-effect-test",
        null,
      );
    });
  });

  it("ignores a stale plugin write after the queued edit changes", () => {
    mocks.queuedMessages = [
      makeQueuedMessage({
        id: "qmsg_1",
        content: [{ type: "text", text: "First queued draft", mentions: [] }],
      }),
      makeQueuedMessage({
        id: "qmsg_2",
        content: [{ type: "text", text: "Second queued draft", mentions: [] }],
      }),
    ];

    renderPromptArea();
    fireEvent.click(
      screen.getByRole("button", { name: "Edit queued message 1" }),
    );
    let inlineEditor = within(
      screen.getByTestId("inline-queued-message-editor"),
    );
    fireEvent.click(
      inlineEditor.getByRole("button", { name: "Capture plugin host" }),
    );
    const staleHost = mocks.pluginComposerHost;
    expect(staleHost?.scope).toMatchObject({
      kind: "queued-message",
      queuedMessageId: "qmsg_1",
    });
    expect(staleHost?.isOpen?.()).toBe(true);

    fireEvent.click(
      screen.getByRole("button", { name: "Edit queued message 2" }),
    );
    expect(staleHost?.isOpen?.()).toBe(false);
    inlineEditor = within(screen.getByTestId("inline-queued-message-editor"));
    expect(inlineEditor.getByTestId("plugin-composer-scope").textContent).toBe(
      "queued-message:qmsg_2",
    );

    act(() => {
      staleHost?.setDraft({
        ...staleHost.getCurrent(),
        text: "Late plugin replacement",
      });
    });
    expect(
      (
        inlineEditor.getByRole("textbox", {
          name: "Composer message",
        }) as HTMLInputElement
      ).value,
    ).toBe("Second queued draft");
  });

  it("dismisses an inline edit when its thread changes or its live row disappears", async () => {
    mocks.promptDraft.text = "Untouched bottom draft";
    mocks.queuedMessages = [makeQueuedMessage()];
    const view = renderPromptArea();
    fireEvent.click(
      screen.getByRole("button", { name: "Edit queued message 1" }),
    );

    view.rerender(
      buildPromptAreaElement({ thread: makeThread({ id: "thr_2" }) }),
    );
    await waitFor(() =>
      expect(
        (
          screen.getByRole("textbox", {
            name: "Composer message",
          }) as HTMLInputElement
        ).value,
      ).toBe("Untouched bottom draft"),
    );

    view.rerender(buildPromptAreaElement());
    fireEvent.click(
      screen.getByRole("button", { name: "Edit queued message 1" }),
    );
    // The app can't tell whether Cloud ran it: the edit stays open with its text.
    const editor = () =>
      within(screen.getByTestId("inline-queued-message-editor")).getByRole(
        "textbox",
        { name: "Composer message" },
      ) as HTMLInputElement;
    fireEvent.change(editor(), { target: { value: "Rewritten" } });
    mocks.queuedMessages = [makeQueuedMessage({ mayHaveRun: true })];
    view.rerender(buildPromptAreaElement());
    expect(editor().value).toBe("Rewritten");
    mocks.queuedMessages = [];
    view.rerender(buildPromptAreaElement());
    await waitFor(() =>
      expect(
        (
          screen.getByRole("textbox", {
            name: "Composer message",
          }) as HTMLInputElement
        ).value,
      ).toBe("Untouched bottom draft"),
    );
    // Nobody edits it now, so a message that may have run isn't shown.
    mocks.queuedMessages = [makeQueuedMessage({ mayHaveRun: true })];
    view.rerender(buildPromptAreaElement());
    expect(screen.getByTestId("queued-message-count").textContent).toBe("0");
    expect(mocks.promptDraft.setDraft).not.toHaveBeenCalled();
  });

  it("does not attach a delayed queued upload to a later edit or the bottom draft", async () => {
    const upload = createDeferredPromise<{
      mimeType: string;
      name: string;
      path: string;
      sizeBytes: number;
      type: "localFile";
    }>();
    mocks.uploadPromptAttachmentMutateAsync.mockReturnValueOnce(upload.promise);
    mocks.queuedMessages = [makeQueuedMessage({ id: "qmsg_1" })];
    renderPromptArea();
    fireEvent.click(
      screen.getByRole("button", { name: "Edit queued message 1" }),
    );
    let inlineEditor = within(
      screen.getByTestId("inline-queued-message-editor"),
    );
    fireEvent.click(inlineEditor.getByRole("button", { name: "Attach file" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel queued edit" }));
    fireEvent.click(
      screen.getByRole("button", { name: "Edit queued message 1" }),
    );
    inlineEditor = within(screen.getByTestId("inline-queued-message-editor"));

    upload.resolve({
      mimeType: "text/plain",
      name: "queued.txt",
      path: "thread-storage/uploads/queued.txt",
      sizeBytes: 6,
      type: "localFile",
    });

    await waitFor(() =>
      expect(mocks.uploadPromptAttachmentMutateAsync).toHaveBeenCalledTimes(1),
    );
    expect(inlineEditor.getByTestId("attachment-count").textContent).toBe("0");
    expect(mocks.promptDraft.addAttachment).not.toHaveBeenCalled();
  });

  it("keeps a delayed bottom upload owned by the bottom draft", async () => {
    const upload = createDeferredPromise<{
      mimeType: string;
      name: string;
      path: string;
      sizeBytes: number;
      type: "localFile";
    }>();
    const uploaded = {
      mimeType: "text/plain",
      name: "queued.txt",
      path: "thread-storage/uploads/queued.txt",
      sizeBytes: 6,
      type: "localFile" as const,
    };
    mocks.uploadPromptAttachmentMutateAsync.mockReturnValueOnce(upload.promise);
    mocks.queuedMessages = [makeQueuedMessage()];
    renderPromptArea();
    fireEvent.click(screen.getByRole("button", { name: "Attach file" }));
    fireEvent.click(
      screen.getByRole("button", { name: "Edit queued message 1" }),
    );

    upload.resolve(uploaded);

    await waitFor(() =>
      expect(mocks.promptDraft.addAttachment).toHaveBeenCalledWith(uploaded),
    );
    expect(
      within(screen.getByTestId("inline-queued-message-editor")).getByTestId(
        "attachment-count",
      ).textContent,
    ).toBe("0");
  });

  it("dismisses a missing queued message but keeps a stale edit recoverable", async () => {
    mocks.queuedMessages = [makeQueuedMessage()];
    mocks.updateQueuedMessageMutateAsync.mockRejectedValueOnce(
      new RoomHttpError({
        body: null,
        code: "invalid_request",
        status: 409,
        message: "Queued message changed",
      }),
    );
    renderPromptArea();
    fireEvent.click(
      screen.getByRole("button", { name: "Edit queued message 1" }),
    );
    let inlineEditor = within(
      screen.getByTestId("inline-queued-message-editor"),
    );
    fireEvent.click(
      inlineEditor.getByRole("button", { name: "Submit composer" }),
    );

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        "Failed to update queued message",
        {
          description: "Queued message changed",
        },
      ),
    );
    expect(
      screen.getByRole("button", { name: "Cancel queued edit" }),
    ).toBeTruthy();

    mocks.updateQueuedMessageMutateAsync.mockRejectedValueOnce(
      new RoomHttpError({
        body: null,
        code: "invalid_request",
        status: 404,
        message: "Queued message not found",
      }),
    );
    inlineEditor = within(screen.getByTestId("inline-queued-message-editor"));
    fireEvent.click(
      inlineEditor.getByRole("button", { name: "Submit composer" }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Cancel queued edit" }),
      ).toBeNull(),
    );
  });

  it("blocks submit while pending interactions are initially unknown", () => {
    mocks.defaultExecutionOptions = {
      model: "gpt-5",
      permissionMode: "auto",
      reasoningLevel: "medium",
      serviceTier: "default",
      source: "client/turn/requested",
    };

    renderPromptArea({
      pendingInteractionsInitialLoading: true,
      thread: makeThread({ environmentId: "env_1" }),
    });

    expect(screen.getByTestId("submit-mode").textContent).toBe(
      "blocked:loading-pending-interactions",
    );
  });

  it("gives every concurrently running workflow its own independently expandable card", () => {
    renderPromptArea({
      activeWorkflows: [
        workflowRow({
          id: "row-wf-late",
          status: "pending",
          taskStatus: "running",
          workflowName: "rfn-visual-identity",
        }),
        workflowRow({
          id: "row-wf-early",
          status: "pending",
          taskStatus: "running",
          workflowName: "rfn-pass-a-balance",
        }),
      ],
    });

    const cards = screen.getAllByTestId("workflow-card");
    expect(cards.map((card) => card.textContent)).toEqual([
      "rfn-visual-identity",
      "rfn-pass-a-balance",
    ]);

    fireEvent.click(cards[1]!);
    expect(
      screen
        .getAllByTestId("workflow-card")
        .map((card) => card.getAttribute("data-expanded")),
    ).toEqual(["false", "true"]);
  });

  it("shows a child permission prompt on the parent composer", () => {
    renderPromptArea({
      childPendingInteractions: [
        {
          childThreadId: "thr_child",
          childTitle: "Install workspace tools",
          href: "/threads/thr_child",
          interaction: makePendingInteraction(),
        },
      ],
    });

    expect(screen.getByText("Pending interaction")).toBeTruthy();
  });

  it("keeps Goal above a pending interaction", () => {
    renderPromptArea({
      goal: activeGoal,
      pendingInteractions: [makePendingInteraction()],
    });

    expect(
      screen
        .getAllByTestId("composer-stack-item")
        .map((item) => item.textContent),
    ).toEqual(["Goal banner", "Pending interaction"]);
  });

  it("keeps plugin banners mounted while pending interaction suspends editor regions", () => {
    setPluginSlotRegistrations(
      "pending-plugin",
      makePluginRegistrationSet({
        composerCustomizations: [
          {
            id: "pending",
            scopes: ["thread"],
            actions: [
              { id: "action", component: () => <button>Editor action</button> },
            ],
            plusMenu: [{ id: "menu", label: "Editor menu", run: () => {} }],
            banners: [
              {
                id: "banner",
                component: () => <div>Persistent plugin banner</div>,
              },
            ],
            richText: {
              effects: [
                {
                  id: "rule",
                  className: "pending-rule",
                  match: (text) => [{ from: 0, to: text.length }],
                },
              ],
            },
          },
        ],
        pendingInteractions: [],
        sidebarFooterActions: [],
        fileOpeners: [],
      }),
    );

    renderPromptArea({ pendingInteractions: [makePendingInteraction()] });

    expect(screen.getByText("Persistent plugin banner")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Editor action" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Prompt actions" })).toBeNull();
    expect(document.querySelector(".pending-rule")).toBeNull();
    expect(screen.getByTestId("composer-hidden").textContent).toBe("true");
    expect(screen.getByTestId("submit-mode").textContent).toBe(
      "blocked:pending-interaction",
    );
    expect(screen.queryByTestId("queued-message-list")).toBeNull();
  });

  it("wires the Plan exit action to the current thread", () => {
    renderPromptArea({
      activePromptMode: activePlan,
      thread: makeThread({ id: "thr_plan" }),
    });

    fireEvent.click(screen.getByRole("button", { name: "Exit plan mode" }));

    expect(mocks.cancelThreadPlanMutate).toHaveBeenCalledWith("thr_plan");
    expect(mocks.clearThreadGoalMutate).not.toHaveBeenCalled();
  });

  it("wires the Goal clear action to the current thread", () => {
    renderPromptArea({
      goal: activeGoal,
      thread: makeThread({ id: "thr_goal" }),
    });

    fireEvent.click(screen.getByRole("button", { name: "Clear active Goal" }));

    expect(mocks.clearThreadGoalMutate).toHaveBeenCalledWith("thr_goal");
    expect(mocks.cancelThreadPlanMutate).not.toHaveBeenCalled();
  });

  it("keeps independent Plan and Goal banners above a pending interaction", () => {
    renderPromptArea({
      activePromptMode: activePlan,
      goal: activeGoal,
      pendingInteractions: [makePendingInteraction()],
    });

    expect(
      screen
        .getAllByTestId("composer-stack-item")
        .map((item) => item.textContent),
    ).toEqual(["Plan banner", "Goal banner", "Pending interaction"]);
  });

  it("keeps independent Plan and Goal banners above plugin input", () => {
    renderPromptArea({
      activePromptMode: activePlan,
      goal: activeGoal,
      pendingInteractions: [makePluginPendingInteraction()],
    });

    expect(
      screen
        .getAllByTestId("composer-stack-item")
        .map((item) => item.textContent),
    ).toEqual(["Plan banner", "Goal banner", "Pending interaction"]);
  });

  it("selects the provider fallback model for the next turn", () => {
    mocks.defaultExecutionOptions = {
      model: "claude-fable-5",
      permissionMode: "full",
      reasoningLevel: "medium",
      serviceTier: "default",
      source: "client/turn/requested",
    };

    renderPromptArea({
      modelFallback: {
        sourceSeq: 42,
        detectedAt: 123,
        originalModel: "claude-fable-5",
        fallbackModel: "claude-opus-4-8",
        reason: "refusal",
        message: "Switched to Opus.",
      },
    });

    expect(mocks.useThreadCreationOptions).toHaveBeenCalledWith(
      expect.objectContaining({ initialModel: "claude-opus-4-8" }),
    );
    expect(screen.getByTestId("selected-model").textContent).toBe(
      "claude-opus-4-8",
    );
    expect(screen.getByText("Downgraded to Opus 4.8")).toBeTruthy();
  });

  it("switches the harness in place instead of starting a new thread (ADR 0211)", () => {
    renderPromptArea();
    fireEvent.click(screen.getByText("Pick model shortcut"));
    expect(mocks.saveThreadModel).toHaveBeenCalledWith("gpt-6-astra", "codex");
    fireEvent.click(screen.getByRole("button", { name: "Switch harness" }));
    expect(mocks.updateThreadMutate).toHaveBeenCalledWith(
      {
        id: "thr_1",
        providerId: "claude-code",
        model: "claude-opus-5",
      },
      expect.anything(),
    );
    expect(mocks.createThreadMutateAsync).not.toHaveBeenCalled();
  });

  it("shows a switch still running from before the thread was reopened", () => {
    void testQueryClient
      .getMutationCache()
      .build(testQueryClient, {
        mutationKey: ["thread-update", "thr_1"],
        mutationFn: () => new Promise(() => {}),
      })
      .execute({ id: "thr_1", providerId: "claude-code", model: "claude-fable-5" });

    renderPromptArea();

    expect(screen.getByTestId("selected-model").textContent).toBe("claude-fable-5");
  });

  it("shows the switched model at once and restores the old one if the switch fails", () => {
    renderPromptArea();
    expect(screen.getByTestId("selected-model").textContent).toBe("gpt-5");

    fireEvent.click(screen.getByRole("button", { name: "Switch harness" }));

    // The server hasn't answered yet: the picker already shows the new agent.
    expect(screen.getByTestId("selected-model").textContent).toBe("claude-opus-5");
    const [, callbacks] = mocks.updateThreadMutate.mock.calls[0] as [
      unknown,
      { onError: () => void },
    ];
    act(() => callbacks.onError());
    expect(screen.getByTestId("selected-model").textContent).toBe("gpt-5");
  });

  it.each([
    { current: "low", supported: ["low", "medium", "high"], expected: "low" },
    { current: "xhigh", supported: ["low", "medium", "high"], expected: "high" },
    { current: "medium", supported: ["low", "high", "max"], expected: "high" },
    { current: "low", supported: [], expected: "medium" },
  ])("switches Cloud from $current to $expected using Cloud's levels", ({ current, supported, expected }) => {
    const threadKey = ["cloudroom-thread", "thr_1"];
    const connectionKey = ["cloudroom-connection"];
    testQueryClient.setQueryDefaults(threadKey, { staleTime: Infinity });
    testQueryClient.setQueryDefaults(connectionKey, { staleTime: Infinity });
    testQueryClient.setQueryData(threadKey, {
      sessionId: "cloud-session", paused: false, model: "gpt-6-astra",
      reasoning: current, error: null, pendingDelivery: 0,
    });
    testQueryClient.setQueryData(connectionKey, {
      ready: true, projectId: null, repository: "/code/test", model: "gpt-6-astra", error: null,
      harnesses: [{ id: "claude-code", reasoning_levels: supported,
        models: [{ model: "claude-opus-5", reasoning_levels: supported }] }],
    });
    renderPromptArea({ thread: makeThread({ executionTarget: "cloud" }) });

    fireEvent.click(screen.getByRole("button", { name: "Switch harness" }));

    expect(mocks.updateThreadMutate).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: "claude-code", model: "claude-opus-5", reasoningLevel: expected,
      }),
      expect.anything(),
    );
  });

  it("provides the queued message's own context previews to the inline queued editor", () => {
    mocks.promptDraft.contexts = [
      { label: "[message #1 - 2 words]", text: "bottom quote" },
    ];
    mocks.queuedMessages = [
      makeQueuedMessage({
        content: [
          {
            type: "text",
            text: '<context message="#1">\nqueued quote\n</context>\nEdit me',
            mentions: [],
          },
        ],
      }),
    ];

    renderPromptArea();
    fireEvent.click(
      screen.getByRole("button", { name: "Edit queued message 1" }),
    );

    const inlineEditor = within(
      screen.getByTestId("inline-queued-message-editor"),
    );
    expect(
      JSON.parse(
        inlineEditor.getByTestId("prompt-draft-contexts").textContent ?? "[]",
      ),
    ).toEqual([{ label: "[message #1 - 2 words]", text: "queued quote" }]);
  });

  it("omits preview/inherited effort on Local harness switches while preserving explicit picks and null resets", () => {
    mocks.defaultExecutionOptions = {
      model: "gpt-5",
      permissionMode: "auto",
      reasoningLevel: "high",
      serviceTier: "default",
      source: "client/turn/requested",
    };
    renderPromptArea({ thread: makeThread({ executionTarget: "local", providerId: "codex" }) });

    fireEvent.click(screen.getByRole("button", { name: "Switch harness" }));
    const firstPayload = mocks.updateThreadMutate.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(firstPayload).toEqual({
      id: "thr_1",
      providerId: "claude-code",
      model: "claude-opus-5",
    });
    expect("reasoningLevel" in firstPayload).toBe(false);
    expect("previewReasoningLevel" in firstPayload).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Switch harness explicit effort" }));
    expect(mocks.updateThreadMutate.mock.calls[1]?.[0]).toEqual({
      id: "thr_1",
      providerId: "claude-code",
      model: "claude-opus-5",
      reasoningLevel: "high",
    });

    fireEvent.click(screen.getByRole("button", { name: "Switch harness reset effort" }));
    expect(mocks.updateThreadMutate.mock.calls[2]?.[0]).toEqual({
      id: "thr_1",
      providerId: "claude-code",
      model: "claude-opus-5",
      reasoningLevel: null,
    });
  });

  it("matches server busy-state switch eligibility without over-blocking valid actions", () => {
    // Busy Local thread blocks cross-harness switches, not same-harness model picks.
    for (const status of ["active", "pending", "stopping"] as const) {
      renderPromptArea({ thread: makeThread({ executionTarget: "local", providerId: "codex", status }) });
      expect(screen.getByTestId("provider-switch-disabled-reason").textContent).toBeTruthy();
      expect(screen.getByTestId("model-switch-disabled-reason").textContent).toBe("");
      cleanup();
    }

    // Busy Cloud Claude/Hermes with a live session keeps in-session set_model enabled, even without cloudConnection.data.
    for (const providerId of ["claude-code", "acp-hermes-agent"] as const) {
      const threadKey = ["cloudroom-thread", "thr_1"];
      testQueryClient.setQueryDefaults(threadKey, { staleTime: Infinity });
      testQueryClient.setQueryData(threadKey, {
        sessionId: "cloud-session",
        paused: false,
        failedStart: false,
        model: "claude-opus-5",
        reasoning: "medium",
        error: null,
        pendingDelivery: 0,
      });
      renderPromptArea({ thread: makeThread({ executionTarget: "cloud", providerId, status: "active" }) });
      expect(screen.getByTestId("provider-switch-disabled-reason").textContent).toBeTruthy();
      expect(screen.getByTestId("model-switch-disabled-reason").textContent).toBe("");
      cleanup();
    }

    // Busy Cloud Codex with a live session cannot queue set_model, so both harness and model switches disable.
    testQueryClient.setQueryData(["cloudroom-connection"], {
      ready: true,
      harnesses: [{ id: "codex", set_model: false, idle_set_model: false, reasoning_levels: ["medium"] }],
    });
    renderPromptArea({ thread: makeThread({ executionTarget: "cloud", providerId: "codex", status: "active" }) });
    expect(screen.getByTestId("provider-switch-disabled-reason").textContent).toBeTruthy();
    expect(screen.getByTestId("model-switch-disabled-reason").textContent).toBeTruthy();
    cleanup();

    // Idle/error threads (fresh side chat, failed first prompt before sessionId, child with parentThreadId) stay switchable.
    testQueryClient.setQueryData(["cloudroom-thread", "thr_1"], {
      sessionId: null,
      paused: false,
      failedStart: true,
      model: "gpt-6-astra",
      reasoning: "medium",
      error: "missing login",
      pendingDelivery: 0,
    });
    for (const status of ["idle", "error"] as const) {
      renderPromptArea({
        thread: makeThread({
          executionTarget: "cloud",
          providerId: "codex",
          status,
          parentThreadId: "thr_parent",
        }),
      });
      expect(screen.getByTestId("provider-switch-disabled-reason").textContent).toBe("");
      expect(screen.getByTestId("model-switch-disabled-reason").textContent).toBe("");
      cleanup();
    }
  });
});

describe("/teleport to Local (#4395)", () => {
  const spies: { mockRestore: () => void }[] = [];
  const sendTeleport = (providerId: string) => {
    const move = vi.spyOn(sdk.cloudroom, "teleportLocal").mockResolvedValue({ conflicts: 0 });
    spies.push(move);
    mocks.promptDraft.text = "/teleport";
    renderPromptArea({ thread: makeThread({ executionTarget: "cloud", providerId }) });
    fireEvent.click(screen.getByRole("button", { name: "Submit composer" }));
    return move;
  };
  afterEach(() => spies.splice(0).forEach((spy) => spy.mockRestore()));

  it("labels only Cursor's menu item one way", () => {
    expect(teleportLocalLabel({ providerId: "acp-cursor" })).toBe("Teleport to Local (one way)");
    expect(teleportLocalLabel({ providerId: "codex" })).toBe("Teleport to Local");
  });

  it("asks first for a Cursor Cloud thread; cancel moves and sends nothing and keeps the draft", async () => {
    const move = sendTeleport("acp-cursor");
    expect(await screen.findByText(CURSOR_ONE_WAY)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByText(CURSOR_ONE_WAY)).toBeNull());
    expect(move).not.toHaveBeenCalled();
    expect(mocks.promptDraft.clearIfCurrentMatches).not.toHaveBeenCalled();
    expect(mocks.sendMessageMutateAsync).not.toHaveBeenCalled();
  });

  it("moves a Cursor Cloud thread once confirmed", async () => {
    const move = sendTeleport("acp-cursor");
    fireEvent.click(await screen.findByRole("button", { name: "Teleport" }));
    await waitFor(() => expect(move).toHaveBeenCalledWith("thr_1"));
  });

  it("moves other agents' Cloud threads without asking, as before", async () => {
    const move = sendTeleport("codex");
    await waitFor(() => expect(move).toHaveBeenCalledWith("thr_1"));
    expect(screen.queryByText(CURSOR_ONE_WAY)).toBeNull();
  });
});
