import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import type { Host, ProjectSource, PromptTextMention } from "@cloudroom/domain";
import type {
  SystemEnvironmentProvider,
  SystemMachineProvider,
} from "@cloudroom/server-contract";
import type { ComposerView } from "@cloudroom/plugin-sdk";
import { OverlayCloseFocusContext } from "@cloudroom/shared-ui/overlay-trigger";
import type { ComposerTextEffectSource } from "@/lib/composer-text-effects";
import { ComposerBannersSlot } from "@/components/plugin/PluginComposerBanners";
import { PROMPT_STACK_TRACK_CLASS } from "@/components/promptbox/banner/PromptStackCard";
import {
  type PluginComposerHost,
  usePluginComposerViewModel,
} from "@/components/plugin/plugin-composer-host";
import {
  ComposerExtensionHost,
  useComposerExtensionController,
} from "@/components/plugin/ComposerExtensionHost";
import {
  ExecutionControls,
  type ExecutionControlsProps,
  type ExecutionPermissionConfig,
} from "@/components/promptbox/ExecutionControls";
import {
  DEFAULT_COMPOSER_SCOPE,
  PromptBoxInternal,
  promptFastModeCommand,
  promptModelShortcuts,
  type AttachmentsConfig,
  type HistoryConfig,
  type PromptAppCommand,
  type PromptBoxAction,
  type PromptBoxHandle,
  type PromptLocationCommand,
  type TypeaheadConfig,
} from "@/components/promptbox/PromptBoxInternal";
import {
  CLOUDROOM_CLOUD_PRIMARY,
  CLOUDROOM_LOCAL_PRIMARY,
  CLOUDROOM_LOCAL_WORKTREE,
} from "@/lib/cloudroom-environment-label";
import { usePromptModePermissionDisplay } from "@/components/promptbox/usePromptModePermissionDisplay";
import { labelOf, useAppSlashCommands } from "@/components/promptbox/app-slash-commands";
import { draftSessionAtom } from "@/components/thread/ThreadCards";
import { useSetAtom } from "jotai";
import { PROMPT_PLACEHOLDER_HINT } from "@/components/promptbox/follow-up-placeholder";
import { usePromptVoice } from "@/components/promptbox/usePromptVoice";
import type { PromptDraftScope } from "@/hooks/usePromptDraftStorage";
import {
  ProjectNudgeHint,
  useProjectNudge,
} from "@/components/promptbox/ProjectNudge";
import { useOptionalPaneContext } from "@/views/thread-detail/PaneContext";
import {
  EnvironmentPickerUI,
  type EnvironmentPickerMachines,
  type EnvironmentPickerUIProps,
} from "@/components/pickers/EnvironmentPicker";
import { MachinePickerUI } from "@/components/pickers/MachinePicker";
import { parseEnvironmentValue } from "@/components/pickers/environment-picker-value";
import { PermissionModePicker } from "@/components/pickers/PermissionModePicker";
import {
  ProjectSelector,
  type ProjectSelectorCreateProjectConfig,
  type ProjectSelectorOption,
} from "@/components/pickers/ProjectSelector";
import {
  ReuseEnvironmentPicker,
  type ReuseThreadOption,
} from "@/components/pickers/ReuseEnvironmentPicker";
import {
  selectHosts,
  selectPrimaryHost,
  useHosts,
} from "@/hooks/queries/host-queries";
import { useQueryClient } from "@tanstack/react-query";
import {
  providerModelsRoute,
  systemExecutionOptionsQueryOptions,
  useSystemConfig,
} from "@/hooks/queries/system-queries";
import { useSystemMachineProviders } from "@/hooks/queries/machine-provider-queries";
import { useHostDaemon } from "@/hooks/useHostDaemon";

const NEW_THREAD_PROMPT_BOX_MIN_HEIGHT = 80;

