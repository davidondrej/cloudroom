import type { RenderResult } from "@testing-library/react";
import type { ReactNode } from "react";
import type {
  BranchesState,
  CheckoutState,
  ComposerAttachment,
  ComposerCustomization,
  ComposerDraftSnapshot,
  ComposerMention,
  ComposerSelection,
  ComposerSubmitOptions,
  ExperimentalAppOverlayRegistration,
  ExperimentalAppPanel,
  ExperimentalClipboardContent,
  ExperimentalCodeFenceRendererRegistration,
  ExperimentalIconRegistration,
  ExperimentalOpenFixedTabOptions,
  ExperimentalPluginBrowserToolbarActionRegistration,
  ExperimentalProjectActionRegistration,
  ExperimentalQuestionFormHost,
  ExperimentalThreadVoice,
  ExperimentalFileOpenOptions,
  JsonValue,
  PluginAppDefinition,
  PluginBrowserRoomSdk,
  PluginCodeThemeState,
  PluginComposerApi,
  PluginComposerMention,
  PluginComposerScope,
  PluginComposerTextEffect,
  PluginComposerThreadRowStatus,
  PluginContentScriptRegistration,
  PluginDiffRendererRegistration,
  PluginEnvironmentProviderInputsRegistration,
  PluginEnvironmentProvidersState,
  PluginFileOpenerRegistration,
  PluginHomepageSectionRegistration,
  PluginMachineProviderInputsRegistration,
  PluginMessageActionRegistration,
  PluginMessageDirectiveRegistration,
  PluginNavPanelRegistration,
  PluginNewThreadPanelActionRegistration,
  PluginPendingInteractionRegistration,
  PluginProvidersState,
  PluginRealtimeConnectionState,
  PluginRpcClient,
  PluginRpcContract,
  PluginRpcResult,
  PluginSettingsSectionRegistration,
  PluginSettingsState,
  PluginSidebarFooterActionRegistration,
  PluginSidebarPullRequest,
  PluginSidebarSplitLayout,
  PluginSidebarThreadActions,
  PluginSidebarThreadRowStatus,
  PluginSidebarThreadShortcut,
  PluginSidebarThreadsState,
  PluginSourceCodeRendererRegistration,
  PluginThreadActionEntry,
  PluginThreadActionRegistration,
  PluginThreadActionRegistrationInfo,
  PluginThreadActionTarget,
  PluginThreadHeaderActionRegistration,
  PluginThreadListRegistration,
  PluginThreadPanelActionRegistration,
  PluginTimelineRendererRegistration,
  RoomContext,
  RoomNavigate,
  StandardSchemaV1InferInput,
} from "@cloudroom/plugin-sdk";
import type {
  CollectedExperimentalSidebarFooterItem,
  CollectedPluginProviderIconRegistration,
} from "../../internal/plugin-app-collector.js";

export interface RpcCall {
  method: string;
  input: unknown;
}

/** Recorded `useSdk()` invocation with dot-joined path and arguments. */
export interface SdkCall {
  method: string;
  args: unknown[];
}

export type PluginSdkFakeTree<T> = {
  [Key in keyof T]?: T[Key] extends (...args: never[]) => unknown
    ? T[Key]
    : PluginSdkFakeTree<T[Key]>;
};

/** Partial nested fake tree for `useSdk()`. */
export type PluginSdkTestFakes = PluginSdkFakeTree<PluginBrowserRoomSdk>;

export type NavigateCall =
  | {
      method: "toThread";
      threadId: string;
      options?: Parameters<RoomNavigate["toThread"]>[1];
    }
  | { method: "toProject"; projectId: string }
  | {
      method: "toPluginPanel";
      path: string;
      options?: { subPath?: string; replace?: boolean };
    }
  | {
      method: "toCompose";
      options?: Parameters<RoomNavigate["toCompose"]>[0];
    }
  | {
      method: "openThreadPanel";
      options: Parameters<RoomNavigate["openThreadPanel"]>[0];
    }
  | { method: "openUrl"; url: string }
  | { method: "experimental_openAddProject" }
  | {
      method: "experimental_openFilePreview";
      options: ExperimentalFileOpenOptions;
    }
  | {
      method: "experimental_openFileExternally";
      options: ExperimentalFileOpenOptions;
    }
  | {
      method: "experimental_openTerminal";
      options: Parameters<RoomNavigate["experimental_openTerminal"]>[0];
    };

