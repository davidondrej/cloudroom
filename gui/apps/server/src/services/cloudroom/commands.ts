// Thin Cloudroom service facade wiring the modular Cloudroom engine:
//   host-bridge.ts -> protocol.ts -> runtime.ts ->
//   {account-auth, status-previews, transfers, children, lifecycle, queue, messaging, stream, delivery}.ts
import type { DbConnection, DbTransaction } from "@cloudroom/db";
import type { PromptInput, ReasoningLevel, ServiceTier, Thread } from "@cloudroom/domain";
import type { MoreDisk } from "@cloudroom/sdk";
import type { CreateThreadRequest, EditMessageRequest, ForkThreadRequest, SendMessageRequest } from "@cloudroom/server-contract";
import type { AppDeps } from "../../types.js";
import { ApiError } from "../../errors.js";
import { CloudAccountAuth } from "./account-auth.js";
import { CloudChildren } from "./children.js";
import { CloudroomError, type CloudroomClient, type VmRun } from "./client.js";
import { burnCoachNote } from "./delivery-notes.js";
import { CloudDelivery } from "./delivery.js";
import { clearDisk, diskUse } from "./disk.js";
import { CloudHostBridge, importedThreadIds, type CloudHostDeps } from "./host-bridge.js";
import { CloudLifecycle } from "./lifecycle.js";
import { CloudMessaging } from "./messaging.js";
import type { ProjectCopyJob } from "./project-copy.js";
import {
  cloudPromptLimit,
  configuredWebsite,
  HOSTED_WEBSITE,
  isCloudThread,
  promptPayload,
  publicError,
  refuseExperiment,
  requireNativeThread,
  trustedWebsite,
  type CloudMessageRequest,
  type CloudroomAccount,
} from "./protocol.js";
import { CloudQueue } from "./queue.js";
import { CloudRuntime } from "./runtime.js";
import { sandboxThread, type SandboxTrigger, type SandboxWakeTrigger } from "./sandboxes.js";
import { CloudStatusPreviews } from "./status-previews.js";
import { binding, type Binding } from "./store.js";
import { createDeepapiConsent } from "./deepapi-consent.js";
import { historyProgress } from "./events.js";
import { CloudStream } from "./stream.js";
import { CloudTransfers } from "./transfers.js";

export {
  cloudPromptLimit,
  configuredWebsite,
  HOSTED_WEBSITE,
  importedThreadIds,
  isCloudThread,
  promptPayload,
  requireNativeThread,
  trustedWebsite,
  type CloudroomAccount,
};

const services = new WeakMap<DbConnection, CloudroomService>();

export function cloudroom(deps: CloudHostDeps): CloudroomService {
  let service = services.get(deps.db);
  if (!service) { service = new CloudroomService(deps); services.set(deps.db, service); }
  return service;
}

/** The usage poll keys Cloud children by their top parent, even when it runs locally. */
export function localBurnCoach(db: DbConnection, threadId: string) {
  return services.get(db)?.localBurnCoach(threadId);
}

/** Where a cloud thread runs, for usage events: its own sandbox or the older shared VM. */
export function cloudExecution(deps: Pick<AppDeps, "db">, threadId: string): "cloud_sandbox" | "cloud_vm" {
  return sandboxThread(binding(deps.db, threadId)?.coreUrl ?? "") ? "cloud_sandbox" : "cloud_vm";
}

class CloudroomService {
  private readonly host: CloudHostBridge;
  private readonly rt: CloudRuntime;
  private readonly auth: CloudAccountAuth;
  private readonly statusPreviews: CloudStatusPreviews;
  private readonly transfers: CloudTransfers;
  private readonly children: CloudChildren;
  private readonly lifecycle: CloudLifecycle;
  private readonly queueEngine: CloudQueue;
  private readonly messaging: CloudMessaging;
  readonly deepapiConsent: ReturnType<typeof createDeepapiConsent>;
  private readonly stream: CloudStream;
  private readonly delivery: CloudDelivery;

