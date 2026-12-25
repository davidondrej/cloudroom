import { eq, inArray } from "drizzle-orm";
import {
  exceedsPluginMetadataLimit,
  parsePersistedPluginMetadata,
  type JsonObject,
} from "@cloudroom/domain";
import type {
  DbConnection,
  DbQueryConnection,
  DbTransaction,
} from "../connection.js";
import { threadPluginMetadata } from "../schema.js";
import {
  allOf,
  deleteWhere,
  findProjectedMany,
  findProjectedOne,
  insertRow,
  upsertRow,
} from "./table-ops.js";

export interface ThreadPluginMetadataPatch {
  pluginId: string;
  remove: readonly string[];
  set: JsonObject;
  threadId: string;
}

export interface ThreadPluginMetadataRead {
  corrupt: boolean;
  metadata: JsonObject;
}

export type ThreadPluginMetadataPatchResult =
  | { metadata: JsonObject; ok: true; replacedCorrupt: boolean }
  | { ok: false; reason: "too_large" };

function byThreadAndPlugin(threadId: string, pluginId: string) {
  return allOf(
    eq(threadPluginMetadata.threadId, threadId),
    eq(threadPluginMetadata.pluginId, pluginId),
  );
}

export function getThreadPluginMetadata(
  db: DbQueryConnection,
  threadId: string,
  pluginId: string,
): ThreadPluginMetadataRead {
  const row = findProjectedOne<{ metadataJson: string }>(
    db,
    threadPluginMetadata,
    { metadataJson: threadPluginMetadata.metadataJson },
    byThreadAndPlugin(threadId, pluginId),
  );
  if (!row) {
    return { metadata: {}, corrupt: false };
  }
  const decoded = parsePersistedPluginMetadata(row.metadataJson);
  return decoded === undefined
    ? { metadata: {}, corrupt: true }
    : { metadata: decoded, corrupt: false };
}

export function listThreadPluginMetadataRows(
  db: DbQueryConnection,
  threadId: string,
  pluginIds: readonly string[],
): Array<{ metadataJson: string; pluginId: string }> {
  if (pluginIds.length === 0) {
    return [];
  }
  return findProjectedMany(
    db,
    threadPluginMetadata,
    {
      pluginId: threadPluginMetadata.pluginId,
      metadataJson: threadPluginMetadata.metadataJson,
    },
    {
      where: allOf(
        eq(threadPluginMetadata.threadId, threadId),
        inArray(threadPluginMetadata.pluginId, [...pluginIds]),
      ),
    },
  );
}

export function insertThreadPluginMetadata(
  db: DbConnection | DbTransaction,
  input: { metadata: JsonObject; pluginId: string; threadId: string },
): void {
  insertRow(db, threadPluginMetadata, {
    threadId: input.threadId,
    pluginId: input.pluginId,
    metadataJson: JSON.stringify(input.metadata),
  });
}

export function patchThreadPluginMetadata(
  db: DbConnection,
  input: ThreadPluginMetadataPatch,
): ThreadPluginMetadataPatchResult {
  return db.transaction(
    (tx) => {
      const prior = getThreadPluginMetadata(tx, input.threadId, input.pluginId);
      const next: JsonObject = { ...prior.metadata, ...input.set };
      for (const key of input.remove) {
        delete next[key];
      }

      if (Object.keys(next).length === 0) {
        deleteWhere(
          tx,
          threadPluginMetadata,
          byThreadAndPlugin(input.threadId, input.pluginId),
        );
        return { ok: true, metadata: next, replacedCorrupt: prior.corrupt };
      }

      const serialized = JSON.stringify(next);
      if (exceedsPluginMetadataLimit(serialized)) {
        return { ok: false, reason: "too_large" };
      }

      upsertRow(tx, threadPluginMetadata, {
        target: [
          threadPluginMetadata.threadId,
          threadPluginMetadata.pluginId,
        ],
        values: {
          threadId: input.threadId,
          pluginId: input.pluginId,
          metadataJson: serialized,
        },
        set: { metadataJson: serialized },
      });

      return { ok: true, metadata: next, replacedCorrupt: prior.corrupt };
    },
    { behavior: "immediate" },
  );
}
