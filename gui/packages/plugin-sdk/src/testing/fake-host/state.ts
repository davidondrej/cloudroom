import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import type {
  PluginAgentConfiguration,
  PluginAgentConfigurationContext,
  PluginAgents,
  PluginAiServiceDeclaration,
  PluginHookHandler,
  PluginHookName,
  PluginLogger,
  PluginRpcError,
  PluginSettingDescriptors,
  PluginSettingValue,
  PluginThreadEventHandler,
  PluginThreadEventName,
  RoomPluginApi,
} from "@cloudroom/plugin-sdk";
import type { ServerAccessProviderDeclaration } from "../../backend-contract.js";
import type {
  NormalizedPluginEnvironmentComposition,
  NormalizedPluginEnvironmentProvider,
  NormalizedPluginMachineProvider,
  NormalizedPluginProviderDeclaration,
} from "../../internal/host-policy.js";
import { createFakeSdk, type FakeSdkHarness } from "../fake-sdk.js";
import {
  PluginContextStaleError,
  type ClosableWebSocketSession,
  type CreateFakePluginHostOptions,
  type ExperimentalFakeHostRpcCall,
  type ExperimentalFakeWebSocketRouteRecord,
  type FakeAgentToolRecord,
  type FakeCliRecord,
  type FakeHostSignalSubscription,
  type FakeHostWorkerExitSubscription,
  type FakeHttpRouteRecord,
  type FakeLogEntry,
  type FakeLogLevel,
  type FakeMentionProviderRecord,
  type FakePluginPersistentState,
  type FakeRealtimeSignal,
  type FakeRpcRecord,
  type FakeScheduleRecord,
  type FakeServiceRecord,
  type PendingInteractionRecord,
  type ProviderEnvHealthResolver,
  type ProviderEnvResolver,
} from "./types.js";

export type ThreadEventHandlerTable = {
  [E in PluginThreadEventName]: Array<PluginThreadEventHandler<E>>;
};

export type PluginHookTable = {
  [K in PluginHookName]: PluginHookHandler<K> | null;
};

export type SettingsChangeListener = (
  next: Record<string, PluginSettingValue | undefined>,
  prev: Record<string, PluginSettingValue | undefined>,
) => void;

export interface FakeHostState {
  readonly options: CreateFakePluginHostOptions;
  readonly persistent: FakePluginPersistentState;
  readonly pluginId: string;
  readonly declaredIconNames: ReadonlySet<string>;
  readonly agentSkillIds: readonly string[];
  invalidated: boolean;
  disposed: boolean;
  requestedDrains: number;
  nextInteractionSeq: number;
  databaseHandle: Database.Database | undefined;
  readonly logEntries: FakeLogEntry[];
  readonly log: PluginLogger;
  readonly settingsDescriptors: PluginSettingDescriptors;
  readonly settingsListeners: SettingsChangeListener[];
  readonly httpRoutes: FakeHttpRouteRecord[];
  readonly websocketRoutes: ExperimentalFakeWebSocketRouteRecord[];
  readonly websocketSessions: Set<ClosableWebSocketSession>;
  readonly rpcHandlers: Map<string, FakeRpcRecord>;
  readonly realtimeSignals: FakeRealtimeSignal[];
  readonly services: FakeServiceRecord[];
  readonly schedules: FakeScheduleRecord[];
  cliRegistration: FakeCliRecord | null;
  readonly agentTools: FakeAgentToolRecord[];
  agentConfigurationProvider:
    | ((context: PluginAgentConfigurationContext) => PluginAgentConfiguration)
    | null;
  instructionProvider:
    | Parameters<PluginAgents["contributeInstructions"]>[0]
    | null;
  readonly providerRegistrations: NormalizedPluginProviderDeclaration[];
  readonly providerEnvResolvers: Map<string, ProviderEnvResolver>;
  readonly providerEnvHealthResolvers: Map<string, ProviderEnvHealthResolver>;
  readonly aiServiceRegistrations: PluginAiServiceDeclaration[];
  readonly mentionProviders: FakeMentionProviderRecord[];
  readonly needsConfigurationMessages: string[];
  readonly threadEventHandlers: ThreadEventHandlerTable;
  readonly hooks: PluginHookTable;
  readonly environmentCompositions: Map<
    string,
    NormalizedPluginEnvironmentComposition
  >;
  readonly environmentProviders: Map<
    string,
    NormalizedPluginEnvironmentProvider
  >;
  readonly machineProviders: Map<string, NormalizedPluginMachineProvider>;
  readonly serverAccessProviders: Map<string, ServerAccessProviderDeclaration>;
  readonly disposeHooks: Array<() => void | Promise<void>>;
  readonly installHandlers: Array<() => void | Promise<void>>;
  readonly serviceControllers: AbortController[];
  readonly pendingInteractions: Map<string, PendingInteractionRecord>;
  readonly sharedPortDeclarations: Array<{ hostId: string; ports: number[] }>;
  readonly hostRpcCalls: ExperimentalFakeHostRpcCall[];
  readonly hostWorkerExitSubscriptions: FakeHostWorkerExitSubscription[];
  readonly hostSignalSubscriptions: FakeHostSignalSubscription[];
  readonly sdk: RoomPluginApi["sdk"];
  readonly sdkHarness: FakeSdkHarness;
  assertLive(): void;
  emitLog(level: FakeLogLevel, message: string): void;
}