  readonly gpuApprovals: CloudRuntime["gpuApprovals"];
  readonly sandboxes: CloudRuntime["sandboxes"];
  readonly codexAccounts: CloudRuntime["codexAccounts"];
  readonly threadStates: CloudRuntime["threadStates"];
  readonly sync: CloudRuntime["sync"];

  constructor(deps: CloudHostDeps) {
    this.host = new CloudHostBridge(deps);
    this.rt = new CloudRuntime(this.host);
    this.gpuApprovals = this.rt.gpuApprovals;
    this.sandboxes = this.rt.sandboxes;
    this.codexAccounts = this.rt.codexAccounts;
    this.threadStates = this.rt.threadStates;
    this.sync = this.rt.sync;

    this.auth = new CloudAccountAuth(this.rt, {
      start: () => this.delivery.start(),
      stop: () => this.stop(),
      retryStart: (threadId) => this.messaging.retryStart(threadId),
    });
    this.statusPreviews = new CloudStatusPreviews(this.rt, {
      syncLogins: () => this.auth.syncLogins(),
      uploadMacConfig: () => this.auth.uploadMacConfig(),
      devProdSyncBlocked: () => this.auth.devProdSyncBlocked(),
    });
    this.transfers = new CloudTransfers(this.rt, {
      deliver: (threadId) => this.delivery.deliver(threadId),
      progress: (threadId, steps, block) => this.messaging.progress(threadId, steps, block),
    });
    this.children = new CloudChildren(this.rt, {
      deliver: (threadId) => this.delivery.deliver(threadId),
      follow: (saved, client) => this.stream.follow(saved, client),
      create: (request, awaitingCore) => this.messaging.create(request, awaitingCore),
      enqueue: (threadId, id, action, input, at) => this.queueEngine.enqueue(threadId, id, action, input, at),
      currentReasoning: (threadId, saved) => this.queueEngine.currentReasoning(threadId, saved),
      cloudQueue: {
        queue: (threadId) => this.queueEngine.queue(threadId),
        paused: (threadId) => this.queueEngine.paused(threadId),
        cancelQueued: (thread, queuedMessageId) => this.queueEngine.cancelQueued(thread, queuedMessageId),
      },
    });
    this.lifecycle = new CloudLifecycle(this.rt, this.children, this.transfers, {
      start: () => this.delivery.start(),
      deliver: (threadId) => this.delivery.deliver(threadId),
      follow: (saved, client) => this.stream.follow(saved, client),
      readHistory: (threadId) => this.stream.readHistory(threadId, "archive"),
      enqueue: (threadId, id, action, input, at) => this.queueEngine.enqueue(threadId, id, action, input, at),
      currentReasoning: (threadId, saved) => this.queueEngine.currentReasoning(threadId, saved),
      saveSpeed: (thread, speed, tx) => this.queueEngine.saveSpeed(thread, speed, tx),
      copyPiSetup: (client, sandbox) => this.auth.copyPiSetup(client, sandbox),
      requireCloudClaude: async () => {
        const state = await Promise.race([
          this.auth.claudeAuth().then((status) => status.state, () => "unavailable"),
          new Promise<string>((resolve) => setTimeout(() => resolve("unavailable"), 5_000).unref()),
        ]);
        if (state === "missing" || state === "expired" || state === "error" || state === "waiting") {
          throw new ApiError(409, "claude_auth_required", "Connect your Claude subscription to use Claude Code in Cloud.");
        }
      },
    });
    this.queueEngine = new CloudQueue(this.rt, {
      deliver: (threadId) => this.delivery.deliver(threadId),
      send: (thread, payload, options) => this.messaging.send(thread, payload, options),
      control: (threadId, action, offline, sendNow) => this.messaging.control(threadId, action, offline, sendNow),
    });
    this.messaging = new CloudMessaging(this.rt, this.auth, this.statusPreviews, this.children, this.lifecycle, this.queueEngine, {
      start: () => this.delivery.start(),
      deliver: (threadId) => this.delivery.deliver(threadId),
      deliverWhenAwake: (threadId) => this.delivery.deliverWhenAwake(threadId),
      asleep: (threadId) => this.stream.asleep(threadId),
    });
    this.deepapiConsent = createDeepapiConsent(this.rt);
    this.stream = new CloudStream(this.rt, this.transfers, this.children, {
      deepapiConsent: this.deepapiConsent,
      currentUserArchive: (saved, client, sessionId, signal) => this.lifecycle.currentUserArchive(saved, client, sessionId, signal),
      healCodex: () => this.auth.healCodex(),
    });
    this.delivery = new CloudDelivery(this.rt, this.auth, this.statusPreviews, this.transfers, this.children, this.lifecycle, this.queueEngine, this.messaging, this.stream);

    this.rt.hooks.beforeWake = () => this.auth.beforeWake();
    this.rt.hooks.onWakeNoted = () => this.statusPreviews.onWakeNoted();
    this.rt.hooks.adoptRun = (run) => this.children.adoptRun(run);
    this.rt.hooks.disconnectRefused = (token) => this.auth.disconnect(token);
    this.rt.hooks.restartAwake = (providerId) => this.auth.restartAwake(providerId);
    this.rt.hooks.syncLabel = (threadId, change, tries, resend) => this.children.syncLabel(threadId, change, tries, resend);
    this.rt.hooks.renameShared = (threadId) => this.children.renameShared(threadId);
    this.rt.hooks.queueSnapshot = (threadId) => this.queueEngine.queue(threadId);
    this.rt.hooks.measureDisk = (threadId, client) => void this.stream.measureDisk(threadId, client, true);
    this.rt.hooks.restore = (threadId, retry) => this.lifecycle.restore(threadId, retry);
    this.rt.hooks.syncGrantedParent = (threadId, sync) => this.children.syncGrantedParent(threadId, sync);
  }

