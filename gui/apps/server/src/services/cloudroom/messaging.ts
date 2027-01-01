import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { cloudroomCommands, cloudroomThreads, getThreadSpeed, type DbQueryConnection } from "@cloudroom/db";
import { EXPERIMENT_TAG, isExperiment, limitedNote, cliSelectsModel, cloudLoginProvider, defaultReasoningLevel, isStandaloneBuiltinClearCommand, isStandaloneBuiltinCompactCommand, PERSONAL_PROJECT_ID, promptInputSchema, reasoningLevelSchema, reconcileReasoningLevel, type ReasoningLevel, type Thread } from "@cloudroom/domain";
import type { CreateThreadRequest, EditMessageRequest, EditMessageResponse, SendMessageResponse } from "@cloudroom/server-contract";
import { ApiError } from "../../errors.js";
import type { CloudAccountAuth } from "./account-auth.js";
import { authRequiredMessages, CloudroomError } from "./client.js";
import type { CloudChildren } from "./children.js";
import { appRequestId } from "./cloud-threads.js";
import { appendStartProgress, isCloudProvider, isPi, projectFollowUp, projectInitialPrompt, retractStillQueuedPrompts, type StartStep } from "./events.js";
import { cloudForkOf, hasLocalCode, releaseForkThread } from "./fork.js";
import type { CloudLifecycle } from "./lifecycle.js";
import { localProjectNote, workspaceId, workspaceName } from "./project-copy.js";
import { assertCloudPiModel, assertCodexModel, automaticReasoning, cloudOffersTier, cloudPromptLimit, cloudStep, commandReasoning, connectionFailure, coreModel, feature, followUpPayload, harnessProfile, isCloudThread, modelPickSchema, noAnswer, promptPayload, publicError, reasoningLevels, refusal, ROOT_WORKSPACE, sameStoredPrompt, startsWork, takesNoEffort, telemetryErrorCode, unsentWork, validateFollowUpReasoning, validateReasoning, type Capabilities, type CloudMessageRequest } from "./protocol.js";
import { captureModelSwitch } from "./setup-telemetry.js";
import type { CloudQueue } from "./queue.js";
import { retryHermes } from "./hermes-retry.js";
import { cancelUnsentCompact, clearContext, compact, keyFields, setGoal, type CloudGoal } from "./session-controls.js";
import { requireSignedIn } from "./signed-out.js";
import type { CloudRuntime } from "./runtime.js";
import { BUDGET_LIMIT, SANDBOX_PREFIX, SandboxAsleep, VPS_MISSING, sandboxThread, startRefused } from "./sandboxes.js";
import type { CloudStatusPreviews } from "./status-previews.js";
import { cloudThreadStatus } from "./thread-status.js";
import { binding, command, commands, initialPromptCommand, isFailedStart, queuedPrompts, saveBinding, saveCommandState, personal, saveStatus, teleportBlocked, unstartedTurn, type Binding, type Command } from "./store.js";
import { copyLogins } from "./sync.js";

export interface MessagingHooks {
  start: () => void;
  deliver: (threadId: string) => Promise<void>;
  deliverWhenAwake: (threadId: string) => Promise<void>;
  asleep: (threadId: string) => void;
}

/** Handles Cloud thread creation, turn submission, stop/resume, model switches, compact, goal, and rewind edits. */
export class CloudMessaging {
  constructor(
    private readonly rt: CloudRuntime,
    private readonly auth: CloudAccountAuth,
    private readonly statusPreviews: CloudStatusPreviews,
    private readonly children: CloudChildren,
    private readonly lifecycle: CloudLifecycle,
    private readonly queue: CloudQueue,
    private readonly hooks: MessagingHooks,
  ) {}

  threadStatus(threadId: string) {
    const status = cloudThreadStatus(this.rt, this.queue, threadId);
    return status && { ...status, codexHealing: this.auth.codexHealing };
  }

