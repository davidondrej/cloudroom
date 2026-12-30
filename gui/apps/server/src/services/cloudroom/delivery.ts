import { createHash, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { cloudroomCommands } from "@cloudroom/db";
import { cloudLoginProvider, COMPUTER, PERSONAL_PROJECT_ID, type PromptInput } from "@cloudroom/domain";
import { ApiError } from "../../errors.js";
import type { CloudAccountAuth } from "./account-auth.js";
import { antigravitySignInRequired, CloudroomClient, CloudroomError } from "./client.js";
import type { CloudChildren } from "./children.js";
import { appRequestId } from "./cloud-threads.js";
import { CLOUD_HARNESSES, HARNESS_NAMES, isCloudProvider, projectFollowUp, projectInitialPrompt, startStepRunning, type StartStep } from "./events.js";
import { CHILD_HINT, cloudForkOf, codeFromOf, FORK_HINT, holdForkSource, isPermanentForkError, LOCAL_CHILD_HINT, startCloudFork, threadCode } from "./fork.js";
import { macHarnessVersions } from "./harness-versions.js";
import { hedge } from "./hedge.js";
import type { CloudLifecycle } from "./lifecycle.js";
import type { CloudMessaging } from "./messaging.js";
import { helperDevice } from "./previews.js";
import { copyKey, localFilesNote, localProjectPath, planNewProjectCopy, reportProjectCopy, workspaceId, workspaceName, writeFilesState } from "./project-copy.js";
import { syncLoopEnv } from "./project-loops.js";
import { syncAllProjectsToCloud, syncProjectWithEnvToCloud } from "./project-sync.js";
import {
  capabilitiesSchema,
  cloudPromptLimit, cloudStep, cloudTextContent,
  connectionFailure, coreModel, feature,
  isCloudThread,
  modelPickSchema,
  publicError, refusal, refused,
  requireClaudeSkillSupport, roomIds, ROOT_WORKSPACE,
  sandboxTransition, sessionNotFound, slowSandbox,
  STALE_REWAKES,
  staleSandboxAddress,
  startFailure, startReasoning,
  unreachableSandbox,
  unsentWork,
  WEBSITE_CHILD,
  type Capabilities,
} from "./protocol.js";
import type { CloudQueue } from "./queue.js";
import type { CloudRuntime } from "./runtime.js";
import { BUDGET_LIMIT, CLOUD_REGION, SANDBOX_PREFIX, SandboxAsleep, SIGNED_OUT, VPS_MISSING, sandboxThread, startRefused, wakeNotice } from "./sandboxes.js";
import { forgetSentMessage } from "./host-bridge.js";
import type { CloudStatusPreviews } from "./status-previews.js";
import { baseBranch, binding, command, commands, isRetryOfFirst, openBinding, projectCopyProgress, saveBinding, saveCommandState, saveSlowStartTold, slowStartTold, TIMED_OUT, unfinishedBindings, unsentDeletes, type Binding, type Command } from "./store.js";
import { needsDelivery, pickDeliveries } from "./delivery-pick.js";
import { autoCompactOption, promptContext, sessionSystemPrompt } from "./delivery-notes.js";
import { startCapabilities } from "./start-models.js";
import type { CloudStream } from "./stream.js";
import { importCodexLogin, setupSync } from "./sync.js";
import type { CloudTransfers } from "./transfers.js";

/** How long a Cloud child may wait to start before its parent hears (ADR 20261128-121637). */
const SLOW_START_MS = 10 * 60_000;

/**
 * Outbox scheduler and delivery pipeline:
 *   wake -> ensureSession -> flushOutbox -> handleDeliveryError
 */
export class CloudDelivery {
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopWatching: (() => void) | null = null;

  constructor(
    private readonly rt: CloudRuntime,
    private readonly auth: CloudAccountAuth,
    private readonly statusPreviews: CloudStatusPreviews,
    private readonly transfers: CloudTransfers,
    private readonly children: CloudChildren,
    private readonly lifecycle: CloudLifecycle,
    private readonly queue: CloudQueue,
    private readonly messaging: CloudMessaging,
    private readonly stream: CloudStream,
  ) {}

  private onThreadWatched(threadId: string): void {
    if (this.rt.stopped) return;
    const row = openBinding(this.rt.host.db, threadId);
    if (row) {
      if (needsDelivery(this.rt, (id) => this.stream.readHistory(id), row)) void this.deliver(row.threadId).catch(() => {});
      return;
    }
    // Archived Cloud threads whose cached local events were evicted re-hydrate from R2 on demand.
    const saved = binding(this.rt.host.db, threadId);
    if (saved?.sessionId && saved.cursor === 0 && sandboxThread(saved.coreUrl) === threadId) {
      void this.stream.readHistory(threadId);
    }
  }

  start(): void {
    if (this.timer) return;
    this.rt.stopped = false;
    this.rt.sandboxes.startTimers();
    if (this.rt.host.deps.providerRegistry.get("uncensored")) void this.rt.sandboxes.uncensored().catch(() => {});
    void macHarnessVersions(); // Warm, so the first Cloud wake does not wait on 5 CLIs.
    this.stopWatching = this.rt.host.onThreadWatched((threadId) => this.onThreadWatched(threadId));
    void this.rt.me().catch(() => {});
    this.rt.sync.start();
    void this.children.reports.deliver();
    for (const saved of unfinishedBindings(this.rt.host.db)) {
      this.messaging.holdRejectedStart(saved.threadId);
      this.transfers.pauseCutCopy(saved.threadId);
      if (this.rt.host.db.transaction((tx) => projectInitialPrompt(tx, saved.threadId))) this.rt.notify(saved.threadId, ["client/turn/requested"]);
      this.messaging.retractQueuedHistory(saved.threadId);
    }
    this.statusPreviews.resetOnboardingDue();
    void this.statusPreviews.reportOnboarding();
    void this.auth.syncLogins();
    void this.auth.uploadMacConfig();
    syncAllProjectsToCloud(this.rt.host.deps, this.rt.sandboxes);
    void this.statusPreviews.warmRecentProject().catch(() => {});
    this.timer = setInterval(() => {
      this.rt.host.hooks.teleportRecovery?.();
      void this.auth.uploadMacConfig(); // Rate-limited to once a minute; only changed skills are sent.
      void this.statusPreviews.reportOnboarding();
      if (this.rt.lastCapabilities) void this.statusPreviews.ensurePreviews(this.rt.lastCapabilities);
      void this.rt.sandboxes.discover().catch(() => {});
      void this.statusPreviews.reportMacAccess().catch(() => {});
      for (const id of pickDeliveries(this.rt, (thread) => this.stream.readHistory(thread))) void this.deliver(id).catch(() => {});
    }, 1500);
    this.timer.unref();
    const epoch = this.rt.epoch;
    void this.rt.dropRetiredVm().then(async (saved) => {
      if (!saved?.token || this.rt.stopped || epoch !== this.rt.epoch) return;
      const capabilities = capabilitiesSchema.parse(await (await this.rt.client()).capabilities());
      if (this.rt.stopped || epoch !== this.rt.epoch) return;
      this.rt.lastCapabilities = capabilities;
      await Promise.all([
        capabilities.sync
          ? setupSync(this.rt.host.deps).then(() => { if (epoch === this.rt.epoch) this.statusPreviews.syncIssue = null; })
              .catch((error) => { if (epoch === this.rt.epoch) this.statusPreviews.syncIssue = publicError(error); })
          : Promise.resolve(),
        this.statusPreviews.ensurePreviews(capabilities),
      ]);
    }).catch((error) => {
      if (epoch === this.rt.epoch) this.statusPreviews.syncIssue = `Skills and settings sync could not start. Cloud sessions are unaffected. Cause: ${error instanceof Error ? error.message : String(error)}`;
    });
  }

  stop(): void {
    this.rt.epoch++;
    this.auth.resetOnStop();
    this.statusPreviews.resetOnStop();
    this.rt.stopped = true;
    this.rt.sync.stop();
    this.stopWatching?.();
    this.stopWatching = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.rt.clearAllStreamsAndIssues();
  }

  /** Compact, rewind and goal wait while Core wakes a sleeping agent; the 1.5 s timer keeps retrying them meanwhile. */
  async deliverWhenAwake(threadId: string): Promise<void> {
    for (const deadline = Date.now() + 60_000; ;) {
      try { return await this.deliver(threadId); }
      catch (error) { if (!(error instanceof ApiError && error.body.code === "session_waking") || Date.now() > deadline) throw error; }
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
  }

  deliver(threadId: string): Promise<void> {
    const entry = this.rt.state(threadId);
    // A delivery already under way may fail on its own command (a Goal Core turns away while waking): this caller's
    // own work (a Stop) still goes out after it, never failing with that error (#2628).
    if (entry.delivery) return entry.delivery.catch(() => {}).then(() => this.deliver(threadId));
    const work = this.deliverPending(threadId).finally(() => {
      const current = this.rt.peek(threadId);
      if (current?.delivery === work) current.delivery = undefined;
    });
    entry.delivery = work;
    return work;
  }

  private async deliverPending(threadId: string): Promise<void> {
    this.rt.state(threadId).sleptAtCheck = undefined;
    this.messaging.holdRejectedStart(threadId);
    let saved = binding(this.rt.host.db, threadId);
    if (!saved || this.rt.stopped || await this.rt.otherAccountThread(saved)) return;
    const firstCommand = command(this.rt.host.db, `first_${threadId}`);
    if (!saved.sessionId && (commands(this.rt.host.db, threadId).some((item) => item.command === "teleport") || firstCommand?.state === "failed" || (firstCommand?.command === "side_chat" && firstCommand.state === "completed" && !commands(this.rt.host.db, threadId, "sending").length) || this.messaging.mustNotStart(threadId))) return;
    const epoch = this.rt.epoch;
    // `step` is the step that failed, sent with a never-started prompt's failure (#1398).
    // `releaseCopy`: a new thread's project copy waits until its first message is sent or fails (ADR 0160).
    const ctx = { deliveringCommand: false, rejectedCommand: false, step: "wake", releaseCopy: undefined as (() => void) | undefined, releaseFork: undefined as (() => void) | undefined, learnAll: undefined as (() => void) | undefined, client: undefined as CloudroomClient | undefined };
    try {
      const bound = saved;
      let catchUp = false;
      const client = await this.rt.client(saved, () => !bound.sessionId || unsentWork(this.rt.host.db, threadId) || (catchUp ||= this.children.catchUpForParent(bound)));
      ctx.client = client;
      ctx.step = "capabilities";
      if (epoch !== this.rt.epoch) return;
      if (saved.sessionId) {
        this.stream.follow(saved, client);
        await this.children.leaveFormerParent(saved, client);
        if (!commands(this.rt.host.db, threadId).some((c) => c.state === "sending")) { this.rt.setConnectionIssue(threadId, "delivery"); return; }
      }
      const sandbox = sandboxThread(saved.coreUrl), agent = this.rt.host.getThread(threadId)?.providerId;
      const learned = await startCapabilities(this.rt, client, Boolean(sandbox), agent, epoch);
      if (!learned) return;
      const { capabilities } = learned;
      ctx.learnAll = learned.learnAll;
      // Tells the sandbox which Mac uses this thread, the only one a sleeping Mac's pairing may move to (#608).
      if (sandbox && capabilities.mac_device) {
        client.macDevice = await helperDevice(this.rt.host.deps) ?? undefined;
        // Hex, since a header takes only plain letters.
        client.macName = Buffer.from((await this.rt.sandboxes.computerIdentity())?.name ?? "").toString("hex") || undefined;
      }
      let recovered = false;
      if (!saved.sessionId) {
        const started = await this.ensureSession(threadId, saved, client, capabilities, sandbox, ctx);
        if (!started) return;
        saved = started;
      }
      if (epoch !== this.rt.epoch) return;
      this.stream.follow(saved, client);
      let flushed: number;
      try {
        flushed = await this.flushOutbox(threadId, saved, client, capabilities, sandbox, epoch, ctx);
      } catch (error) {
        if (sandbox !== threadId || !saved.sessionId || !sessionNotFound(error)) throw error;
        const fresh = await this.recoverMissingSession(threadId, saved, client, capabilities, sandbox, epoch, ctx);
        if (!fresh) throw error;
        saved = fresh;
        recovered = true;
        if (epoch !== this.rt.epoch) return;
        this.stream.follow(saved, client);
        flushed = await this.flushOutbox(threadId, saved, client, capabilities, sandbox, epoch, ctx, true);
      }
      if (epoch !== this.rt.epoch) return;
      this.rt.setConnectionIssue(threadId, "delivery");
      this.rt.state(threadId).rewoken = 0;
      if (flushed > 0 || recovered) this.rt.notify(threadId);
    } catch (error) {
      if (epoch !== this.rt.epoch) return;
      this.handleDeliveryError(threadId, saved, error, ctx);
    } finally { ctx.releaseCopy?.(); ctx.releaseFork?.(); ctx.learnAll?.(); }
  }

  /** When a thread's own sandbox woke fresh without its old Core session (e.g. archived loop/subagent whose R2 backup
   *  was skipped or pruned), verify Core genuinely lacks that session, reset the stale binding, and start a fresh one
   *  while preserving all earlier timeline history. */
  private async recoverMissingSession(
    threadId: string,
    saved: Binding,
    client: CloudroomClient,
    capabilities: Capabilities,
    sandbox: string,
    epoch: number,
    ctx: { deliveringCommand: boolean; step: string; releaseCopy?: () => void; releaseFork?: () => void },
  ): Promise<Binding | null> {
    const oldSession = saved.sessionId;
    if (!oldSession) return null;
    const { sessions } = await client.listSessions();
    if (epoch !== this.rt.epoch || sessions.some((item) => item.session_id === oldSession)) return null;
    this.rt.sandboxes.cancelTransferWake(threadId);
    this.rt.detach(threadId);
    this.rt.setConnectionIssue(threadId, "stream");
    const startRequestId = `${saved.startRequestId?.startsWith(WEBSITE_CHILD) ? WEBSITE_CHILD : ""}${randomUUID()}`;
    this.rt.host.db.transaction((tx) => {
      saveBinding(tx, threadId, { sessionId: null, startRequestId, cursor: 0, nativeId: null, turnId: null, error: null });
      this.rt.host.markInstructionsLost(tx, threadId);
    });
    const known = this.rt.threadStates.get(threadId);
    this.rt.threadStates.set(threadId, { home: null, from: null, ...known, session: "", actFrom: 0, history: undefined, before: [oldSession, ...known?.before ?? []].slice(0, 5) });
    const reset = binding(this.rt.host.db, threadId);
    if (!reset) return null;
    return this.ensureSession(threadId, reset, client, capabilities, sandbox, ctx, true);
  }

  private async ensureSession(
    threadId: string,
    saved: Binding,
    client: CloudroomClient,
    capabilities: Capabilities,
    sandbox: string | null,
    ctx: { deliveringCommand: boolean; step: string; releaseCopy?: () => void; releaseFork?: () => void },
    recovery = false,
  ): Promise<Binding | null> {
    if (this.messaging.mustNotStart(threadId)) return null;
    ctx.deliveringCommand = true;
    ctx.step = "start";
    const thread = this.rt.host.getThread(threadId);
    const harness = thread?.providerId;
    if (!isCloudProvider(harness)) throw new ApiError(409, "cloudroom_harness", "Unsupported cloud harness; native execution is blocked.");
    const initial = command(this.rt.host.db, `first_${threadId}`);
    // Recovering a thread whose previous session vanished on a fresh sandbox: never re-run old fork/side-chat/code_from,
    // and fall back to the thread's current project & settings when there is no local first command (e.g. adopted loops).
    const recovering = recovery || !initial || (initial.command === "prompt" && initial.state !== "sending");
    const label = `Starting ${HARNESS_NAMES[harness]}`, issue = this.rt.state(threadId).startIssue;
    let slowTimer: ReturnType<typeof setTimeout> | undefined;
    let slowNoted = false;
    const markSlow = (note: string) => {
      slowNoted = true;
      if (!recovering && !issue) this.messaging.progress(threadId, [{ key: "agent", text: `${label} (${note})`, status: "started" }]);
    };
    if (!recovering) {
      this.messaging.progress(threadId, [cloudStep(Boolean(sandbox), "completed"), { key: "agent", text: issue ? `${label} (${issue})` : label, status: "started" }]);
      // A status note only: a failed write must never escape the timer and crash the server.
      slowTimer = setTimeout(() => { try { if (!slowNoted) markSlow("taking longer than usual"); } catch { /* ignore */ } }, 8_000);
      slowTimer.unref?.();
    }
    let planned: Awaited<ReturnType<typeof planNewProjectCopy>> | Error | null;
    let started: { sessionId: string; transfer: string; code: ReturnType<typeof threadCode> | null };
    let target: string | null;
    try {
      const { model, provider } = coreModel(harness, saved.model, capabilities);
      const rawInitial = initial ? JSON.parse(initial.input) as Record<string, unknown> : null;
      const options = rawInitial ? z.object({ workspace: z.string().optional(), workspace_name: z.string().optional(), provider: z.string().optional(), command_guard_enabled: z.boolean().optional(), strip_ai_co_authors: z.boolean().optional(), codex_context_window: z.number().int().min(100_000).max(872_000).optional(), system_prompt: z.string().optional() }).parse(rawInitial) : {};
      const sideChat = !recovering && initial?.command === "side_chat" ? z.object({ side_chat: z.string() }).parse(rawInitial).side_chat : null;
      if (recovering && thread) {
        const project = this.rt.host.getProject(thread.projectId);
        if (!options.workspace && project) Object.assign(options, project.id === PERSONAL_PROJECT_ID ? { workspace: ROOT_WORKSPACE } : { workspace: workspaceId(project.id), workspace_name: workspaceName(project.name) });
        const settings = this.rt.host.getAppSettings();
        options.command_guard_enabled ??= settings.commandGuardEnabled;
        options.strip_ai_co_authors ??= settings.stripAiCoAuthorsEnabled;
        options.codex_context_window ??= settings.codexContextWindow ?? undefined;
      }
      if (capabilities.system_prompt && thread && !sideChat) {
        options.system_prompt = await sessionSystemPrompt(this.rt, thread, sandbox, options.system_prompt, rawInitial, recovering);
      }
      if (!capabilities.command_guard) delete options.command_guard_enabled;
      if (!capabilities.strip_ai_co_authors) delete options.strip_ai_co_authors;
      if (!capabilities.codex_context_window) delete options.codex_context_window;
      if (!capabilities.system_prompt) delete options.system_prompt;
      if (!capabilities.direct_workspaces) throw new ApiError(503, "cloudroom_update", "Update the cloud core to start agents without copying files. Your message is saved.");
      if (options.workspace === ROOT_WORKSPACE && !capabilities.root_workspace) throw new ApiError(503, "cloudroom_update", "Update the cloud core to start agents outside a project. Your message is saved.");
      if (harness === "codex" && capabilities.codex_auth_import && !sandbox) await importCodexLogin(this.rt.host.deps);
      if (harness === "pi") await this.auth.copyPiSetup(client, Boolean(sandbox));
      const fork = recovering ? null : cloudForkOf(initial?.input);
      const codeFrom = recovering ? undefined : codeFromOf(initial?.input);
      // A recovered session copies no code but keeps its parent: the app leaves a relayed child's turn reports to Core
      // (children.ts `noticeCloudParent`), so a new session that named none would report to nobody.
      const wasRelayed = recovering && (saved.startRequestId?.startsWith(WEBSITE_CHILD) || Boolean(initial && JSON.parse(initial.input).parent_thread));
      const linked = this.rt.host.getThread(threadId)?.parentThreadId ?? undefined;
      const parent = codeFrom ?? (wasRelayed ? linked : undefined);
      // A Cloud parent's child reports its own turns, and takes tell, stop and archive, through the website (ADR 0259).
      // Only a parent with a sandbox of its own has a link there; children of one sharing a sandbox keep the app's path.
      const relayed = Boolean(parent && linked === parent && capabilities.relay && binding(this.rt.host.db, parent)?.coreUrl === SANDBOX_PREFIX + parent);
      if (relayed && initial && !JSON.parse(initial.input).parent_thread) {
        this.rt.host.db.update(cloudroomCommands).set({ input: JSON.stringify({ ...JSON.parse(initial.input), parent_thread: parent }) }).where(eq(cloudroomCommands.id, initial.id)).run();
      }
      const parentThread = relayed ? { parent_thread: parent } : {};
      target = options.workspace && options.workspace !== ROOT_WORKSPACE ? options.workspace : null;
      if (fork && !capabilities.fork) throw new ApiError(503, "cloudroom_update", "Update the cloud core to fork Cloud threads. Your message is saved.");
      const plan = { key: copyKey(sandbox, target ?? ""), branch: recovering ? undefined : baseBranch(initial?.input), keyList: () => this.rt.keyList(threadId) };
      // The project's loops and cloud catalog get its current .env files (ADR 20261101-004659).
      if (target) {
        syncLoopEnv(this.rt.host.deps, this.rt.sandboxes, thread?.projectId);
        syncProjectWithEnvToCloud(this.rt.host.deps, thread?.projectId, this.rt.sandboxes);
      }
      const failure = (error: unknown) => error instanceof Error ? error : new Error(String(error));
      const forkSource = fork && !fork.local ? fork.source_thread_id : thread?.originKind === "fork" ? codeFrom : undefined;
      if (forkSource) ctx.releaseFork = holdForkSource(this.rt, forkSource);
      // A copy that can't be planned fails where the user and `room-cli files wait` see it, never as nothing to copy (#337).
      [planned, started] = await Promise.all([
        target ? planNewProjectCopy(this.rt.host.deps, client, threadId, target, plan).catch(failure) : null,
        sideChat
          ? this.lifecycle.startSideChat(client, threadId, saved, capabilities, harness, sideChat)
          : fork
            ? startCloudFork(this.rt.host.deps, client, threadId, fork, {
                model, provider: provider ?? null, reasoning: saved.reasoning, service_tier: z.object({ service_tier: z.string().optional() }).parse(JSON.parse(initial!.input)).service_tier ?? null,
                workspace: options.workspace ?? ROOT_WORKSPACE, workspace_name: options.workspace_name ?? ROOT_WORKSPACE,
                ...(options.command_guard_enabled === undefined ? {} : { command_guard_enabled: options.command_guard_enabled }),
                ...(options.strip_ai_co_authors === undefined ? {} : { strip_ai_co_authors: options.strip_ai_co_authors }),
                ...(options.codex_context_window === undefined ? {} : { codex_context_window: options.codex_context_window }),
                ...(options.system_prompt ? { system_prompt: options.system_prompt } : {}),
                ...roomIds(capabilities, threadId, thread?.projectId),
              }, (patch) => {
                const latest = command(this.rt.host.db, `first_${threadId}`)!;
                this.rt.host.db.update(cloudroomCommands).set({ input: JSON.stringify({ ...JSON.parse(latest.input), fork: { ...fork, ...patch } }) }).where(eq(cloudroomCommands.id, latest.id)).run();
              })
            : hedge((signal) => client.start(saved.startRequestId, CLOUD_HARNESSES[harness], { model, reasoning: startReasoning(harness, saved, initial, recovering, capabilities), ...options, ...parentThread, ...roomIds(capabilities, threadId, thread?.projectId), ...(provider ? { provider } : {}) }, signal), {
                onHedge: () => markSlow("retrying connection"),
              }).then((accepted) => {
                const transfer = `child_${threadId}`;
                return { sessionId: accepted.session_id, transfer, code: codeFrom ? threadCode(this.rt.host.deps, codeFrom, transfer) : null };
              }),
      ]);
      // The thread switched agent or model while this start ran (lifecycle.ts `switchUnstarted`): drop the old session;
      // the next tick starts the new one.
      const now = binding(this.rt.host.db, threadId), switched = this.rt.host.getThread(threadId)?.providerId !== harness || now?.startRequestId !== saved.startRequestId;
      if (!fork && (switched || (sideChat && now?.model !== saved.model))) {
        void client.close(started.sessionId, randomUUID()).catch(() => {});
        return null;
      }
      if (harness === "acp-antigravity" && !fork) {
        const failure = await startFailure(client, started.sessionId, true);
        if (failure) {
          // Core stored a terminal receipt for this start. Retry with a fresh ID, preserving the first prompt.
          saveBinding(this.rt.host.db, threadId, { startRequestId: randomUUID() });
          if (cloudLoginProvider(failure) === harness)
            throw new CloudroomError(antigravitySignInRequired, 409, "antigravity_auth_required");
          if (failure.includes("Antigravity no longer offers the selected model"))
            void this.rt.sandboxes.antigravityLogin({ action: "refresh", rejectedModel: true }).catch(() => {});
          if (/\btimed out\b/i.test(failure))
            throw new CloudroomError("start timed out; retrying", 503, "cloudroom_start_timed_out");
          throw new ApiError(400, "cloudroom_start_failed", failure);
        }
      }
    } finally {
      clearTimeout(slowTimer);
    }
    const copy = planned instanceof Error ? null : planned;
    // Like any failed copy, the card shows only for a project with no folder on the Mac; otherwise only the agent
    // is told, and pulls what it needs (docs/scopes/sandboxes.md, David, 2026-10-13).
    const macPath = planned instanceof Error ? localProjectPath(this.rt.host.deps, thread?.projectId ?? "") : undefined;
    const unplanned = planned instanceof Error ? `The copy could not start: ${planned.message}`.slice(0, 500) + (macPath ? ` ${localFilesNote(macPath)}` : "") : undefined;
    // A sandbox too slow to answer in time gets one more try when the thread's stream connects, like a copy the app
    // cut off (#1040). The error is kept, so that try fails as this one would have. A fork's code can't wait for it.
    const replan = planned instanceof Error && !started.code && slowSandbox(planned, TIMED_OUT);
    if (unplanned) this.rt.host.warn("Cloud project copy could not be planned", planned, { threadId });
    if (unplanned && !replan && !macPath) reportProjectCopy(this.rt.host.deps, threadId, { phase: "error", completed: 0, total: 0, error: unplanned });
    const copying = copy?.clone && copy.repository ? `Cloning ${copy.repository.replace(/^https:\/\/(?:github\.com\/)?/, "")}` : copy?.copyAll ? `Copying project from your ${COMPUTER}` : null;
    const files: StartStep[] = copying ? [{ key: "files", text: copying, status: "started" }] : [];
    const forkCode: StartStep[] = started.code ? [{ key: "fork", text: "Copying the source thread's code", status: "started" }] : [];
    if (!recovering) this.messaging.progress(threadId, [{ key: "agent", text: label, status: "completed" }, ...files, ...forkCode], "completed");
    const firstSent = new Promise<void>((resolve) => { ctx.releaseCopy = resolve; });
    ctx.step = "workspace";
    const entry = this.rt.state(threadId);
    // `room-cli files wait` holds the agent until the files, a fork's code, and its own sandbox's branch are ready
    // (ADR 0209). The mark lands before the first message: an unmarked folder with files reads as done, so an agent
    // could start mid-checkout (#816). A Git checkout already there (a project template) still gets its branch.
    // A child in a Personal project has no workspace of its own, so its status file sits next to the sandbox root.
    // The session is saved only after the status, so a failed check or write starts it again on the next try (Core
    // keeps the same session) instead of sending the first message with setup unmarked.
    // After 3 failed tries the start fails where the user sees it; a permanent error fails it at once.
    const workspace = await (async () => {
      // Core's 404 means no workspace, like `client.workspace`; any other error tries again.
      const lookup = () => hedge((signal) => client.sessionWorkspace(started.sessionId, signal)).catch((error: unknown) => {
        if (error instanceof CloudroomError && error.status === 404) return null;
        throw error;
      });
      const folder = target && (files.length || started.code || unplanned || sandbox === threadId && (await lookup())?.head) ? target
        : started.code ? (await lookup())?.path ?? null : null;
      if (folder) await writeFilesState(client, folder, "copying", false, files.length > 0 && !started.code);
      entry.prepTries = 0;
      return folder;
    })().catch((error: unknown) => {
      entry.prepTries += 1;
      if (entry.prepTries < 3) throw error;
      entry.prepTries = 0;
      throw new ApiError(400, "cloudroom_files", `Cloudroom could not prepare the project folder: ${error instanceof Error ? error.message : String(error)}`);
    });
    saveBinding(this.rt.host.db, threadId, { sessionId: started.sessionId, error: null });
    if (ctx.releaseFork) { const done = ctx.releaseFork; ctx.releaseFork = undefined; void Promise.resolve(started.code).finally(done); }
    if (recovering) {
      const prev = this.rt.threadStates.get(threadId);
      this.rt.threadStates.set(threadId, { home: null, from: null, ...prev, session: started.sessionId, actFrom: 0, history: undefined });
      this.children.syncLabel(threadId, "switch");
    }
    entry.startIssue = undefined; this.rt.resetStartClocks(threadId);
    const updated = binding(this.rt.host.db, threadId)!;
    const landed = this.transfers.landing(threadId, client, started, files.length > 0, workspace, workspace ? Promise.resolve() : null);
    if (copy) this.transfers.copy(client, started.code ? { ...copy, forkCode: true } : copy, landed, firstSent);
    else if (replan && workspace) reportProjectCopy(this.rt.host.deps, threadId, { phase: "waiting", completed: 0, total: 0, error: unplanned });
    else if (workspace || started.code) void landed(unplanned);
    // A project folder left unmarked had no checkout above (or isn't this sandbox's): one made later is the agent's (#1370).
    else if (sandbox && !target) void this.transfers.ensureBranch(threadId, true);
    return updated;
  }

  private async flushOutbox(
    threadId: string,
    saved: Binding,
    client: CloudroomClient,
    capabilities: Capabilities,
    sandbox: string | null,
    epoch: number,
    ctx: { deliveringCommand: boolean; rejectedCommand: boolean; step: string },
    recovered = false,
  ): Promise<number> {
    const sessionId = saved.sessionId!, harness = this.rt.host.getThread(threadId)?.providerId;
    // Queue deletes go first, so a message that can't be sent yet never holds one back.
    const pendingCommands = commands(this.rt.host.db, threadId).filter((c) => c.state === "sending").sort((a, b) => Number(b.command === "cancel") - Number(a.command === "cancel"));
    ctx.step = "deliver";
    for (const pending of pendingCommands) {
      if (epoch !== this.rt.epoch) return 0;
      // A Stop may cancel work after this list was read (#1699): never send it.
      if (command(this.rt.host.db, pending.id)?.state !== "sending") continue;
      // Nor a message whose delete is on its way, even one saved mid-pass: Core's answer to the delete settles it.
      if (pending.command === "prompt" && unsentDeletes(this.rt.host.db, threadId).has(pending.id)) continue;
      ctx.deliveringCommand = true;
      try {
        const result = await this.dispatchCommand(threadId, saved, sessionId, harness, client, capabilities, sandbox, pending, recovered);
        if (result && command(this.rt.host.db, pending.id)?.state === "sending") saveCommandState(this.rt.host.db, threadId, pending.id, result.receipt.state);
        if (result && pending.command === "prompt") void this.statusPreviews.rememberCloudMessage(sessionId, pending.id, epoch).catch(() => {});
      } catch (error) {
        // Keep pending prompts unsent so deliverPending can start a fresh session when a pruned sandbox lacks the old one.
        if (!recovered && sandbox === threadId && sessionNotFound(error) && commands(this.rt.host.db, threadId, "sending").some((c) => c.command === "prompt")) throw error;
        const action = await this.handleCommandRefusal(threadId, saved, pending, error, ctx);
        if (action === "return") return 0;
        if (action === "continue") continue;
        throw error;
      }
    }
    return pendingCommands.length;
  }

  private async dispatchCommand(
    threadId: string,
    saved: Binding,
    sessionId: string,
    harness: string | undefined,
    client: CloudroomClient,
    capabilities: Capabilities,
    sandbox: string | null,
    pending: Command,
    recovered = false,
  ) {
    if (pending.command === "title") {
      const thread = this.rt.host.getThread(threadId);
      if (!thread?.title && this.rt.host.canInferMetadata()) {
        try {
          const input = z.object({ input: z.array(z.unknown()) }).parse(JSON.parse(pending.input));
          void this.rt.host.inferMetadata({ input: input.input as PromptInput[], provisioningId: saved.startRequestId, threadId }).then(() => this.transfers.ensureBranch(threadId, false)).catch(() => {});
        } catch { /* keep fallback title */ }
      }
      if (command(this.rt.host.db, pending.id)?.state === "sending") saveCommandState(this.rt.host.db, threadId, pending.id, "completed");
      void this.transfers.ensureBranch(threadId, false);
      return null;
    }
    if (pending.command === "unarchive_session") {
      await this.rt.inArchiveOrder(sandbox ?? threadId, async () => {
        if (command(this.rt.host.db, pending.id)?.state !== "sending") return;
        if (this.rt.host.getThread(threadId)?.archivedAt !== null || JSON.parse(pending.input).session !== sessionId) {
          saveCommandState(this.rt.host.db, threadId, pending.id, "cancelled");
          return;
        }
        if (feature(capabilities, "cloud_threads")) await client.archiveSession(sessionId, pending.id, false);
        if (command(this.rt.host.db, pending.id)?.state === "sending") saveCommandState(this.rt.host.db, threadId, pending.id, "completed");
      });
      return null;
    }
    if (pending.command === "side_chat") { saveCommandState(this.rt.host.db, threadId, pending.id, "completed"); return null; }
    if (pending.command === "prompt") {
      const parsed = z.object({
        text: z.string(), reasoning: z.string().optional(), content: z.unknown().optional(),
        attachments: z.array(z.object({ name: z.string(), kind: z.enum(["image", "file"]), localPath: z.string().optional(), path: z.string().optional(), id: z.string().optional() })).optional(),
        service_tier: z.string().optional(), customInstructions: z.string().default(""), workspaceContext: z.string().nullable().optional(), modelPickId: z.string().optional(),
        hard_queue: z.literal(true).optional(), sender_thread_id: z.string().optional(), person: z.literal(true).optional(), unattended: z.literal(true).optional(),
      }).parse(JSON.parse(pending.input));
      requireClaudeSkillSupport(parsed.content, capabilities, harness);
      if (parsed.modelPickId && !["accepted", "completed"].includes(command(this.rt.host.db, parsed.modelPickId)?.state ?? "")) {
        throw new ApiError(409, "model_unavailable", "The selected model could not be applied. Your message was not sent.");
      }
      if (parsed.attachments?.length && !capabilities.attachments) throw new ApiError(400, "cloudroom_unsupported", "Update the cloud core to use attachments. Your message is saved.");
      const attachments = capabilities.attachments ? await this.queue.uploadAttachments(client, sessionId, pending.id, parsed.attachments ?? [], this.rt.host.getThread(threadId)?.projectId ?? "", capabilities.upload_parts) : [];
      // An upload can take minutes: a delete or a Stop saved meanwhile still wins.
      if (command(this.rt.host.db, pending.id)?.state !== "sending" || unsentDeletes(this.rt.host.db, threadId).has(pending.id)) return null;
      const enriched = this.rt.host.prepareInstructionInput({ text: parsed.text, content: cloudTextContent(parsed.content) }, parsed.customInstructions, cloudPromptLimit(capabilities));
      // A fork's first message is a native fork of the copied conversation (fork.ts).
      const fork = pending.id === `first_${threadId}` ? cloudForkOf(pending.input) : null;
      const isInitial = pending.id === `first_${threadId}` || isRetryOfFirst(pending.input), child = isInitial ? codeFromOf(pending.input) : undefined;
      let context = parsed.workspaceContext;
      if (context === undefined || (recovered && !context)) {
        const copying = (isInitial || recovered) && ["cloning", "uploading", "waiting"].includes(projectCopyProgress(this.rt.host.db, threadId)?.phase ?? "");
        const hint = fork || (child && this.rt.host.getThread(threadId)?.originKind === "fork") ? FORK_HINT : child ? binding(this.rt.host.db, child) ? CHILD_HINT : LOCAL_CHILD_HINT : copying ? `[Cloud workspace context]\nThis project is new on the VM. Cloudroom is copying its files into this folder right now: a GitHub clone or an upload from the user's ${COMPUTER}, plus uncommitted edits and .env files. Run \`room-cli files wait\` before you rely on them; it returns once they land, or says why they won't. Never recreate missing files or instructions such as AGENTS.md.` : null;
        context = promptContext(this.rt, threadId, saved.coreUrl, capabilities, parsed.text, enriched.text, hint);
        this.rt.host.db.update(cloudroomCommands).set({ input: JSON.stringify({ ...JSON.parse(pending.input), workspaceContext: context }) }).where(eq(cloudroomCommands.id, pending.id)).run();
      }
      const text = context ? `${enriched.text}\n\n${context}` : enriched.text;
      const content = context && Array.isArray(enriched.content) ? [...enriched.content, { type: "text", text: `\n${context}` }] : enriched.content;
      const options = { ...(capabilities.structured_prompt && content !== undefined ? { content: content as never } : {}), ...(attachments.length ? { attachments: attachments as never } : {}), service_tier: parsed.service_tier ?? this.queue.unsharedSpeed(threadId) };
      const windowOption = await autoCompactOption(this.rt, threadId, capabilities, harness, saved.model);
      return fork
        ? client.rewind(sessionId, `fork_${threadId}`, fork.before, fork.last_turn_id, { request_id: pending.id, text, ...(parsed.reasoning ? { reasoning: parsed.reasoning } : {}), ...options, ...windowOption }, true, parsed.person, parsed.unattended)
        : hedge((signal) => client.prompt(sessionId, pending.id, text, parsed.reasoning, { ...options, ...windowOption, ...(parsed.hard_queue ? { hard_queue: true } : {}), ...(parsed.sender_thread_id ? { sender: parsed.sender_thread_id } : {}), person: parsed.person, unattended: parsed.unattended }, signal));
    }
    if (pending.command === "edit") {
      const parsed = z.object({
        target_request_id: z.string(), expected_revision: z.number(), text: z.string(), reasoning: z.string().optional(), content: z.unknown().optional(),
        attachments: z.array(z.object({ name: z.string(), kind: z.enum(["image", "file"]), localPath: z.string().optional(), path: z.string().optional(), id: z.string().optional() })).optional(),
        service_tier: z.string().optional(), customInstructions: z.string().default(""),
      }).parse(JSON.parse(pending.input));
      requireClaudeSkillSupport(parsed.content, capabilities, harness);
      const enriched = this.rt.host.prepareInstructionInput({ text: parsed.text, content: cloudTextContent(parsed.content) }, parsed.customInstructions, cloudPromptLimit(capabilities));
      const attachments = await this.queue.uploadAttachments(client, sessionId, pending.id, parsed.attachments ?? [], this.rt.host.getThread(threadId)!.projectId, capabilities.upload_parts);
      return client.edit(sessionId, pending.id, parsed.target_request_id, parsed.expected_revision, enriched.text, {
        ...(enriched.content === undefined ? {} : { content: enriched.content as never }), attachments: attachments as never,
        ...(parsed.reasoning ? { reasoning: parsed.reasoning } : {}), ...(parsed.service_tier ? { service_tier: parsed.service_tier } : {}),
      });
    }
    if (pending.command === "model") {
      const parsed = modelPickSchema.parse(JSON.parse(pending.input));
      if (!harness || (parsed.idleSessionId && parsed.idleSessionId !== sessionId)) {
        this.messaging.keepModel(threadId, pending);
        return null;
      }
      const key = `${saved.coreUrl} ${harness}`;
      try {
        if (parsed.service_tier) this.rt.host.db.update(cloudroomCommands).set({ input: JSON.stringify({ ...parsed, session: sessionId }) }).where(eq(cloudroomCommands.id, pending.id)).run();
        const result = await client.setModel(sessionId, pending.id, parsed.model, parsed.reasoning, Boolean(parsed.idleSessionId), parsed.service_tier);
        this.rt.modelSwitchers.add(key);
        return result;
      } catch (error) {
        // An older Core without POST /v1/sessions/:id/model answers 404 without a code; check once before treating it as stale.
        if (error instanceof CloudroomError && error.status === 404 && !error.code && !this.rt.modelSwitchers.has(key)) {
          const takes = await this.messaging.switchesModels(saved.coreUrl, harness, () => this.rt.capabilities(client, null, { models: false })).catch(() => null);
          if (takes === false) {
            this.messaging.keepModel(threadId, pending, error);
            return null;
          }
        }
        throw error;
      }
    }
    if (pending.command === "cancel") return client.cancel(sessionId, pending.id, JSON.parse(pending.input).target_request_id);
    if (pending.command === "reorder") return client.reorder(sessionId, pending.id, z.object({ order: z.array(z.string()) }).parse(JSON.parse(pending.input)).order);
    if (pending.command === "steer") {
      const parsed = z.object({ target_request_id: z.string(), text: z.string(), interrupt: z.boolean().default(false), customInstructions: z.string().default(""), attachments: z.array(z.object({ name: z.string(), kind: z.enum(["image", "file"]), localPath: z.string().optional(), path: z.string().optional(), id: z.string().optional() })).default([]) }).parse(JSON.parse(pending.input));
      if (parsed.attachments.length && !capabilities.attachments) throw new ApiError(400, "cloudroom_unsupported", "Update the cloud core to use attachments. Your message is saved.");
      // Core steers text only, so files go up first and the agent gets their paths, as Core does for prompt files.
      const uploaded = await this.queue.uploadAttachments(client, sessionId, pending.id, parsed.attachments, this.rt.host.getThread(threadId)?.projectId ?? "", capabilities.upload_parts);
      const text = [this.rt.host.prepareInstructionInput(parsed, parsed.customInstructions, cloudPromptLimit(capabilities)).text, ...uploaded.map((file) => `[Attached ${file.kind}: ${file.path}]`)].join("\n");
      return hedge((signal) => client.steer(sessionId, pending.id, parsed.target_request_id, text, signal, parsed.interrupt && feature(capabilities, "steer_interrupt")));
    }
    if (pending.command === "compact") return client.compact(sessionId, pending.id, z.object({ then: z.string().optional() }).parse(JSON.parse(pending.input)).then);
    if (pending.command === "clear") return client.clearContext(sessionId, pending.id);
    if (pending.command === "goal") return client.goal(sessionId, pending.id, JSON.parse(pending.input));
    if (pending.command === "rewind") {
      const parsed = z.object({ before: z.string(), last_turn_id: z.string().optional(), customInstructions: z.string().default(""), replacement: z.object({ request_id: z.string(), text: z.string(), content: z.unknown().optional(), attachments: z.array(z.object({ name: z.string(), kind: z.enum(["image", "file"]), localPath: z.string().optional(), path: z.string().optional(), id: z.string().optional() })).optional(), reasoning: z.string().optional(), service_tier: z.string().optional() }) }).parse(JSON.parse(pending.input));
      requireClaudeSkillSupport(parsed.replacement.content, capabilities, harness);
      const enriched = this.rt.host.prepareInstructionInput({ text: parsed.replacement.text, content: cloudTextContent(parsed.replacement.content) }, parsed.customInstructions, cloudPromptLimit(capabilities));
      const attachments = await this.queue.uploadAttachments(client, sessionId, parsed.replacement.request_id, parsed.replacement.attachments ?? [], this.rt.host.getThread(threadId)!.projectId, capabilities.upload_parts);
      const windowOption = await autoCompactOption(this.rt, threadId, capabilities, harness, saved.model);
      return client.rewind(sessionId, pending.id, parsed.before, parsed.last_turn_id, { ...parsed.replacement, ...enriched, content: enriched.content as never, attachments: attachments as never, ...windowOption });
    }
    if (pending.command === "resume") {
      const resume = JSON.parse(pending.input);
      const keepPaused = resume.keep_paused === true;
      // Cached capabilities can describe another sandbox or an older Core; never fall back to releasing Stop.
      if (keepPaused && !feature(await this.rt.capabilities(client, undefined, { models: false }), "resume_keep_paused")) throw new ApiError(503, "cloudroom_update", "Update the cloud core to restart this stopped agent safely. Your message is saved.");
      return hedge((signal) => client.resume(sessionId, pending.id, keepPaused, signal, resume.send_now));
    }
    if (pending.command === "stop" || pending.command === "sleep") {
      const { after, guarded } = pending.command === "stop" ? z.object({ after: z.string().optional(), guarded: z.boolean().optional() }).catch({}).parse(JSON.parse(pending.input)) : {};
      const scoped = after && feature(await this.rt.capabilities(client, undefined, { models: false }), "cloud_threads") ? after : null;
      // A stop held while the sandbox was unreachable (#1699) never goes out without its turn: it could stop a newer one.
      if (guarded && !scoped) { saveCommandState(this.rt.host.db, threadId, pending.id, "cancelled"); return null; }
      return hedge((signal) => scoped ? client.stop(sessionId, pending.id, scoped, signal) : pending.command === "stop" ? client.stop(sessionId, pending.id, undefined, signal) : client.sleep(sessionId, pending.id, signal));
    }
    throw new CloudroomError(`Unsupported cloud command ${pending.command}`, 400);
  }

  private async handleCommandRefusal(threadId: string, saved: Binding, pending: Command, error: unknown, ctx: { rejectedCommand: boolean; step: string }): Promise<"return" | "continue" | "throw"> {
    // A dead sandbox address: nobody there refused the command, so it stays unsent until the sandbox answers.
    const stale = sandboxThread(saved.coreUrl) && staleSandboxAddress(error) && (!sessionNotFound(error) || (this.rt.peek(threadId)?.rewoken ?? 0) < STALE_REWAKES);
    const targeted = ["steer", "edit", "cancel", "reorder"].includes(pending.command) || (pending.command === "model" && Boolean(JSON.parse(pending.input).idleSessionId));
    if (stale || !refused(error, targeted, error instanceof SandboxAsleep)) return "throw";
    if (pending.command === "steer") {
      // Usually its turn just ended. It queues ahead of anything sent after it; the same ID makes a repeat harmless.
      const { text, content, attachments, sender_thread_id } = z.object({ text: z.string(), content: z.unknown().optional(), attachments: z.array(z.unknown()).optional(), sender_thread_id: z.string().optional() }).parse(JSON.parse(pending.input));
      const id = appRequestId(await this.rt.me(), `queued-${createHash("sha256").update(pending.id).digest("hex").slice(0, 32)}`);
      this.queue.enqueue(threadId, id, "prompt", { text, ...(content === undefined ? {} : { content }), ...(attachments?.length ? { attachments } : {}), ...(sender_thread_id ? { sender_thread_id } : {}) }, pending.createdAt);
      saveCommandState(this.rt.host.db, threadId, pending.id, "failed");
      if (this.rt.host.db.transaction((tx) => projectFollowUp(tx, threadId, id))) this.rt.notify(threadId, ["client/turn/requested"]);
      void this.deliver(threadId).catch(() => {});
      return "return";
    }
    if (pending.command === "model") { this.messaging.keepModel(threadId, pending, error); return "continue"; }
    if (pending.command === "cancel") {
      // A refused queue delete fails its own request, never the thread. Unless the agent already runs the
      // message, one Core never confirmed is deleted here all the same: a refusal must not get it sent.
      const started = error instanceof CloudroomError && error.message.includes("queued message is already being sent");
      if (started || !this.queue.dropUnsent(threadId, pending)) saveCommandState(this.rt.host.db, threadId, pending.id, "failed", { ...refusal(error), step: ctx.step });
      return "continue";
    }
    saveCommandState(this.rt.host.db, threadId, pending.id, "failed", { ...refusal(error), step: ctx.step });
    if (pending.command === "edit" && error instanceof CloudroomError && /queued message is (no longer pending|already being sent)/.test(error.message)) return "continue";
    ctx.rejectedCommand = true;
    return "throw";
  }

  private handleDeliveryError(threadId: string, saved: Binding, error: unknown, ctx: { deliveringCommand: boolean; rejectedCommand: boolean; step: string; client?: CloudroomClient }): void {
    if (error instanceof CloudroomError && error.code === SIGNED_OUT) return; // Not a failure: it waits for the next sign-in.
    // A stale sandbox address: forget it and wake it again, a few times, before the thread shows an error
    // (feedback #596, #1076). The 1.5 s delivery timer makes the next try, then one a minute. A wake its server holds
    // back (restarting) is no try. The website's own answer to a wake is no address: it is shown as it is.
    const sandbox = sandboxThread(saved.coreUrl), stale = Boolean(sandbox) && ctx.step !== "wake" && staleSandboxAddress(error);
    const entry = this.rt.state(threadId);
    if (sandbox && stale) {
      this.rt.sandboxes.forget(sandbox);
      if (this.rt.sandboxes.held(sandbox) || ++entry.rewoken <= STALE_REWAKES) return;
      this.rt.sandboxes.rest(sandbox);
    }
    if (error instanceof SandboxAsleep) { this.stream.asleep(threadId); return; }
    // A Cloud start paused by a plan limit, credits, queue, or region block is not a silent failure.
    if (startRefused(error) || (error instanceof CloudroomError && (error.code === BUDGET_LIMIT || error.code === VPS_MISSING))) forgetSentMessage(threadId);
    if (ctx.client && error instanceof CloudroomError && error.code === "storage_blocked") void this.stream.measureDisk(threadId, ctx.client);
    // Core's own 404 (a codeless "session not found") keeps its words; only a stale address gets the plain ones.
    const message = stale && !(error as Error).message.endsWith("session not found") ? unreachableSandbox : publicError(error);
    const permanent = stale && !sessionNotFound(error) ? false : error instanceof CloudroomError ? !error.retryable : error instanceof ApiError && (error.status === 400 || isPermanentForkError(error));
    // A start Core refuses "for now" (a failing login or model check) retries forever. After 2 minutes of that, its
    // Cloud parent hears why, once, so it doesn't wait blind or spawn a twin (#865).
    const unstarted = !binding(this.rt.host.db, threadId)?.sessionId, live = this.rt.host.getThread(threadId);
    // A refusal that lands after an archive or removal starts no clock: it would outlive an unarchive.
    const startingAntigravity = ctx.step === "start" && live?.providerId === "acp-antigravity";
    const refusing = unstarted && Boolean(live && !live.archivedAt && !live.deletedAt) && error instanceof CloudroomError && error.retryable && (error.status === 409 || startingAntigravity);
    entry.refusedSince = refusing ? entry.refusedSince ?? Date.now() : undefined;
    const stuck = refusing && Date.now() - entry.refusedSince! >= 120_000;
    // A cold sandbox still listing its agent's models (#3783) waits on the start step, not as a failed thread, until stuck.
    // Only a first start: a thread that had a session, recovers one, or whose saved sessions aren't read yet keeps its error.
    const listingModels = refusing && !stuck && error.code === "model_catalog_unavailable" && command(this.rt.host.db, `first_${threadId}`)?.state === "sending" && this.rt.threadStates.loaded && !this.rt.threadStates.get(threadId)?.before?.length;
    if (unstarted && permanent) this.messaging.failStart(threadId, message, error, ctx.step);
    // The wait replaces an earlier "for now" refusal's error, such as a login check's, never its own cutoff's.
    else if (listingModels) { this.rt.setConnectionIssue(threadId, "delivery"); if ((binding(this.rt.host.db, threadId)?.error ?? message) !== message) { saveBinding(this.rt.host.db, threadId, { error: null }); this.rt.notify(threadId); } }
    else if (((connectionFailure(error) || sandboxTransition(error)) && !ctx.rejectedCommand) || !ctx.deliveringCommand) this.rt.setConnectionIssue(threadId, "delivery", error);
    else { saveBinding(this.rt.host.db, threadId, { error: message }); this.rt.setConnectionIssue(threadId, "delivery"); this.rt.notify(threadId); }
    // Ten minutes after its first failed try, a parent on this computer hears why a start still waits, once. The start
    // keeps going, and a Cloud parent hears from Core (ADR 20261128-121637). "Told" is saved for this start attempt and
    // parent once the notice is accepted or queued; `since` marks this clock, so a late ack can't outlive a Retry (#3574).
    const parent = live?.parentThreadId ? this.rt.host.getThread(live.parentThreadId) : undefined;
    if (unstarted && !permanent && live && !live.archivedAt && !live.deletedAt && parent && !isCloudThread(parent)) {
      entry.unstartedSince ??= Date.now(); if (!entry.slowStartTold && Date.now() - entry.unstartedSince >= SLOW_START_MS) { entry.slowStartTold = true; const attempt = { startRequestId: saved.startRequestId, parentThreadId: parent.id }, since = entry.unstartedSince; if (!slowStartTold(this.rt.host.db, threadId, attempt)) this.rt.host.hooks.childNotStarted?.(threadId, message, () => { const now = this.rt.peek(threadId); if (now?.slowStartTold && now.unstartedSince === since) saveSlowStartTold(this.rt.host.db, threadId, attempt); }); }
    }
    // A start that can't reach Core, from its first check on, says why on the step it waits on, not only "Reconnecting…".
    // The cause stays until the start succeeds or fails for good, whatever fails in between (#865).
    if (!unstarted || permanent || (stuck && startingAntigravity)) entry.startIssue = undefined;
    else if ((ctx.step === "capabilities" || ctx.step === "start") && (connectionFailure(error) || listingModels)) entry.startIssue = message;
    // A wake notice belongs only to the cloud step. Never carry it into the agent's slow-start timer.
    const wake = unstarted && !permanent && sandbox && ctx.step === "wake" ? wakeNotice(error) : undefined;
    if ((wake !== undefined || entry.startIssue) && isCloudProvider(live?.providerId)) {
      if (entry.startIssue && startStepRunning(this.rt.host.db, threadId, "agent")) {
        this.messaging.progress(threadId, [{ key: "agent", text: `Starting ${HARNESS_NAMES[live.providerId]} (${entry.startIssue})`, status: "started" }]);
      } else if (startStepRunning(this.rt.host.db, threadId, "cloud")) {
        const cloud = cloudStep(Boolean(sandbox)), issue = wake ?? entry.startIssue;
        this.messaging.progress(threadId, [issue ? { ...cloud, text: `${cloud.text} (${issue})` } : cloud]);
      }
    }
    if (stuck && startingAntigravity) {
      this.messaging.failStart(threadId, "Antigravity could not start. Your prompt is saved. Retry when ready.", error, ctx.step);
      entry.refusedSince = undefined;
    } else if ((startRefused(error) || stuck) && unstarted) {
      void this.children.noticeCloudParent(threadId, error instanceof CloudroomError && error.code === CLOUD_REGION ? "blocked" : "refused", "refused", message).catch((err: unknown) => this.rt.host.warn("A child report could not be sent", err, { threadId }));
    }
    // The cause tells a Stop whether anything answered (#1699).
    throw Object.assign(new ApiError(permanent ? 400 : 503, error instanceof CloudroomError ? error.code ?? "cloudroom_unavailable" : "cloudroom_unavailable", message), { cause: error });
  }
}