  localBurnCoach(threadId: string) { return burnCoachNote(this.rt, threadId); }

  get teleportRecovery() { return this.host.hooks.teleportRecovery; }
  set teleportRecovery(fn) { this.host.hooks.teleportRecovery = fn; }
  get archiveRequest() { return this.host.hooks.archiveRequest; }
  set archiveRequest(fn) { this.host.hooks.archiveRequest = fn; }
  get childTurnEnded() { return this.host.hooks.childTurnEnded; }
  set childTurnEnded(fn) { this.host.hooks.childTurnEnded = fn; }
  get childNotStarted() { return this.host.hooks.childNotStarted; }
  set childNotStarted(fn) { this.host.hooks.childNotStarted = fn; }
  get moveRequest() { return this.host.hooks.moveRequest; }
  set moveRequest(fn) { this.host.hooks.moveRequest = fn; }
  get teleportLocalRequest() { return this.host.hooks.teleportLocalRequest; }
  set teleportLocalRequest(fn) { this.host.hooks.teleportLocalRequest = fn; }
  get childTold() { return this.host.hooks.childTold; }
  set childTold(fn) { this.host.hooks.childTold = fn; }

  // Runtime & connections
  me() { return this.rt.me(); }
  quietly<T>(threadId: string | null, apply: () => T) { return this.rt.quietly(threadId, apply); }
  adopted(threadId: string, awake: boolean) { this.rt.adopted(threadId, awake); }
  resendLabel(threadId: string, change: string) { this.rt.resendLabel(threadId, change); }
  isHome(threadId: string, depth?: number) { return this.rt.isHome(threadId, depth); }
  detach(threadId: string) { this.rt.detach(threadId); }
  newThreadsInSandboxes() { return this.rt.newThreadsInSandboxes(); }
  threadClient(threadId: string, wake?: boolean, trigger?: SandboxWakeTrigger) { return this.rt.threadClient(threadId, wake, trigger); }
  terminalConnection(threadId: string) { return this.rt.terminalConnection(threadId); }
  requireOwnThread(saved: Binding) { return this.rt.requireOwnThread(saved); }
  threadOwnerCheck() { return this.rt.threadOwnerCheck(); }
  /** "Clear caches & builds" through Core. A sandbox whose Core can't be reached, often for the full disk itself, is
   *  cleared by the website before setup, then woken (#4442), but only when Core could not be reached or start, so the
   *  command never ran (`down`): one that may have run, or a refused wake, keeps its error and asks nothing more. An
   *  older website can't (400): the first error says more. Not cleared by the website:
   *  Core answered meanwhile, so Core clears it. Its reply lost: it may have run, so it never goes again. */
  async clearDisk(threadId: string): Promise<{ freedBytes: number }> {
    try { return await clearDisk(this.rt, threadId); }
    catch (error) {
      const down = error instanceof ApiError && error.status === 503 && error.body.code === "cloudroom_vm_run" && (error.body.details as { down?: boolean } | undefined)?.down === true;
      const sandbox = down && sandboxThread(binding(this.rt.host.db, threadId)?.coreUrl ?? "");
      if (!sandbox) throw error;
      const { cleared, freed } = await this.rt.sandboxes.clearDisk(sandbox).catch((failure: unknown) => {
        if (failure instanceof CloudroomError && failure.status === 400) throw error;
        throw new ApiError(failure instanceof CloudroomError && (failure.status === 409 || failure.status === 429) ? failure.status : 503, "cloud_disk_clear", publicError(failure));
      });
      if (!cleared) return clearDisk(this.rt, threadId);
      void this.measureDisk(threadId).catch(() => {});
      if (freed === null) throw new ApiError(503, "cloud_disk_clear", "The sandbox is running again. The clear may have run, but its reply was lost, so how much it freed is unknown.");
      return { freedBytes: freed };
    }
  }
  moreDisk(threadId: string, accept?: MoreDisk) { return this.rt.moreDisk(threadId, accept); }
  diskUse(threadId: string) { return diskUse(this.rt, threadId); }
  /** Reads the disk again after a file left it, so its notice is right at once. */
  async measureDisk(threadId: string) { await this.stream.measureDisk(threadId, await this.rt.threadClient(threadId, false), true); }
  /** CLI reads have no screen subscription. A partial read must not look like a complete backup. */
  async readMissingHistory(threadId: string) {
    const db = this.host.db, saved = binding(db, threadId);
    if (!saved?.sessionId || sandboxThread(saved.coreUrl) !== threadId || this.rt.peek(threadId)?.stream) return;
    const pending = historyProgress(db, threadId), shown = this.host.hasShownEvents(threadId);
    if (shown && !pending && !this.rt.peek(threadId)?.historyRead) return;
    const unavailable = () => new ApiError(503, "cloud_history_unavailable", "Could not load this Cloud thread's history. Try again shortly.");
    await this.rt.requireOwnThread(saved);
    if (binding(db, threadId)?.sessionId !== saved.sessionId) throw unavailable();
    await this.stream.readHistory(threadId, "cli");
    const current = binding(db, threadId);
    if (current?.sessionId !== saved.sessionId || !current.cursor || !this.host.hasShownEvents(threadId)
      || this.rt.peek(threadId)?.historyState !== `${saved.sessionId}:${current.cursor}`
      || historyProgress(db, threadId)) throw unavailable();
  }

