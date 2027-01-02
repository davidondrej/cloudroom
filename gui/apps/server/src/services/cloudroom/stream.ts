import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { reasoningLevelSchema, type Thread, type ThreadEventType } from "@cloudroom/domain";
import { CloudroomClient, CloudroomConnectionError, CloudroomError, type Session, type SessionRecord } from "./client.js";
import type { CloudChildren } from "./children.js";
import { tagOf, type CloudThreadState } from "./cloud-threads.js";
import { mentionsOpenAISide401 } from "./codex-errors.js";
import {
  endedTurn,
  historyProgress,
  projectRecord,
  projectRecords,
  projectShown,
  recordSaving,
  sessionHarness,
  STREAM_BATCH_MAX_RECORDS,
  STREAM_BATCH_MS,
  type EarlierSession,
} from "./events.js";
import { checkMemoryKill, closeMemoryOffer } from "./memory-offer.js";
import { codexOutage } from "./openai-status.js";
import { connectionFailure, connectionOrReplayFailed, continuedFrom, isCloudThread, sessionNotFound, young } from "./protocol.js";
import type { CloudRuntime } from "./runtime.js";
import { hostedSiteSchema, openHostedBrowserTab } from "./hosting-tab.js";
import { sandboxThread } from "./sandboxes.js";
import { binding, bindings, commands, queuedPrompts, saveBinding, saveStatus, statusOf, unstartedTurn, type Binding } from "./store.js";
import {
  endedWork,
  openBindings,
  openUnder,
  used,
  type OpenBinding,
} from "./store.js";
import { saveCloudImages } from "./teleport-local.js";
import type { CloudTransfers } from "./transfers.js";

export interface StreamHooks {
  deepapiConsent: (thread: string, id: string, signal: AbortSignal) => Promise<boolean>;
  currentUserArchive: (saved: Binding, client: CloudroomClient, sessionId: string, signal: AbortSignal) => Promise<Thread | null>;
  healCodex: () => void;
}

/** Records a woken idle agent writes with no work to do: token counts, and the harness environment notices Core also
 *  doesn't count as activity (core/src/session/state.rs). Any other saved record resets a child's catch-up wakes, as
 *  on main; these kept waking it each time it slept (#4219). */
const NOISE_PREFIXES = ["thread/tokenUsage/", "skills/", "account/", "mcpServer/", "config/"];
const noise = (record: SessionRecord) => record.kind === "usage" || (record.kind === "native_event"
  && NOISE_PREFIXES.some((prefix) => String((record.data as { method?: unknown } | null)?.method).startsWith(prefix)));

/** Manages live Core SSE streams, sleeping-sandbox history reads, sleep transitions, and disk notices. */
export class CloudStream {
  constructor(
    private readonly rt: CloudRuntime,
    private readonly transfers: CloudTransfers,
    private readonly children: CloudChildren,
    private readonly hooks: StreamHooks,
  ) {}

  /** An opened thread whose sandbox sleeps reads its history from the website, never waking it (#237). It's shown only:
   *  the thread's state notes where its jobs stood, and the stream that follows starts there and acts on it. A CLI retry, an
   *  archive or a background catch-up can read past a cursor the screen already reached. */
  readHistory(threadId: string, reason: "screen" | "archive" | "cli" | "background" = "screen"): Promise<void> {
    const saved = binding(this.rt.host.db, threadId), session = saved?.sessionId, at = `${session}:${saved?.cursor}`;
    const entry = this.rt.state(threadId), last = entry.historyState;
    if (last === "reading") return entry.historyRead ?? Promise.resolve();
    if (!saved || !session || (reason === "screen" && last === at) || (last?.startsWith("retry:") && Date.now() < Number(last.slice(6)))) return Promise.resolve();
    entry.historyState = "reading";
    const read = (async () => {
      let reached: string | undefined; // Set by the last page: a read cut short runs again.
      try {
        if (!await this.rt.sandboxes.followsThreads().catch(() => false)) return;
        let fetchAfter = saved.cursor;
        if (fetchAfter === 0 && this.needsEarlier(threadId, session)) {
          const cached = this.rt.host.cloudHistoryCache?.get<SessionRecord>(threadId, session);
          if (cached && cached.fromStart && cached.records.length > 0 && !this.rt.peek(threadId)?.stream) {
            await this.earlierSessions(threadId, session, continuedFrom(cached.records), reason === "cli");
            const currentAfterEarlier = binding(this.rt.host.db, threadId);
            if (!currentAfterEarlier || currentAfterEarlier.sessionId !== session || this.rt.peek(threadId)?.stream) return;
            const cachedTypes = projectShown(this.rt.host.db, threadId, cached.records, "more").types;
            if (cachedTypes.length) this.rt.notify(threadId, [...new Set(cachedTypes)], false);
            fetchAfter = binding(this.rt.host.db, threadId)?.cursor ?? fetchAfter;
          }
        }
        let pageAfter = fetchAfter;
        for (let page = await this.rt.sandboxes.records(threadId, session, pageAfter), first = true; ; first = false) {
          if (page.records.length > 0) {
            try {
              this.rt.host.cloudHistoryCache?.put(threadId, session, page.records, { fetchedAfter: pageAfter });
            } catch {
              // Cache write failures (e.g. disk full) must never block network history replay.
            }
          }
          if (first && fetchAfter === 0 && this.needsEarlier(threadId, session)) await this.earlierSessions(threadId, session, continuedFrom(page.records), reason === "cli");
          const current = binding(this.rt.host.db, threadId);
          if (!current || current.sessionId !== session || this.rt.peek(threadId)?.stream) return;
          const state: CloudThreadState = this.rt.threadStates.get(threadId) ?? { ...this.rt.firstState(threadId), session, actFrom: 0 };
          // The last shown record a job may act on (deltas, usage and items have none): the stream owes up to it.
          const until = Math.max(-1, ...page.records.filter((record) => recordSaving(record) === "alone").map((record) => record.sequence));
          const history = state.history?.session === session ? state.history : until >= 0 ? { session, from: current.cursor } : undefined;
          if (history && until >= (history.until ?? -1)) this.rt.threadStates.set(threadId, { ...state, history: { ...history, until } });
          if (page.more && !page.records.length) throw new Error("Cloud history page did not advance");
          const eventTypes = projectShown(this.rt.host.db, threadId, page.records, page.more ? "more" : undefined).types;
          if (page.records.some((record) => record.kind === "rewind" || record.kind === "context_cleared")) this.rt.host.notifyThread(threadId, ["history-rewritten"]);
          if (eventTypes.length) this.rt.notify(threadId, [...new Set(eventTypes)], false);
          // An archive's catch-up is the child's last read, and no stream follows to act on it: its tells to its parent
          // go now. The read starts past the saved cursor, so none was sent before.
          if (reason === "archive") for (const record of page.records) if (record.kind === "parent_tell" && record.sequence > (state.actFrom ?? Infinity)) this.children.tellParent(threadId, record.data);
          const nextCursor = binding(this.rt.host.db, threadId)?.cursor;
          if (nextCursor !== undefined && nextCursor > current.cursor) this.rt.state(threadId).needsStatusSync = true;
          if (!page.more) { reached = `${session}:${nextCursor}`; break; }
          if (!nextCursor || nextCursor <= pageAfter) throw new Error("Cloud history page did not advance");
          pageAfter = nextCursor;
          page = await this.rt.sandboxes.records(threadId, session, pageAfter);
        }
        // The saved history may have finished messages the app still lists as queued. A thread nobody has open hears it once
        // opened: this notice also has an AI write its summary, on the user's own plan (thread-purpose.ts).
        if (reason !== "background" || this.rt.host.watching(threadId)) this.rt.host.notifyStatus(threadId, [], true, true);
      } catch (error) {
        this.rt.host.warn("A Cloud thread's history could not be read", error, { threadId });
        reached = `retry:${Date.now() + 10_000}`;
      } finally {
        const current = this.rt.peek(threadId);
        if (current) { current.historyState = reached; current.historyRead = undefined; }
      }
    })();
    entry.historyRead = read;
    return read;
  }

