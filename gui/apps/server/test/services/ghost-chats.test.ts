import { expect, it, vi } from "vitest";
import {
  chooseOffer,
  filterExistingFolders,
  invalidateGhostChatsCache,
  loadRecentSessionsCached,
  mapCandidatesToGhostChats,
  type RecentSessionCandidate,
} from "../../src/services/cloudroom/ghost-chats.js";

const MISSING = { "claude-code": "not_installed", codex: "not_installed", "acp-antigravity": "not_installed", "acp-cursor": "not_installed" };
const CHAT = { harness: "claude-code" as const, id: "1", title: "Fix login", projectId: null, project: "my-app" };
const CANDIDATE: RecentSessionCandidate = { harness: "claude-code", id: "1", title: "Fix login", folder: "/work/my-app" };
const STALE_CANDIDATE: RecentSessionCandidate = { harness: "claude-code", id: "stale", title: "Already imported", folder: "/work/my-app" };

/** What a computer gets offered: "import", the agents to connect, or "nothing". Agents left out aren't installed. */
function offer(agents: Record<string, string>, { chats = false, turn = false, app = "", removed = "" } = {}) {
  const states = Object.entries({ ...MISSING, ...agents }).filter(([id]) => id !== removed).map(([providerId, status]) => ({ providerId, displayName: providerId, status: status as "ready" }));
  const result = chooseOffer({ chats: chats ? [CHAT] : [], states, hasApp: (agent) => agent === app, turn });
  return result?.ask === "connect" ? result.agents.filter((agent) => agent.needs).map((agent) => agent.id) : result?.ask ?? "nothing";
}

// The rules David approved (docs/scopes/ghost-chats.md).
it("offers only what was found on this computer", () => {
  expect(offer({ "claude-code": "ready" })).toBe("nothing");
  expect(offer({ "claude-code": "ready" }, { chats: true })).toBe("import");
  expect(offer({ "claude-code": "ready", codex: "unauthenticated" })).toEqual(["codex"]);
  expect(offer({ "claude-code": "ready", codex: "expired" })).toEqual(["codex"]);
  expect(offer({ "claude-code": "ready", codex: "unsupported_version" })).toEqual(["codex"]);
  expect(offer({ "claude-code": "ready" }, { app: "acp-cursor" })).toEqual(["acp-cursor"]);
  expect(offer({ "claude-code": "ready", codex: "unknown" })).toBe("nothing");
});

it("takes turns when chats and a sign-in are both open", () => {
  const both = { "claude-code": "ready", codex: "unauthenticated" };
  expect(offer(both, { chats: true, turn: false })).toBe("import");
  expect(offer(both, { chats: true, turn: true })).toEqual(["codex"]);
});

it("asks which agent they use while none works, before any import", () => {
  expect(offer({ "cloudroom-agent": "ready" }, { chats: true })).toEqual(Object.keys(MISSING));
  expect(offer({}, { removed: "acp-cursor" })).toEqual(["claude-code", "codex", "acp-antigravity"]);
  expect(offer({ pi: "ready" })).toBe("nothing");
});

it("caches recent session scans per db/host, deduplicates concurrent calls, and retries after failures (#257)", async () => {
  const dbA = {} as never;
  const dbB = {} as never;
  let now = 1_000;
  let calls = 0;
  let release!: (sessions: RecentSessionCandidate[]) => void;

  const first = loadRecentSessionsCached(
    dbA,
    "host_1",
    () => {
      calls++;
      return new Promise<RecentSessionCandidate[]>((resolve) => {
        release = resolve;
      });
    },
    () => now,
  );
  const concurrent = loadRecentSessionsCached(
    dbA,
    "host_1",
    async () => {
      calls++;
      return [];
    },
    () => now,
  );
  expect(calls).toBe(1);

  release([CANDIDATE]);
  expect(await first).toEqual([CANDIDATE]);
  expect(await concurrent).toEqual([CANDIDATE]);

  // Within the 60s TTL, repeated requests reuse the cached scan.
  now += 30_000;
  expect(
    await loadRecentSessionsCached(
      dbA,
      "host_1",
      async () => {
        calls++;
        return [];
      },
      () => now,
    ),
  ).toEqual([CANDIDATE]);
  expect(calls).toBe(1);

  // Separate db handles and host IDs do not share cache entries.
  expect(
    await loadRecentSessionsCached(
      dbB,
      "host_1",
      async () => {
        calls++;
        return [];
      },
      () => now,
    ),
  ).toEqual([]);
  expect(calls).toBe(2);

  // Expired entries rescan, and rejections are never cached.
  now += 40_000;
  const fail = vi.fn(async () => {
    throw new Error("scan failed");
  });
  await expect(
    loadRecentSessionsCached(dbA, "host_1", fail, () => now),
  ).rejects.toThrow("scan failed");
  expect(fail).toHaveBeenCalledTimes(1);
  expect(
    await loadRecentSessionsCached(
      dbA,
      "host_1",
      async () => {
        calls++;
        return [CANDIDATE];
      },
      () => now,
    ),
  ).toEqual([CANDIDATE]);
  expect(calls).toBe(3);
});