  async create(request: CreateThreadRequest, awaitingCore = false, fork?: { sourceThreadId: string; endSequence: number }): Promise<Thread> {
    const limited = request.cloudSecrets !== undefined && request.cloudSecrets !== "all", from = request.parentThreadId ? this.rt.host.getThread(request.parentThreadId) : null;
    // A fork and a Cloud thread's child also get their source's files from here, and an own Core server has one set of keys.
    // Signed out, connection() throws its sign-in error first, as without --secrets (#5340).
    const elsewhere = request.originKind || request.sourceThreadId || (from && isCloudThread(from));
    if ((limited || request.cloudAllowMac) && (elsewhere || (!await this.rt.newThreadsInSandboxes() && await this.rt.connection()))) {
      // Only the user's own Core server (a saved token, no account) gets its own code: scans start readers there without it.
      const ownCore = !elsewhere && !(await this.rt.savedConnection())?.account;
      throw new ApiError(400, ownCore ? "cloudroom_own_core" : "cloudroom_unsupported", "--secrets and --allow-mac need a new thread in a Cloud sandbox of its own. They don't work for a fork, or on your own Core server. A Cloud thread limits its own children: ask it to start this one.");
    }
    if (request.originKind === "fork" && request.sourceThreadId && !fork) return this.lifecycle.createFork(request, request.sourceThreadId);
    const parentId = request.originKind || request.sourceThreadId ? undefined : request.parentThreadId;
    const parent = parentId ? this.rt.host.getThread(parentId) : null;
    // A Cloud parent's child gets a sandbox of its own with a copy of the parent's code (ADR 0229).
    const codeFrom = parent && isCloudThread(parent) ? parent.id : fork?.sourceThreadId;
    if (parent && codeFrom && request.projectId !== parent.projectId) throw new ApiError(400, "cloudroom_unsupported", "A child thread belongs to its parent's project.");
    if (parentId) this.rt.host.assertValidParent(parentId, Boolean(codeFrom));
    const sandbox = await this.rt.newThreadsInSandboxes();
    const connection = sandbox ? null : await this.rt.connection();
    // A Local parent's child starts from its folder too, so nothing has to be pushed first (ADR 20261226-203400). One that names
    // a pushed branch, or gets fewer keys (that folder can hold .env files), starts from GitHub.
    const localCode = !codeFrom && parent && sandbox && !limited && !request.baseBranch && request.projectId === parent.projectId && request.projectId !== PERSONAL_PROJECT_ID
      && await hasLocalCode(this.rt.host.deps, parent) ? parent.id : undefined;
    const experiment = isExperiment(request.cloudSecrets), envFiles = !experiment && request.cloudSecrets?.split(",").some((name) => name.trim() === ".env");
    const keys = { ...await keyFields(this.rt, codeFrom), ...(limited ? { secrets: request.cloudSecrets, ...(envFiles ? {} : { no_env: true }) } : {}), allow_mac: request.cloudAllowMac };
    const project = this.rt.host.getProject(request.projectId);
    if (!project) throw new ApiError(404, "project_not_found", "Project not found");
    if (!isCloudProvider(request.providerId) || (!fork && (request.originKind || request.sourceThreadId)) || request.sendAt || request.pluginSubmission || (request.environment.type !== "project-default" && !codeFrom)) {
      throw new ApiError(400, "cloudroom_unsupported", "Cloud supports new Codex, Pi, Grok Build, Cursor, fx, opencode, Hermes Agent, Devin, Droid, Kimi Code, Antigravity, OpenClaw, Agent Zero, omp, A0 Lite and Claude Code threads in a cloud folder. Forks, scheduling and native machine targets are not supported.");
    }
    if (request.permissionMode && request.permissionMode !== "full") throw new ApiError(400, "cloudroom_unsupported", "Cloud uses the full permission mode; restricted modes are not supported.");
    if (request.startedOnBehalfOf || request.sourceSeqEnd !== undefined) throw new ApiError(400, "cloudroom_unsupported", "Cloud continuation and delegated starts are not enabled.");
    // A new sandbox starts on first delivery, so check against the last known capabilities.
    let capabilities = sandbox ? await this.rt.savedCapabilities() : this.rt.lastCapabilities, slowHealth = false;
    if (!sandbox) {
      try { capabilities = await this.rt.capabilities(await this.rt.client(), undefined, { slowHealth: () => { slowHealth = true; } }); this.rt.lastCapabilities = capabilities; }
      catch (error) {
        if (error instanceof ApiError) throw error;
        if (!connectionFailure(error) || (error instanceof CloudroomError && error.code === "storage_blocked")) throw new ApiError(503, "cloudroom_unavailable", publicError(error));
        capabilities = null;
      }
    }
    const profile = capabilities ? harnessProfile(capabilities, request.providerId) : null;
    if (capabilities && !cloudOffersTier(profile ?? undefined, request.serviceTier, request.model)) throw new ApiError(400, "cloudroom_unsupported", "Cloud does not offer this speed for the model");
    const resolvedInput = await this.rt.host.resolvePluginMentions(request.input);
    const payload = promptPayload(resolvedInput, request.providerId, capabilities?.attachments === false ? false : profile?.attachments ?? true, cloudPromptLimit(capabilities));
    const model = request.model;
    const piDefault = isPi(request.providerId) && !request.reasoningLevel;
    if (!model) throw new ApiError(400, "model_required", "Select a Codex model");
    const reasoning = request.reasoningLevel ?? (takesNoEffort(capabilities, request.providerId, model) ? "none" : automaticReasoning(request.providerId, model, defaultReasoningLevel(undefined), capabilities));
    assertCloudPiModel(request.providerId, model);
    const startRequestId = request.requestId ?? randomUUID();
    const existingThread = (db: DbQueryConnection) => {
      const previous = db.select().from(cloudroomThreads).where(eq(cloudroomThreads.startRequestId, startRequestId)).get();
      if (!previous) return null;
      const initial = command(db, `first_${previous.threadId}`);
      const thread = this.rt.host.getThread(previous.threadId, db);
      if (thread?.projectId !== request.projectId || thread?.providerId !== request.providerId || previous.model !== model || (initial && JSON.parse(initial.input).default_reasoning ? !piDefault : previous.reasoning !== reasoning) || (initial ? JSON.parse(initial.input).text : null) !== payload.text) {
        throw new ApiError(409, "request_conflict", "Request ID was already used with different content");
      }
      return thread;
    };
    const previous = existingThread(this.rt.host.db);
    if (previous) {
      this.holdRejectedStart(previous.id);
      if (isFailedStart(this.rt.host.db, previous.id)) await this.retryStart(previous.id);
      else await this.hooks.deliver(previous.id);
      return this.rt.host.getThread(previous.id)!;
    }
    // While the website refuses new starts (credits, a plan cap, the queue, the region), an agent's spawn fails at once
    // with its reason, like a Cloud parent's (#345): one held thread says why, the rest would only wait (F#6505).
    if (sandbox && request.launcherThreadId) {
      const refusal = await this.rt.sandboxes.startRefusal(request.cloudTarget);
      if (refusal) throw new ApiError(429, "cloud_start_refused", refusal);
    }
    assertCodexModel(request.providerId, model, capabilities);
    const remoteModel = capabilities ? coreModel(request.providerId, model, capabilities) : null;
    // A sleeping sandbox's saved catalog may predate a login or OpenCode config edit; its Core checks the model at start.
    // Core skips its model probes on a full disk, so with no disk reading (a slow /health) a missing catalog is Core's call too (#4021).
    if (capabilities && remoteModel && !piDefault && !((sandbox || slowHealth) && profile?.models === null) && !(sandbox && request.providerId === "acp-opencode")) validateReasoning(request.providerId, remoteModel.model, reasoning, capabilities);
    const workspace = project.id === PERSONAL_PROJECT_ID ? { workspace: ROOT_WORKSPACE } : { workspace: workspaceId(project.id), workspace_name: workspaceName(project.name) };
    const providerId = request.providerId;
    const projectNote = [project.id === PERSONAL_PROJECT_ID || experiment ? undefined : await localProjectNote(this.rt.host.deps, project.id), limited && limitedNote(request.cloudSecrets)].filter(Boolean).join("\n\n") || undefined;
    let created = false;
    const titleInput = request.input.filter((part) => part.visibility !== "agent-only");
    const thread = this.rt.host.db.transaction((tx) => {
      const existing = existingThread(tx);
      if (existing) return existing;
      if (parentId) this.rt.host.assertValidParent(parentId, Boolean(codeFrom));
      created = true;
      const made = this.rt.host.createThread(tx, {
        executionTarget: "cloud", projectId: request.projectId, providerId, status: "pending", parentThreadId: parentId ?? null,
        ...(fork ? { originKind: "fork" as const, sourceThreadId: fork.sourceThreadId } : {}),
        title: request.title, titleFallback: this.rt.host.deriveTitleFallback(titleInput), pinned: request.pinned, sectionId: request.sectionId, visibility: request.visibility,
        mcpConfig: request.mcpConfig,
        originPluginId: experiment ? EXPERIMENT_TAG : request.originPluginId,
        pluginMetadata: !experiment && request.pluginMetadata && request.originPluginId ? { pluginId: request.originPluginId, metadata: request.pluginMetadata } : null,
      });
      tx.insert(cloudroomThreads).values({ threadId: made.id, coreUrl: connection ? connection.url : SANDBOX_PREFIX + made.id, startRequestId, model, reasoning }).run();
      tx.insert(cloudroomCommands).values({
        id: `first_${made.id}`, threadId: made.id, command: "prompt",
        input: JSON.stringify(this.rt.host.snapshotInstructions(tx, made, "prompt", {
          ...payload, ...workspace, provider: remoteModel?.provider,
          command_guard_enabled: this.rt.host.getAppSettings().commandGuardEnabled,
          strip_ai_co_authors: this.rt.host.getAppSettings().stripAiCoAuthorsEnabled,
          ...(this.rt.host.getAppSettings().codexContextWindow !== null
            ? { codex_context_window: this.rt.host.getAppSettings().codexContextWindow! }
            : {}),
          ...this.rt.host.snapshotSystemPrompt(tx, made, this.rt.sandboxes, projectNote, !sandbox),
          ...(request.serviceTier && request.serviceTier !== "default" ? { service_tier: request.serviceTier } : {}),
          ...(request.baseBranch ? { base_branch: request.baseBranch } : {}),
          ...(codeFrom ?? localCode ? { code_from: codeFrom ?? localCode } : {}), ...keys, ...personal(request),
          // Keep the default marker for request ID comparisons and pin Uncensored's actual effort for delivery.
          ...(piDefault ? { default_reasoning: true } : {}),
          ...(piDefault && providerId === "uncensored" ? { reasoning } : {}),
          ...(awaitingCore || this.children.isHeldStart(request.requestId ?? "") ? { awaiting_core: true } : {}),
        })),
        createdAt: Date.now(),
      }).run();
      this.queue.saveSpeed(made, request.serviceTier ?? "default", tx);
      if (!fork) {
        projectInitialPrompt(tx, made.id);
        appendStartProgress(tx, made.id, [cloudStep(Boolean(sandbox))], "active", true);
      }
      this.rt.host.queueTitle(tx, made.id, titleInput);
      if (!request.title && this.rt.host.shouldGenerateTitle(titleInput)) {
        tx.insert(cloudroomCommands).values({ id: `title_${made.id}`, threadId: made.id, command: "title", input: JSON.stringify({ input: titleInput }), createdAt: Date.now() }).run();
      }
      return made;
    });
    if (fork && created) {
      this.rt.host.copyForkHistory(thread, fork.sourceThreadId, fork.endSequence);
      this.rt.host.db.transaction((tx) => {
        projectInitialPrompt(tx, thread.id);
        appendStartProgress(tx, thread.id, [cloudStep(Boolean(sandbox))], "active", true);
      });
    }
    if (created && sandbox) {
      this.rt.sandboxes.firstWakeHints(thread.id, { ...(request.cloudTarget ? { target: request.cloudTarget } : {}), ...(request.cloudEnvironmentId ? { environment_id: request.cloudEnvironmentId } : {}), launch: request.origin, ...(request.launcherThreadId ? { launcher: request.launcherThreadId } : {}), harness: thread.providerId });
    }
    this.rt.notify(thread.id, ["client/turn/requested", "system/thread-provisioning"]);
    void this.statusPreviews.selectOnboardingProject(project.id).catch(() => {});
    this.hooks.start();
    void this.hooks.deliver(thread.id).catch(() => {});
    return this.rt.host.getThread(thread.id)!;
  }

