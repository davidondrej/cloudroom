import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { events, getEnvironment, getThread, listQueuedThreadMessages, readSingleSetting, threads, upsertSettingValue, type DbConnection } from "@cloudroom/db";
import { asksForReview, REVIEW_WITH, type ReasoningLevel, type Thread, type WorkspaceFileStatus } from "@cloudroom/domain";
import { GIT_NO_FETCH_ENV, runGit } from "@cloudroom/host-workspace";
import { and, asc, desc, eq, inArray, isNull, max, sql } from "drizzle-orm";
import { ApiError } from "../../errors.js";
import type { AppDeps } from "../../types.js";
import { cloudroom, isCloudThread } from "../cloudroom/commands.js";
import { CLOUD_HARNESSES } from "../cloudroom/events.js";
import { fetchAndSaveCloudGitStatus } from "../cloudroom/git.js";
import { requireWorkspaceCommandTarget } from "../environments/workspace-command-target.js";
import { callEnvironmentWorkspaceStatus } from "../environments/workspace-status.js";
import { isColocatedPrimaryHost } from "../hosts/local-file-stream.js";
import { readUiPreferences, writeUiPreference } from "../system/ui-preferences.js";
import { lastTurn } from "./prompt-suggestion.js";
import { acceptThreadSendRequest } from "./thread-send-request.js";

// "Review with GPT-6.3 Astra" above the chat input, after real work (docs/scopes/review-offers.md). The app asks while a
// thread is open (ReviewOffer.tsx) and picks the reviewers. Everything here is free: no model decides, and nothing leaves
// the computer. A click asks the thread's own agent to start the reviewer.

const KEY = "review_offer", MINUTE = 60_000, DAY = 86_400_000;
const MIN_WORK_MS = 8 * MINUTE, MIN_LINES = 30;
/** Work older than this gets no offer, so old threads stay quiet. */
const FRESH_MS = DAY;
/** How long the buttons stay away after the first and the second ✕. The third turns them off in Settings. */
const QUIET_AFTER_CLOSE = [7 * DAY, 30 * DAY];
const GIT_TIMEOUT_MS = 8_000, MAX_COMMITS = 300, MAX_FILES = 300, MAX_THREADS = 100;
/** Text, data and generated files: nothing to review for bugs. SQL counts. */
const NOT_CODE = /(?:\.(?:mdx?|txt|rst|csv|tsv|jsonl?|lock|log|svg|snap|srt|ass)|(?:^|\/)(?:pnpm-lock\.yaml|go\.sum))"?$/iu;

/** One thread's count since its last review. `base`: the lines changed by then. `askedAt`: a click is being sent. */
interface Count { id: string; since: number; base: number; shownAt?: number; askedAt?: number; closed?: boolean }
interface State {
  /** Offers seen in a row without a click, and when the last one was. */
  ignored: number;
  shownAt: number;
  /** ✕ clicks since the last review, and until when they keep the buttons away. */
  closes: number;
  quietUntil: number;
  /** Newest first. */
  threads: Count[];
}
export interface Reviewer { providerId: string; model: string; reasoningLevel: ReasoningLevel; name: string }

const read = (db: DbConnection): State => ({ ignored: 0, shownAt: 0, closes: 0, quietUntil: 0, threads: [], ...(readSingleSetting(db, KEY) as Partial<State> | undefined) });
const save = (db: DbConnection, change: Partial<State>) => upsertSettingValue(db, KEY, { ...read(db), ...change }, Date.now());
const saveCount = (db: DbConnection, count: Count) =>
  save(db, { threads: [count, ...read(db).threads.filter(({ id }) => id !== count.id)].slice(0, MAX_THREADS) });
const countOf = (db: DbConnection, id: string): Count => read(db).threads.find((count) => count.id === id) ?? { id, since: lastReviewAt(db, id), base: 0 };
/** After 3 ignored offers the next one waits a day, after 6 a week. A click starts over. */
const waitAfter = (ignored: number) => ignored >= 6 ? 7 * DAY : ignored >= 3 ? DAY : 0;

/** When this thread last asked for a review: a `/…review` message, a click here, or a reviewer its agent started itself. 0: never. */
function lastReviewAt(db: DbConnection, threadId: string): number {
  const asked = db.select({ data: events.data, at: events.createdAt }).from(events)
    .where(and(eq(events.threadId, threadId), eq(events.type, "client/turn/requested"), sql`instr(lower(${events.data}), 'review') > 0`))
    .orderBy(desc(events.sequence)).all()
    .find(({ data }) => {
      const { input } = JSON.parse(data) as { input?: { type?: string; text?: string; visibility?: string }[] };
      return input?.some((part) => part.type === "text" && part.visibility !== "agent-only" && asksForReview(part.text ?? ""));
    });
  const started = db.select({ at: max(threads.createdAt) }).from(threads)
    .where(and(eq(threads.parentThreadId, threadId), sql`replace(lower(coalesce(${threads.title}, ${threads.titleFallback}, '')), 'preview', '') LIKE '%review%'`)).get();
  return Math.max(asked?.at ?? 0, started?.at ?? 0);
}

