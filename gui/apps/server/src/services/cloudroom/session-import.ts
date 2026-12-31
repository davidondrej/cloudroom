import { execFile } from "node:child_process";
import {
  accessSync,
  constants,
  createReadStream,
  readdirSync,
  statSync,
} from "node:fs";
import { access, copyFile, mkdir, open, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, win32 } from "node:path";
import { promisify } from "node:util";
import { createInterface } from "node:readline";
import { pipeline } from "node:stream";
import { createZstdDecompress } from "node:zlib";
import { randomUUID } from "node:crypto";
import { isNotNull } from "drizzle-orm";
import { areHostPathsEqual, isHostPathWithin } from "@cloudroom/domain";
import { gitSafetyArgs } from "@cloudroom/host-workspace";
import { events, findOrCreateProjectByLocalPathSource, getThread, listProjectSourcesByProjectIds, listPublicProjects, type StoredEventRow } from "@cloudroom/db";
import { ApiError } from "../../errors.js";
import type { AppDeps } from "../../types.js";
import { createThreadFromRequest } from "../threads/thread-create.js";
import { fillProjectGitRemote } from "../projects/project-source-setup.js";
import { requireNonDestroyedHostWithStatus } from "../lib/entity-lookup.js";
import { assertUsableHostId } from "../hosts/primary-host.js";
import { parseStoredEvent } from "../threads/thread-data.js";
import { createClientTurnRequestId } from "../threads/thread-events.js";
import { requireThisComputer, waitForStart } from "./bb-import.js";
import { invalidateGhostChatsCache } from "./ghost-chats.js";
import { folderExists, missingDir, scanFiles, type FileScan } from "./session-files.js";
import { conductorClaims, conductorExport, createMoreThread, isMoreHarness, linkExportFolder, conductorSessions, hermesSessions, moreTurns, piSessions, scanT3, type MoreHarness } from "./session-import-more.js";
import { antigravitySessions, cursorSessions, opencodeSessions } from "./session-import-agents.js";

export type SessionHarness = "claude-code" | "codex" | MoreHarness;
export interface NativeSession { harness: SessionHarness; id: string; title: string; cwd: string; updatedAt: number }
export interface SessionImportResult {
  imported: { harness: SessionHarness; id: string; threadId: string; projectId: string; title: string }[];
  skipped: { harness: SessionHarness; id: string; title: string; reason: string }[];
}

// Chats discovery leaves out (#2314): one by one when a person may expect them, else a count per reason, so none vanish silently.
export interface LeftOut {
  t3Error?: string;
  skipped: (SessionImportResult["skipped"][number] & { updatedAt: number })[];
  leftOut: { harness: SessionHarness; reason: string; count: number }[];
}
// `skip`: why the import would bring nothing over. findSessions reports such a chat in `skipped` and never lists it.
export interface Found extends NativeSession { path: string; skip?: string; project?: string; projectName?: string; repo?: string; native?: { harness: string; id?: string; path?: string; moved?: boolean } }
export interface Turn { at: number; text: string; model: string; replies: { at: number; text: string }[]; importedClaudeCheckpointId?: string }
export type Line = Record<string, any>;