export interface ExperimentalFixedTabOpenCall {
  surface: ExperimentalOpenFixedTabOptions<JsonValue>["surface"];
  panelId: string;
  tabId: string;
  target?: JsonValue;
}

export interface ComposerLog {
  readonly text: string;
  readonly draft: ComposerDraftSnapshot;
  readonly key: string;
  readonly scope: PluginComposerScope;
  readonly selection: ComposerSelection | null;
  readonly attachmentCount: number;
  textEffect: PluginComposerTextEffect | null;
  textEffectCalls: Array<PluginComposerTextEffect | null>;
  inputLocked: boolean;
  inputLockCalls: boolean[];
  quotes: string[];
  mentions: PluginComposerMention[];
  focusCount: number;
  submits: ComposerSubmitOptions[];
  selections: ComposerSelection[];
}

export type TestThreadActionsResolver = (
  thread: PluginThreadActionTarget,
  options: { requestRename(threadId: string): void },
) => readonly PluginThreadActionEntry[];

export interface SidebarActionCallRecord {
  method: keyof PluginSidebarThreadActions;
  threadId?: string;
  environmentId?: string;
  options?: Record<string, unknown>;
  title?: string;
  pinned?: boolean;
  read?: boolean;
}

export type TestClipboard = (
  content: ExperimentalClipboardContent,
) => Promise<boolean>;

export interface CapturedPluginApp {
  homepageSections: PluginHomepageSectionRegistration[];
  settingsSections: PluginSettingsSectionRegistration[];
  appOverlays: ExperimentalAppOverlayRegistration[];
  navPanels: PluginNavPanelRegistration[];
  threadPanelActions: PluginThreadPanelActionRegistration[];
  newThreadPanelActions: PluginNewThreadPanelActionRegistration[];
  composerCustomizations: ComposerCustomization[];
  pendingInteractions: PluginPendingInteractionRegistration[];
  sidebarFooterActions: PluginSidebarFooterActionRegistration[];
  experimentalSidebarFooterItems: CollectedExperimentalSidebarFooterItem[];
  threadLists: PluginThreadListRegistration[];
  threadHeaderActions: PluginThreadHeaderActionRegistration[];
  threadActions: PluginThreadActionRegistration<unknown>[];
  projectActions: ExperimentalProjectActionRegistration[];
  browserToolbarActions: ExperimentalPluginBrowserToolbarActionRegistration[];
  fileOpeners: PluginFileOpenerRegistration[];
  sourceCodeRenderers: PluginSourceCodeRendererRegistration[];
  diffRenderers: PluginDiffRendererRegistration[];
  messageDirectives: PluginMessageDirectiveRegistration[];
  codeFenceRenderers: ExperimentalCodeFenceRendererRegistration[];
  messageActions: PluginMessageActionRegistration[];
  providerIcons: CollectedPluginProviderIconRegistration[];
  icons: ExperimentalIconRegistration[];
  timelineRenderers: PluginTimelineRendererRegistration[];
  environmentProviderInputs: PluginEnvironmentProviderInputsRegistration[];
  machineProviderInputs: PluginMachineProviderInputsRegistration[];
  contentScripts: PluginContentScriptRegistration[];
}

export type PluginAppModule = { default: unknown };

export type PluginAppSource =
  | PluginAppDefinition
  | PluginAppModule
  | (() => Promise<PluginAppDefinition | PluginAppModule>);

