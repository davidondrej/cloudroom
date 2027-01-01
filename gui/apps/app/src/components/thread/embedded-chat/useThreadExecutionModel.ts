import { useCallback, useMemo, useState } from "react";
import { useIsMutating, useMutationState, useQueryClient } from "@tanstack/react-query";
import {
  COMPUTER,
  reasoningLevelSchema,
  reconcileReasoningLevel,
  type ReasoningLevel,
  type ThreadTimelineModelFallback,
} from "@cloudroom/domain";
import type { UpdateThreadRequest } from "@cloudroom/server-contract";
import { resolveDefaultExecutionOptionsState } from "@cloudroom/client-core";
import { macIsOff } from "@/cloud/cloud-mode";
import type { ModelReasoningPickerSelection } from "@/components/pickers/ModelReasoningPicker";
import { useUncensoredSubmitGate } from "@/components/pickers/UncensoredGateDialog";
import { useLocalThreadAuthGate } from "@/components/promptbox/banner/CloudClaudeStrip";
import type {
  ExecutionControlsProps,
  ExecutionPermissionConfig,
} from "@/components/promptbox/ExecutionControls";
import {
  useSaveThreadModel,
  useThreadSpeed,
  useUpdateThread,
} from "@/hooks/mutations/thread-state-mutations";
import {
  canCloudChangeModelInSession,
  cloudCanRunHarness,
  cloudHarness,
  cloudOpenCodeCatalog,
  cloudReasoningLevels,
  cloudServiceTierSupported,
  cloudUltraFastSupported,
  partitionCloudOpenCodeModelOptions,
  resolveCloudFollowUpReasoningOptions,
  useCloudroomConnection,
  useCloudroomThread,
  useRetryCloudStart,
  useSetCloudReasoning,
} from "@/hooks/queries/cloudroom-queries";
import { useThreadDefaultExecutionOptions } from "@/hooks/queries/thread-default-execution-options-query";
import { resolveModelReasoningLevel } from "@/hooks/thread-creation-options/model-catalog-selection";
import { useThreadCreationOptions } from "@/hooks/useThreadCreationOptions";

export interface UseThreadExecutionModelArgs {
  threadId: string;
  threadProviderId: string;
  threadStatus: string | undefined;
  isCloud: boolean;
  isVisible: boolean;
  enabled: boolean;
  environmentId: string | null;
  environmentHostId?: string;
  executionDefaultsThreadId?: string;
  resetKey: string;
  permissionPolicy: "editable" | "snapshot";
  modelFallback?: ThreadTimelineModelFallback | null;
  localAuthActive: boolean;
  moving?: boolean;
  optimisticCloudCache?: boolean;
}

/**
 * Shared model, harness, reasoning, speed, permission, and auth/uncensored gate controller
 * used by both the main thread view and embedded/side chats.
 */