  async updateReasoningOverride(thread: Thread, reasoningLevel: ReasoningLevel | null): Promise<void> {
    const saved = binding(this.rt.host.db, thread.id);
    if (!saved) throw new ApiError(409, "cloudroom_missing_binding", "Cloud thread has no core binding; native execution is blocked");
    if (thread.archivedAt || thread.deletedAt) throw new ApiError(409, "thread_not_writable", "Thread is archived or deleted");
    await this.rt.requireOwnThread(saved);
    // An unstarted side chat has no session yet, so any effort its agent offers is a new start's, not a follow-up's.
    if (reasoningLevel !== null && !saved.sessionId && isCloudProvider(thread.providerId) && command(this.rt.host.db, `first_${thread.id}`)?.command === "side_chat") {
      const capabilities = (sandboxThread(saved.coreUrl) ? await this.rt.savedCapabilities() : this.rt.lastCapabilities) ?? await this.rt.liveCapabilities(saved);
      validateReasoning(thread.providerId, coreModel(thread.providerId, saved.model, capabilities).model, reasoningLevel, capabilities);
      saveBinding(this.rt.host.db, thread.id, { reasoning: reasoningLevel });
    } else if (reasoningLevel !== null) {
      const known = sandboxThread(saved.coreUrl) ? await this.rt.savedCapabilities() : this.rt.lastCapabilities;
      let capabilities = known ?? await this.rt.liveCapabilities(saved);
      try { validateFollowUpReasoning(thread.providerId, saved, reasoningLevel, capabilities); }
      catch (error) {
        if (!known || !(error instanceof ApiError)) throw error;
        validateFollowUpReasoning(thread.providerId, saved, reasoningLevel, capabilities = await this.rt.liveCapabilities(saved));
      }
      if (this.pickEffort(thread, saved, reasoningLevel, capabilities)) void this.hooks.deliver(thread.id).catch(() => {});
    }
    this.rt.host.setExecutionOverride({ threadId: thread.id, reasoningLevelOverride: reasoningLevel });
  }

  /** Core owns the thread's effort (`set_effort`), so turns it starts itself (wake-ups, child notices, other agents'
   *  messages) run at the pick too. An older Core gets it with each message instead. */
  private pickEffort(thread: Thread, saved: Binding, reasoning: string, capabilities: Capabilities): boolean {
    // The shown effort can be another device's or the agent's, so going back to the last one told here counts too.
    const told = reasoning === saved.reasoning && reasoning === this.queue.currentReasoning(thread.id, saved);
    if (!saved.sessionId || told || !feature(capabilities, "set_effort")) return false;
    this.pick(thread, reasoningLevelSchema.parse(reasoning));
    return true;
  }

  /** Saves a model or effort pick here at once, and queues it for Core ahead of the next work. A newer pick replaces an
   *  unsent one, and keeps its model and what the thread ran before both. */
  private pick(thread: Thread, reasoning: ReasoningLevel, model?: string, idleSessionId?: string): string {
    const { db } = this.rt.host, saved = binding(db, thread.id)!, id = randomUUID();
    const waiting = commands(db, thread.id, "sending").filter((item) => item.command === "model" && !JSON.parse(item.input).service_tier);
    const unsent = waiting[0] && modelPickSchema.parse(JSON.parse(waiting[0].input));
    const before = unsent?.before ?? { model: saved.model, reasoning: saved.reasoning, override: this.rt.host.getExecutionOverride(thread.id)?.reasoningLevelOverride ?? null };
    db.transaction((tx) => {
      for (const item of waiting) saveCommandState(tx, thread.id, item.id, "cancelled");
      saveBinding(tx, thread.id, { ...(model ? { model } : {}), reasoning });
      this.rt.host.setExecutionOverride({ threadId: thread.id, modelOverride: null, reasoningLevelOverride: reasoning }, tx);
      this.queue.insertCommand(tx, thread, id, "model", { model: model ?? unsent?.model, reasoning, before, idleSessionId });
    });
    this.rt.notify(thread.id);
    this.rt.host.notifyThread(thread.id, ["execution-options-changed"], { projectId: thread.projectId });
    return id;
  }

  async switchesModels(coreUrl: string, harness: string, ask: () => Promise<Capabilities>): Promise<boolean> {
    const key = `${coreUrl} ${harness}`;
    if (this.rt.modelSwitchers.has(key)) return true;
    const takes = Boolean(harnessProfile(await ask(), harness)?.set_model);
    if (takes) this.rt.modelSwitchers.add(key);
    return takes;
  }