export interface NewThreadEnvironmentConfig {
  value: string;
  sources: readonly ProjectSource[];
  host: EnvironmentPickerUIProps["host"];
  isLocal: EnvironmentPickerUIProps["isLocal"];
  machines?: EnvironmentPickerMachines | null;
  cloud?: EnvironmentPickerUIProps["cloud"];
  hint?: ReactNode;
  onRequestMachineSetup?: (host: Host) => void;
  disabled?: boolean;
  isLoading?: boolean;
  providers?: readonly SystemEnvironmentProvider[];
  providersByHostId?: EnvironmentPickerUIProps["providersByHostId"];
  machineProviders?: readonly SystemMachineProvider[];
  selectedProviderHostId?: string | null;
  inputsControlProviderIds?: ReadonlySet<string>;
  multiMachinePickerEnabled?: boolean;
  onSelectProvider?: EnvironmentPickerUIProps["onSelectProvider"];
  onSelectHost?: EnvironmentPickerUIProps["onSelectHost"];
}

export interface NewThreadWorktreeConfig {
  options: readonly ReuseThreadOption[];
  value: string | null;
  onChange: (environmentId: string) => void;
  disabled?: boolean;
}

export interface NewThreadProjectConfig {
  projects: readonly ProjectSelectorOption[];
  value: string | null;
  onChange: (projectId: string | null) => void;
  allowNoProject?: boolean;
  createProject?: ProjectSelectorCreateProjectConfig;
  disabled?: boolean;
  isLoading?: boolean;
  showChevronWhenDisabled?: boolean;
}

export interface NewThreadModeConfig {
  environment: NewThreadEnvironmentConfig;
  worktree: NewThreadWorktreeConfig;
  permission: ExecutionPermissionConfig;
  environmentProviderInputsSlot?: ReactNode;
  machineProviderInputsSlot?: ReactNode;
  cloudInputsSlot?: ReactNode;
  banner?: ReactNode;
  header?: ReactNode;
  /** Under the environment row, like the cloud queue card. */
  footer?: ReactNode;
}

interface NewThreadPromptBoxUIProps {
  id?: string;
  /** "/" rows the view adds, like /status opening its right panel. */
  viewCommands?: readonly PromptAppCommand[];

  value: string;
  mentionRanges: readonly PromptTextMention[];
  onChange: (value: string, mentionRanges: PromptTextMention[]) => void;
  onSubmit: () => void;
  focusRequest?: string;
  isSubmitting: boolean;
  disabled: boolean;
  disabledReason?: string;
  autoFocus?: boolean;
  allowSoftKeyboardAutoFocus?: boolean;
  pluginComposerHost?: PluginComposerHost | null;
  textEffects?: readonly ComposerTextEffectSource[];
  placeholder?: string;
  /** The stored draft this box edits. Voice text lands there if the user leaves mid-transcription. */
  voiceDraftScope?: PromptDraftScope;

  history: HistoryConfig;
  typeahead: TypeaheadConfig;
  attachments: AttachmentsConfig;
  promptActions?: readonly PromptBoxAction[];

  modeConfig: NewThreadModeConfig;

  project?: NewThreadProjectConfig;
  execution: ExecutionControlsProps;
}

function promptLocationCommands(
  environment: NewThreadEnvironmentConfig,
  projectless: boolean,
): PromptLocationCommand[] | undefined {
  const { cloud, machines, onSelectProvider } = environment;
  if (!cloud || environment.disabled) return undefined;
  const commands: PromptLocationCommand[] = [];
  const host =
    machines?.hosts.find((h) => h.id === machines.localDaemonHostId) ??
    environment.host;
  const hostId =
    host?.type !== "ephemeral" && host?.status === "connected"
      ? host.id
      : null;
  const hostProviders =
    hostId === null
      ? undefined
      : environment.providersByHostId === undefined
        ? environment.providers
        : environment.providersByHostId.get(hostId);
  const availableProvider = (id: string) =>
    hostProviders?.find(
      (provider) =>
        provider.id === id && provider.availability?.status !== "unavailable",
    );
  const localPrimary = availableProvider(
    projectless ? "personal-workspace" : "project-checkout",
  );
  const localWorktree = projectless
    ? undefined
    : availableProvider("git-worktree");
  if (hostId !== null && localPrimary && onSelectProvider) {
    commands.push({
      name: "local",
      description: `Switch to ${CLOUDROOM_LOCAL_PRIMARY}`,
      onSelect: () => onSelectProvider(localPrimary, hostId),
    });
  }
  if (hostId !== null && localWorktree && onSelectProvider) {
    commands.push({
      name: "worktree",
      description: `Switch to ${CLOUDROOM_LOCAL_WORKTREE}`,
      onSelect: () => onSelectProvider(localWorktree, hostId),
    });
  }
  if (cloud.unavailableReason === null) {
    commands.push({
      name: "cloud",
      description: `Switch to ${CLOUDROOM_CLOUD_PRIMARY}`,
      onSelect: cloud.onSelect,
    });
  }
  return commands.length > 0 ? commands : undefined;
}

