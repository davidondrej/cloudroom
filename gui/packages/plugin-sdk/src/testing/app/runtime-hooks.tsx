import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import type {
  BranchesState,
  CheckoutState,
  ComposerView,
  ExperimentalAppPanel,
  ExperimentalClipboardContent,
  ExperimentalFixedTabTargetState,
  ExperimentalPluginFixedTabReference,
  ExperimentalQuestionFormHost,
  ExperimentalSaveFileOutcome,
  ExperimentalThreadVoice,
  JsonValue,
  PluginAppDefinition,
  PluginAppSetup,
  PluginBrowserRoomSdk,
  PluginCodeThemeState,
  PluginComposerApi,
  PluginEnvironmentProvidersState,
  PluginProvidersState,
  PluginRealtimeConnectionState,
  PluginRpcClient,
  PluginRpcContract,
  PluginSdkApp,
  PluginSettingsState,
  PluginSidebarSplitLayout,
  PluginSidebarThreadActions,
  PluginSidebarThreadDraftState,
  PluginSidebarThreadPullRequestState,
  PluginSidebarThreadRowStatus,
  PluginSidebarThreadShortcut,
  PluginSidebarThreadSplit,
  PluginSidebarThreadsState,
  PluginThreadActionEntry,
  PluginThreadActionRegistrationInfo,
  PluginThreadActionTarget,
  PluginThreadActionsOptions,
  RoomContext,
  RoomNavigate,
} from "@cloudroom/plugin-sdk";
import { isComposerDraftEmpty } from "../../internal/composer-view.js";
import { experimental_THREAD_ACTION_GROUPS } from "../../thread-action-groups.js";
import { writeTestClipboard } from "./json-and-clipboard.js";
import { useResolvedThreadActions, useSlotEnv } from "./slot-env-context.js";
import {
  TestDiff,
  TestFileLink,
  TestMarkdown,
  TestSourceCode,
  TestThreadActionsContextMenu,
  TestThreadActionsMenu,
  TestThreadChat,
  TestThreadStatusGlyph,
  TestThreadTitle,
  TestUrlLink,
} from "./stub-components.js";
import {
  TestBranchPicker,
  TestNewThreadComposer,
  TestPermissionModePicker,
  TestProviderModelPicker,
  TestVoiceInputTextarea,
} from "./stub-pickers.js";

export function definePluginApp(setup: PluginAppSetup): PluginAppDefinition {
  if (typeof setup !== "function") {
    throw new Error("definePluginApp expects a setup function");
  }
  return Object.freeze({ __roomPluginApp: true as const, setup });
}

function useTestRealtime(
  channel: string,
  handler: (payload: unknown) => void,
): void {
  const env = useSlotEnv("useRealtime");
  const latestHandler = useRef(handler);
  useEffect(() => {
    latestHandler.current = handler;
  });
  useEffect(() => {
    const wrapped = (payload: unknown) => latestHandler.current(payload);
    let bucket = env.realtimeHandlers.get(channel);
    if (bucket === undefined) {
      bucket = new Set();
      env.realtimeHandlers.set(channel, bucket);
    }
    bucket.add(wrapped);
    return () => {
      bucket.delete(wrapped);
    };
  }, [env, channel]);
}

function useTestFixedTabTarget<Target extends JsonValue>(
  tab: ExperimentalPluginFixedTabReference<Target>,
): ExperimentalFixedTabTargetState<Target> | null {
  const store = useSlotEnv("experimental_useFixedTabTarget").fixedTabTarget;
  const current = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot,
  );
  if (
    current === null ||
    current.panelId !== tab.panelId ||
    current.tabId !== tab.id ||
    tab.experimental_target === undefined
  ) {
    return null;
  }
  try {
    if (!tab.experimental_target.validate(current.target)) return null;
  } catch {
    return null;
  }
  return {
    clear: () => store.clear(current.sequence),
    sequence: current.sequence,
    target: current.target,
  };
}