export const claudeHome = () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
const codexHome = () => process.env.CODEX_HOME || join(homedir(), ".codex");
const OWN_CODEX_ORIGINATORS = /^(bb|cloudroom|cloud_agents|codex_exec|teleport)/;
const execFileAsync = promisify(execFile);
// The Codex app gives each chat without a project its own folder in here. They share one project (#4189).
const CODEX_SCRATCH = /^(.*[\\/]Documents[\\/]Codex)[\\/]\d{4}-\d\d-\d\d[\\/][^\\/]+$/;
// Codex's model history adds these to user messages: setup context, AGENTS.md, shell commands, interrupts, image tags.
const CODEX_CONTEXT = /^(<(environment_context|user_instructions|user_shell_command|user_action|turn_aborted|subagent_notification|skill)>[\s\S]*<\/\2>|# AGENTS\.md instructions for [\s\S]*<\/INSTRUCTIONS>|<\/?image\b[^>]*>)$/i;
const SCRIPT = "run by a script or another app, Cloudroom included", EMPTY = "with no messages";
// Claude's own session-list summaries: no metadata sets them apart, only this first prompt (#3844).
const CLAUDE_SUMMARY = "Context: This summary will be shown in a list to help users and Claude choose";
type CodexFormat = "event" | "response";
interface CodexLine { at: number; model?: string; user: string | null; reply: string | null }
let queue: Promise<unknown> = Promise.resolve();

export async function listNativeSessions(deps: AppDeps, claudeDir?: string, left?: LeftOut): Promise<NativeSession[]> {
  const { sessions: found, t3Error } = await findSessions(deps, await claudeSource(claudeDir), { left });
  if (left && t3Error) left.t3Error = t3Error;
  left?.skipped.sort((a, b) => b.updatedAt - a.updatedAt);
  left?.leftOut.sort((a, b) => b.count - a.count);
  return found.map(({ path: _path, native: _native, project: _project, projectName: _projectName, ...session }) => session);
}

function leaveOut(left: LeftOut | undefined, harness: SessionHarness, reason: string): null {
  const entry = left?.leftOut.find((item) => item.harness === harness && item.reason === reason);
  if (entry) entry.count++;
  else left?.leftOut.push({ harness, reason, count: 1 });
  return null;
}

function oneAtATime(task: () => Promise<SessionImportResult>): Promise<SessionImportResult> {
  const result = queue.then(task, task);
  queue = result.catch(() => null);
  return result;
}

// `allOrNothing` (`room-cli import --id`): if any chosen chat is gone after the rescan, create nothing.
export function importNativeSessions(deps: AppDeps, hostId: string, wanted: { harness: SessionHarness; id: string }[], claudeDir?: string, allOrNothing = false): Promise<SessionImportResult> {
  return oneAtATime(async () => {
    try {
      return await run(deps, hostId, wanted, async () => findSessions(deps, await claudeSource(claudeDir), { wanted }), allOrNothing);
    } finally {
      invalidateGhostChatsCache(deps.db, hostId);
    }
  });
}

// `room-cli import claude-code --config-dir`: another Claude Code config folder (a CLAUDE_CONFIG_DIR) on this computer.
async function claudeSource(dir: string | undefined): Promise<string> {
  if (dir === undefined) return claudeHome();
  if (isAbsolute(dir) && (await stat(join(dir, "projects")).catch(() => null))?.isDirectory()) return dir;
  throw new ApiError(400, "claude_config_dir", `No Claude Code chats in ${dir}. Pass the folder set as CLAUDE_CONFIG_DIR, the one with a "projects" folder inside.`);
}

// Claude Code forks a session only from its own config folder, so a chat from another one is copied there. The original stays.
// Claude looks for the session in every project folder there, so a different copy in any of them would be forked instead,
// losing turns. That chat is skipped and no file is changed.
async function stageClaudeSession(path: string, copy = true): Promise<string | undefined> {
  const root = join(claudeHome(), "projects"), target = join(root, basename(dirname(path)), basename(path));
  if (target === path) return;
  const source = await readFile(path);
  let found = false;
  for (const folder of await readdir(root).catch(() => [] as string[])) {
    const other = join(root, folder, basename(path));
    const existing = await readFile(other).catch(() => null);
    if (!existing) continue;
    if (!existing.equals(source)) return `A different copy of this chat is already in ${other}. Remove or update that copy, then import again.`;
    if (other === target) found = true;
  }
  if (found || !copy) return;
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  await copyFile(path, target, constants.COPYFILE_EXCL);
}

export async function listConductorExport(deps: AppDeps, path: string): Promise<NativeSession[]> {
  const { sessions, cleanup } = await conductorExport(deps, path);
  await cleanup();
  return sessions.filter(await importFilter(deps)).map(({ path: _path, native: _native, project: _project, projectName: _projectName, repo: _repo, ...session }) => session);
}

export function importConductorExport(deps: AppDeps, hostId: string, path: string): Promise<SessionImportResult> {
  return oneAtATime(async () => {
    const { sessions, cleanup } = await conductorExport(deps, path);
    try {
      const fresh = sessions.filter(await importFilter(deps));
      return await run(deps, hostId, fresh.map(({ harness, id }) => ({ harness, id })), async () => ({ sessions: fresh }));
    } finally {
      invalidateGhostChatsCache(deps.db, hostId);
      await cleanup();
    }
  });
}

async function pathExists(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false);
}