  private needsEarlier(threadId: string, session: string): boolean {
    const pending = historyProgress(this.rt.host.db, threadId);
    return pending ? pending.session !== session : !this.rt.host.hasShownEvents(threadId);
  }

  /** A thread nothing is shown of here yet, whose session continues earlier ones (a switch or move made elsewhere),
   *  shows their history first: up to 5 sessions, oldest first, from the website's saved records (#237, App 4). */
  private earlierSessions(threadId: string, session: string, from: string | undefined, exporting = false): Promise<void> {
    if (binding(this.rt.host.db, threadId)?.sessionId !== session) return Promise.resolve();
    if (!from) {
      if (historyProgress(this.rt.host.db, threadId)) return Promise.reject(new Error("Missing Cloud history continuation"));
      return Promise.resolve();
    }
    const entry = this.rt.state(threadId);
    if (!entry.earlierLoad) {
      entry.earlierLoad = this.loadEarlier(threadId, session, from, exporting).finally(() => { const s = this.rt.peek(threadId); if (s) s.earlierLoad = undefined; });
    }
    return entry.earlierLoad;
  }

  private async loadEarlier(threadId: string, current: string, from: string, exporting: boolean): Promise<void> {
    const db = this.rt.host.db, resume = historyProgress(db, threadId);
    const chain: { session: string; first: { records: SessionRecord[]; more: boolean } }[] = [];
    for (let session: string | undefined = from; session && chain.length < 5 && !chain.some((item) => item.session === session);) {
      const first = await this.rt.sandboxes.records(threadId, session, session === resume?.session ? resume.after : 0);
      chain.unshift({ session, first });
      if (session === resume?.session) break;
      session = continuedFrom(first.records);
    }
    if (resume && chain[0]?.session !== resume.session) throw new Error("Cloud session history changed during retry");
    if (binding(db, threadId)?.sessionId !== current || !this.needsEarlier(threadId, current)) return;
    const start = ({ session, first }: typeof chain[number]): EarlierSession =>
      ({ session, after: 0, nativeId: null, turnId: null, harness: sessionHarness(first.records) });
    for (const [index, item] of chain.entries()) {
      const { session, first } = item, next = chain[index + 1];
      let earlier = session === resume?.session ? { ...resume, harness: resume.harness ?? sessionHarness(first.records) } : start(item);
      for (let page = first; ; ) {
        const active = binding(db, threadId);
        if (active?.sessionId !== current || active.cursor !== 0) return;
        const records = page.records.filter((record) => record.session_id === session && record.sequence > earlier.after);
        // The last page can be empty. Screens also show the current session while older uploads are missing.
        if (!records.length && (page.more || (exporting && !earlier.after))) throw new Error("Earlier Cloud history is not available yet");
        const remaining = page.more ? "more" : next ? start(next) : {
          session: current, after: 0, nativeId: null, turnId: null, harness: null,
        };
        const shown = projectShown(db, threadId, records, remaining, earlier);
        earlier = shown.earlier ?? earlier;
        if (shown.types.length) this.rt.notify(threadId, [...new Set(shown.types)], false);
        if (!page.more) break;
        page = await this.rt.sandboxes.records(threadId, session, earlier.after);
      }
    }
  }

  asleep(threadId: string): void {
    const entry = this.rt.state(threadId);
    const hadIssue = Boolean(entry.connectionIssues?.delivery || entry.connectionIssues?.stream);
    entry.sleptAtCheck = this.rt.sandboxes.awakeChecks;
    this.rt.detach(threadId);
    this.rt.host.liveStreamBuffer?.clearThread(threadId);
    // An open thread shows its history now, not on the next tick (needsDelivery reads it there too, once).
    const saved = this.rt.host.watching(threadId) ? binding(this.rt.host.db, threadId) : null;
    if (saved && sandboxThread(saved.coreUrl) === threadId) void this.readHistory(threadId);
    const thread = this.rt.host.getThread(threadId), status = thread?.status;
    let notified = false;
    // A stop held for the next wake (#553, #1699) isn't work: an asleep sandbox runs nothing.
    if (thread && status && status !== "idle" && status !== "error" && !commands(this.rt.host.db, threadId).some((c) => c.state === "sending" && c.command !== "stop" && c.command !== "unarchive_session")) {
      // Last heard from over 6 days ago: the website may have archived the sandbox as an old run, not as a finished one.
      if (Date.now() - thread.updatedAt < 6 * 86_400_000) entry.cutOffTries = 0;
      entry.needsStatusSync = true;
      saveStatus(this.rt.host.db, threadId, "idle");
      this.rt.notify(threadId);
      notified = true;
    }
    if (hadIssue && !notified) this.rt.notify(threadId);
    if (entry.cutOffTries !== undefined) void this.endedElsewhere(threadId);
  }