export interface ContentScriptTestMountOptions {
  pluginId: string;
  generation?: number;
  omitExperimentalThreadRowStatus?: boolean;
  experimental_copyToClipboard?: TestClipboard;
}

export interface ContentScriptThreadRowStatusCall {
  threadId: string;
  status: PluginComposerThreadRowStatus | null;
}

export interface MountedPluginContentScripts {
  inspection: {
    readonly mountedIds: readonly string[];
    readonly signal: AbortSignal;
    readonly disposed: boolean;
    readonly threadRowStatusCalls: readonly ContentScriptThreadRowStatusCall[];
    getThreadRowStatus(threadId: string): PluginComposerThreadRowStatus | null;
    readonly experimental_clipboardWrites: readonly ExperimentalClipboardContent[];
  };
  lifecycle: {
    dispose(): Promise<void>;
  };
}

export type PluginRpcTestHandlers<Contract extends PluginRpcContract> = {
  [Method in keyof Contract]: (
    input: StandardSchemaV1InferInput<Contract[Method]["input"]>,
  ) =>
    | PluginRpcResult<Contract[Method]>
    | Promise<PluginRpcResult<Contract[Method]>>;
};

export interface RenderSlotOptions<
  Contract extends PluginRpcContract = PluginRpcContract,
> {
  rpc?: PluginRpcTestHandlers<Contract>;
  settings?: Record<string, string | number | boolean>;
  context?: { projectId?: string | null; threadId?: string | null };
  pluginId?: string;
  realtimeConnectionState?: PluginRealtimeConnectionState;
  composer?: {
    text?: string;
    mentions?: readonly ComposerMention[];
    scope?: PluginComposerScope;
    attachmentCount?: number;
    attachments?: readonly ComposerAttachment[];
    layout?: "expanded" | "compact";
    isRunning?: boolean;
    isSubmitting?: boolean;
    selection?: ComposerSelection;
    submittingBlockedReason?: string | null;
  };
  sidebarThreads?: Partial<PluginSidebarThreadsState>;
  providers?: Partial<PluginProvidersState>;
  codeTheme?: Partial<PluginCodeThemeState>;
  experimental_copyToClipboard?: TestClipboard;
  branchesState?: Partial<BranchesState>;
  checkoutState?: Partial<CheckoutState>;
  threadVoice?: Partial<ExperimentalThreadVoice>;
  sidebarPullRequests?: Record<string, PluginSidebarPullRequest>;
  sidebarDraftThreadIds?: readonly string[];
  sidebarRowStatuses?: Record<string, PluginSidebarThreadRowStatus>;
  sidebarShortcuts?: Record<string, PluginSidebarThreadShortcut>;
  sidebarSplitLayout?: PluginSidebarSplitLayout;
  threadActions?: TestThreadActionsResolver;
  threadActionRegistrations?: readonly PluginThreadActionRegistrationInfo[];
  environmentProviders?: Partial<PluginEnvironmentProvidersState>;
  sdk?: PluginSdkTestFakes;
  openThreadPanel?: (
    options: Parameters<RoomNavigate["openThreadPanel"]>[0],
  ) => boolean;
  openUrl?: (url: string) => boolean;
  openFilePreview?: (options: ExperimentalFileOpenOptions) => boolean;
  openFileExternally?: (options: ExperimentalFileOpenOptions) => boolean;
  openTerminal?: (
    options: Parameters<RoomNavigate["experimental_openTerminal"]>[0],
  ) => boolean;
  experimental_openFixedTab?: (call: ExperimentalFixedTabOpenCall) => boolean;
  experimental_fixedTabTarget?: {
    panelId: string;
    tabId: string;
    target: JsonValue;
  };
}

export interface RenderedSlotBehaviorDrivers {
  emitRealtime(channel: string, payload: unknown): Promise<void>;
  setRealtimeConnectionState(
    state: PluginRealtimeConnectionState,
  ): Promise<void>;
  setComposerText(text: string): Promise<void>;
  setComposerScope(scope: PluginComposerScope): Promise<void>;
}