export function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isNeedsConfigurationError(error: unknown): error is Error {
  return error instanceof Error && error.name === "NeedsConfigurationError";
}

export function throwRpcFailure(error: PluginRpcError): never {
  const err = new Error(error.message);
  Reflect.set(err, "code", error.code);
  if (error.issues !== undefined) Reflect.set(err, "issues", error.issues);
  throw err;
}

export function roundTripJson(value: unknown, label: string): unknown {
  if (value === undefined) return undefined;
  let encoded: string | undefined;
  try {
    encoded = JSON.stringify(value);
  } catch {
    encoded = undefined;
  }
  if (encoded === undefined) {
    throw new Error(`${label} is not JSON-serializable`);
  }
  return JSON.parse(encoded);
}

function createEmptyThreadEventHandlers(): ThreadEventHandlerTable {
  return {
    "experimental_thread.events": [],
    "experimental_thread.parentChanged": [],
    "experimental_terminal.input": [],
    "experimental_provider.rateLimits": [],
    "experimental_host.deleted": [],
    "experimental_environment.removed": [],
    "thread.created": [],
    "thread.active": [],
    "thread.idle": [],
    "thread.failed": [],
    "thread.archived": [],
    "thread.deleted": [],
    "interaction.pending": [],
    "message.queued": [],
    "message.dispatched": [],
    "turn.failed": [],
    "message.cancelled": [],
    "thread.unarchived": [],
  };
}

export function createFakeHostState(
  options: CreateFakePluginHostOptions,
  sharedState?: FakePluginPersistentState,
): FakeHostState {
  const pluginId = options.pluginId ?? "test-plugin";
  const agentSkillIds = [...(options.agentSkillIds ?? [])];
  if (new Set(agentSkillIds).size !== agentSkillIds.length) {
    throw new Error("agentSkillIds must not contain duplicates");
  }

  const persistent: FakePluginPersistentState = sharedState ?? {
    kvRows: new Map<string, string>(),
    storageRoot: mkdtempSync(join(tmpdir(), "bb-fake-plugin-host-")),
    storedSettings: new Map<string, PluginSettingValue>(
      Object.entries(options.settings ?? {}),
    ),
  };

  const { sdk, harness: sdkHarness } = createFakeSdk({
    pluginId,
    overrides: options.sdk,
  });

  const logEntries: FakeLogEntry[] = [];
  const emitLog = (level: FakeLogLevel, message: string): void => {
    logEntries.push({ level, message });
  };
  const sharedPortDeclarations: Array<{ hostId: string; ports: number[] }> = [];
  const disposeHooks: Array<() => void | Promise<void>> = [
    () => {
      sharedPortDeclarations.length = 0;
    },
  ];

  const state: FakeHostState = {
    options,
    persistent,
    pluginId,
    declaredIconNames: new Set(options.experimental_declaredIconNames ?? []),
    agentSkillIds,
    invalidated: false,
    disposed: false,
    requestedDrains: 0,
    nextInteractionSeq: 1,
    databaseHandle: undefined,
    logEntries,
    log: {
      debug: (message) => emitLog("debug", message),
      info: (message) => emitLog("info", message),
      warn: (message) => emitLog("warn", message),
      error: (message) => emitLog("error", message),
    },
    settingsDescriptors: {},
    settingsListeners: [],
    httpRoutes: [],
    websocketRoutes: [],
    websocketSessions: new Set(),
    rpcHandlers: new Map(),
    realtimeSignals: [],
    services: [],
    schedules: [],
    cliRegistration: null,
    agentTools: [],
    agentConfigurationProvider: null,
    instructionProvider: null,
    providerRegistrations: [],
    providerEnvResolvers: new Map(),
    providerEnvHealthResolvers: new Map(),
    aiServiceRegistrations: [],
    mentionProviders: [],
    needsConfigurationMessages: [],
    threadEventHandlers: createEmptyThreadEventHandlers(),
    hooks: { "message.dispatch": null },
    environmentCompositions: new Map(),
    environmentProviders: new Map(),
    machineProviders: new Map(),
    serverAccessProviders: new Map(),
    disposeHooks,
    installHandlers: [],
    serviceControllers: [],
    pendingInteractions: new Map(),
    sharedPortDeclarations,
    hostRpcCalls: [],
    hostWorkerExitSubscriptions: [],
    hostSignalSubscriptions: [],
    sdk,
    sdkHarness,
    assertLive() {
      if (state.invalidated) throw new PluginContextStaleError(state.pluginId);
    },
    emitLog,
  };

  return state;
}