  /** A turn was running here, then its sandbox was gone: this computer slept or was offline while the thread ended, so
   *  the rest of its stream never came, and with it the agent's own `room-cli thread archive --self`. The website
   *  archives the sandbox of a Loop run whose agent archived it, so an archived sandbox means the thread is done, here
   *  or on another device: archive it here too, instead of leaving it open and idle for good. One lookup per cut-off
   *  turn, and again after each awake-list check while the sandbox is still stopping, 5 at most. */
  private async endedElsewhere(threadId: string): Promise<void> {
    const entry = this.rt.state(threadId);
    const tries = (entry.cutOffTries ?? 0) + 1;
    entry.cutOffTries = tries;
    const asked = Date.now();
    const state = sandboxThread(binding(this.rt.host.db, threadId)?.coreUrl ?? "") === threadId ? await this.rt.sandboxes.state(threadId).catch(() => "awake" as const) : null;
    // Not while the user's own restore of it is on the way: the website still says archived until it takes that.
    if (state === "archived" && !this.rt.restoredSince(threadId, asked)) this.rt.host.hooks.archiveRequest?.(threadId);
    if (state !== "awake" || tries >= 5) { const s = this.rt.peek(threadId); if (s) s.cutOffTries = undefined; }
  }

  /** The disk notice from Core's own measurement: a low or full disk shows it, a disk with space clears it. A refusal alone
   *  never does, because older Cores also refuse uploads as "storage unsafe" while a sandbox stops. Core measures once a
   *  second and answers with its last reading, so once files left the disk (`freed`) this waits for the next one: with its
   *  agent asleep, no record would correct an old one. */
  async measureDisk(threadId: string, client: CloudroomClient, freed = false): Promise<void> {
    const read = () => this.rt.storage(client).catch(() => null), until = Date.now() + 6_000;
    let storage = await read();
    const old = storage?.sampled_at;
    while (freed && storage?.sampled_at === old && Date.now() < until) { await sleep(500); storage = await read(); }
    if (!storage?.enabled) return;
    const entry = this.rt.state(threadId);
    if (storage.level === "normal") entry.disk = undefined;
    else if (storage.reason === "disk_capacity" && storage.workspace_total_bytes !== null && storage.workspace_available_bytes !== null) {
      entry.disk = { paused: storage.level === "blocked", reason: "disk_capacity", usedBytes: storage.workspace_total_bytes - storage.workspace_available_bytes, totalBytes: storage.workspace_total_bytes };
    } else return;
    this.rt.notify(threadId);
  }

  /** Keeps the numbers right while a notice shows: the app asks for the status every 1.5 s, and this reads the disk every
   *  10 s at most. Never wakes a sandbox. */
  refreshDisk(threadId: string): void {
    const entry = this.rt.peek(threadId), now = Date.now();
    if (!entry?.disk || now - (entry.diskReadAt ?? 0) < 10_000) return;
    entry.diskReadAt = now;
    this.rt.threadClient(threadId, false).then((client) => this.measureDisk(threadId, client)).catch(() => {});
  }

  /** Records only say paused or not, so each one also reads the disk size for the card's meter. */
  private noteDisk(threadId: string, client: CloudroomClient, data: unknown): void {
    const record = z.object({ paused: z.boolean().optional(), reason: z.string().optional() }).catch({}).parse(data);
    const entry = this.rt.state(threadId), previous = entry.disk;
    entry.disk = { paused: record.paused ?? previous?.paused ?? false, reason: record.reason === "measurement_unavailable" ? "measurement_unavailable" : "disk_capacity", usedBytes: previous?.usedBytes ?? null, totalBytes: previous?.totalBytes ?? null };
    this.rt.storage(client).then((storage) => {
      const current = this.rt.peek(threadId)?.disk;
      if (!current || !storage?.enabled) return;
      // A restarted sandbox sends no "recovered" record, so a disk found fine clears the card.
      if (storage.level === "normal") this.rt.peek(threadId)!.disk = undefined;
      else if (storage.workspace_total_bytes !== null && storage.workspace_available_bytes !== null) {
        this.rt.peek(threadId)!.disk = { ...current, usedBytes: storage.workspace_total_bytes - storage.workspace_available_bytes, totalBytes: storage.workspace_total_bytes };
      }
      this.rt.notify(threadId);
    }, () => {});
  }