  /** A model pick in the same Claude session, as on Local: saved here at once, then Core gets it as a queued `model`
   *  command, ahead of the next work. Core owns it, so every turn runs it, whoever sends it. False when this thread's
   *  Core can't, so the caller starts a new session instead (ADR 0211). Never wakes the sandbox: an asleep one wakes
   *  with the pinned Core, which the saved capabilities describe. */
  async changeModel(thread: Thread, model: string, reasoningLevel: ReasoningLevel | null, checkIdleSession?: () => void): Promise<boolean> {
    const saved = binding(this.rt.host.db, thread.id);
    if (!saved?.sessionId || thread.archivedAt || thread.deletedAt || this.rt.peek(thread.id)?.switching) return false;
    const startedAt = Date.now();
    const execution = sandboxThread(saved.coreUrl) ? "cloud_sandbox" : "cloud_vm";
    let step = "capabilities";
    let declinedByCore = false;
    const capture = (outcome: "ok" | "failed", error?: unknown) => {
      const ms = Math.max(0, Date.now() - startedAt);
      const code = outcome === "failed" ? telemetryErrorCode(error) : null;
      const message = error instanceof Error ? error.message : error ? String(error) : null;
      if (outcome === "ok") {
        this.rt.host.logger?.info({ threadId: thread.id, execution, provider: thread.providerId, inSession: true, ms }, "Cloud model switched in session");
      } else {
        this.rt.host.logger?.warn({ threadId: thread.id, execution, provider: thread.providerId, inSession: true, step, code, ms, err: error }, "Cloud model switch failed");
      }
      captureModelSwitch(this.rt.host.deps.telemetry, { execution, provider: thread.providerId, outcome, step: outcome === "failed" ? step : null, code, ms, message: outcome === "failed" ? message : null });
    };
    try {
      await this.rt.requireOwnThread(saved);
      const sandbox = sandboxThread(saved.coreUrl);
      const known = sandbox ? await this.rt.savedCapabilities() : this.rt.lastCapabilities;
      const asleep = sandbox !== null && !this.rt.sandboxes.isAwake(sandbox);
      const live = async () => this.rt.capabilities(await this.rt.client(saved, false));
      const needsModel = checkIdleSession && !cliSelectsModel(thread.providerId);
      const cached = known && (!needsModel || harnessProfile(known, thread.providerId)?.models?.some(item => item.model === model));
      const catalog = cached || asleep ? known : checkIdleSession ? await live() : await live().catch(() => null);
      if (!catalog) return false;
      const profile = harnessProfile(catalog, thread.providerId);
      if (!profile?.set_model) return false;
      step = "validate";
      if (checkIdleSession) {
        if (!profile.idle_set_model) return false;
        if (needsModel && !profile.models?.some(item => item.model === model)) throw new ApiError(409, "model_unavailable", "That model is unavailable in this Cloud session.");
        checkIdleSession();
        const current = binding(this.rt.host.db, thread.id);
        const entry = this.rt.peek(thread.id);
        if (current?.sessionId !== saved.sessionId || entry?.switching || (entry?.activeSends ?? 0) > 0) {
          throw new ApiError(409, "thread_changed", "The thread changed while checking the model. Try again when it is idle.");
        }
        if (current.model === model) return true;
        if (current.model !== saved.model) throw new ApiError(409, "thread_changed", "Another model was selected. Try again.");
      }
      const current = this.queue.currentReasoning(thread.id, saved);
      const levels = reasoningLevels(thread.providerId, model, catalog) as ReasoningLevel[] | undefined;
      const reasoning = reasoningLevelSchema.parse(reasoningLevel ?? (levels?.length ? reconcileReasoningLevel(current as ReasoningLevel, levels) : current));
      validateReasoning(thread.providerId, model, reasoning, catalog);
      // Core records the effort with the model, so a wake resumes on a level the model takes; edits send it too.
      const id = this.pick(thread, reasoning, model, checkIdleSession ? saved.sessionId : undefined);
      if (checkIdleSession && !asleep) {
        step = "set_model";
        // A dropped connection leaves a durable pick ahead of its prompt. A definitive refusal restores the previous model.
        await this.hooks.deliver(thread.id).catch(() => {});
        const state = command(this.rt.host.db, id)?.state;
        if (!state || !["sending", "accepted", "completed"].includes(state)) {
          declinedByCore = state === "failed";
          throw new ApiError(409, "model_unavailable", "Core declined the model switch. Choose another model.");
        }
      } else if (!asleep) void this.hooks.deliver(thread.id).catch(() => {});
      capture("ok");
      return true;
    } catch (error) {
      if (!declinedByCore) capture("failed", error);
      throw error;
    }
  }

  /** Core didn't take a pick (`model` command): the thread shows what it still runs. A running Core too old for an
   *  effort alone (422) gets it with each message instead, so that pick stays. */
  keepModel(threadId: string, pick: Command, error?: unknown): void {
    const { before, idleSessionId, model } = modelPickSchema.parse(JSON.parse(pick.input));
    // A speed Core didn't take goes with each message instead.
    if (!before) return void saveCommandState(this.rt.host.db, threadId, pick.id, "failed");
    const tooOld = !model && error instanceof CloudroomError && error.status === 422;
    if (command(this.rt.host.db, pick.id)?.state !== "sending") return;
    this.rt.host.db.transaction((tx) => {
      saveCommandState(tx, threadId, pick.id, "failed");
      if (idleSessionId && binding(tx, threadId)?.sessionId !== idleSessionId) return;
      saveBinding(tx, threadId, { ...(model ? { model: before.model } : {}), reasoning: before.reasoning });
      if (!tooOld) this.rt.host.setExecutionOverride({ threadId, reasoningLevelOverride: before.override }, tx);
    });
    const thread = this.rt.host.getThread(threadId);
    this.rt.host.notifyThread(threadId, ["execution-options-changed"], { projectId: thread?.projectId });
    if (!model) return;
    const saved = binding(this.rt.host.db, threadId);
    const execution = sandboxThread(saved?.coreUrl ?? "") ? "cloud_sandbox" : "cloud_vm";
    const provider = thread?.providerId ?? "unknown";
    const code = error ? telemetryErrorCode(error) : "model_not_taken";
    const message = error instanceof Error ? error.message : error ? String(error) : "Cloud model pick not taken";
    this.rt.host.logger?.warn({ threadId, execution, provider, step: "set_model", code, err: error }, "Cloud model pick not taken; the thread keeps its model");
    captureModelSwitch(this.rt.host.deps.telemetry, { execution, provider, outcome: "failed", step: "set_model", code, ms: Math.max(0, Date.now() - pick.createdAt), message });
  }

