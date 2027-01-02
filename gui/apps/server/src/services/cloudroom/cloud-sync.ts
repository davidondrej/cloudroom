// Cloud threads on every computer (#237, docs/scopes/cloud-threads.md App 1–3). The website lists the account's Cloud
// threads by change. This computer follows that list: it adopts the open ones it lacks and applies each change through
// the same local functions as a click, quietly, so nothing goes back. It never writes shared state from this copy.
import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { and, eq, isNotNull, isNull } from "drizzle-orm";
import { z } from "zod";
import type { Thread } from "@cloudroom/domain";
import { cloudroomThreads, createEventId, createRemoteProject, events, createThread, getProject, getThread, pinThread, projects, setThreadExecutionOverride, threads, unpinThread, updateThread } from "@cloudroom/db";
import { DIRECTOR_PLUGIN_ID, EXPERIMENT_TAG, reasoningLevelSchema, THREAD_HARNESS_SWITCH_OPERATION, threadScope } from "@cloudroom/domain";
import type { AppDeps } from "../../types.js";
import { emitPluginThreadCreated } from "../plugins/plugin-thread-events.js";
import { NotificationBuffer } from "../lib/notification-buffer.js";
import { copyThreadAttachmentsToProject } from "../projects/attachments.js";
import { appendThreadEventInTransaction } from "../threads/thread-events.js";
import { CloudroomConnectionError, CloudroomError } from "./client.js";
import { ELSEWHERE, type CloudThreadStates } from "./cloud-threads.js";
import { isCloudProvider } from "./events.js";
import { cloudRepository } from "./project-copy.js";
import { automaticReasoning, LOOPS_PLUGIN_ID } from "./protocol.js";
import { SANDBOX_PREFIX, type SandboxDirectory, type ThreadChange } from "./sandboxes.js";
import { binding, commands, coreInUse, localTeleports, saveBinding } from "./store.js";

/** A row's tag here (`originPluginId`): the app shows an experiment's flask, and the Director scan skips Loop runs. */
const tagOf = (row: ThreadChange) => row.experiment ? EXPERIMENT_TAG : row.loop ? LOOPS_PLUGIN_ID : null;

/** What the sync needs from the Cloud service (commands.ts). */
export interface SyncHost {
  readonly sandboxes: SandboxDirectory;
  readonly threadStates: CloudThreadStates;
  /** This install's tag. */
  me(): Promise<string>;
  quietly<T>(threadId: string | null, apply: () => T): T;
  isHome(threadId: string): boolean;
  restoredSince(threadId: string, at: number): boolean;
  detach(threadId: string): void;
  adopted(threadId: string, awake: boolean): void;
  resendLabel(threadId: string, change: string): void;
  inArchiveOrder?: <T>(key: string, fn: () => Promise<T>) => Promise<T>;
  archiveDeferred?: (threadId: string) => boolean;
  archiveRequest?: (threadId: string, websiteHasIt?: boolean) => void;
}

const syncSchema = z.object({
  /** The account this state belongs to: another account starts over. */
  account: z.string().nullable().default(null),
  /** The list's cursor after the last page applied; a failed page is asked again. */
  cursor: z.string().nullable().default(null),
  /** The first sync hasn't finished: it repairs archives older apps made only here. */
  first: z.boolean().default(true),
  /** Rows waiting for their parent, by parent (at most 2,000, oldest dropped). */
  deferred: z.record(z.string(), z.array(z.unknown())).default({}),
  /** Threads deleted here that the website hasn't listed as deleted yet: never adopted back. */
  deleted: z.array(z.string()).default([]),
  /** Sandbox-owning threads deleted here whose website remove call has not yet succeeded (legacy flat list, migrated on load). */
  pendingDeletes: z.array(z.string()).default([]),
  /** Sandbox-owning threads deleted here per owning account whose website remove call has not yet succeeded. */
  pendingDeletesByAccount: z.record(z.string(), z.array(z.string())).default({}),
  /** Sandbox-owning threads archived here per owning account whose website archive call has not yet succeeded. */
  pendingArchivesByAccount: z.record(z.string(), z.array(z.string())).default({}),
  /** Teleport to Local moves the website hasn't saved yet (markLocal: its loops pause, its Cloud subagents stop reporting
   *  there), per owning account: thread → the Cloud session it closed. Saved before the switch, so a failed call or an
   *  app quit never loses one (#3640, #5304). */
  pendingLocalByAccount: z.record(z.string(), z.record(z.string(), z.string())).default({}),
  /** The website's project ID → this computer's, for projects found by repo or name. */
  projects: z.record(z.string(), z.string()).default({}),
  /** A Cloud thread's sandbox went to sleep: the row's `updated_at` when this computer first saw it asleep. */
  asleep: z.record(z.string(), z.string()).default({}),
  /** Label changes the website didn't take yet, sent again for an hour from the change (the last to arrive wins). */
  labels: z.record(z.string(), z.object({ at: z.number(), changes: z.array(z.string()) })).default({}),
  /** Threads this computer saw archived on the website, or archived through it: only those come back from an open row. */
  archived: z.array(z.string()).default([]),
  /** A row that failed to apply: the list stops before it and tries again, 3 times. */
  failing: z.object({ thread: z.string(), tries: z.number() }).nullable().default(null),
  /** The first sync found no thread here: only then may it make projects (a new computer). */
  newInstall: z.boolean().nullable().default(null),
  /** Rows an updated install's first sync didn't make a project for, with their `updated_at`: the same row listed
   *  again (the list's overlap) still doesn't; one made or changed since may. */
  declined: z.record(z.string(), z.string()).default({}),
  /** The website's project IDs of projects deleted here (`cloudDeletedProjects`): their rows are never adopted. */
  deletedProjects: z.array(z.string()).default([]),
  /** The row's effort each thread last took (or saw, for one already here): only a change from it applies. */
  efforts: z.record(z.string(), z.string()).default({}),
  /** The row's `pinned_at` each thread last applied: an agent pin applies once per timestamp, so a local unpin sticks. */
  pins: z.record(z.string(), z.string()).default({}),
  /** Upgraded installs already advanced `cursor` past pins older apps ignored; backfilled once when false. */
  pinsSynced: z.boolean().default(false),
  /** Upgraded installs already advanced `cursor` past open rows whose archive failed earlier; scanned once when false. */
  archivesSynced: z.boolean().default(false),
  /** Children the user restored here under their archived parent (`--keep-parent`, Undo), by child: the parent they
   *  keep while it stays archived. Dropped once that's no longer so (`keeps`). */
  keptParents: z.record(z.string(), z.string()).default({}),
});
type SyncState = z.infer<typeof syncSchema>;

const PAUSE_MS = 5_000, FRESH_MS = 10 * 60_000, DEFERRED_MAX = 2_000, LABEL_MS = 3_600_000, RETRY_MS = 30_000, BLIP_MS = 61_000, ARCHIVE_WOKE_GRACE_MS = 5 * 60_000;
/** The week the website's awake answer names launches for (web `RUNS_WINDOW_MS`). */
const LAUNCH_WINDOW_MS = 7 * 86_400_000;
const repo = (url: string | null | undefined) => url?.toLowerCase().replace(/\.git$/, "").replace(/\/$/, "") ?? null;
const asleep = (row: ThreadChange) => row.state === "open" && (row.sandbox === "asleep" || row.sandbox === "cold");
/** A sleeping row whose sandbox ran since this computer last saw it asleep. */
const ranSince = (row: ThreadChange, state: SyncState) => {
  const seen = state.asleep[row.thread];
  return asleep(row) && (!seen || (row.woke_at !== null && Date.parse(row.woke_at) > Date.parse(seen)));
};
const isAlreadyGone = (error: unknown): boolean => {
  const status = error && typeof error === "object" && "status" in error ? Number((error as { status?: unknown }).status) : 0;
  return status === 404;
};
export function classifyArchiveError(error: unknown): "retry" | "pause" | "drop" {
  if (error instanceof CloudroomConnectionError || !(error instanceof CloudroomError)) return "retry";
  if (error.code === "cloud_paused" || error.status === 401 || error.status === 429) return "pause";
  if (error.status === null || error.status === 408 || error.status >= 500) return "retry";
  // Plain 409 without a permanent error code (e.g. "This thread changed while it was being archived. Try again.").
  if (error.status === 409 && !error.code) return "retry";
  return "drop";
}
const pendingFor = (map: Record<string, string[]>, account: string): string[] => map[account] ?? [];
const addPending = (map: Record<string, string[]>, account: string, threadId: string): boolean => {
  const list = map[account] ?? [];
  if (list.includes(threadId)) return false;
  map[account] = [...list, threadId];
  return true;
};
const dropPending = (map: Record<string, string[]>, account: string, threadId: string): boolean => {
  const list = map[account];
  if (!list?.includes(threadId)) return false;
  const next = list.filter((id) => id !== threadId);
  if (next.length) map[account] = next;
  else delete map[account];
  return true;
};
const cleanPendingMap = (raw: Record<string, string[]>): Record<string, string[]> => {
  const out: Record<string, string[]> = {};
  for (const [owner, ids] of Object.entries(raw)) if (ids.length) out[owner] = [...new Set(ids)];
  return out;
};
const waitUnref = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref());
/** Asleep or cold since, per thread, for the Thread cleanup loop (`room-cli thread list --json`). */
export const asleepSince = new Map<string, string>();