  follow(saved: Binding, client: CloudroomClient): void {
    const entry = this.rt.state(saved.threadId);
    if (!saved.sessionId || this.rt.stopped) return;
    if (entry.stream) {
      if (entry.streamClient === client || Boolean(entry.streamClient?.sameConnection?.(client))) return;
      entry.stream.abort();
      entry.stream = undefined;
      entry.streamClient = undefined;
    }
    const controller: AbortController & { connected?: boolean } = new AbortController();
    // Also ends with a stream that ends by itself, so the requests its connect starts end with it (#4560).
    const finished = new AbortController(),
      live = AbortSignal.any([controller.signal, finished.signal]);
    entry.stream = controller;
    entry.streamClient = client;
    void (async () => {
      let projecting = false, connected = false;
      await Promise.all([this.rt.me(), this.rt.threadStates.ready]);
      const known = this.rt.threadStates.get(saved.threadId);
      // A session this computer never streamed (another computer's switch): what it holds is shown, never acted on.
      if (!known || known.session !== saved.sessionId) {
        this.rt.threadStates.set(saved.threadId, { ...this.rt.firstState(saved.threadId), ...known, session: saved.sessionId!, actFrom: known ? null : 0, history: undefined });
      }
      const state = () => this.rt.threadStates.get(saved.threadId)!;
      // Once per app run and thread: a new session's label, then only its session for a session started here.
      // A thread Teleported to Cloud may come back to a row on its old session (marked moved to a computer). Only an
      // older app's label replaces a session (web `labelSandbox`, when Core lists it running), clearing that mark.
      const teleported = !known && Boolean(saved.startRequestId?.startsWith("teleport_"));
      if (!known || (known.actFrom === 0 && !known.adopted)) this.children.syncLabel(saved.threadId, teleported ? "switch" : known ? "backfill" : "start");
      const shared = sandboxThread(saved.coreUrl) !== saved.threadId;
      const listing = !shared && await this.rt.sandboxes.followsThreads().catch(() => false) === true;
      // History read from the website while the sandbox slept is shown up to `saved.cursor`; jobs start where they were.
      const marker = state().history?.session === saved.sessionId ? state().history!.from : null;
      const shownTo = marker !== null ? state().history!.until ?? saved.cursor : saved.cursor;
      let handled = marker ?? saved.cursor;
      // One commit per record wrote ~55 KB each. Records that can wait are saved together, in the order they came,
      // and the cursor only moves with them, so a broken stream replays them. recordSaving says which can wait.
      const waiting: SessionRecord[] = [];
      let saveTimer: ReturnType<typeof setTimeout> | undefined;
      const saveWaiting = (last?: SessionRecord) => {
        clearTimeout(saveTimer); saveTimer = undefined;
        if (controller.signal.aborted) return;
        const records = [...waiting.splice(0), ...(last ? [last] : [])];
        if (!records.length) return;
        let eventTypes: ThreadEventType[];
        try { eventTypes = projectRecords(this.rt.host.db, saved.threadId, records, false, this.rt.host.liveStreamBuffer); }
        catch (error) {
          if (records.length === 1) throw error;
          // One record cannot be saved. Save the ones before it, as if each had come alone, then fail on it.
          eventTypes = [];
          let failure: unknown;
          for (const record of records) {
            try { eventTypes.push(...projectRecord(this.rt.host.db, saved.threadId, record, false, this.rt.host.liveStreamBuffer)); }
            catch (inner) { failure = inner; break; }
          }
          if (eventTypes.length) this.rt.notify(saved.threadId, [...new Set(eventTypes)], false);
          throw failure ?? error;
        }
        this.checkKilled(saved.threadId, last, eventTypes);
        if (!records.every(noise)) this.rt.state(saved.threadId).catchUpTries = 0;
        this.rt.setConnectionIssue(saved.threadId, "replay");
        this.rt.notify(saved.threadId, [...new Set(eventTypes)], false);
      };
      try {
        for await (const record of client.stream(saved.sessionId!, {
          after: handled, signal: controller.signal,
          onConnected: async () => {
            connected = controller.connected = true;
            this.rt.state(saved.threadId).endedAt = undefined;
            await this.onStreamConnected(saved, client, controller.signal, shared, state);
            // After the status sync, so a stream that dropped during it ends first and the list with it (#4560).
            if (!shared) void this.closeArchivedChildren(saved, client, live);
          },
        })) {
          if (controller.signal.aborted) return;
          const saving = recordSaving(record);
          if (saving === "wait") {
            waiting.push(record);
            saveTimer ??= setTimeout(() => {
              try { saveWaiting(); }
              catch (error) { this.streamBroke(saved.threadId, error); this.rt.setConnectionIssue(saved.threadId, "replay", error); controller.abort(); }
            }, STREAM_BATCH_MS);
            // A replay after time offline sends thousands of records at once. One save for all would block too long.
            if (waiting.length >= STREAM_BATCH_MAX_RECORDS) { projecting = true; saveWaiting(); projecting = false; }
            continue;
          }
          projecting = true; saveWaiting(saving === "now" ? record : undefined); projecting = false;
          if (saving === "now") continue;
          const nextHandled = await this.handleStreamRecord(saved, client, record, controller.signal, shared, listing, marker, shownTo, handled, state, (p) => { projecting = p; });
          if (nextHandled === null) return;
          handled = nextHandled;
        }
        projecting = true; saveWaiting();
        if (!controller.signal.aborted) {
          const ended = new CloudroomConnectionError("Cloudroom event stream ended");
          if (this.rt.host.getThread(saved.threadId)?.status === "idle") this.rt.state(saved.threadId).endedAt = Date.now();
          this.streamBroke(saved.threadId, ended);
          this.rt.setConnectionIssue(saved.threadId, "stream", ended);
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          const sandbox = sandboxThread(saved.coreUrl);
          // Only a stream that could not connect may mean the sandbox slept. A drop after connecting keeps its address,
          // so a sandbox's many agents keep using it instead of checking it again. Core's own "session not found" means
          // the sandbox is awake and its old session was pruned; delivery recovers it on the next send.
          if (sandbox && !connected && !sessionNotFound(error)) this.rt.sandboxes.forget(sandbox);
          this.streamBroke(saved.threadId, error);
          const phase = !projecting && (connectionFailure(error) || (error instanceof CloudroomError && error.status !== null)) ? "stream" : "replay";
          this.rt.setConnectionIssue(saved.threadId, phase, error);
        }
      } finally {
        clearTimeout(saveTimer);
        finished.abort();
        const current = this.rt.peek(saved.threadId);
        if (current?.stream === controller) { current.stream = undefined; current.streamClient = undefined; }
      }
    })();
  }

