import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { PERSONAL_PROJECT_ID } from "@cloudroom/domain";
import type {
  TeamSkill,
  TeamSkillAdded,
  TeamSkillList,
  TeamSkillText,
} from "@cloudroom/server-contract";
import { z } from "zod";
import { ApiError } from "../../errors.js";
import type { AppDeps } from "../../types.js";
import { CloudroomError } from "../cloudroom/client.js";
import { noteSkillDone } from "../cloudroom/activation.js";
import { cloudroom } from "../cloudroom/commands.js";
import { resolveProjectCommandWorkspace } from "../projects/project-workspace.js";
import { parseFrontmatter } from "./injected-skills.js";
import { REGISTRY_SKILL_NAME_PATTERN } from "./registry-parse.js";
import { TEAM_SKILL_FILE_NAME } from "./registry-skill-provenance.js";
import { invalidateCommandCatalog } from "./skill-catalog.js";
import {
  listProjectSkillFiles,
  listProjectSkills,
  readProjectSkill,
} from "./skill-listing.js";
import { isFakeSkill } from "./skill-safety.js";

// Team skills (docs/scopes/organizations.md#team-skills). The website keeps the team's list and texts
// (web/lib/org-skills.ts), and the list comes with the Organization plugin's own poll, so nothing here polls. A
// teammate's skill reaches this computer only by the person's click on Add or Update.
const SKILL_FILE = "SKILL.md";
/** Where agents keep their own skills. One with the same name is the person's: it is never offered over or replaced. */
const AGENT_ROOTS = [".agents/skills", ".claude/skills", ".codex/skills", ".pi/agent/skills"];
const OWN_SCOPES = new Set(["room-user", "provider-user", "shared-user"]);

const hash = z.string().regex(/^[0-9a-f]{64}$/u);
const remoteSkill = z.object({
  name: z.string().regex(REGISTRY_SKILL_NAME_PATTERN),
  who: z.string(), email: z.string(), photo: z.string().nullable(), mine: z.boolean(),
  description: z.string(), hash, at: z.string(),
});
type RemoteSkill = z.infer<typeof remoteSkill>;
const listReply = z.object({ skills: z.array(remoteSkill) });
/** `skills`: missing from an older website, null while its storage is down. */
const stateReply = z.object({ account: z.string().optional(), org: z.object({}).nullable(), skills: z.array(remoteSkill).nullish() });
const markerSchema = z.object({ hash });
const sourcesSchema = z.object({ account: z.string(), skills: z.record(z.string(), z.object({ path: z.string(), hash })) });
type Sources = z.infer<typeof sourcesSchema>;

interface Team { account: string; skills: RemoteSkill[] }
/** `refused`: edits the website said no to, like one with an API key in it. Each waits for the next edit. */
interface Service { team: Team | null; changes: number; queue: Promise<unknown>; refused: Map<string, { hash: string; why: string }> }
const services = new WeakMap<object, Service>();
function serviceOf(deps: AppDeps): Service {
  let service = services.get(deps.config);
  if (!service) services.set(deps.config, (service = { team: null, changes: 0, queue: Promise.resolve(), refused: new Map() }));
  return service;
}
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** One change at a time, so a background update can't bring back a skill whose sharing just stopped. */
function serial<T>(deps: AppDeps, work: () => Promise<T>): Promise<T> {
  const service = serviceOf(deps), run = service.queue.then(work);
  service.queue = run.catch(() => {});
  return run;
}

function remember(deps: AppDeps, team: Team | null): void {
  const service = serviceOf(deps);
  if (JSON.stringify(service.team) === JSON.stringify(team)) return;
  service.team = team;
  deps.hub.notifySystem(["plugins-changed"]);
}

function requireTeam(deps: AppDeps): Team {
  const { team } = serviceOf(deps);
  if (!team) throw new ApiError(409, "no_team", "You are not in a team yet. Create or join one at cloudroom.dev/org.");
  return team;
}

async function website(deps: AppDeps, body: Record<string, unknown>): Promise<unknown> {
  try {
    return await cloudroom(deps).sandboxes.org(body);
  } catch (error) {
    const status = error instanceof CloudroomError && error.status !== null && error.status < 500 ? error.status : 503;
    throw new ApiError(status as 400, "team_skills", error instanceof Error ? error.message : String(error));
  }
}

/** Reads the team's list from the Organization plugin's poll. Call it before the request: an answer that was on its way
 *  while something changed here is older than what this computer knows, so it is dropped. */
export function teamStateReader(deps: AppDeps): (reply: unknown) => void {
  const service = serviceOf(deps), at = service.changes;
  return (reply) => {
    const state = stateReply.safeParse(reply).data;
    if (!state || at !== service.changes) return;
    if (!state.org || !state.account) return remember(deps, null);
    const known = service.team?.account === state.account ? service.team.skills : [];
    remember(deps, { account: state.account, skills: state.skills ?? known });
    // Without a list, a skill that is still shared would look stopped.
    if (state.skills) void serial(deps, () => publishEdits(deps)).catch((error: unknown) => deps.logger.warn({ err: error }, "Team skills: an edit was not shared"));
  };
}

