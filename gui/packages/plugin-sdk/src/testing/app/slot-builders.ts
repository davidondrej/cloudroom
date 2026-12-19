import type {
  ExperimentalAppPanel,
  ExperimentalClipboardContent,
  JsonValue,
  PluginRealtimeConnectionState,
  PluginRpcClient,
  PluginSidebarThreadActions,
  RoomNavigate,
} from "@cloudroom/plugin-sdk";
import {
  createTestComposerHarness,
  type TestComposerHarness,
} from "./composer-harness.js";
import {
  captureClipboardWrites,
  createBrowserSdkFake,
  strictJsonRoundTrip,
} from "./json-and-clipboard.js";
import {
  EMPTY_THREAD_ACTION_REGISTRATIONS,
  EMPTY_THREAD_ACTIONS,
} from "./slot-env-context.js";
import type {
  ExperimentalFixedTabOpenCall,
  NavigateCall,
  RenderSlotOptions,
  RpcCall,
  SdkCall,
  SidebarActionCallRecord,
  SlotEnv,
  TestFixedTabTargetStore,
  TestRealtimeConnectionStore,
} from "./types.js";

function createRpcBackend(options: RenderSlotOptions<never>): {
  rpcClient: PluginRpcClient;
  rpcCalls: RpcCall[];
} {
  const rpcCalls: RpcCall[] = [];
  const handlers = (options.rpc ?? {}) as Record<
    string,
    (input: unknown) => unknown
  >;
  const rpcClient: PluginRpcClient = {
    async call(method, input) {
      const wireInput =
        input === undefined
          ? null
          : strictJsonRoundTrip(input, `rpc "${method}" input`, true);
      rpcCalls.push({ method, input: wireInput });
      const handler = handlers[method];
      if (handler === undefined) {
        throw new Error(
          `no rpc handler for "${method}" — add it to renderSlot options.rpc`,
        );
      }
      const output = await handler(wireInput);
      return strictJsonRoundTrip(output, `rpc "${method}" result`);
    },
  };
  return { rpcClient, rpcCalls };
}

function createRealtimeBackend(
  initialState: PluginRealtimeConnectionState | undefined,
): {
  handlers: Map<string, Set<(payload: unknown) => void>>;
  connection: TestRealtimeConnectionStore;
} {
  let state: PluginRealtimeConnectionState = initialState ?? "connected";
  const listeners = new Set<() => void>();
  return {
    handlers: new Map(),
    connection: {
      getSnapshot: () => state,
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      setState(next) {
        if (next === state) return;
        state = next;
        for (const listener of listeners) listener();
      },
    },
  };
}

function createAppPanelBackend(options: RenderSlotOptions<never>): {
  appPanel: ExperimentalAppPanel;
  fixedTabTarget: TestFixedTabTargetStore;
  openCalls: ExperimentalFixedTabOpenCall[];
} {
  const openCalls: ExperimentalFixedTabOpenCall[] = [];
  const listeners = new Set<() => void>();
  let snapshot =
    options.experimental_fixedTabTarget === undefined
      ? null
      : {
          panelId: options.experimental_fixedTabTarget.panelId,
          sequence: 1,
          tabId: options.experimental_fixedTabTarget.tabId,
          target: strictJsonRoundTrip(
            options.experimental_fixedTabTarget.target,
            "fixed tab target",
          ),
        };

  const fixedTabTarget: TestFixedTabTargetStore = {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    clear(sequence) {
      if (snapshot?.sequence !== sequence) return;
      snapshot = null;
      for (const listener of listeners) listener();
    },
  };

  const appPanel: ExperimentalAppPanel = {
    openFixedTab(panelOptions) {
      let target: JsonValue | undefined;
      if (panelOptions.target !== undefined) {
        try {
          target = strictJsonRoundTrip(
            panelOptions.target,
            "fixed tab open target",
          );
        } catch {
          return false;
        }
        if (panelOptions.tab.experimental_target === undefined) return false;
        try {
          if (!panelOptions.tab.experimental_target.validate(target)) {
            return false;
          }
        } catch {
          return false;
        }
      }
      const call: ExperimentalFixedTabOpenCall = {
        surface: panelOptions.surface,
        panelId: panelOptions.tab.panelId,
        tabId: panelOptions.tab.id,
        ...(target === undefined ? {} : { target }),
      };
      openCalls.push(call);
      const accepted = options.experimental_openFixedTab?.(call) ?? false;
      if (accepted && target !== undefined) {
        snapshot = {
          panelId: panelOptions.tab.panelId,
          sequence: (snapshot?.sequence ?? 0) + 1,
          tabId: panelOptions.tab.id,
          target,
        };
        for (const listener of listeners) listener();
      }
      return accepted;
    },
  };

  return { appPanel, fixedTabTarget, openCalls };
}