  private async onStreamConnected(saved: Binding, client: CloudroomClient, signal: AbortSignal, shared: boolean, state: () => CloudThreadState): Promise<void> {
    if (signal.aborted) return;
    // Its agent may now ask for other threads, so confirm its sandbox's reach while the website answers. A wake's view
    // carries it, but a sandbox found through the awake list (woken on the phone, by a Loop, or restored after eviction)
    // doesn't. Kept per live Core token, so a reconnect asks nothing (#4153). Its Mac access holds only seconds, unless
    // it is the Director's, so this never asks for that again.
    void this.rt.sandboxReach(saved.threadId, saved, false).catch(() => {});
    // Earlier sessions come from a website that lists threads (its saved records); a Core without `continued` has none.
    const empty = !shared && saved.cursor === 0 && this.needsEarlier(saved.threadId, saved.sessionId!) && await this.rt.sandboxes.followsThreads().catch(() => false);
    let snapshot: Session | null = null;
    if (state().actFrom === null || empty) {
      snapshot = await client.session(saved.sessionId!, signal);
      if (state().actFrom === null) {
        this.rt.threadStates.set(saved.threadId, { ...state(), actFrom: snapshot.last_sequence, home: tagOf(snapshot.last_app_prompt?.request_id) ?? state().home });
        if (!shared) void this.children.listChildren(saved, client, snapshot.continued?.from).catch((error: unknown) => this.rt.host.warn("Cloud child threads could not be listed", error, { threadId: saved.threadId }));
      }
      // Before this session's records, which the stream holds until this returns.
      if (empty) await this.earlierSessions(saved.threadId, saved.sessionId!, snapshot.continued?.from ?? undefined).catch((error: unknown) => this.rt.host.warn("A Cloud thread's earlier history could not be read", error, { threadId: saved.threadId }));
    }
    this.checkQueue(saved, client, signal);
    this.transfers.resumeCopy(saved.threadId, client);
    this.rt.setConnectionIssue(saved.threadId, "stream");
    this.rt.notifyGitStatusChanged(saved.threadId);
    const entry = this.rt.peek(saved.threadId);
    const needsErrorCheck = Boolean(saved.error?.startsWith(connectionOrReplayFailed) && !commands(this.rt.host.db, saved.threadId).some((item) => item.state === "sending"));
    // Only check Core's live session when local status was forced `idle` past records (asleep/readHistory), not on normal idle wakes.
    const needsStatusCheck = Boolean(sandboxThread(saved.coreUrl)) && saved.cursor > 0 && this.rt.host.getThread(saved.threadId)?.status === "idle" && Boolean(entry?.needsStatusSync);
    if (!needsStatusCheck && entry?.needsStatusSync) entry.needsStatusSync = false;
    if (!signal.aborted && !snapshot && (needsErrorCheck || needsStatusCheck)) {
      snapshot = await client.session(saved.sessionId!, signal).catch((error: unknown) => {
        if (needsErrorCheck) throw error;
        return null;
      });
    }
    if (signal.aborted || !snapshot) return;
    if (needsStatusCheck) {
      if (entry) entry.needsStatusSync = false;
      this.reconcileStatus(saved.threadId, snapshot);
    }
    if (needsErrorCheck && snapshot.last_sequence === saved.cursor && binding(this.rt.host.db, saved.threadId)?.error === saved.error && !commands(this.rt.host.db, saved.threadId).some((item) => item.state === "sending")) {
      saveBinding(this.rt.host.db, saved.threadId, { error: null });
      this.rt.notify(saved.threadId);
    }
  }

  /** Messages queued here may have run while this app was away, and only Core knows which still wait (queue.ts `listed`).
   *  Never holds up the stream. Without an answer, the queue shows as this app last knew it. */
  private checkQueue(saved: Binding, client: CloudroomClient, signal: AbortSignal): void {
    const queued = queuedPrompts(this.rt.host.db, saved.threadId).filter((item) => item.state === "accepted").map((item) => item.id);
    const heard = (waiting: string[]) => {
      const stream = this.rt.peek(saved.threadId)?.stream;
      if (signal.aborted || stream?.signal !== signal) return;
      stream.ran = queued.filter((id) => !waiting.includes(id));
      if (queued.length) this.rt.host.notifyStatus(saved.threadId, [], true, true);
    };
    if (!queued.length || saved.queuePaused) return heard(queued);
    void client.session(saved.sessionId!, AbortSignal.any([signal, AbortSignal.timeout(5_000)])).then(({ queue }) => heard(queue), () => heard(queued)).catch(() => {});
  }

  /** A shared child's archive lives only in Core, and its `archive` record archives it here (#5736), so a row an older
   *  app read past stays open. Each connect of the sandbox's own thread closes the ones Core lists archived and done
   *  with (#4560): idle and caught up, nothing running, queued, sending or switching, this account's, never used from an
   *  app (`used`) unless Core dates its archive after that use, and nothing open under it. Children close first, then
   *  their parents, in one step, so "Restore with children" finds them all. Nothing goes to Core or the website. Work
   *  saved for one later opens it again (queue.ts). */
  private async closeArchivedChildren(
    saved: Binding,
    client: CloudroomClient,
    signal: AbortSignal,
  ): Promise<void> {
    const db = this.rt.host.db,
      ours = (row: OpenBinding) =>
        row.coreUrl === saved.coreUrl &&
        Boolean(row.sessionId?.startsWith("cr_child_"));
    const mine = openBindings(db).filter(ours);
    if (!mine.length) return;
    try {
      // Ended before the list is asked for, so Core's list has them; work that ends while it's on its way still counts.
      const ended = endedWork(
        db,
        mine.map((row) => row.threadId),
      );
      const [{ sessions }, connection] = await Promise.all([
        client.listSessions(signal),
        this.rt.savedConnection(),
      ]);
      // Its stream ended or another took over. Nothing is awaited from here, so each check reads the row as it is.
      if (signal.aborted) return;
      const core = new Map(
        sessions.map((session) => [session.session_id, session]),
      );
      const idle = (status: string | null) =>
        status === "idle" || status === "error";
      const ready = new Map<string, OpenBinding>(),
        dated = new Set<string>();
      for (const row of openBindings(db).filter(ours)) {
        const listed = core.get(row.sessionId!),
          entry = this.rt.peek(row.threadId),
          // Core drops it on a restore or the user's work after the archive: all they did came before it.
          last = typeof listed?.archived_since === "number";
        if (
          listed?.archived !== true ||
          listed.current_request ||
          listed.queued ||
          (listed.last_app_prompt && !last) ||
          !idle(statusOf(listed.state)) ||
          !idle(row.status) ||
          row.sending ||
          entry?.activeSends ||
          entry?.switching
        )
          continue;
        if (
          row.cursor === listed.last_sequence &&
          (!row.accountId || row.accountId === connection?.account?.id)
        ) {
          ready.set(row.threadId, row);
          for (const [id, thread] of last ? ended : [])
            if (thread === row.threadId) dated.add(id);
        }
      }
      for (const id of ready.size ? used(db, [...ready.keys()], dated) : [])
        ready.delete(id);
      // Bottom up: a row with nothing open under it (counted down as rows close) closes, then its parent is checked.
      const under = new Map<string, number>();
      for (const id of ready.size ? openUnder(db, [...ready.keys()]) : [])
        under.set(id, (under.get(id) ?? 0) + 1);
      const close = (id: string | null) => {
        const row = id ? ready.get(id) : undefined,
          thread =
            row && !under.get(row.threadId)
              ? this.rt.host.getThread(row.threadId)
              : null;
        if (!row || !thread) return;
        ready.delete(row.threadId);
        const archivedAt = this.rt.quietly(null, () =>
          this.rt.sync.local?.archive(thread),
        )?.archivedAt;
        if (archivedAt) this.rt.state(row.threadId).coreArchive = archivedAt;
        const parent = row.parentThreadId ?? "";
        under.set(parent, (under.get(parent) ?? 0) - 1);
        close(row.parentThreadId);
      };
      for (const id of [...ready.keys()]) close(id);
    } catch (error) {
      if (!signal.aborted)
        this.rt.host.warn(
          "Archived Cloud child threads could not be closed",
          error,
          { threadId: saved.threadId },
        );
    }
  }