async function readImportMap(mapPath: string): Promise<Record<string, string>> {
  try {
    return JSON.parse(await readFile(mapPath, "utf8")) as Record<string, string>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

async function run(deps: AppDeps, hostId: string, wanted: { harness: SessionHarness; id: string }[], scan: () => Promise<{ sessions: Found[]; t3Error?: string }>, allOrNothing = false): Promise<SessionImportResult> {
  requireNonDestroyedHostWithStatus(deps, hostId);
  assertUsableHostId(deps, { hostId });
  requireThisComputer(deps, hostId);
  await deps.providerRegistry.whenRegistrationsSettled();
  const mapPath = join(deps.config.dataDir, "session-imports.json");
  const map = await readImportMap(mapPath);
  const { sessions, t3Error } = await scan();
  const missing = (harness: SessionHarness) => harness === "t3code" && t3Error ? t3Error : "Not found, or already in Cloudroom.";
  const found = new Map(sessions.map((session) => [`${session.harness}:${session.id}`, session]));
  if (allOrNothing) {
    const blocked: string[] = [];
    for (const { harness, id } of wanted) {
      const session = found.get(`${harness}:${id}`);
      const ready = session ? await prepare(session, false).catch((error) => ({ reason: error instanceof Error ? error.message : String(error) })) : { reason: missing(harness) };
      if ("reason" in ready) blocked.push(`${id}: ${ready.reason}`);
    }
    if (blocked.length) throw new ApiError(409, "import_not_found", `Nothing was imported. ${blocked.join(" ")}`);
  }
  const result: SessionImportResult = { imported: [], skipped: [] };
  const handled = new Set<string>();
  for (const { harness, id } of wanted) {
    const key = `${harness}:${id}`;
    if (handled.has(key)) continue;
    handled.add(key);
    const session = found.get(key);
    const skip = (reason: string) => result.skipped.push({ harness, id, title: session?.title ?? id, reason });
    if (!session) { skip(missing(harness)); continue; }
    try {
      const ready = await prepare(session, true);
      if ("reason" in ready) { skip(ready.reason); continue; }
      const thread = await createImportedThread(deps, hostId, session, ready.turns);
      map[key] = thread.id;
      if (session.native?.id) map[`${session.native.harness}:${session.native.id}`] = thread.id;
      await writeFile(mapPath, JSON.stringify(map, null, 2), { mode: 0o600 });
      if (await waitForStart(deps, thread.id) === "error") skip(`Copied to ${thread.id}, but it could not be set up. Open it to retry.`);
      else result.imported.push({ harness, id, threadId: thread.id, projectId: thread.projectId, title: session.title });
    } catch (error) {
      skip(error instanceof Error ? error.message : String(error));
    }
  }
  return result;
}

// Why an import skips this chat, or its turns. `copy` stages a Claude chat from another config folder into the default one.
async function prepare(session: Found, copy: boolean): Promise<{ reason: string } | { turns: Turn[] }> {
  const { harness } = session;
  if (!(await pathExists(session.cwd))) return { reason: `Its folder no longer exists: ${session.cwd}` };
  const turns = harness === "claude-code" ? await claudeTurns(session.path) : harness === "codex" ? await codexTurns(session.path) : await moreTurns(session);
  if (!turns.length) return { reason: harness === "codex" ? "This Codex chat has no text messages Cloudroom can read, for example only images or shell commands." : "No messages to bring over." };
  const conflict = harness === "claude-code" ? await stageClaudeSession(session.path, copy) : undefined;
  return conflict ? { reason: conflict } : { turns };
}

interface ScanOptions {
  left?: LeftOut;
  wanted?: { harness: SessionHarness; id: string }[];
  signal?: AbortSignal;
  report?: (harness: SessionHarness, sessions: Found[], error?: string) => void;
}

export async function findSessions(deps: AppDeps, claudeDir: string, { left, wanted, report, signal }: ScanOptions) {
  const clicked = wanted !== undefined;
  const existsCache = new Map<string, boolean>();
  const customExistsCache = new WeakMap<(folder: string) => boolean, Map<string, boolean>>();
  const exists: FileScan["exists"] = (folder, look) => {
    const cache = look ? customExistsCache.get(look) ?? (() => {
      const next = new Map<string, boolean>();
      customExistsCache.set(look, next);
      return next;
    })() : existsCache;
    const hit = cache.get(folder);
    if (hit !== undefined) return hit;
    const result = folderExists(folder, clicked, look);
    cache.set(folder, result);
    return result;
  };
  // Resolve cross-app ownership before publishing any counts.
  const t3 = scanT3(deps, !wanted || wanted.some(item => item.harness === "t3code"), exists);
  const claimed = new Set([...t3.claimed, ...conductorClaims(deps)]);
  const fresh = await importFilter(deps);
  const scan = async (harness: SessionHarness, read: (options: FileScan) => Found[] | Promise<Found[]>) => {
    const ids = wanted && new Set(wanted.filter(item => item.harness === harness).map(item => item.id));
    if (ids?.size === 0) return [];
    let found: Found[];
    try {
      const needsProvider = harness === "pi" || harness === "acp-hermes-agent";
      if (needsProvider) await deps.providerRegistry.whenRegistrationsSettled();
      found = needsProvider && !deps.providerRegistry.get(harness) ? [] : await read({ harness, ids, signal, exists, exclude: reason => leaveOut(left, harness, reason) });
    } catch (error) {
      if (!report && (harness === "claude-code" || harness === "codex")) throw error;
      deps.logger.warn({ error, harness }, "Chat import scan failed");
      report?.(harness, [], "Couldn’t read these chats.");
      return [];
    }
    const available = uniqueSessions(ids ? found.filter(chat => ids.has(chat.id)) : found, exists).filter(session => {
      if (!fresh(session)) return leaveOut(left, harness, "already in Cloudroom");
      if (claimed.has(`${harness}:${session.id}`)) return leaveOut(left, harness, "listed under T3 Code or Conductor");
      if (session.skip) left?.skipped.push({ harness, id: session.id, title: session.title, reason: session.skip, updatedAt: session.updatedAt });
      return !session.skip;
    });
    report?.(harness, available, harness === "t3code" ? t3.error : undefined);
    return available;
  };
  const groups = await Promise.all([
    scan("claude-code", async options => claudeSessions(await claudeFiles(claudeDir), options)),
    scan("codex", async options => codexSessions(await codexFiles(), options, t3.error)),
    scan("t3code", () => t3.sessions),
    scan("pi", piSessions),
    scan("acp-hermes-agent", hermesSessions),
    scan("conductor", conductorSessions),
    scan("acp-antigravity", antigravitySessions),
    scan("acp-opencode", opencodeSessions),
    scan("acp-cursor", cursorSessions),
  ]);
  if (report) return { sessions: [], t3Error: t3.error };
  const sessions = groups.flat();
  if (wanted && sessions.some(chat => chat.native?.id && !chat.native.path)) {
    const files = new Map<string, string>();
    const [claude, codex] = await Promise.all([claudeFiles(claudeDir), codexFiles()]);
    for (const path of claude) files.set(`claude-code:${basename(path, ".jsonl")}`, path);
    for (const path of codex) files.set(`codex:${basename(path.replace(/\.zst$/, ""), ".jsonl").slice(-36)}`, path);
    for (const { native } of sessions) if (native?.id && !native.path) native.path = files.get(`${native.harness}:${native.id}`);
  }
  return { sessions: sessions.sort((a, b) => b.updatedAt - a.updatedAt), t3Error: t3.error };
}

function uniqueSessions(sessions: Found[], exists: FileScan["exists"]) {
  // Claude can keep one session under a folder alias and its real path. Keep one copy: one with a typed message, then the
  // newest whose folder still exists. Each chat then gets exactly one outcome, counted once.
  const better = (a: Found, b: Found) => (!a.skip !== !b.skip ? !a.skip : !exists(b.cwd) && exists(a.cwd));
  const once = new Map<string, Found>();
  for (const session of sessions.sort((a, b) => b.updatedAt - a.updatedAt)) {
    const key = session.id;
    const kept = once.get(key);
    if (!kept || better(session, kept)) once.set(key, session);
  }
  return [...once.values()];
}

async function importFilter(deps: AppDeps) {
  const mapPath = join(deps.config.dataDir, "session-imports.json");
  const map = await readImportMap(mapPath);
  const known = new Set(deps.db.selectDistinct({ id: events.providerThreadId }).from(events).where(isNotNull(events.providerThreadId)).all().map((row) => row.id));
  const imported = ({ harness, id }: { harness: string; id?: string }) => {
    const threadId = map[`${harness}:${id}`];
    return threadId !== undefined && getThread(deps.db, threadId)?.deletedAt === null;
  };
  return (session: Found) => !known.has(session.id) && !imported(session) && !(session.native?.id && imported(session.native));
}

async function claudeFiles(home: string): Promise<string[]> {
  const root = join(home, "projects");
  const folders = await readdir(root).catch(missingDir);
  return (await Promise.all(folders.map(async (folder) =>
    (await readdir(join(root, folder)).catch(missingDir)).filter((file) => file.endsWith(".jsonl")).map((file) => join(root, folder, file)))))
    .flat();
}

async function codexFiles(): Promise<string[]> {
  const root = join(codexHome(), "sessions");
  const files = (await readdir(root, { recursive: true }).catch(missingDir)).filter((file) => /rollout-.*\.jsonl(\.zst)?$/.test(file));
  const plain = new Set(files);
  return files.filter((file) => !file.endsWith(".zst") || !plain.has(file.slice(0, -4))).map((file) => join(root, file));
}

async function claudeSessions(files: string[], options: FileScan): Promise<Found[]> {
  const chats = await scanFiles(files, options, async (path, info) => {
    if (basename(path).startsWith("agent-")) return "from subagents";
    // Stream until the first human message: newer Claude Code can write hundreds of KB of api-request lines before it, a
    // pasted image can make it many MB, and in a chat another session started it can come after MBs of agent work.
    let cwd: string | undefined, first: string | undefined, replied = false;
    for await (const line of readLines(path)) {
      if (line.isSidechain === true) return "from subagents";
      if (/^sdk/.test(line.entrypoint ?? "")) return SCRIPT;
      cwd ??= typeof line.cwd === "string" ? line.cwd : undefined;
      first ??= claudeUserText(line) ?? undefined;
      replied ||= line.type === "assistant" && !String(line.message?.model ?? "").startsWith("<");
      if (cwd && first) break;
    }
    if (!cwd || (!first && !replied)) return EMPTY;
    if (first?.startsWith(CLAUDE_SUMMARY)) return "that summarize other chats";
    const id = basename(path, ".jsonl"), tail = await tailLines(path, 64 * 1024, info.size);
    // Claude Desktop can move a chat to another folder: it moves the file under that folder's name and newer lines carry the
    // new cwd (#4690). Use the newest such cwd while it is still a folder we can open; otherwise the first cwd, as before.
    const own = (dir: unknown) => typeof dir === "string" && dir.replace(/[^a-zA-Z0-9]/g, "-") === basename(dirname(path));
    const moved = own(cwd) ? undefined : [...tail].reverse().find((line) => own(line.cwd))?.cwd as string | undefined;
    const named = (type: string, field: string) => [...tail].reverse().find((line) => line.type === type && typeof line[field] === "string" && line[field] !== "New session")?.[field] as string | undefined;
    const title = named("custom-title", "customTitle") ?? named("ai-title", "aiTitle") ?? named("summary", "summary");
    // Claude rewrites the file with bookkeeping lines on exit and reopen, so its mtime can be days after the chat.
    const updatedAt = await lastMessageAt(path, info, (line) => line.isSidechain !== true && (line.type === "assistant" || claudeUserText(line) !== null), tail);
    // Claude replied, but to slash commands, images, or other agents only: the import would bring over nothing, so say why.
    const skip = first ? undefined : "No message typed by a person, only slash commands, images, or messages from other agents or apps.";
    return { id, title: shorten(title ?? claudePromptTitle(first ?? id)), cwd, moved, updatedAt, path, ...skip ? { skip } : {} };
  });
  const movedFs = createMovedClaudeFolderFs();
  return chats.map(({ moved, ...chat }) => ({
    ...chat,
    cwd: movedClaudeFolder(stripWindowsVerbatimPrefix(moved && options.exists(moved, canOpen) ? moved : chat.cwd), process.platform, process.env, movedFs),
  }));
}

function claudePromptTitle(text: string): string {
  if (!/^<wake\b[^<>]*\sreason="mention"/.test(text) || !text.endsWith("</wake>")) return text;
  const trigger = /<message\b[^<>]*\strigger="true"[^<>]*>/.exec(text);
  if (!trigger) return text;
  const start = trigger.index + trigger[0].length;
  const end = text.indexOf("</message>", start);
  return end < 0 ? text : text.slice(start, end).trim() || text;
}

function canOpen(folder: string): boolean {
  try { accessSync(folder, constants.R_OK | constants.X_OK); return statSync(folder).isDirectory(); } catch { return false; }
}

// Rust's fs::canonicalize() (used by Codex on Windows) writes \\?\C:\... paths, which host-path validation rejects.
export function stripWindowsVerbatimPrefix(path: string): string {
  return path.replace(/^[\\/]{2}\?[\\/](?=[A-Za-z]:(?:[\\/]|$))/, "");
}

// Claude Desktop on Windows moved its folders from %APPDATA%\Claude to %LOCALAPPDATA%\Claude-Data\<package>, so older chats
// name a folder that is gone (#2314). Use the same folder in its new place when exactly one exists. Claude resumes a session
// from any project folder, so the chat keeps its history there. Tests pass `fs`, as Windows paths can't exist elsewhere.
const disk = {
  stat: (path: string) => statSync(path, { throwIfNoEntry: false }),
  list: (dir: string) => readdirSync(dir),
};
/** Memoizes directory listings and stat lookups across one session scan. */
export function createMovedClaudeFolderFs(baseFs = disk): typeof disk {
  const stats = new Map<string, ReturnType<typeof disk.stat>>();
  const lists = new Map<string, string[]>();
  return {
    stat(path) {
      if (stats.has(path)) return stats.get(path);
      const info = baseFs.stat(path);
      stats.set(path, info);
      return info;
    },
    list(dir) {
      if (lists.has(dir)) return lists.get(dir)!;
      const entries = baseFs.list(dir);
      lists.set(dir, entries);
      return entries;
    },
  };
}
export function movedClaudeFolder(cwd: string, platform = process.platform, env = process.env, fs = disk): string {
  if (platform !== "win32" || !env.APPDATA || !env.LOCALAPPDATA) return cwd;
  const old = win32.join(env.APPDATA, "Claude", "\\"), path = win32.normalize(cwd), base = win32.join(env.LOCALAPPDATA, "Claude-Data");
  if (
    path.length <= old.length ||
    !path.toLowerCase().startsWith(old.toLowerCase())
  )
    return cwd;
  try {
    if (fs.stat(cwd)?.isDirectory()) return cwd;
    const found = fs
      .list(base)
      .map((name) => win32.join(base, name, path.slice(old.length)))
      .filter((folder) => fs.stat(folder)?.isDirectory());
    return found.length === 1 ? found[0]! : cwd;
  } catch {
    return cwd;
  }
}

async function codexSessions(files: string[], options: FileScan, t3Error?: string): Promise<Found[]> {
  const names = new Map<string, string>();
  for (const line of (await readFile(join(codexHome(), "session_index.jsonl"), "utf8").catch(() => "")).split("\n")) {
    const entry = parseLine(line);
    if (typeof entry?.id === "string" && typeof entry.thread_name === "string") names.set(entry.id, entry.thread_name);
  }
  const chats = await scanFiles(files, options, async (path, info) => {
    const compressed = path.endsWith(".zst");
    let lines = await headLines(path, 96 * 1024, info.size);
    const truncated = compressed || info.size >= 96 * 1024;
    const largeHeader = truncated && !lines.length;
    if (largeHeader) lines = await headLines(path, 512 * 1024, info.size);
    const meta = lines[0]?.type === "session_meta" ? lines[0].payload : null;
    if (!meta?.id || typeof meta.cwd !== "string" || !meta.cwd) return EMPTY;
    if (!["cli", "vscode", "appServer"].includes(meta.source) || OWN_CODEX_ORIGINATORS.test(meta.originator ?? "")) return SCRIPT;
    // Response-only text can be superseded by a canonical event later in the same turn.
    if (truncated && !largeHeader && !lines.some(line => codexMessage(line, "UserMessage", "event"))) {
      lines = await headLines(path, 512 * 1024, info.size);
    }
    let first = await firstCodexUser(lines);
    if (!first && (compressed || info.size > 512 * 1024)) { lines = await headLines(path, 4 * 1024 * 1024, info.size); first = await firstCodexUser(lines); }
    // A turn ran but no message is readable: still list it, so the import says why instead of hiding it.
    if (!first && !lines.some((line) => line.type === "turn_context")) return EMPTY;
    // On Windows the mtime often stays at the session start while Codex appends. Compressed files fall back to it.
    const updatedAt = await lastMessageAt(path, info, (line) => (["event", "response"] as const).some((format) => codexMessage(line, "UserMessage", format) || codexMessage(line, "AgentMessage", format)));
    const cwd = stripWindowsVerbatimPrefix(meta.cwd), project = cwd.match(CODEX_SCRATCH)?.[1];
    return { id: meta.id, title: shorten(first ?? "Untitled Codex chat"), cwd, ...project ? { project, projectName: "Codex chats" } : {}, updatedAt, path, fromT3: /^t3[ _-]?code$/i.test(meta.originator ?? "") };
  });
  return compact(chats.map(({ fromT3, ...chat }) => {
    if (t3Error && fromT3) return options.exclude("from T3 Code while its database is unreadable");
    const name = names.get(chat.id);
    return name === undefined ? chat : { ...chat, title: shorten(name) };
  }));
}

async function claudeTurns(path: string): Promise<Turn[]> {
  const turns: Turn[] = [];
  let model = "unknown";
  for await (const line of readLines(path)) {
    if (line.isSidechain === true) continue;
    const at = Date.parse(line.timestamp) || Date.now();
    const user = claudeUserText(line);
    if (user) { turns.push({ at, text: user, model, replies: [] }); continue; }
    if (line.type !== "assistant" || !Array.isArray(line.message?.content)) continue;
    if (typeof line.message.model === "string" && !line.message.model.startsWith("<")) model = line.message.model;
    const last = turns.at(-1);
    if (last?.replies.length === 0) last.model = model;
    if (last) last.importedClaudeCheckpointId = typeof line.uuid === "string" && line.uuid.trim() ? line.uuid : undefined;
    const text = line.message.content.filter((block: Line) => block?.type === "text").map((block: Line) => block.text).join("\n").trim();
    if (text) turns.at(-1)?.replies.push({ at, text });
  }
  return turns;
}

async function codexTurns(path: string): Promise<Turn[]> {
  const turns: Turn[] = [];
  let model = "unknown";
  for await (const { at: time, model: next, user, reply } of codexLines(readLines(path))) {
    model = next ?? model;
    const at = time || Date.now();
    if (user) { turns.push({ at, text: user, model, replies: [] }); continue; }
    // A chat an agent started can have only setup context as user lines. Keep its replies, under a turn with no user text.
    if (reply && !turns.length) turns.push({ at, text: "", model, replies: [] });
    if (reply) turns.at(-1)!.replies.push({ at, text: reply });
  }
  return turns;
}

// Each Codex turn starts with task_started, and a resumed chat can start with a new session_meta. A turn with item_completed
// messages repeats them as response items, so read only those; other turns (some Codex versions, plan mode, chats resumed
// across versions) have only response items. A file without either marker is one turn.
async function* codexLines(lines: AsyncIterable<Line> | Iterable<Line>): AsyncGenerator<CodexLine> {
  const message = (line: Line, format: CodexFormat) => ({ user: codexMessage(line, "UserMessage", format), reply: codexMessage(line, "AgentMessage", format) });
  // Keep only what the parser needs, so big tool outputs don't pile up in the turn.
  const slim = (line: Line) => ({
    at: Date.parse(line.timestamp), model: line.type === "turn_context" && typeof line.payload?.model === "string" ? line.payload.model as string : undefined,
    canonical: line.type === "event_msg" && line.payload?.type === "item_completed" && ["UserMessage", "AgentMessage"].includes(line.payload.item?.type),
    event: message(line, "event"), response: message(line, "response"),
  });
  let turn: ReturnType<typeof slim>[] = [];
  let last: ReturnType<typeof slim> | undefined;
  const flush = () => {
    const event = turn.some((line) => line.canonical);
    const out: CodexLine[] = turn.map((line) => ({ at: line.at, model: line.model, ...event ? line.event : line.response }));
    turn = [];
    last = undefined;
    return out;
  };
  for await (const line of lines) {
    if (line.type === "session_meta" || (line.type === "event_msg" && line.payload?.type === "task_started")) yield* flush();
    // Local compaction saves its summary as the last response item before the compacted line and in that line's message.
    if (line.type === "compacted" && last?.response.reply && String(line.payload?.message ?? "").includes(last.response.reply)) last.response.reply = null;
    const entry = slim(line);
    if (line.type === "response_item") last = entry;
    turn.push(entry);
  }
  yield* flush();
}

async function firstCodexUser(lines: Line[]): Promise<string | null> {
  for await (const { user } of codexLines(lines)) if (user) return user;
  return null;
}
// The last message's time; a big /compact summary or tool output can push it out of the short tail, so retry with 4 MB.
async function lastMessageAt(path: string, info: { size: number; mtimeMs: number }, isMessage: (line: Line) => boolean, tail?: Line[]): Promise<number> {
  if (path.endsWith(".zst")) return info.mtimeMs;
  for (const bytes of [64 * 1024, 4 * 1024 * 1024]) {
    const lines = tail ?? await tailLines(path, bytes, info.size);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]!;
      const time = isMessage(line) ? Date.parse(line.timestamp) : NaN;
      if (!Number.isNaN(time)) return time;
    }
    if (info.size <= bytes) break;
    tail = undefined;
  }
  return info.mtimeMs;
}