function createNavigationBackend(options: RenderSlotOptions<never>): {
  navigate: RoomNavigate;
  navigateCalls: NavigateCall[];
} {
  const navigateCalls: NavigateCall[] = [];
  const navigate: RoomNavigate = {
    toThread(threadId, threadOptions) {
      navigateCalls.push({
        method: "toThread",
        threadId,
        ...(threadOptions !== undefined ? { options: threadOptions } : {}),
      });
    },
    toProject(projectId) {
      navigateCalls.push({ method: "toProject", projectId });
    },
    toPluginPanel(path, panelOptions) {
      navigateCalls.push({
        method: "toPluginPanel",
        path,
        ...(panelOptions !== undefined ? { options: panelOptions } : {}),
      });
    },
    toCompose(composeOptions) {
      navigateCalls.push({
        method: "toCompose",
        ...(composeOptions !== undefined ? { options: composeOptions } : {}),
      });
    },
    openThreadPanel(panelOptions) {
      navigateCalls.push({ method: "openThreadPanel", options: panelOptions });
      return options.openThreadPanel?.(panelOptions) ?? false;
    },
    openUrl(url) {
      navigateCalls.push({ method: "openUrl", url });
      return options.openUrl?.(url) ?? false;
    },
    experimental_openAddProject() {
      navigateCalls.push({ method: "experimental_openAddProject" });
      return false;
    },
    experimental_openFilePreview(fileOptions) {
      navigateCalls.push({
        method: "experimental_openFilePreview",
        options: fileOptions,
      });
      return options.openFilePreview?.(fileOptions) ?? false;
    },
    experimental_openFileExternally(fileOptions) {
      navigateCalls.push({
        method: "experimental_openFileExternally",
        options: fileOptions,
      });
      return options.openFileExternally?.(fileOptions) ?? false;
    },
    async experimental_openTerminal(terminalOptions) {
      navigateCalls.push({
        method: "experimental_openTerminal",
        options: terminalOptions,
      });
      return options.openTerminal?.(terminalOptions) ?? false;
    },
  };
  return { navigate, navigateCalls };
}

function createSidebarActionsRecorder(): {
  sidebarActions: PluginSidebarThreadActions;
  sidebarActionCalls: SidebarActionCallRecord[];
} {
  const sidebarActionCalls: SidebarActionCallRecord[] = [];
  const sidebarActions: PluginSidebarThreadActions = {
    open(threadId, openOptions) {
      sidebarActionCalls.push({
        method: "open",
        threadId,
        ...(openOptions ? { options: { ...openOptions } } : {}),
      });
    },
    openNewThread(newThreadOptions) {
      sidebarActionCalls.push({
        method: "openNewThread",
        ...(newThreadOptions ? { options: { ...newThreadOptions } } : {}),
      });
    },
    async setPinned(threadId, pinned) {
      sidebarActionCalls.push({ method: "setPinned", threadId, pinned });
    },
    async setRead(threadId, read) {
      sidebarActionCalls.push({ method: "setRead", threadId, read });
    },
    async rename(threadId, title) {
      sidebarActionCalls.push({ method: "rename", threadId, title });
    },
    archive(threadId) {
      sidebarActionCalls.push({ method: "archive", threadId });
    },
    async experimental_archiveEnvironmentThreads(environmentId) {
      sidebarActionCalls.push({
        method: "experimental_archiveEnvironmentThreads",
        environmentId,
      });
    },
    requestDelete(threadId) {
      sidebarActionCalls.push({ method: "requestDelete", threadId });
    },
  };
  return { sidebarActions, sidebarActionCalls };
}