/** The poll failed. Offline keeps the team; a sign-out drops it, so nothing of it shows to the next account. */
export async function teamStateFailed(deps: AppDeps): Promise<void> {
  const account = await cloudroom(deps).sandboxes.snippets({ action: "identity" });
  if (serviceOf(deps).team?.account !== account) remember(deps, null);
}

const copyFolder = (deps: AppDeps, name: string) => path.join(deps.config.userSkillsRootPath, name);
/** This computer's copy of a teammate's skill. `edited`: the person changed it, so it is theirs now. */
function addedCopy(deps: AppDeps, name: string): { hash: string; edited: boolean } | null {
  const folder = copyFolder(deps, name);
  try {
    if (!lstatSync(folder).isDirectory()) return null;
    const marker = markerSchema.parse(JSON.parse(readFileSync(path.join(folder, TEAM_SKILL_FILE_NAME), "utf8")));
    const file = path.join(folder, SKILL_FILE);
    return { hash: marker.hash, edited: existsSync(file) && sha256(readFileSync(file, "utf8")) !== marker.hash };
  } catch { return null; }
}

function statusOf(deps: AppDeps, skill: RemoteSkill): TeamSkill["status"] {
  if (skill.mine) return "mine";
  const copy = addedCopy(deps, skill.name);
  if (copy) return copy.hash === skill.hash || copy.edited ? "added" : "update";
  const taken = [copyFolder(deps, skill.name), ...AGENT_ROOTS.map((root) => path.join(homedir(), root, skill.name))];
  return taken.some((folder) => existsSync(folder)) ? "own" : "new";
}

export function teamSkills(deps: AppDeps): TeamSkillList {
  const { team, refused } = serviceOf(deps);
  return { inTeam: team !== null, skills: (team?.skills ?? []).map((skill) => ({ ...skill, status: statusOf(deps, skill), problem: (skill.mine && refused.get(skill.name)?.why) || null })) };
}

/** The computer that shared a skill remembers its file, so an edit there reaches the team. */
const sourcesFile = (deps: AppDeps) => path.join(deps.config.dataDir, "cloudroom-team-skills.json");
async function readSources(deps: AppDeps, account: string): Promise<Sources> {
  const saved = await readFile(sourcesFile(deps), "utf8").then((text) => sourcesSchema.parse(JSON.parse(text)), () => null);
  return saved?.account === account ? saved : { account, skills: {} };
}
async function saveSources(deps: AppDeps, sources: Sources): Promise<void> {
  const file = sourcesFile(deps), temp = `${file}.${randomUUID()}.tmp`;
  await writeFile(temp, JSON.stringify(sources), { mode: 0o600 });
  await rename(temp, file);
}

async function send(deps: AppDeps, account: string, name: string, content: string): Promise<void> {
  const about = parseFrontmatter(content);
  if (about.name !== name) throw new ApiError(422, "team_skill_invalid", `Its SKILL.md must say "name: ${name}" at the top.`);
  const { skills } = listReply.parse(await website(deps, { action: "shareSkill", account, name, description: about.description, content }));
  serviceOf(deps).changes++;
  serviceOf(deps).refused.delete(name);
  remember(deps, { account, skills });
}

async function publishEdits(deps: AppDeps): Promise<void> {
  const { team, refused } = serviceOf(deps);
  if (!team) return;
  const sources = await readSources(deps, team.account), before = JSON.stringify(sources);
  for (const [name, source] of Object.entries(sources.skills)) {
    // Stopped on another computer, or by an admin.
    if (!team.skills.some((skill) => skill.mine && skill.name === name)) { delete sources.skills[name]; continue; }
    const content = await readFile(source.path, "utf8").catch(() => null), now = content === null ? null : sha256(content);
    if (content === null || now === null || now === source.hash) {
      if (now === source.hash && refused.delete(name)) deps.hub.notifySystem(["plugins-changed"]);
      continue;
    }
    if (refused.get(name)?.hash === now) continue;
    try {
      await send(deps, team.account, name, content);
      source.hash = now;
    } catch (error) {
      deps.logger.warn({ err: error, name }, "Team skills: an edit was not shared");
      // Offline tries again at the next poll.
      if (!(error instanceof ApiError) || error.status >= 500) continue;
      refused.set(name, { hash: now, why: error.message });
      deps.hub.notifySystem(["plugins-changed"]);
    }
  }
  if (JSON.stringify(sources) !== before) await saveSources(deps, sources);
}