// Scan complete pairs once. A regex retries from every opening tag when the closing tag is missing.
function withoutSystemReminders(text: string): string {
  const open = "<system-reminder>", close = "</system-reminder>";
  const parts: string[] = [];
  let at = 0;
  while (at < text.length) {
    const start = text.indexOf(open, at);
    if (start < 0) break;
    const end = text.indexOf(close, start + open.length);
    if (end < 0) break;
    parts.push(text.slice(at, start));
    at = end + close.length;
  }
  parts.push(text.slice(at));
  return parts.join("");
}

// An approved plan opens its "clear context" session as an auto-continuation; Claude Code counts it as the user's turn.
// A message typed while Claude is busy is saved as a queued_command attachment, not a user line. In a Desktop chat that
// another session started, those can be the user's only messages.
function claudeUserText(line: Line): string | null {
  const queued = line.type === "attachment" && line.attachment?.type === "queued_command" && (line.attachment.commandMode ?? "prompt") === "prompt" ? line.attachment : null;
  const message = queued ?? (line.type === "user" && !line.isCompactSummary ? line : null);
  if (!message || message.isMeta || (message.origin?.kind && !["human", "auto-continuation"].includes(message.origin.kind))) return null;
  const content = queued ? queued.prompt : line.message?.content;
  const raw = typeof content === "string" ? content : Array.isArray(content) ? content.filter((block: Line) => block?.type === "text").map((block: Line) => block.text).join("\n") : "";
  const text = withoutSystemReminders(raw).trim();
  return text && !/^<(command-|local-command)/.test(text) ? text : null;
}