const NEW_THREAD_PROMPT_PLACEHOLDER = "Build anything...";

export const NewThreadPromptBoxUI = memo(function NewThreadPromptBoxUI({
  id,
  viewCommands,
  value,
  mentionRanges,
  onChange,
  onSubmit,
  focusRequest,
  isSubmitting,
  disabled,
  disabledReason,
  autoFocus,
  allowSoftKeyboardAutoFocus,
  pluginComposerHost,
  textEffects,
  placeholder: placeholderOverride,
  voiceDraftScope,
  history,
  typeahead,
  attachments,
  promptActions,
  modeConfig,
  project,
  execution,
}: NewThreadPromptBoxUIProps) {
  const promptBoxRef = useRef<PromptBoxHandle>(null);
  useEffect(() => {
    if (focusRequest === undefined) return;
    promptBoxRef.current?.focusEnd();
  }, [focusRequest]);
  const isFocusedPane = useOptionalPaneContext()?.isFocused ?? true;
  const focusDefault = useCallback(() => {
    promptBoxRef.current?.focusEnd();
    return promptBoxRef.current !== null;
  }, []);
  const attachFiles = useCallback((files: File[]) => {
    promptBoxRef.current?.attachFiles(files);
  }, []);
  const voiceTarget = useMemo(
    () => voiceDraftScope && { draftScope: voiceDraftScope },
    [voiceDraftScope],
  );
  const voice = usePromptVoice(promptBoxRef, voiceTarget);
  const attachmentCount = attachments.items?.length ?? 0;
  const [composerLayout, setComposerLayout] =
    useState<ComposerView["layout"]>("expanded");
  const composerView = usePluginComposerViewModel({
    scope: pluginComposerHost?.scope ?? DEFAULT_COMPOSER_SCOPE,
    layout: composerLayout,
    text: value,
    attachmentCount,
    isRunning: false,
    isSubmitting,
  });
  const controller = useComposerExtensionController({
    host: pluginComposerHost ?? null,
    view: composerView,
    isFocused: isFocusedPane,
    isPrimary: true,
    focusDefault,
    attachFiles: attachments.onAttachFiles ? attachFiles : undefined,
  });

  return (
    <ComposerExtensionHost
      controller={controller}
      defaultRenderer={
        <DefaultNewThreadComposer
          id={id}
          viewCommands={viewCommands}
          value={value}
          mentionRanges={mentionRanges}
          onChange={onChange}
          onSubmit={onSubmit}
          promptBoxRef={promptBoxRef}
          isSubmitting={isSubmitting}
          disabled={disabled}
          disabledReason={disabledReason}
          autoFocus={autoFocus}
          allowSoftKeyboardAutoFocus={allowSoftKeyboardAutoFocus}
          textEffects={textEffects}
          placeholder={placeholderOverride}
          history={history}
          typeahead={typeahead}
          attachments={attachments}
          promptActions={promptActions}
          modeConfig={modeConfig}
          project={project}
          execution={execution}
          voice={voice}
          onComposerLayoutChange={setComposerLayout}
        />
      }
    />
  );
});

interface DefaultNewThreadComposerProps extends Omit<
  NewThreadPromptBoxUIProps,
  "pluginComposerHost"
> {
  promptBoxRef: RefObject<PromptBoxHandle | null>;
  voice: ReturnType<typeof usePromptVoice>;
  onComposerLayoutChange: (layout: ComposerView["layout"]) => void;
}

