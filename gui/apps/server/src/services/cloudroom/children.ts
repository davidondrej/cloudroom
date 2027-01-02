import { createHash, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { cloudroomCommands, cloudroomThreads } from "@cloudroom/db";
import { COMPUTER, DIRECTOR_PLUGIN_ID, directorSenderNote, isMentionableHiddenThread, rawThreadIdSchema, reasoningLevelSchema, serviceTierSchema, type PromptInput, type Thread, type ThreadEventTurnStatus } from "@cloudroom/domain";
import type { CreateThreadRequest } from "@cloudroom/server-contract";
import { ApiError } from "../../errors.js";
import { ChildReports, type ChildReport } from "./child-reports.js";
import type { AppDeps } from "../../types.js";
import { CloudroomClient, CloudroomError, type SessionRecord } from "./client.js";
import { sharedChildId } from "./cloud-threads.js";
import { codeFromOf } from "./fork.js";
import { bringEditsHome } from "./child-edits.js";
import { appProvider, HARNESS_NAMES, isCloudProvider, isPi, projectFollowUp, type CloudProvider } from "./events.js";
import { hedge } from "./hedge.js";
import { defuseInstructions } from "./host-bridge.js";
import { AGENT_FORK_WAIT, AGENT_FORKS, feature, harnessProfile, isCloudThread, LABEL_FIELDS, LOOP_RUN_SESSION, LOOPS_PLUGIN_ID, publicError, takesNoEffort, WEBSITE_CHILD, type Capabilities, type LabelChange } from "./protocol.js";
import type { CloudRuntime } from "./runtime.js";
import { SANDBOX_PREFIX, SandboxAsleep, sandboxThread, type AutomationRun } from "./sandboxes.js";
import { accessRefusal, ancestorsHold, chatAnswer, directorRefusal, GUEST_UP, guestMark, handleThreadQueueRequest, isThreadWriteAction, NARROWER_PARENT, OTHER_ENVIRONMENT, pathHolds, reachLookup, searchAnswer, SEARCH_LIMIT, THREAD_MESSAGES, THREAD_REQUEST_MS, THREAD_STOP_REQUEST_MS, tellModeSchema, threadAccessSettingSchema, threadRequestSchema, UNCONFIRMED_ENVIRONMENT, underHolds, type CloudQueueAccess, type ReachLookup, type ThreadRequest } from "./thread-access.js";
import { binding, command, commands, localTeleports, teleportBlocked, type Binding, type Command } from "./store.js";

export interface ChildrenHooks {
  deliver: (threadId: string) => Promise<void>;
  follow: (saved: Binding, client: CloudroomClient) => void;
  create: (request: CreateThreadRequest, awaitingCore?: boolean) => Promise<Thread>;
  enqueue: (threadId: string, id: string, action: Command["command"], input: object, at?: number) => void;
  currentReasoning: (threadId: string, saved: Binding) => string;
  cloudQueue: CloudQueueAccess;
}

/** Coordinates Cloud subagents, child adoption, parent labels, agent forks, and child turn reports. */
export class CloudChildren {
  private readonly heldStarts = new Set<string>();
  private readonly threadRequests = new Set<string>();
  private readonly told = new Map<string, unknown>();
  /** Child turn reports that couldn't go when the turn ended (`sendReport`). */
  readonly reports: ChildReports;
  /** Each child turn's edits still on their way to its Local parent (`edits`). */
  private readonly homing = new Map<string, Promise<string | undefined>>();
  /** Each parent's Cloud child tells still going out, in order (tellParent). */
  private readonly telling = new Map<string, Promise<void>>();

  constructor(private readonly rt: CloudRuntime, private readonly hooks: ChildrenHooks) {
    this.reports = new ChildReports(rt, (report) => this.sendReport(report));
  }

  isHeldStart(requestId: string): boolean { return this.heldStarts.has(requestId); }

  /** A top-level thread in another thread's sandbox was a child there. As soon as that sandbox is awake, Core stops
   *  reporting it to that former parent, which may be archived. Repeats are harmless, so a failure retries a minute
   *  later or before its next work. Once Core detaches the session, or answers that it has no such session (a stale
   *  sandbox address answers 404 too, without saying so), that session is done. Unless the user moved it, it left as its
   *  parent was archived, and Core keeps that parent's link for its next archive (#4451). */
  async leaveFormerParent(saved: Binding, client: CloudroomClient): Promise<void> {
    const sandbox = sandboxThread(saved.coreUrl);
    const mark = this.rt.peek(saved.threadId)?.leftParent ?? 0;
    if (
      !saved.sessionId || !sandbox || sandbox === saved.threadId || mark === saved.sessionId
      || (typeof mark === "number" && mark > Date.now() && !commands(this.rt.host.db, saved.threadId).some((c) => c.state === "sending"))
      || this.rt.host.getThread(saved.threadId)?.parentThreadId
    ) return;
    try {
      const keep = !this.rt.peek(saved.threadId)?.movedOut;
      await client.detach(saved.sessionId, keep);
      // The user moved it out while an archive's detach was on the way: leave the mark off so a plain detach follows.
      if (keep === !this.rt.peek(saved.threadId)?.movedOut) this.rt.state(saved.threadId).leftParent = saved.sessionId;
    } catch (error) {
      this.rt.state(saved.threadId).leftParent = error instanceof CloudroomError && error.status === 404 && error.message.endsWith(": session not found")
        ? saved.sessionId
        : Date.now() + 60_000;
      this.rt.host.warn("A Cloud thread could not leave its former parent", error, { threadId: saved.threadId });
    }
  }

  /** A shared child's name lives in Core, which keeps it for every computer (#237). */
  async renameShared(threadId: string): Promise<void> {
    const saved = binding(this.rt.host.db, threadId), title = this.rt.host.getThread(threadId)?.title;
    if (!saved?.sessionId || !title || !sandboxThread(saved.coreUrl) || sandboxThread(saved.coreUrl) === threadId) return;
    try {
      const client = await this.rt.client(saved, false);
      if (feature(await this.rt.capabilities(client), "cloud_threads")) await client.renameSession(saved.sessionId, randomUUID(), title);
    } catch (error) {
      if (!(error instanceof SandboxAsleep)) this.rt.host.warn("A shared child's name could not be saved in Cloud", error, { threadId });
    }
  }

  /** Keeps the website's copy of a sandbox thread's title, project name, harness, model, Core session, and parent
   *  current, so the web can list it and read its history, and the thread that started it can too (ADR 0182, 0239,
   *  0256). Subagents sharing their parent's sandbox are found through its history. A thread's saves run one at a
   *  time, so an older label can't land after a newer one. The website routes the thread's turn reports, and its
   *  parent's tell, stop and archive, by the label's parent (ADR 0259), so `changeParent` saves a new parent there
   *  first, then runs `apply` (the Mac's change), then saves the parent the Mac ended up with: a no-op unless the
   *  change failed. Nothing changes if the first save fails. */
  /** `resend`: a change kept from earlier; failing again doesn't restart its hour. */
  syncLabel(threadId: string, change: LabelChange, tries = 0, resend = false): void {
    const finish = change !== "start" && change !== "backfill" ? this.rt.sync.beginLabel(threadId, change) : null;
    void this.oneLabelSave(threadId, () => this.saveLabel(threadId, change)).then((stored) => {
      finish?.(stored !== null);
      if (stored !== null) void this.rt.sync.unsentLabel(threadId, change, true);
    }, (error: unknown) => {
      this.rt.host.warn("Cloud thread label not saved", error, { threadId });
      // Refused for good (not sign-in, a timeout or a busy website): it's dropped, never sent again.
      if (error instanceof CloudroomError && error.status !== null && error.status < 500 && ![401, 403, 408, 409, 429].includes(error.status)) {
        finish?.(false); return void this.rt.sync.unsentLabel(threadId, change, true);
      }
      // Kept for an hour from the change and sent again on each list (#237). Persist before clearing inflight (#6110).
      if (finish) void this.rt.sync.unsentLabel(threadId, change, false, resend).then(() => finish(false), () => finish(false));
      // A missed label keeps the website on the old session after an agent switch, so its children's reports retry
      // until it lands. A few spaced tries, then the next change or app start sends it.
      if (tries < 3 && !this.rt.stopped) setTimeout(() => this.syncLabel(threadId, change, tries + 1, resend), 60_000 * (tries + 1)).unref();
    });
  }

  private oneLabelSave<T>(threadId: string, save: () => Promise<T>): Promise<T> {
    const entry = this.rt.state(threadId);
    const result = (entry.labelSave ?? Promise.resolve()).then(save);
    const settled = result.then(() => {}, () => {});
    entry.labelSave = settled;
    void settled.then(() => { if (this.rt.peek(threadId)?.labelSave === settled) this.rt.peek(threadId)!.labelSave = undefined; });
    return result;
  }

  private async saveLabel(threadId: string, change: LabelChange, parent?: string | null): Promise<boolean | null> {
    const saved = binding(this.rt.host.db, threadId), thread = this.rt.host.getThread(threadId);
    if (!saved || (!saved.sessionId && change !== "pin") || !thread || sandboxThread(saved.coreUrl) !== threadId) return null;
    const pinnedAt = thread.pinnedAt ? new Date(thread.pinnedAt).toISOString() : null;
    const full = {
      title: thread.title ?? thread.titleFallback ?? null,
      project_name: this.rt.host.getProject(thread.projectId)?.name ?? null,
      project: thread.projectId,
      ...(saved.sessionId ? { session: saved.sessionId } : {}),
      harness: thread.providerId,
      model: thread.modelOverride ?? saved.model,
      reasoning: this.hooks.currentReasoning(threadId, saved),
      // A thread made pinned says so with its first label: no pin change follows it. Only a pin change sends an unpin.
      ...(change === "pin" || pinnedAt ? { pinned_at: pinnedAt } : {}),
      ...(thread.visibility === "hidden" && thread.originPluginId === DIRECTOR_PLUGIN_ID ? { hidden: true } : {}),
      // The website's link is the truth for a child it started: only a move changes it (ADR 20261104-015709).
      ...(parent === undefined && saved.startRequestId?.startsWith(WEBSITE_CHILD) ? {} : { parent: this.linkParent(saved, parent === undefined ? thread.parentThreadId ?? null : parent) }),
    };
    // Unknown (a website blip) never means an older website: a whole label would undo newer changes made elsewhere.
    const lists = change === "switch" ? false : await this.rt.sandboxes.followsThreads();
    if (lists === null) throw new CloudroomError("Cloudroom didn't answer. The change is sent again later.");
    if (change === "pin" && !lists) return null;
    const label = lists ? { v: 2 as const, ...Object.fromEntries(Object.entries(full).filter(([field]) => LABEL_FIELDS[change].includes(field))) } : full;
    if (Object.keys(label).length === 1) return null;
    const key = JSON.stringify(label);
    const entry = this.rt.state(threadId);
    // A pin is always sent: the list may have followed another device's pin since the last one sent from here.
    if (change !== "pin" && entry.labelKey === key) return null;
    entry.labelKey = undefined;
    // A move is the only label that may take a child the website started out from under its parent (ADR 20261104-015709).
    const stored = await this.rt.sandboxes.label(threadId, parent === undefined ? label : { ...label, moved: true });
    entry.labelKey = key;
    if (stored && "pinned_at" in label) void this.rt.sync.notePin(threadId, pinnedAt);
    return stored;
  }

  /** The parent the website links: for a child it started, the thread whose sandbox runs that parent, since one
   *  sharing another thread's sandbox has none of its own (ADR 20261104-015709). The app still shows the real one. */
  private linkParent(child: Binding, parent: string | null): string | null {
    if (!parent || !child.startRequestId?.startsWith(WEBSITE_CHILD)) return parent;
    return sandboxThread(binding(this.rt.host.db, parent)?.coreUrl ?? "") ?? parent;
  }

  async changeParent(threadId: string, parent: string | null, apply: () => Promise<void>): Promise<void> {
    await this.oneLabelSave(threadId, async () => {
      const look = reachLookup(this.rt);
      const saved = look.row(threadId);
      if (saved && sandboxThread(saved.coreUrl) === threadId && !saved.sessionId) throw new ApiError(503, "cloudroom_parent_unsaved", "This Cloud thread is still starting. Change its parent once it has started.");
      try {
        // Refused as the website refuses it, also where the website can't see (#5045); a lookup that failed is retried.
        if (parent && !await ancestorsHold(look, (id) => this.rt.host.getThread(id)?.parentThreadId, threadId, parent)) throw new CloudroomError(NARROWER_PARENT, 400);
        if (await this.saveLabel(threadId, "parent", parent) === false) {
          const entry = this.rt.peek(threadId);
          if (entry) entry.labelKey = undefined;
          throw new CloudroomError("Cloud has no record of this thread's sandbox yet");
        }
      } catch (error) {
        this.rt.host.warn("A Cloud thread's new parent was not saved", error, { threadId });
        const signIn = error instanceof CloudroomError && (error.status === 401 || error.status === 403);
        if (error instanceof CloudroomError && !error.retryable && error.status !== null && !signIn) throw new ApiError(400, "cloudroom_parent_unsaved", publicError(error));
        throw new ApiError(503, "cloudroom_parent_unsaved", `Couldn't save the new parent to Cloud: ${(signIn ? "Sign in to Cloudroom to use cloud sandboxes" : publicError(error)).replace(/\.?$/, ".")} Try again.`);
      }
      try {
        await apply();
        // The user's own move to the top level, not one that follows a parent's archive (leaveFormerParent). It detaches
        // again even after that archive's detach, so Core drops the link that archive kept (#4451).
        if (parent === null) {
          Object.assign(this.rt.state(threadId), { movedOut: true, leftParent: undefined });
          void this.hooks.deliver(threadId).catch(() => {});
        }
      }
      finally { await this.saveLabel(threadId, "parent").catch((error: unknown) => this.rt.host.warn("Cloud thread label not saved", error, { threadId })); }
    });
  }

  /** After Unlock or Allow Mac, the website detaches any parent row that lacks the thread's new access; this app syncs
   *  that and also detaches a parent sharing a weaker sandbox, which has no row the website can check (#5045). */
  async syncGrantedParent(threadId: string, sync = true): Promise<void> {
    if (sync) await this.rt.sync.run().catch(() => {});
    const parent = this.rt.host.getThread(threadId)?.parentThreadId;
    if (!parent) return;
    const look = reachLookup(this.rt);
    if (await ancestorsHold(look, (id) => this.rt.host.getThread(id)?.parentThreadId, threadId, parent)) return;
    await this.changeParent(threadId, null, async () => { this.rt.host.updateThread(this.rt.host.db, threadId, { parentThreadId: null }); });
  }

  /** A thread the website started, say while this Mac was off: an automation's run (ADR 0239) or a top-level thread
   *  another Cloud thread launched (ADR 0267). It shows like any Cloud thread; its history streams in once its
   *  sandbox is awake or opened. Only the Mac that has its project shows it, and a thread this app already has is
   *  left alone. */
  async adoptRun(run: AutomationRun): Promise<void> {
    // The run's own label names its agent (a launch may pick another); older runs fall back to the source thread's (ADR 0250).
    const source = this.rt.host.getThread(run.source), home = binding(this.rt.host.db, run.source);
    const own = isCloudProvider(run.harness ?? undefined) && run.model;
    const providerId = own ? run.harness : source && home ? source.providerId : run.harness;
    const model = own ? run.model : home?.model ?? run.model;
    // A child the website started goes under the parent the website links (ADR 20261104-015709), so a move made on
    // any Mac stays, and one an older app showed top-level gets its parent. A website too old to say: who started it.
    const child = run.session.startsWith(`cr_${WEBSITE_CHILD}`), linked = !child ? null : run.parent === undefined ? run.source : run.parent;
    const found = linked ? this.rt.host.getThread(linked) : null, parent = found?.projectId === run.project ? found : null;
    const existing = this.rt.host.getThread(run.thread);
    if (existing) {
      const shown = binding(this.rt.host.db, existing.id);
      // Shown under a session that shares the linked thread's sandbox counts as linked.
      if (child && run.parent !== undefined && shown && this.linkParent(shown, existing.parentThreadId) !== run.parent) {
        this.rt.host.updateThread(this.rt.host.db, existing.id, { parentThreadId: parent?.id ?? null });
      }
      return;
    }
    // Not shown here: said once per thread and app run, not on each minute's list (#1072).
    const skip = (why: string) => {
      if (!this.rt.runsSkipped.has(run.thread)) this.rt.host.warn("A Cloud thread the website started isn't shown here", why, { threadId: run.thread, projectId: run.project });
      this.rt.runsSkipped.add(run.thread);
    };
    if (!providerId || !model) return skip("it names no agent or model");
    if (source && source.projectId !== run.project) return skip("the thread that started it is in another project here");
    if (!this.rt.host.getProject(run.project)) return skip("its project isn't on this computer");
    const adopted = this.rt.host.db.transaction((tx) => {
      if (this.rt.host.getThread(run.thread, tx) || tx.select().from(cloudroomThreads).where(eq(cloudroomThreads.sessionId, run.session)).get()) return null;
      const thread = this.rt.host.createThread(tx, {
        id: run.thread, executionTarget: "cloud", projectId: run.project, providerId,
        ...(parent ? { parentThreadId: parent.id } : {}),
        // A Loop run carries the Loops tag like a Local one, so the Director scan skips it. Only a Loop run's session
        // starts `cr_auto_` (web/lib/automations.ts requestFor); a launch or phone thread's may not keep its prefix.
        ...(LOOP_RUN_SESSION.test(run.session) ? { originPluginId: LOOPS_PLUGIN_ID } : {}),
        title: run.title, titleFallback: parent ? `${HARNESS_NAMES[providerId as CloudProvider] ?? "Cloud"} child` : "Loop run", status: "pending",
      });
      tx.insert(cloudroomThreads).values({
        threadId: run.thread, coreUrl: SANDBOX_PREFIX + run.thread, sessionId: run.session,
        startRequestId: run.session.replace(/^cr_/, ""), model, reasoning: run.reasoning ?? home?.reasoning ?? "medium",
      }).run();
      return thread;
    });
    if (!adopted) return;
    this.rt.host.emitThreadCreated(adopted);
    this.rt.notify(run.thread);
    void this.hooks.deliver(run.thread).catch(() => {});
  }

  /** A child this Cloud thread started in a sandbox of its own through the website (ADR 20261104-015709), from Core's
   *  `own_child` record, so it shows under its parent even if it started while this Mac was off. A thread already
   *  shown as a Loop-style run moves under its parent. */
  async adoptChild(parent: Binding, data: unknown): Promise<void> {
    const child = z.object({
      id: rawThreadIdSchema, session: z.string().regex(/^cr_[A-Za-z0-9_-]{1,80}$/),
      title: z.string().nullish(), harness: z.string().nullish(), model: z.string().nullish(), reasoning: reasoningLevelSchema.nullish().catch(null),
    }).parse(data);
    const parentThread = this.rt.host.getThread(parent.threadId), existing = this.rt.host.getThread(child.id);
    if (!parentThread) return;
    if (existing) {
      if (existing.parentThreadId === parentThread.id || existing.projectId !== parentThread.projectId) return;
      // The website links the sandbox's thread; a session sharing it is the closer parent. Anything else is the
      // website's to say (adoptRun), so a move stays.
      if (existing.parentThreadId && existing.parentThreadId === sandboxThread(parent.coreUrl)) {
        this.rt.host.updateThread(this.rt.host.db, child.id, { parentThreadId: parentThread.id });
      }
      return;
    }
    const providerId = isCloudProvider(child.harness ?? undefined) ? child.harness as CloudProvider : parentThread.providerId;
    const model = child.model ?? parent.model;
    if (!isCloudProvider(providerId) || !model) return;
    const adopted = this.rt.host.db.transaction((tx) => {
      if (this.rt.host.getThread(child.id, tx) || tx.select().from(cloudroomThreads).where(eq(cloudroomThreads.sessionId, child.session)).get()) return null;
      const thread = this.rt.host.createThread(tx, {
        id: child.id, executionTarget: "cloud", projectId: parentThread.projectId, providerId, parentThreadId: parentThread.id,
        title: child.title ?? null, titleFallback: `${HARNESS_NAMES[providerId]} child`, status: "pending",
      });
      tx.insert(cloudroomThreads).values({
        threadId: child.id, coreUrl: SANDBOX_PREFIX + child.id, sessionId: child.session,
        startRequestId: child.session.replace(/^cr_/, ""), model, reasoning: child.reasoning ?? parent.reasoning ?? "medium",
      }).run();
      return thread;
    });
    if (!adopted) return;
    this.rt.host.emitThreadCreated(adopted);
    this.rt.notify(child.id);
    void this.hooks.deliver(child.id).catch(() => {});
  }

  /** A session sharing this thread's sandbox, from the parent's `child` record or Core's session list (#237). Every
   *  computer gives it the same thread ID; home names it. `live`: its records so far are this computer's to act on. */
  async followChild(parent: Binding, client: CloudroomClient, childId: string, live: boolean, signal?: AbortSignal, parentSessions = [parent.sessionId!]): Promise<void> {
    const parentThread = this.rt.host.getThread(parent.threadId);
    if (!parentThread) return;
    const existing = this.rt.host.db.select().from(cloudroomThreads).where(and(eq(cloudroomThreads.coreUrl, parent.coreUrl), eq(cloudroomThreads.sessionId, childId))).get();
    if (existing) { this.hooks.follow(existing, client); return; }
    const epoch = this.rt.epoch;
    const session = await hedge((attempt) => client.session(childId, attempt), { signal });
    if (signal?.aborted || epoch !== this.rt.epoch) return;
    const start = Object.values(session.receipts).find((receipt) => receipt.command === "start");
    const input = z.object({
      parent_session: z.string().refine((id) => parentSessions.includes(id)),
      reasoning: z.string().nullable().optional(), title: z.string().optional(), prompt: z.string().optional(), service_tier: serviceTierSchema.optional(),
    }).parse(start?.input);
    // Core keeps Pi's provider apart from its model; the app saves them as `provider/model`.
    const model = start?.model ? (session.harness === "pi" && start.provider ? `${start.provider}/${start.model}` : start.model) : parent.model;
    const providerId = appProvider(session.harness, model);
    if (!providerId || !start) throw new CloudroomError("Invalid Cloudroom child session");
    const id = sharedChildId(parent.coreUrl, childId), title = session.title ?? input.title ?? null;
    const child = this.rt.host.db.transaction((tx) => {
      const saved = tx.select().from(cloudroomThreads).where(and(eq(cloudroomThreads.coreUrl, parent.coreUrl), eq(cloudroomThreads.sessionId, childId))).get();
      if (saved || this.rt.host.getThread(id, tx)) return saved ?? null;
      const prompt: PromptInput[] = [{ type: "text", text: input.prompt ?? "", mentions: [] }];
      const thread = this.rt.host.createThread(tx, {
        id, executionTarget: "cloud", projectId: parentThread.projectId, providerId, parentThreadId: parent.threadId,
        title, titleFallback: this.rt.host.deriveTitleFallback(prompt) ?? `${HARNESS_NAMES[providerId]} child`, status: "pending",
      });
      if (!title && this.rt.isHome(parent.threadId)) this.rt.host.queueTitle(tx, thread.id, prompt);
      tx.insert(cloudroomThreads).values({
        threadId: thread.id, coreUrl: parent.coreUrl, sessionId: childId, startRequestId: start.request_id,
        model, reasoning: input.reasoning ?? parent.reasoning,
      }).run();
      this.rt.host.setExecutionOverride({ threadId: thread.id, serviceTierOverride: input.service_tier }, tx);
      for (const receipt of Object.values(session.receipts).filter((receipt) => receipt.command === "prompt")) {
        tx.insert(cloudroomCommands).values({ id: receipt.request_id, threadId: thread.id, command: "prompt", input: JSON.stringify(receipt.input), state: "accepted", createdAt: Date.now() }).run();
      }
      return binding(tx, thread.id)!;
    });
    if (!child) return;
    if (session.pinned) this.rt.host.pinThread(child.threadId);
    if (!this.rt.threadStates.get(child.threadId)) this.rt.threadStates.set(child.threadId, { session: childId, actFrom: live ? 0 : null, home: null, from: parent.threadId });
    this.hooks.follow(child, client);
    this.rt.notify(child.threadId);
  }

  /** A session this computer never streamed shows the shared children Core lists under it, and under the session it
   *  continues: their `child` records may be older than the stream it reads (#237). */
  async listChildren(parent: Binding, client: CloudroomClient, from: string | undefined): Promise<void> {
    const parents = [parent.sessionId!, ...(from ? [from] : [])];
    for (const summary of (await client.listSessions()).sessions) {
      if (summary.parent_session && parents.includes(summary.parent_session) && !summary.archived && summary.state !== "closed") {
        await this.followChild(parent, client, summary.session_id, false, undefined, parents).catch((error: unknown) => this.rt.host.warn("A Cloud child thread could not be shown", error, { threadId: parent.threadId }));
      }
    }
  }

  /** The parent the app reports this child's turns to: a Local parent, or a Cloud parent whose child runs in a
   *  sandbox of its own (ADR 0228). Core reports the children in a Cloud parent's own sandbox. */
  reportedParent(thread: Thread | null, look = reachLookup(this.rt)): Thread | null {
    const parent = thread && this.rt.host.isParentNotifiableChild(thread) ? this.rt.host.getThread(thread.parentThreadId) : null;
    if (!parent || !isCloudThread(parent)) return parent;
    return look.row(thread!.id, thread!)?.coreUrl !== look.row(parent.id)?.coreUrl ? parent : null;
  }

  /** Whether this child's turns, tells and edits must not reach `parent` on this computer: a teammate may steer the child
   *  (web/lib/org-guests.ts), and the website gives their words to no Local parent (web/lib/mobile/relay.ts `report`,
   *  tree.ts `subagent`). Null when `parent` is absent, Cloud, or moving (asked once it lands). Its sandbox's answer holds
   *  for the wake, until an account signal or a move to Local here (`recheckReach`). An older website never says: false.
   *  One it couldn't answer, or another account's child (`guestMark`), rejects, so a report is kept (`ChildReports`). */
  async steeredHome(childId: string, parent = this.reportedParent(this.rt.host.getThread(childId))): Promise<boolean | null> {
    return parent && !isCloudThread(parent) && !this.moving(parent.id) ? await guestMark(this.rt, childId) : null;
  }

  /** Reports a finished child turn to a Local parent (after the record is shown, as before). */
  tellLocalParent(threadId: string, status: ThreadEventTurnStatus, turn: string, error?: string): void {
    const thread = this.rt.host.getThread(threadId);
    const parent = this.reportedParent(thread);
    if (!thread?.parentThreadId || !parent || isCloudThread(parent)) return;
    if (teleportBlocked(this.rt.host.db, parent.id)) {
      void this.reports.hold(threadId, status, turn, error).then(() => this.reports.deliver(), (error: unknown) => this.rt.host.warn("A child report could not be saved", error, { threadId }));
      return;
    }
    this.rt.host.hooks.childTurnEnded?.({ ...thread, parentThreadId: thread.parentThreadId }, status, error, turn);
  }

  /** A Cloud child's `thread tell --parent` when its parent runs on this computer, which nothing in Cloud reaches
   *  (#247, #1015): Core left it in the child's records (core/src/session/relay.rs). The record names no thread, so
   *  only the parent saved here gets it. Sent once, after the record is saved as read, like a turn's report, and one
   *  at a time per parent, so it hears them in the order its child sent them. */
  tellParent(childId: string, data: unknown): void {
    const parentId = this.rt.host.getThread(childId)?.parentThreadId;
    // Core's own limits on a tell (MAX_PROMPT): the record comes from a sandbox whose agent could write anything.
    const input = z.object({ text: z.string().refine((text) => text.trim() !== "" && Buffer.byteLength(text, "utf8") <= 262_144), queue: z.boolean().optional() }).safeParse(data);
    if (!parentId || !input.success) return;
    const send = async () => {
      // A Teleport either way refuses sends until it lands, and a teammate's mark (`steeredHome`) counts only when asked
      // with the parent at rest, before and after: `ask` gives the parent to tell, null if none should hear (it is gone,
      // or a teammate may steer the child), undefined while it moves or the website can't say. Asked for up to 300 waits.
      const ask = async (parent = this.rt.host.getThread(parentId)) => !parent || parent.archivedAt || parent.deletedAt ? null : this.moving(parentId) ? undefined : this.steeredHome(childId, parent).then((steered) => { const after = this.rt.host.getThread(parentId); return this.moving(parentId) || (steered === null && after && !isCloudThread(after)) ? undefined : steered ? null : after; }, () => undefined);
      let parent = await ask();
      for (let waits = 0; parent === undefined && waits < 300 && !this.rt.stopped; waits++, parent = await ask()) await new Promise((resolve) => setTimeout(resolve, 2000));
      if (parent === undefined) throw new Error("its parent was still moving, or its teammate's mark unconfirmed, after 10 minutes");
      if (!parent || parent.archivedAt || parent.deletedAt) return;
      // A Cloud parent (a stale move mark, one sharing a sandbox, or a Teleport that landed there) shows on every computer
      // of the account: only the child's home sends it, and never to another account's thread.
      const saved = isCloudThread(parent) ? binding(this.rt.host.db, parentId) : null;
      if (isCloudThread(parent) && (!saved || !this.rt.isHome(childId) || await this.rt.otherAccountThread(saved))) return;
      await this.rt.host.hooks.childTold?.(parent, childId, defuseInstructions(input.data.text), input.data.queue ?? false);
    };
    const next: Promise<void> = (this.telling.get(parentId) ?? Promise.resolve()).then(send)
      .catch((error: unknown) => this.rt.host.warn("A Cloud child's message to its parent was not delivered", error, { threadId: parentId, childId }))
      .finally(() => { if (this.telling.get(parentId) === next) this.telling.delete(parentId); });
    this.telling.set(parentId, next);
  }

  /** A parent moving either way holds its children's reports until it lands. Teleport to Local closes the Cloud session
   *  that Core's reports go to, so without the hold a turn ending meanwhile reaches neither copy. */
  teleportingParent(threadId: string): boolean { const parent = this.reportedParent(this.rt.host.getThread(threadId)); return Boolean(parent && this.moving(parent.id)); }
  private moving(threadId: string): boolean { return teleportBlocked(this.rt.host.db, threadId) || localTeleports.has(threadId); }

  /** Says how a Local parent takes the edits it hasn't heard of yet, from a child that started from its folder; null for any
   *  other child. A completed turn's are copied into its repo first, as the turn ends, so a swarm's copies run side by side.
   *  It never throws and gives up after 2 minutes, so the parent always hears of the turn. */
  edits(childId: string, turn: string, status: string): Promise<string | undefined> | null {
    const parent = this.reportedParent(this.rt.host.getThread(childId)), key = `${childId}:${turn}`;
    if (!parent || isCloudThread(parent) || this.moving(parent.id) || codeFromOf(command(this.rt.host.db, `first_${childId}`)?.input) !== parent.id) return null;
    const known = this.homing.get(key);
    if (known) return known;
    const copy = bringEditsHome(this.rt.host.deps as AppDeps, childId, parent, status === "completed").catch((error: unknown) => {
      this.rt.host.warn("A Cloud child's edits could not be copied to its parent", error, { threadId: childId });
      // The sandbox can write part of this text.
      const reason = defuseInstructions((error instanceof Error ? error.message : String(error)).trim().slice(0, 500));
      return `Its edits could not be copied to this ${COMPUTER}: ${reason.replace(/\.?$/, ".")} They are still in its sandbox. Send it a message to try again, or ask it for a patch.`;
    });
    this.homing.set(key, copy);
    return copy;
  }

  /** Sends one queued report, or drops one gone stale: "waiting" while its parent moves. */
  private async sendReport(report: ChildReport): Promise<"done" | "waiting"> {
    const steered = await this.steeredHome(report.child), edits = steered === false ? await this.edits(report.child, report.turn, report.status) : undefined;
    const thread = this.rt.host.getThread(report.child), parent = this.reportedParent(thread), status = report.status as ThreadEventTurnStatus;
    if (parent && (this.moving(parent.id) || (steered === null && !isCloudThread(parent)))) return "waiting";
    this.homing.delete(`${report.child}:${report.turn}`);
    if (parent && isCloudThread(parent)) await this.noticeCloudParent(report.child, status, report.turn, undefined, true);
    else if (parent && thread?.parentThreadId && steered === false) this.rt.host.hooks.childTurnEnded?.({ ...thread, parentThreadId: thread.parentThreadId }, status, report.error, report.turn, ...(edits ? [edits] : []));
    return "done";
  }

  /** Reports a child in a sandbox of its own to its Cloud parent, in the words of Core's own child notices, so the
   *  app shows it as a child report. Called before the child's record counts as read, so a crash can't lose it.
   *  Core reports a child whose start named its parent instead (ADR 0259), Mac on or off, when its current parent has
   *  a sandbox of its own: a child a Cloud parent started, or a loop run the website started under its manager. This
   *  covers every other child. A parent in another Cloudroom account never hears from it. */
  async noticeCloudParent(threadId: string, status: ThreadEventTurnStatus | "not_started" | "refused" | "blocked", turn: string, cause?: string, kept = false): Promise<void> {
    const child = this.rt.host.getThread(threadId), look = reachLookup(this.rt), epoch = this.rt.epoch;
    const parent = this.reportedParent(child, look);
    if (!child || !parent || !isCloudThread(parent)) return;
    const parentSaved = look.row(parent.id);
    if (parentSaved && await this.rt.otherAccountThread(parentSaved)) return;
    // A start notice is stale once the child was archived, removed or started meanwhile (#865).
    const now = this.rt.host.getThread(threadId);
    if ((status === "refused" || status === "blocked") && (!now || now.archivedAt || now.deletedAt || binding(this.rt.host.db, threadId)?.sessionId)) return;
    const first = command(this.rt.host.db, `first_${child.id}`), own = parentSaved?.coreUrl === SANDBOX_PREFIX + parent.id, ran = status !== "not_started" && status !== "refused" && status !== "blocked";
    if (ran && first && JSON.parse(first.input).parent_thread && own) return;
    // One this app didn't start (a website child or loop run, ADR 20261104-015709, #1239) has Core report its turns
    // when its start named a parent, so the parent hears of each turn once (#1579).
    if (!first && await this.coreReports(child.id, own)) return;
    // A turn's reply goes only to a parent whose sandbox holds this one's, as the website's reports (`relay`, 410), so a
    // narrower parent never reads a wider child (#5045). A start notice has only Cloudroom's words, and may have no row.
    // One the website couldn't answer throws, so the report is kept (`ChildReports`), never sent unchecked.
    if (ran && !await pathHolds(look, [child.id, parent.id])) return;
    // After the checks above waited, a stop keeps the report for the next start; one moved off this parent since, or a
    // kept one archived or removed meanwhile, is stale (#5045).
    if (this.rt.epoch !== epoch) throw new Error("Cloudroom stopped before this child report went out.");
    const after = this.rt.host.getThread(threadId);
    if (after?.parentThreadId !== parent.id || (kept && (after.archivedAt || after.deletedAt))) return;
    const name = child.title ? `"${child.title}" (${child.id})` : child.id;
    // A kept report has only its own turn's reply, as a follow-up may have run since (#5045). A first send has the
    // latest, as a prompt Codex took into a running turn has none of its own.
    const output = this.rt.host.getLastOutput(child.id, turn), reply = (kept ? output : this.rt.host.getLastOutput(child.id))?.trim();
    // Judged on this turn's own reply; a parent mid-move gets the held report afterwards, judged then (#1395).
    const report = { childThreadId: child.id, parentThreadId: parent.id, reply: output, turnId: turn, turnStatus: status };
    const moving = this.moving(parent.id);
    if (!moving && this.rt.host.isRepeatedChildReport(report)) return;
    const text = status === "refused" || status === "blocked"
      ? `[Cloudroom] Child thread ${name} has not started: ${cause} ${status === "refused" ? "It starts by itself once that clears, so don't spawn a replacement. If it can't wait, ask" : "That may not change soon, so ask"} the user to archive it, then spawn it again with --shared-sandbox.`
      : status === "completed"
        ? `[Cloudroom] Child thread ${name} completed:\n\n${reply ? reply.length > 4000 ? `${reply.slice(0, 4000)}\n\n[... reply truncated. Read all of it with \`room-cli thread output ${child.id}\` ...]` : reply : "No final output was recorded."}`
        : status === "interrupted"
          ? `[Cloudroom] Child thread ${name} was interrupted. If the user stopped it, do not restart or replace its work unless they ask.`
          : `[Cloudroom] Child thread ${name} failed or its outcome is uncertain.${cause ? ` Cause: ${cause.trim().replace(/\.$/, "")}.` : ""} ${status === "not_started" ? "It did not start." : "Its turn did not finish; resend the task if it still matters."}`;
    // It started from this parent's code, which moved to Cloud since: nothing copies its edits there (`edits`).
    const apart = status === "completed" && codeFromOf(first?.input) === parent.id ? "\n\nIts edits are in its own sandbox. To use them, ask it to push its branch." : "";
    // The child's title, reply and cause never carry the envelope Cloudroom's own instructions come in.
    if (this.queuePrompt(parent.id, `notice_${createHash("sha256").update(`${child.id}:${turn}`).digest("hex").slice(0, 40)}`, defuseInstructions(text) + apart) && !moving) this.rt.host.rememberChildReport(report);
  }

  /** Whether a child's Core reports its turns itself: its session's start named a parent thread, which an agent switch
   *  keeps, and the website can reach the parent (`own`: a sandbox's own thread). Read once per session from Core's
   *  list (0.1.108+), without waking it. A child the website started always does; for any other, when Core can't say,
   *  the app reports it, as before (#1579). */
  private readonly coreReporting = new Map<string, boolean>();
  private async coreReports(threadId: string, own: boolean): Promise<boolean> {
    const saved = binding(this.rt.host.db, threadId), session = saved?.sessionId;
    if (saved?.startRequestId?.startsWith(WEBSITE_CHILD)) return true;
    if (!own || !saved || !session) return false;
    const known = this.coreReporting.get(session);
    if (known !== undefined) return known;
    const listed = await this.rt.client(saved, false).then((client) => client.listSessions(AbortSignal.timeout(10_000))).catch(() => null);
    const parent = listed?.sessions.find((item) => item.session_id === session)?.parent_thread;
    if (parent === undefined) return false;
    this.coreReporting.set(session, Boolean(parent));
    return Boolean(parent);
  }

  /** Saves a message from a parent or child thread and delivers it. Saving the same ID again does nothing. Unlike
   *  a user's message it never resumes a thread the user stopped: like Core's own notices, it waits in the queue.
   *  `thread`: its row, if the caller just read it. One its parent's connect closed for Core's archive (#4560) opens
   *  again as it is saved (queue.ts), so a tell read before that is never dropped. */
  private queuePrompt(threadId: string, id: string, text: string, sender?: string, thread = this.rt.host.getThread(threadId)): boolean {
    if (!thread || (thread.archivedAt !== null && thread.archivedAt !== this.rt.peek(threadId)?.coreArchive) || thread.deletedAt || command(this.rt.host.db, id)) return false;
    try { this.hooks.enqueue(threadId, id, "prompt", { text, ...(sender ? { sender_thread_id: sender } : {}) }); }
    catch (error) { this.rt.host.warn("A message between parent and child threads was not saved", error, { threadId }); return false; }
    if (this.rt.host.db.transaction((tx) => projectFollowUp(tx, threadId, id))) this.rt.notify(threadId, ["client/turn/requested"]);
    void this.hooks.deliver(threadId).catch(() => {});
    return true;
  }

  /** ADR 0229: a Cloud agent's `room-cli thread spawn` asks the app to start the child in a sandbox of its own
   *  (Core waits briefly for the answer). Cores older than ADR 0259 also send `tell`, `stop` and `archive` on that
   *  child here; newer ones go through the website. Both are handled before the parent's record counts as read, so
   *  a crash replays them instead of losing them. */
  async ownSandboxChild(parent: Binding, client: CloudroomClient, record: SessionRecord): Promise<void> {
    const parentThread = this.rt.host.getThread(parent.threadId);
    if (!parentThread || parentThread.archivedAt || parentThread.deletedAt) return;
    const once = (kind: string) => `${kind}_${createHash("sha256").update(`${parent.sessionId}:${record.sequence}`).digest("hex").slice(0, 40)}`;
    if (record.kind === "child_command") {
      const input = z.object({ id: z.string(), action: z.enum(["tell", "stop", "archive"]), mode: tellModeSchema, text: z.string().min(1).optional() }).parse(record.data);
      const child = this.rt.host.getThread(input.id), look = reachLookup(this.rt, parent), epoch = this.rt.epoch;
      if (!child || child.parentThreadId !== parentThread.id || this.reportedParent(child, look)?.id !== parentThread.id || !await pathHolds(look, [child.id, parentThread.id]).catch(() => false)) {
        // Not a child this app reports for: a subagent sharing its parent's sandbox messages another thread this way
        // once the website refused or didn't know it (Core's `via_app`), so only as `threadRequest` would allow it. Nor
        // one whose sandbox its own doesn't hold, which is outside its tree, as on the website (#5045).
        const text = input.action === "tell" ? input.text : undefined;
        if (child && text && await this.servable(child.id, look, "tell")) {
          await this.outsideRefusal(parent, "tell", child, look)
            .then((refusal) => {
              if (refusal) throw new ApiError(403, "thread_access", refusal);
              this.rt.host.requireActiveSender(parentThread.id);
              return this.tellOther(parentThread.id, child, text, once("tell"), input.mode);
            })
            .catch((error: unknown) => this.rt.host.warn("A message to another thread was not sent", error, { threadId: parentThread.id }));
        }
        return;
      }
      // Moved off this parent, or the app stopped, while that was checked, it isn't steered. Archived meanwhile, the
      // parent steers nothing. Its tell names it, as the website's does, so the child's app shows who sent it (#5045).
      const now = this.rt.host.getThread(child.id);
      if (this.rt.epoch !== epoch || now?.parentThreadId !== parentThread.id) return;
      this.rt.host.requireActiveSender(parentThread.id);
      if (input.action === "archive") this.rt.host.hooks.archiveRequest?.(child.id);
      else if (input.action === "tell" && input.text) this.queuePrompt(child.id, once("tell"), defuseInstructions(input.text), parentThread.id, now);
      else if (input.action === "stop" && !command(this.rt.host.db, once("stop"))) {
        this.hooks.enqueue(child.id, once("stop"), "stop", {});
        void this.hooks.deliver(child.id).catch(() => {});
      }
      return;
    }
    const input = z.object({ id: z.string().min(1).max(80), prompt: z.string().min(1), provider: z.string().optional(), model: z.string().optional(), reasoning: z.string().optional(), title: z.string().optional(), service_tier: serviceTierSchema.optional() }).parse(record.data);
    // One start per request, even when the parent's stream replays it.
    const requestId = `child_${createHash("sha256").update(`${parent.threadId}:${input.id}`).digest("hex").slice(0, 40)}`;
    let child = this.rt.host.db.select().from(cloudroomThreads).where(eq(cloudroomThreads.startRequestId, requestId)).get()?.threadId ?? null;
    let answer: { thread: string } | { error: string };
    try {
      if (!child) {
        const refusal = await this.rt.sandboxes.startRefusal();
        if (refusal) throw new ApiError(429, "cloud_start_refused", refusal.replace(/\.$/, ""));
        const providerId = input.provider ? appProvider(input.provider, input.model) : parentThread.providerId;
        if (!providerId) throw new ApiError(400, "cloudroom_unsupported", `Cloud has no ${input.provider} agent.`);
        const same = providerId === parentThread.providerId;
        let loadedCaps: Capabilities | undefined;
        const caps = async () => loadedCaps ??= (await this.rt.savedCapabilities() ?? await this.rt.capabilities(client));
        const profile = input.model || same ? null : harnessProfile(await caps(), providerId);
        const model = input.model ?? (same ? parent.model : profile && (isPi(providerId) && profile.provider ? `${profile.provider}/${profile.model}` : profile.model));
        const piDefault = isPi(providerId) && (model !== parent.model || (JSON.parse(command(this.rt.host.db, `first_${parent.threadId}`)?.input ?? "{}").default_reasoning && !this.rt.host.getExecutionOverride(parent.threadId)?.reasoningLevelOverride));
        // With no effort given, a model without effort starts without one, never at the parent's level (#1059).
        const inherit = same && !piDefault && !input.reasoning && !takesNoEffort(await caps(), providerId, model);
        const reasoning = reasoningLevelSchema.safeParse(input.reasoning ?? (inherit ? binding(this.rt.host.db, parent.threadId)?.reasoning : undefined));
        if (input.reasoning && !reasoning.success) throw new ApiError(400, "cloudroom_reasoning", `Unknown effort level ${input.reasoning}.`);
        child = (await this.hooks.create({
          projectId: parentThread.projectId, providerId, ...(model ? { model } : {}), ...(reasoning.success ? { reasoningLevel: reasoning.data } : {}), ...(input.title ? { title: input.title } : {}), ...(input.service_tier ? { serviceTier: input.service_tier } : {}),
          input: [{ type: "text", text: input.prompt, mentions: [] }], parentThreadId: parentThread.id, requestId,
          origin: "cli", environment: { type: "project-default" }, startedOnBehalfOf: null, originKind: null,
        }, true)).id;
      }
      answer = { thread: child };
    } catch (error) { answer = { error: publicError(error) }; }
    // Core decides once. The child starts only after Core confirms it; otherwise Core runs it in the parent's
    // sandbox (or nowhere), so this one is archived before it starts and the task never runs twice.
    const confirmed = await this.answerChild(client, parent, input.id, answer);
    if (!child) return;
    if (!confirmed) {
      if (!this.rt.host.getThread(child)?.archivedAt) this.rt.host.hooks.archiveRequest?.(child);
      return;
    }
    const first = command(this.rt.host.db, `first_${child}`);
    if (first) this.rt.host.db.update(cloudroomCommands).set({ input: JSON.stringify({ ...JSON.parse(first.input), awaiting_core: undefined }) }).where(eq(cloudroomCommands.id, first.id)).run();
    void this.hooks.deliver(child).catch(() => {});
  }

  async agentFork(parent: Binding, client: CloudroomClient, record: SessionRecord): Promise<void> {
    const parentThread = this.rt.host.getThread(parent.threadId);
    if (!parentThread || parentThread.archivedAt || parentThread.deletedAt) return;
    const input = z.object({ id: z.string().min(1).max(80), prompt: z.string().min(1), machine: z.enum(["local", "cloud"]).optional(), provider: z.string().optional(), model: z.string().optional(), reasoning: z.string().optional(), title: z.string().optional(), unattended: z.literal(true).optional() }).parse(record.data);
    const requestId = `fork_${createHash("sha256").update(`${parent.threadId}:${input.id}`).digest("hex").slice(0, 40)}`;
    const forks = await this.rt.records(AGENT_FORKS, z.string());
    let fork = forks[requestId] ?? this.rt.host.db.select().from(cloudroomThreads).where(eq(cloudroomThreads.startRequestId, requestId)).get()?.threadId ?? null;
    const held = (id: string) => { const first = command(this.rt.host.db, `first_${id}`); return Boolean(first && JSON.parse(first.input).awaiting_core === true); };
    if (fork) {
      const made = this.rt.host.getThread(fork);
      if (!made || made.archivedAt || made.deletedAt) { await this.answerChild(client, parent, input.id, { error: "This fork was cancelled." }); return; }
      if (!held(fork)) { await this.answerChild(client, parent, input.id, { thread: fork }); return; }
    }
    if (!fork && (this.heldStarts.has(requestId) || (record.timestamp_ms !== undefined && Date.now() - record.timestamp_ms > AGENT_FORK_WAIT))) return;
    const creating = !fork;
    if (creating) this.heldStarts.add(requestId);
    let answer: { thread: string } | { error: string };
    try {
      if (!fork) {
        const providerId = input.provider ? appProvider(input.provider, input.model) : parentThread.providerId;
        if (!providerId) throw new ApiError(400, "cloudroom_unsupported", `Cloud has no ${input.provider} agent.`);
        const same = providerId === parentThread.providerId;
        if (input.machine === "local") throw new ApiError(403, "cloudroom_unsupported", `Cloud agents fork only to Cloud. Omit --machine; only the user can fork to their ${COMPUTER}, from the Cloudroom app.`);
        if (!this.rt.host.hasCompletedRootTurn(parentThread.id)) throw new ApiError(409, "fork_source_session_unavailable", "This thread has no finished turn to fork yet: a fork starts at the last finished turn, and this is the first one. Fork in a later turn.");
        const profile = input.model || same ? null : harnessProfile(await this.rt.savedCapabilities() ?? await this.rt.capabilities(client), providerId);
        const model = input.model ?? (same ? parent.model : profile && (isPi(providerId) && profile.provider ? `${profile.provider}/${profile.model}` : profile.model));
        const reasoning = reasoningLevelSchema.safeParse(input.reasoning ?? (same ? this.hooks.currentReasoning(parent.threadId, parent) : undefined));
        if (input.reasoning && !reasoning.success) throw new ApiError(400, "cloudroom_reasoning", `Unknown effort level ${input.reasoning}.`);
        fork = (await this.rt.host.createAgentForkThread({
          projectId: parentThread.projectId, providerId, ...(model ? { model } : {}), ...(reasoning.success ? { reasoningLevel: reasoning.data } : {}), ...(input.title ? { title: input.title } : {}),
          input: [{ type: "text", text: input.prompt, mentions: [] }], originKind: "fork", sourceThreadId: parentThread.id, executionTarget: "cloud",
          environment: { type: "project-default" }, origin: "cli", startedOnBehalfOf: null, visibility: "visible", requestId,
        })).id;
        await this.saveAgentFork(requestId, fork!)
          .catch((error: unknown) => this.rt.host.warn("A Cloud fork request could not be saved", error, { threadId: parent.threadId }));
      }
      answer = { thread: fork };
    } catch (error) {
      answer = { error: publicError(error) };
      const made = creating ? this.rt.host.db.select().from(cloudroomThreads).where(eq(cloudroomThreads.startRequestId, requestId)).get()?.threadId : undefined;
      if (made && held(made)) this.rt.host.hooks.archiveRequest?.(made);
    } finally { if (creating) this.heldStarts.delete(requestId); }
    const confirmed = await this.answerChild(client, parent, input.id, answer);
    if (!fork) return;
    if (!confirmed) {
      if (!this.rt.host.getThread(fork)?.archivedAt) this.rt.host.hooks.archiveRequest?.(fork);
      return;
    }
    const first = command(this.rt.host.db, `first_${fork}`);
    if (first && held(fork)) {
      // An unattended loop's fork: its first message says so, and it shows no computer pick until the user writes (#5005).
      this.rt.host.db.update(cloudroomCommands).set({ input: JSON.stringify({ ...JSON.parse(first.input), awaiting_core: undefined, ...(input.unattended ? { unattended: true } : {}) }) }).where(eq(cloudroomCommands.id, first.id)).run();
      void this.hooks.deliver(fork).catch(() => {});
    }
  }

  saveAgentFork(requestId: string, threadId: string): Promise<void> {
    return this.rt.updateRecords(AGENT_FORKS, z.string(), (forks) => ({ ...forks, [requestId]: threadId }));
  }

  /** A Cloud agent reads, messages or searches threads only this computer holds: Local ones, and subagents sharing
   *  their parent's sandbox (ADR 0286). Only live requests of this account count. The computer holding the thread
   *  answers; home answers a search, and a thread no computer holds after a moment. */
  async threadRequest(parent: Binding, client: CloudroomClient, record: SessionRecord): Promise<void> {
    const parsed = threadRequestSchema.safeParse(record.data);
    const wait = parsed.success && parsed.data.action === "stop" ? THREAD_STOP_REQUEST_MS : THREAD_REQUEST_MS;
    const deadline = (record.timestamp_ms ?? Date.now()) + wait - 3_000;
    const live = async () => !this.rt.stopped && Date.now() < deadline && !await this.rt.otherAccountThread(binding(this.rt.host.db, parent.threadId) ?? parent);
    const key = `${parent.threadId}:${parsed.data?.id}`;
    if (!parsed.success || this.threadRequests.has(key) || !await live()) return;
    const request = parsed.data, home = this.rt.isHome(parent.threadId);
    // Each thread's row and sandbox are read once for this request (`reachLookup`).
    const look = reachLookup(this.rt, parent);
    const held = request.action === "search" ? null : await this.servable(request.thread, look, request.action);
    // A search adds this computer's Local threads wherever the thread was started; a thread no computer holds gets
    // its answer from home.
    if (!held && !home && request.action !== "search") return;
    if (this.threadRequests.size > 1000) this.threadRequests.clear();
    this.threadRequests.add(key);
    if (!held && request.action !== "search") await new Promise((resolve) => setTimeout(resolve, 3_000));
    let answer: { output: unknown } | { error: string };
    try {
      // A thread this computer lacks gets "not found" without the check, which Core holds for the computer holding
      // it: that one's own check decides, so a refusal here never beats it (#3124).
      const refusal = !held && request.action !== "search" ? null : await this.outsideRefusal(parent, request.action, held, look);
      if (refusal) throw new ApiError(403, "thread_access", refusal);
      // The sender can be archived during authorization, even while its shared sandbox stays awake.
      if (!await live()) return;
      this.rt.host.requireActiveSender(parent.threadId);
      if (request.action === "search") answer = { output: searchAnswer(this.rt.host.localThreads(request.search, request.archived, SEARCH_LIMIT + 1)) };
      else if (!held || held.id === parent.threadId) throw new ApiError(404, "thread_not_found", held ? (request.action === "stop" ? "To stop this thread, run `room-cli thread stop --self`." : "That is this thread: its chat is already in your context.") : "No Local or Cloud thread of this user has this ID on the computers that answered. A Local thread on another computer that is off can't be reached until it is back on.");
      else if (request.action === "read") {
        // Read again after the access check, which can take seconds: its state and failure are now's, not the request's.
        const target = this.rt.host.getThread(held.id) ?? held;
        const { messages, cut } = this.rt.host.recentMessages(held.id, THREAD_MESSAGES);
        const queuedCount = target.executionTarget === "cloud" ? this.hooks.cloudQueue.queue(target.id).length : this.rt.host.queuedMessageCount(held.id);
        answer = { output: chatAnswer(target, messages, cut, request.all, this.rt.host.failure(target), queuedCount) };
      }
      else if (request.action === "stop") answer = { output: await this.stopOther(held, `relay_stop_${createHash("sha256").update(`${parent.threadId}:${request.id}`).digest("hex").slice(0, 40)}`) };
      else if (request.action !== "tell") answer = { output: await handleThreadQueueRequest(this.rt.host, this.hooks.cloudQueue, held, request) };
      else {
        // A tell sent again under its request ID (`--request-id`) gets the first answer and is delivered once.
        const sent = `${parent.threadId}:${request.key ?? request.id}`;
        const output = this.told.get(sent) ?? await this.tellOther(parent.threadId, held, request.text, `tell_${createHash("sha256").update(sent).digest("hex").slice(0, 40)}`, request.mode);
        if (this.told.size > 1000) this.told.clear();
        this.told.set(sent, output);
        answer = { output };
      }
    } catch (error) { answer = { error: publicError(error) }; }
    if (await live()) await this.answerChild(client, parent, request.id, answer);
  }

  /** Why `caller` may not reach `target` (or search) through this computer, or null (`accessRefusal`): the account's
   *  level, and the key list, Mac access and Cloud environment of the sandbox it runs in, read together; a failed check
   *  is unconfirmed. A thread in the caller's own sandbox, such as its shared child or sibling, is never outside: it has
   *  the same Core and keys. */
  private async outsideRefusal(caller: Binding, action: ThreadRequest["action"], target: Thread | null, look = reachLookup(this.rt, caller)): Promise<string | null> {
    if (action !== "stop" && target && look.sandbox(caller.threadId) && look.sandbox(target.id) === look.sandbox(caller.threadId)) return null;
    // Up its own tree (its parent and the threads under it) needs no Thread access, as on the website. A tell to its
    // parent works at any level; a read still needs every key and the Mac, since that parent may hold them (ADR 0342).
    // A stop is downward-only without Full access; outside threads need Director or Full + full sandbox reach.
    // The user's own Cloud Director thread is also allowed to read and unblock Local threads (ADR 20261201-155723),
    // while still requiring every sandbox key and the Mac (`accessRefusal`).
    const callerThread = this.rt.host.getThread(caller.threadId);
    const isDirector = Boolean(callerThread && callerThread.originPluginId === DIRECTOR_PLUGIN_ID && callerThread.visibility === "hidden" && callerThread.parentThreadId === null);
    const up = callerThread?.parentThreadId;
    const parent = Boolean(up && target?.id === up);
    // A sibling only while its sandbox is held by their parent's and the caller's own, as on the website (#5045, #6267).
    // Only a tell or a read asks; each sandbox is looked up once per request (`look`), and one the website couldn't
    // answer is unconfirmed.
    const tree = Boolean(up && target && (action === "tell" || !isThreadWriteAction(action)) && (target.id === up || (target.parentThreadId === up && await pathHolds(look, [target.id, up]).catch(() => false) && await pathHolds(look, [target.id, caller.threadId]).catch(() => false))));
    // Nor is a parent on this computer told what a teammate may steer, as with a `parent_tell` (`steeredHome`, #5871).
    if (parent && action === "tell") return isCloudThread(target!) ? null : guestMark(this.rt, caller.threadId).then((steered) => steered ? GUEST_UP : null, () => accessRefusal("full", action, undefined));
    // Past its parent and the threads under it at any depth (mobile.ts `under`), only threads of its own Cloud
    // environment (ADR 20261201-163000), as on the website: a Local thread (all a search here finds) counts as Default,
    // and a Cloud thread sharing another sandbox as that sandbox's. The Director watches them all.
    // Under the caller only while each sandbox on the way is held by the one above it, as on the website: a narrower
    // thread never reads, steers or stops a wider one under it, whatever its Thread access (#5045).
    const under = Boolean(target) && await underHolds(look, (id) => this.rt.host.getThread(id)?.parentThreadId, target!, caller.threadId).catch(() => false);
    // A stop of a thread under the caller works at any level, like `stop CHILD_ID`.
    if (action === "stop" && under) return null;
    const own = (parent && !isThreadWriteAction(action)) || (parent && action === "tell") || isDirector || under;
    const theirs = own || target?.executionTarget !== "cloud" ? null : look.sandbox(target.id);
    const [setting, reach, home] = await Promise.all([
      tree || isDirector || under ? { level: "full" } : this.rt.sandboxes.threadAccess({ action: "get" }),
      look.reach(caller.threadId).catch(() => undefined),
      theirs ? look.reach(target!.id).then((found) => found?.environment, () => undefined) : null,
    ]);
    const level = threadAccessSettingSchema.parse(setting).level;
    if (!own) {
      if (!reach) return accessRefusal(level, action, undefined);
      if (home === undefined) return UNCONFIRMED_ENVIRONMENT;
      if (reach.environment !== home) return OTHER_ENVIRONMENT;
    }
    if (tree && action === "tell") return null;
    return accessRefusal(level, action, reach);
  }

  /** A thread only this computer serves (ADR 0286): a Local one, or a subagent sharing its parent's sandbox under the
   *  signed-in account. The website answers for every other Cloud thread, so one it doesn't know is never read here:
   *  it may be another account's, or deleted. Of hidden threads, only a tell reaches a Director chat (#5179). */
  private async servable(threadId: string, look: ReachLookup, action: ThreadRequest["action"]) {
    const target = this.rt.host.getThread(threadId);
    if (!target || target.deletedAt || (target.visibility === "hidden" && (action !== "tell" || !isMentionableHiddenThread(target)))) return null;
    const saved = look.row(target.id, target);
    if (target.executionTarget !== "cloud") return target;
    return saved && sandboxThread(saved.coreUrl) !== target.id && !await this.rt.otherAccountThread(saved) ? target : null;
  }

  private async stopOther(target: Thread, id: string) {
    if (target.archivedAt) return { id: target.id, state: "archived", note: "That thread is archived, so nothing runs." };
    if (target.executionTarget === "local") return this.rt.host.stopLocal(target);
    const saved = binding(this.rt.host.db, target.id);
    if (!saved?.sessionId) throw new ApiError(409, "cloudroom_missing_binding", "It has not started yet, so there is nothing to stop.");
    const client = await this.rt.client(saved, false, undefined, true).catch((error: unknown) => {
      if (error instanceof SandboxAsleep) return null;
      throw error;
    });
    if (!client) return { id: target.id, state: "asleep", note: "Its sandbox is asleep, so nothing is running." };
    // A live stop, like the app's: no `after` guard, since the saved turn ID can be stale (it is never cleared).
    const { receipt } = await client.stop(saved.sessionId, id);
    return { id: target.id, state: receipt.state, note: "Stop sent." };
  }

  private async tellOther(sender: string, target: Thread, said: string, id: string, mode: z.infer<typeof tellModeSchema>) {
    const director = directorRefusal(this.rt.host.db, target);
    if (director) throw new ApiError(409, "director_chat", director);
    if (target.archivedAt) throw new ApiError(409, "thread_archived", "That thread is archived: agents can read it, not message it.");
    // An older Core passes an agent's words on as they were written.
    const text = defuseInstructions(said);
    let sent: { state: string; status?: string; queuedMessageId?: string } = { state: "queued" };
    if (target.executionTarget === "local") sent = await this.rt.host.tellLocal(target, text, sender, mode);
    else {
      const release = this.rt.host.reserveRepeatedTell(target.id, sender, text);
      try {
        this.queuePrompt(target.id, id, `[message from thread:${sender}${directorSenderNote(this.rt.host.getThread(sender))}]\n\n${text}`, sender);
      } catch (error) {
        release();
        throw error;
      }
    }
    return { id: target.id, state: sent.state, ...(sent.queuedMessageId ? { queuedMessageId: sent.queuedMessageId } : {}), note: `${sent.status ?? "Sent."} It isn't your subagent, so it won't report back: read its reply with \`room-cli thread output ${target.id}\`.` };
  }

  /** True when Core confirmed the child. A refusal is final; a network error is retried briefly. */
  private async answerChild(client: CloudroomClient, parent: Binding, id: string, answer: { thread: string } | { error: string } | { output: unknown }): Promise<boolean> {
    for (let tries = 1; ; tries++) {
      try { await client.answerChild(parent.sessionId!, id, answer); return !("error" in answer); }
      catch (error) {
        if ((error instanceof CloudroomError && (error.status === 404 || error.status === 409)) || tries === 3) {
          this.rt.host.warn(id.startsWith("fork_") ? "Core did not take a Cloud fork's answer" : id.startsWith("thread_") ? "Core did not take a thread request's answer" : "Core did not take a Cloud child's start", error, { threadId: parent.threadId });
          return false;
        }
        await new Promise((resolve) => setTimeout(resolve, tries * 1000));
      }
    }
  }

  catchUpForParent(saved: Binding): boolean {
    const thread = this.rt.host.getThread(saved.threadId);
    const busy = thread !== null && ["pending", "starting", "active", "stopping"].includes(thread.status);
    const entry = this.rt.state(saved.threadId);
    if (!busy || entry.catchUpTries >= 5 || entry.stream || !this.reportedParent(thread) || !this.rt.isHome(saved.threadId)) return false;
    if (!this.rt.sandboxes.coolingDown(sandboxThread(saved.coreUrl))) entry.catchUpTries += 1;
    return true;
  }
}
