import type {
  ExperimentalPluginProviderEnvContext,
  ExperimentalPluginProviderEnvEntry,
  ExperimentalPluginProviderEnvHealth,
  ExperimentalPluginProviderEnvHealthContext,
  ExperimentalPluginRpcCaller,
  ExperimentalPluginRpcHandlerContext,
  ExperimentalPluginWebSocketHandler,
  JsonValue,
  PluginAgentConfiguration,
  PluginAgentConfigurationContext,
  PluginAgentToolContext,
  PluginAgentToolResult,
  PluginAgents,
  PluginAiServiceDeclaration,
  PluginCliCommandInfo,
  PluginCliContext,
  PluginCliExecutionResult,
  PluginCliResult,
  PluginHookHandler,
  PluginHookName,
  PluginHttpAuthMode,
  PluginHttpHandler,
  PluginInteractionRequest,
  PluginInteractionResult,
  PluginMentionItem,
  PluginMentionProviderRegistration,
  PluginMentionSearchContext,
  PluginMentionTrigger,
  PluginProviderDeclaration,
  PluginRowPresentation,
  PluginSettingDescriptors,
  PluginSettingValue,
  PluginSharedPortTunnelIdentity,
  PluginThreadEventName,
  PluginThreadEventPayloads,
  RoomPluginApi,
  StandardSchemaV1,
} from "@cloudroom/plugin-sdk";
import type { ServerAccessProviderDeclaration } from "../../backend-contract.js";
import type {
  NormalizedPluginEnvironmentComposition,
  NormalizedPluginEnvironmentProvider,
  NormalizedPluginMachineProvider,
  NormalizedPluginProviderDeclaration,
  publishRpcMethod,
} from "../../internal/host-policy.js";
import type { MachineBootstrapApi } from "../../machine-bootstrap.js";
import type { FakeSdkHarness, FakeSdkOverrides } from "../fake-sdk.js";

/** Error thrown when a plugin invokes an API handle after reload or disposal. */
export class PluginContextStaleError extends Error {
  constructor(pluginId: string) {
    super(
      `plugin "${pluginId}" used a stale API handle — it was reloaded or disabled; ` +
        `re-entry happens via a fresh factory call`,
    );
    this.name = "PluginContextStaleError";
  }
}

export type FakeLogLevel = "debug" | "info" | "warn" | "error";

export interface FakeLogEntry {
  level: FakeLogLevel;
  message: string;
}

export interface FakeHttpRouteRecord {
  method: string;
  path: string;
  auth: PluginHttpAuthMode;
  handler: PluginHttpHandler;
}

export interface ExperimentalFakeWebSocketRouteRecord {
  path: string;
  auth: PluginHttpAuthMode;
  handler: ExperimentalPluginWebSocketHandler;
}

export interface ExperimentalFakeWebSocketSession {
  readonly sent: readonly (string | Uint8Array)[];
  readonly closeCalls: readonly {
    code: number | null;
    reason: string | null;
  }[];
  readonly readyState: number;
  receive(data: string | Uint8Array): Promise<void>;
  close(code?: number, reason?: string): Promise<void>;
  error(error: Error): Promise<void>;
}

export interface FakeScheduleRecord {
  name: string;
  cron: string;
  fn: () => void | Promise<void>;
}

export interface FakeServiceRecord {
  name: string;
  start: (signal: AbortSignal) => void | Promise<void>;
}

export interface FakeCliRecord {
  name: string;
  summary: string;
  commands: PluginCliCommandInfo[];
  run: (
    argv: string[],
    ctx: PluginCliContext,
  ) => PluginCliResult | Promise<PluginCliResult>;
}

export interface FakeAgentToolRecord {
  name: string;
  description: string;
  instructions: string | null;
  presentation: PluginRowPresentation | null;
  inputSchema: unknown;
  parse(
    input: unknown,
  ): { ok: true; value: unknown } | { ok: false; error: string };
  execute(
    params: unknown,
    ctx: PluginAgentToolContext,
  ): PluginAgentToolResult | Promise<PluginAgentToolResult>;
}

export interface FakeMentionProviderRecord {
  id: string;
  label: string;
  triggers: readonly PluginMentionTrigger[];
  search: (
    ctx: PluginMentionSearchContext,
  ) => PluginMentionItem[] | Promise<PluginMentionItem[]>;
  resolve: PluginMentionProviderRegistration["resolve"];
}