const DefaultNewThreadComposer = memo(function DefaultNewThreadComposer({
  id,
  value,
  mentionRanges,
  onChange,
  onSubmit,
  promptBoxRef,
  isSubmitting,
  disabled,
  disabledReason,
  autoFocus,
  allowSoftKeyboardAutoFocus,
  textEffects,
  placeholder: placeholderOverride,
  history,
  typeahead,
  attachments,
  promptActions,
  modeConfig,
  project,
  execution,
  voice,
  onComposerLayoutChange,
  viewCommands,
}: DefaultNewThreadComposerProps) {
  const isProjectlessPrompt = project?.value === null;
  const focusPrompt = useCallback(
    () => promptBoxRef.current?.focus(),
    [promptBoxRef],
  );
  const queryClient = useQueryClient();
  const { environmentId, hostId, projectId } = execution.providerRouting ?? {};
  // Shortcuts read the same cached list the model picker shows for that harness.
  const loadModels = useCallback(
    async (providerId: string) =>
      (
        await queryClient.fetchQuery(
          systemExecutionOptionsQueryOptions({
            ...providerModelsRoute(
              queryClient,
              { environmentId, hostId, projectId },
              providerId,
            ),
            providerId,
            writeLastKnown: false,
          }),
        )
      ).models.map(({ model }) => model),
    [environmentId, hostId, projectId, queryClient],
  );
  const placeholder = placeholderOverride ?? NEW_THREAD_PROMPT_PLACEHOLDER;
  const placeholderHint =
    placeholderOverride === undefined && !isProjectlessPrompt
      ? PROMPT_PLACEHOLDER_HINT
      : undefined;
  const { permissionDisplayOverride, permissionPickerDisabledByPlanMode } =
    usePromptModePermissionDisplay({
      execution,
      value,
      mentionRanges,
      activePromptMode: null,
    });
  const submitTitle = isSubmitting
    ? "Submitting..."
    : execution.model.isLoading
      ? "Loading models..."
      : "Submit (Enter)";
  const nudge = useProjectNudge(value, project?.value);
  const nudgeProject = nudge.projectId
    ? project?.projects.find((option) => option.id === nudge.projectId)
    : undefined;
  const switchOnEnter =
    nudgeProject && project
      ? () => {
          project.onChange(nudgeProject.id);
          return true;
        }
      : undefined;
  const executionCommandsEnabled =
    !execution.disabled &&
    !execution.model.isLoading &&
    !execution.model.loadFailed;
  const fastModeCommand = useMemo(
    () =>
      executionCommandsEnabled
        ? promptFastModeCommand(execution.serviceTier)
        : undefined,
    [execution.serviceTier, executionCommandsEnabled],
  );
  const modelShortcutCommands = useMemo(
    () =>
      executionCommandsEnabled
        ? promptModelShortcuts(execution, { loadModels })
        : undefined,
    [execution, executionCommandsEnabled, loadModels],
  );
  const appCommands = useAppSlashCommands({
    execution,
    permission: permissionPickerDisabledByPlanMode ? null : modeConfig.permission,
    canSwitchModel: executionCommandsEnabled,
    executionCommandsEnabled,
    viewCommands,
  });
  // What /status shows before the thread exists (ThreadCards.tsx).
  const setDraftSession = useSetAtom(draftSessionAtom);
  const draftModel = execution.model.active?.model ?? execution.model.selected;
  const draftModelLabel = labelOf([...execution.model.options, ...execution.model.moreOptions], draftModel);
  const draftEffort = labelOf(execution.reasoning.options, execution.reasoning.value);
  const draftProvider = execution.provider.selectedId ?? "";
  const draftCloud = modeConfig.environment.cloud?.selected ?? false;
  const draftProject = project?.value ?? null;
  useEffect(() => {
    setDraftSession({
      providerId: draftProvider,
      model: draftModelLabel ? [draftModelLabel, draftEffort].filter(Boolean).join(" · ") : null,
      cloud: draftCloud,
      projectId: draftProject,
    });
  }, [draftCloud, draftEffort, draftModelLabel, draftProject, draftProvider, setDraftSession]);
  const locationCommandList = useMemo(
    () => promptLocationCommands(modeConfig.environment, isProjectlessPrompt),
    [isProjectlessPrompt, modeConfig.environment],
  );

  return (
    <div
      data-app-composer=""
      data-app-composer-role="primary"
      data-promptbox-shell=""
      className="w-full"
      onKeyDownCapture={
        nudgeProject
          ? (event) => {
              if (event.key === "Escape") nudge.dismiss();
            }
          : undefined
      }
    >
      <div
        className={`mb-2 grid gap-2 empty:hidden ${PROMPT_STACK_TRACK_CLASS}`}
      >
        <ComposerBannersSlot ownerPlacement="before">
          {modeConfig.banner}
        </ComposerBannersSlot>
      </div>
      <PromptBoxInternal
        id={id}
        promptBoxRef={promptBoxRef}
        value={value}
        mentionRanges={mentionRanges}
        onChange={onChange}
        onSubmit={onSubmit}
        onEnterKey={switchOnEnter}
        textEffects={textEffects}
        onComposerLayoutChange={onComposerLayoutChange}
        history={history}
        typeahead={typeahead}
        reasoning={executionCommandsEnabled ? execution.reasoning : undefined}
        fastMode={fastModeCommand}
        modelShortcuts={modelShortcutCommands}
        locationCommands={locationCommandList}
        appCommands={appCommands}
        mentionMenuPlacement="bottom"
        attachments={attachments}
        promptActions={promptActions}
        voice={voice}
        submission={{
          isSubmitting,
          disabled,
          disabledReason,
          title: submitTitle,
        }}
        autoFocus={autoFocus}
        allowSoftKeyboardAutoFocus={allowSoftKeyboardAutoFocus}
        editorLayout="root-compose"
        minHeight={NEW_THREAD_PROMPT_BOX_MIN_HEIGHT}
        placeholder={placeholder}
        placeholderHint={placeholderHint}
        header={modeConfig.header}
        footerStart={<ExecutionControls {...execution} />}
      />
      <OverlayCloseFocusContext.Provider value={focusPrompt}>
        <div className="mt-1 flex select-none items-center justify-between gap-2 px-3.5">
          <div className="flex min-w-0 flex-1 items-center gap-1">
            {project ? (
              <ProjectSelector
                projects={project.projects}
                value={project.value}
                onChange={(projectId) => {
                  // A project picked by hand is on purpose, so the wrong-project hint stays off for this prompt.
                  nudge.dismiss();
                  project.onChange(projectId);
                }}
                allowNoProject={project.allowNoProject ?? false}
                createProject={project.createProject}
                disabled={project.disabled}
                isLoading={project.isLoading}
                showChevronWhenDisabled={project.showChevronWhenDisabled}
                className="shrink-0"
              />
            ) : null}
            <EnvironmentSlot
              projectless={project?.value === null}
              environment={modeConfig.environment}
              worktree={modeConfig.worktree}
              environmentProviderInputsSlot={
                modeConfig.environmentProviderInputsSlot
              }
              machineProviderInputsSlot={modeConfig.machineProviderInputsSlot}
              cloudInputsSlot={modeConfig.cloudInputsSlot}
            />
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <PermissionModePicker
              value={modeConfig.permission.value}
              options={modeConfig.permission.options}
              onChange={modeConfig.permission.onChange}
              supported={modeConfig.permission.supported}
              disabled={permissionPickerDisabledByPlanMode}
              showChevronWhenDisabled={permissionPickerDisabledByPlanMode}
              displayOverride={
                modeConfig.permission.displayOverride ??
                permissionDisplayOverride
              }
            />
          </div>
        </div>
      </OverlayCloseFocusContext.Provider>
      {nudgeProject && project ? (
        <ProjectNudgeHint
          name={nudgeProject.name}
          onAccept={() => project.onChange(nudgeProject.id)}
        />
      ) : null}
      {modeConfig.footer}
    </div>
  );
});