  /** Check the Mac's saved command before replaying a send whose reply was lost. */
  async messageDelivery(threadId: string, rawId: string): Promise<SendMessageResponse | null> {
    const saved = binding(this.rt.host.db, threadId);
    const thread = this.rt.host.getThread(threadId);
    if (!saved || !thread || !isCloudThread(thread)) throw new ApiError(404, "cloudroom_missing_binding", "Cloud thread unavailable.");
    await this.rt.requireOwnThread(saved);
    const id = await this.rt.requestId(threadId, rawId);
    const stored = command(this.rt.host.db, id);
    if (!stored) return null;
    if (stored.threadId !== threadId || (stored.command !== "prompt" && stored.command !== "steer")) throw new ApiError(409, "request_conflict", "This request ID belongs to a different command.");
    if (!["sending", "accepted", "running", "delivered", "completed", "interrupted"].includes(stored.state)) {
      throw new ApiError(409, "cloudroom_command_failed", "Check the conversation before sending this message again.");
    }
    const queued = this.queue.queue(threadId, thread.providerId).find((item) => item.id === id);
    return queued ? { ok: true, delivery: "queued", queuedMessage: queued } : { ok: true, delivery: "sent" };
  }

  async send(thread: Thread, payload: CloudMessageRequest, options?: { skipPluginMentionResolution?: boolean; beforeEnqueue?: () => () => void }): Promise<SendMessageResponse> {
    const entry = this.rt.state(thread.id);
    if (entry.switching) throw new ApiError(409, "thread_busy", this.rt.host.busyMessage(thread.id) ?? "This thread is switching agents. Send again in a moment.");
    entry.activeSends += 1;
    try { return await this.sendNow(thread, payload, options); }
    finally { entry.activeSends = Math.max(0, entry.activeSends - 1); }
  }

  private async sendNow(thread: Thread, payload: CloudMessageRequest, options?: { skipPluginMentionResolution?: boolean; beforeEnqueue?: () => () => void }): Promise<SendMessageResponse> {
    if (teleportBlocked(this.rt.host.db, thread.id)) throw new ApiError(409, "teleport_in_progress", "Messages are disabled until Teleport finishes.");
    const saved = binding(this.rt.host.db, thread.id);
    if (!saved) throw new ApiError(409, "cloudroom_missing_binding", "Cloud thread has no core binding; native execution is blocked");
    await this.rt.requireOwnThread(saved);
    await requireSignedIn(this.rt, saved);
    if (isFailedStart(this.rt.host.db, thread.id, saved)) {
      throw new ApiError(409, "cloudroom_start_failed", "Retry the rejected cloud start before sending more messages. Your original prompt is saved.");
    }
    if (thread.archivedAt || thread.deletedAt) throw new ApiError(409, "thread_not_writable", "Thread is archived or deleted");
    if (payload.sendAt || payload.pluginSubmission) throw new ApiError(409, "cloudroom_unsupported", "Cloud follow-ups use the core queue. Scheduling is not enabled.");
    if (payload.hardQueue && (isStandaloneBuiltinCompactCommand(payload.input) || isStandaloneBuiltinClearCommand(payload.input))) {
      throw new ApiError(409, "cloudroom_unsupported", "Hard Queue needs a prompt. Cloud commands run immediately.");
    }
    if (isStandaloneBuiltinCompactCommand(payload.input)) { await this.compact(thread); return { ok: true, delivery: "sent" }; }
    if (isStandaloneBuiltinClearCommand(payload.input)) { await this.clearContext(thread); return { ok: true, delivery: "sent" }; }
    if (payload.model && payload.model !== saved.model) {
      throw new ApiError(409, "cloudroom_launch_settings", `This Cloud thread now runs ${saved.model}. Send again with that model, or to use ${payload.model}, switch first in the model picker or with \`room-cli thread update ${thread.id} --model ${payload.model}\`.`);
    }
    const id = await this.rt.requestId(thread.id, payload.requestId);
    const steer = (payload.mode === "steer" || payload.mode === "steer-if-active") && thread.status === "active" && saved.turnId && !unstartedTurn(this.rt.host.db, thread.id);
    const previous = command(this.rt.host.db, id);
    // A side chat's first message carries its quoted message, as on Local; a retry repeats what was sent.
    const seed = steer ? [] : previous?.command === "prompt"
      ? this.rt.host.leadingAgentOnlyInput(z.array(promptInputSchema).catch([]).parse(JSON.parse(previous.input).content))
      : this.rt.host.deferredFirstTurnContext(thread)?.input ?? [];
    if (seed.length && payload.input[0]?.visibility !== "agent-only") payload = { ...payload, input: [...seed, ...payload.input] };
    if (!options?.skipPluginMentionResolution) payload = { ...payload, input: await this.rt.host.resolvePluginMentions(payload.input, thread.id) };
    const reasoning = payload.reasoningLevel ?? (previous ? commandReasoning(previous.input) ?? saved.reasoning : this.queue.currentReasoning(thread.id, saved));
    // live() runs before this send saves anything: say whether the message is saved (maybe by an overlapping attempt
    // with the same request ID while this one waited), so it isn't sent twice.
    const live = () => this.rt.liveCapabilities(saved).catch((error: unknown) => {
      if (!(error instanceof ApiError) || error.status !== 503) throw error;
      const stored = command(this.rt.host.db, id);
      throw stored?.threadId === thread.id
        ? new ApiError(503, error.body.code, `${error.body.message} This message is already saved (${stored.state}). Retry with the same request ID; don't send it as a new message.`, { details: { requestId: id, state: stored.state } })
        : new ApiError(503, error.body.code, `${error.body.message} Your message was not sent. Send it again in a moment.`);
    });
    const lazySideChat = !saved.sessionId && command(this.rt.host.db, `first_${thread.id}`)?.command === "side_chat";
    const starting = lazySideChat || (!saved.sessionId && ["pending", "starting"].includes(thread.status));
    // A stopped thread uses the saved capabilities too, so its message is saved before any wake (#534).
    const fast = starting || (saved.sessionId && ["idle", "error", "active"].includes(thread.status));
    const known = fast ? (sandboxThread(saved.coreUrl) ? await this.rt.savedCapabilities() : this.rt.lastCapabilities) : null;
    const validated = steer || previous ? null : reasoning;
    let capabilities = known ?? await live();
    let parsed: ReturnType<typeof promptPayload>;
    try { parsed = followUpPayload(thread.providerId, saved, payload, validated, capabilities); }
    catch (error) {
      if (!known || !(error instanceof ApiError)) throw error;
      parsed = followUpPayload(thread.providerId, saved, payload, validated, capabilities = await live());
    }
    if (steer) {
      const release = previous ? undefined : options?.beforeEnqueue?.();
      try {
        this.queue.enqueue(thread.id, id, "steer", { target_request_id: saved.turnId, text: parsed.text, content: parsed.content, attachments: parsed.attachments, ...(payload.senderThreadId ? { sender_thread_id: payload.senderThreadId } : {}), ...(payload.fromComposer === true && !payload.senderThreadId ? { interrupt: true } : {}) });
      } catch (error) {
        release?.();
        throw error;
      }
      await this.hooks.deliver(thread.id);
      return { ok: true, delivery: "sent" };
    }
    if (!previous) this.pickEffort(thread, saved, reasoning, capabilities);
    // Your speed is the thread's, so it stays off the message. Another agent's is only for its own message.
    if (!previous && !payload.senderThreadId) this.queue.saveSpeed(thread, payload.serviceTier);
    const pendingModel = this.rt.host.db.select({ id: cloudroomCommands.id, input: cloudroomCommands.input }).from(cloudroomCommands)
      .where(and(eq(cloudroomCommands.threadId, thread.id), eq(cloudroomCommands.command, "model"), eq(cloudroomCommands.state, "sending"))).get();
    const stored = {
      ...parsed,
      ...(payload.hardQueue ? { hard_queue: true } : {}),
      ...(pendingModel && JSON.parse(pendingModel.input).idleSessionId ? { modelPickId: pendingModel.id } : {}),
      ...(reasoning !== saved.reasoning || pendingModel || (thread.providerId === "uncensored" && capabilities.prompt_reasoning && !feature(capabilities, "set_effort")) ? { reasoning } : {}),
      ...(payload.senderThreadId && payload.serviceTier ? { service_tier: payload.serviceTier } : {}),
      ...(payload.senderThreadId ? { sender_thread_id: payload.senderThreadId } : {}),
    };
    if (previous) {
      if (!sameStoredPrompt(previous, thread.id, stored, reasoning, saved.reasoning)) throw new ApiError(409, "request_conflict", "Request ID was already used with different content");
    } else {
      const release = options?.beforeEnqueue?.();
      try {
        // Hard Queue waits behind the rest and never lifts a Stop, so the stopped messages stay stopped.
        const jumpQueue = saved.queuePaused && !payload.hardQueue && this.queue.queue(thread.id, thread.providerId).length > 0 && feature(capabilities, "queue_reorder");
        if (thread.status === "error" && saved.sessionId) this.queue.enqueue(thread.id, randomUUID(), "resume", saved.queuePaused ? { keep_paused: true } : {});
        this.queue.enqueue(thread.id, id, "prompt", stored);
        if (jumpQueue) this.queue.enqueue(thread.id, randomUUID(), "reorder", { order: [id] });
        if (saved.queuePaused && !payload.hardQueue) this.queue.enqueue(thread.id, randomUUID(), "resume", {});
      } catch (error) {
        release?.();
        throw error;
      }
      const sticky = this.rt.host.getExecutionOverride(thread.id)?.reasoningLevelOverride;
      if (payload.reasoningLevel && sticky && sticky !== payload.reasoningLevel) this.rt.host.setExecutionOverride({ threadId: thread.id, reasoningLevelOverride: payload.reasoningLevel });
      if (this.rt.host.db.transaction((tx) => projectFollowUp(tx, thread.id, id))) this.rt.notify(thread.id, ["client/turn/requested"]);
    }
    const delivery = this.hooks.deliver(thread.id);
    const shown = this.queue.queue(thread.id, thread.providerId).find((item) => item.id === id);
    if (shown || (thread.status !== "error" && (!previous || binding(this.rt.host.db, thread.id)?.turnId === id))) {
      void delivery.catch(() => {});
      return shown ? { ok: true, delivery: "queued", queuedMessage: shown } : { ok: true, delivery: "sent" };
    }
    await delivery;
    const state = command(this.rt.host.db, id)?.state;
    if (state && ["failed", "unknown", "unknown_after_restart"].includes(state)) {
      throw new ApiError(409, "cloudroom_command_failed", "The core reports failed or uncertain execution. Check the conversation before submitting again.");
    }
    const queued = this.queue.queue(thread.id, thread.providerId).find((item) => item.id === id);
    return queued ? { ok: true, delivery: "queued", queuedMessage: queued } : { ok: true, delivery: "sent" };
  }