export interface FakeRealtimeSignal {
  channel: string;
  payload: unknown;
}

export interface ExperimentalFakeHostRpcCall {
  method: string;
  input: unknown;
  hostId: string;
  signal?: AbortSignal;
}

/** Registrations recorded from a plugin inside `createFakePluginHost`. */
export interface FakePluginRegistrations {
  settingsDescriptors: PluginSettingDescriptors;
  httpRoutes: FakeHttpRouteRecord[];
  websocketRoutes: ExperimentalFakeWebSocketRouteRecord[];
  experimental_publishedRpcMethods: Array<
    NonNullable<ReturnType<typeof publishRpcMethod>>
  >;
  rpcMethods: string[];
  services: FakeServiceRecord[];
  schedules: FakeScheduleRecord[];
  cli: FakeCliRecord | null;
  agentTools: FakeAgentToolRecord[];
  agentConfigurationProvider:
    | ((context: PluginAgentConfigurationContext) => PluginAgentConfiguration)
    | null;
  instructionProvider:
    | Parameters<PluginAgents["contributeInstructions"]>[0]
    | null;
  threadEventHandlers: Record<PluginThreadEventName, number>;
  hooks: {
    [K in PluginHookName]: PluginHookHandler<K> | null;
  };
  environmentCompositions: ReadonlyMap<
    string,
    NormalizedPluginEnvironmentComposition
  >;
  environmentProviders: ReadonlyMap<
    string,
    NormalizedPluginEnvironmentProvider
  >;
  machineProviders: ReadonlyMap<string, NormalizedPluginMachineProvider>;
  serverAccessProviders: ReadonlyMap<string, ServerAccessProviderDeclaration>;
  mentionProviders: FakeMentionProviderRecord[];
  providerRegistrations: NormalizedPluginProviderDeclaration[];
  providerEnvResolvers: ReadonlyMap<
    string,
    (
      context: ExperimentalPluginProviderEnvContext,
    ) =>
      | Promise<readonly ExperimentalPluginProviderEnvEntry[]>
      | readonly ExperimentalPluginProviderEnvEntry[]
  >;
  providerEnvHealthResolvers: ReadonlyMap<
    string,
    (
      context: ExperimentalPluginProviderEnvHealthContext,
    ) =>
      | ExperimentalPluginProviderEnvHealth
      | null
      | Promise<ExperimentalPluginProviderEnvHealth | null>
  >;
  aiServiceRegistrations: PluginAiServiceDeclaration[];
}

/** Read-only inspection view exposed on `FakePluginHarness`. */
export interface FakePluginInspectionState {
  readonly pluginId: string;
  readonly logEntries: FakeLogEntry[];
  readonly realtimeSignals: FakeRealtimeSignal[];
  readonly needsConfigurationMessages: string[];
  readonly recheckCount: number;
  readonly sdk: FakeSdkHarness;
  readonly registrations: FakePluginRegistrations;
  readonly sharedPortDeclarations: Array<{
    hostId: string;
    ports: number[];
  }>;
  readonly experimental_hostRpcCalls: readonly ExperimentalFakeHostRpcCall[];
  readonly pendingInteractions: readonly (PluginInteractionRequest & {
    id: string;
  })[];
}

