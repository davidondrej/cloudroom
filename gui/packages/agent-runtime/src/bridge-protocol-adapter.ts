import {
  PROVIDER_FORK_VALUES,
  type AvailableModel,
  type ProviderCapabilities,
  type ProviderFork,
  type ThreadEvent,
} from "@cloudroom/domain";
import {
  BRIDGE_NOTIFICATION_METHODS,
  BRIDGE_REQUEST_METHODS,
  PROVIDER_BRIDGE_PROTOCOL_VERSION,
  bridgeCapabilitiesSchema,
  providerRecoveryNotificationSchema,
  type BridgeCapabilities,
} from "@cloudroom/provider-bridge-protocol";
import {
  ASSEMBLER_GRAMMAR_VERSIONS,
  createDeltaAssembler,
  type DeltaAssembler,
} from "@cloudroom/provider-bridge-protocol/assembler";
import type {
  BuildInteractiveResponseArgs,
  DecodedInteractiveRequest,
  DecodedToolCallRequest,
  ProviderCommandPlan,
  ProviderInboundRequest,
  ProviderInteractiveResponse,
  ProviderPostInitializeRequest,
  ProviderRuntimeEvent,
} from "@cloudroom/provider-bridge-protocol/bridge-kit";
import {
  decodeInboundInteraction,
  decodeInboundToolCall,
  encodeWireExecutionOptions,
  translateBridgeNotification,
  validateInitializeHandshake,
} from "./bridge-wire-codec.js";
import type { AdapterCommand } from "./provider-adapter.js";
import { parseAvailableModelList } from "./shared/available-models.js";
import type { AgentRuntimeProviderRecoveryHint } from "./types.js";

export type ProviderRecoveryHint = Omit<
  AgentRuntimeProviderRecoveryHint,
  "providerId"
>;

export type BridgeEnforcedCapabilities = Pick<
  ProviderCapabilities,
  | "permissionModes"
  | "supportsFork"
  | "supportsServiceTier"
  | "supportsThreadArchive"
  | "supportsThreadRename"
>;

export interface BridgeProtocolAdapter {
  readonly approvalEnforcedBy: "provider" | "runtime";
  capabilities: BridgeEnforcedCapabilities;
  id: string;
  process: { args: string[]; command: string; env?: Record<string, string> };
  readonly stopsUnopenedTurns: boolean;
  buildCommandPlan(command: AdapterCommand): ProviderCommandPlan;
  buildInteractiveResponse(
    args: BuildInteractiveResponseArgs,
  ): ProviderInteractiveResponse;
  buildPostInitializeRequests(): readonly ProviderPostInitializeRequest[];
  decodeInteractiveRequest(
    request: ProviderInboundRequest,
  ): DecodedInteractiveRequest | null;
  decodeRecoveryHint(event: ProviderRuntimeEvent): ProviderRecoveryHint | null;
  decodeToolCallRequest(
    request: ProviderInboundRequest,
  ): DecodedToolCallRequest | null;
  getBbItemId: DeltaAssembler["getBbItemId"];
  getBbTurnId: DeltaAssembler["getBbTurnId"];
  parseModelListResult(result: unknown): {
    models: AvailableModel[];
    selectedOnlyModels: AvailableModel[];
    signedOut?: boolean;
    warnings: string[];
  };
  translateEvent(event: ProviderRuntimeEvent): ThreadEvent[];
}

type BridgeDeclaredCapabilities = Omit<
  BridgeEnforcedCapabilities,
  "supportsFork"
> & {
  fork: ProviderFork;
};

interface BridgeProtocolAdapterOptions {
  capabilities: BridgeDeclaredCapabilities;
  id: string;
  process: { args: string[]; command: string; env?: Record<string, string> };
  staticProviderOptions?: Record<string, unknown>;
}

interface PlannerEnv {
  readonly assembler: DeltaAssembler;
  readonly declaredFork: ProviderFork;
  readonly handshake: BridgeCapabilities;
  readonly providerId: string;
  readonly staticProviderOptions: Record<string, unknown> | undefined;
}

