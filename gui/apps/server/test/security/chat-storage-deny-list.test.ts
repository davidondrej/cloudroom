import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { gunzipSync } from "node:zlib";
import { AsyncSearchIndex, deleteThread, type StoredEventRow, updateThread } from "@cloudroom/db";
import { PERSONAL_PROJECT_ID } from "@cloudroom/domain";
import { privateDataPaths } from "@cloudroom/process-utils";
import { afterEach, expect, it } from "vitest";
import { openChatStorage } from "../../src/services/threads/chat-storage.js";
import { NotificationHub } from "../../src/ws/hub.js";
import { createTestDb } from "../helpers/test-app.js";
import { seedThread } from "../helpers/seed.js";

const SECRET = "SECRET_TOKEN_FROM_ANOTHER_THREAD";
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function makeDataDir(): string {
  const dataDir = mkdtempSync(join(tmpdir(), "chat-storage-"));
  cleanups.push(() => rmSync(dataDir, { force: true, recursive: true }));
  return dataDir;
}

function open(dataDir: string) {
  const errors: unknown[] = [];
  const storage = openChatStorage(dataDir, { onSearchError: (error) => errors.push(error) });
  cleanups.push(() => storage.searchIndex.close());
  return { errors, storage };
}

function segment(text: string, threadId = "thr_victim") {
  return { sourceKey: `user:${text}`, sourceKind: "user_message" as const, sourceSeq: 1, text, threadId };
}

async function searchThreads(index: AsyncSearchIndex, query: string) {
  return (await index.search(query, { limitPerGroup: 5 }))?.map((row) => row.threadId);
}

function eventRow(sequence: number): StoredEventRow {
  return {
    createdAt: 1_000 + sequence,
    data: JSON.stringify({ item: { text: `${SECRET} ${String(sequence)}`, type: "agentMessage" } }),
    id: `evt_${String(sequence)}`,
    itemId: `item_${String(sequence)}`,
    itemKind: "agentMessage",
    parentToolCallId: null,
    providerThreadId: null,
    scopeKind: "thread",
    sequence,
    threadId: "thr_victim",
    turnId: "turn_1",
    type: "item/completed",
  };
}

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

it("keeps every chat file it writes on the sandbox deny-read list (#2191)", async () => {
  const dataDir = makeDataDir();
  // v194's index, with a part that can't be deleted: a folder in its place.
  writeFileSync(join(dataDir, "search.db"), SECRET);
  mkdirSync(join(dataDir, "search.db-shm"));
  writeFileSync(join(dataDir, "search.db-shm", "stuck"), SECRET);

  const { errors, storage } = open(dataDir);
  expect(errors).toHaveLength(1);
  storage.historyStore.writeSnapshotSync("thr_victim", [eventRow(1)]);
  storage.historyStore.appendSync("thr_victim", [eventRow(2)]);
  storage.cloudHistoryCache.put("thr_cloud", "ses_1", [{ sequence: 1, text: SECRET }]);
  storage.searchIndex.enqueueUpsert([segment(SECRET)]);
  // A search writes the queued segment to disk first.
  expect(await searchThreads(storage.searchIndex, SECRET)).toEqual(["thr_victim"]);

  const written = filesUnder(dataDir);
  const holdsSecret = (file: string) => {
    const bytes = readFileSync(file);
    return bytes.includes(SECRET) || (file.endsWith(".gz") && gunzipSync(bytes).includes(SECRET));
  };
  // v194's index and its stuck part, the Local snapshot and tail, the Cloud cache, and the index (its WAL until a checkpoint).
  expect(written.filter(holdsSecret).length).toBeGreaterThanOrEqual(6);

  const denied = privateDataPaths(dataDir);
  const readable = written.filter(
    (file) => !denied.some((path) => file === path || file.startsWith(path + sep)),
  );
  expect(readable.map((file) => relative(dataDir, file))).toEqual([]);
});

it("fills the search index from cloudroom.db again after v194 used its own copy", async () => {
  const deps = { db: createTestDb(), hub: new NotificationHub() };
  const renamed = seedThread(deps, { projectId: PERSONAL_PROJECT_ID, title: "Quarterly zebra rollout" });
  const removed = seedThread(deps, { projectId: PERSONAL_PROJECT_ID, title: "Old ocelot notes" });
  const dataDir = makeDataDir();
  // v194 writes its own index beside cloudroom.db.
  const runV194 = async () => {
    const index = new AsyncSearchIndex({ dbPath: join(dataDir, "search.db") });
    index.enqueueUpsert([segment("zebra", renamed.id)]);
    expect(await searchThreads(index, "zebra")).toEqual([renamed.id]);
    await index.close();
  };
  const start = async () => {
    const { errors, storage } = open(dataDir);
    const { indexed } = await storage.searchIndex.backfillFromDb(deps.db);
    expect(errors).toEqual([]);
    expect(readdirSync(dataDir).filter((name) => name.startsWith("search.db"))).toEqual([]);
    return { index: storage.searchIndex, indexed };
  };

  await runV194();
  const upgraded = await start();
  expect(upgraded.indexed).toBeGreaterThan(0);
  expect(await searchThreads(upgraded.index, "zebra")).toEqual([renamed.id]);
  await upgraded.index.close();

  // A downgrade to v194, while the chats change: an edit, a new thread, a deleted thread.
  await runV194();
  updateThread(deps.db, deps.hub, renamed.id, { title: "Quarterly yak rollout" });
  const added = seedThread(deps, { projectId: PERSONAL_PROJECT_ID, title: "Walrus migration" });
  deleteThread(deps.db, deps.hub, removed.id);

  const upgradedAgain = await start();
  expect(upgradedAgain.indexed).toBeGreaterThan(0);
  expect(await searchThreads(upgradedAgain.index, "yak")).toEqual([renamed.id]);
  expect(await searchThreads(upgradedAgain.index, "walrus")).toEqual([added.id]);
  expect(await searchThreads(upgradedAgain.index, "zebra")).toEqual([]);
  expect(await searchThreads(upgradedAgain.index, "ocelot")).toEqual([]);
  await upgradedAgain.index.close();

  // A later start keeps the filled index.
  const restarted = await start();
  expect(restarted.indexed).toBe(0);
  expect(await searchThreads(restarted.index, "yak")).toEqual([renamed.id]);
});

it("finishes a search index fill after a live write and a stop", async () => {
  const deps = { db: createTestDb(), hub: new NotificationHub() };
  const thread = seedThread(deps, { projectId: PERSONAL_PROJECT_ID, title: "Quarterly zebra rollout" });
  const dataDir = makeDataDir();
  // A live write reaches the new index, then the app stops before the fill.
  const first = open(dataDir);
  first.storage.searchIndex.enqueueUpsert([segment("livewrite", thread.id)]);
  expect(await searchThreads(first.storage.searchIndex, "livewrite")).toEqual([thread.id]);
  await first.storage.searchIndex.close();

  const { storage } = open(dataDir);
  expect((await storage.searchIndex.backfillFromDb(deps.db)).indexed).toBeGreaterThan(0);
  expect(await searchThreads(storage.searchIndex, "zebra")).toEqual([thread.id]);
});