function useTestComposerView(): ComposerView {
  const composer = useSlotEnv("useComposerView").composer;
  const version = useSyncExternalStore(
    composer.subscribe,
    composer.getVersionSnapshot,
    composer.getVersionSnapshot,
  );
  return useMemo(() => {
    const text = composer.getText();
    const attachmentCount = composer.getAttachmentCount();
    return {
      scope: composer.getScope(),
      layout: composer.getLayout(),
      draft: {
        text,
        isEmpty: isComposerDraftEmpty(text, attachmentCount),
        attachmentCount,
      },
      run: composer.getRun(),
    };
  }, [composer, version]);
}

function useTestSidebarThreadIds(): readonly string[] {
  const { threads } = useSlotEnv(
    "experimental_useSidebarThreadIds",
  ).sidebarThreads;
  return useMemo(() => threads.map((thread) => thread.id), [threads]);
}

function createCoreRuntimeEntries(): Pick<
  PluginSdkApp,
  | "definePluginApp"
  | "useRpc"
  | "useRealtime"
  | "useRealtimeConnectionState"
  | "useSettings"
  | "useRoomContext"
  | "useBbContext"
  | "experimental_usePluginId"
  | "experimental_useQuestionFormHost"
  | "useRoomNavigate"
  | "experimental_useAppPanel"
  | "experimental_useFixedTabTarget"
  | "useComposer"
  | "useComposers"
  | "useComposerView"
  | "useEnvironmentProviders"
  | "useSdk"
  | "experimental_useBranches"
  | "experimental_useCheckoutState"
  | "experimental_useThreadVoice"
  | "experimental_useProviders"
  | "experimental_useCodeTheme"
  | "experimental_copyToClipboard"
  | "experimental_saveFile"
> {
  return {
    definePluginApp,
    useRpc<
      Contract extends PluginRpcContract = PluginRpcContract,
    >(): PluginRpcClient<Contract> {
      return useSlotEnv("useRpc").rpcClient as PluginRpcClient<Contract>;
    },
    useRealtime: useTestRealtime,
    useRealtimeConnectionState(): PluginRealtimeConnectionState {
      const store = useSlotEnv("useRealtimeConnectionState").realtimeConnection;
      return useSyncExternalStore(
        store.subscribe,
        store.getSnapshot,
        store.getSnapshot,
      );
    },
    useSettings(): PluginSettingsState {
      return useSlotEnv("useSettings").settingsState;
    },
    useRoomContext(): RoomContext {
      return useSlotEnv("useRoomContext").bbContext;
    },
    useBbContext(): RoomContext {
      return useSlotEnv("useBbContext").bbContext;
    },
    experimental_usePluginId(): string {
      return useSlotEnv("experimental_usePluginId").pluginId;
    },
    experimental_useQuestionFormHost(): ExperimentalQuestionFormHost {
      return useSlotEnv("experimental_useQuestionFormHost").questionFormHost;
    },
    useRoomNavigate(): RoomNavigate {
      return useSlotEnv("useRoomNavigate").navigate;
    },
    experimental_useAppPanel(): ExperimentalAppPanel {
      return useSlotEnv("experimental_useAppPanel").appPanel;
    },
    experimental_useFixedTabTarget: useTestFixedTabTarget,
    useComposer(): PluginComposerApi {
      const composer = useSlotEnv("useComposer").composer;
      useSyncExternalStore(
        composer.subscribe,
        composer.getVersionSnapshot,
        composer.getVersionSnapshot,
      );
      return composer.api;
    },
    useComposers(): readonly PluginComposerApi[] {
      const composer = useSlotEnv("useComposers").composer;
      useSyncExternalStore(
        composer.subscribe,
        composer.getVersionSnapshot,
        composer.getVersionSnapshot,
      );
      return composer.apiList;
    },
    useComposerView: useTestComposerView,
    useEnvironmentProviders(): PluginEnvironmentProvidersState {
      return useSlotEnv("useEnvironmentProviders").environmentProviders;
    },
    useSdk(): PluginBrowserRoomSdk {
      return useSlotEnv("useSdk").sdk;
    },
    experimental_useBranches(): BranchesState {
      return useSlotEnv("experimental_useBranches").branchesState;
    },
    experimental_useCheckoutState(): CheckoutState {
      return useSlotEnv("experimental_useCheckoutState").checkoutState;
    },
    experimental_useThreadVoice(): ExperimentalThreadVoice {
      return useSlotEnv("experimental_useThreadVoice").threadVoice;
    },
    experimental_useProviders(): PluginProvidersState {
      return useSlotEnv("experimental_useProviders").providers;
    },
    experimental_useCodeTheme(): PluginCodeThemeState {
      return useSlotEnv("experimental_useCodeTheme").codeTheme;
    },
    experimental_copyToClipboard(
      content: ExperimentalClipboardContent,
    ): Promise<boolean> {
      return writeTestClipboard(content);
    },
    experimental_saveFile(): Promise<ExperimentalSaveFileOutcome> {
      return Promise.resolve("started");
    },
  };
}

