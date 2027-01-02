import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  BRIDGE_JSON_RPC_ERRORS,
  BRIDGE_NOTIFICATION_METHODS,
  PROVIDER_BRIDGE_PROTOCOL_VERSION,
  THREAD_DELTA_GRAMMAR_V3,
  buildShellEnvOverrides,
  createBridgeIo,
  createPendingToolCallTracker,
  decodeBridgeJsonRpcResponse,
  experimental_managedLlamaWindowCap as managedLlamaWindowCap,
  isStandaloneBuiltinCompactCommand,
  runBridgeRequest,
  type BridgeToolCallRequest,
  type InitializeResult,
} from "@cloudroom/plugin-sdk/provider-bridge";
import type { ImageContent } from "@earendil-works/pi-ai";
import {
  PI_PLUGIN_ID,
  type InteractionUiRequest,
} from "../extension-ui-contract.js";
import {
  buildPiSessionParams,
  buildPiTurnOptions,
  type PiSessionParams,
} from "../session-params.js";
import {
  closeAllPiCatalogs,
  createLiveContextWindowResolver,
  currentPiModel,
  getPiCatalog,
  peekPiCatalog,
} from "./catalog.js";
import {
  createExtensionUiCoordinator,
  type ExtensionUiCoordinator,
} from "./extension-ui.js";
import {
  decodePiBridgeRequest,
  parseStopRequestedThreadId,
  type PiBridgeCommand,
  type PiBridgeRequest,
} from "./protocol-codec.js";
import {
  getPiInstallGate,
  getPiProviderInstallationRun,
  getPiProviderInstallationStatus,
  piHealthResult,
  resetPiInstallGateForTests,
} from "./provider-maintenance.js";
import { ROOM_PI_EXTENSION_SOURCE } from "./room-pi-extension.js";
import { PiRpcSession, type PiRpcSessionOptions } from "./rpc-session.js";
import {
  findMissingResumedCwd,
  findUsablePersistedCwd,
  repointPersistedSessionCwd,
} from "./session-file-cwd.js";
import {
  resolvePiBridgeSessionDir,
  resolvePiSessionFilePath,
} from "./session-paths.js";
import {
  ThreadSessionRegistry,
  type SessionGeneration,
  type ThreadSessionOwner,
} from "./session-registry.js";
import { extractPiPromptInput } from "./turn-input.js";

export interface BridgeNotification {
  jsonrpc: "2.0";
  method: string;
  params: Record<string, unknown>;
}

export type BridgeTransport = ReturnType<
  typeof createBridgeIo<
    BridgeNotification | BridgeToolCallRequest | InteractionUiRequest
  >
>;

/**
 * `env` with one model's window cut to the smaller one Cloudroom's llama.cpp
 * server steps down to (#4372), keeping its endpoint and the other entries.
 * Undefined when the model is elsewhere or its window did not shrink.
 */
function withManagedLlamaCap(
  env: string,
  provider: string,
  id: string,
): string | undefined {
  const providers: Array<{
    id: string;
    baseUrl: string;
    models: Array<{
      id: string;
      contextWindow: number;
      maxTokens: number;
      windowReduced?: boolean;
    }>;
  }> = JSON.parse(env);
  const entry = providers.find((item) => item.id === provider);
  const model = entry?.models.find((item) => item.id === id);
  const cap = entry ? managedLlamaWindowCap(entry.baseUrl) : null;
  if (!model || !cap || cap.contextWindow >= model.contextWindow)
    return undefined;
  Object.assign(model, cap, { windowReduced: true });
  return JSON.stringify(providers);
}

export class PiBridgeController {
  private nativePi = true;
  private closeTextBeforeTools = false;
  private configuredSkills: string[] | null = null;
  private scratchDir: string | null = null;
  private ownsScratchDir = false;

  private readonly toolTracker: ReturnType<typeof createPendingToolCallTracker>;
  private readonly extensionUi: ExtensionUiCoordinator;
  private readonly contextWindows = createLiveContextWindowResolver();
  private readonly registry: ThreadSessionRegistry;

