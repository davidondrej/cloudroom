import type { RoomPluginApi } from "@cloudroom/plugin-sdk";
import {
  buildAgentsApi,
  buildUiApi,
  evaluateFakeAgentConfiguration,
  invokeFakeAgentTool,
  settlePendingInteraction,
} from "./fake-host/agents-and-ui.js";
import {
  buildEventsAndCoreApis,
  buildRegistrationsView,
  disposeFakeHost,
  emitFakeThreadEvent,
  runInstallHandlers,
} from "./fake-host/events-and-lifecycle.js";
import {
  buildHttpApi,
  buildRealtimeApi,
  dispatchFakeHttp,
  openFakeWebSocket,
} from "./fake-host/http-and-ws.js";
import {
  buildAiServicesApi,
  buildEnvironmentsAndMachinesApis,
  buildHostsApi,
  buildProvidersApi,
  emitFakeHostSignal,
  emitFakeHostWorkerExit,
  resolveFakeProviderEnv,
  resolveFakeProviderEnvHealth,
} from "./fake-host/providers-and-hosts.js";
import {
  buildBackgroundApi,
  buildCliApi,
  buildRpcApi,
  executeFakeCli,
  executeFakeSchedule,
  invokeFakeRpc,
  startFakeService,
} from "./fake-host/rpc-and-cli.js";
import { createFakeHostState, type FakeHostState } from "./fake-host/state.js";
import {
  applySettingsUpdate,
  buildSettingsApi,
  buildStorageApi,
} from "./fake-host/storage-and-settings.js";
import type {
  CreateFakePluginHostOptions,
  FakePluginHarness,
  FakePluginHost,
  FakePluginPersistentState,
} from "./fake-host/types.js";

export {
  PluginContextStaleError,
  type CreateFakePluginHostOptions,
  type ExperimentalFakeHostRpcCall,
  type ExperimentalFakeWebSocketRouteRecord,
  type ExperimentalFakeWebSocketSession,
  type FakeAgentToolRecord,
  type FakeCliRecord,
  type FakeHttpRouteRecord,
  type FakeLogEntry,
  type FakeLogLevel,
  type FakeMentionProviderRecord,
  type FakePluginBehaviorDrivers,
  type FakePluginHarness,
  type FakePluginHost,
  type FakePluginInspectionState,
  type FakePluginLifecycleControls,
  type FakePluginRegistrations,
  type FakeRealtimeSignal,
  type FakeScheduleRecord,
  type FakeServiceRecord,
} from "./fake-host/types.js";

const disposerByHarness = new WeakMap<
  FakePluginHarness,
  (cleanupStorage: boolean) => Promise<void>
>();

function assemblePluginApi(state: FakeHostState): RoomPluginApi {
  const coreApis = buildEventsAndCoreApis(state);
  const infraApis = buildEnvironmentsAndMachinesApis(state);
  return {
    pluginId: state.pluginId,
    log: state.log,
    settings: buildSettingsApi(state),
    storage: buildStorageApi(state),
    http: buildHttpApi(state),
    rpc: buildRpcApi(state),
    realtime: buildRealtimeApi(state),
    background: buildBackgroundApi(state),
    cli: buildCliApi(state),
    agents: buildAgentsApi(state),
    providers: buildProvidersApi(state),
    ui: buildUiApi(state),
    events: coreApis.events,
    experimental_hooks: coreApis.experimental_hooks,
    experimental_environments: infraApis.experimental_environments,
    experimental_machines: infraApis.experimental_machines,
    experimental_serverAccess: infraApis.experimental_serverAccess,
    status: coreApis.status,
    server: coreApis.server,
    hosts: buildHostsApi(state),
    experimental_aiServices: buildAiServicesApi(state),
    experimental_telemetry: coreApis.experimental_telemetry,
    get sdk() {
      state.assertLive();
      return state.sdk;
    },
    onDispose(hook) {
      state.assertLive();
      state.disposeHooks.push(hook);
    },
    onInstall(handler) {
      state.assertLive();
      if (typeof handler !== "function") {
        throw new Error("onInstall expects a function");
      }
      state.installHandlers.push(handler);
    },
  };
}