  runOnVm(input: VmRun, threadId?: string, signal?: AbortSignal) { return this.rt.runOnVm(input, threadId, signal); }
  threadWorkspace(threadId: string, signal?: AbortSignal) { return this.rt.threadWorkspace(threadId, signal); }
  runInCheckout(threadId: string, script: string, stdin?: Buffer, signal?: AbortSignal, wake?: boolean) { return this.rt.runInCheckout(threadId, script, stdin, signal, wake); }
  wakeAhead(threadId: string, trigger: SandboxWakeTrigger, warmAgent?: boolean) { return this.rt.wakeAhead(threadId, trigger, warmAgent); }
  retryReconnect(threadId: string) {
    const sandbox = sandboxThread(binding(this.rt.host.db, threadId)?.coreUrl ?? "");
    if (sandbox) this.sandboxes.retryNow(sandbox);
    return this.delivery.deliver(threadId);
  }
  preload(threadIds: string[]) { return this.rt.preload(threadIds); }

  // Account & logins
  devProdSyncBlocked() { return this.auth.devProdSyncBlocked(); }
  syncSkillNow(name: string) { return this.auth.syncSkillNow(name); }
  configure(raw: unknown, account?: CloudroomAccount, signal?: AbortSignal, websiteUrl?: string, sandboxToken?: string) { return this.auth.configure(raw, account, signal, websiteUrl, sandboxToken); }
  disconnect(refused?: string) { return this.auth.disconnect(refused); }
  copyLoginsNow() { return this.auth.copyLoginsNow(); }
  resetSignInCopy() { this.auth.resetSignInCopy(); }
  claudeAuth(action?: "login" | "cancel" | "complete" | "token" | "key", requestId?: string, code?: string, state?: string, follow?: boolean, owner?: string | null) { return this.auth.claudeAuth(action, requestId, code, state, follow, owner); }
  antigravityLogin(input: Record<string, unknown>) { return this.auth.antigravityLogin(input); }
  restartAwake(providerId: "claude-code" | "codex") { this.auth.restartAwake(providerId); }
  cloudLogins() { return this.auth.cloudLogins(); }
  loginOwner() { return this.auth.loginOwner(); }
  cursorAuth(action?: "login" | "cancel" | "key", requestId?: string, apiKey?: string, follow?: boolean) { return this.auth.cursorAuth(action, requestId, apiKey, follow); }
  cursorAccount(requestId: string, apiKey: string | null, follow?: boolean) { return this.auth.cursorAccount(requestId, apiKey, follow); }
  piApiKey(provider: string, apiKey: string) { return this.auth.piApiKey(provider, apiKey); }
  codexAuth(action?: "login" | "cancel", requestId?: string) { return this.auth.codexAuth(action, requestId); }