/** Deterministic driver methods for exercising plugin behavior in tests. */
export interface FakePluginBehaviorDrivers {
  experimental_emitHostWorkerExit(hostId: string): Promise<void>;
  experimental_emitHostSignal(
    hostId: string,
    signal: string,
    payload: unknown,
  ): Promise<void>;
  submitInteraction(id: string, value: JsonValue): void;
  cancelInteraction(id: string): void;
  setSettings(values: Record<string, PluginSettingValue | null>): Promise<void>;
  callRpc(
    method: string,
    input?: unknown,
    options?: { experimental_caller?: ExperimentalPluginRpcCaller },
  ): Promise<unknown>;
  runCli(
    argv: string[],
    ctx?: PluginCliContext,
  ): Promise<PluginCliExecutionResult>;
  fetchHttp(
    method: string,
    path: string,
    init?: RequestInit,
  ): Promise<Response>;
  experimental_openWebSocket(
    path: string,
    init?: RequestInit,
  ): Promise<ExperimentalFakeWebSocketSession>;
  runService(name: string): {
    controller: AbortController;
    done: Promise<void>;
  };
  runSchedule(name: string): Promise<void>;
  emitThreadEvent<E extends PluginThreadEventName>(
    event: E,
    payload: PluginThreadEventPayloads[E],
  ): Promise<{ errors: unknown[] }>;
  callAgentTool(
    name: string,
    input: unknown,
    ctx?: Partial<PluginAgentToolContext>,
  ): Promise<PluginAgentToolResult>;
  resolveAgentConfiguration(context: PluginAgentConfigurationContext): Promise<{
    tools: FakeAgentToolRecord[];
    skills: string[];
    instructions: string | null;
  }>;
  resolveProviderEnv(
    providerId: string,
    context: ExperimentalPluginProviderEnvContext,
  ): Promise<ExperimentalPluginProviderEnvEntry[]>;
  resolveProviderEnvHealth(
    providerId: string,
    context: ExperimentalPluginProviderEnvHealthContext,
  ): Promise<ExperimentalPluginProviderEnvHealth | null>;
}

/** Reload, install, and teardown controls exposed on `FakePluginHarness`. */
export interface FakePluginLifecycleControls {
  reload(
    factory: (bb: RoomPluginApi) => void | Promise<void>,
  ): Promise<FakePluginHost>;
  dispose(): Promise<void>;
  install(): Promise<void>;
}

/** Combined test harness returned alongside `bb` from `createFakePluginHost`. */
export interface FakePluginHarness
  extends
    FakePluginInspectionState,
    FakePluginBehaviorDrivers,
    FakePluginLifecycleControls {
  readonly behavior: FakePluginBehaviorDrivers;
  readonly inspection: FakePluginInspectionState;
  readonly lifecycle: FakePluginLifecycleControls;
}

export interface CreateFakePluginHostOptions {
  machineBootstrap?: MachineBootstrapApi;
  machineResource?: (hostId: string) => Promise<JsonValue | null>;
  pluginId?: string;
  appUrl?: string | null;
  loopbackBaseUrl?: string;
  dataDir?: string;
  settings?: Record<string, PluginSettingValue>;
  sdk?: FakeSdkOverrides;
  agentSkillIds?: readonly string[];
  sharedPortTunnelIdentities?: Record<string, PluginSharedPortTunnelIdentity>;
  experimental_hostEntry?: boolean;
  experimental_declaredIconNames?: readonly string[];
  experimental_callHostRpc?: (
    call: ExperimentalFakeHostRpcCall,
  ) => unknown | Promise<unknown>;
}

export interface FakePluginHost {
  bb: RoomPluginApi;
  harness: FakePluginHarness;
}

export interface FakeRpcRecord {
  publication: ReturnType<typeof publishRpcMethod>;
  inputSchema: StandardSchemaV1;
  outputSchema: StandardSchemaV1;
  handler: (
    input: never,
    context: ExperimentalPluginRpcHandlerContext,
  ) => unknown;
}

export type FakeHostWorkerExitSubscription = (event: {
  readonly hostId: string;
}) => void | Promise<void>;

export interface FakeHostSignalSubscription {
  signal: string;
  payloadSchema: StandardSchemaV1;
  handler: (event: {
    hostId: string;
    payload: unknown;
  }) => void | Promise<void>;
}

export interface FakePluginPersistentState {
  kvRows: Map<string, string>;
  storageRoot: string;
  storedSettings: Map<string, PluginSettingValue>;
}

export interface ClosableWebSocketSession {
  closeForReload(): Promise<void>;
}

export interface PendingInteractionRecord {
  request: PluginInteractionRequest;
  resolve: (result: PluginInteractionResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

export type ProviderEnvResolver = (
  context: ExperimentalPluginProviderEnvContext,
) =>
  | readonly ExperimentalPluginProviderEnvEntry[]
  | Promise<readonly ExperimentalPluginProviderEnvEntry[]>;

export type ProviderEnvHealthResolver = (
  context: ExperimentalPluginProviderEnvHealthContext,
) =>
  | ExperimentalPluginProviderEnvHealth
  | null
  | Promise<ExperimentalPluginProviderEnvHealth | null>;

export type ProviderDeclarationInput = PluginProviderDeclaration;
