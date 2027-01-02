import { dshModels, isStandaloneBuiltinCompactCommand } from "@cloudroom/domain";
import type { AvailableModel } from "@cloudroom/domain";
import {
  isLocalProviderId,
  localEngineForModel,
  syncHermesLocalProvidersConfig,
} from "@cloudroom/process-utils/local-models";
import {
  BRIDGE_JSON_RPC_ERRORS,
  BRIDGE_NOTIFICATION_METHODS,
  PROVIDER_BRIDGE_PROTOCOL_VERSION,
  THREAD_DELTA_GRAMMAR_V3,
  type InitializeResult,
} from "@cloudroom/provider-bridge-protocol";
import {
  bridgeRequestEnvelopeSchema,
  decodeBridgeJsonRpcResponse,
  findCliExecutable,
  runBridgeRequest,
  type BridgeJsonRpcResponse,
} from "@cloudroom/provider-bridge-protocol/bridge-kit";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  ACP_BRIDGE_NO_ACTIVE_TURN_ERROR_CODE,
  acpBridgeCommandMethodValues,
  acpBridgeCommandSchema,
  type AcpBridgeCommand,
} from "../bridge-protocol.js";
import { buildCursorParameterizedModelCatalog } from "../cursor-model-selection.js";
import { resolveAcpDialect } from "../dialect.js";
import { acpLaunchSpecSchema, type AcpLaunchSpec } from "../launch-spec.js";
import {
  applyAcpTurnSettings,
  buildAcpModelListParams,
  buildAcpSessionParams,
  type AcpModelListParams,
  type AcpSkillRoot,
} from "../session-params.js";
import {
  ACP_NATIVE_MODEL_LIST_BUDGET_MS,
  AcpModelRejectedError,
  AcpStartAbortedError,
  acpModelListTimeoutError,
  isAcpMethodNotFound,
  withAcpAuthRequiredRecovery,
} from "./bridge-errors.js";
import {
  acpDefaultModel,
  applyConfiguredReasoningToModel,
  applyConfiguredReasoningToModels,
  switchesModelInPlace,
  switchesPermissionModeInPlace,
  type AcpBridgeRequestId,
  type AcpPendingTurnInput,
  type BridgeIoPort,
} from "./bridge-types.js";
import { ensureOneDefault, splitPrimaryModels } from "./model-catalog.js";
import type { ModelDiscoveryService } from "./model-discovery.js";
import {
  acpInstallerCommand,
  acpInstallerSchema,
  getAcpProviderHealth,
  getAcpProviderInstallationRun,
  getAcpProviderInstallationStatus,
  getAcpProviderUsage,
  withKimiMirrorForThisMachine,
  type AcpMaintenanceDialect,
  type AcpMaintenanceTarget,
} from "./provider-maintenance.js";
import {
  recoverSession,
  scheduleRejectedSwitchRestore,
  selectAcpNativeModel,
  startAgentSession,
  type SessionLifecycleDeps,
} from "./session-lifecycle.js";
import type { SessionRegistry } from "./session-registry.js";
import {
  endWake,
  finishTurn,
  joinSteer,
  requestSteerCancel,
  runPrompts,
  runTurn,
  startCompaction,
  type TurnRunnerDeps,
} from "./turn-runner.js";

const acpProviderOptionsSchema = z
  .object({
    additionalWorkspaceWriteRoots: z.array(z.string()).optional(),
    acpDialect: z.string().min(1).optional(),
    acpProviderId: z.string().min(1).optional(),
    parameterizedModelPicker: z.boolean().optional(),
    primaryModels: z.array(z.string().min(1)).optional(),
    reasoningProbePriorityModelIds: z.array(z.string().min(1)).optional(),
  })
  .passthrough();

const threadStopRequestedSchema = z.object({
  method: z.literal("thread/stopRequested"),
  params: z.object({ threadId: z.string().min(1) }),
});