export class CloudSync {
  /** The local parts of a user's archive, restore and delete, set by routes.ts; none of them calls the website. */
  local?: { archive(thread: Thread): Thread | null; unarchive(thread: Thread): void; remove(thread: Thread): void };
  private loaded?: Promise<SyncState>;
  private writing: Promise<void> = Promise.resolve();
  private running: Promise<void> | null = null;
  private queued = false;
  private lastRun = 0;
  private soon: ReturnType<typeof setTimeout> | null = null;
  private recheck: ReturnType<typeof setInterval> | null = null;
  private tunnel = false;
  private stopped = false;
  /** Threads that ran and slept since this computer last saw them asleep, newest last. Their last messages may be missing
   *  here, so the tick reads them (delivery-pick.ts `catchUp`), at most `tries` times. `check`: the awake check the last
   *  failed read came after. */
  readonly behind = new Map<string, { wokeAt: number; tries: number; check?: number }>();
  private every = { up: 3_600_000, down: 600_000 };
  private readonly removing = new Set<string>();
  private readonly archiving = new Set<string>();
  private localPass: Promise<{ threadId: string; error: unknown } | null> | null = null;
  private localSoon: ReturnType<typeof setTimeout> | null = null;
  /** Kept parents `keptParent` holds before it reads the state: rows applied meanwhile keep them too (`keeps`). */
  private readonly keeping = new Map<string, string>();
  /** Label changes currently sending, or landed during the current sync page, so a stale row never reverts them (#6110). */
  private readonly pendingLabels = new Map<string, Map<string, { inflight: number; sentSeq: number }>>();
  private syncSeq = 0;
  private flushingDeletes: Promise<void> | null = null;
  private flushingArchives: Promise<void> | null = null;
  private reflushArchives = false;
  private tag = "";
  private pinBackfillUnsupported = false;
  private archiveBackfillUnsupported = false;
  private pinsPushed = false;
  constructor(private readonly deps: Pick<AppDeps, "db" | "hub" | "config"> & Partial<Pick<AppDeps, "logger">>, private readonly host: SyncHost) {}

