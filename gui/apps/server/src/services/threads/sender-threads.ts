import { and, inArray, isNull } from "drizzle-orm";
import { threads, type DbQueryConnection } from "@cloudroom/db";
import { DIRECTOR_PLUGIN_ID, SIDE_CHAT_PLUGIN_ID } from "@cloudroom/domain";
import type {
  ThreadConversationOutlineItem,
  TimelineRow,
  TimelineSenderThread,
} from "@cloudroom/server-contract";
import { parseAgentMessageEnvelope } from "@cloudroom/thread-view";

export function loadSenderThreadsById(
  db: DbQueryConnection,
  threadIds: Iterable<string>,
): Map<string, TimelineSenderThread> {
  const uniqueIds = [...new Set(threadIds)];
  const byId = new Map<string, TimelineSenderThread>();
  if (uniqueIds.length === 0) return byId;

  const rows = db
    .select({
      id: threads.id,
      projectId: threads.projectId,
      title: threads.title,
      titleFallback: threads.titleFallback,
      originKind: threads.originKind,
      originPluginId: threads.originPluginId,
      visibility: threads.visibility,
    })
    .from(threads)
    .where(and(inArray(threads.id, uniqueIds), isNull(threads.deletedAt)))
    .all();

  for (const row of rows) {
    byId.set(row.id, {
      projectId: row.projectId,
      title: row.title?.trim() || row.titleFallback?.trim() || null,
      pluginId:
        row.visibility === "hidden" && row.originPluginId === DIRECTOR_PLUGIN_ID
          ? row.originPluginId
          : null,
      isSideChat:
        row.originKind === "fork" &&
        row.originPluginId === SIDE_CHAT_PLUGIN_ID &&
        row.visibility === "hidden",
    });
  }
  return byId;
}

function collectRowSenderIds(rows: readonly TimelineRow[], ids: Set<string>): void {
  for (const row of rows) {
    if (row.kind === "conversation" && row.role === "user" && row.senderThreadId !== null) {
      ids.add(row.senderThreadId);
    } else if (row.kind === "turn" && row.children) {
      collectRowSenderIds(row.children, ids);
    }
  }
}

function mapRowsWithSenders(
  rows: readonly TimelineRow[],
  byId: ReadonlyMap<string, TimelineSenderThread>,
): TimelineRow[] {
  return rows.map((row) => {
    if (row.kind === "conversation" && row.role === "user" && row.senderThreadId !== null) {
      const sender = byId.get(row.senderThreadId);
      return sender ? { ...row, sender } : row;
    }
    if (row.kind === "turn" && row.children) {
      return { ...row, children: mapRowsWithSenders(row.children, byId) };
    }
    return row;
  });
}

export function attachTimelineRowSenders(
  db: DbQueryConnection,
  rows: readonly TimelineRow[],
): TimelineRow[] {
  const ids = new Set<string>();
  collectRowSenderIds(rows, ids);
  if (ids.size === 0) return rows as TimelineRow[];
  const byId = loadSenderThreadsById(db, ids);
  return byId.size === 0 ? (rows as TimelineRow[]) : mapRowsWithSenders(rows, byId);
}

export function loadOutlineSenderTitles(
  db: DbQueryConnection,
  items: readonly ThreadConversationOutlineItem[],
): Record<string, string> | undefined {
  const ids = new Set<string>();
  for (const item of items) {
    if (item.role !== "user") continue;
    const envelope = parseAgentMessageEnvelope(item.preview);
    if (envelope) ids.add(envelope.senderThreadId);
  }
  if (ids.size === 0) return undefined;
  const titles: Record<string, string> = {};
  for (const [id, sender] of loadSenderThreadsById(db, ids)) {
    if (sender.title) titles[id] = sender.title;
  }
  return Object.keys(titles).length > 0 ? titles : undefined;
}