it("invalidates cached scans and prevents stale in-flight scans from repopulating the cache (#257)", async () => {
  const db = {} as never;
  let now = 1_000;
  let releaseStale!: (sessions: RecentSessionCandidate[]) => void;

  const staleScan = loadRecentSessionsCached(
    db,
    "host_1",
    () =>
      new Promise<RecentSessionCandidate[]>((resolve) => {
        releaseStale = resolve;
      }),
    () => now,
  );

  // An import finishes while the older scan is still in flight.
  invalidateGhostChatsCache(db, "host_1");

  const freshScan = loadRecentSessionsCached(
    db,
    "host_1",
    async () => [CANDIDATE],
    () => now,
  );
  expect(await freshScan).toEqual([CANDIDATE]);

  // Late completion of the pre-invalidation scan must not overwrite fresh cache.
  releaseStale([STALE_CANDIDATE]);
  expect(await staleScan).toEqual([STALE_CANDIDATE]);

  now += 1_000;
  const afterStaleSettled = await loadRecentSessionsCached(
    db,
    "host_1",
    async () => [],
    () => now,
  );
  expect(afterStaleSettled).toEqual([CANDIDATE]);

  // Unscoped invalidation clears cached entries for the whole db handle.
  invalidateGhostChatsCache(db);
  const afterDbReset = await loadRecentSessionsCached(
    db,
    "host_1",
    async () => [],
    () => now,
  );
  expect(afterDbReset).toEqual([]);
});

it("maps projectId dynamically from live project sources (#257)", () => {
  expect(mapCandidatesToGhostChats([CANDIDATE], [], "host_1")).toEqual([
    {
      harness: "claude-code",
      id: "1",
      title: "Fix login",
      projectId: null,
      project: "my-app",
    },
  ]);

  const sources = [
    { hostId: "other", path: "/work/my-app", projectId: "proj_other" },
    { hostId: "host_1", path: "/work", projectId: "proj_parent" },
    { hostId: "host_1", path: "/work/my-app", projectId: "proj_exact" },
  ];
  expect(mapCandidatesToGhostChats([CANDIDATE], sources, "host_1")).toEqual([
    {
      harness: "claude-code",
      id: "1",
      title: "Fix login",
      projectId: "proj_exact",
      project: "my-app",
    },
  ]);

  expect(mapCandidatesToGhostChats([CANDIDATE], [], "host_1")[0]?.projectId).toBeNull();
});

it("deduplicates async folder checks and preserves macOS TCC guards (#257)", async () => {
  const checked: string[] = [];
  const existing = await filterExistingFolders(
    [
      "/home/alice/Documents/repo",
      "/home/alice/Documents/repo",
      "/work/live",
      "/work/live",
      "/work/gone",
    ],
    {
      asksFirst: (folder) => folder.includes("/Documents/"),
      exists: async (folder) => {
        checked.push(folder);
        return folder === "/work/live";
      },
      concurrency: 2,
    },
  );
  expect(checked).toEqual(["/work/live", "/work/gone"]);
  expect(existing.has("/home/alice/Documents/repo")).toBe(true);
  expect(existing.has("/work/live")).toBe(true);
  expect(existing.has("/work/gone")).toBe(false);
});
