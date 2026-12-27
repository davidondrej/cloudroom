import { appSettingsValues, cloudroomThreads, threads, type DbConnection } from "@cloudroom/db";
import { and, eq, gte, isNotNull, isNull, ne, notInArray, or, sql } from "drizzle-orm";
import { firstAgentThreadId } from "./first-agent.js";

// Who the room-cli pop-up is for (docs/scopes/onboarding.md#room-cli-pop-up): people who start agents by hand and never
// had an agent start one. Read from this computer's own threads, not usage events, so it works with usage sharing off.
// Hidden threads never count: the one-click scans start their readers that way.
const KEY = "cloudroom_agent_started_thread";
const BY_HAND = 3;
const WITHIN_MS = 30 * 60_000;
const RECENT_MS = 7 * 86_400_000;

function save(db: DbConnection, value: "yes" | "no"): void {
  const row = { value, updatedAt: Date.now() };
  db.insert(appSettingsValues).values({ key: KEY, ...row }).onConflictDoUpdate({ target: appSettingsValues.key, set: row }).run();
}

/** An agent started a thread here, or this person saw the pop-up. Saved for good, so deleting or moving the thread
 *  doesn't undo it. */
export const noteKnowsRoomCli = (db: DbConnection): void => save(db, "yes");

/** An agent or a script started this thread with room-cli, linked to a parent or not. */
export function noteRoomCliStart(db: DbConnection, thread: { visibility: string }): void {
  if (thread.visibility === "visible") noteKnowsRoomCli(db);
}

const own = (imported: string[]) =>
  and(isNull(threads.originPluginId), eq(threads.visibility, "visible"), imported.length ? notInArray(threads.id, imported) : undefined);

function agentStartedThread(db: DbConnection, imported: string[]): boolean {
  const saved = db.select({ value: appSettingsValues.value }).from(appSettingsValues).where(eq(appSettingsValues.key, KEY)).get()?.value;
  if (saved === "yes") return true;
  // Cloud agents start threads on the website: a child has a parent, and the saved start ID names both kinds (web/lib/cloud-start.ts).
  const cloud = () => db.select({ id: threads.id }).from(threads).innerJoin(cloudroomThreads, eq(cloudroomThreads.threadId, threads.id))
    .where(and(own(imported), or(isNotNull(threads.parentThreadId), sql`${cloudroomThreads.startRequestId} GLOB 'sub_*'`, sql`${cloudroomThreads.startRequestId} GLOB 'launch_*'`)))
    .limit(1).get();
  // Local starts from before noteRoomCliStart, read once: a thread's first message says who sent it.
  const past = () => db.select({ id: threads.id }).from(threads)
    .where(and(own(imported), sql`EXISTS (
      SELECT 1 FROM (SELECT data FROM events WHERE thread_id = ${threads.id} AND type = 'client/turn/requested' ORDER BY sequence LIMIT 1)
      WHERE json_extract(data, '$.initiator') = 'agent' OR json_extract(data, '$.appSurface') = 'api')`))
    .limit(1).get();
  const found = Boolean(cloud() ?? (saved === undefined ? past() : undefined));
  if (found || saved === undefined) save(db, found ? "yes" : "no");
  return found;
}

/** Whether this person started 3 agents by hand within 30 minutes in the last week, and never had an agent start one. */
export function startsAgentsByHand(db: DbConnection, imported: string[], now = Date.now()): boolean {
  if (agentStartedThread(db, imported)) return false;
  const first = firstAgentThreadId(db);
  const starts = db.select({ at: threads.createdAt }).from(threads)
    .where(and(own(imported), isNull(threads.parentThreadId), gte(threads.createdAt, now - RECENT_MS), first ? ne(threads.id, first) : undefined))
    .orderBy(threads.createdAt).all();
  return starts.slice(BY_HAND - 1).some((start, index) => start.at - starts[index]!.at <= WITHIN_MS);
}
