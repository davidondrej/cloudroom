import { once } from "node:events";
import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";
import type { SQL } from "drizzle-orm";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { SQLITE_MMAP_SIZE_BYTES, type DbConnection } from "../connection.js";

// Evaluated as text, like AsyncSearchIndex, so it also runs from the packaged app.
const READER_CODE = `
const { parentPort, workerData } = require("node:worker_threads");
const db = new (require(workerData.driver))(workerData.file, { readonly: true });
db.pragma("mmap_size = " + workerData.mmapSize);
parentPort.on("message", ({ sql, params }) => {
  try { parentPort.postMessage({ rows: db.prepare(sql).all(params) }); }
  catch (error) { parentPort.postMessage({ error }); }
});`;

interface Reader {
  queue: Promise<unknown>;
  worker?: Worker;
}

const readers = new WeakMap<DbConnection, Reader>();

function startWorker(db: DbConnection, reader: Reader): Worker {
  const worker = new Worker(READER_CODE, {
    eval: true,
    workerData: {
      driver: createRequire(import.meta.url).resolve("better-sqlite3"),
      file: db.$client.name,
      mmapSize: SQLITE_MMAP_SIZE_BYTES,
    },
  });
  worker.unref();
  // A silent exit must also fail the waiting read, or every later one would wait forever.
  worker.on("exit", () =>
    worker.emit("error", new Error("Read worker stopped")),
  );
  worker.on("error", () => {
    if (reader.worker === worker) reader.worker = undefined;
  });
  return worker;
}

/**
 * Runs a slow read on its own thread and read-only connection, so the server keeps answering.
 * Reads run one at a time. One whose `signal` aborts while it waits is skipped and returns nothing.
 */
export async function readInBackground<T>(
  db: DbConnection,
  query: SQL,
  signal?: AbortSignal,
): Promise<T[]> {
  // A second connection can't open an in-memory database.
  if (db.$client.memory) return db.all<T>(query);
  const reader = readers.get(db) ?? { queue: Promise.resolve() };
  readers.set(db, reader);
  const statement = new SQLiteSyncDialect().sqlToQuery(query);
  const read = async (): Promise<T[]> => {
    const worker = (reader.worker ??= startWorker(db, reader));
    worker.postMessage({ sql: statement.sql, params: statement.params });
    const [reply] = await once(worker, "message");
    if (reply.error) throw reply.error;
    return reply.rows;
  };
  // A crashed worker gets one replacement.
  const result = reader.queue.then(() =>
    signal?.aborted ? [] : read().catch(read),
  );
  reader.queue = result.catch(() => undefined);
  return result;
}
