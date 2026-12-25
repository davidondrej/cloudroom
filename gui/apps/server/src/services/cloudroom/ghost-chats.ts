import { access } from "node:fs/promises";
import { basename, join } from "node:path";
import { isHostPathWithin } from "@cloudroom/domain";
import { getAppSettings, listProjectSourcesByProjectIds, listPublicProjects } from "@cloudroom/db";
import type { SystemProviderState } from "@cloudroom/server-contract";
import type { AppDeps } from "../../types.js";
import { getProviderStates } from "../system/provider-states.js";
import { startedThreads } from "./activation.js";
import { macAsksFirst } from "./local-repos.js";
import { claudeHome, findSessions, type SessionHarness } from "./session-import.js";

// Ghost chats (docs/scopes/ghost-chats.md): what the sidebar offers someone who hasn't started many threads yet.
export const GHOST_AGENTS = ["claude-code", "codex", "acp-antigravity", "acp-cursor"] as const;
export const GHOST_ASKS = ["import", "connect"] as const;
const MAX_STARTED = 10;
const RANGE_MS = 30 * 86_400_000;
const IMPORTABLE_CHATS_CACHE_TTL_MS = 60_000;
const EXISTS_CHECK_CONCURRENCY = 16;
const BUILT_IN = ["cloudroom-agent", "uncensored"];
/** An agent's desktop app counts as having it. ChatGPT and Claude don't: many people only chat there. */
const DESKTOP_APPS: Partial<Record<string, string>> = { codex: "Codex", "acp-antigravity": "Antigravity", "acp-cursor": "Cursor" };

/** What Connect does first. An agent that works needs nothing. */
const NEEDS = { ready: null, not_installed: "install", unsupported_version: "update", unauthenticated: "login", expired: "login", unknown: null } as const;

export interface GhostChat { harness: SessionHarness; id: string; title: string; projectId: string | null; project: string }
export interface RecentSessionCandidate {
  harness: SessionHarness;
  id: string;
  title: string;
  folder: string;
  projectName?: string;
}
type GhostOffer =
  | { ask: "import"; chats: GhostChat[] }
  /** `choose`: no agent works yet, so the user picks one. */
  | { ask: "connect"; choose: boolean; agents: { id: string; name: string; needs: (typeof NEEDS)[keyof typeof NEEDS] }[] };

interface CachedRecentSessions {
  expiresAt: number;
  generation: number;
  sessions?: RecentSessionCandidate[];
  pending?: Promise<RecentSessionCandidate[]>;
}

const recentSessionsCache = new WeakMap<AppDeps["db"], Map<string, CachedRecentSessions>>();
const hostGenerations = new WeakMap<AppDeps["db"], Map<string, number>>();
const dbGenerations = new WeakMap<AppDeps["db"], number>();

function currentGeneration(db: AppDeps["db"], hostId: string): number {
  return (dbGenerations.get(db) ?? 0) + (hostGenerations.get(db)?.get(hostId) ?? 0);
}

/**
 * Invalidates cached ghost-chat session scans for a database (optionally scoped
 * to one host) and bumps the generation so an in-flight scan started before
 * invalidation cannot repopulate stale entries when it resolves.
 */
export function invalidateGhostChatsCache(db: AppDeps["db"], hostId?: string): void {
  if (hostId === undefined) {
    dbGenerations.set(db, (dbGenerations.get(db) ?? 0) + 1);
    recentSessionsCache.delete(db);
    return;
  }
  let byHost = hostGenerations.get(db);
  if (!byHost) {
    byHost = new Map();
    hostGenerations.set(db, byHost);
  }
  byHost.set(hostId, (byHost.get(hostId) ?? 0) + 1);
  recentSessionsCache.get(db)?.delete(hostId);
}

/**
 * Caches recent session candidates per database handle and host ID for a short
 * TTL, sharing one in-flight scan across concurrent requests, guarding against
 * stale pre-invalidation writes, and never caching errors.
 */
export function loadRecentSessionsCached(
  db: AppDeps["db"],
  hostId: string,
  loader: () => Promise<RecentSessionCandidate[]>,
  now = Date.now,
): Promise<RecentSessionCandidate[]> {
  let byHost = recentSessionsCache.get(db);
  if (!byHost) {
    byHost = new Map();
    recentSessionsCache.set(db, byHost);
  }
  const generation = currentGeneration(db, hostId);
  const existing = byHost.get(hostId);
  if (existing?.sessions !== undefined && existing.generation === generation && now() < existing.expiresAt) {
    return Promise.resolve(existing.sessions);
  }
  if (existing?.pending !== undefined && existing.generation === generation) {
    return existing.pending;
  }
  const pending = loader().then(
    (sessions) => {
      if (currentGeneration(db, hostId) === generation) {
        let target = recentSessionsCache.get(db);
        if (!target) {
          target = new Map();
          recentSessionsCache.set(db, target);
        }
        target.set(hostId, {
          generation,
          sessions,
          expiresAt: now() + IMPORTABLE_CHATS_CACHE_TTL_MS,
        });
      }
      return sessions;
    },
    (error: unknown) => {
      if (recentSessionsCache.get(db)?.get(hostId)?.pending === pending) {
        recentSessionsCache.get(db)?.delete(hostId);
      }
      throw error;
    },
  );
  byHost.set(hostId, { generation, expiresAt: 0, pending });
  return pending;
}