  /** `offline`: a stop the website refuses to wake the sandbox for still stops, without it (#553). One that can't reach
   *  the sandbox (no answer, a time-out, a website 5xx) is saved and goes out once it can, only for its turn (#1699). */
  async control(threadId: string, action: "stop" | "resume", offline = true, sendNow?: string): Promise<void> {
    const saved = binding(this.rt.host.db, threadId);
    if (!saved) throw new ApiError(409, "cloudroom_missing_binding", "Cloud session is unavailable");
    if (action === "stop" && this.rt.host.getThread(threadId)?.archivedAt) return;
    if (action === "stop") cancelUnsentCompact(this.rt, threadId);
    const wake = action === "resume" || unsentWork(this.rt.host.db, threadId) || (!saved.queuePaused && queuedPrompts(this.rt.host.db, threadId).length > 0);
    const holds = action === "stop" && offline && Boolean(saved.sessionId);
    // Work saved before this Stop that never reached Core is cancelled, so it can't run once the sandbox is back, and the
    // queue shows paused. A message sent while Stop waits is kept. Unreachable, Core may have taken the current turn's
    // prompt: it stays, so the thread isn't shown idle while its agent may run.
    const before = new Set(commands(this.rt.host.db, threadId).filter((c) => c.state === "sending").map((c) => c.id));
    const hold = (idle: boolean) => this.rt.host.db.transaction((tx) => {
      const cancelled = new Set<string>(), turn = idle ? null : binding(tx, threadId)?.turnId;
      for (const item of commands(tx, threadId)) {
        if (item.state === "sending" && ((startsWork(item) && before.has(item.id) && item.id !== turn) || cancelled.has(JSON.parse(item.input).target_request_id))) {
          saveCommandState(tx, threadId, item.id, "cancelled");
          cancelled.add(item.id);
        }
      }
      saveBinding(tx, threadId, { queuePaused: true });
      if (idle) saveStatus(tx, threadId, "idle");
    });
    // The sandbox may still run the agent, so this says the stop is saved, never that it stopped.
    const pending = () => new ApiError(503, "cloudroom_stop_pending", "Couldn't reach this thread's cloud sandbox, so its agent may still be running. Stop is saved and goes out once the sandbox is reachable; messages it hadn't received yet won't be sent.");
    try { await this.rt.client(saved, wake, undefined, true, action !== "stop"); }
    catch (error) {
      if (error instanceof SandboxAsleep) return this.hooks.asleep(threadId);
      // The website refused the wake before starting the sandbox (out of credits, a plan limit, Free's daily budget), so
      // nothing runs there. The stop waits for the next wake, ahead of later work.
      const refusedWake = startRefused(error) || (error instanceof CloudroomError && (error.code === BUDGET_LIMIT || error.code === VPS_MISSING));
      // A repair's 429 still fails: the sandbox may be running there. A restore's is held like no answer: its sandbox
      // waits in the server's restore line, often for many minutes (Metal, 2026-11-17), and Stop failed all that time.
      const restoring = error instanceof CloudroomError && error.code === "sandbox_restoring";
      if (holds && (refusedWake || ((noAnswer(error) || restoring) && saved.turnId))) {
        hold(refusedWake);
        // Held for the next wake, it stops only the turn it was clicked for: another computer may start one meanwhile.
        this.queue.enqueue(threadId, randomUUID(), "stop", saved.turnId ? { after: saved.turnId, ...(refusedWake ? {} : { guarded: true }) } : {});
        this.rt.notify(threadId);
        if (refusedWake) return this.hooks.asleep(threadId);
        throw pending();
      }
      if (error instanceof ApiError) throw error;
      throw new ApiError(503, error instanceof CloudroomError ? error.code ?? "cloudroom_unavailable" : "cloudroom_unavailable", publicError(error));
    }
    // A Goal Core turns away while its agent starts or wakes goes out first, again and again, holding this Stop back for
    // up to 10 minutes (#2628). Like work a held Stop cancels, an unsent one that would run the agent goes.
    if (action === "stop") for (const item of commands(this.rt.host.db, threadId, "sending")) if (item.command === "goal" && startsWork(item)) saveCommandState(this.rt.host.db, threadId, item.id, "cancelled");
    const id = randomUUID();
    this.queue.enqueue(threadId, id, action, sendNow ? { send_now: sendNow } : {});
    await this.hooks.deliver(threadId).catch((error: unknown) => {
      // Core didn't answer: the saved stop is retried as before.
      if (!holds || !(error instanceof ApiError) || !noAnswer(error.cause) || command(this.rt.host.db, id)?.state !== "sending") throw error;
      hold(false);
      throw pending();
    });
  }