  constructor(private readonly io: BridgeTransport) {
    this.toolTracker = createPendingToolCallTracker({ sendToolCall: io.send });
    this.extensionUi = createExtensionUiCoordinator({
      sendInteractionRequest: io.send,
    });
    this.registry = new ThreadSessionRegistry({
      sendNotification: io.send,
      forwardToolCall: this.toolTracker.forwardToolCall,
      resolvePendingToolCalls: this.toolTracker.resolvePendingToolCalls,
      extensionUi: this.extensionUi,
      resolveContextWindow: this.contextWindows.resolve,
      closeTextBeforeTools: () => this.closeTextBeforeTools,
      onLiveModelDiscovered: (model) => this.contextWindows.learn([model]),
    });
  }

  configureHostContext(context: { pluginId: string; tempDir: string }): void {
    this.nativePi = context.pluginId === PI_PLUGIN_ID;
    this.closeTextBeforeTools =
      context.pluginId === "provider-uncensored" ||
      context.pluginId === "provider-cloudroom-agent";
    this.scratchDir = join(context.tempDir, "pi");
    this.ownsScratchDir = false;
    mkdirSync(this.scratchDir, { recursive: true });
  }

  getScratchDir(): string {
    if (this.scratchDir === null) {
      this.scratchDir = join(
        tmpdir(),
        `room-pi-bridge-${process.pid}-${Math.random().toString(16).slice(2)}`,
      );
      this.ownsScratchDir = true;
      mkdirSync(this.scratchDir, { recursive: true });
    }
    return this.scratchDir;
  }

  getSessionStats(): {
    activeSessions: number;
    retainedTranslatorThreads: number;
  } {
    return {
      activeSessions: this.registry.activeCount(),
      retainedTranslatorThreads: this.registry.retainedTranslatorThreadCount(),
    };
  }

  async shutdownAll(reason: string): Promise<void> {
    await this.registry.closeAll(reason);
    await closeAllPiCatalogs();
  }

  async resetForTests(): Promise<void> {
    await this.shutdownAll("Pi bridge test teardown");
    resetPiInstallGateForTests();
    if (this.scratchDir !== null && this.ownsScratchDir) {
      rmSync(this.scratchDir, { recursive: true, force: true });
      this.scratchDir = null;
      this.ownsScratchDir = false;
    }
  }

  handleParsedMessage = (parsed: unknown): void => {
    const stopThreadId = parseStopRequestedThreadId(parsed);
    if (stopThreadId !== null) {
      this.registry.handleStopRequested(stopThreadId);
      return;
    }

    const response = decodeBridgeJsonRpcResponse(parsed);
    if (response) {
      if (this.extensionUi.handleRuntimeResponse(response)) return;
      if (this.toolTracker.handleToolCallResponse(response)) return;
    }

    const decoded = decodePiBridgeRequest(parsed);
    switch (decoded.kind) {
      case "ignored":
        return;
      case "unknown-method":
        this.io.sendError(
          decoded.id,
          BRIDGE_JSON_RPC_ERRORS.METHOD_NOT_FOUND,
          `Unknown method "${decoded.method}"`,
        );
        return;
      case "invalid-params":
        this.io.sendError(
          decoded.id,
          BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
          `Invalid params for "${decoded.method}": ${decoded.issues}`,
        );
        return;
      case "request":
        runBridgeRequest({
          request: decoded.request,
          handleRequest: (req) => this.dispatchCommand(req),
          sendError: this.io.sendError,
        });
        return;
    }
  };