function codexMessage(line: Line, type: "UserMessage" | "AgentMessage", format: CodexFormat): string | null {
  const response = format === "response";
  const item = response
    ? line.type === "response_item" && line.payload?.type === "message" && line.payload.role === (type === "UserMessage" ? "user" : "assistant") ? line.payload : null
    : line.type === "event_msg" && line.payload?.type === "item_completed" && line.payload.item?.type === type ? line.payload.item : null;
  if (!Array.isArray(item?.content)) return null;
  const context = (text: string) => response && type === "UserMessage" && CODEX_CONTEXT.test(text.trim());
  const text = item.content.map((part: Line) => typeof part?.text === "string" && !context(part.text) ? part.text : "").join("\n").trim();
  // Plan mode wraps the whole plan reply in one tag pair.
  return (type === "AgentMessage" ? text.replace(/^<proposed_plan>((?:(?!<\/?proposed_plan>)[\s\S])*)<\/proposed_plan>$/, "$1").trim() : text) || null;
}

async function createImportedThread(deps: AppDeps, hostId: string, session: Found, turns: Turn[]) {
  const history = historyRows(session, turns);
  history.forEach(parseStoredEvent);
  linkExportFolder(deps, hostId, session);
  const folder = await projectFolder(deps, hostId, session);
  session.project = areHostPathsEqual(folder, session.cwd) || folder === session.cwd ? undefined : folder;
  const { project } = findOrCreateProjectByLocalPathSource(deps.db, deps.hub, {
    name: session.projectName ?? (basename(folder) || folder),
    source: { type: "local_path", hostId, path: folder },
  });
  await fillProjectGitRemote(deps, project, { hostId, path: folder });
  if (isMoreHarness(session.harness)) return createMoreThread(deps, { hostId, projectId: project.id, session, turns, history });
  const app = session.harness === "codex" ? "Codex" : "Claude Code";
  return createThreadFromRequest(deps, {
    projectId: project.id,
    providerId: session.harness,
    title: session.title,
    environment: { type: "host", hostId, workspace: { type: "unmanaged", path: session.project ? session.cwd : null } },
    input: [{ type: "text", text: `Imported from ${app} session ${session.id}.`, mentions: [], visibility: "agent-only" }],
    origin: "sdk",
    startedOnBehalfOf: null,
  }, {
    providerInput: [],
    importedFork: { descriptor: { sourceProviderThreadId: session.id }, history: { kind: "rows", rows: history } },
  });
}
// One project per repo: chats from a subfolder or a worktree (Codex app, claude --worktree) join the main checkout's
// project. An existing project for a subfolder of that repo still wins for chats inside it.
async function projectFolder(deps: AppDeps, hostId: string, session: Found): Promise<string> {
  const start = session.project ?? session.cwd;
  const lines = await execFileAsync("git", [...gitSafetyArgs(), "-C", start, "rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"], { timeout: 10_000, windowsHide: true })
    .then(({ stdout }) => stdout.trim().split("\n").map((line) => normalize(line.trim())), () => []);
  const [common, top] = lines;
  const repo = lines.length === 2 && isAbsolute(common!) && isAbsolute(top!) ? (basename(common!) === ".git" ? dirname(common!) : top!) : start;
  const real = (path: string) => realpath(path).then(stripWindowsVerbatimPrefix, () => stripWindowsVerbatimPrefix(path));
  const [root, cwd] = await Promise.all([real(repo), real(session.cwd)]);
  const same = (a: string, b: string) => areHostPathsEqual(a, b) || a === b;
  const within = (path: string, parent: string) => isHostPathWithin({ rootPath: parent, candidatePath: path });
  const sources = listProjectSourcesByProjectIds(deps.db, listPublicProjects(deps.db, "all").map((project) => project.id))
    .filter((source) => source.hostId === hostId);
  const matches = await Promise.all(sources.map(async ({ path }) => ({ path, real: await real(path) })));
  const best = matches
    .filter((match) => same(match.real, root) || (within(match.real, root) && within(cwd, match.real)))
    .sort((a, b) => b.real.length - a.real.length)[0];
  return best?.path ?? ((await pathExists(repo)) ? repo : start);
}