export function useThreadExecutionModel({
  threadId,
  threadProviderId,
  threadStatus,
  isCloud,
  isVisible,
  enabled,
  environmentId,
  environmentHostId,
  executionDefaultsThreadId = threadId,
  resetKey,
  permissionPolicy,
  modelFallback = null,
  localAuthActive,
  moving = false,
  optimisticCloudCache = false,
}: UseThreadExecutionModelArgs) {
  const queryClient = useQueryClient();
  const cloudState = useCloudroomThread(threadId, isCloud && isVisible);
  const cloudConnection = useCloudroomConnection();
  const setCloudReasoning = useSetCloudReasoning(threadId);
  const retryCloudStart = useRetryCloudStart(threadId);

  const { mutate: updateExecution } = useUpdateThread({
    threadId,
    errorMessage: "Failed to save thread execution settings.",
  });
  const saveReasoning = useUpdateThread({
    threadId,
    errorMessage: "Failed to save thread execution settings.",
    reasoning: true,
  });

  // Shared mutation cache tracks in-flight model/agent switches across mounts.
  const pendingSwitchEntry = useMutationState({
    filters: {
      mutationKey: ["thread-update", threadId],
      exact: true,
      status: "pending",
    },
    select: (mutation) => ({
      variables: mutation.state.variables as UpdateThreadRequest | undefined,
      submittedAt: mutation.state.submittedAt,
    }),
  })
    .filter((entry) => typeof entry.variables?.model === "string")
    .at(-1);
  const pendingSwitch = pendingSwitchEntry?.variables;
  const isExecutionUpdatePending =
    useIsMutating({ mutationKey: ["thread-update", threadId] }) > 0;

  const isBusyForSwitch =
    threadStatus !== undefined &&
    threadStatus !== "idle" &&
    threadStatus !== "error";
  const macOff = macIsOff();
  // With the computer off, only Claude Code uses set_model. Other models require an idle session.
  const canQueueCloudModelChange = (!macOff || threadProviderId === "claude-code") && canCloudChangeModelInSession(
    cloudConnection.data,
    threadProviderId,
    cloudState.data?.sessionId,
  );
  // With the Mac off, the website switches a Cloud thread's agent itself when it says it can (cloud-server.ts).
  const macOffLocked = macOff && !(isCloud && cloudState.data?.switchAgent === true);

  const providerSwitchDisabledReason = isBusyForSwitch
    ? "Wait until the agent finishes to switch agents."
    : macOffLocked
      ? `Open Cloudroom on your ${COMPUTER} to switch agents.`
      : undefined;
  const modelSwitchDisabledReason =
    isBusyForSwitch && isCloud && !canQueueCloudModelChange
      ? "Wait until the agent finishes to switch models."
      : macOffLocked && threadProviderId !== "claude-code"
        ? `Open Cloudroom on your ${COMPUTER} to switch models for this agent.`
        : undefined;

  const isCloudSessionModelSwitchPending =
    isCloud &&
    Boolean(cloudState.data?.sessionId) &&
    pendingSwitch?.model !== undefined &&
    pendingSwitch.model !== cloudState.data?.model &&
    !canQueueCloudModelChange;
  const isHarnessSwitchPending =
    (pendingSwitch?.providerId !== undefined &&
      pendingSwitch.providerId !== threadProviderId) ||
    isCloudSessionModelSwitchPending;

  const pendingCloudReasoning = setCloudReasoning.isPending
    ? setCloudReasoning.variables
    : undefined;
  const cloudReasoning: ReasoningLevel =
    pendingCloudReasoning !== undefined &&
    (setCloudReasoning.submittedAt ?? 0) >=
      (pendingSwitchEntry?.submittedAt ?? 0)
      ? pendingCloudReasoning
      : (pendingSwitch?.reasoningLevel ??
        pendingCloudReasoning ??
        cloudState.data?.reasoning ??
        "medium");
  const cloudModel = pendingSwitch?.model ?? cloudState.data?.model;
  const cloudSessionId = cloudState.data?.sessionId ?? null;
  const activeCloudProviderId = pendingSwitch?.providerId ?? threadProviderId;

  const defaultOptionsQuery = useThreadDefaultExecutionOptions(
    executionDefaultsThreadId,
    { enabled: isVisible && !isCloud },
  );
  const defaultExecutionOptions =
    isCloud && cloudState.data
      ? {
          providerId: threadProviderId,
          model: cloudState.data.model,
          reasoningLevel: cloudState.data.reasoning,
          permissionMode: "full" as const,
          serviceTier: cloudState.data.serviceTier,
        }
      : defaultOptionsQuery.data;

  const verifiedDefaults =
    !isCloud && defaultOptionsQuery.isPlaceholderData
      ? undefined
      : defaultExecutionOptions;
  const hasConcreteDefaults =
    verifiedDefaults !== undefined && verifiedDefaults !== null;
  const isDefaultExecutionOptionsLoading = isCloud
    ? cloudState.data === undefined && cloudState.isLoading
    : resolveDefaultExecutionOptionsState({
        hasConcreteDefaultExecutionOptions: hasConcreteDefaults,
        hasResolvedDefaultExecutionOptions: verifiedDefaults !== undefined,
        isError: defaultOptionsQuery.isError,
      }) === "loading";

  const creation = useThreadCreationOptions({
    cloud: isCloud,
    enabled,
    scope: "component-local",
    environmentId: environmentId ?? undefined,
    environmentHostId,
    resetKey,
    initialProviderId: threadProviderId,
    initialModel:
      modelFallback?.fallbackModel ?? defaultExecutionOptions?.model,
    initialServiceTier: defaultExecutionOptions?.serviceTier,
    initialReasoningLevel: defaultExecutionOptions?.reasoningLevel,
    initialPermissionMode: defaultExecutionOptions?.permissionMode,
    ...(environmentId !== null
      ? { initialEnvironmentSelectionValue: environmentId }
      : {}),
  });

  const [selectedServiceTier, setServiceTier] = useThreadSpeed(
    threadId,
    defaultExecutionOptions?.serviceTier,
  );
  const fallbackIdentity = modelFallback
    ? `${threadId}:${modelFallback.sourceSeq}`
    : null;
  const [overriddenFallbackId, setOverriddenFallbackId] = useState<
    string | null
  >(null);
  const isFallbackActive =
    creation.selectedProviderId === threadProviderId &&
    modelFallback !== null &&
    overriddenFallbackId !== fallbackIdentity;

  const {
    setSelectedModel,
    setReasoningLevel,
    setProviderModelReasoning,
  } = creation;
  const handleLocalModelSet = useCallback(
    (model: string) => {
      if (fallbackIdentity !== null) setOverriddenFallbackId(fallbackIdentity);
      setSelectedModel(model);
    },
    [fallbackIdentity, setSelectedModel],
  );
  const { save: saveModel, pendingModel } = useSaveThreadModel(
    threadId,
    handleLocalModelSet,
  );

  const effectiveSelectedModel =
    pendingSwitch?.model ??
    pendingModel ??
    (isFallbackActive ? modelFallback.fallbackModel : creation.selectedModel);

  const followUpReasoningLevel: ReasoningLevel = isCloud
    ? cloudReasoning
    : (pendingSwitch?.reasoningLevel ??
      resolveModelReasoningLevel(
        creation.activeModel,
        (saveReasoning.isPending
          ? saveReasoning.variables?.reasoningLevel
          : undefined) ??
          defaultExecutionOptions?.reasoningLevel ??
          creation.reasoningLevel,
        creation.selectedProviderInfo,
      ));

  const cloudProviderOptions = useMemo(
    () =>
      creation.providerOptions.filter((opt) => cloudCanRunHarness(opt.value)),
    [creation.providerOptions],
  );
  const cloudFollowUpReasoningOptions = useMemo(
    () =>
      resolveCloudFollowUpReasoningOptions({
        status: cloudConnection.data,
        harness: activeCloudProviderId,
        model: cloudModel,
        current: cloudReasoning,
        ...(optimisticCloudCache
          ? { sessionStarted: Boolean(cloudSessionId) }
          : {}),
        localOptions:
          creation.activeModel?.model === cloudModel
            ? creation.reasoningOptions
            : [],
      }),
    [
      activeCloudProviderId,
      cloudConnection.data,
      cloudModel,
      cloudReasoning,
      cloudSessionId,
      creation.activeModel?.model,
      creation.reasoningOptions,
      optimisticCloudCache,
    ],
  );
  const cloudFastSupported =
    isCloud &&
    cloudServiceTierSupported(cloudConnection.data, activeCloudProviderId);
  // Cloud runs Ultra Fast only when its Core lists it for the model.
  const ultraFast =
    creation.supportsUltraFast &&
    (!isCloud ||
      cloudUltraFastSupported(
        cloudConnection.data,
        activeCloudProviderId,
        cloudModel,
      ));
  const serviceTier =
    selectedServiceTier === "ultrafast" && !ultraFast
      ? "default"
      : selectedServiceTier;

  const cloudOpenCodeModelsRef =
    isCloud && activeCloudProviderId === "acp-opencode"
      ? cloudOpenCodeCatalog(cloudConnection.data)
      : null;
  const cloudModelPartition = useMemo(() => {
    const combined = [...creation.modelOptions, ...creation.moreModelOptions];
    return (
      partitionCloudOpenCodeModelOptions(combined, cloudOpenCodeModelsRef) ?? {
        primary: combined,
        more: [],
      }
    );
  }, [creation.modelOptions, creation.moreModelOptions, cloudOpenCodeModelsRef]);

  const shortcutHarness =
    isCloud && cloudSessionId
      ? cloudHarness(cloudConnection.data, threadProviderId)
      : undefined;

  const handleReasoningChange = useCallback(
    (level: ReasoningLevel) => {
      if (isCloud) {
        setCloudReasoning.mutate(level);
        return;
      }
      setReasoningLevel(level);
      saveReasoning.mutate({ id: threadId, reasoningLevel: level });
    },
    [isCloud, saveReasoning, setCloudReasoning, setReasoningLevel, threadId],
  );

  // Picking another harness, or any model change in Cloud, switches this thread in place (ADR 0211).
  const handleSelectModel = useCallback(
    (
      selection: {
        providerId: string;
        model: string;
      } & Partial<ModelReasoningPickerSelection>,
    ) => {
      if (selection.providerId === threadProviderId) {
        if (!isCloud) {
          void saveModel(selection.model).catch(() => {});
          return;
        }
        if (selection.model === cloudState.data?.model) return;
      }
      const cloudBaseLevel = selection.reasoningLevel ?? followUpReasoningLevel;
      const fallbackLevel =
        selection.reasoningLevel ??
        selection.previewReasoningLevel ??
        followUpReasoningLevel;
      const cloudLevels = isCloud
        ? cloudReasoningLevels(
            cloudConnection.data,
            selection.providerId,
            selection.model,
          )
        : [];
      const supported = reasoningLevelSchema.options.filter((opt) =>
        cloudLevels.includes(opt),
      );
      const optimisticLevel = isCloud
        ? supported.length > 0
          ? reconcileReasoningLevel(cloudBaseLevel, supported)
          : fallbackLevel
        : fallbackLevel;

      const next = {
        providerId: selection.providerId,
        model: selection.model,
        reasoningLevel: optimisticLevel,
      };
      const payload = {
        id: threadId,
        providerId: selection.providerId,
        model: selection.model,
        ...(isCloud
          ? {
              reasoningLevel:
                selection.reasoningLevel === null ? null : optimisticLevel,
            }
          : selection.reasoningLevel !== undefined
            ? { reasoningLevel: selection.reasoningLevel }
            : {}),
      };
      const previous = {
        providerId: threadProviderId,
        model: isCloud
          ? (cloudState.data?.model ?? effectiveSelectedModel)
          : effectiveSelectedModel,
        reasoningLevel: followUpReasoningLevel,
      };

      setProviderModelReasoning(next);
      updateExecution(payload, {
        onSuccess: async () => {
          if (fallbackIdentity !== null) {
            setOverriddenFallbackId(fallbackIdentity);
          }
          const queryKey = ["cloudroom-thread", threadId];
          if (optimisticCloudCache) {
            await queryClient.cancelQueries({ queryKey });
            queryClient.setQueryData<{
              model: string;
              reasoning: string;
            } | null>(
              queryKey,
              (data) =>
                data && {
                  ...data,
                  model: next.model,
                  reasoning: next.reasoningLevel,
                },
            );
          }
          void queryClient.invalidateQueries({ queryKey });
        },
        onError: () => setProviderModelReasoning(previous),
      });
    },
    [
      cloudConnection.data,
      cloudState.data?.model,
      effectiveSelectedModel,
      fallbackIdentity,
      followUpReasoningLevel,
      isCloud,
      optimisticCloudCache,
      queryClient,
      saveModel,
      setProviderModelReasoning,
      threadId,
      threadProviderId,
      updateExecution,
    ],
  );

  const omitInheritedReasoningDuringLocalSwitch =
    !isCloud &&
    isHarnessSwitchPending &&
    pendingSwitch?.reasoningLevel === undefined &&
    !saveReasoning.isPending;

  const baseExecutionConfig = useMemo<ExecutionControlsProps>(
    () => ({
      disabled: isHarnessSwitchPending,
      switching: isHarnessSwitchPending,
      providerSwitchDisabledReason,
      modelSwitchDisabledReason,
      hideLocalOnly: isCloud,
      providerRouting:
        environmentId === null
          ? creation.executionOptionsRouting
          : { environmentId },
      provider: {
        options: creation.providerOptions,
        selectedId: pendingSwitch?.providerId ?? creation.selectedProviderId,
        hasMultiple: creation.hasMultipleProviders,
      },
      model: {
        active: effectiveSelectedModel
          ? { model: effectiveSelectedModel }
          : null,
        selected: creation.selectedModel,
        options: creation.modelOptions,
        moreOptions: creation.moreModelOptions,
        isLoading: creation.isLoadingModels,
        loadFailed: creation.modelLoadFailed,
        loadError: creation.modelLoadError,
        onChange: (model: string) => {
          void saveModel(model).catch(() => {});
        },
      },
      serviceTier: {
        value: serviceTier,
        onChange: setServiceTier,
        supported: creation.supportsServiceTier,
        supportByProvider: creation.serviceTierSupportByProvider,
        fastLabel: creation.serviceTierFastLabel,
        ultraFast,
      },
      reasoning: {
        value: followUpReasoningLevel,
        options: creation.reasoningOptions,
        onChange: handleReasoningChange,
      },
      onSelectModel: handleSelectModel,
      selectModel: ({ providerId, model }) => saveModel(model, providerId),
    }),
    [
      creation.executionOptionsRouting,
      creation.hasMultipleProviders,
      creation.isLoadingModels,
      creation.modelLoadError,
      creation.modelLoadFailed,
      creation.modelOptions,
      creation.moreModelOptions,
      creation.providerOptions,
      creation.reasoningOptions,
      creation.selectedModel,
      creation.selectedProviderId,
      creation.serviceTierFastLabel,
      creation.serviceTierSupportByProvider,
      creation.supportsServiceTier,
      effectiveSelectedModel,
      environmentId,
      followUpReasoningLevel,
      handleReasoningChange,
      handleSelectModel,
      isCloud,
      isHarnessSwitchPending,
      modelSwitchDisabledReason,
      pendingSwitch?.providerId,
      providerSwitchDisabledReason,
      saveModel,
      serviceTier,
      setServiceTier,
      ultraFast,
    ],
  );

  const bottomExecutionConfig = useMemo<ExecutionControlsProps>(() => {
    if (!isCloud) return baseExecutionConfig;
    return {
      ...baseExecutionConfig,
      provider: {
        ...baseExecutionConfig.provider,
        selectedId: activeCloudProviderId,
        options: cloudProviderOptions,
        hasMultiple: cloudProviderOptions.length > 1,
      },
      model: {
        ...baseExecutionConfig.model,
        active: cloudModel ? { model: cloudModel } : null,
        isLoading: !cloudModel,
        options: cloudModelPartition.primary,
        moreOptions: cloudModelPartition.more,
        loadFailed: false,
        loadError: null,
        onChange: (model: string) =>
          handleSelectModel({ providerId: threadProviderId, model }),
      },
      reasoning: {
        ...baseExecutionConfig.reasoning,
        value: cloudReasoning,
        options: cloudFollowUpReasoningOptions,
        onChange: handleReasoningChange,
      },
      ...(baseExecutionConfig.serviceTier
        ? {
            serviceTier: {
              ...baseExecutionConfig.serviceTier,
              value: cloudFastSupported ? serviceTier : "default",
              supported: cloudFastSupported,
            },
          }
        : {}),
    };
  }, [
    activeCloudProviderId,
    baseExecutionConfig,
    cloudFastSupported,
    cloudFollowUpReasoningOptions,
    cloudModel,
    cloudModelPartition.more,
    cloudModelPartition.primary,
    cloudProviderOptions,
    cloudReasoning,
    handleReasoningChange,
    handleSelectModel,
    isCloud,
    serviceTier,
    threadProviderId,
  ]);

  const compactExecutionConfig = useMemo<ExecutionControlsProps>(() => {
    const {
      onSelectModel: _onSelectModel,
      selectModel: _selectModel,
      provider: lockedProvider,
      ...rest
    } = baseExecutionConfig;
    return {
      ...rest,
      provider: { ...lockedProvider, selectedId: threadProviderId },
    };
  }, [baseExecutionConfig, threadProviderId]);

  const snapshotPermissionMode = defaultExecutionOptions?.permissionMode;
  const bottomPermissionConfig = useMemo<ExecutionPermissionConfig>(() => {
    if (isCloud) {
      return {
        value: "full",
        options: creation.permissionModeOptions,
        onChange: () => {},
        supported: false,
      };
    }
    if (permissionPolicy === "snapshot") {
      return {
        value: snapshotPermissionMode,
        options: creation.permissionModeOptions,
        onChange: () => {},
        supported: creation.supportsPermissionModeSelection,
      };
    }
    return {
      value: hasConcreteDefaults ? creation.permissionMode : undefined,
      options: hasConcreteDefaults ? creation.permissionModeOptions : [],
      onChange: creation.setPermissionMode,
      supported:
        hasConcreteDefaults && creation.supportsPermissionModeSelection,
    };
  }, [
    creation.permissionMode,
    creation.permissionModeOptions,
    creation.setPermissionMode,
    creation.supportsPermissionModeSelection,
    hasConcreteDefaults,
    isCloud,
    permissionPolicy,
    snapshotPermissionMode,
  ]);

  const uncensored = useUncensoredSubmitGate(
    isCloud
      ? activeCloudProviderId
      : (pendingSwitch?.providerId ?? creation.selectedProviderId),
  );
  const localAuth = useLocalThreadAuthGate({
    active: !isCloud && localAuthActive,
    providerId: pendingSwitch?.providerId ?? threadProviderId,
    environmentId,
    hostId:
      environmentId === null
        ? creation.executionOptionsRouting?.hostId
        : undefined,
    canSwitchProvider:
      !isCloud &&
      !moving &&
      !providerSwitchDisabledReason &&
      !isHarnessSwitchPending,
    offeredProviderIds: creation.providerOptions.map((opt) => opt.value),
    onSelectProviderModel: handleSelectModel,
  });

  return {
    activeCloudProviderId,
    baseExecutionConfig,
    bottomExecutionConfig,
    bottomPermissionConfig,
    cloudConnection,
    cloudFastSupported,
    cloudFollowUpReasoningOptions,
    cloudModel,
    cloudReasoning,
    cloudShortcutModels: isCloud
      ? shortcutHarness?.idle_set_model
        ? (shortcutHarness.models?.map(({ model }) => model) ?? [])
        : []
      : undefined,
    cloudState,
    compactExecutionConfig,
    creation,
    defaultExecutionOptions,
    effectivePermissionMode:
      permissionPolicy === "snapshot"
        ? snapshotPermissionMode
        : creation.permissionMode,
    effectiveSelectedModel,
    followUpReasoningLevel,
    handleSelectModel,
    hasConcreteDefaults,
    isDefaultExecutionOptionsLoading,
    isExecutionUpdatePending,
    isHarnessSwitchPending,
    localAuthBlockedReason: localAuth.blockedReason,
    localAuthHeader: localAuth.header,
    macOff,
    omitInheritedReasoningDuringLocalSwitch,
    pendingSwitch,
    retryCloudStart,
    serviceTier,
    setServiceTier,
    uncensored,
  };
}