  // Status, warming, onboarding & previews
  status() { return this.statusPreviews.status(); }
  warmSandbox(projectId: string, trigger?: SandboxTrigger) { return this.statusPreviews.warmSandbox(projectId, trigger); }
  noteActivity() { return this.statusPreviews.noteActivity(); }
  noteActiveDay() { this.statusPreviews.noteActiveDay(); }
  selectOnboardingProject(projectId: string) { return this.statusPreviews.selectOnboardingProject(projectId); }
  retryPreviews() { this.statusPreviews.retryPreviews(); }
  applyMacAccess() { this.statusPreviews.applyMacAccess(); }

  // Transfers & Teleport
  teleportUrl(threadId: string) { return this.transfers.teleportUrl(threadId); }
  forgetTeleportSandbox(threadId: string, error: unknown) { return this.transfers.forgetTeleportSandbox(threadId, error); }
  teleportClient(threadId?: string, trigger?: SandboxWakeTrigger) { return this.transfers.teleportClient(threadId, trigger); }
  followTeleport(threadId: string) { this.transfers.followTeleport(threadId); }
  freezeForTeleport(threadId: string, client: CloudroomClient, session: string) { return this.transfers.freezeForTeleport(threadId, client, session); }
  continueFromCopy(threadId: string) { return this.transfers.continueFromCopy(threadId); }
  moveToCloud(threadId: string) { return this.transfers.moveToCloud(threadId); }
  retryCopy(threadId: string) { return this.transfers.retryCopy(threadId); }
  copyInto(client: CloudroomClient, job: ProjectCopyJob, done?: () => void) { this.transfers.copyInto(client, job, done); }
  resumeCopy(threadId: string, client: CloudroomClient) { this.transfers.resumeCopy(threadId, client); }

  // Children & parent links
  changeParent(threadId: string, parent: string | null, apply: () => Promise<void>) { return this.children.changeParent(threadId, parent, apply); }

  // Lifecycle (archive, restore, delete, side chat, harness switch, project move)
  archived(threadId: string) { this.lifecycle.archived(threadId); }
  archive(threadId: string) { this.lifecycle.archive(threadId); }
  runningInCloud(threadIds: string[], signal: AbortSignal) { return this.lifecycle.runningInCloud(threadIds, signal); }
  archiveInTurn(threadIds: string[]) { this.lifecycle.archiveInTurn(threadIds); }
  pauseProjectLoops(projectId: string) { return this.lifecycle.pauseProjectLoops(projectId); }
  remove(threadId: string) { this.lifecycle.remove(threadId); }
  restore(threadId: string, retry?: boolean) { return this.lifecycle.restore(threadId, retry); }
  restoredSince(threadId: string, at: number) { return this.rt.restoredSince(threadId, at); }
  sideChat(source: Thread, request: ForkThreadRequest) { return this.lifecycle.sideChat(source, request); }
  async switchHarness(thread: Thread, target: { providerId: string; model: string; reasoningLevel: ReasoningLevel | null; omitLastReply?: boolean }, prepare: (seed: boolean) => Promise<(tx: DbTransaction) => void>, onStep?: (step: string) => void) { if (target.providerId !== thread.providerId) refuseExperiment(thread); return this.lifecycle.switchHarness(thread, target, prepare, onStep); }
  async moveProject(thread: Thread, projectId: string, prepare: (seed: boolean) => Promise<(tx: DbTransaction) => void>) { refuseExperiment(thread); return this.lifecycle.moveProject(thread, projectId, prepare); }