export function historyRows(session: Found, turns: Turn[]): StoredEventRow[] {
  const rows: StoredEventRow[] = [];
  const prefix = randomUUID().slice(0, 10);
  const providerThreadId = session.id;
  const add = (type: StoredEventRow["type"], at: number, data: object, turnId: string | null, item?: string) => rows.push({
    id: "", threadId: "", type, data: JSON.stringify(data), turnId, itemId: item ?? null, itemKind: item ? "agentMessage" : null,
    parentToolCallId: null, providerThreadId: null, scopeKind: turnId ? "turn" : "thread", sequence: rows.length + 1, createdAt: at,
  });
  turns.forEach((turn, index) => {
    const turnId = `${prefix}-t${index}`;
    const requestId = createClientTurnRequestId();
    const first = index === 0;
    add("client/turn/requested", turn.at, {
      direction: "outbound", source: first ? "spawn" : "tell", initiator: "user", requestId, senderThreadId: null,
      request: { method: first ? "thread/start" : "turn/start", params: {} },
      input: [{ type: "text", text: turn.text, mentions: [] }],
      target: { kind: first ? "thread-start" : "new-turn" },
      execution: { model: turn.model, permissionMode: "full", reasoningLevel: "medium", serviceTier: "default", source: "client/turn/requested" },
    }, null);
    add("turn/started", turn.at, { providerThreadId }, turnId);
    add("turn/input/accepted", turn.at, { providerThreadId, clientRequestId: requestId }, turnId);
    turn.replies.forEach((reply, replyIndex) => {
      const itemId = `${turnId}-i${replyIndex}`;
      add("item/completed", reply.at, { providerThreadId, item: { type: "agentMessage", id: itemId, text: reply.text } }, turnId, itemId);
    });
    // A generic providerCheckpointId would let a different harness fork this Claude session after a switch.
    add("turn/completed", turn.replies.at(-1)?.at ?? turn.at, { providerThreadId, status: "completed", importedClaudeCheckpointId: turn.importedClaudeCheckpointId }, turnId);
  });
  return rows;
}