function assembleHarness(state: FakeHostState): FakePluginHarness {
  const registrations = buildRegistrationsView(state);
  const harness: FakePluginHarness = {
    get behavior() {
      return this;
    },
    get inspection() {
      return this;
    },
    get lifecycle() {
      return this;
    },
    pluginId: state.pluginId,
    logEntries: state.logEntries,
    realtimeSignals: state.realtimeSignals,
    needsConfigurationMessages: state.needsConfigurationMessages,
    get recheckCount() {
      return state.requestedDrains;
    },
    sharedPortDeclarations: state.sharedPortDeclarations,
    experimental_hostRpcCalls: state.hostRpcCalls,
    sdk: state.sdkHarness,
    registrations,
    get pendingInteractions() {
      return [...state.pendingInteractions].map(([id, entry]) => ({
        id,
        ...entry.request,
      }));
    },
    experimental_emitHostWorkerExit: (hostId) =>
      emitFakeHostWorkerExit(state, hostId),
    experimental_emitHostSignal: (hostId, signal, payload) =>
      emitFakeHostSignal(state, hostId, signal, payload),
    submitInteraction: (id, value) =>
      settlePendingInteraction(state, id, { outcome: "submitted", value }),
    cancelInteraction: (id) =>
      settlePendingInteraction(state, id, {
        outcome: "cancelled",
        reason: "user",
      }),
    setSettings: (values) => applySettingsUpdate(state, values),
    callRpc: (method, input, options) =>
      invokeFakeRpc(state, method, input, options),
    runCli: (argv, ctx) => executeFakeCli(state, argv, ctx),
    fetchHttp: (method, path, init) =>
      dispatchFakeHttp(state, method, path, init),
    experimental_openWebSocket: (path, init) =>
      openFakeWebSocket(state, path, init),
    runService: (name) => startFakeService(state, name),
    runSchedule: (name) => executeFakeSchedule(state, name),
    emitThreadEvent: (event, payload) =>
      emitFakeThreadEvent(state, event, payload),
    callAgentTool: (name, input, ctx) =>
      invokeFakeAgentTool(state, name, input, ctx),
    resolveAgentConfiguration: (context) =>
      evaluateFakeAgentConfiguration(state, context),
    resolveProviderEnv: (providerId, context) =>
      resolveFakeProviderEnv(state, providerId, context),
    resolveProviderEnvHealth: (providerId, context) =>
      resolveFakeProviderEnvHealth(state, providerId, context),
    async reload(factory) {
      state.assertLive();
      const replacement = assembleFakePluginHost(
        state.options,
        state.persistent,
      );
      try {
        await factory(replacement.bb);
      } catch (error) {
        await disposerByHarness.get(replacement.harness)?.(false);
        throw error;
      }
      await disposeFakeHost(state, false);
      return replacement;
    },
    dispose: () => disposeFakeHost(state, true),
    install: () => runInstallHandlers(state),
  };

  disposerByHarness.set(harness, (cleanupStorage) =>
    disposeFakeHost(state, cleanupStorage),
  );
  return harness;
}

function assembleFakePluginHost(
  options: CreateFakePluginHostOptions,
  sharedState?: FakePluginPersistentState,
): FakePluginHost {
  const state = createFakeHostState(options, sharedState);
  return {
    bb: assemblePluginApi(state),
    harness: assembleHarness(state),
  };
}

/**
 * Create an in-process fake plugin host implementing `RoomPluginApi` plus a
 * deterministic `harness` for unit-testing plugin backend modules.
 */
export function createFakePluginHost(
  options: CreateFakePluginHostOptions = {},
): FakePluginHost {
  return assembleFakePluginHost(options);
}