interface EnvironmentSlotProps {
  projectless: boolean;
  environment: NewThreadEnvironmentConfig;
  worktree: NewThreadWorktreeConfig;
  environmentProviderInputsSlot?: ReactNode;
  machineProviderInputsSlot?: ReactNode;
  cloudInputsSlot?: ReactNode;
}

export function EnvironmentSlot({
  projectless,
  environment,
  worktree,
  environmentProviderInputsSlot,
  machineProviderInputsSlot,
  cloudInputsSlot,
}: EnvironmentSlotProps) {
  const providers = (environment.providers ?? []).filter(
    (provider) => provider.requires.projectless === projectless,
  );
  const parsedEnvironment = useMemo(
    () => parseEnvironmentValue(environment.value),
    [environment.value],
  );
  const selectedProvider =
    !environment.cloud?.selected && parsedEnvironment?.type === "provider"
      ? providers.find(
          (provider) => provider.id === parsedEnvironment.environmentProviderId,
        )
      : undefined;
  const showReuseEnvironmentPicker =
    !environment.cloud?.selected && parsedEnvironment?.type === "reuse";
  const [environmentPickerOpen, setEnvironmentPickerOpen] = useState(false);
  const showEnvironmentPicker =
    !projectless ||
    environment.cloud !== undefined ||
    environment.isLoading ||
    providers.length > 1 ||
    showReuseEnvironmentPicker ||
    selectedProvider?.machineInputs != null ||
    environmentPickerOpen;
  if (!showEnvironmentPicker) {
    return <ProjectlessMachineSlot environment={environment} />;
  }

  const picker = (
      <EnvironmentPickerUI
        value={environment.value}
        projectless={projectless}
        open={environmentPickerOpen}
        onOpenChange={setEnvironmentPickerOpen}
        sources={environment.sources}
        host={environment.host}
        isLocal={environment.isLocal}
        machines={environment.machines}
        cloud={environment.cloud}
        {...(!projectless && environment.onRequestMachineSetup
          ? { onRequestMachineSetup: environment.onRequestMachineSetup }
          : {})}
        disabled={environment.disabled}
        isLoading={!environment.cloud?.selected && environment.isLoading}
        providers={providers}
        providersByHostId={environment.providersByHostId}
        selectedProviderHostId={environment.selectedProviderHostId}
        inputsControlProviderIds={environment.inputsControlProviderIds}
        multiMachinePickerEnabled={environment.multiMachinePickerEnabled}
        onSelectProvider={environment.onSelectProvider}
        onSelectHost={environment.onSelectHost}
        className="shrink-0"
        muted
      />
  );
  return (
    <>
      {environment.hint ? <div className="relative shrink-0">{picker}{environment.hint}</div> : picker}
      {showReuseEnvironmentPicker ? (
        <ReuseEnvironmentPicker
          muted
          options={worktree.options}
          value={worktree.value}
          onChange={worktree.onChange}
          disabled={worktree.disabled}
        />
      ) : null}
      {selectedProvider?.machineInputs !== undefined &&
      selectedProvider.machineInputs !== null
        ? machineProviderInputsSlot
        : null}
      {selectedProvider !== undefined && selectedProvider.inputs !== null
        ? environmentProviderInputsSlot
        : null}
      {environment.cloud?.selected ? cloudInputsSlot : null}
    </>
  );
}