function createSidebarRuntimeEntries(): Pick<
  PluginSdkApp,
  | "experimental_useSidebarThreads"
  | "experimental_useSidebarThreadIds"
  | "experimental_useSidebarThreadActions"
  | "experimental_useThreadActions"
  | "experimental_useArchiveEnvironmentThreads"
  | "experimental_useThreadActionRegistrations"
  | "experimental_useSidebarThreadSplit"
  | "useSidebarThreadDraft"
  | "useSidebarThreadDraftIds"
  | "useSidebarThreadRowStatus"
  | "useSidebarThreadRowStatuses"
  | "useSidebarSplitLayout"
  | "useSidebarThreadShortcut"
  | "experimental_useSidebarThreadPullRequest"
> {
  return {
    experimental_useSidebarThreads(): PluginSidebarThreadsState {
      return useSlotEnv("experimental_useSidebarThreads").sidebarThreads;
    },
    experimental_useSidebarThreadIds: useTestSidebarThreadIds,
    experimental_useSidebarThreadActions(): PluginSidebarThreadActions {
      return useSlotEnv("experimental_useSidebarThreadActions").sidebarActions;
    },
    experimental_useThreadActions(
      thread: PluginThreadActionTarget,
      options?: PluginThreadActionsOptions,
    ): readonly PluginThreadActionEntry[] {
      return useResolvedThreadActions(
        "experimental_useThreadActions",
        thread,
        options,
      );
    },
    experimental_useArchiveEnvironmentThreads(): (
      environmentId: string,
    ) => Promise<void> {
      const archiveCalls = useSlotEnv(
        "experimental_useArchiveEnvironmentThreads",
      ).environmentArchiveCalls;
      return useCallback(
        async (environmentId: string) => {
          archiveCalls.push(environmentId);
        },
        [archiveCalls],
      );
    },
    experimental_useThreadActionRegistrations(): readonly PluginThreadActionRegistrationInfo[] {
      return useSlotEnv("experimental_useThreadActionRegistrations")
        .threadActionRegistrations;
    },
    experimental_useSidebarThreadSplit(threadId): PluginSidebarThreadSplit {
      const env = useSlotEnv("experimental_useSidebarThreadSplit");
      return useMemo(
        () => ({
          splitProps: {
            onPointerDown: () => {
              env.sidebarActionCalls.push({ method: "open", threadId });
            },
          },
          isAvailable: true,
          layout: null,
        }),
        [env, threadId],
      );
    },
    useSidebarThreadDraft(threadId): PluginSidebarThreadDraftState {
      const env = useSlotEnv("useSidebarThreadDraft");
      return useMemo(
        () => ({
          hasUnsubmittedDraft: env.sidebarDraftThreadIds.has(threadId),
        }),
        [env, threadId],
      );
    },
    useSidebarThreadDraftIds(): ReadonlySet<string> {
      return useSlotEnv("useSidebarThreadDraftIds").sidebarDraftThreadIds;
    },
    useSidebarThreadRowStatus(threadId): PluginSidebarThreadRowStatus | null {
      return (
        useSlotEnv("useSidebarThreadRowStatus").sidebarRowStatuses.get(
          threadId,
        ) ?? null
      );
    },
    useSidebarThreadRowStatuses(): ReadonlyMap<
      string,
      PluginSidebarThreadRowStatus
    > {
      return useSlotEnv("useSidebarThreadRowStatuses").sidebarRowStatuses;
    },
    useSidebarSplitLayout(): PluginSidebarSplitLayout | null {
      return useSlotEnv("useSidebarSplitLayout").sidebarSplitLayout;
    },
    useSidebarThreadShortcut(threadId): PluginSidebarThreadShortcut | null {
      return (
        useSlotEnv("useSidebarThreadShortcut").sidebarShortcuts.get(threadId) ??
        null
      );
    },
    experimental_useSidebarThreadPullRequest(
      threadId,
    ): PluginSidebarThreadPullRequestState {
      const env = useSlotEnv("experimental_useSidebarThreadPullRequest");
      return useMemo(
        () => ({
          isLoading: false,
          pullRequest: env.sidebarPullRequests.get(threadId) ?? null,
        }),
        [env, threadId],
      );
    },
  };
}