type DecodedBridgeRequest =
  | { kind: "request"; request: AcpBridgeCommand & { id: AcpBridgeRequestId } }
  | { kind: "unknown-method"; id: AcpBridgeRequestId; method: string }
  | {
      kind: "invalid-params";
      id: AcpBridgeRequestId;
      method: string;
      issues: string;
    }
  | { kind: "ignored" };

export interface AcpBridgeRouterDeps {
  readonly io: BridgeIoPort;
  readonly registry: SessionRegistry;
  readonly discovery: ModelDiscoveryService;
  readonly lifecycleDeps: SessionLifecycleDeps;
  readonly turnRunnerDeps: TurnRunnerDeps;
  dispatchRuntimeResponse(response: BridgeJsonRpcResponse): boolean;
  getConfiguredSkillRoots(): AcpSkillRoot[] | null;
  configureSkills(
    roots: readonly {
      id: string;
      path: string;
      skills: readonly { name: string; description: string }[];
    }[],
  ): void;
}

function decodeLaunchSpec(
  providerOptions: Record<string, unknown> | undefined,
): AcpLaunchSpec | null {
  const parsed = acpLaunchSpecSchema.safeParse(
    providerOptions?.["acpLaunchSpec"],
  );
  if (!parsed.success) return null;
  const { command } = parsed.data;
  return command.includes("/")
    ? parsed.data
    : { ...parsed.data, command: findCliExecutable(command) ?? command };
}

function decodeProviderOptions(
  providerOptions: Record<string, unknown> | undefined,
) {
  return acpProviderOptionsSchema.parse(providerOptions ?? {});
}

function maintenanceForOptions(
  providerOptions: Record<string, unknown> | undefined,
  launchSpec: AcpLaunchSpec | null,
): AcpMaintenanceDialect | undefined {
  const dialectId = decodeProviderOptions(providerOptions).acpDialect;
  return resolveAcpDialect({
    ...(dialectId === undefined ? {} : { dialectId }),
    command: launchSpec?.command ?? "",
  }).maintenance;
}

function buildMaintenanceTarget(
  providerOptions: Record<string, unknown> | undefined,
): AcpMaintenanceTarget {
  const launchSpec = decodeLaunchSpec(providerOptions);
  const maintenance = maintenanceForOptions(providerOptions, launchSpec);
  const installer = acpInstallerSchema.safeParse(
    providerOptions?.["acpInstaller"],
  );
  return {
    maintenance,
    installer:
      maintenance?.installer ??
      (installer.success
        ? () =>
            acpInstallerCommand(withKimiMirrorForThisMachine(installer.data))
        : undefined),
    command: launchSpec?.command ?? null,
    ...(typeof providerOptions?.["acpLoginCommand"] === "string"
      ? { loginCommand: providerOptions["acpLoginCommand"] }
      : {}),
    ...(typeof providerOptions?.["acpMinimumVersion"] === "string"
      ? { minimumVersion: providerOptions["acpMinimumVersion"] }
      : {}),
    ...(typeof providerOptions?.["acpPinnedVersion"] === "string"
      ? { pinnedVersion: providerOptions["acpPinnedVersion"] }
      : {}),
  };
}

function decodeJsonRpcRequest(raw: unknown): DecodedBridgeRequest {
  const envelope = bridgeRequestEnvelopeSchema.safeParse(raw);
  if (!envelope.success) return { kind: "ignored" };

  const command = acpBridgeCommandSchema.safeParse({
    method: envelope.data.method,
    params: envelope.data.params ?? {},
  });
  if (command.success) {
    return {
      kind: "request",
      request: { ...command.data, id: envelope.data.id },
    };
  }
  if (
    !(acpBridgeCommandMethodValues as readonly string[]).includes(
      envelope.data.method,
    )
  ) {
    return {
      kind: "unknown-method",
      id: envelope.data.id,
      method: envelope.data.method,
    };
  }
  return {
    kind: "invalid-params",
    id: envelope.data.id,
    method: envelope.data.method,
    issues: command.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; "),
  };
}