  private loadedFor: string | null = null;
  /** The state for the signed-in account; another account's is dropped, with its cursor (it lists from the start).
   *  Pending sandbox deletes stay keyed by owning account across account switches.
   *  Signed out, or the connection unreadable for a moment: none, and nothing is loaded, reset or saved. */
  private async state(): Promise<SyncState | null> {
    const account = (await this.host.sandboxes.account().catch(() => null))?.userId ?? null;
    if (!account) return null;
    if (this.loaded && this.loadedFor !== account) this.loaded = undefined;
    this.loadedFor = account;
    return this.loaded ??= this.writing
      .then(() => readFile(join(this.deps.config.dataDir, "cloudroom-thread-sync.json"), "utf8"))
      .then((text) => syncSchema.parse(JSON.parse(text)))
      // Missing, or damaged (NUL bytes after a power loss, #3734): start over, as a new computer would.
      .catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.logger?.warn({ error: error instanceof Error ? error.name : typeof error }, "Cloud thread list state unreadable: starting over"); // Never the message: it can quote the file.
        return syncSchema.parse({});
      })
      .then((saved) => {
        const pendingDeletesByAccount = cleanPendingMap(saved.pendingDeletesByAccount);
        if (saved.account && saved.pendingDeletes.length) {
          pendingDeletesByAccount[saved.account] = [...new Set([...(pendingDeletesByAccount[saved.account] ?? []), ...saved.pendingDeletes])];
        }
        const pendingArchivesByAccount = cleanPendingMap(saved.pendingArchivesByAccount);
        const state = saved.account === account
          ? { ...saved, pendingDeletes: [], pendingDeletesByAccount, pendingArchivesByAccount }
          : syncSchema.parse({ account, pendingDeletesByAccount, pendingArchivesByAccount, pendingLocalByAccount: saved.pendingLocalByAccount });
        asleepSince.clear();
        for (const [id, at] of Object.entries(state.asleep)) asleepSince.set(id, at);
        return state;
      });
  }
  /** `strict` rejects when the write failed; otherwise it is only logged. */
  private save(strict = false): Promise<void> {
    const path = join(this.deps.config.dataDir, "cloudroom-thread-sync.json"), loaded = this.loaded;
    if (!loaded) return this.writing;
    const write = this.writing.then(async () => {
      const temporary = `${path}.${randomUUID()}`;
      try {
        await writeFile(temporary, JSON.stringify(await loaded), { mode: 0o600, flag: "wx" });
        await rename(temporary, path);
      } finally { await rm(temporary, { force: true }); }
    });
    this.writing = write.catch((error: unknown) => this.deps.logger?.warn({ error: String(error) }, "Cloud thread list state not saved"));
    return strict ? write : this.writing;
  }

  start(): void {
    this.stopped = this.pinsPushed = false;
    this.schedule();
    void this.run();
  }
  stop(): void {
    this.stopped = true;
    this.behind.clear();
    if (this.soon) clearTimeout(this.soon);
    if (this.recheck) clearInterval(this.recheck);
    if (this.localSoon) clearTimeout(this.localSoon);
    this.soon = this.recheck = this.localSoon = null;
  }
  /** The relay's signal, a reconnect (`tunnel` says which way), or a change Core reported: at most one list every 5 s. */
  changed(tunnel?: boolean): void {
    if (tunnel !== undefined && tunnel !== this.tunnel) { this.tunnel = tunnel; this.schedule(); }
    // A signal or a reconnect lists now, whatever a failed try left waiting.
    if (tunnel) this.failures = 0;
    if (this.soon) clearTimeout(this.soon);
    this.soon = null;
    this.later(Math.max(0, this.lastRun + PAUSE_MS - Date.now()));
  }
  /** One list waits at a time. */
  private later(ms: number): void {
    if (!this.stopped) (this.soon ??= setTimeout(() => { this.soon = null; void this.run(); }, ms)).unref?.();
  }
  private failures = 0;
  /** A list that failed is tried again by itself: after 5 s, then twice as long each time, 5 times at most. */
  private retry(): void {
    if (!this.soon && this.failures < 5) this.later(PAUSE_MS * 2 ** this.failures++);
  }
  /** Every `recheck_ms` with the tunnel up, `recheck_offline_ms` without: signals may have been missed. */
  private schedule(): void {
    if (this.recheck) clearInterval(this.recheck);
    this.recheck = setInterval(() => void this.run(), this.tunnel ? this.every.up : this.every.down);
    this.recheck.unref?.();
  }
  /** One list in flight, one queued. */
  run(): Promise<void> {
    if (this.running) { this.queued = true; return this.running; }
    this.running = (async () => {
      try {
        do { this.queued = false; this.lastRun = Date.now(); await this.once(); } while (this.queued);
      } catch (error) { this.deps.logger?.warn({ error: error instanceof Error ? error.message : String(error) }, "Cloud threads could not be listed"); this.retry(); }
      finally { this.running = null; this.prunePendingLabels(); }
    })();
    return this.running;
  }

  private async once(): Promise<void> {
    const account = (await this.host.sandboxes.account().catch(() => null))?.userId;
    if (!account) return;
    const preState = await this.state();
    if (preState && pendingFor(preState.pendingDeletesByAccount, account).length) this.kickPendingDeletes(account, preState);
    if (preState && pendingFor(preState.pendingArchivesByAccount, account).length) this.kickPendingArchives(account, preState);
    const movedBeforeSync = preState?.pendingLocalByAccount[account] ? { ...preState.pendingLocalByAccount[account] } : null;
    if (movedBeforeSync) this.kickMovesToLocal();
    const follows = await this.host.sandboxes.followsThreads(true);
    if (follows === null) {
      this.deps.logger?.warn("Cloud threads not listed: the website didn't answer whether it lists them");
      // Asked again soon, then every minute, not only at the next signal or the hourly recheck (#1655). A list queued
      // behind this one waits for that too, rather than asking a website that just didn't answer.
      this.queued = false;
      this.retry();
      this.later(BLIP_MS);
    }
    if (follows !== true) return;
    this.tag = await this.host.me();
    const state = await this.state();
    if (!state) return;
    // Only a computer with no thread at all when its first sync starts makes projects on it (#237, a new computer).
    if (state.first && state.newInstall === null) state.newInstall = !this.deps.db.select({ id: threads.id }).from(threads).limit(1).get();
    for (const [threadId, unsent] of Object.entries(state.labels)) {
      if (Date.now() - unsent.at > LABEL_MS) delete state.labels[threadId];
      else for (const change of unsent.changes) this.host.resendLabel(threadId, change);
    }
    for (let more = true; more;) {
      this.asked = Date.now();
      this.syncSeq += 1;
      const page = await this.host.sandboxes.threads(state.cursor), buffer = new NotificationBuffer(), first = state.first;
      // Another account signed in meanwhile: this page is the old account's.
      if ((await this.host.sandboxes.account().catch(() => null))?.userId !== account || state !== await this.state()) return;
      if (page.recheck_ms !== this.every.up || page.recheck_offline_ms !== this.every.down) { this.every = { up: page.recheck_ms, down: page.recheck_offline_ms }; this.schedule(); }
      let stopAt: string | null | undefined;
      const movedAttachments: { threadId: string; sourceProjectId: string; targetProjectId: string }[] = [];
      const awakeThreads: string[] = [];
      this.host.quietly(null, () => {
        for (const [index, row] of page.threads.entries()) {
          try {
            const ran = !first && ranSince(row, state);
            this.apply(row, state, buffer, first, movedAttachments, movedBeforeSync);
            if (!first && row.state === "open" && row.sandbox === "awake") awakeThreads.push(row.thread);
            if (ran) this.noteBehind(row);
            if (state.failing?.thread === row.thread) state.failing = null;
          } catch (error) {
            this.deps.logger?.warn({ threadId: row.thread, error: error instanceof Error ? error.message : String(error) }, "A Cloud thread could not be applied");
            // The list stops before a row that failed and asks for it again next time, 3 times at most.
            const tries = state.failing?.thread === row.thread ? state.failing.tries + 1 : 1;
            if (tries < 3) {
              state.failing = { thread: row.thread, tries };
              const before = page.threads[index - 1];
              stopAt = before ? `${before.updated_at}~${before.thread}` : state.cursor;
              break;
            }
            state.failing = null;
          }
        }
        if (movedAttachments.length === 0) buffer.flushInto(this.deps.hub);
      });
      await this.flushMovedAttachments(buffer, movedAttachments);
      if (awakeThreads.length) this.host.sandboxes.noteRemoteAwake?.(awakeThreads);
      if (stopAt !== undefined) {
        state.cursor = stopAt;
        await this.save();
        // Tried again by itself shortly, not only at the next signal or recheck.
        setTimeout(() => void this.run(), RETRY_MS).unref?.();
        return;
      }
      state.cursor = page.next;
      more = page.more;
      if (!more) {
        if (state.first) { state.pinsSynced = true; state.archivesSynced = true; }
        state.first = false;
      }
      await this.save();
    }
    this.failures = 0;
    // Kept parents not saved yet, and ones whose child or parent changed with no row since (a restore, a Teleport, a
    // delete): saved, or ended, here.
    const unsaved = this.keeping.size > 0, kept = Object.keys({ ...state.keptParents, ...Object.fromEntries(this.keeping) });
    if (kept.filter((id) => !this.keeps(state, id)).length || unsaved) await this.save();
    // Never with the row's values, and a failing logger never stops the sync.
    if (this.unknownAgent === "seen") {
      this.unknownAgent = "warned";
      try { this.deps.logger?.warn("A Cloud thread uses an agent this version of Cloudroom doesn't know, so it isn't shown here. Update Cloudroom."); } catch { /* the log only */ }
    }
    if (!state.first && !state.pinsSynced) await this.backfillPins(account, state, movedBeforeSync);
    if (!state.first && !this.pinsPushed) await this.pushLocalPins(account, state);
    if (!state.first && !state.archivesSynced) await this.backfillArchives(account, state);
    await this.cascadeMissed();
    if (pendingFor(state.pendingArchivesByAccount, account).length) this.kickPendingArchives(account, state);
  }

  /** Loop runs and subagents are many and rarely opened, so unless pinned, a click reads theirs. */
  private noteBehind(row: ThreadChange): void {
    const thread = getThread(this.deps.db, row.thread);
    if (!thread || (!thread.pinnedAt && (row.loop || thread.parentThreadId))) return;
    this.behind.delete(row.thread);
    this.behind.set(row.thread, { wokeAt: Date.parse(row.woke_at ?? ""), tries: 3 });
  }

  /** Upgraded installs already advanced `cursor` past pins older apps ignored: fetch pinned rows once without moving
   *  `cursor`, so sleeping threads pinned before the upgrade still pin on wake. */
  private async backfillPins(account: string, state: SyncState, movedBeforeSync?: Record<string, string> | null): Promise<void> {
    if (this.pinBackfillUnsupported) return;
    let cursor: string | null = null;
    try {
      for (let more = true; more;) {
        this.asked = Date.now();
        this.syncSeq += 1;
        const page = await this.host.sandboxes.threads(cursor, { pinnedOnly: true });
        if ((await this.host.sandboxes.account().catch(() => null))?.userId !== account || state !== await this.state()) return;
        const buffer = new NotificationBuffer();
        const movedAttachments: { threadId: string; sourceProjectId: string; targetProjectId: string }[] = [];
        let failed = false;
        this.host.quietly(null, () => {
          for (const row of page.threads) {
            try {
              this.apply(row, state, buffer, false, movedAttachments, movedBeforeSync);
            } catch (error) {
              failed = true;
              this.deps.logger?.warn({ threadId: row.thread, error: error instanceof Error ? error.message : String(error) }, "A pinned Cloud thread could not be backfilled");
            }
          }
          if (movedAttachments.length === 0) buffer.flushInto(this.deps.hub);
        });
        await this.flushMovedAttachments(buffer, movedAttachments);
        if (failed) { await this.save(); return; }
        cursor = page.next;
        more = page.more;
      }
      state.pinsSynced = true;
      await this.save();
    } catch (error) {
      const status = error && typeof error === "object" && "status" in error ? Number((error as { status?: unknown }).status) : 0;
      if (status === 400) { this.pinBackfillUnsupported = true; return; }
      this.deps.logger?.warn({ error: error instanceof Error ? error.message : String(error) }, "Cloud thread pins could not be backfilled");
    }
  }

  /** Records a desktop-initiated pin/unpin so `applyPin` doesn't bounce it back on the next thread-changes page. */
  async notePin(threadId: string, pinnedAt: string | null): Promise<void> {
    // After a list in flight: its page may be older than this change, and must not undo it.
    await this.running;
    const state = await this.state();
    if (!state) return;
    if (pinnedAt) state.pins[threadId] = pinnedAt; else delete state.pins[threadId];
    await this.save();
  }

  /** Once per app run, after the list: sends each pin made here that the website doesn't have, so every device and
   *  rolling disk expiry see it. One whose label was lost (offline for over an hour, or made before 2026-12-16 with a
   *  new thread) gets there this way. */
  private async pushLocalPins(account: string, state: SyncState): Promise<void> {
    const pinned = this.deps.db.select({ id: threads.id, pinnedAt: threads.pinnedAt, coreUrl: cloudroomThreads.coreUrl })
      .from(threads).innerJoin(cloudroomThreads, eq(cloudroomThreads.threadId, threads.id))
      .where(and(isNotNull(threads.pinnedAt), isNull(threads.archivedAt), isNull(threads.deletedAt))).all()
      .filter((row) => row.coreUrl === SANDBOX_PREFIX + row.id && row.pinnedAt !== null);
    try {
      for (const row of pinned) {
        if ((await this.host.sandboxes.account().catch(() => null))?.userId !== account || state !== await this.state()) return;
        // One the website has, whatever its timestamp, is left alone: two computers would send theirs in turns.
        if (state.pins[row.id]) continue;
        const iso = new Date(row.pinnedAt!).toISOString();
        if (await this.host.sandboxes.label(row.id, { v: 2, pinned_at: iso })) state.pins[row.id] = iso;
      }
      this.pinsPushed = true;
      await this.save();
    } catch (error) {
      const status = error && typeof error === "object" && "status" in error ? Number((error as { status?: unknown }).status) : 0;
      if (status === 400) { this.pinsPushed = true; return; }
      this.deps.logger?.warn({ error: error instanceof Error ? error.message : String(error) }, "Local Cloud thread pins could not be pushed");
    }
  }

  /** The pin belongs to the thread (ADR 20261216-204144): a pin applies once per timestamp, and one unpinned elsewhere
   *  since this computer saw it pinned is unpinned here, unless a pin made here still waits to be sent. Marks seen only
   *  after SQLite commits, so a failed write retries. */
  private applyPin(row: ThreadChange, state: SyncState, buffer: NotificationBuffer, threadId: string): Thread | null {
    const seen = state.pins[threadId];
    if (!row.pinned_at && seen && !this.labelPending(threadId, "pin", state)) {
      const unpinned = unpinThread(this.deps.db, buffer, { threadId });
      delete state.pins[threadId];
      return unpinned;
    }
    if (!row.pinned_at || row.pinned_at === seen || (seen && Date.parse(row.pinned_at) === Date.parse(seen))) return null;
    let pinned: Thread | null = null;
    if (row.state === "open" && !getThread(this.deps.db, threadId)?.archivedAt) {
      const at = Date.parse(row.pinned_at);
      pinned = pinThread(this.deps.db, buffer, { threadId, ...(Number.isFinite(at) ? { pinnedAt: at } : {}) });
    }
    state.pins[threadId] = row.pinned_at;
    return pinned;
  }

  private async flushMovedAttachments(
    buffer: NotificationBuffer,
    movedAttachments: readonly { threadId: string; sourceProjectId: string; targetProjectId: string }[],
  ): Promise<void> {
    if (movedAttachments.length === 0) return;
    await Promise.all(
      movedAttachments.map((move) => copyThreadAttachmentsToProject(this.deps, move)),
    );
    this.host.quietly(null, () => buffer.flushInto(this.deps.hub));
  }

  /** When the page being applied was asked for. */
  private asked = 0;
  /** One row, by itself: adopt it, or bring this computer's copy in line. */
  private apply(
    row: ThreadChange,
    state: SyncState,
    buffer: NotificationBuffer,
    first: boolean,
    movedAttachments?: { threadId: string; sourceProjectId: string; targetProjectId: string }[],
    movedBeforeSync?: Record<string, string> | null,
  ): void {
    if (row.state === "deleted") {
      state.deleted = state.deleted.filter((id) => id !== row.thread);
      if (state.account) {
        dropPending(state.pendingDeletesByAccount, state.account, row.thread);
        dropPending(state.pendingArchivesByAccount, state.account, row.thread);
      }
    }
    if (ranSince(row, state)) state.asleep[row.thread] = row.updated_at;
    if (asleep(row)) asleepSince.set(row.thread, state.asleep[row.thread]!);
    else { delete state.asleep[row.thread]; asleepSince.delete(row.thread); }
    const thread = getThread(this.deps.db, row.thread);
    if (!thread) {
      // A top-level launch (from a Cloud thread or the phone) archived before this computer saw it shows archived, from
      // the last week (#1072). Loop runs and other archived rows stay out.
      const late = row.state === "archived" && /^cr_(launch|phone)_/.test(row.session) && !row.loop && !row.parent && Date.now() - Date.parse(row.created_at) < LAUNCH_WINDOW_MS;
      // A moved-to-Local thread deleted before markLocal landed must not re-adopt its old Cloud session (#5304).
      const movedOldSession =
        (state.account !== null && state.pendingLocalByAccount[state.account]?.[row.thread] === row.session)
        || movedBeforeSync?.[row.thread] === row.session;
      if ((row.state === "open" || late) && !state.deleted.includes(row.thread) && !movedOldSession) this.adopt(row, state, buffer);
      // Then archived here only: no cascade and nothing sent, so a child that waited for it stays open, at the top level.
      const adopted = late ? getThread(this.deps.db, row.thread) : null;
      if (adopted) {
        if (!state.archived.includes(adopted.id)) state.archived.push(adopted.id);
        this.local?.archive(adopted);
      }
      return;
    }
    const saved = binding(this.deps.db, thread.id), known = this.host.threadStates.get(thread.id);
    // A Local thread under this ID moved here (Teleport to Local); a deleted one stays deleted.
    if (thread.executionTarget !== "cloud" || !saved || thread.deletedAt) return;
    // A row on a session this thread left (an answer that crossed a switch made here) is old in every field.
    if (known?.before?.includes(row.session)) return;
    // Moved to a computer, or deleted, on the session this thread is on: a later session (Teleport back to Cloud) isn't.
    if (row.state === "deleted" || row.state === "local") {
      if (row.session !== saved.sessionId) return;
      this.host.sandboxes.cancelTransferWake(thread.id);
      if (state.account) dropPending(state.pendingArchivesByAccount, state.account, thread.id);
      this.host.detach(thread.id);
      this.local?.remove(thread);
      this.host.threadStates.set(thread.id, null);
      return;
    }
    // The user restored it here and the website hadn't taken that when it read this row: the restore wins. Archiving
    // it again closed the thread under the user, and the open row that followed left it closed.
    if (row.state === "archived" && !this.host.restoredSince(thread.id, this.asked)) {
      this.host.sandboxes.cancelTransferWake(thread.id);
      if (!state.archived.includes(thread.id)) state.archived.push(thread.id);
      if (state.account) dropPending(state.pendingArchivesByAccount, state.account, thread.id);
      const pending = this.host.threadStates.get(thread.id);
      // An agent archived it on home: every thread under it goes too.
      if (pending?.cascade && this.host.isHome(thread.id) && !thread.archivedAt) {
        this.host.threadStates.set(thread.id, { ...pending, cascade: undefined });
        this.host.archiveRequest?.(thread.id, true);
      } else if (!thread.archivedAt && this.host.isHome(thread.id) && this.openChildren(thread.id)) {
        // Archived while home was off: its agent may have archived it, a record home never streamed. After this page,
        // home reads that record and archives the threads under it (cascadeMissed).
        this.missed.add(thread.id);
      } else if (!thread.archivedAt) this.local?.archive(thread);
    }
    if (row.state === "open" && thread.archivedAt) {
      // Only an archive the website had is undone by an open row: a restore. One it never got (busy, offline, or a side
      // chat kept the sandbox) stays archived, and is queued to re-send unless it woke well after the archive.
      if (state.archived.includes(thread.id)) {
        state.archived = state.archived.filter((id) => id !== thread.id);
        this.local?.unarchive(thread);
      } else if (state.account && this.shouldRepairArchive(row, thread.archivedAt, saved.coreUrl, state)) {
        addPending(state.pendingArchivesByAccount, state.account, thread.id);
      }
    }
    // A change made here that the website hasn't taken yet wins over the row. The website shows an untitled thread's
    // fallback (its first words), which is no title: taking it would stop the generated one.
    const fallbackOnly = thread.title === null && row.title === thread.titleFallback;
    if (row.title && row.title !== thread.title && !fallbackOnly && !this.labelPending(thread.id, "title", state)) updateThread(this.deps.db, buffer, thread.id, { title: row.title });
    const parent = this.labelPending(thread.id, "parent", state) ? undefined : this.parentOf(row, state, thread);
    if (parent !== undefined && parent !== thread.parentThreadId) {
      this.host.sandboxes.cancelTransferWake(thread.id);
      updateThread(this.deps.db, buffer, thread.id, { parentThreadId: parent });
    }
    const project = this.labelPending(thread.id, "project", state) ? null : this.project(row, state);
    if (project && project !== thread.projectId) {
      this.host.sandboxes.cancelTransferWake(thread.id);
      movedAttachments?.push({ threadId: thread.id, sourceProjectId: thread.projectId, targetProjectId: project });
      updateThread(this.deps.db, buffer, thread.id, { projectId: project });
    }
    // Another computer's switch: follow the new session from here on, never back to one this thread left.
    if (row.session !== saved.sessionId) {
      this.host.sandboxes.cancelTransferWake(thread.id);
      this.host.detach(thread.id);
      saveBinding(this.deps.db, thread.id, { sessionId: row.session, startRequestId: row.session.replace(/^cr_/, ""), cursor: 0, nativeId: null, turnId: null, error: null });
      this.host.threadStates.set(thread.id, { home: null, from: null, ...known, session: row.session, actFrom: null, before: [saved.sessionId, ...known?.before ?? []].filter((id): id is string => Boolean(id)).slice(0, 5) });
    }
    if (row.harness && isCloudProvider(row.harness) && row.harness !== thread.providerId) {
      this.host.sandboxes.cancelTransferWake(thread.id);
      const nextProvider = row.harness;
      this.deps.db.transaction((tx) => {
        updateThread(tx, buffer, thread.id, { providerId: nextProvider });
        setThreadExecutionOverride(tx, { threadId: thread.id, serviceTierOverride: "default" });
        // A thread with no history here yet loads every session when opened (stream.ts `earlierSessions`); a row now
        // would skip that load. With no token events here, there is nothing for the switch to split anyway.
        if (!tx.select({ id: events.id }).from(events).where(eq(events.threadId, thread.id)).limit(1).get()) return;
        appendThreadEventInTransaction(tx, {
          threadId: thread.id,
          environmentId: thread.environmentId,
          type: "system/operation",
          scope: threadScope(),
          data: {
            operation: THREAD_HARNESS_SWITCH_OPERATION,
            operationId: createEventId(),
            status: "completed",
            message: `Switched from ${thread.providerId} to ${nextProvider}.`,
            metadata: { from: thread.providerId, to: nextProvider },
          },
        });
      });
    }
    // A model or effort picked here wins over the row until Core and the website have it; a new session always wins.
    const pickedHere = () => this.labelPending(thread.id, "model", state) || commands(this.deps.db, thread.id).some((item) => item.command === "model" && item.state === "sending");
    if (row.model && row.model !== saved.model && (row.session !== saved.sessionId || !pickedHere())) saveBinding(this.deps.db, thread.id, { model: row.model });
    // An effort the agent changed (Core reports it) or another device picked, so the next prompt uses it. Only a
    // change in the row since this computer last saw it: the row is as old as its last writer, and a thread already
    // here takes nothing on first sight. Another device's pick may still wait for Core: only a new session surely runs it.
    const seen = row.reasoning ?? "", last = state.efforts[thread.id], effort = reasoningLevelSchema.safeParse(row.reasoning), moved = row.session !== saved.sessionId;
    if (seen !== last) {
      state.efforts[thread.id] = seen;
      if (last !== undefined && effort.success && (moved || !pickedHere())) {
        if (moved) saveBinding(this.deps.db, thread.id, { reasoning: effort.data });
        setThreadExecutionOverride(this.deps.db, { threadId: thread.id, reasoningLevelOverride: effort.data });
      }
    }
    // An agent pin applies once per timestamp: a local unpin stays unpinned until an agent pins it again later.
    this.applyPin(row, state, buffer, thread.id);
    // A child its parent's record brought here, or a Loop run an older app adopted, has no tag yet.
    if (tagOf(row) && row.director !== true && thread.originPluginId === null) {
      this.deps.db.update(threads).set({ originPluginId: tagOf(row) }).where(eq(threads.id, thread.id)).run();
      buffer.notifyProject(thread.projectId, ["threads-changed"]);
    }
    // An older app adopted the account's Cloud Director as a normal visible thread: hide it once upgraded.
    if (row.director === true && thread.parentThreadId === null) {
      if (thread.originPluginId !== DIRECTOR_PLUGIN_ID) {
        this.deps.db.update(threads).set({ originPluginId: DIRECTOR_PLUGIN_ID }).where(eq(threads.id, thread.id)).run();
      }
      if (thread.visibility !== "hidden") {
        updateThread(this.deps.db, buffer, thread.id, { visibility: "hidden" });
      }
    }
  }

  /** The parent the row asks for here: null for none or a closed one, undefined to keep the current one. A child the
   *  website started stays under a session sharing its linked parent's sandbox. */
  private parentOf(row: ThreadChange, state: SyncState, thread?: Thread): string | null | undefined {
    // The user restored it here under its archived parent (#2928): it stays there while the website links that parent.
    if (thread && (state.keptParents[thread.id] || this.keeping.has(thread.id)) && this.keeps(state, thread.id, row.parent)) return undefined;
    if (!row.parent) return null;
    const parent = getThread(this.deps.db, row.parent);
    // A closed parent still open here gets its own archive from the list (and its cascade) first: until then the child
    // stays under it, and main's archive then takes it or moves it to the top level, working or not.
    // An archived child keeps (or gets back) its archived parent, so restoring the parent with its children finds it.
    // The parent's own archive may have moved it to the top level already, when its row came first.
    if (row.parent_state === "closed" && parent?.archivedAt && !parent.deletedAt && (row.state === "archived" || thread?.archivedAt)) return parent.id;
    if (row.parent_state === "closed") return thread && parent && !parent.archivedAt && !parent.deletedAt && thread.parentThreadId === parent.id ? undefined : null;
    if (!parent || parent.deletedAt) return undefined;
    const current = thread?.parentThreadId ? binding(this.deps.db, thread.parentThreadId) : null;
    return current && current.coreUrl === SANDBOX_PREFIX + row.parent ? thread!.parentThreadId : parent.id;
  }

  /** A child restored here under its archived parent (`keptParents`) is still open under it, the parent still archived,
   *  and the website still links it there (`linked`, from a row: the parent or the sandbox it shares). Otherwise the
   *  choice ends, so a later archive, move, restore of the parent, or delete of either follows the usual rules. */
  private keeps(state: SyncState, threadId: string, linked?: string | null): boolean {
    const held = this.keeping.get(threadId);
    if (held) { state.keptParents[threadId] = held; this.keeping.delete(threadId); }
    const thread = getThread(this.deps.db, threadId), parentId = state.keptParents[threadId], parent = parentId ? getThread(this.deps.db, parentId) : null;
    const holds = Boolean(thread && parent && thread.executionTarget === "cloud" && !thread.archivedAt && !thread.deletedAt && thread.parentThreadId === parent.id
      && parent.archivedAt && !parent.deletedAt && (linked === undefined || linked === parent.id || binding(this.deps.db, parent.id)?.coreUrl === SANDBOX_PREFIX + linked));
    if (!holds) delete state.keptParents[threadId];
    return holds;
  }

  /** The user restored this Cloud child here and kept it under its archived parent (`--keep-parent`, Undo). Called in
   *  the restore's own tick: it's held before any wait, so a list already running keeps it too, then saved. */
  async keptParent(threadId: string): Promise<void> {
    const parentId = getThread(this.deps.db, threadId)?.parentThreadId;
    if (!parentId) return;
    this.keeping.set(threadId, parentId);
    const state = await this.state();
    if (state && this.keeps(state, threadId)) await this.save();
  }

  /** `homeProject`: same ID, then the GitHub repo, then the same name without another repo; otherwise a new project
   *  by name and repo. Never one deleted here, and never a folder project this computer lacks. */
  private project(row: ThreadChange, state: SyncState): string | null {
    if (state.deletedProjects.includes(row.project)) return null;
    const mapped = state.projects[row.project] ? getProject(this.deps.db, state.projects[row.project]!) : null;
    if (mapped && !mapped.deletedAt) return mapped.id;
    const same = getProject(this.deps.db, row.project);
    if (same) return same.deletedAt ? null : same.id;
    const all = this.deps.db.select().from(projects).where(isNull(projects.deletedAt)).all(), wanted = repo(row.repository);
    const found = (wanted && all.find((project) => repo(cloudRepository(project.gitRemoteUrl)) === wanted))
      || all.find((project) => project.name === row.project_name && !cloudRepository(project.gitRemoteUrl));
    // A project is made only for a thread an app started: on a new computer's first sync, or from a row made or changed
    // since a computer with threads first listed (main's deletes left their rows open, with no record of the delete).
    // A loop run or launch shows only where its project is, as on main.
    const allowed = state.newInstall === true || (!state.first && state.declined[row.thread] !== row.updated_at);
    if (!found && !allowed) state.declined[row.thread] = row.updated_at;
    const creates = !row.loop && !row.session.startsWith("cr_launch_") && allowed;
    const project = found || (creates && row.repository && row.project_name ? createRemoteProject(this.deps.db, this.deps.hub, { name: row.project_name, gitRemoteUrl: row.repository }) : null);
    if (project) delete state.declined[row.thread];
    if (project) state.projects[row.project] = project.id;
    return project ? project.id : null;
  }

  /** `adoptThread`, the one path a Cloud thread from elsewhere takes: idle and read, with the row's title and dates,
   *  no local commands and no title job. A child whose parent isn't here yet waits for it. */
  private adopt(row: ThreadChange, state: SyncState, buffer: NotificationBuffer): void {
    // A launch (ADR 0267) this computer can't show says why, once per thread and app run (#1072).
    const skip = (why: string) => {
      if (!row.session.startsWith("cr_launch_") || this.skipped.has(row.thread)) return;
      this.skipped.add(row.thread);
      this.deps.logger?.warn({ threadId: row.thread, projectId: row.project, error: why }, "A launched Cloud thread isn't shown here");
    };
    // An agent added after this version (#2574): said after the list (`once`), not in it.
    if (row.harness && !isCloudProvider(row.harness)) this.unknownAgent ??= "seen";
    if (!row.harness || !isCloudProvider(row.harness) || !row.model) return skip("it names no agent or model");
    if (state.deletedProjects.includes(row.project)) return;
    if (this.deps.db.select().from(cloudroomThreads).where(eq(cloudroomThreads.sessionId, row.session)).get()) return;
    const parent = this.parentOf(row, state);
    if (parent === undefined) { this.defer(row, state); return; }
    const projectId = this.project(row, state);
    if (!projectId) return skip("its project isn't on this computer");
    const adopted = this.deps.db.transaction((tx) => {
      if (getThread(tx, row.thread)) return null;
      const isDirector = row.director === true && parent === null;
      const thread = createThread(tx, buffer, {
        id: row.thread, executionTarget: "cloud", projectId, providerId: row.harness!,
        ...(parent ? { parentThreadId: parent } : {}),
        ...(isDirector ? { visibility: "hidden" as const, originPluginId: DIRECTOR_PLUGIN_ID, pluginMetadata: { pluginId: DIRECTOR_PLUGIN_ID, metadata: { role: "director" } } } : {}),
        // A Cloud Loop run carries the Loops tag like a Local one, so the Director scan and the checklist know it.
        ...(tagOf(row) && !isDirector ? { originPluginId: tagOf(row) } : {}),
        title: row.title, titleFallback: row.loop ? "Loop run" : null, status: "idle", createdAt: Date.parse(row.created_at), latestAttentionAt: Date.parse(row.updated_at),
      });
      tx.insert(cloudroomThreads).values({ threadId: row.thread, coreUrl: SANDBOX_PREFIX + row.thread, sessionId: row.session, startRequestId: row.session.replace(/^cr_/, ""), model: row.model!, reasoning: automaticReasoning(thread.providerId, row.model!, row.reasoning ?? "medium") }).run();
      return thread;
    });
    if (!adopted) return;
    const shown = this.applyPin(row, state, buffer, row.thread) ?? adopted;
    state.efforts[row.thread] = row.reasoning ?? "";
    // A thread made in the last 10 minutes is live: its records are acted on from the start, as on main. An older
    // one's, or one adopted archived (a Restore must not replay its archive), are shown only, from Core's
    // `last_sequence` on. Who acts until a tagged prompt says (Who acts): a website child's parent's home; for a loop
    // run or launch, each computer with its project ID (main's rule); else not here.
    const child = row.session.startsWith("cr_sub_"), byId = (row.loop || /^cr_(launch|fresh)_/.test(row.session)) && projectId === row.project;
    this.host.threadStates.set(row.thread, { session: row.session, actFrom: row.state === "open" && Date.now() - Date.parse(row.created_at) < FRESH_MS ? 0 : null, home: child ? null : byId && this.tag ? this.tag : ELSEWHERE, from: child ? parent : null, adopted: true });
    this.host.adopted(row.thread, row.sandbox === "awake");
    emitPluginThreadCreated(shown);
    const waiting = state.deferred[row.thread];
    delete state.deferred[row.thread];
    for (const child of waiting ?? []) this.apply(child as ThreadChange, state, buffer, false);
  }

  private defer(row: ThreadChange, state: SyncState): void {
    const list = (state.deferred[row.parent!] ??= []);
    const at = list.findIndex((item) => (item as ThreadChange).thread === row.thread);
    if (at >= 0) list.splice(at, 1);
    list.push(row);
    const all = Object.entries(state.deferred).flatMap(([parent, rows]) => rows.map((item) => ({ parent, row: item as ThreadChange })));
    if (all.length <= DEFERRED_MAX) return;
    for (const { parent, row: old } of all.sort((a, b) => a.row.updated_at.localeCompare(b.row.updated_at)).slice(0, all.length - DEFERRED_MAX)) {
      state.deferred[parent] = state.deferred[parent]!.filter((item) => item !== old);
      if (!state.deferred[parent]!.length) delete state.deferred[parent];
    }
  }

  private readonly missed = new Set<string>();
  /** Launches already warned about as not shown here (`adopt`). */
  private readonly skipped = new Set<string>();
  /** A row named an agent this version doesn't know (`adopt`): said once per app run, after the list. */
  private unknownAgent: "seen" | "warned" | null = null;
  private openChildren(threadId: string): boolean {
    return Boolean(this.deps.db.select({ id: threads.id }).from(threads).where(and(eq(threads.parentThreadId, threadId), isNull(threads.archivedAt), isNull(threads.deletedAt))).limit(1).get());
  }
  /** Home's own thread archived on the website while it was off (`missed`): when its agent archived it, home reads
   *  that `archive` record (it names its wake) from the website's saved history and archives every thread under it. A
   *  user's archive elsewhere has no such record, or the history can't be read: this thread only. */
  private async cascadeMissed(): Promise<void> {
    for (const threadId of [...this.missed]) {
      this.missed.delete(threadId);
      const thread = getThread(this.deps.db, threadId), saved = binding(this.deps.db, threadId);
      if (!thread || thread.archivedAt || !saved?.sessionId) continue;
      let byAgent = false;
      try {
        for (let after = saved.cursor, pages = 0; pages < 5; pages++) {
          const page = await this.host.sandboxes.records(threadId, saved.sessionId, after);
          byAgent = page.records.some((record) => record.kind === "archive" && typeof (record.data as { wake?: unknown } | null)?.wake === "string");
          if (byAgent || !page.more || !page.records.length) break;
          after = page.records.at(-1)!.sequence;
        }
      } catch (error) {
        this.deps.logger?.warn({ threadId, error: error instanceof Error ? error.message : String(error) }, "A missed agent archive could not be read");
      }
      this.host.quietly(null, () => byAgent ? this.host.archiveRequest?.(threadId, true) : this.local?.archive(thread));
    }
  }

  /** A project deleted here: its rows, under its own ID and the website IDs mapped to it, are never adopted. */
  async projectDeleted(projectId: string): Promise<void> {
    const state = await this.state();
    if (!state) return;
    const ids = [projectId, ...Object.entries(state.projects).filter(([, local]) => local === projectId).map(([website]) => website)];
    state.deletedProjects = [...new Set([...state.deletedProjects, ...ids])];
    await this.save();
  }

  /** A thread made here whose parent now exists: its waiting children follow it. */
  async arrived(threadId: string): Promise<void> {
    this.tag ||= await this.host.me();
    const state = await this.state();
    if (!state?.deferred[threadId]) return;
    const buffer = new NotificationBuffer();
    const movedAttachments: { threadId: string; sourceProjectId: string; targetProjectId: string }[] = [];
    this.host.quietly(null, () => {
      const waiting = state.deferred[threadId] ?? [];
      delete state.deferred[threadId];
      for (const child of waiting) this.apply(child as ThreadChange, state, buffer, false, movedAttachments);
      if (movedAttachments.length === 0) buffer.flushInto(this.deps.hub);
    });
    await this.flushMovedAttachments(buffer, movedAttachments);
    await this.save();
  }

  private shouldRepairArchive(row: ThreadChange, archivedAt: number, coreUrl: string, state: SyncState): boolean {
    if (row.state !== "open" || coreUrl !== SANDBOX_PREFIX + row.thread) return false;
    if (state.archived.includes(row.thread) || state.deleted.includes(row.thread) || coreInUse(this.deps.db, coreUrl)) return false;
    const woke = row.woke_at ? Date.parse(row.woke_at) : 0;
    return !Number.isFinite(woke) || woke <= archivedAt + ARCHIVE_WOKE_GRACE_MS;
  }

  /** Upgraded installs already advanced `cursor` past open rows whose archive never reached the website: scan open rows
   *  once without moving `cursor`, queueing any archived locally here that the website never confirmed archived. */
  private async backfillArchives(account: string, state: SyncState): Promise<void> {
    if (this.archiveBackfillUnsupported) return;
    const archivedLocal = new Map(
      this.deps.db.select({ id: threads.id, archivedAt: threads.archivedAt, coreUrl: cloudroomThreads.coreUrl })
        .from(threads).innerJoin(cloudroomThreads, eq(cloudroomThreads.threadId, threads.id))
        .where(and(isNotNull(threads.archivedAt), isNull(threads.deletedAt))).all()
        .filter((row) => row.coreUrl === SANDBOX_PREFIX + row.id && !state.archived.includes(row.id) && !coreInUse(this.deps.db, row.coreUrl))
        .map((row) => [row.id, row.archivedAt!]),
    );
    if (!archivedLocal.size) { state.archivesSynced = true; await this.save(); return; }
    let cursor: string | null = null;
    try {
      for (let more = true; more;) {
        const page = await this.host.sandboxes.threads(cursor, { openOnly: true });
        if ((await this.host.sandboxes.account().catch(() => null))?.userId !== account || state !== await this.state()) return;
        for (const row of page.threads) {
          const archivedAt = archivedLocal.get(row.thread);
          if (archivedAt !== undefined && this.shouldRepairArchive(row, archivedAt, SANDBOX_PREFIX + row.thread, state)) {
            addPending(state.pendingArchivesByAccount, account, row.thread);
          }
        }
        cursor = page.next;
        more = page.more;
      }
      state.archivesSynced = true;
      await this.save();
    } catch (error) {
      const status = error && typeof error === "object" && "status" in error ? Number((error as { status?: unknown }).status) : 0;
      if (status === 400) { this.archiveBackfillUnsupported = true; return; }
      this.deps.logger?.warn({ error: error instanceof Error ? error.message : String(error) }, "Missed Cloud thread archives could not be backfilled");
    }
  }

  /** A delete made here: never adopted back before the website lists it deleted.
   *  When `queueRemove` is true, also queues the website sandbox removal for retry until confirmed. */
  async deletedHere(threadId: string, queueRemove = false): Promise<void> {
    const state = await this.state();
    if (!state) return;
    if (!state.deleted.includes(threadId)) state.deleted.push(threadId);
    if (state.account) {
      if (queueRemove) addPending(state.pendingDeletesByAccount, state.account, threadId);
      dropPending(state.pendingArchivesByAccount, state.account, threadId);
    }
    state.archived = state.archived.filter((id) => id !== threadId);
    delete state.labels[threadId];
    this.pendingLabels.delete(threadId);
    delete state.efforts[threadId];
    delete state.pins[threadId];
    delete state.keptParents[threadId];
    this.keeping.delete(threadId);
    await this.save();
  }

  private async tryRemove(threadId: string, onWarn?: (error: unknown) => void): Promise<boolean> {
    if (this.removing.has(threadId)) return false;
    this.removing.add(threadId);
    try {
      await this.host.sandboxes.remove(threadId);
      return true;
    } catch (error) {
      if (isAlreadyGone(error)) return true;
      onWarn?.(error);
      return false;
    } finally {
      this.removing.delete(threadId);
    }
  }

  /** Removes a deleted Cloud thread's sandbox on the website; keeps it queued in `pendingDeletesByAccount` to retry if it fails. */
  async removeOnWebsite(threadId: string, onWarn?: (error: unknown) => void): Promise<void> {
    const account = (await this.host.sandboxes.account().catch(() => null))?.userId;
    if (!account) return;
    if (await this.tryRemove(threadId, onWarn)) {
      if ((await this.host.sandboxes.account().catch(() => null))?.userId !== account) return;
      const state = await this.state();
      if (state && dropPending(state.pendingDeletesByAccount, account, threadId)) await this.save();
      return;
    }
    this.later(BLIP_MS);
  }

  /** Kicks off queued sandbox removals without blocking Cloud thread listing. */
  private kickPendingDeletes(account: string, state: SyncState): void {
    if (this.flushingDeletes) return;
    this.flushingDeletes = this.flushPendingDeletes(account, state)
      .catch((error: unknown) => this.deps.logger?.warn({ error: error instanceof Error ? error.message : String(error) }, "Pending Cloud thread deletes could not be flushed"))
      .finally(() => { this.flushingDeletes = null; });
  }

  /** Retries queued sandbox removals that failed offline or during a blip, until confirmed or 404. */
  private async flushPendingDeletes(account: string, state: SyncState): Promise<void> {
    for (const threadId of [...pendingFor(state.pendingDeletesByAccount, account)]) {
      if (this.stopped) return;
      if ((await this.host.sandboxes.account().catch(() => null))?.userId !== account || state !== await this.state()) return;
      if (this.removing.has(threadId)) continue;
      const done = await this.tryRemove(threadId, (error) =>
        this.deps.logger?.warn({ threadId, error: error instanceof Error ? error.message : String(error) }, "A pending Cloud thread delete could not reach the website"),
      );
      if (done && (await this.host.sandboxes.account().catch(() => null))?.userId === account && state === await this.state()) {
        if (dropPending(state.pendingDeletesByAccount, account, threadId)) await this.save();
      }
    }
  }

  /** Teleport to Local switches `threadId` here from Cloud `session` once this is true: saved first, under the account
   *  the Teleport started with, so a failed send or an app quit right after is sent again. False when that account
   *  changed or the write failed: the Teleport stops. */
  async willMoveToLocal(threadId: string, session: string, account: string): Promise<boolean> {
    const state = await this.state();
    if (state?.account !== account) return false;
    (state.pendingLocalByAccount[account] ??= {})[threadId] = session;
    return await this.save(true).then(() => true, () => false) && state === await this.state();
  }
  /** The switch to Local didn't happen, or the website has it now: `account`'s entry goes, whoever is signed in. */
  async forgetMoveToLocal(threadId: string, session: string, account: string): Promise<void> {
    const state = await this.state(), moves = state?.pendingLocalByAccount[account];
    if (!state || moves?.[threadId] !== session) return;
    delete moves[threadId];
    if (!Object.keys(moves).length) delete state.pendingLocalByAccount[account];
    await this.save();
  }
  /** A Teleport's own `move`, while still saved, is tried again 2 s and 4 s later under its account only, as the next
   *  sync can be an hour away (a sandbox going to sleep sends no signal), then said once. A switch or Stop ends it. */
  kickMovesToLocal(move?: { account: string; threadId: string; session: string }, tries = 1): void {
    void this.sendMovesToLocal(move?.account).then(async (failed) => {
      if (!move || this.stopped || (await this.host.sandboxes.account().catch(() => null))?.userId !== move.account) return;
      if ((await this.state())?.pendingLocalByAccount[move.account]?.[move.threadId] !== move.session) return;
      if (tries === 3) return void this.deps.logger?.warn({ threadId: move.threadId, error: failed?.error instanceof Error ? failed.error.message : null }, "Cloud did not save the move to the Mac");
      if (this.localSoon) clearTimeout(this.localSoon);
      (this.localSoon = setTimeout(() => { this.localSoon = null; this.kickMovesToLocal(move, tries + 1); }, tries * 2000)).unref?.();
    }).catch((error: unknown) => this.deps.logger?.warn({ error: error instanceof Error ? error.message : String(error) }, "Moves to the Mac could not be sent"));
  }
  /** One pass at a time: a caller while one runs gets its answer, so no move is sent twice. */
  sendMovesToLocal(only?: string): Promise<{ threadId: string; error: unknown } | null> {
    return this.localPass ??= this.sendEachMove(only).finally(() => { this.localPass = null; });
  }
  /** Saves the moves to Local the website lacks, each with the session it closed: markLocal marks only that session's
   *  row, so a late save never touches a newer Cloud session, and a Local thread deleted or archived since still gets
   *  it. A thread in Cloud again, or whose switch never happened, drops it unsent. The website refuses a move for good
   *  only as invalid (400): any other failure keeps it for the next sync that already runs (a signal, a reconnect, the
   *  recheck) and is returned. `only` sends nothing for another account. */
  private async sendEachMove(only?: string): Promise<{ threadId: string; error: unknown } | null> {
    const account = (await this.host.sandboxes.account().catch(() => null))?.userId;
    const state = account && (!only || only === account) ? await this.state() : null;
    if (!account || !state) return null;
    let failed: { threadId: string; error: unknown } | null = null;
    for (const [threadId, session] of Object.entries(state.pendingLocalByAccount[account] ?? {})) {
      if (this.stopped || (await this.host.sandboxes.account().catch(() => null))?.userId !== account || state !== await this.state()) return null;
      const bound = binding(this.deps.db, threadId);
      // Switching now (it sends this itself), or a Teleport to Cloud is starting.
      if ((bound?.sessionId === session && localTeleports.has(threadId)) || (bound && !bound.sessionId)) continue;
      try {
        if (bound || await this.host.sandboxes.markLocal(threadId, session, account)) await this.forgetMoveToLocal(threadId, session, account);
      } catch (error) {
        if (!(error instanceof CloudroomError && error.status === 400)) failed = { threadId, error };
        else {
          this.deps.logger?.warn({ threadId, error: error.message }, "Cloud refused the move to the Mac");
          await this.forgetMoveToLocal(threadId, session, account);
        }
      }
    }
    return failed;
  }

  /** Drops a queued sandbox archive after an Undo or restore so a late retry can never re-archive it. */
  async cancelArchive(threadId: string): Promise<void> {
    const state = await this.state();
    if (!state?.account) return;
    if (dropPending(state.pendingArchivesByAccount, state.account, threadId)) await this.save();
  }

  private canStillArchive(threadId: string, state: SyncState, account: string): boolean {
    if (state.deleted.includes(threadId) || pendingFor(state.pendingDeletesByAccount, account).includes(threadId)) return false;
    const current = getThread(this.deps.db, threadId);
    if (current && (current.archivedAt === null || current.deletedAt !== null)) return false;
    return !coreInUse(this.deps.db, SANDBOX_PREFIX + threadId);
  }

  private async finishArchive(account: string, threadId: string, markArchived: boolean): Promise<void> {
    if ((await this.host.sandboxes.account().catch(() => null))?.userId !== account) return;
    const state = await this.state();
    if (!state) return;
    let changed = dropPending(state.pendingArchivesByAccount, account, threadId);
    if (markArchived && !state.archived.includes(threadId)) { state.archived = [...state.archived, threadId]; changed = true; }
    if (changed) await this.save();
  }

  /** Archives a sandbox-owning Cloud thread on the website, persisting it in `pendingArchivesByAccount` so slow wakes,
   *  offline blips, transient errors, or app quits retry automatically. Callers holding `inArchiveOrder` call this directly. */
  async archiveOnWebsite(
    threadId: string,
    options: { fastTries?: number; fromProjectDelete?: boolean; stillWanted?: () => boolean; onWarn?: (error: unknown) => void } = {},
  ): Promise<void> {
    const { fastTries = 1, fromProjectDelete = false, stillWanted = () => true, onWarn } = options;
    const account = (await this.host.sandboxes.account().catch(() => null))?.userId;
    if (!account) return;
    const initial = await this.state();
    if (!initial || this.stopped || (!fromProjectDelete && !stillWanted())) return;
    if (addPending(initial.pendingArchivesByAccount, account, threadId)) await this.save();
    if (this.archiving.has(threadId)) return;
    this.archiving.add(threadId);
    try {
      for (let tries = 1; ; tries++) {
        if (this.stopped) return;
        if (!stillWanted()) { await this.finishArchive(account, threadId, false); return; }
        if (!fromProjectDelete && this.host.archiveDeferred?.(threadId)) return;
        try {
          await this.host.sandboxes.archive(threadId);
          await this.finishArchive(account, threadId, !fromProjectDelete && stillWanted());
          return;
        } catch (error) {
          const kind = classifyArchiveError(error);
          if (kind === "drop") {
            onWarn?.(error);
            await this.finishArchive(account, threadId, false);
            return;
          }
          if (this.stopped) return;
          if (!stillWanted()) { await this.finishArchive(account, threadId, false); return; }
          if (kind === "pause" || tries >= fastTries) {
            onWarn?.(error);
            if (!(error instanceof CloudroomError && error.status === 401)) this.later(BLIP_MS);
            return;
          }
        }
        await waitUnref(2_000);
      }
    } finally {
      this.archiving.delete(threadId);
    }
  }

  /** Kicks off queued sandbox archives without blocking Cloud thread listing. */
  private kickPendingArchives(account: string, state: SyncState): void {
    if (this.flushingArchives) return;
    this.flushingArchives = this.flushPendingArchives(account, state)
      .catch((error: unknown) => this.deps.logger?.warn({ error: error instanceof Error ? error.message : String(error) }, "Pending Cloud thread archives could not be flushed"))
      .finally(() => {
        this.flushingArchives = null;
        if (this.reflushArchives && !this.stopped) {
          this.reflushArchives = false;
          void this.flushPendingArchive();
        }
      });
  }

  /** Flushes a deferred sandbox archive once its blocker (e.g. a pending Cloud fork) finishes. */
  async flushPendingArchive(threadId?: string): Promise<void> {
    const account = (await this.host.sandboxes.account().catch(() => null))?.userId;
    const state = account ? await this.state() : null;
    if (!account || !state || this.stopped) return;
    const pending = pendingFor(state.pendingArchivesByAccount, account);
    if (threadId ? !pending.includes(threadId) : !pending.length) return;
    if (this.flushingArchives) { this.reflushArchives = true; return; }
    this.kickPendingArchives(account, state);
  }

  /** Drains queued sandbox archives sequentially (5 s apart so sleeping boxes never wake in a burst), under `inArchiveOrder`. */
  private async flushPendingArchives(account: string, state: SyncState): Promise<void> {
    const tried = new Set<string>();
    let needsRetry = false, pausedAuth = false, sent = 0;
    while (!this.stopped) {
      if ((await this.host.sandboxes.account().catch(() => null))?.userId !== account || state !== await this.state()) return;
      const threadId = pendingFor(state.pendingArchivesByAccount, account).find((id) => !tried.has(id) && !this.archiving.has(id));
      if (!threadId) break;
      tried.add(threadId);
      if (sent > 0) {
        await waitUnref(PAUSE_MS);
        if (this.stopped) return;
        if ((await this.host.sandboxes.account().catch(() => null))?.userId !== account || state !== await this.state()) return;
      }
      const runLocked = this.host.inArchiveOrder ?? (<T>(_key: string, fn: () => Promise<T>) => fn());
      let stopPass = false;
      await runLocked(threadId, async () => {
        if (this.stopped || this.archiving.has(threadId)) return;
        if (!pendingFor(state.pendingArchivesByAccount, account).includes(threadId)) return;
        if (!this.canStillArchive(threadId, state, account)) {
          if (dropPending(state.pendingArchivesByAccount, account, threadId)) await this.save();
          return;
        }
        if (this.host.archiveDeferred?.(threadId)) return;
        this.archiving.add(threadId);
        sent += 1;
        try {
          await this.host.sandboxes.archive(threadId);
          const session = binding(this.deps.db, threadId)?.sessionId;
          const stillLocallyArchived = getThread(this.deps.db, threadId)?.archivedAt != null;
          await this.finishArchive(account, threadId, stillLocallyArchived);
          if (session && stillLocallyArchived) {
            void this.host.sandboxes.automations?.({ action: "archived", thread: threadId, session })
              .catch((error: unknown) => this.deps.logger?.warn({ threadId, error: error instanceof Error ? error.message : String(error) }, "The thread's cloud automations could not be paused"));
          }
        } catch (error) {
          const kind = classifyArchiveError(error);
          this.deps.logger?.warn({ threadId, error: error instanceof Error ? error.message : String(error) }, "A pending Cloud thread archive could not reach the website");
          if (kind === "drop") {
            await this.finishArchive(account, threadId, false);
          } else {
            needsRetry = true;
            if (kind === "pause") {
              pausedAuth = error instanceof CloudroomError && error.status === 401;
              stopPass = true;
            }
          }
        } finally {
          this.archiving.delete(threadId);
        }
      });
      if (stopPass) break;
    }
    if (needsRetry && !pausedAuth && !this.stopped) this.later(BLIP_MS);
  }

  /** Marks a label change in flight so a concurrent sync page fetched before the website took it never reverts the
   *  local change (#6110). Call the returned function once the save settles (`sent`: the website took it). */
  beginLabel(threadId: string, change: string): (sent: boolean) => void {
    let changes = this.pendingLabels.get(threadId);
    if (!changes) { changes = new Map(); this.pendingLabels.set(threadId, changes); }
    const entry = changes.get(change) ?? { inflight: 0, sentSeq: -1 };
    entry.inflight += 1;
    changes.set(change, entry);
    let done = false;
    return (sent: boolean) => {
      if (done) return;
      done = true;
      if (sent && this.running) entry.sentSeq = Math.max(entry.sentSeq, this.syncSeq);
      entry.inflight = Math.max(0, entry.inflight - 1);
      if (entry.inflight === 0 && (entry.sentSeq < 0 || !this.running)) {
        changes.delete(change);
        if (changes.size === 0 && this.pendingLabels.get(threadId) === changes) this.pendingLabels.delete(threadId);
      }
    };
  }

  private labelPending(threadId: string, change: string, state: SyncState): boolean {
    if (state.labels[threadId]?.changes.includes(change)) return true;
    const pending = this.pendingLabels.get(threadId)?.get(change);
    return Boolean(pending && (pending.inflight > 0 || pending.sentSeq >= this.syncSeq));
  }

  private prunePendingLabels(): void {
    for (const [threadId, changes] of this.pendingLabels) {
      for (const [change, entry] of changes) {
        if (entry.inflight === 0 && entry.sentSeq <= this.syncSeq) changes.delete(change);
      }
      if (changes.size === 0) this.pendingLabels.delete(threadId);
    }
  }

  /** A label change the website didn't take (`sent`: it did now, or refused it for good). The hour counts from the
   *  change: a new one starts it, a resend that fails again (`resend`) doesn't renew it. */
  async unsentLabel(threadId: string, change: string, sent: boolean, resend = false): Promise<void> {
    const state = await this.state(), unsent = state?.labels[threadId];
    if (!state) return;
    if (sent) { if (unsent?.changes.includes(change)) { unsent.changes = unsent.changes.filter((item) => item !== change); if (!unsent.changes.length) delete state.labels[threadId]; } else return; }
    else if (resend && (!unsent || unsent.changes.includes(change))) return;
    else state.labels[threadId] = { at: resend ? unsent!.at : Date.now(), changes: [...new Set([...unsent?.changes ?? [], change])] };
    await this.save();
  }

  /** This computer archived a thread through the website (`true`), or restored it here (`false`). */
  async archivedOnWebsite(threadId: string, archived: boolean): Promise<void> {
    const state = await this.state();
    if (!state) return;
    let changed = false;
    if (!archived && state.account) changed = dropPending(state.pendingArchivesByAccount, state.account, threadId);
    const had = state.archived.includes(threadId);
    if (archived !== had) {
      state.archived = archived ? [...state.archived, threadId] : state.archived.filter((id) => id !== threadId);
      changed = true;
    }
    if (changed) await this.save();
  }
}