  // Messaging, queue & controls
  create(request: CreateThreadRequest, awaitingCore?: boolean, fork?: { sourceThreadId: string; endSequence: number }) { return this.messaging.create(request, awaitingCore, fork); }
  macLimit(threadId: string, fresh = false) { return this.rt.macLimit(threadId, fresh); }
  threadStatus(threadId: string) { this.stream.refreshDisk(threadId); return this.messaging.threadStatus(threadId); }
  updateReasoningOverride(thread: Thread, reasoningLevel: ReasoningLevel | null) { return this.messaging.updateReasoningOverride(thread, reasoningLevel); }
  updateSpeed(thread: Thread, speed: ServiceTier) { return this.queueEngine.updateSpeed(thread, speed); }
  saveSpeed(thread: Thread, speed: ServiceTier, tx?: DbTransaction) { this.queueEngine.saveSpeed(thread, speed, tx); }
  changeModel(thread: Thread, model: string, reasoningLevel: ReasoningLevel | null, checkIdleSession?: () => void) { return this.messaging.changeModel(thread, model, reasoningLevel, checkIdleSession); }
  messageDelivery(threadId: string, rawId: string) { return this.messaging.messageDelivery(threadId, rawId); }
  send(thread: Thread, payload: SendMessageRequest, options?: { beforeEnqueue?: () => () => void }) { return this.messaging.send(thread, payload, options); }
  control(threadId: string, action: "stop" | "resume", offline?: boolean) { return this.messaging.control(threadId, action, offline); }
  queueMessage(thread: Thread, payload: CloudMessageRequest, options?: { beforeEnqueue?: () => () => void }) { return this.queueEngine.queueMessage(thread, payload, options); }
  queue(threadId: string, providerId?: string) { return this.queueEngine.queue(threadId, providerId); }
  listedQueue(threadId: string, providerId?: string) { return this.queueEngine.listed(threadId, providerId); }
  editQueued(thread: Thread, queuedMessageId: string, payload: { input: PromptInput[]; expectedUpdatedAt: number }) { return this.queueEngine.editQueued(thread, queuedMessageId, payload); }
  cancelQueued(thread: Thread, queuedMessageId: string) { return this.queueEngine.cancelQueued(thread, queuedMessageId); }
  reorderQueued(thread: Thread, request: { queuedMessageId: string; previousQueuedMessageId: string | null; nextQueuedMessageId: string | null }) { return this.queueEngine.reorderQueued(thread, request); }
  sendQueued(thread: Thread, queuedMessageId: string) { return this.queueEngine.sendQueued(thread, queuedMessageId); }
  compact(thread: Thread, then?: string) { return this.messaging.compact(thread, then); }
  clearContext(thread: Thread) { return this.messaging.clearContext(thread); }
  goal(thread: Thread, goal: { status?: "active" | "paused"; objective?: string; clear?: boolean }) { return this.messaging.goal(thread, goal); }
  editMessage(thread: Thread, payload: EditMessageRequest) { return this.messaging.editMessage(thread, payload); }
  retryStart(threadId: string) { return this.messaging.retryStart(threadId); }
  retryHermes(threadId: string) { return this.messaging.retryHermes(threadId); }

  // Delivery engine
  start() { this.delivery.start(); this.gpuApprovals.reopen(); }
  stop() { this.delivery.stop(); this.children.reports.clear(); }
}