  /** A newer Core (`compact_after_turn`) compacts a busy thread once its turn ends, then sends `then`, saying how it went. */
  compact(thread: Thread, then?: string) { return compact(this.rt, this.queue, (id) => this.hooks.deliverWhenAwake(id), thread, then); }
  clearContext(thread: Thread) { return clearContext(this.rt, this.queue, (id) => this.hooks.deliverWhenAwake(id), thread); }
  goal(thread: Thread, goal: CloudGoal) { return setGoal(this.rt, this.queue, (id) => this.hooks.deliverWhenAwake(id), thread, goal); }

  async editMessage(thread: Thread, payload: EditMessageRequest): Promise<EditMessageResponse> {
    let saved = binding(this.rt.host.db, thread.id);
    if (!saved?.sessionId) throw new ApiError(409, "cloudroom_missing_binding", "Cloud session is unavailable");
    const editable = (capabilities: Capabilities) => feature(capabilities, "rewind") && harnessProfile(capabilities, thread.providerId)?.rewind !== false;
    const known = sandboxThread(saved.coreUrl) ? await this.rt.savedCapabilities() : this.rt.lastCapabilities;
    const capabilities = known && harnessProfile(known, thread.providerId) && editable(known) ? known : await this.rt.liveCapabilities(saved);
    if (!editable(capabilities)) throw new ApiError(409, "cloudroom_unsupported", "Cloud message editing is not enabled for this harness.");
    const resolvedInput = await this.rt.host.resolvePluginMentions(payload.input, thread.id);
    const parsed = promptPayload(resolvedInput, thread.providerId, capabilities.attachments && (harnessProfile(capabilities, thread.providerId)?.attachments ?? true), cloudPromptLimit(capabilities));
    const tag = await this.rt.me(), rewindId = appRequestId(tag, `rewind_${payload.operationId}`), promptId = appRequestId(tag, `edit_${payload.operationId}`);
    const previous = command(this.rt.host.db, rewindId);
    const original = previous && JSON.parse(previous.input);
    const history = previous ? [] : commands(this.rt.host.db, thread.id);
    const reasoning = payload.reasoningLevel ?? (thread.providerId === "uncensored"
      ? original?.replacement?.reasoning ?? this.queue.currentReasoning(thread.id, saved, this.queue.prompts(thread.id, history))
      : saved.reasoning);
    const replacement = { request_id: promptId, ...parsed, reasoning, service_tier: payload.serviceTier ?? getThreadSpeed(this.rt.host.db, thread.id) ?? "default" };
    if (previous) {
      if (previous.threadId !== thread.id || original.expected_request_sequence !== payload.expectedRequestSequence || JSON.stringify(original.replacement) !== JSON.stringify(replacement)) {
        throw new ApiError(409, "request_conflict", "This edit operation ID belongs to another edit");
      }
    } else {
      if (queuedPrompts(this.rt.host.db, thread.id, history).length) throw new ApiError(409, "invalid_request", "Send or remove queued messages before editing a message");
      const status = () => this.rt.host.getThread(thread.id)?.status;
      const quiet = () => status() === "idle" || status() === "error";
      if (status() === "active" || status() === "stopping") {
        await this.control(thread.id, "stop");
        if (!await this.rt.host.waitUntil(thread.id, quiet, 60_000)) throw new ApiError(409, "invalid_request", "The thread did not stop before the message edit timed out");
        saved = binding(this.rt.host.db, thread.id) ?? saved;
      }
      if (!quiet()) throw new ApiError(409, "invalid_request", "Wait for the active turn to finish before editing a sent message");
      const before = this.rt.host.nativeRewindBefore(thread.id, payload.expectedRequestSequence);
      // An edit is an explicit send, so it lifts the pause left by Stop. Core rejects resume mid-rewind, so it goes first.
      if (saved.queuePaused) this.queue.enqueue(thread.id, `resume_${payload.operationId}`, "resume", {});
      this.queue.enqueue(thread.id, rewindId, "rewind", { before, expected_request_sequence: payload.expectedRequestSequence, replacement });
    }
    try { await this.hooks.deliverWhenAwake(thread.id); }
    catch (error) {
      for (const id of [`resume_${payload.operationId}`, rewindId]) {
        if (command(this.rt.host.db, id)?.state === "sending") saveCommandState(this.rt.host.db, thread.id, id, "failed");
      }
      throw error;
    }
    const state = () => command(this.rt.host.db, rewindId)?.state ?? "";
    await this.rt.host.waitUntil(thread.id, () => !["sending", "accepted", "running"].includes(state()), 30_000);
    if (["failed", "unknown", "unknown_after_restart"].includes(state())) {
      throw new ApiError(409, "cloudroom_command_failed", "The rewind failed or its outcome is uncertain. Your original history is preserved.");
    }
    return { ok: true, operationId: payload.operationId, requestSequence: payload.expectedRequestSequence ?? 0 };
  }