export function createAcpBridgeRouter(deps: AcpBridgeRouterDeps): {
  handleParsedMessage(parsed: unknown): void;
} {
  const { io, registry, discovery, lifecycleDeps, turnRunnerDeps } = deps;

  async function handleModelList(
    id: AcpBridgeRequestId,
    params: AcpModelListParams,
    dialectId: string | undefined,
  ): Promise<void> {
    const defaultLevel = resolveAcpDialect({
      ...(dialectId === undefined ? {} : { dialectId }),
      command: params.listCommand?.command ?? params.agent?.command ?? "",
    }).defaultReasoningLevel;

    const replyWithModels = (
      models: readonly AvailableModel[],
      primaryModels: readonly string[] = params.primaryModels,
    ): void => {
      const configured = applyConfiguredReasoningToModels(models, {
        reasoningCli: params.reasoningCli,
        nativeReasoning: params.nativeReasoning,
      });
      const withDefaults =
        defaultLevel === undefined
          ? configured
          : configured.map((model) =>
              model.supportedReasoningEfforts.some(
                (effort) => effort.reasoningEffort === defaultLevel,
              )
                ? { ...model, defaultReasoningEffort: defaultLevel }
                : model,
            );
      io.sendResult(id, splitPrimaryModels(withDefaults, primaryModels));
    };

    const catalog = params.listCommand
      ? await discovery.loadAgentModelCatalog(params.listCommand)
      : null;
    if (catalog) {
      const listDialect = resolveAcpDialect({
        ...(dialectId === undefined ? {} : { dialectId }),
        command: params.listCommand?.command ?? "",
      });
      const models = catalog.models.filter(
        (model) => !listDialect.hidesModel?.(model.id),
      );
      replyWithModels(
        params.parameterizedModelPicker && dialectId === "cursor"
          ? buildCursorParameterizedModelCatalog(models)
          : models,
      );
      return;
    }

    const agentDialect =
      params.agent === undefined
        ? undefined
        : resolveAcpDialect({
            ...(dialectId === undefined ? {} : { dialectId }),
            command: params.agent.command,
          });
    // Hermes local-model sync shares the model-list budget (#3605).
    const deadline =
      Date.now() +
      (agentDialect?.modelListBudgetMs ?? ACP_NATIVE_MODEL_LIST_BUDGET_MS);

    if (
      agentDialect?.id === "hermes" &&
      !process.env.VITEST &&
      process.env.ROOM_DISABLE_LOCAL_MODELS !== "1"
    ) {
      const changed = await syncHermesLocalProvidersConfig().catch(() => false);
      if (changed) discovery.invalidate();
    }

    const discovered =
      params.listCommand === undefined && params.agent
        ? await discovery.loadSessionDiscoveredModels({
            agent: params.agent,
            reasoningProbePriorityModelIds:
              params.reasoningProbePriorityModelIds,
            parameterizedModelPicker: params.parameterizedModelPicker,
            dialect: agentDialect,
            probeReasoning: params.nativeReasoning === undefined,
            deadline,
          })
        : { models: null };

    if (dialectId === "dsh") {
      if (!discovered.models) throw new Error("DeepSeek Harness returned no model catalog. Check the dsh installation.");
      replyWithModels(dshModels(discovered.models));
      return;
    }
    if (agentDialect?.id === "hermes" && discovered.models) {
      // Hermes also discovers shards directly from the router, beyond our configured list.
      const models = discovered.models.filter(({ id }) => {
        if (localEngineForModel(id) !== "llamacpp") return true;
        const shard = id.match(/-(\d{5})-of-\d{5}(?:\.gguf)?$/iu);
        return !shard || shard[1] === "00001";
      });
      // Hermes config options identify the local provider only in the model ID.
      replyWithModels(
        ensureOneDefault(models).map((model) =>
          isLocalProviderId(model.id.replace(/^custom:/iu, ""))
            ? { ...model, localOnly: true }
            : model,
        ),
      );
      return;
    }
    if (discovered.models) {
      // The model Grok itself defaults to leads the picker (#3335).
      const own = discovered.models.find((model) => model.isDefault);
      replyWithModels(
        discovered.models,
        agentDialect?.id === "grok" && own
          ? [own.id, ...params.primaryModels]
          : params.primaryModels,
      );
      return;
    }
    if (dialectId === "cursor") {
      // Host picker displays this error and update steps on cli_outdated (#3177).
      throw Object.assign(
        new Error(
          "Cursor returned no models. Your Cursor CLI may be out of date. Run `cursor-agent update`, then restart Cloudroom.",
        ),
        { code: "cli_outdated" },
      );
    }
    if (agentDialect?.id === "antigravity" || dialectId === "antigravity") {
      throw new Error(
        "Antigravity returned no models. Check your connection and try again.",
      );
    }

    const defaultModelName =
      discovered.currentModelId ??
      (params.listCommand === undefined && params.agent && agentDialect
        ? await discovery.readAgentDefaultModelName(
            params.agent,
            agentDialect,
            deadline,
          )
        : undefined);
    if (Date.now() >= deadline) {
      throw acpModelListTimeoutError(agentDialect);
    }
    io.sendResult(id, {
      models: [
        applyConfiguredReasoningToModel(acpDefaultModel(defaultModelName), {
          reasoningCli: params.reasoningCli,
          nativeReasoning: params.nativeReasoning,
        }),
      ],
      selectedOnlyModels: [],
    });
  }

  async function handleStartOrResumeOrFork(
    request: Extract<
      AcpBridgeCommand,
      { method: "thread/start" | "thread/resume" | "thread/fork" }
    > & { id: AcpBridgeRequestId },
  ): Promise<void> {
    if (
      request.method === "thread/fork" &&
      request.params.sourceProviderCheckpointId !== undefined
    ) {
      io.sendError(
        request.id,
        BRIDGE_JSON_RPC_ERRORS.FORK_CHECKPOINT_UNSUPPORTED,
        "ACP session/fork cannot fork at a checkpoint; only tip forks are supported",
      );
      return;
    }

    const params = request.params;
    const launchSpec = decodeLaunchSpec(params.options.providerOptions);
    if (launchSpec === null) {
      io.sendError(
        request.id,
        BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
        `Invalid params for "${request.method}": options.providerOptions.acpLaunchSpec is required by the ACP bridge`,
      );
      return;
    }

    const opts = decodeProviderOptions(params.options.providerOptions);
    const sessionParams = buildAcpSessionParams({
      additionalWorkspaceWriteRoots: opts.additionalWorkspaceWriteRoots ?? [],
      dialectId: opts.acpDialect,
      providerId: opts.acpProviderId,
      cwd: params.cwd,
      dynamicTools: params.dynamicTools,
      options: {
        ...params.options,
        skillRoots: deps.getConfiguredSkillRoots() ?? undefined,
      },
      parameterizedModelPicker: opts.parameterizedModelPicker === true,
      launchSpec,
      providerLabel: launchSpec.displayName,
      threadId: params.threadId,
    });

    const session = await startAgentSession(
      lifecycleDeps,
      request.method === "thread/resume"
        ? {
            kind: "resume",
            params: sessionParams,
            resumeProviderThreadId: request.params.providerThreadId,
            beforeTurn: true,
          }
        : request.method === "thread/fork"
          ? {
              kind: "fork",
              params: sessionParams,
              sourceProviderThreadId: request.params.sourceProviderThreadId,
            }
          : { kind: "start", params: sessionParams },
    );

    io.sendResult(request.id, {
      providerThreadId: session.providerThreadId,
      sessionRestorable: session.supportsLoadSession,
    });
  }

  async function handleTurnStart(
    request: Extract<AcpBridgeCommand, { method: "turn/start" }> & {
      id: AcpBridgeRequestId;
    },
  ): Promise<void> {
    const params = request.params;
    const pendingRestore = registry.getBackgroundRestore(params.threadId);
    if (pendingRestore) await pendingRestore;

    let session = registry.getLiveSession(params.threadId);
    if (session === undefined) {
      // Host reopens the thread once on no_active_session after a dropped rebuild (#3192, #3315).
      io.sendError(request.id, -32000, "No active ACP session", {
        reason: "no_active_session",
      });
      return;
    }
    if (registry.getPromptKind(session) !== null && !session.wake.active) {
      io.sendError(request.id, -32000, "A turn is already active");
      return;
    }

    const construction = applyAcpTurnSettings(
      session.construction,
      decodeLaunchSpec(params.options.providerOptions),
      params.options,
    );

    const needsSessionRestart =
      session.providerStreamClosed ||
      session.sessionLost ||
      (!switchesPermissionModeInPlace(session, construction) &&
        !switchesModelInPlace(session, construction) &&
        !isDeepStrictEqual(construction, session.construction));

    if (
      session.wake.active &&
      (isStandaloneBuiltinCompactCommand(params.input) || needsSessionRestart)
    ) {
      finishTurn(turnRunnerDeps, session, "end_turn");
    }

    if (session.providerStreamClosed || session.sessionLost) {
      const wasStreamClosed = session.providerStreamClosed;
      const previousProviderThreadId = session.providerThreadId;
      const recovered = await recoverSession(
        lifecycleDeps,
        session,
        construction,
      );
      if (typeof recovered === "string") {
        io.sendError(request.id, -32000, recovered);
        return;
      }
      session = recovered;
      io.sendNotification(BRIDGE_NOTIFICATION_METHODS.sessionReplaced, {
        threadId: params.threadId,
        providerThreadId: session.providerThreadId,
        reason: wasStreamClosed
          ? "The agent's connection closed; the ACP session was restarted and reloaded."
          : "The agent lost its session; the ACP session was restarted.",
        contextLost: session.providerThreadId !== previousProviderThreadId,
      });
    } else if (switchesPermissionModeInPlace(session, construction)) {
      session.construction = construction;
      session.policy.permissionMode = construction.permissionMode;
    } else if (!isDeepStrictEqual(construction, session.construction)) {
      let switchedInPlace = false;
      if (switchesModelInPlace(session, construction)) {
        const switchAbort = registry.beginInPlaceSwitch(
          params.threadId,
          session.generation,
        );
        if (switchAbort) {
          try {
            const selected = await selectAcpNativeModel({
              connection: session.connection,
              dialectId: session.dialect.id,
              sessionId: session.providerThreadId,
              configOptions: session.configOptions,
              models: session.models,
              modelSelection: construction.modelSelection,
              nativeReasoning: construction.nativeReasoning,
              signal: switchAbort.signal,
              unlistedModelConfigId: session.dialect.unlistedModelConfigId,
              allowUnlistedSetModel: true,
            });
            session.model = selected.model;
            session.configOptions = selected.configOptions;
            session.models = selected.models;
            session.construction = construction;
            session.policy.permissionMode = construction.permissionMode;
            switchedInPlace = true;
          } catch (error) {
            if (!switchAbort.signal.aborted && !isAcpMethodNotFound(error)) {
              throw error;
            }
          } finally {
            registry.finishInPlaceSwitch(params.threadId, session.generation);
          }
          if (switchAbort.signal.aborted) {
            io.sendError(
              request.id,
              -32000,
              "Stopped before the agent restarted; your message was not sent.",
              { reason: "stopped_before_send" },
            );
            return;
          }
        }
      }

      if (!switchedInPlace) {
        const previousProviderThreadId = session.providerThreadId;
        const previousConstruction = session.construction;
        const previousModel = session.model;
        const canReloadPrevious =
          session.supportsLoadSession &&
          session.dialect.openSession === undefined;

        try {
          session = await startAgentSession(lifecycleDeps, {
            kind: "resume",
            params: construction,
            resumeProviderThreadId: previousProviderThreadId,
            recovery: { reloadOnly: false },
          });
        } catch (error) {
          if (error instanceof AcpStartAbortedError) {
            // Host treats stopped_before_send as stopped rather than failed (#3036).
            io.sendError(
              request.id,
              -32000,
              "Stopped before the agent restarted; your message was not sent.",
              { reason: "stopped_before_send" },
            );
            return;
          }
          if (
            canReloadPrevious &&
            error instanceof AcpModelRejectedError &&
            error.rejectedModelId !== previousModel
          ) {
            // Return model_rejected immediately and reload the previous working session in the background (#2822).
            scheduleRejectedSwitchRestore(lifecycleDeps, {
              threadId: params.threadId,
              previousProviderThreadId,
              previousConstruction,
            });
          }
          throw error;
        }

        io.sendNotification(BRIDGE_NOTIFICATION_METHODS.sessionReplaced, {
          threadId: params.threadId,
          providerThreadId: session.providerThreadId,
          reason:
            "Execution settings changed; the ACP session was rebuilt to apply them.",
          contextLost: session.providerThreadId !== previousProviderThreadId,
        });
      }
    }

    const pending: AcpPendingTurnInput = {
      clientRequestId: params.clientRequestId,
      input: params.input,
      requestId: request.id,
    };
    if (isStandaloneBuiltinCompactCommand(params.input)) {
      startCompaction(turnRunnerDeps, session, pending);
    } else if (session.wake.active) {
      endWake(session);
      runPrompts(turnRunnerDeps, session, pending);
    } else {
      runTurn(turnRunnerDeps, session, pending);
    }
  }

  function handleTurnSteer(
    request: Extract<AcpBridgeCommand, { method: "turn/steer" }> & {
      id: AcpBridgeRequestId;
    },
  ): void {
    const params = request.params;
    const session = registry.getLiveSession(params.threadId);
    if (session === undefined) {
      io.sendError(request.id, -32000, "No active ACP session");
      return;
    }
    if (registry.getPromptKind(session) !== "turn") {
      const message = "No active turn to steer";
      io.sendError(request.id, ACP_BRIDGE_NO_ACTIVE_TURN_ERROR_CODE, message, {
        recovery: { kind: "staleTurn", message, retryable: false },
      });
      return;
    }

    const construction = applyAcpTurnSettings(session.construction, null, {
      permissionMode: params.options.permissionMode,
    });
    if (construction !== session.construction) {
      if (!switchesPermissionModeInPlace(session, construction)) {
        const agent =
          decodeLaunchSpec(params.options.providerOptions)?.displayName ??
          "This agent";
        io.sendError(
          request.id,
          -32000,
          `${agent} can't change its permission mode in the middle of a turn. Wait for the turn to finish or stop it, then send your message again.`,
          { reason: "steer_mode_rejected" },
        );
        return;
      }
      session.construction = construction;
      session.policy.permissionMode = construction.permissionMode;
    }

    const pending: AcpPendingTurnInput = {
      clientRequestId: params.clientRequestId,
      input: params.input,
      requestId: null,
    };
    if (session.wake.active) {
      endWake(session);
      io.sendResult(request.id, { threadId: params.threadId });
      runPrompts(turnRunnerDeps, session, pending);
      return;
    }

    const steerMeta = session.dialect.steerMeta;
    if (
      session.joinsSteering &&
      steerMeta !== undefined &&
      session.promptRequestPending &&
      !session.cancelRequested
    ) {
      io.sendResult(request.id, { threadId: params.threadId });
      joinSteer(io, session, steerMeta, pending);
      return;
    }

    session.queuedInputs.push(pending);
    requestSteerCancel(session);
    io.sendResult(request.id, { threadId: params.threadId });
  }

  async function handleCommand(
    request: AcpBridgeCommand & { id: AcpBridgeRequestId },
  ): Promise<void> {
    switch (request.method) {
      case "initialize": {
        const result: InitializeResult = {
          ok: true,
          protocolVersion: PROVIDER_BRIDGE_PROTOCOL_VERSION,
          capabilities: {
            sessionRestore: false,
            threadArchive: false,
            threadRename: false,
            threadGoalClear: false,
            threadGoalSet: false,
            fork: "tip",
            approvalEnforcedBy: "runtime",
            grammarVersions: [THREAD_DELTA_GRAMMAR_V3, THREAD_DELTA_GRAMMAR_V3],
            steerMode: "queue",
            stopsUnopenedTurns: false,
            skills: { configure: true },
          },
        };
        io.sendResult(request.id, result);
        return;
      }

      case "model/list": {
        const opts = decodeProviderOptions(request.params.providerOptions);
        const launchSpec = decodeLaunchSpec(request.params.providerOptions);
        const { cwd, fresh, env } = request.params;
        // Fresh refresh bypasses and fences older session discoveries after a model rejection (#1236).
        if (fresh) discovery.invalidate();
        await handleModelList(
          request.id,
          buildAcpModelListParams(
            launchSpec && {
              ...launchSpec,
              cwd: launchSpec.cwd ?? cwd,
              env: { ...launchSpec.env, ...env },
            },
            {
              parameterizedModelPicker: opts.parameterizedModelPicker === true,
              ...(opts.primaryModels === undefined
                ? {}
                : { primaryModels: [...opts.primaryModels] }),
              reasoningProbePriorityModelIds: [
                ...(opts.reasoningProbePriorityModelIds ?? []),
              ],
            },
          ),
          opts.acpDialect,
        );
        return;
      }

      case "provider/health":
        io.sendResult(
          request.id,
          await getAcpProviderHealth(
            buildMaintenanceTarget(request.params.providerOptions),
          ),
        );
        return;

      case "provider/usage":
        io.sendResult(
          request.id,
          await getAcpProviderUsage(
            buildMaintenanceTarget(request.params.providerOptions),
          ),
        );
        return;

      case "provider/installation/status":
        io.sendResult(
          request.id,
          await getAcpProviderInstallationStatus(
            buildMaintenanceTarget(request.params.providerOptions),
          ),
        );
        return;

      case "provider/installation/run":
        io.sendResult(
          request.id,
          await getAcpProviderInstallationRun({
            ...buildMaintenanceTarget(request.params.providerOptions),
            action: request.params.action,
          }),
        );
        return;

      case "thread/start":
      case "thread/resume":
      case "thread/fork":
        await handleStartOrResumeOrFork(request);
        return;

      case "turn/start":
        await handleTurnStart(request);
        return;

      case "turn/steer":
        handleTurnSteer(request);
        return;

      case "thread/stop":
        await registry.stopThread(request.params.threadId, {
          mode: request.params.intent === "release" ? "release" : "interrupt",
        });
        io.sendResult(request.id, { ok: true });
        return;

      case "thread/discard":
        io.sendResult(request.id, { ok: true });
        return;

      case "skills/configure":
        deps.configureSkills(request.params.roots);
        io.sendResult(request.id, { ok: true });
        return;
    }
  }

  return {
    handleParsedMessage(parsed: unknown): void {
      const stopRequested = threadStopRequestedSchema.safeParse(parsed);
      if (stopRequested.success) {
        registry.requestStop(stopRequested.data.params.threadId);
        return;
      }

      const response = decodeBridgeJsonRpcResponse(parsed);
      if (response && deps.dispatchRuntimeResponse(response)) {
        return;
      }

      const decoded = decodeJsonRpcRequest(parsed);
      if (decoded.kind === "ignored") return;
      if (decoded.kind === "unknown-method") {
        io.sendError(
          decoded.id,
          BRIDGE_JSON_RPC_ERRORS.METHOD_NOT_FOUND,
          `Unknown method "${decoded.method}"`,
        );
        return;
      }
      if (decoded.kind === "invalid-params") {
        io.sendError(
          decoded.id,
          BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
          `Invalid params for "${decoded.method}": ${decoded.issues}`,
        );
        return;
      }

      runBridgeRequest({
        request: decoded.request,
        handleRequest: (req) =>
          handleCommand(req).catch((error: unknown) => {
            const recovered = withAcpAuthRequiredRecovery(error);
            // Triggers server-side model re-listing on rejected model (#1236).
            throw recovered instanceof AcpModelRejectedError
              ? Object.assign(new Error(recovered.message), {
                  code: "model_rejected",
                })
              : recovered;
          }),
        sendError: io.sendError,
      });
    },
  };
}
