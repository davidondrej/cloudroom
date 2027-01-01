import { afterEach, expect, it, vi } from "vitest";
import { createEnvironment } from "../../src/data/environments.js";
import { upsertHost } from "../../src/data/hosts.js";
import { createProject } from "../../src/data/projects.js";
import {
  findTerminals,
  insertTerminal,
  updateTerminals,
} from "../../src/data/terminal-sessions.js";
import { createThread } from "../../src/data/threads.js";
import { noopNotifier } from "../../src/notifier.js";
import { createMigratedConnection } from "../helpers/migrated-connection.js";

afterEach(() => vi.useRealTimers());

/** One terminal in a thread, one in its environment only, one in a folder. */
function setup() {
  vi.useFakeTimers({ now: 1_000 });
  const db = createMigratedConnection();
  const { id: hostId } = upsertHost(db, noopNotifier, { name: "test-host" });
  const { project } = createProject(db, noopNotifier, {
    name: "test-project",
    source: { type: "local_path", hostId, path: "/tmp/project" },
  });
  const { id: environmentId } = createEnvironment(db, noopNotifier, {
    providerOwnsPath: false,
    projectId: project.id,
    hostId,
    path: "/tmp/workspace",
    status: "ready",
  });
  const { id: threadId } = createThread(db, noopNotifier, {
    projectId: project.id,
    environmentId,
    providerId: "codex",
    status: "idle",
  });
  const insert = (
    place: { environmentId: string | null; threadId: string | null },
    status: "running" | "starting",
  ) => {
    vi.advanceTimersByTime(1);
    return insertTerminal(db, {
      ...place,
      cols: 80,
      hostId,
      initialCwd: "/tmp/workspace",
      rows: 24,
      status,
      title: "Terminal",
    }).id;
  };
  const inThread = insert({ environmentId, threadId }, "starting");
  const inEnvironment = insert({ environmentId, threadId: null }, "running");
  const inFolder = insert({ environmentId: null, threadId: null }, "running");
  return { db, environmentId, hostId, inEnvironment, inFolder, inThread, threadId };
}

it("finds terminals by where they belong and by status, oldest first", () => {
  const { db, environmentId, hostId, threadId, ...ids } = setup();
  const find = (filter: Parameters<typeof findTerminals>[1]) =>
    findTerminals(db, filter).map(({ id }) => id);

  expect(find({ hostId })).toEqual([ids.inThread, ids.inEnvironment, ids.inFolder]);
  expect(find({ threadId })).toEqual([ids.inThread]);
  expect(find({ environmentId })).toEqual([ids.inThread, ids.inEnvironment]);
  expect(find({ environmentId, threadId: null })).toEqual([ids.inEnvironment]);
  expect(find({ environmentId: null, threadId: undefined })).toEqual([ids.inFolder]);
  expect(find({ hostId, status: ["starting"] })).toEqual([ids.inThread]);
  expect(find({ hostId: "another-host" })).toEqual([]);
});

it("changes the matching rows only, and returns them", () => {
  const { db, hostId, inEnvironment, inFolder, inThread } = setup();
  vi.setSystemTime(5_000);
  const changed = updateTerminals(
    db,
    { hostId, status: ["running"] },
    { status: "exited", closeReason: "user", exitCode: 7 },
  );
  expect(changed.map(({ id }) => id).sort()).toEqual([inEnvironment, inFolder].sort());
  expect(changed[0]).toMatchObject({
    status: "exited",
    closeReason: "user",
    exitCode: 7,
    updatedAt: 5_000,
  });
  expect(findTerminals(db, { id: inThread })).toMatchObject([
    { status: "starting", closeReason: null, updatedAt: 1_001 },
  ]);
});