interface ProjectlessMachineSlotProps {
  environment: NewThreadEnvironmentConfig;
}

export function ProjectlessMachineSlot({
  environment,
}: ProjectlessMachineSlotProps) {
  const machines = environment.machines ?? null;
  const selectedProviderHostId = environment.selectedProviderHostId ?? null;
  const availableHosts = useMemo(() => {
    const selectable = selectHosts(machines?.hosts, "persistent");
    const selected = machines?.hosts.find(
      (candidate) => candidate.id === selectedProviderHostId,
    );
    return selected === undefined ||
      selectable.some((candidate) => candidate.id === selected.id)
      ? selectable
      : [...selectable, selected];
  }, [machines?.hosts, selectedProviderHostId]);
  const parsedEnvironment = useMemo(
    () => parseEnvironmentValue(environment.value),
    [environment.value],
  );
  const selectedProvider =
    parsedEnvironment?.type === "provider"
      ? environment.providers?.find(
          (provider) => provider.id === parsedEnvironment.environmentProviderId,
        )
      : undefined;
  const handleSelectProvider = environment.onSelectProvider;
  const handleMachineChange = useCallback(
    (hostId: string) => {
      if (
        selectedProvider !== undefined &&
        handleSelectProvider !== undefined
      ) {
        handleSelectProvider(selectedProvider, hostId);
      }
    },
    [handleSelectProvider, selectedProvider],
  );
  if (
    selectedProvider?.machineProviderId ||
    !machines ||
    availableHosts.length <= 1
  ) {
    return null;
  }
  return (
    <MachinePickerUI
      hosts={availableHosts}
      localDaemonHostId={machines.localDaemonHostId}
      primaryHostId={machines.primaryHostId}
      selectedHostId={
        selectedProvider !== undefined
          ? (environment.selectedProviderHostId ?? null)
          : null
      }
      onChange={handleMachineChange}
      disabled={environment.disabled}
      className="shrink-0"
      muted
      machineProviders={environment.machineProviders}
      multiMachinePickerEnabled={environment.multiMachinePickerEnabled}
    />
  );
}