type CommandPlanner<TType extends AdapterCommand["type"]> = (
  cmd: Extract<AdapterCommand, { type: TType }>,
  env: PlannerEnv,
) => ProviderCommandPlan;

type CommandPlannerTable = {
  [K in AdapterCommand["type"]]: CommandPlanner<K>;
};

type BooleanCapabilityKey =
  | "threadArchive"
  | "threadGoalClear"
  | "threadGoalSet"
  | "threadRename";

function rpcRequest(
  method: string,
  params: Record<string, unknown>,
): ProviderCommandPlan {
  return { kind: "request", method, params };
}

function gatedRpcRequest(
  env: PlannerEnv,
  cap: BooleanCapabilityKey,
  method: string,
  params: Record<string, unknown>,
): ProviderCommandPlan {
  return env.handshake[cap]
    ? rpcRequest(method, params)
    : { kind: "noop", reason: `${cap} not advertised` };
}

function pickDefined(
  entries: ReadonlyArray<readonly [string, unknown]>,
): Record<string, unknown> {
  return Object.fromEntries(entries.filter(([, value]) => value !== undefined));
}

function maintenancePayload(
  env: PlannerEnv,
  cwd: string | undefined,
  includeProviderId: boolean,
  extra: ReadonlyArray<readonly [string, unknown]> = [],
): Record<string, unknown> {
  return pickDefined([
    ...(includeProviderId ? ([["providerId", env.providerId]] as const) : []),
    ["cwd", cwd],
    ["providerOptions", env.staticProviderOptions],
    ...extra,
  ]);
}

function sessionPayload(
  cmd: Extract<
    AdapterCommand,
    { type: "thread/fork" | "thread/resume" | "thread/start" }
  >,
  env: PlannerEnv,
  extra: ReadonlyArray<readonly [string, unknown]> = [],
): Record<string, unknown> {
  return {
    cwd: cmd.cwd,
    instructionMode: cmd.instructionMode,
    options: encodeWireExecutionOptions(cmd.options, env.staticProviderOptions),
    threadId: cmd.threadId,
    ...pickDefined([
      ["dynamicTools", cmd.dynamicTools],
      ["disallowedTools", cmd.disallowedTools],
      ...extra,
    ]),
  };
}

function threadTarget(cmd: {
  providerThreadId: string;
  threadId: string;
}): Record<string, unknown> {
  return { providerThreadId: cmd.providerThreadId, threadId: cmd.threadId };
}

function mapProviderTurnId(
  assembler: DeltaAssembler,
  threadId: string,
  bbTurnId: string,
): string {
  return assembler.getProviderTurnId(threadId, bbTurnId) ?? bbTurnId;
}

function effectiveForkMode(
  declared: ProviderFork,
  advertised: ProviderFork,
): ProviderFork {
  return PROVIDER_FORK_VALUES.indexOf(advertised) <
    PROVIDER_FORK_VALUES.indexOf(declared)
    ? advertised
    : declared;
}