function createComponentRuntimeEntries(): Pick<
  PluginSdkApp,
  | "ThreadChat"
  | "Markdown"
  | "experimental_FileLink"
  | "experimental_Icon"
  | "experimental_ProviderIcon"
  | "UrlLink"
  | "experimental_NewThreadComposer"
  | "experimental_VoiceInputTextarea"
  | "experimental_ProviderModelPicker"
  | "experimental_PermissionModePicker"
  | "experimental_BranchPicker"
  | "experimental_SourceCode"
  | "experimental_Diff"
  | "experimental_ThreadActionsMenu"
  | "experimental_ThreadActionsContextMenu"
  | "experimental_THREAD_ACTION_GROUPS"
  | "ThreadTitle"
  | "experimental_ThreadStatusGlyph"
> {
  return {
    ThreadChat: TestThreadChat,
    Markdown: TestMarkdown,
    experimental_FileLink: TestFileLink,
    experimental_Icon: ({ name, fallback, ...props }) => (
      <span {...props} data-icon={name} data-icon-fallback={fallback} />
    ),
    experimental_ProviderIcon: ({
      providerKind,
      provider,
      fallback,
      ...props
    }) => (
      <span
        {...props}
        data-provider-kind={providerKind}
        data-provider-id={provider.id}
        data-provider-logo={provider.logoUrl ?? undefined}
        data-provider-glyph={
          (typeof provider.icon === "string"
            ? provider.icon
            : provider.icon?.glyph) ?? undefined
        }
        data-provider-tint={
          provider.strings?.iconTint == null
            ? undefined
            : JSON.stringify(provider.strings.iconTint)
        }
        data-provider-fallback={fallback}
      />
    ),
    UrlLink: TestUrlLink,
    experimental_NewThreadComposer: TestNewThreadComposer,
    experimental_VoiceInputTextarea: TestVoiceInputTextarea,
    experimental_ProviderModelPicker: TestProviderModelPicker,
    experimental_PermissionModePicker: TestPermissionModePicker,
    experimental_BranchPicker: TestBranchPicker,
    experimental_SourceCode: TestSourceCode,
    experimental_Diff: TestDiff,
    experimental_ThreadActionsMenu: TestThreadActionsMenu,
    experimental_ThreadActionsContextMenu: TestThreadActionsContextMenu,
    experimental_THREAD_ACTION_GROUPS,
    ThreadTitle: TestThreadTitle,
    experimental_ThreadStatusGlyph: TestThreadStatusGlyph,
  };
}

export function createTestPluginSdkAppBase() {
  return {
    ...createCoreRuntimeEntries(),
    ...createSidebarRuntimeEntries(),
    ...createComponentRuntimeEntries(),
  };
}