export interface AssembledSlotEnv {
  readonly env: SlotEnv;
  readonly composer: TestComposerHarness;
  readonly clipboardWrites: ExperimentalClipboardContent[];
}

export function createTestSlotEnv(
  options: RenderSlotOptions<never>,
): AssembledSlotEnv {
  const projectId = options.context?.projectId ?? null;
  const threadId = options.context?.threadId ?? null;
  const { rpcClient, rpcCalls } = createRpcBackend(options);
  const realtime = createRealtimeBackend(options.realtimeConnectionState);
  const panel = createAppPanelBackend(options);
  const nav = createNavigationBackend(options);
  const sidebar = createSidebarActionsRecorder();
  const composer = createTestComposerHarness(options, projectId, threadId);
  const sdkCalls: SdkCall[] = [];
  const clipboardWrites = captureClipboardWrites(
    options.experimental_copyToClipboard,
  );

  const env: SlotEnv = {
    rpcClient,
    rpcCalls,
    realtimeHandlers: realtime.handlers,
    realtimeConnection: realtime.connection,
    settingsState: { values: options.settings, isLoading: false },
    bbContext: { projectId, threadId },
    pluginId: options.pluginId ?? "test-plugin",
    questionFormHost: {
      shortcuts: new Map(),
      registerChoiceHandler: () => () => {},
    },
    navigate: nav.navigate,
    navigateCalls: nav.navigateCalls,
    appPanel: panel.appPanel,
    experimental_fixedTabOpenCalls: panel.openCalls,
    fixedTabTarget: panel.fixedTabTarget,
    composer: composer.store,
    composerLog: composer.log,
    sidebarThreads: {
      experimental_archived:
        options.sidebarThreads?.experimental_archived ?? null,
      status: options.sidebarThreads?.status ?? "ready",
      threads: options.sidebarThreads?.threads ?? [],
      experimental_hosts: options.sidebarThreads?.experimental_hosts ?? [],
      projects: options.sidebarThreads?.projects ?? [],
      sections: options.sidebarThreads?.sections ?? [],
    },
    sidebarActions: sidebar.sidebarActions,
    sidebarActionCalls: sidebar.sidebarActionCalls,
    environmentArchiveCalls: [],
    threadActions: options.threadActions ?? EMPTY_THREAD_ACTIONS,
    threadActionRegistrations:
      options.threadActionRegistrations ?? EMPTY_THREAD_ACTION_REGISTRATIONS,
    sidebarPullRequests: new Map(
      Object.entries(options.sidebarPullRequests ?? {}),
    ),
    sidebarDraftThreadIds: new Set(options.sidebarDraftThreadIds ?? []),
    sidebarRowStatuses: new Map(
      Object.entries(options.sidebarRowStatuses ?? {}),
    ),
    sidebarShortcuts: new Map(Object.entries(options.sidebarShortcuts ?? {})),
    sidebarSplitLayout: options.sidebarSplitLayout ?? null,
    environmentProviders: {
      status: options.environmentProviders?.status ?? "ready",
      providers: options.environmentProviders?.providers ?? [],
    },
    sdk: createBrowserSdkFake(options.sdk ?? {}, sdkCalls),
    sdkCalls,
    providers: {
      status: options.providers?.status ?? "ready",
      providers: options.providers?.providers ?? [],
    },
    codeTheme: {
      mode: options.codeTheme?.mode ?? "light",
      name: options.codeTheme?.name ?? "pierre-light",
      theme: options.codeTheme?.theme ?? null,
    },
    branchesState: {
      branches: options.branchesState?.branches ?? [],
      remoteBranches: options.branchesState?.remoteBranches ?? [],
      isLoading: options.branchesState?.isLoading ?? false,
      refresh: options.branchesState?.refresh ?? (() => Promise.resolve()),
    },
    checkoutState: {
      isGit: true,
      unborn: false,
      detached: false,
      dirty: false,
      currentBranch: "main",
      operation: { kind: "none" },
      ...options.checkoutState,
    },
    threadVoice: {
      canStart: false,
      state: "idle",
      words: null,
      waveform: null,
      unsent: null,
      sentAt: null,
      start() {},
      send() {},
      cancel() {},
      ...options.threadVoice,
    },
  };

  return { env, composer, clipboardWrites };
}