  private reconcileStatus(threadId: string, snapshot: Session): void {
    const thread = this.rt.host.getThread(threadId);
    const current = binding(this.rt.host.db, threadId);
    if (!thread || !current || current.sessionId !== snapshot.session_id || thread.status !== "idle") return;
    const liveStatus = statusOf(snapshot.state);
    if (liveStatus !== "active" && liveStatus !== "starting" && liveStatus !== "stopping") return;
    const waiting = !current.queuePaused && Boolean(unstartedTurn(this.rt.host.db, threadId));
    // A wake or harness switch starts an idle thread's agent with nothing to run: keep it idle, as events.ts does.
    if ((snapshot.state === "resuming" || snapshot.state === "starting") && !waiting) return;
    const next = waiting && liveStatus !== "stopping" ? "active" : liveStatus;
    saveStatus(this.rt.host.db, threadId, next);
    this.rt.notify(threadId);
  }

  private async handleStreamRecord(
    saved: Binding,
    client: CloudroomClient,
    record: SessionRecord,
    signal: AbortSignal,
    shared: boolean,
    listing: boolean,
    marker: number | null,
    shownTo: number,
    handled: number,
    state: () => CloudThreadState,
    setProjecting: (v: boolean) => void,
  ): Promise<number | null> {
    const acts = (r: SessionRecord) => r.sequence > (state().actFrom ?? Infinity);
    // Core reports a record of its own thread that names its wake (Core 1): that Core and website take it from here.
    const owed = (r: SessionRecord) => listing && typeof (r.data as { wake?: unknown } | null)?.wake === "string" && (r.data as { user?: unknown }).user !== true;
    if ((record.kind === "child" || record.kind === "child_thread") && record.data && typeof record.data === "object" && "id" in record.data && typeof record.data.id === "string") {
      await this.children.followChild(saved, client, record.data.id, acts(record), signal).catch((error: unknown) => this.rt.host.warn("A Cloud child thread could not be shown", error, { threadId: saved.threadId }));
      if (signal.aborted) return null;
    }
    // Records past what this computer's jobs handled; ones the website's history only showed count too.
    const fresh = record.sequence > handled;
    if ((record.kind === "child_request" || record.kind === "child_command") && fresh && acts(record) && young(record) && this.rt.isHome(saved.threadId)) {
      await this.children.ownSandboxChild(saved, client, record).catch((error: unknown) => this.rt.host.warn("A Cloud child request failed", error, { threadId: saved.threadId }));
      if (signal.aborted) return null;
    }
    // Core wrote its thread's change to the website: list it now, signal or not.
    if (record.kind === "thread_report" && listing && acts(record)) this.rt.sync.changed();
    const lists = record.kind === "own_child" ? await this.rt.sandboxes.followsThreads().catch(() => null) : null;
    if (lists) this.rt.sync.changed();
    else if (lists === false) await this.children.adoptChild(saved, record.data).catch((error: unknown) => this.rt.host.warn("A Cloud child thread could not be shown", error, { threadId: saved.threadId }));
    // Not awaited: the computer that holds the thread answers, and one that doesn't may wait a moment first.
    if (record.kind === "thread_request" && fresh && acts(record)) void this.children.threadRequest(saved, client, record).catch((error: unknown) => this.rt.host.warn("A thread request failed", error, { threadId: saved.threadId }));
    if (record.kind === "fork_request" && fresh && acts(record) && this.rt.isHome(saved.threadId)) {
      await this.children.agentFork(saved, client, record).catch((error: unknown) => this.rt.host.warn("A Cloud fork request failed", error, { threadId: saved.threadId }));
      if (signal.aborted) return null;
    }
    const outage = mentionsOpenAISide401(record) && await codexOutage();
    if (signal.aborted) return null;
    setProjecting(true);
    // The stream replays from the saved cursor, so renames made while the app was offline apply on reconnect. With
    // a Core and website that follow threads, Core reports its thread's own rename, effort and archive, and the
    // website's list brings them (#237). Otherwise home applies and labels them; other computers only show them.
    const labels = !shared && !owed(record) && acts(record) && this.rt.isHome(saved.threadId);
    const show = (apply: () => void) => labels ? apply() : this.rt.quietly(saved.threadId, apply);
    if (record.kind === "title" && !owed(record)) show(() => this.rt.host.updateThread(this.rt.host.db, saved.threadId, { title: z.object({ title: z.string().min(1) }).parse(record.data).title }));
    if (record.kind === "pin" && fresh && acts(record) && !owed(record)) show(() => this.rt.host.pinThread(saved.threadId));
    const effort = (record.kind === "launch_reasoning" || (record.kind === "reasoning" && !owed(record))) && z.object({ reasoning: reasoningLevelSchema }).safeParse(record.data);
    if (effort && effort.success) {
      show(() => {
        saveBinding(this.rt.host.db, saved.threadId, { reasoning: effort.data.reasoning });
        if (record.kind === "reasoning") this.rt.host.setExecutionOverride({ threadId: saved.threadId, reasoningLevelOverride: effort.data.reasoning });
      });
    }
    // Home runs an agent's move it missed while asleep, as on main: the agent was told it would happen.
    const move = fresh && acts(record) && record.kind === "move" && this.rt.isHome(saved.threadId) && z.object({ project: z.string().min(1) }).safeParse(record.data);
    const teleportLocal = fresh && acts(record) && record.kind === "teleport_local" && this.rt.isHome(saved.threadId);
    const teleportLocalExpired = teleportLocal && !young(record);
    const ended = fresh ? endedTurn(record) : null;
    const turn = ended ? z.object({ request_id: z.string() }).catch({ request_id: String(record.sequence) }).parse(record.data).request_id : "";
    // The computer that owns a turn reports it to a Cloud parent; one that only shows it doesn't.
    const owned = ended && acts(record) && this.rt.ownsTurn(saved.threadId, turn) ? ended : null;
    // Core's words for why the turn failed, as its own child notices say (#2513).
    const cause = owned === "failed" ? z.object({ error: z.string() }).safeParse(record.data).data?.error : undefined;
    // A report goes behind one of this child's still queued, in order. One that couldn't go now (a parent check the
    // website couldn't answer, #5045) is kept for later, as one to a moving parent, so this stream carries on. Behind
    // one, whether its parent moves can't change that it waits and goes now; an unsent one goes once it lands, or waits
    // for the retry.
    const behind = owned ? await this.children.reports.queued(saved.threadId) : false;
    const unsent = owned && !behind ? await this.children.noticeCloudParent(saved.threadId, owned, turn).then(() => false, () => true) : false;
    // A Local parent never hears from, nor gets the edits of, a subagent a teammate may steer (#5871). Unconfirmed, the
    // report is kept as an unsent one. `null`: parent was Cloud, absent, or moving, so `guestMark` wasn't asked.
    const steered = owned && !behind && !unsent ? await this.children.steeredHome(saved.threadId).catch(() => undefined) : null;
    const teleporting = Boolean(owned) && !behind && steered !== true && this.children.teleportingParent(saved.threadId);
    // A Local parent hears once the child's edits are in its repo, so the report waits for them.
    const homing = owned !== null && !behind && !teleporting && steered === false && this.children.edits(saved.threadId, turn, owned) !== null;
    const localAfter = () => { const p = this.children.reportedParent(this.rt.host.getThread(saved.threadId)); return Boolean(p && !isCloudThread(p)); };
    const uncheckedLocal = owned !== null && !behind && !unsent && !teleporting && steered === null && localAfter();
    const held = owned && (behind || unsent || teleporting || homing || uncheckedLocal || steered === undefined) ? owned : null;
    if (held) await this.children.reports.hold(saved.threadId, held, turn, cause);
    const receipt = fresh && record.kind === "receipt" ? record.data as { request_id?: string; command?: string; state?: string; input?: { keep_paused?: boolean } } : null;
    if (receipt?.state === "accepted" && receipt.command === "stop") {
      this.rt.state(saved.threadId).stopReceipt = { session: record.session_id, at: Date.now() };
      // Core's own stop (state.rs `LOGIN_PAUSE`): OpenAI refused this sandbox's Codex login, but home's may still work.
      const loginPaused = receipt.request_id?.startsWith("login_stop_");
      this.rt.threadStates.set(saved.threadId, { ...state(), loginPaused });
      if (loginPaused && acts(record) && this.rt.isHome(saved.threadId)) this.hooks.healCodex();
    }
    if (receipt?.state === "accepted" && receipt.command === "resume" && !receipt.input?.keep_paused) this.rt.state(saved.threadId).stopReceipt = undefined;
    const turnReceipt = record.kind === "receipt" ? z.object({ request_id: z.string(), command: z.string(), state: z.string() }).safeParse(record.data) : null;
    if (turnReceipt?.success) {
      // Home is the computer whose tag is on the latest app prompt; the turn's own tag says who notifies for it.
      const { request_id: request, command: kind, state: step } = turnReceipt.data, tag = tagOf(request);
      if (tag && step === "accepted" && ["prompt", "steer", "edit", "rewind"].includes(kind) && tag !== state().home) this.rt.threadStates.set(saved.threadId, { ...state(), home: tag });
      if (["prompt", "auto", "rewind", "compact"].includes(kind) && !["accepted", "cancelled"].includes(step)) {
        this.rt.host.markTurnElsewhere(saved.threadId, !this.rt.ownsTurn(saved.threadId, request));
      }
      // The website's word that the sandbox was resized, or that the user said no (web/lib/sandbox-resize.ts).
      if (request.startsWith("resize_")) closeMemoryOffer(this.rt.host.db, saved.threadId);
    }
    const archive = record.kind === "archive" && fresh;
    const homeArchive = archive && acts(record) && this.rt.isHome(saved.threadId);
    // Shared children have no website row. Even on replay or another computer, mirror Core locally without a cascade.
    const mirrorArchive = homeArchive ? (record.data as { user?: unknown } | null)?.user === true
      : archive && shared && record.session_id.startsWith("cr_child_");
    // Read before saving the cursor so a failed status check can retry.
    const mirroredArchive = mirrorArchive ? await this.hooks.currentUserArchive(saved, client, record.session_id, signal) : null;
    if (mirrorArchive && signal.aborted) return null;
    const eventTypes = projectRecord(this.rt.host.db, saved.threadId, record, outage, this.rt.host.liveStreamBuffer);
    // Past history the website only showed, progress is saved as each record is handled (projectRecord saves the
    // cursor otherwise), so a detach right after an action (an archive) never repeats it on the next connect.
    const nextHandled = Math.max(handled, record.sequence);
    if (marker !== null && state().history) this.rt.threadStates.set(saved.threadId, { ...state(), history: nextHandled >= shownTo ? undefined : { ...state().history!, from: nextHandled } });
    setProjecting(false);
    this.checkKilled(saved.threadId, record, eventTypes);
    if (!noise(record)) this.rt.state(saved.threadId).catchUpTries = 0;
    // Like a Local turn's end (turn-completed-events.ts): the finished messages hold their full text, so their
    // streamed pieces go. Cloud never did this, and its threads kept every piece.
    if (ended) {
      try { this.rt.host.pruneEvents("idle", saved.threadId); } catch (error) { this.rt.host.warn("A finished Cloud turn's streamed pieces could not be cleared", error, { threadId: saved.threadId }); }
      this.rt.refreshGitStatus(saved.threadId);
    }
    // One behind a queued one, or for a moving parent, goes now; one whose check just failed waits for the retry.
    if (held) this.children.reports.wait(behind || teleporting || homing || uncheckedLocal);
    else if (owned) {
      if (steered === false) this.children.tellLocalParent(saved.threadId, owned, turn, cause);
      else if (steered === null && localAfter()) void this.children.reports.hold(saved.threadId, owned, turn, cause).then(() => this.children.reports.wait(true), () => {});
      this.children.reports.retryKept();
    }
    if (record.kind === "parent_tell" && fresh && acts(record)) this.children.tellParent(saved.threadId, record.data);
    const replies = ended ? this.rt.host.getTurnOutputs(saved.threadId, turn) : [];
    if (replies.length) void saveCloudImages(this.rt.host.deps, saved.threadId, replies).catch((error: unknown) => this.rt.host.warn("Chat images could not be saved", error, { threadId: saved.threadId }));
    if (mirroredArchive) this.rt.sync.local?.archive(mirroredArchive);
    // Agents archive their own thread with `room-cli thread archive --self`; like renames, this applies on reconnect,
    // on home. With Core reporting it, the website archives the thread, and home archives its children once the
    // website's list shows that (cascade). Core holds the report while any other session in the sandbox is open (a side
    // chat, or a child an older Core kept: `kept_live`), so then home archives them here at once.
    if (homeArchive && !mirrorArchive) {
      const kept = z.object({ kept_live: z.array(z.string()) }).catch({ kept_live: [] }).parse(record.data).kept_live;
      const others = bindings(this.rt.host.db).some((b) => b.coreUrl === saved.coreUrl && b.threadId !== saved.threadId && !this.rt.host.getThread(b.threadId)?.archivedAt && !this.rt.host.getThread(b.threadId)?.deletedAt);
      if (owed(record) && !kept.length && !others) this.rt.threadStates.set(saved.threadId, { ...state(), cascade: [] });
      else this.rt.host.hooks.archiveRequest?.(saved.threadId);
    }
    if (move && move.success) this.rt.host.hooks.moveRequest?.(saved.threadId, move.data.project);
    if (teleportLocal) this.rt.host.hooks.teleportLocalRequest?.(saved.threadId, { expired: teleportLocalExpired });
    if (record.kind === "deepapi_request" && fresh && acts(record) && this.rt.isHome(saved.threadId)) {
      const request = z.object({ id: z.string(), card: z.string().uuid() }).safeParse(record.data);
      if (request.success && /^consent_[0-9a-f]{24}$/.test(request.data.id)) {
        const { id, card } = request.data;
        void this.hooks.deepapiConsent(saved.threadId, card, signal).catch(() => false)
          .then(output => client.answerChild(record.session_id, id, { output })).catch(() => {});
      }
    }
    if (record.kind === "secret_request") this.rt.secrets.follow(client, saved.threadId, record);
    if (record.kind === "computer_pick") this.rt.computerPicks.follow(client, saved.threadId, record);
    if (record.kind === "mac_access_request") this.rt.computerPicks.followMacAccess(client, saved.threadId, record);
    if (record.kind === "access_unlock_request") this.rt.computerPicks.followAccessUnlock(client, saved.threadId, record);
    if (record.kind === "gpu_request" && fresh && acts(record)) this.rt.gpuApprovals.follow(saved.threadId, record);
    if (record.kind === "sandbox_resize_request" && fresh && acts(record)) {
      // The agent asks for more itself: its card replaces our chip.
      closeMemoryOffer(this.rt.host.db, saved.threadId);
      this.rt.gpuApprovals.followResize(saved.threadId, record);
    }
    if (record.kind === "hosted_deploy" && fresh && acts(record)) {
      // Its agent controls Core, so the record may name any site: only its slug counts. The tab loads with no click, in
      // the personal browser profile, so it opens only for a site the website lists as this account's, at the
      // website's address for it (#4678). Not awaited: a slow website never holds up the thread's stream.
      const deployed = z.object({ slug: z.string().min(1) }).safeParse(record.data);
      if (deployed.success) {
        void this.rt.sandboxes.hosting({ action: "list" }).then((reply) => {
          const site = z.object({ sites: z.array(hostedSiteSchema) }).parse(reply).sites.find((s) => s.slug === deployed.data.slug);
          if (site) show(() => openHostedBrowserTab(this.rt.host.db, (id, revealTabId) => this.rt.host.notifyThread(id, ["tabs-changed"], { revealTabId }), saved.threadId, site));
        }).catch((error: unknown) => this.rt.host.warn("A deployed site's tab could not be opened", error, { threadId: saved.threadId }));
      }
    }
    this.rt.setConnectionIssue(saved.threadId, "replay");
    if (record.kind === "rewind" || record.kind === "context_cleared") this.rt.host.notifyThread(saved.threadId, ["history-rewritten"]);
    if (record.kind === "storage_recovered") this.rt.state(saved.threadId).disk = undefined;
    // The agent died for lack of memory (Core sets this); its next turn clears it.
    if (record.kind === "state") {
      const data = record.data as { state?: unknown; out_of_memory?: unknown };
      if (data.out_of_memory === true) this.rt.state(saved.threadId).outOfMemory = true;
      else if (data.state === "running") this.rt.state(saved.threadId).outOfMemory = false;
      this.rt.state(saved.threadId).agentWaking = data.state === "resuming";
      this.rt.state(saved.threadId).commandWaiting = false; // Also when Core restarted under a waiting command.
    }
    if (record.kind === "command_waiting") this.rt.state(saved.threadId).commandWaiting = (record.data as { waiting?: unknown } | null)?.waiting === true;
    if (record.kind === "storage_warning" || record.kind === "storage_pause") this.noteDisk(saved.threadId, client, record.data);
    this.rt.notify(saved.threadId, eventTypes, ["state", "receipt", "native_identity", "background_task", "context_cleared", "session_reset", "storage_warning", "storage_pause", "storage_recovered"].includes(record.kind));
    return nextHandled;
  }

  /** The command a new record ended may be one our memory guard killed. Not awaited: the check asks the sandbox. */
  private checkKilled(threadId: string, record: SessionRecord | undefined, eventTypes: readonly ThreadEventType[]): void {
    const ended = eventTypes.find((type) => type === "item/completed" || type === "item/backgroundTask/completed");
    if (!ended || !record || record.sequence <= (this.rt.threadStates.get(threadId)?.actFrom ?? Infinity)) return;
    void checkMemoryKill(this.rt, threadId, ended).catch((error: unknown) => this.rt.host.warn("A killed command could not be checked", error, { threadId }));
  }

  /** Logs why a Cloud thread's stream broke, once per distinct reason, since it reopens every delivery tick. */
  private streamBroke(threadId: string, error: unknown): void {
    const reason = error instanceof Error ? error.message : String(error);
    const entry = this.rt.state(threadId);
    if (entry.streamError === reason) return;
    entry.streamError = reason;
    this.rt.host.warn("Cloud thread stream broke", error, { threadId });
  }
}