type NewThreadConnectedEnvironmentConfig = Omit<
  NewThreadEnvironmentConfig,
  "host" | "isLocal" | "machines" | "multiMachinePickerEnabled"
>;

type NewThreadConnectedModeConfig = Omit<NewThreadModeConfig, "environment"> & {
  environment: NewThreadConnectedEnvironmentConfig;
};

export interface NewThreadPromptBoxProps extends Omit<
  NewThreadPromptBoxUIProps,
  "modeConfig"
> {
  modeConfig: NewThreadConnectedModeConfig;
}

export function NewThreadPromptBox({
  modeConfig: threadConfig,
  ...rest
}: NewThreadPromptBoxProps) {
  const { data: hosts } = useHosts();
  const systemConfigQuery = useSystemConfig();
  const { providers: machineProviders } = useSystemMachineProviders();
  const primaryHostId = systemConfigQuery.data?.primaryHostId ?? null;
  const multiMachinePickerEnabled =
    systemConfigQuery.data?.experiments.multiMachinePicker ?? false;
  const availableHosts = useMemo(
    () => selectHosts(hosts, "persistent"),
    [hosts],
  );
  const primaryHost = useMemo(
    () => selectPrimaryHost(availableHosts, primaryHostId),
    [availableHosts, primaryHostId],
  );
  const { isLocalDaemonHost, localDaemonHostId } = useHostDaemon();

  const parsedEnvironment = parseEnvironmentValue(
    threadConfig.environment.value,
  );
  const selectedEnvironmentHostId =
    parsedEnvironment?.type === "provider"
      ? (threadConfig.environment.selectedProviderHostId ?? null)
      : null;
  const selectedHost =
    selectedEnvironmentHostId !== null
      ? (availableHosts.find((host) => host.id === selectedEnvironmentHostId) ??
        primaryHost)
      : primaryHost;
  const isLocalHost = selectedHost ? isLocalDaemonHost(selectedHost.id) : false;
  const machines = useMemo<EnvironmentPickerMachines | null>(
    () =>
      hosts
        ? { hosts: availableHosts, localDaemonHostId, primaryHostId }
        : null,
    [availableHosts, hosts, localDaemonHostId, primaryHostId],
  );

  const uiEnvironment = useMemo(
    () => ({
      ...threadConfig.environment,
      machineProviders:
        threadConfig.environment.machineProviders ?? machineProviders,
      host: selectedHost,
      isLocal: isLocalHost,
      machines,
      multiMachinePickerEnabled,
    }),
    [
      threadConfig.environment,
      machineProviders,
      selectedHost,
      isLocalHost,
      machines,
      multiMachinePickerEnabled,
    ],
  );
  return (
    <NewThreadPromptBoxUI
      {...rest}
      modeConfig={{ ...threadConfig, environment: uiEnvironment }}
    />
  );
}