export interface RenderedSlotInspectionState {
  readonly rpcCalls: RpcCall[];
  readonly navigateCalls: NavigateCall[];
  readonly experimental_fixedTabOpenCalls: ExperimentalFixedTabOpenCall[];
  /** @internal Every `experimental_useSidebarThreadActions()` call, in order; kept for plugins built against older SDKs. */
  readonly sidebarActionCalls: SidebarActionCallRecord[];
  readonly experimental_environmentArchiveCalls: string[];
  readonly sdkCalls: SdkCall[];
  readonly experimental_clipboardWrites: ExperimentalClipboardContent[];
  readonly composer: ComposerLog;
}

export interface RenderedSlotLifecycleControls {
  rerender(ui: ReactNode): void;
  unmount(): void;
}

export interface RenderedSlot
  extends
    RenderResult,
    RenderedSlotBehaviorDrivers,
    RenderedSlotInspectionState {
  readonly behavior: RenderedSlotBehaviorDrivers;
  readonly inspection: RenderedSlotInspectionState;
  readonly lifecycle: RenderedSlotLifecycleControls;
}

export interface TestComposerStore {
  api: PluginComposerApi;
  apiList: readonly PluginComposerApi[];
  getAttachmentCount(): number;
  getLayout(): "expanded" | "compact";
  getRun(): { isRunning: boolean; isSubmitting: boolean };
  getScope(): PluginComposerScope;
  getText(): string;
  getVersionSnapshot(): number;
  subscribe(listener: () => void): () => void;
}

export interface TestRealtimeConnectionStore {
  getSnapshot(): PluginRealtimeConnectionState;
  subscribe(listener: () => void): () => void;
  setState(state: PluginRealtimeConnectionState): void;
}

export interface TestFixedTabTargetStore {
  clear(sequence: number): void;
  getSnapshot(): {
    panelId: string;
    sequence: number;
    tabId: string;
    target: JsonValue;
  } | null;
  subscribe(listener: () => void): () => void;
}

export interface SlotEnv {
  rpcClient: PluginRpcClient;
  rpcCalls: RpcCall[];
  realtimeHandlers: Map<string, Set<(payload: unknown) => void>>;
  realtimeConnection: TestRealtimeConnectionStore;
  settingsState: PluginSettingsState;
  bbContext: RoomContext;
  pluginId: string;
  questionFormHost: ExperimentalQuestionFormHost;
  navigate: RoomNavigate;
  navigateCalls: NavigateCall[];
  appPanel: ExperimentalAppPanel;
  experimental_fixedTabOpenCalls: ExperimentalFixedTabOpenCall[];
  fixedTabTarget: TestFixedTabTargetStore;
  composer: TestComposerStore;
  composerLog: ComposerLog;
  sidebarThreads: PluginSidebarThreadsState;
  sidebarActions: PluginSidebarThreadActions;
  sidebarActionCalls: SidebarActionCallRecord[];
  environmentArchiveCalls: string[];
  threadActions: TestThreadActionsResolver;
  threadActionRegistrations: readonly PluginThreadActionRegistrationInfo[];
  sidebarPullRequests: ReadonlyMap<string, PluginSidebarPullRequest>;
  sidebarDraftThreadIds: ReadonlySet<string>;
  sidebarRowStatuses: ReadonlyMap<string, PluginSidebarThreadRowStatus>;
  sidebarShortcuts: ReadonlyMap<string, PluginSidebarThreadShortcut>;
  sidebarSplitLayout: PluginSidebarSplitLayout | null;
  environmentProviders: PluginEnvironmentProvidersState;
  sdk: PluginBrowserRoomSdk;
  sdkCalls: SdkCall[];
  providers: PluginProvidersState;
  codeTheme: PluginCodeThemeState;
  branchesState: BranchesState;
  checkoutState: CheckoutState;
  threadVoice: ExperimentalThreadVoice;
}
