import { eq } from "drizzle-orm";
import type { DbConnection } from "../connection.js";
import { threadConversationOutlines } from "../schema.js";
import { findProjectedOne, upsertRow } from "./table-ops.js";

export interface ThreadConversationOutlineRecord {
  itemsJson: string;
  projectionKey: string;
}

export function getThreadConversationOutlineRecord(
  db: DbConnection,
  threadId: string,
): ThreadConversationOutlineRecord | null {
  return findProjectedOne<ThreadConversationOutlineRecord>(
    db,
    threadConversationOutlines,
    {
      itemsJson: threadConversationOutlines.itemsJson,
      projectionKey: threadConversationOutlines.projectionKey,
    },
    eq(threadConversationOutlines.threadId, threadId),
  );
}

export function upsertThreadConversationOutlineRecord(
  db: DbConnection,
  args: ThreadConversationOutlineRecord & { threadId: string },
): void {
  upsertRow(db, threadConversationOutlines, {
    target: threadConversationOutlines.threadId,
    values: {
      threadId: args.threadId,
      itemsJson: args.itemsJson,
      projectionKey: args.projectionKey,
    },
    set: {
      itemsJson: args.itemsJson,
      projectionKey: args.projectionKey,
    },
  });
}