/** Shares one of the person's own skills, by its ID (the app) or its name (`room-cli skill share`). */
export function shareTeamSkill(deps: AppDeps, wanted: { skillId?: string | undefined; name?: string | undefined }): Promise<TeamSkillList> {
  return serial(deps, async () => {
    const team = requireTeam(deps), workspace = resolveProjectCommandWorkspace(deps, { projectId: PERSONAL_PROJECT_ID });
    const skill = (await listProjectSkills(deps, { workspace })).find((item) => OWN_SCOPES.has(item.scope) && (wanted.skillId ? item.id === wanted.skillId : item.name === wanted.name));
    if (!skill) throw new ApiError(404, "not_found", `You have no skill called "${wanted.name ?? wanted.skillId}". List yours with room-cli skill list.`);
    const theirs = team.skills.find((item) => !item.mine && item.name === skill.name);
    if (theirs) throw new ApiError(409, "team_skill_taken", `${theirs.who} already shares a skill called ${skill.name}.`);
    const { files } = await listProjectSkillFiles(deps, { skillId: skill.id, workspace });
    if (files.some((file) => file !== SKILL_FILE)) throw new ApiError(422, "team_skill_files", `${skill.name} has more files than its SKILL.md. Only one-file skills can be shared for now.`);
    const { content } = await readProjectSkill(deps, { skillId: skill.id, path: SKILL_FILE, workspace });
    await send(deps, team.account, skill.name, content);
    const sources = await readSources(deps, team.account);
    sources.skills[skill.name] = { path: skill.filePath, hash: sha256(content) };
    await saveSources(deps, sources);
    return teamSkills(deps);
  });
}

/** Teammates who added it keep their copy. */
export function stopTeamSkill(deps: AppDeps, name: string): Promise<TeamSkillList> {
  return serial(deps, async () => {
    const team = requireTeam(deps);
    if (!team.skills.some((skill) => skill.name === name)) throw new ApiError(404, "not_found", `Your team has no shared skill called "${name}".`);
    const { skills } = listReply.parse(await website(deps, { action: "stopSkill", name }));
    serviceOf(deps).changes++;
    remember(deps, { account: team.account, skills });
    const sources = await readSources(deps, team.account);
    if (sources.skills[name]) { delete sources.skills[name]; await saveSources(deps, sources); }
    return teamSkills(deps);
  });
}

/** A teammate's skill as it is now, to read before adding it. */
export async function readTeamSkill(deps: AppDeps, name: string): Promise<TeamSkillText> {
  requireTeam(deps);
  const text = z.object({ name: z.literal(name), hash, content: z.string() }).parse(await website(deps, { action: "skill", name }));
  if (sha256(text.content) !== text.hash || parseFrontmatter(text.content).name !== name) throw new ApiError(502, "team_skill_invalid", "This skill arrived damaged. Try again.");
  return text;
}

/** Adds a teammate's skill, or its newest text. The route takes only the person's own click. `seen` is the text they were
 *  shown: a teammate's edit in between is refused, so nobody adds words they didn't get to see. */
export function addTeamSkill(deps: AppDeps, name: string, seen: string): Promise<TeamSkillAdded> {
  return serial(deps, async () => {
    const skill = requireTeam(deps).skills.find((item) => !item.mine && item.name === name);
    if (!skill) throw new ApiError(404, "not_found", "Your team no longer shares this skill.");
    const status = statusOf(deps, skill);
    if (status === "own") throw new ApiError(409, "team_skill_own", `You already have a skill called ${name}, so Cloudroom left it alone.`);
    const { content, hash: newest } = await readTeamSkill(deps, name);
    if (newest !== seen) throw new ApiError(409, "team_skill_changed", `${skill.who} just changed this skill. Look at it again, then add it.`);
    const folder = copyFolder(deps, name), temp = path.join(deps.config.userSkillsRootPath, `.tmp-import-${name}-${randomUUID()}`);
    if (status !== "added") {
      try {
        await mkdir(temp, { recursive: true });
        await writeFile(path.join(temp, TEAM_SKILL_FILE_NAME), JSON.stringify({ hash: newest }));
        await writeFile(path.join(temp, SKILL_FILE), content);
        if (await isFakeSkill(temp)) throw new ApiError(422, "team_skill_fake", "It's a fake that installs malware, so Cloudroom blocked it.");
        if (status === "new") await rename(temp, folder);
        else for (const file of [TEAM_SKILL_FILE_NAME, SKILL_FILE]) await rename(path.join(temp, file), path.join(folder, file));
      } finally { await rm(temp, { recursive: true, force: true }); }
      invalidateCommandCatalog();
      void noteSkillDone(deps).catch(() => {});
      deps.hub.notifySystem(["plugins-changed"]);
    }
    const { skippedOwner } = await cloudroom(deps).syncSkillNow(name).catch((error: unknown) => {
      deps.logger.warn({ err: error }, "Added team skill could not be synced to cloud sandboxes");
      return { skippedOwner: null };
    });
    return { filePath: path.join(folder, SKILL_FILE), ...(skippedOwner ? { cloudSkippedOwner: skippedOwner } : {}) };
  });
}