/** Maps cached session candidates to live project ownership on each read. */
export function mapCandidatesToGhostChats(
  candidates: readonly RecentSessionCandidate[],
  sources: readonly { hostId: string; path: string; projectId: string }[],
  hostId: string,
): GhostChat[] {
  const hostSources = sources.filter((source) => source.hostId === hostId);
  return candidates.map(({ harness, id, title, folder, projectName }) => {
    const owner = hostSources
      .filter((source) => isHostPathWithin({ rootPath: source.path, candidatePath: folder }))
      .sort((a, b) => b.path.length - a.path.length)[0];
    return {
      harness,
      id,
      title,
      projectId: owner?.projectId ?? null,
      project: projectName ?? basename(folder),
    };
  });
}

/** Deduplicates folders and checks existence asynchronously, preserving macOS TCC guards. */
export async function filterExistingFolders(
  cwds: readonly string[],
  options: {
    asksFirst?: (folder: string) => boolean;
    exists?: (folder: string) => Promise<boolean>;
    concurrency?: number;
  } = {},
): Promise<ReadonlySet<string>> {
  const asksFirst = options.asksFirst ?? macAsksFirst;
  const exists = options.exists ?? ((folder: string) => access(folder).then(() => true, () => false));
  const present = new Set<string>();
  const toCheck: string[] = [];
  for (const folder of new Set(cwds)) {
    if (asksFirst(folder)) present.add(folder);
    else toCheck.push(folder);
  }
  if (toCheck.length > 0) {
    let cursor = 0;
    const workers = Math.max(1, Math.min(options.concurrency ?? EXISTS_CHECK_CONCURRENCY, toCheck.length));
    await Promise.all(
      Array.from({ length: workers }, async () => {
        while (cursor < toCheck.length) {
          const folder = toCheck[cursor++]!;
          if (await exists(folder)) present.add(folder);
        }
      }),
    );
  }
  return present;
}

/** The one thing to offer now, or nothing. `turn` flips at each app start, so two open asks take turns. */
export function chooseOffer({ chats, states, hasApp, turn }: {
  chats: GhostChat[]; states: Pick<SystemProviderState, "providerId" | "displayName" | "status">[]; hasApp: (agent: string) => boolean; turn: boolean;
}): GhostOffer | null {
  const asked = GHOST_AGENTS.flatMap((id) => states.filter((state) => state.providerId === id));
  // A check that failed proves nothing, so that agent is never asked about.
  const known = asked.filter((state) => state.status !== "unknown");
  const choose = known.length === asked.length && !states.some((state) => state.status === "ready" && !BUILT_IN.includes(state.providerId));
  const agents = known.map(({ providerId: id, displayName: name, status }) => ({ id, name, needs: NEEDS[status] }))
    .filter((agent) => choose || agent.needs !== "install" || hasApp(agent.id));
  // Without a working agent an imported chat can't go on, so that ask comes first.
  if (agents.some((agent) => agent.needs) && (choose || turn || !chats.length)) return { ask: "connect", choose, agents };
  return chats.length ? { ask: "import", chats } : null;
}

export async function ghostOffer(deps: AppDeps, { hostId, closed, turn }: { hostId: string; closed: string[]; turn: boolean }): Promise<GhostOffer | null> {
  if (await startedThreads(deps) > MAX_STARTED) return null; // Active users stop here, before anything is scanned.
  const removed = getAppSettings(deps.db).hiddenProviderIds;
  const needConnect = !closed.includes("connect");
  const [candidates, states, installedApps] = await Promise.all([
    closed.includes("import") ? [] : loadRecentSessionsCached(deps.db, hostId, () => scanRecentSessions(deps)),
    needConnect ? getProviderStates(deps, { hostId }).then(({ providers }) => providers.filter(({ providerId }) => !removed.includes(providerId))) : [],
    needConnect ? findInstalledApps() : new Set<string>(),
  ]);
  const chats =
    candidates.length === 0
      ? []
      : mapCandidatesToGhostChats(
          candidates,
          listProjectSourcesByProjectIds(deps.db, listPublicProjects(deps.db, "all").map((project) => project.id)),
          hostId,
        );
  return chooseOffer({ chats, states, hasApp: (agent) => installedApps.has(agent), turn });
}

async function findInstalledApps(): Promise<ReadonlySet<string>> {
  const found = await Promise.all(
    GHOST_AGENTS.map(async (agent) => {
      const name = DESKTOP_APPS[agent];
      if (name === undefined) return null;
      const appPath = process.platform === "win32" ? join(process.env.LOCALAPPDATA ?? "", "Programs", name) : `/Applications/${name}.app`;
      return (await access(appPath).then(() => true, () => false)) ? agent : null;
    }),
  );
  return new Set(found.filter((agent) => agent !== null));
}

/** Chats from the last 30 days, newest first, grouped by folder name. Project ownership is mapped live per request. */
async function scanRecentSessions(deps: AppDeps): Promise<RecentSessionCandidate[]> {
  const { sessions } = await findSessions(deps, claudeHome(), {});
  const cutoff = Date.now() - RANGE_MS;
  const recent = sessions.filter(({ updatedAt }) => updatedAt > cutoff);
  const existingFolders = await filterExistingFolders(recent.map(({ cwd }) => cwd));
  return recent
    .filter(({ cwd }) => existingFolders.has(cwd))
    .map(({ harness, id, title, cwd, project, projectName }) => ({
      harness,
      id,
      title,
      folder: project ?? cwd.replace(/[\\/]\.claude[\\/]worktrees[\\/].*$/, ""),
      ...(projectName !== undefined ? { projectName } : {}),
    }));
}