  async retryStart(threadId: string): Promise<void> {
    await this.rt.peek(threadId)?.delivery?.catch(() => {});
    this.holdRejectedStart(threadId);
    const saved = binding(this.rt.host.db, threadId);
    const thread = this.rt.host.getThread(threadId);
    const latest = initialPromptCommand(this.rt.host.db, threadId);
    if (saved && !saved.nativeId && (latest?.state === "sending" || latest?.state === "accepted")) return;
    if (!saved || !thread || thread.archivedAt || thread.deletedAt || !isFailedStart(this.rt.host.db, threadId, saved)) {
      throw new ApiError(409, "cloudroom_retry", "Only a rejected cloud start can be retried here.");
    }
    const harness = thread.providerId;
    if (!isCloudProvider(harness)) throw new ApiError(400, "cloudroom_harness", "Unsupported cloud harness.");
    await this.rt.requireOwnThread(saved);
    const sandbox = sandboxThread(saved.coreUrl);
    const opencodeAuthFailure = /opencode auth login|OpenCode can't use|unavailable in Cloud|Authentication required|Invalid credential|API key has expired/i.test(saved.error ?? "");
    if (harness === "acp-opencode" && sandbox && opencodeAuthFailure && await copyLogins(this.rt.host.deps) === true && !(await this.auth.devProdSyncBlocked())) {
      await this.rt.sandboxes.copyMacOpencode(threadId).catch((error) => this.rt.host.warn("OpenCode's login could not be copied to the cloud sandbox", error, { threadId }));
    }
    const known = sandbox ? await this.rt.savedCapabilities() : this.rt.lastCapabilities;
    let caps = known && harnessProfile(known, harness) ? known : await this.rt.liveCapabilities(saved);
    const check = () => validateReasoning(harness, coreModel(harness, saved.model, caps).model, this.queue.retryReasoning(harness, saved, caps), caps);
    try { check(); }
    catch (e) { if (caps !== known || !(e instanceof ApiError)) throw e; caps = await this.rt.liveCapabilities(saved); check(); }
    if (harness === "codex" && sandbox && authRequiredMessages.has(saved.error ?? "")) {
      await this.rt.sandboxes.refreshCodex(threadId).catch((error) => this.rt.host.warn("Cloud Codex login could not be refreshed before the retry", error, { threadId }));
    }
    // A retry can start from the sign-in resume and a click at once; only the first one past the awaits sends.
    const current = binding(this.rt.host.db, threadId);
    const currentInitial = initialPromptCommand(this.rt.host.db, threadId);
    if (!current || !currentInitial || !isFailedStart(this.rt.host.db, threadId, current)) return;
    const repair = harness === "uncensored" ? { reasoning: this.queue.retryReasoning(harness, current, caps) } : {};
    // The user's Retry re-checks a missing VPS container or archived fork source once, as the Reconnect button does.
    if (sandbox) this.rt.sandboxes.retryNow(sandbox);
    const forkSource = !current.sessionId ? cloudForkOf(currentInitial.input)?.source_thread_id : undefined;
    const forkSandbox = forkSource ? sandboxThread(binding(this.rt.host.db, forkSource)?.coreUrl ?? "") ?? forkSource : undefined;
    if (forkSandbox) this.rt.sandboxes.retryNow(forkSandbox);
    this.rt.resetStartClocks(threadId);
    this.rt.host.db.transaction((tx) => {
      if (!current.sessionId) {
        saveCommandState(tx, threadId, `first_${threadId}`, "sending");
        saveBinding(tx, threadId, { error: null, ...repair });
      } else {
        const { workspaceContext: _stale, ...rest } = JSON.parse(currentInitial.input) as Record<string, unknown>;
        const now = Date.now();
        saveCommandState(tx, threadId, currentInitial.id, "cancelled");
        tx.insert(cloudroomCommands).values({ id: randomUUID(), threadId, command: "resume", input: "{}", createdAt: now }).run();
        tx.insert(cloudroomCommands).values({ id: randomUUID(), threadId, command: "prompt", input: JSON.stringify({ ...rest, ...repair, retry_of_first: true }), createdAt: now + 1 }).run();
        saveBinding(tx, threadId, { error: null, turnId: null, queuePaused: false, ...repair });
      }
      saveStatus(tx, threadId, "pending");
      // Only a start with no session yet gets a provisioning block: ensureSession() is what closes it.
      if (!current.sessionId) appendStartProgress(tx, threadId, [cloudStep(Boolean(sandboxThread(saved.coreUrl)))], "active", true);
    });
    this.rt.notify(threadId, ["system/thread-provisioning"]);
    this.hooks.start();
    // A cold sandbox still listing its models (#3783) leaves the retry queued, not failed: thread status shows any cutoff.
    await this.hooks.deliver(threadId).catch((error: unknown) => { if (!(error instanceof ApiError && error.body.code === "model_catalog_unavailable" && !binding(this.rt.host.db, threadId)?.error)) throw error; });
  }

  /** The Hermes login row's retry (ADR 20261109); see hermes-retry.ts. */
  retryHermes(threadId: string): Promise<void> { return retryHermes(this.rt, this.queue, this.hooks.deliver, (id) => this.retryStart(id), threadId); }

  failStart(threadId: string, message: string, cause?: unknown, step = "start"): void {
    // The raw cause (say, a vendor's 404 text) and how long after its creation the start failed, for late notices (#1076).
    this.rt.host.warn("A cloud start failed", cause ?? message, { threadId, ageMs: Date.now() - (this.rt.host.getThread(threadId)?.createdAt ?? Date.now()) });
    // Cloud refused Codex's login: resend this Mac's working one before anyone has to click.
    if (cloudLoginProvider(message) === "codex" && authRequiredMessages.has(message)) this.auth.healCodex();
    this.rt.host.db.transaction((tx) => {
      saveCommandState(tx, threadId, `first_${threadId}`, "failed", { code: refusal(cause).code, message, step });
      saveBinding(tx, threadId, { error: message });
      saveStatus(tx, threadId, "error");
      appendStartProgress(tx, threadId, [{ key: "error", text: message, status: "failed" }], "failed");
    });
    releaseForkThread(this.rt, threadId);
    this.rt.notify(threadId, ["system/thread-provisioning"]);
    void this.children.noticeCloudParent(threadId, "not_started", "start", message).catch((error: unknown) => this.rt.host.warn("A child report could not be sent", error, { threadId }));
    // A Local parent hears it too, say a Codex usage limit (#2513).
    this.children.tellLocalParent(threadId, "failed", "start", message);
    // Only the agent's own refusal: a sandbox or folder that failed would fail any agent.
    if (step === "start") this.rt.host.announceTurnFailed(threadId);
  }

  progress(threadId: string, steps: StartStep[], block?: "completed" | "failed"): void {
    if (this.rt.host.db.transaction((tx) => appendStartProgress(tx, threadId, steps, block))) this.rt.notify(threadId, ["system/thread-provisioning"], false);
  }

  retractQueuedHistory(threadId: string): void {
    const queued = queuedPrompts(this.rt.host.db, threadId).map((c) => c.id);
    if (retractStillQueuedPrompts(this.rt.host.db, threadId, queued)) this.rt.host.notifyThread(threadId, ["history-rewritten"]);
  }

  holdRejectedStart(threadId: string): void {
    const saved = binding(this.rt.host.db, threadId);
    const initial = command(this.rt.host.db, `first_${threadId}`);
    const backgroundPreparation = initial && z.object({ backgroundPreparation: z.boolean().optional() }).parse(JSON.parse(initial.input)).backgroundPreparation;
    if (saved && !saved.sessionId && !backgroundPreparation && saved.error?.startsWith("Cloudroom rejected the request (HTTP 409)")) {
      this.failStart(threadId, "This cloud start was rejected before the app update. Your prompt is saved. Retry explicitly when ready.", undefined, "update");
    }
  }

  /** An archived thread never starts, even when archived while its sandbox wakes, and a Cloud parent's child
   *  waits until the parent's Core confirms it (ADR 0229). */
  mustNotStart(threadId: string): boolean {
    const thread = this.rt.host.getThread(threadId);
    const initial = command(this.rt.host.db, `first_${threadId}`);
    return !thread || Boolean(thread.archivedAt || thread.deletedAt) || (initial !== null && JSON.parse(initial.input).awaiting_core === true);
  }
}