/** How long the agent worked since `since`, and when it last did. */
function workSince(db: DbConnection, threadId: string, since: number, runningUntil: number | null) {
  const rows = db.select({ type: events.type, at: events.createdAt }).from(events)
    .where(and(eq(events.threadId, threadId), inArray(events.type, ["turn/started", "turn/completed"]), isNull(events.parentToolCallId)))
    .orderBy(asc(events.sequence)).all();
  let ms = 0, last = 0, start: number | null = null;
  const add = (end: number) => {
    if (start !== null && end > since) { ms += end - Math.max(start, since); last = end; }
    start = null;
  };
  for (const { type, at } of rows) {
    if (type === "turn/started") start = at;
    else add(at);
  }
  if (runningUntil !== null) add(runningUntil);
  return { ms, last };
}

const codeLines = (path: string, lines: number) => NOT_CODE.test(path) ? 0 : lines;
const openLines = ({ path, insertions, deletions }: WorkspaceFileStatus) => codeLines(path, (insertions ?? 0) + (deletions ?? 0));
/** The commits made in this folder, from HEAD's reflog. Pulled, merged and rebased ones never count, and a push changes nothing. */
const ownCommits = (since: number) => ["log", "-g", "HEAD", `--since=@${Math.floor(since / 1_000)}`, "-n", String(MAX_COMMITS), "--grep-reflog=^commit",
  "--no-merges", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-show-signature", "--numstat", "--format=%x00%gs"];
function committedLines(log: string): number {
  let lines = 0, replaced = false;
  for (const commit of log.split("\0").slice(1)) {
    // An amended commit holds the one before it, so only the newest counts.
    if (!replaced) for (const [, added, removed, path] of commit.matchAll(/^(\d+)\t(\d+)\t(.+)$/gmu)) lines += codeLines(path!, Number(added) + Number(removed));
    replaced = commit.startsWith("commit (amend)");
  }
  return lines;
}

/** Lines of code this thread changed since it began, committed or not. Null when Git can't say, as for a sleeping sandbox. */
async function changedLines(deps: AppDeps, thread: Thread): Promise<number | null> {
  const args = ownCommits(thread.createdAt);
  if (isCloudThread(thread)) {
    const run = (script: string, stdin?: Buffer) => cloudroom(deps).runInCheckout(thread.id, script, stdin);
    const [log, status] = await Promise.all([
      run(`GIT_NO_LAZY_FETCH=1 git ${args.map((arg) => `'${arg}'`).join(" ")} 2>/dev/null || true`),
      fetchAndSaveCloudGitStatus(deps.db, thread.id, run),
    ]);
    return committedLines(log.toString()) + status.workingTree.files.reduce((sum, file) => sum + openLines(file), 0);
  }
  const environment = thread.environmentId ? getEnvironment(deps.db, thread.environmentId) : null;
  // Looking inside the home folder's own folders makes macOS ask for access to them.
  if (!environment?.path || !environment.isGitRepo || environment.path === homedir() || !isColocatedPrimaryHost(deps, environment.hostId)) return null;
  const cwd = environment.path;
  const [log, status] = await Promise.all([
    runGit(["--no-optional-locks", ...args], { cwd, env: GIT_NO_FETCH_ENV, signal: AbortSignal.timeout(GIT_TIMEOUT_MS), allowFailure: true }),
    callEnvironmentWorkspaceStatus(deps, { environment, target: requireWorkspaceCommandTarget(environment) }),
  ]);
  if (status.outcome !== "available") return null;
  // A shared folder can hold edits from before this thread.
  const fresh = await Promise.all(status.workspaceStatus.workingTree.files.slice(0, MAX_FILES).map(async (file) => {
    const lines = openLines(file);
    return lines && await stat(join(cwd, file.path)).then(({ mtimeMs }) => mtimeMs >= thread.createdAt, () => false) ? lines : 0;
  }));
  return (log.exitCode === 0 ? committedLines(log.stdout) : 0) + fresh.reduce((sum, lines) => sum + lines, 0);
}

/** Whether the open thread gets the buttons. Git runs only once everything free of it says yes. `onScreen`: they are up
 *  now, so they stay even when ignored ones have to wait. */
export async function reviewOffer(deps: AppDeps, threadId: string, onScreen: boolean): Promise<boolean> {
  const { db } = deps, thread = getThread(db, threadId), now = Date.now(), state = read(db);
  if (!thread || thread.parentThreadId || thread.archivedAt || thread.visibility !== "visible" || now < state.quietUntil || !readUiPreferences(deps)["reviewOffers.enabled"].value) return false;
  if (thread.status !== "active" && (thread.status !== "idle" || lastTurn(db, threadId)?.status !== "completed")) return false;
  const reviewedAt = lastReviewAt(db, threadId), count = state.threads.find(({ id }) => id === threadId);
  try {
    if (reviewedAt && count?.since !== reviewedAt) {
      // A new review: what is changed by now was reviewed.
      const base = await changedLines(deps, thread);
      if (base !== null) saveCount(db, { id: threadId, since: reviewedAt, base });
      return false;
    }
    if (count?.closed || (!onScreen && now - state.shownAt < waitAfter(state.ignored))) return false;
    const work = workSince(db, threadId, Math.max(thread.createdAt, reviewedAt), thread.status === "active" ? now : null);
    if (work.ms < MIN_WORK_MS || now - work.last > FRESH_MS) return false;
    const lines = await changedLines(deps, thread);
    return lines !== null && lines - (count?.base ?? 0) >= MIN_LINES;
  } catch (error) {
    deps.logger.debug({ error, threadId }, "Review offer check failed");
    return false;
  }
}

/** The buttons were on screen long enough to see, or the user closed them. The third ✕ turns them off: `off`. */
export function reviewOfferEvent(deps: AppDeps, threadId: string, action: "shown" | "dismissed"): { off: boolean } {
  const { db } = deps, state = read(db), count = countOf(db, threadId), now = Date.now(), shown = action === "shown";
  // A thread counts as seen once a day, and a second ✕ doesn't count.
  if (count.closed || (shown && now - (count.shownAt ?? 0) < DAY)) return { off: false };
  const quiet = QUIET_AFTER_CLOSE[state.closes], off = !shown && quiet === undefined;
  save(db, shown ? { ignored: state.ignored + 1, shownAt: now } : { closes: off ? 0 : state.closes + 1, quietUntil: now + (quiet ?? 0) });
  if (off) writeUiPreference(deps, { key: "reviewOffers.enabled", value: false, expectedRevision: readUiPreferences(deps)["reviewOffers.enabled"].revision });
  saveCount(db, { ...count, ...(shown ? { shownAt: now } : { closed: true }) });
  deps.telemetry.capture({ name: "review_offer", properties: { action } });
  return { off };
}

/** Sends "Review with X" to the thread's own agent, now or once it's done. It starts the reviewer and reports back. */
export async function startReview(deps: AppDeps, threadId: string, reviewer: Reviewer): Promise<void> {
  const { db } = deps, thread = getThread(db, threadId), count = countOf(db, threadId), now = Date.now();
  if (!thread) throw new ApiError(404, "thread_not_found", "Thread not found");
  // One review per offer: a second click, also from another device, finds one being sent, started or queued.
  const queue = isCloudThread(thread) ? cloudroom(deps).queue(threadId, thread.providerId) : listQueuedThreadMessages(db, threadId);
  if (now - (count.askedAt ?? 0) < MINUTE || lastReviewAt(db, threadId) > count.since || JSON.stringify(queue).includes(REVIEW_WITH)) return;
  saveCount(db, { ...count, askedAt: now });
  await acceptThreadSendRequest(deps, {
    thread,
    payload: {
      input: [
        { type: "text", text: `${REVIEW_WITH}${reviewer.name}`, mentions: [] },
        { type: "text", text: `\n${brief(thread, reviewer)}`, mentions: [], visibility: "agent-only" },
      ],
      mode: "queue-if-active",
      fromComposer: true,
    },
  }).finally(() => saveCount(db, { ...countOf(db, threadId), askedAt: 0 }));
  save(db, { ignored: 0, closes: 0 });
  deps.telemetry.capture({ name: "review_offer", properties: { action: "accepted", reviewer: reviewer.providerId } });
}

function brief(thread: Thread, { providerId, model, reasoningLevel, name }: Reviewer): string {
  const cloud = isCloudThread(thread);
  const provider = cloud ? (CLOUD_HARNESSES as Record<string, string>)[providerId] ?? providerId : providerId;
  // Beside this agent, so the reviewer sees changes that aren't committed.
  const place = cloud ? "--shared-sandbox" : `--project ${thread.projectId}${thread.environmentId ? ` --environment ${thread.environmentId}` : ""}`;
  return `Get a code review from ${name} as a subagent. It checks the code you changed in this thread.

1. Write a brief to a temp file outside the project:
   - What I asked for.
   - What you changed, and how to see it: commits, files, or \`git diff\`.
   - These rules, word for word:
     "Review only. Never edit, commit, push, or message anyone.
     Read the changed code, the code around it, and its tests.
     Report only real problems, worst first.
     For each one: file and line, how to trigger it, how bad it is, and the fix.
     Say what you checked and what you couldn't.
     If you found nothing serious, say so."
2. Keep the brief neutral. Don't hint at bugs or a verdict.
3. Start the reviewer: \`room-cli thread spawn --parent-self ${place} --provider ${provider} --model "${model}" --reasoning-level ${reasoningLevel} --title "Review by ${name}" --prompt-file FILE\`
4. End your turn. Cloudroom wakes you when it finishes.
5. Check each finding against the code yourself.
6. Tell me what is real and worth fixing, worst first. Then what you would skip, and why.
7. Don't change code until I say so.

If the reviewer can't start, tell me why and stop. Never switch to another model.`;
}