const COMMAND_PLANNERS: CommandPlannerTable = {
  "skills/configure": (cmd, env) =>
    env.handshake.skills.configure
      ? rpcRequest(BRIDGE_REQUEST_METHODS.skillsConfigure, {
          roots: cmd.skillRoots,
        })
      : { kind: "noop", reason: "skills.configure not advertised" },

  "model/list": (cmd, env) =>
    rpcRequest(
      BRIDGE_REQUEST_METHODS.modelList,
      maintenancePayload(env, cmd.cwd, false, [
        ["fresh", cmd.fresh ? true : undefined],
        ["env", cmd.env],
      ]),
    ),

  "provider/health": (cmd, env) =>
    rpcRequest(
      BRIDGE_REQUEST_METHODS.providerHealth,
      maintenancePayload(env, cmd.cwd, true),
    ),

  "provider/usage": (cmd, env) =>
    rpcRequest(
      BRIDGE_REQUEST_METHODS.providerUsage,
      maintenancePayload(env, cmd.cwd, true),
    ),

  "provider/installation/status": (cmd, env) =>
    rpcRequest(
      BRIDGE_REQUEST_METHODS.providerInstallationStatus,
      maintenancePayload(env, cmd.cwd, true, [
        ["requirement", cmd.requirement],
      ]),
    ),

  "provider/installation/run": (cmd, env) =>
    rpcRequest(
      BRIDGE_REQUEST_METHODS.providerInstallationRun,
      maintenancePayload(env, cmd.cwd, true, [["action", cmd.action]]),
    ),

  "thread/start": (cmd, env) =>
    rpcRequest(
      BRIDGE_REQUEST_METHODS.threadStart,
      sessionPayload(cmd, env, [
        ["replacesProviderThreadId", cmd.replacesProviderThreadId],
      ]),
    ),

  "thread/resume": (cmd, env) =>
    rpcRequest(
      BRIDGE_REQUEST_METHODS.threadResume,
      sessionPayload(cmd, env, [["providerThreadId", cmd.providerThreadId]]),
    ),

  "thread/fork": (cmd, env) => {
    const forkMode = effectiveForkMode(env.declaredFork, env.handshake.fork);
    if (forkMode === "none") {
      throw new Error(
        `Provider "${env.providerId}" does not support forking a thread`,
      );
    }
    if (forkMode === "tip" && cmd.sourceProviderCheckpointId !== undefined) {
      throw new Error(
        `Provider "${env.providerId}" can only fork at the end of a session, not from an earlier point in it`,
      );
    }
    return rpcRequest(
      BRIDGE_REQUEST_METHODS.threadFork,
      sessionPayload(cmd, env, [
        ["sourceProviderThreadId", cmd.sourceProviderThreadId],
        ["sourceProviderCheckpointId", cmd.sourceProviderCheckpointId],
        ["replacesProviderThreadId", cmd.replacesProviderThreadId],
      ]),
    );
  },

  "turn/start": (cmd, env) =>
    rpcRequest(BRIDGE_REQUEST_METHODS.turnStart, {
      ...threadTarget(cmd),
      clientRequestId: cmd.clientRequestId,
      input: cmd.input,
      options: encodeWireExecutionOptions(
        cmd.options,
        env.staticProviderOptions,
      ),
    }),

  "turn/steer": (cmd, env) =>
    rpcRequest(BRIDGE_REQUEST_METHODS.turnSteer, {
      ...threadTarget(cmd),
      clientRequestId: cmd.clientRequestId,
      expectedTurnId: mapProviderTurnId(
        env.assembler,
        cmd.threadId,
        cmd.expectedTurnId,
      ),
      input: cmd.input,
      options: encodeWireExecutionOptions(
        cmd.options,
        env.staticProviderOptions,
      ),
      ...pickDefined([["interrupt", cmd.interrupt ? true : undefined]]),
    }),

  "thread/stop": (cmd, env) =>
    rpcRequest(BRIDGE_REQUEST_METHODS.threadStop, {
      ...threadTarget(cmd),
      activeTurnId:
        cmd.activeTurnId === null
          ? null
          : mapProviderTurnId(env.assembler, cmd.threadId, cmd.activeTurnId),
      intent: cmd.activeTurnId === null ? "release" : "interrupt",
      ...pickDefined([["keepSession", cmd.keepSession ? true : undefined]]),
    }),

  "thread/discard": (cmd) =>
    rpcRequest(BRIDGE_REQUEST_METHODS.threadDiscard, threadTarget(cmd)),

  "thread/name/set": (cmd, env) =>
    gatedRpcRequest(env, "threadRename", BRIDGE_REQUEST_METHODS.threadNameSet, {
      ...threadTarget(cmd),
      title: cmd.title,
    }),

  "thread/archive": (cmd, env) =>
    gatedRpcRequest(
      env,
      "threadArchive",
      BRIDGE_REQUEST_METHODS.threadArchive,
      threadTarget(cmd),
    ),

  "thread/unarchive": (cmd, env) =>
    gatedRpcRequest(
      env,
      "threadArchive",
      BRIDGE_REQUEST_METHODS.threadUnarchive,
      threadTarget(cmd),
    ),

  "thread/goal/clear": (cmd, env) =>
    gatedRpcRequest(
      env,
      "threadGoalClear",
      BRIDGE_REQUEST_METHODS.threadGoalClear,
      threadTarget(cmd),
    ),

  "thread/goal/set": (cmd, env) =>
    gatedRpcRequest(
      env,
      "threadGoalSet",
      BRIDGE_REQUEST_METHODS.threadGoalSet,
      {
        ...threadTarget(cmd),
        ...pickDefined([
          ["status", cmd.status || undefined],
          ["objective", cmd.objective || undefined],
        ]),
      },
    ),
};