export async function* readLines(path: string): AsyncGenerator<Line> {
  const file = createReadStream(path);
  const input = path.endsWith(".zst") ? pipeline(file, createZstdDecompress(), () => {}) : file;
  try {
    for await (const text of createInterface({ input, crlfDelay: Infinity })) {
      const line = parseLine(text);
      if (line) yield line;
    }
  } finally {
    input.destroy();
  }
}

export async function headLines(path: string, bytes: number, size: number): Promise<Line[]> {
  const text = path.endsWith(".zst") ? await zstdHead(path, bytes).catch(() => "") : await readSlice(path, 0, Math.min(bytes, size));
  return compact(text.split("\n").slice(0, text.length < bytes ? undefined : -1).map(parseLine));
}

export async function tailLines(path: string, bytes: number, size: number): Promise<Line[]> {
  const text = await readSlice(path, Math.max(0, size - bytes), Math.min(size, bytes));
  return compact(text.split("\n").slice(size > bytes ? 1 : 0).map(parseLine));
}

async function readSlice(path: string, start: number, bytes: number): Promise<string> {
  const file = await open(path, "r");
  try {
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await file.close();
  }
}

async function zstdHead(path: string, bytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of pipeline(createReadStream(path), createZstdDecompress(), () => {})) {
    chunks.push(chunk);
    if ((size += chunk.length) >= bytes) break;
  }
  return Buffer.concat(chunks).subarray(0, bytes).toString("utf8");
}

export function parseLine(text: string): Line | null {
  if (!text.trim()) return null;
  try { return JSON.parse(text) as Line; } catch { return null; }
}

export function shorten(text: string): string {
  const line = text.split("\n").map((part) => part.trim()).find(Boolean)?.replace(/( \(fork\))+$/, "") ?? "Imported chat";
  return line.length > 80 ? `${line.slice(0, 77)}…` : line;
}
export function compact<T>(items: (T | null | undefined)[]): T[] {
  return items.filter((item): item is T => item != null);
}
