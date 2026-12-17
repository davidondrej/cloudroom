import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative, sep } from "node:path";
import { isHostPathWithin } from "@cloudroom/domain";
import { getAppSettings, listProjectSourcesByProjectIds, listPublicProjects } from "@cloudroom/db";
import type { SystemProviderState } from "@cloudroom/server-contract";
import type { AppDeps } from "../../types.js";
import { getProviderStates } from "../system/provider-states.js";
import { startedThreads } from "./activation.js";
import { MAC_PRIVACY_FOLDERS } from "./local-repos.js";
import { claudeHome, findSessions, type SessionHarness } from "./session-import.js";

// Ghost chats (docs/scopes/ghost-chats.md): what the sidebar offers someone who hasn't started many threads yet.
export const GHOST_AGENTS = ["claude-code", "codex", "acp-antigravity", "acp-cursor"] as const;
export const GHOST_ASKS = ["import", "connect"] as const;
const MAX_STARTED = 10;
const RANGE_MS = 30 * 86_400_000;
const BUILT_IN = ["cloudroom-agent", "uncensored"];
/** An agent's desktop app counts as having it. ChatGPT and Claude don't: many people only chat there. */
const DESKTOP_APPS: Partial<Record<string, string>> = { codex: "Codex", "acp-antigravity": "Antigravity", "acp-cursor": "Cursor" };

interface GhostChat { harness: SessionHarness; id: string; title: string; projectId: string | null; project: string }
type GhostOffer =
  | { ask: "import"; chats: GhostChat[] }
  /** `choose`: no agent works yet, so the user picks from all four. */
  | { ask: "connect"; choose: boolean; agents: { id: string; name: string; ready: boolean; installed: boolean }[] };

/** The one thing to offer now, or nothing. `turn` flips at each app start, so two open asks take turns. */
export function chooseOffer({ chats, states, hasApp, turn }: {
  chats: GhostChat[]; states: Pick<SystemProviderState, "providerId" | "displayName" | "status">[]; hasApp: (agent: string) => boolean; turn: boolean;
}): GhostOffer | null {
  // A check that failed proves nothing, so that agent is never asked about.
  const known = GHOST_AGENTS.flatMap((id) => states.filter((state) => state.providerId === id && state.status !== "unknown"));
  const choose = known.length === GHOST_AGENTS.length && !states.some((state) => state.status === "ready" && !BUILT_IN.includes(state.providerId));
  const agents = known.map(({ providerId: id, displayName: name, status }) => ({ id, name, ready: status === "ready", installed: status !== "not_installed" }))
    .filter((agent) => choose || agent.installed || hasApp(agent.id));
  // Without a working agent an imported chat can't go on, so that ask comes first.
  if (agents.some((agent) => !agent.ready) && (choose || turn || !chats.length)) return { ask: "connect", choose, agents };
  return chats.length ? { ask: "import", chats } : null;
}

export async function ghostOffer(deps: AppDeps, { hostId, closed, turn }: { hostId: string; closed: string[]; turn: boolean }): Promise<GhostOffer | null> {
  if (await startedThreads(deps) > MAX_STARTED) return null; // Active users stop here, before anything is scanned.
  const removed = getAppSettings(deps.db).hiddenProviderIds;
  const [chats, states] = await Promise.all([
    closed.includes("import") ? [] : importableChats(deps, hostId),
    closed.includes("connect") ? [] : getProviderStates(deps, { hostId }).then(({ providers }) => providers.filter(({ providerId }) => !removed.includes(providerId))),
  ]);
  return chooseOffer({ chats, states, hasApp, turn });
}

const hasApp = (agent: string) => {
  const name = DESKTOP_APPS[agent];
  return name !== undefined && existsSync(process.platform === "win32" ? join(process.env.LOCALAPPDATA ?? "", "Programs", name) : `/Applications/${name}.app`);
};

/** macOS asks the user before an app looks in these. Nobody clicked anything yet, so they count without a look. */
const asksFirst = (folder: string) => folder.startsWith("/Volumes/") || MAC_PRIVACY_FOLDERS.has(relative(homedir(), folder).split(sep)[0]!);

/** Chats from the last 30 days, newest first, grouped by folder name. The import itself looks inside, and groups by Git repo. */
async function importableChats(deps: AppDeps, hostId: string): Promise<GhostChat[]> {
  const { sessions } = await findSessions(deps, claudeHome(), {});
  const sources = listProjectSourcesByProjectIds(deps.db, listPublicProjects(deps.db, "all").map((project) => project.id)).filter((source) => source.hostId === hostId);
  return sessions
    .filter(({ cwd, updatedAt }) => Date.now() - updatedAt < RANGE_MS && (asksFirst(cwd) || existsSync(cwd)))
    .map(({ harness, id, title, cwd, project, projectName }) => {
      const folder = project ?? cwd.replace(/[\\/]\.claude[\\/]worktrees[\\/].*$/, "");
      const owner = sources.filter((source) => isHostPathWithin({ rootPath: source.path, candidatePath: folder })).sort((a, b) => b.path.length - a.path.length)[0];
      return { harness, id, title, projectId: owner?.projectId ?? null, project: projectName ?? basename(folder) };
    });
}