class BridgeAdapterState {
  readonly assembler: DeltaAssembler;
  readonly capabilities: BridgeEnforcedCapabilities;
  readonly declaredFork: ProviderFork;
  handshake: BridgeCapabilities = bridgeCapabilitiesSchema.parse({});
  readonly id: string;
  readonly process: {
    args: string[];
    command: string;
    env?: Record<string, string>;
  };
  readonly staticProviderOptions: Record<string, unknown> | undefined;

  constructor(options: BridgeProtocolAdapterOptions) {
    this.id = options.id;
    this.process = options.process;
    this.declaredFork = options.capabilities.fork;
    this.staticProviderOptions = options.staticProviderOptions;
    this.assembler = createDeltaAssembler({ providerId: options.id });
    const { fork: _ignoredFork, ...rest } = options.capabilities;
    this.capabilities = {
      ...rest,
      supportsFork: this.declaredFork !== "none",
    };
  }

  plan(command: AdapterCommand): ProviderCommandPlan {
    const planner = COMMAND_PLANNERS[command.type] as (
      cmd: AdapterCommand,
      env: PlannerEnv,
    ) => ProviderCommandPlan;
    return planner(command, {
      assembler: this.assembler,
      declaredFork: this.declaredFork,
      handshake: this.handshake,
      providerId: this.id,
      staticProviderOptions: this.staticProviderOptions,
    });
  }

  initializeRequests(): readonly ProviderPostInitializeRequest[] {
    return [
      {
        onResult: (rawResult) => {
          this.handshake = validateInitializeHandshake(this.id, rawResult);
        },
        plan: rpcRequest(BRIDGE_REQUEST_METHODS.initialize, {
          client: { name: "bb", version: "1.0.0" },
          grammarVersions: ASSEMBLER_GRAMMAR_VERSIONS,
          protocolVersion: PROVIDER_BRIDGE_PROTOCOL_VERSION,
        }) as Extract<ProviderCommandPlan, { kind: "request" }>,
        required: true,
      },
    ];
  }

  parseRecoveryHint(event: ProviderRuntimeEvent): ProviderRecoveryHint | null {
    if (event.method !== BRIDGE_NOTIFICATION_METHODS.providerRecovery) {
      return null;
    }
    const parsed = providerRecoveryNotificationSchema.safeParse(event.params);
    if (!parsed.success) return null;
    const { kind, message, retryable, threadId } = parsed.data;
    return threadId === undefined
      ? { kind, message, retryable }
      : { kind, message, retryable, threadId };
  }
}

export function createBridgeProtocolAdapter(
  options: BridgeProtocolAdapterOptions,
): BridgeProtocolAdapter {
  const state = new BridgeAdapterState(options);
  return {
    get approvalEnforcedBy() {
      return state.handshake.approvalEnforcedBy;
    },
    buildCommandPlan: (cmd) => state.plan(cmd),
    buildInteractiveResponse: ({ resolution }) =>
      resolution as unknown as ProviderInteractiveResponse,
    buildPostInitializeRequests: () => state.initializeRequests(),
    capabilities: state.capabilities,
    decodeInteractiveRequest: (req) =>
      decodeInboundInteraction(state.assembler, req),
    decodeRecoveryHint: (evt) => state.parseRecoveryHint(evt),
    decodeToolCallRequest: (req) => decodeInboundToolCall(state.assembler, req),
    getBbItemId: state.assembler.getBbItemId,
    getBbTurnId: state.assembler.getBbTurnId,
    id: state.id,
    parseModelListResult: parseAvailableModelList,
    process: state.process,
    get stopsUnopenedTurns() {
      return state.handshake.stopsUnopenedTurns;
    },
    translateEvent: (evt) => translateBridgeNotification(state.assembler, evt),
  };
}