  /** Materializes the bundled extension before each spawn (OS temp cleaners can delete it, #1202). */
  private ensureExtensionPath(): string {
    const dir = this.getScratchDir();
    const extPath = join(dir, "room-pi-extension.mjs");
    if (!existsSync(extPath)) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(extPath, ROOM_PI_EXTENSION_SOURCE, "utf8");
    }
    return extPath;
  }

  private buildSessionParams(
    params: Extract<PiBridgeCommand, { method: "thread/start" }>["params"],
  ): PiSessionParams {
    return buildPiSessionParams({
      threadId: params.threadId,
      cwd: params.cwd,
      options: params.options,
      instructionMode: params.instructionMode,
      dynamicTools: params.dynamicTools,
      additionalSkillPaths: this.configuredSkills ?? undefined,
    });
  }

  private async resolveModel(
    requested: string,
    cwd: string,
  ): Promise<{ provider: string; id: string }> {
    const canonical = currentPiModel(requested);
    const extPath = this.ensureExtensionPath();
    const slash = canonical.indexOf("/");
    if (slash > 0) {
      const provider = canonical.slice(0, slash);
      const id = canonical.slice(slash + 1);
      const warm = peekPiCatalog(cwd);
      if (warm !== null) {
        const models = await (await warm).rawModels();
        if (
          models.some((m) => m.provider === provider) &&
          !models.some((m) => m.provider === provider && m.id === id)
        ) {
          throw new Error(
            `Pi model "${canonical}" is not served by provider "${provider}" on this host.`,
          );
        }
      }
      return { provider, id };
    }

    const catalog = await getPiCatalog(cwd, extPath);
    const matches = (await catalog.rawModels()).filter(
      (m) => m.id === canonical,
    );
    if (matches.length > 1) {
      const providers = matches.map((m) => String(m.provider)).join(", ");
      throw new Error(
        `Ambiguous Pi model "${canonical}": served by ${providers}. Prefix it with the provider you want.`,
      );
    }
    const sole = matches[0];
    if (!sole || typeof sole.provider !== "string") {
      throw new Error(`Failed to resolve Pi model "${canonical}"`);
    }
    return { provider: sole.provider, id: canonical };
  }

  private async buildRpcOptions(args: {
    params: PiSessionParams;
    providerThreadId: string;
    threadId: string;
    preResolvedModel?: { provider: string; id: string };
  }): Promise<Omit<PiRpcSessionOptions, "onExtensionUiRequest">> {
    const model =
      args.preResolvedModel !== undefined
        ? args.preResolvedModel
        : args.params.model
          ? await this.resolveModel(args.params.model, args.params.cwd)
          : undefined;
    return {
      cwd: args.params.cwd,
      ...(model ? { model } : {}),
      sessionFilePath: resolvePiSessionFilePath({
        env: process.env,
        threadId: args.providerThreadId,
      }),
      sessionDir: resolvePiBridgeSessionDir({ env: process.env }),
      systemPrompt: args.params.baseInstructions,
      appendSystemPrompt: args.params.appendSystemPrompt,
      shellEnvOverrides: args.params.shellEnvOverrides,
      commandGuardEnabled: args.params.commandGuardEnabled,
      ...(args.params.additionalSkillPaths
        ? { additionalSkillPaths: [...args.params.additionalSkillPaths] }
        : {}),
      ...(args.params.thinkingLevel
        ? { thinkingLevel: args.params.thinkingLevel }
        : {}),
      ...(args.params.dynamicTools && args.params.dynamicTools.length > 0
        ? { dynamicTools: args.params.dynamicTools }
        : {}),
      scratchDir: this.getScratchDir(),
      extensionPath: this.ensureExtensionPath(),
      recordThreadId: args.threadId,
    };
  }

  private async dispatchCommand(request: PiBridgeRequest): Promise<void> {
    switch (request.method) {
      case "initialize": {
        const result: InitializeResult = {
          protocolVersion: PROVIDER_BRIDGE_PROTOCOL_VERSION,
          capabilities: {
            sessionRestore: true,
            threadArchive: false,
            threadRename: false,
            threadGoalClear: false,
            threadGoalSet: false,
            fork: "checkpoint",
            approvalEnforcedBy: "runtime",
            grammarVersions: [THREAD_DELTA_GRAMMAR_V3, THREAD_DELTA_GRAMMAR_V3],
            steerMode: "inject",
            stopsUnopenedTurns: this.nativePi,
            skills: { configure: true },
          },
        };
        this.io.sendResult(request.id, result);
        break;
      }
      case "model/list":
        await this.handleModelList(request.id, request.params);
        break;
      case "provider/health":
        await this.handleProviderHealth(request.id, request.params);
        break;
      case "provider/usage":
        this.io.sendResult(request.id, { supported: false });
        break;
      case "provider/installation/status":
        this.io.sendResult(request.id, await getPiProviderInstallationStatus());
        break;
      case "provider/installation/run":
        this.io.sendResult(
          request.id,
          await getPiProviderInstallationRun(request.params.action),
        );
        break;
      case "thread/start":
        await this.openThreadSession(
          request.id,
          request.params.threadId,
          `pi_${randomUUID()}`,
          this.buildSessionParams(request.params),
        );
        break;
      case "thread/resume": {
        const missingCwd = findMissingResumedCwd(
          request.params.providerThreadId,
        );
        if (missingCwd !== null && !existsSync(request.params.cwd ?? "")) {
          this.io.sendError(
            request.id,
            -32000,
            `Cannot resume: the pi session's working directory "${missingCwd}" no longer exists.`,
          );
          break;
        }
        await this.openThreadSession(
          request.id,
          request.params.threadId,
          request.params.providerThreadId,
          this.buildSessionParams(request.params),
        );
        break;
      }
      case "thread/fork":
        await this.handleThreadFork(request.id, request.params);
        break;
      case "turn/start":
        await this.handleTurnStart(request.id, request.params);
        break;
      case "turn/steer":
        await this.handleTurnSteer(request.id, request.params);
        break;
      case "thread/stop":
        await this.handleThreadStop(request.id, request.params);
        break;
      case "thread/discard":
        this.io.sendResult(
          request.id,
          await this.handleThreadDiscard(request.params),
        );
        break;
      case "skills/configure":
        this.configuredSkills = request.params.roots.map((root) => root.path);
        this.io.sendResult(request.id, { ok: true });
        break;
    }
  }

  private async handleModelList(
    id: string | number,
    params: { cwd?: string; fresh?: boolean; env?: Record<string, string> },
  ): Promise<void> {
    const gate = await getPiInstallGate();
    if (!gate.ok) {
      const msg =
        gate.status === "not_installed"
          ? "Could not find the pi CLI on this host. Install @earendil-works/pi-coding-agent and retry."
          : (gate.statusMessage ?? "Pi is not supported on this host.");
      const data =
        gate.status === "unsupported_version"
          ? { reason: "cli_outdated" }
          : gate.status === "not_installed" && gate.launchMissing
            ? { reason: "missing_executable" }
            : undefined;
      this.io.sendError(id, -32000, msg, data);
      return;
    }

    try {
      const catalog = await getPiCatalog(
        params.cwd ?? process.cwd(),
        this.ensureExtensionPath(),
        params.env,
      );
      const snapshot = await catalog.fetchSnapshot({
        fresh: params.fresh,
        env: params.env,
      });
      this.contextWindows.learn(snapshot.raw);
      this.io.sendResult(id, snapshot.available);
    } catch (error) {
      this.io.sendError(
        id,
        -32000,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private async handleProviderHealth(
    id: string | number,
    params: { cwd?: string; providerId: string },
  ): Promise<void> {
    const gate = await getPiInstallGate();
    if (!gate.ok) {
      this.io.sendResult(id, gate.result);
      return;
    }

    const { installedVersion } = gate;
    try {
      const catalog = await getPiCatalog(
        params.cwd ?? process.cwd(),
        this.ensureExtensionPath(),
      );
      const snapshot = await catalog.fetchSnapshot();
      this.contextWindows.learn(snapshot.raw);
      const { models, selectedOnlyModels } = snapshot.available;
      const modelCount = models.length + selectedOnlyModels.length;
      const localOnly =
        modelCount > 0 &&
        !models.some((m) => !m.localOnly) &&
        !selectedOnlyModels.some((m) => !m.localOnly);
      this.io.sendResult(
        id,
        piHealthResult(modelCount > 0 ? "ready" : "unauthenticated", {
          providerId: params.providerId,
          installedVersion,
          modelCount,
          localOnly,
          statusMessage:
            modelCount > 0
              ? null
              : "Pi has no authenticated model provider available.",
        }),
      );
    } catch (error) {
      this.io.sendResult(
        id,
        piHealthResult("unknown", {
          installedVersion,
          statusMessage: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }

  private async openThreadSession(
    id: string | number,
    threadId: string,
    providerThreadId: string,
    params: PiSessionParams,
    existingTicket?: number,
  ): Promise<void> {
    const ticket =
      existingTicket ?? this.registry.claimOperationTicket(threadId);
    if (this.registry.get(threadId)) {
      await this.registry.closeThread({
        threadId,
        message: "Pi thread session replaced while tool call was pending",
        preserveTicket: ticket,
      });
    }
    if (!this.registry.isTicketValid(threadId, ticket)) {
      throw new Error("Pi session stopped");
    }

    const sessionOptions = await this.buildRpcOptions({
      params,
      providerThreadId,
      threadId,
    });
    if (!this.registry.isTicketValid(threadId, ticket)) {
      throw new Error("Pi session stopped");
    }

    repointPersistedSessionCwd(providerThreadId, params.cwd);
    const effectiveCwd = findUsablePersistedCwd(providerThreadId) ?? params.cwd;
    const owner = await this.registry.openFreshSession({
      threadId,
      providerThreadId,
      cwd: effectiveCwd,
      params,
      sessionOptions,
      operationTicket: ticket,
    });
    if (!this.registry.isTicketValid(threadId, ticket)) {
      await this.registry.closeThread({
        threadId,
        message: "Pi thread session superseded during startup",
        preserveTicket: ticket,
      });
      throw new Error("Pi session stopped");
    }
    this.registry.emitThreadIdentity(threadId, providerThreadId);
    this.registry.emitResetBoundary(owner);
    this.io.sendResult(id, { providerThreadId, sessionRestorable: true });
  }

  private async handleThreadFork(
    id: string | number,
    params: Extract<PiBridgeCommand, { method: "thread/fork" }>["params"],
  ): Promise<void> {
    const sourceFile = resolvePiSessionFilePath({
      env: process.env,
      threadId: params.sourceProviderThreadId,
    });
    if (!existsSync(sourceFile)) {
      this.io.sendError(
        id,
        -32000,
        `Cannot fork: source pi session file not found for thread "${params.sourceProviderThreadId}"`,
      );
      return;
    }

    const ticket = this.registry.claimOperationTicket(params.threadId);
    const sessionDir = resolvePiBridgeSessionDir({ env: process.env });
    const targetFile = resolvePiSessionFilePath({
      env: process.env,
      threadId: params.threadId,
    });
    const stagingFile = join(
      sessionDir,
      `.pi-fork-${process.pid}-${randomUUID()}.jsonl`,
    );
    mkdirSync(sessionDir, { recursive: true });

    try {
      await PiRpcSession.forkSessionFile({
        sourceFile,
        targetFile: stagingFile,
        cwd: params.cwd,
        sessionDir,
        ...(params.sourceProviderCheckpointId !== undefined
          ? { checkpointId: params.sourceProviderCheckpointId }
          : {}),
        extensionPath: this.ensureExtensionPath(),
        scratchDir: this.getScratchDir(),
        recordThreadId: params.threadId,
      });
      if (!this.registry.isTicketValid(params.threadId, ticket)) {
        rmSync(stagingFile, { force: true });
        this.io.sendError(id, -32000, "Pi session stopped");
        return;
      }
      if (existsSync(stagingFile)) {
        renameSync(stagingFile, targetFile);
      }
    } catch (error) {
      rmSync(stagingFile, { force: true });
      this.io.sendError(
        id,
        -32000,
        error instanceof Error ? error.message : String(error),
      );
      return;
    }

    await this.openThreadSession(
      id,
      params.threadId,
      params.threadId,
      this.buildSessionParams(params),
      ticket,
    );
  }

  private async reconcileOptions(
    owner: ThreadSessionOwner,
    options: Extract<
      PiBridgeCommand,
      { method: "turn/start" }
    >["params"]["options"],
  ): Promise<SessionGeneration> {
    const active = owner.active;
    const { construction } = active;
    const desired = buildPiTurnOptions(options);

    const nextEnv =
      options.envVars && Object.keys(options.envVars).length > 0
        ? {
            ROOM_THREAD_ID: owner.threadId,
            ...buildShellEnvOverrides(options.envVars),
          }
        : undefined;
    const envChanged =
      nextEnv !== undefined &&
      !isDeepStrictEqual(nextEnv, construction.shellEnvOverrides);
    const candidateModel =
      desired.model !== undefined && desired.model !== construction.model
        ? desired.model
        : undefined;
    const thinkingChanged =
      desired.thinkingLevel !== undefined &&
      desired.thinkingLevel !== construction.thinkingLevel;
    // Pi keeps the window it started with. After our llama.cpp server steps down,
    // rebuild on the same model with the smaller window and no discovery (#4372).
    const live = active.session.getLiveModel();
    const registered = active.session.getLocalProvidersEnv();
    const cappedLocalProviders =
      live?.provider && live.id && registered
        ? withManagedLlamaCap(registered, live.provider, live.id)
        : undefined;
    const windowShrank = cappedLocalProviders !== undefined;

    if (
      !envChanged &&
      candidateModel === undefined &&
      !thinkingChanged &&
      !windowShrank
    ) {
      return active;
    }

    const resolvedModel =
      candidateModel !== undefined
        ? await this.resolveModel(candidateModel, construction.cwd)
        : undefined;
    const modelChanged =
      resolvedModel !== undefined &&
      (active.constructionModel === undefined ||
        active.constructionModel.provider !== resolvedModel.provider ||
        active.constructionModel.id !== resolvedModel.id);

    if (!envChanged && !modelChanged && !thinkingChanged && !windowShrank) {
      return active;
    }

    const nextParams: PiSessionParams = {
      ...construction,
      ...(nextEnv !== undefined ? { shellEnvOverrides: nextEnv } : {}),
      ...(desired.model !== undefined ? { model: desired.model } : {}),
      ...(desired.thinkingLevel !== undefined
        ? { thinkingLevel: desired.thinkingLevel }
        : {}),
    };

    repointPersistedSessionCwd(active.providerThreadId, nextParams.cwd);
    const sessionOptions = await this.buildRpcOptions({
      params: nextParams,
      providerThreadId: active.providerThreadId,
      threadId: owner.threadId,
      preResolvedModel: modelChanged ? resolvedModel : active.constructionModel,
    });
    if (!modelChanged && windowShrank) {
      sessionOptions.localProvidersEnv = cappedLocalProviders;
    }
    const effectiveCwd =
      findUsablePersistedCwd(active.providerThreadId) ?? nextParams.cwd;

    const replacement = await this.registry.replaceGeneration({
      owner,
      expectedActive: active,
      cwd: effectiveCwd,
      params: nextParams,
      sessionOptions,
    });

    this.registry.emitThreadIdentity(
      owner.threadId,
      replacement.providerThreadId,
    );
    this.registry.emitResetBoundary(owner);
    this.io.send({
      jsonrpc: "2.0",
      method: BRIDGE_NOTIFICATION_METHODS.sessionReplaced,
      params: {
        threadId: owner.threadId,
        providerThreadId: replacement.providerThreadId,
        reason:
          "Execution settings changed; the pi session was rebuilt to apply them.",
        contextLost: false,
      },
    });
    return replacement;
  }

  private runPrompt(
    owner: ThreadSessionOwner,
    gen: SessionGeneration,
    text: string,
    images: ImageContent[],
  ): Promise<void> {
    gen.inFlightPrompts += 1;
    const dispatch = gen.session.prompt(
      text,
      images.length > 0 ? images : undefined,
    );
    void dispatch.settled.then((outcome) => {
      gen.inFlightPrompts = Math.max(0, gen.inFlightPrompts - 1);
      if (outcome !== null) {
        this.registry.reportPromptSettled(owner, gen, outcome.error);
      }
    });
    return dispatch.consumed;
  }

  private async handleTurnStart(
    id: string | number,
    params: Extract<PiBridgeCommand, { method: "turn/start" }>["params"],
  ): Promise<void> {
    const { threadId } = params;
    const owner = this.registry.getActive(threadId);
    if (!owner) {
      if (this.registry.isDeadThread(threadId)) {
        if (this.nativePi) {
          this.io.sendError(id, -32000, "Pi exited", {
            reason: "no_active_session",
          });
        } else {
          this.io.sendError(id, -32000, "No active Pi session");
        }
        return;
      }
      this.io.sendError(
        id,
        -32000,
        "No active pi session",
        this.nativePi && !this.registry.get(threadId)
          ? { reason: "no_active_session" }
          : undefined,
      );
      return;
    }
    if (this.nativePi && owner.active.session.exited) {
      this.io.sendError(id, -32000, "Pi exited", {
        reason: "no_active_session",
      });
      return;
    }
    if (owner.pendingTurnStart !== null) {
      this.io.sendError(id, -32000, "Pi is still starting a turn.", {
        reason: "turn_busy",
      });
      return;
    }

    const notifyCompaction = (active: boolean) =>
      this.io.send({
        jsonrpc: "2.0",
        method: "pi/compaction",
        params: { threadId, requestId: id, active },
      });

    const initialGen = owner.active;
    let activeGen = initialGen;
    const gate = { stopped: false };
    if (this.nativePi) {
      owner.pendingTurnStart = gate;
      initialGen.session.onAutoCompaction = notifyCompaction;
    }

    try {
      if (this.nativePi && activeGen.session.compacting) {
        notifyCompaction(true);
        await activeGen.session.compacting;
        if (owner.phase !== "active") throw new Error("Pi session stopped");
      }

      activeGen = await this.reconcileOptions(owner, params.options);
      if (
        this.nativePi &&
        (gate.stopped ||
          owner.phase !== "active" ||
          this.registry.get(threadId) !== owner)
      ) {
        throw new Error("Pi session stopped");
      }

      if (isStandaloneBuiltinCompactCommand(params.input)) {
        this.registry.emitDeltas(threadId, [
          { kind: "input.accepted", clientRequestId: params.clientRequestId },
        ]);
        void activeGen.session.compact().then(
          () => this.registry.reportPromptSettled(owner, activeGen),
          (err: unknown) =>
            this.registry.reportPromptSettled(owner, activeGen, err),
        );
      } else {
        const promptInput = extractPiPromptInput(params.input);
        if (promptInput === null) {
          this.io.sendError(
            id,
            BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
            "Missing input text",
          );
          return;
        }
        if (this.nativePi) {
          activeGen.session.onAutoCompaction = notifyCompaction;
        }
        await this.runPrompt(
          owner,
          activeGen,
          promptInput.text,
          promptInput.images,
        );
        this.registry.emitDeltas(threadId, [
          { kind: "input.accepted", clientRequestId: params.clientRequestId },
        ]);
      }
      this.io.sendResult(id, { threadId });
    } catch (error) {
      if (this.nativePi && (gate.stopped || owner.phase !== "active")) {
        this.io.sendError(id, -32000, "Stopped before message was sent.", {
          reason: "stopped_before_send",
        });
      } else {
        this.io.sendError(
          id,
          -32000,
          error instanceof Error ? error.message : String(error),
        );
      }
    } finally {
      if (owner.pendingTurnStart === gate) owner.pendingTurnStart = null;
      for (const gen of [initialGen, activeGen]) {
        if (gen.session.onAutoCompaction === notifyCompaction) {
          delete gen.session.onAutoCompaction;
        }
      }
    }
  }

  private async handleTurnSteer(
    id: string | number,
    params: Extract<PiBridgeCommand, { method: "turn/steer" }>["params"],
  ): Promise<void> {
    const owner = this.registry.getActive(params.threadId);
    if (!owner) {
      this.io.sendError(
        id,
        -32000,
        this.registry.isDeadThread(params.threadId)
          ? "No active Pi session"
          : "No active pi session",
      );
      return;
    }
    const input = extractPiPromptInput(params.input);
    if (input === null) {
      this.io.sendError(
        id,
        BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
        "Missing input text",
      );
      return;
    }
    if (owner.active.session.getIsCompacting()) {
      this.io.sendError(
        id,
        -32000,
        "Cannot steer while context compaction is active",
      );
      return;
    }
    try {
      await owner.active.session.steer(
        input.text,
        input.images.length > 0 ? input.images : undefined,
      );
      this.registry.emitDeltas(params.threadId, [
        { kind: "input.accepted", clientRequestId: params.clientRequestId },
      ]);
      this.io.sendResult(id, { threadId: params.threadId });
    } catch (error) {
      this.io.sendError(
        id,
        -32000,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private async handleThreadStop(
    id: string | number,
    params: Extract<PiBridgeCommand, { method: "thread/stop" }>["params"],
  ): Promise<void> {
    const owner = this.registry.getActive(params.threadId);
    if (params.intent === "interrupt" && owner !== undefined) {
      this.registry.emitDeltas(params.threadId, [{ kind: "session.ended" }]);
    }
    const providerCheckpointId =
      (await this.registry.closeThread({
        threadId: params.threadId,
        message: "Pi thread stopped while tool call was pending",
      })) ?? null;
    this.io.sendResult(id, { ok: true, providerCheckpointId });
  }

  private async handleThreadDiscard(
    params: Extract<PiBridgeCommand, { method: "thread/discard" }>["params"],
  ): Promise<{ ok: true }> {
    await this.registry.closeThread({
      threadId: params.threadId,
      message: "Pi staged thread discarded while tool call was pending",
    });
    rmSync(
      resolvePiSessionFilePath({
        env: process.env,
        threadId: params.providerThreadId,
      }),
      { force: true },
    );
    return { ok: true };
  }
}
