import { COMPUTER, ENV_GUARD, gitlabRepository, isCloudGithubLoginError, isExperiment, PERSONAL_PROJECT_ID, START_REPO, stripGitUrlCredentials } from "@cloudroom/domain";
import { parseGithubRemote } from "@cloudroom/domain/github-remote";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream, existsSync, realpathSync, type Stats } from "node:fs";
import { lstat, mkdtemp, open, readdir, readFile, readlink, realpath, rm, stat, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, posix, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { createGzip } from "node:zlib";
import { z } from "zod";
import { getProject, getThread, listProjectSourcesByProjectIds, replaceProjectGitRemoteUrl, setProjectGitRemoteUrlIfMissing } from "@cloudroom/db";
import { GIT_NO_FETCH_ENV, gitSafetyArgs, repoConfigSafety } from "@cloudroom/host-workspace";
import { ensureDataTempDir, openFileOrLinkWithoutLinks, readHandleBytes } from "@cloudroom/process-utils";
import type { ProjectCopyProgress } from "@cloudroom/domain";
import type { AppDeps } from "../../types.js";
import { resolvePrimaryHostId } from "../hosts/primary-host.js";
import { isFsErrorWithCode } from "../lib/fs-errors.js";
import { CloudroomError, UPLOAD_PART, type CloudroomClient } from "./client.js";
import { syncProjectToCloud } from "./project-sync.js";
import { sandboxThread, waitWithAbort } from "./sandboxes.js";
import { redactSecrets } from "./shares.js";
import { binding, command, projectCopyProgress, saveProjectCopyProgress, type SavedCopyProgress } from "./store.js";

type Deps = Pick<AppDeps, "db" | "hub" | "config">;
/** The only keys the thread's sandbox may hold (`CloudRuntime.keyList`): null for every key, undefined when unconfirmed. */
type KeyList = () => Promise<string[] | null | undefined>;
// `key` is the copy target: one folder on a shared VM, or one per thread sandbox.
// New threads get a clone of the chosen branch (default branch if none) and `.env` files, or all files of a small project not on GitHub.
// A GitHub project with no folder on the Mac (`localPath` null) is cloned only.
// Teleport also brings the local branch and uncommitted work.
/** `noEnv`: the thread's sandbox may not have the project's `.env` files (ADR 0342), so none are sent. `resumed`: a copy
 *  that goes on after a pause or an app restart, while the agent may already be working, so a move's edits go aside (#1970).
 *  `forkCode`: a fork's or child's code replaces folder files after this copy, so its agent must wait for it (no heartbeat).
 *  `prefix`: the Mac folder's path inside its repo (`gems/pkg/`), whose files land there in the Cloud clone (#626).
 *  `experiment`: its code comes as files, from `codeLink`, never with a GitHub login (docs/scopes/experiments.md). */
export type ProjectCopyJob = { threadId: string; workspace: string; key: string; localPath: string | null; repository: string | null; clone: boolean; copyAll: boolean; teleport: boolean; branch?: string; noEnv?: boolean; resumed?: boolean; forkCode?: boolean; explicitRetry?: boolean; prefix?: string; experiment?: boolean; codeLink?: () => Promise<string> };

const exec = promisify(execFile);
// A stalled piece counts as dropped, so the retry sends it again.
export const PIECE_TIMEOUT = 120_000;
export const PACK_TIMEOUT = 5 * 60_000;
const CLONE_TIMEOUT = 15 * 60_000;
const MAX_FILE = 50 * 1024 * 1024;
const MAX_TOTAL = 1024 * 1024 * 1024;
// About 10-20 seconds on a home connection.
const SMALL_PROJECT = 50 * 1024 * 1024;
export const SKIPPED = new Set(["node_modules", ".git", ".venv", "venv", ".next", ".turbo", ".pnpm-store", ".cache", "__pycache__", "target", "dist", "build", ".DS_Store"]);
// Running copies, by copy key, with their thread.
const copying = new Map<string, string>();
export const FAILURE_NOTE = ".cloudroom/project-copy-failed.txt";
/** What Cloudroom itself puts in a project's `.cloudroom` folder. The rest, like its `AGENTS.md`, is the user's. */
export const OWN_FILES = [".cloudroom/attachments", ".cloudroom/local-edits", ".cloudroom/teleport", FAILURE_NOTE];
// Next to the folder: `room-cli files wait` let the agent go ahead, so it may be working in it. The app never removes it (#1970).
const GAVE_UP = ".cloudroom-files-gave-up";
// Next to the folder: touched with `copying`, then each minute while this app copies into it, so `room-cli files wait` stops
// waiting once this computer goes offline, sleeps, or quits, after 4 silent minutes (#2168). Older apps write none.
const ALIVE = ".cloudroom-files-alive";
const BEAT = 60_000;
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** The Core workspace and folder a project's Cloud threads use. Kept as bb_ on the wire for existing VMs and templates. */
export const workspaceId = (projectId: string) => `bb_${projectId}`;
export const workspaceName = (name: string) => name.replace(/[^a-zA-Z0-9_.-]/g, "-").replace(/^\.+/, "").slice(0, 80) || "project";

/** The project's GitHub repo as `https://github.com/owner/name`, with no credentials or `.git`, which Cloud clones use and
 *  the website accepts. */
export function githubRepository(remote: string | null): string | null {
  const repo = parseGithubRemote(remote);
  return repo ? `https://github.com/${repo}` : null;
}

export function cloudRepository(remote: string | null): string | null {
  return githubRepository(remote) ?? gitlabRepository(remote);
}

/** The project's folder here: this computer's own first, since another computer's path can exist here too, then the default. */
export function localProjectPath(deps: Deps, projectId: string): string | undefined {
  const host = resolvePrimaryHostId(deps);
  const sources = listProjectSourcesByProjectIds(deps.db, [projectId]).filter((source) => existsSync(source.path));
  return (sources.find((source) => source.hostId === host) ?? sources.find((source) => source.isDefault) ?? sources[0])?.path;
}

/** Compares remotes across https and ssh forms, case, a trailing slash and `.git`. */
export function remoteKey(remote: unknown): string | null {
  if (typeof remote !== "string") return null;
  return remote.trim().toLowerCase().replace(/^[a-z+]+:\/\//, "").replace(/^[^@/]+@/, "").replace(/^([^/:]+):/, "$1/").replace(/\/+$/, "").replace(/\.git$/, "") || null;
}

/** A project's folder on this computer decides its repo (#2548): when the folder's origin changes (a split or moved repo,
 *  or a folder added inside another repo that became its own checkout, #1850), the new one is saved, so the copy,
 *  template, loops and sync follow it. A folder without an origin keeps the saved remote; a project without one picks
 *  the folder's up here. */
export async function projectRemote(deps: Deps, project: { id: string; gitRemoteUrl: string | null }, path: string | null | undefined, requestedRepo?: string): Promise<string | null> {
  if (!path) return project.gitRemoteUrl;
  const saved = project.gitRemoteUrl;
  if (saved !== null && !ownFolders(deps, project.id).includes(path)) return saved;
  const remote = stripGitUrlCredentials((await git(path, ["remote", "get-url", "origin"], 5_000))?.trim() ?? "") || null;
  // A rejected project update must not save an unrelated origin.
  if (requestedRepo !== undefined && remoteKey(cloudRepository(remote)) !== remoteKey(requestedRepo)) return saved;
  if (saved === null) {
    if (remote && setProjectGitRemoteUrlIfMissing(deps.db, deps.hub, project.id, remote)) {
      if (cloudRepository(remote) && ownFolders(deps, project.id).includes(path)) syncProjectToCloud(deps, project.id);
    }
    return remote;
  }
  if (!remote || remoteKey(remote) === remoteKey(saved)) return saved;
  // A remote saved meanwhile wins.
  if (!replaceProjectGitRemoteUrl(deps.db, deps.hub, project.id, saved, remote)) return getProject(deps.db, project.id)?.gitRemoteUrl ?? null;
  movedRepos.add(project.id);
  return remote;
}

/** Projects whose repo changed here since a warm-up last told the website, which then moves their template and loops. */
export const movedRepos = new Set<string>();

/** The project's folders on this computer. Another computer's folder path can exist here too, as an unrelated checkout. */
export function ownFolders(deps: Deps, projectId: string): string[] {
  const host = resolvePrimaryHostId(deps);
  return listProjectSourcesByProjectIds(deps.db, [projectId]).filter((source) => source.hostId === host).map((source) => source.path);
}

/** Saves the folder's repo before a project's sandbox is warmed, so its template and loops clone it. */
export async function refreshProjectRemote(deps: Deps, projectId: string): Promise<void> {
  const project = getProject(deps.db, projectId);
  const path = project && project.id !== PERSONAL_PROJECT_ID ? ownFolders(deps, project.id).find(existsSync) : undefined;
  if (project && path) await projectRemote(deps, project, path);
}

/** Small projects without a supported remote are uploaded whole. Counting stops at the limit. */
async function smallProject(root: string): Promise<boolean> {
  return localFiles(root, "all", SMALL_PROJECT).then(() => true, () => false);
}

/** Tells a Cloud thread where to find a large project it could not clone or upload. The thread is created only after
 *  this, so a busy disk never holds it: then the saved remote decides, and the note says the folder was not checked. */
export async function localProjectNote(deps: Deps, projectId: string): Promise<string | undefined> {
  const project = getProject(deps.db, projectId);
  const path = project ? localProjectPath(deps, project.id) : undefined;
  if (!project || !path) return undefined;
  const whole = await inTime(projectRemote(deps, project, path).then((remote) => Boolean(cloudRepository(remote)) || smallProject(path)));
  if (whole === true || (whole === "late" && cloudRepository(project.gitRemoteUrl))) return undefined;
  // Same first words as below: Core and the website end the Director's role there (custom-instructions.ts).
  if (whole === "late") return `This project has no supported Git remote saved, and its folder was too slow to check, so some of its files may not be copied here. ${localFilesNote(path)}`;
  const rest = `The rest is on the user's ${COMPUTER} at \`${bashPath(path)}\`. Pull only what the task needs with \`room-cli mac pull\`.`;
  // A new thread's `.env`-only copy writes no status (#337, #3505), so `files wait` can't wait for it. It only adds missing files.
  return `This project has no supported Git remote and is too large to copy whole, so its project copy brings at most its \`.env\` files and small skill folders. They can arrive after \`room-cli files wait\` says no project copy is running, even in new folders. They never replace a file already here. ${rest}`;
}

/** What the agent does when a failed copy left the project on the user's computer. */
export const localFilesNote = (path: string) =>
  `The full project is on the user's ${COMPUTER} at \`${bashPath(path)}\`. Pull only what the task needs with \`room-cli mac pull\`.`;

/** Windows runs Mac access in Git Bash (#958), which reads C:/Users/me but not C:\Users\me. */
const bashPath = (path: string) => (process.platform === "win32" ? path.replaceAll("\\", "/") : path);

/** A project copy's target: one folder per thread sandbox, or one shared folder on a VM. */
export const copyKey = (sandbox: string | null, workspace: string) => sandbox ? `${sandbox}:${workspace}` : workspace;
const BUSY = "Another copy is filling this project folder.";

/** What a project's Cloud folder holds, or null without one: a Git checkout, other files, or nothing. A folder with no
 *  `.git` and only `.cloudroom` / `.env*` files holds nothing, so retrying a failed GitHub clone works. Any other end of
 *  the check (a signal, a missing shell) says nothing about the folder, so it throws. */
export async function cloudFolder(client: CloudroomClient, workspace: string, signal?: AbortSignal): Promise<{ path: string; holds: "git" | "files" | "nothing" } | null> {
  const existing = await client.workspace(workspace, signal);
  if (!existing) return null;
  const { code } = await client.runOnVm({
    command: `[ -e ${quote(`${existing.path}/.git`)} ] && exit 4; [ -z "$(find ${quote(existing.path)} -mindepth 1 -not -path ${quote(`${existing.path}/.cloudroom`)} -not -path ${quote(`${existing.path}/.cloudroom/*`)} \\( -type f -o -type l \\) -not -name '.env*' -print -quit 2>/dev/null)" ]`,
    stdin: "",
  }, signal);
  if (code !== 0 && code !== 1 && code !== 4) throw new CloudroomError(`Could not check the cloud project folder (exit code ${code}).`);
  return { path: existing.path, holds: code === 4 ? "git" : code === 1 ? "files" : "nothing" };
}

/** Whether a cloud folder's status still reads `copying`. */
async function stillCopying(client: CloudroomClient, path: string, signal?: AbortSignal): Promise<boolean> {
  const { code } = await client.runOnVm({ command: `[ "$(cat -- ${quote(`${path}.cloudroom-files`)} 2>/dev/null)" = copying ]`, stdin: "" }, signal);
  if (code !== 0 && code !== 1) throw new CloudroomError(`Could not check the cloud project copy (exit code ${code}).`);
  return code === 0;
}

/** Whether a new thread's folder is a Git checkout (a project template) that still waits for its branch. */
export async function checkoutWaits(client: CloudroomClient, workspace: string): Promise<boolean> {
  const folder = await cloudFolder(client, workspace);
  return folder?.holds === "git" && stillCopying(client, folder.path);
}

/** A plan that fails reads as nothing to copy, except a move's: Teleport then retries or shows the error instead of
 *  arriving without its code (#2120). A copy already filling the same folder brings the code. */
export function planProjectCopy(...args: Parameters<typeof planProjectCopyOrThrow>): Promise<ProjectCopyJob | null> {
  return planProjectCopyOrThrow(...args).catch((error: unknown) => {
    if (args[4]?.teleport && !(error instanceof Error && error.message === BUSY)) throw error;
    return null;
  });
}

/** A new thread's copy (#337): a request its just-claimed sandbox drops is tried once more a second later, and an error
 *  that remains throws, so the thread is told instead of starting with an empty folder. Its sandbox gets 10 seconds in
 *  all from its first request, so slow Git here never uses them up; the caller plans again later (#1040). Each try gets
 *  its own deadline, so the second never starts already timed out. A folder another copy fills needs nothing more. A key list
 *  not confirmed in those 10 seconds counts as unconfirmed. */
export function planNewProjectCopy(deps: Deps, client: CloudroomClient, threadId: string, workspace: string, options: { key: string; branch?: string; keyList: KeyList }): Promise<ProjectCopyJob | null> {
  let end = 0;
  const left = () => (end ||= Date.now() + 10_000) - Date.now(), rest = () => Math.max(left(), 3_000);
  const keyList: KeyList = () => Promise.race([options.keyList(), new Promise<undefined>(done => setTimeout(done, rest(), undefined).unref())]);
  const plan = (ms: () => number) => planProjectCopyOrThrow(deps, client, threadId, workspace, { ...options, keyList, timeout: ms });
  return plan(() => Math.min(left(), 6_000))
    .catch(async (error: unknown) => {
      await new Promise(resolve => setTimeout(resolve, 1_000));
      if (left() < 3_000) throw error;
      return plan(rest);
    })
    .catch((error: unknown) => {
      if (copying.has(options.key)) return null;
      throw error;
    });
}

/** Work on this computer that a new thread waits for, or `late` when it needs over 2 seconds: a busy disk held Windows
 *  users' first messages for over a minute (2026-12-26). The work goes on. */
export async function inTime<T>(work: Promise<T>): Promise<T | "late"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => { timer = setTimeout(resolve, 2_000, "late"); });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** Like planProjectCopy, but a sandbox that can't be reached, or a folder another copy is filling, throws instead of
 *  reading as nothing left to copy. `resumed`: a move's copy an app restart cut off, which goes on in a folder that already
 *  has files too, but only while its status still reads `copying`: older apps wrote none for a move. Its clone isn't
 *  repeated once it landed (#1970). The key defaults to the thread's own sandbox, so moves into separate sandboxes of
 *  one project never skip each other (#2120). `timeout` is the sandbox's, read once this computer's Git is done. */
export async function planProjectCopyOrThrow(deps: Deps, client: CloudroomClient, threadId: string, workspace: string, { projectId, localPath, key = copyKey(sandboxThread(binding(deps.db, threadId)?.coreUrl ?? ""), workspace), teleport = false, resumed = false, branch, keyList, timeout }: { projectId?: string; localPath?: string; key?: string; teleport?: boolean; resumed?: boolean; branch?: string; keyList?: KeyList; timeout?: () => number } = {}): Promise<ProjectCopyJob | null> {
  // During a move, sync can already list the new session with the old project (#6110).
  const thread = getThread(deps.db, threadId);
  const project = thread && getProject(deps.db, projectId ?? thread.projectId);
  if (!project) return null;
  if (copying.has(key)) throw new Error(BUSY);
  const own = localProjectPath(deps, project.id), path = localPath ?? own ?? null;
  // The repo comes from the project's folder, not a worktree Teleport passes (#2548).
  const repository = cloudRepository(await projectRemote(deps, project, own ?? path));
  if (!path && !repository) return null;
  const signal = timeout && AbortSignal.timeout(timeout());
  const existing = await cloudFolder(client, workspace, signal);
  const empty = !existing || existing.holds === "nothing";
  if (!empty && teleport && !resumed) return null;
  if (resumed && !(existing && await stillCopying(client, existing.path, signal))) return null;
  const clone = (empty || resumed) && Boolean(repository);
  // A home folder is never uploaded whole, since it holds other projects and logins (#1120).
  const copyAll = empty && !repository && !teleport && path !== null && !envRefusal(path, repository) && await smallProject(path);
  // A Cloud loop's run that didn't pick `.env` files passes none to its children and forks (keyFields in session-controls.ts).
  // A thread the website or another computer started has no such choice saved here, so `keyList` decides: unconfirmed, none go.
  // Without a folder here there are none to send, so it isn't asked.
  const first = command(deps.db, `first_${threadId}`), keys = first || teleport || path === null ? null : await keyList?.().catch(() => undefined);
  const start = first && z.object({ no_env: z.boolean().optional(), secrets: z.string().optional() }).safeParse(JSON.parse(first.input)).data;
  const noEnv = first ? start?.no_env === true : keys !== null && !keys?.includes(".env"), experiment = isExperiment(start?.secrets);
  // Only a clone holds the whole repo, so only a clone's folder takes the Mac folder's place in it (#626).
  const prefix = (clone || existing?.holds === "git") && project.id !== PERSONAL_PROJECT_ID ? (await clonePlace(path, repository))?.prefix : "";
  const job = { threadId, workspace, key, localPath: path, repository, clone, copyAll, teleport, ...(branch ? { branch } : {}), ...(noEnv ? { noEnv } : {}), ...(resumed ? { resumed } : {}), ...(prefix ? { prefix } : {}), ...(experiment ? { experiment } : {}) };
  // A Mac folder that can't be read has no `.env` files to send, so it reads as nothing left, never as a reason to wait.
  return clone || copyAll || teleport || (path !== null && ((!noEnv && (await localFiles(path, "env").catch(() => [])).length) || (!repository && (await skillFiles(path)).length))) ? job : null;
}

/** Whether a copy fills this folder (copy key) in this app. */
export const keyCopying = (key: string) => copying.has(key);

/** Whether a copy for this thread runs in this app: an app restart ends every copy, but leaves its saved progress. */
export const copyRunning = (threadId: string) => [...copying.values()].includes(threadId);

/** Saves a thread's project copy progress and refreshes its views. A thread deleted mid-copy has no row left to save to. */
export function reportProjectCopy(deps: Deps, threadId: string, progress: SavedCopyProgress): void {
  const thread = getThread(deps.db, threadId);
  if (!thread) return;
  saveProjectCopyProgress(deps.db, threadId, progress);
  deps.hub.notifyThread(threadId, ["status-changed"]);
  if (thread.projectId) deps.hub.notifyProject(thread.projectId, ["threads-changed"]);
}

/** The copy shows as started at once, but its transfer waits for `after`, so it can't crowd out the first message on a slow connection.
 *  With `paused`, a copy cut off by a sleeping or unreachable sandbox waits instead of failing; the caller restarts it.
 *  `partial` says why the files are incomplete; the agent is told, not the user. */
export function copyProject(deps: Deps, client: CloudroomClient, job: ProjectCopyJob, done?: (error?: string, partial?: string) => void | Promise<void>, after: Promise<void> = Promise.resolve(), paused?: () => void): void {
  if (copying.has(job.key)) return;
  copying.set(job.key, job.threadId);
  // From the start, so a slow first message never reads as an offline computer.
  const beat = (job.clone || job.copyAll || job.teleport) && !job.forkCode ? heartbeat(client, job.workspace) : undefined;
  const report = (progress: ProjectCopyProgress) => {
    if (progress.phase === "cloning" && gitlabRepository(job.repository)) progress = { ...progress, gitHost: "gitlab" };
    // A warning (Git-ignored hook scripts, #3273) never replaces a copy error: the report then goes on as without it.
    if (progress.warning && projectCopyProgress(deps.db, job.threadId)?.phase === "error") progress = { ...progress, warning: undefined };
    // A `.env`-only copy shows only an error, or at its end a warning or the clearing of an older one, and only over no
    // status or a `complete` one, so it never replaces another copy's `cloning`, `waiting` or error.
    if (!job.clone && !job.copyAll && !job.teleport && progress.phase !== "error") {
      const stored = progress.warning || progress.phase === "complete" ? projectCopyProgress(deps.db, job.threadId) : undefined;
      if (!(progress.warning || stored?.warning) || (stored && stored.phase !== "complete")) return;
    }
    reportProjectCopy(deps, job.threadId, progress);
  };
  report({ phase: job.clone ? "cloning" : "uploading", completed: 0, total: 0 });
  // Complete only once the caller landed it (its branch, a fork's code, `room-cli files wait`), so an app restart
  // before then still resumes it (#106). A landing that fails is not a copy error.
  const land = (error?: string, partial?: string) => Promise.resolve().then(() => done?.(error, partial)).catch(() => {});
  void after.then(() => run(deps, client, job, report))
    .then(async ({ partial, warning }) => {
      if (partial) await writeFailureNote(client, job, partial).catch(() => {});
      await land(undefined, partial);
      report({ phase: "complete", completed: 0, total: 0, ...(warning ? { warning } : {}) });
    }, async (error: unknown) => {
      if (paused && error instanceof CloudroomError && error.retryable) {
        report({ phase: "waiting", completed: 0, total: 0 });
        paused();
        return;
      }
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);
      // The files are still on the Mac, so only the agent is told and pulls what it needs. The error card stays for
      // Teleport, whose uncommitted work must arrive, and for projects with no folder on the Mac.
      // A failed private GitHub clone that didn't upload whole files still surfaces as an error so the timeline can offer one-click login recovery.
      // Any user-initiated retry also reports its real error instead of flipping quietly to `complete`.
      const githubLoginFailed = !job.teleport && !gitlabRepository(job.repository) && !message.includes("copied without Git history") && isCloudGithubLoginError(message);
      const quiet = job.localPath !== null && !job.teleport && !job.explicitRetry && !githubLoginFailed && !job.experiment;
      if (!quiet) report({ phase: "error", completed: 0, total: 0, error: message });
      await writeFailureNote(client, job, message).catch(() => {});
      await (quiet ? land(undefined, message) : land(message));
      const warning = (error as { warning?: string } | null)?.warning;
      if (quiet) report({ phase: "complete", completed: 0, total: 0, ...(warning ? { warning } : {}) });
    })
    .catch(() => {})
    .finally(() => { clearInterval(beat); copying.delete(job.key); });
}

/** Touches the copy's heartbeat now and each minute until stopped. A touch that fails waits for the next. A Core that
 *  can't take it (404 from an older one, 409 when the touch fails) is asked no more, so it logs no error each minute. */
export function heartbeat(client: CloudroomClient, workspace: string): NodeJS.Timeout {
  const touch = async () => client.alive(workspace, AbortSignal.timeout(BEAT));
  const timer = setInterval(() => void touch().catch(stop), BEAT).unref();
  const stop = (error: unknown) => { if (error instanceof CloudroomError && (error.status === 404 || error.status === 409)) clearInterval(timer); };
  void touch().catch(stop);
  return timer;
}

async function run(deps: Deps, client: CloudroomClient, job: ProjectCopyJob, report: (progress: ProjectCopyProgress) => void): Promise<{ partial?: string; warning?: string }> {
  const target = (await client.workspace(job.workspace))?.path;
  if (!target) throw new Error("The cloud project folder is unavailable.");
  // A retry clears the last failure's note, so the agent doesn't stop waiting for files that are on their way.
  await vm(client, `rm -f -- ${quote(`${target}/${FAILURE_NOTE}`)}`);
  // A failed Teleport clone falls back to uploading the files, so the agent can still work, then reports why Git is missing.
  let cloneError: string | null = null;
  if (job.clone && job.repository) {
    const branch = job.teleport && job.localPath ? (await git(job.localPath, ["rev-parse", "--abbrev-ref", "HEAD"]))?.trim() : job.branch;
    const get = async () => clone(client, target, job.repository!, branch, !job.teleport, job.experiment ? await job.codeLink!() : undefined);
    cloneError = await get();
    // A short pause first, since an immediate retry often hits the same GitHub timeout (#555).
    if (cloneError) cloneError = await new Promise((resolve) => setTimeout(resolve, 10_000)).then(get);
  }
  const cloned = job.clone && !cloneError;
  // Git for Windows checks text files out with CRLF, so the cloud checkout must ignore line-ending-only changes.
  if (cloned && job.teleport && job.localPath && process.platform === "win32" && await checksOutCrlf(job.localPath))
    await vm(client, `git -C ${quote(target)} config core.autocrlf input`);
  if (!cloned) report({ phase: "uploading", completed: 0, total: 0 });
  // A failed clone of a small project falls back to uploading it, like a project not on GitHub.
  const scope = job.teleport ? (job.localPath && homeFolder(job.localPath) ? "env" : cloned ? "changed" : "all") : job.copyAll || (cloneError && job.localPath && !envRefusal(job.localPath, job.repository) && await smallProject(job.localPath)) ? "all" : "env";
  // A failed clone uploads the Mac folder as the whole project, so only a clone puts it at its path in the repo (#626).
  const prefix = cloneError ? "" : job.prefix ?? "";
  let partial: string | undefined, late: string | undefined, sent = false, left: PackSkip[] = [];
  if (job.localPath) {
    const folder = await mkdtemp(join(ensureDataTempDir(deps.config.dataDir), "cloudroom-copy-"));
    const archive = join(folder, "project.tgz");
    try {
      const packed = await packProject(job.localPath, scope, archive, job.noEnv, job.repository);
      partial = packed.partial;
      left = packed.left;
      // Uncommitted edits replace checkout files only in a move's first, uninterrupted copy (#1970).
      const edits = scope === "changed" && packed.files.length ? {
        aside: `.cloudroom/local-edits/${new Date().toISOString().slice(0, 19).replaceAll(":", "-")}`,
        apply: !job.resumed,
      } : undefined;
      sent = packed.files.length > 0;
      if (packed.files.length && !(await send(client, archive, target, report, packed.files.filter(isEnv), edits, prefix)) && edits)
        late = `The uncommitted edits and \`.env\` files from the ${COMPUTER} arrived after you may have started working here${job.resumed ? " (the copy was cut off and resumed)" : ""}, so they replaced no file: they are in \`${edits.aside}\`${prefix ? `, with paths from \`${prefix}\`` : ""}, and only \`.env\` files missing here were added. Compare them with the checkout and apply what still fits.${partial ? ` ${partial}` : ""}`;
      // A project Cloud can't clone gets its skills after its `.env` files, so those come no later. A failure loses only the skills (#4243).
      const skills = join(folder, "skills.tgz");
      if (scope === "env" && !job.repository && await packSkills(job.localPath, skills).catch(() => false))
        await send(client, skills, target, report, [], undefined, prefix).catch(() => {});
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  }
  // An uploaded folder has no Git, and an experiment's changes are read as the difference with its first commit.
  if (job.experiment) await vm(client, `cd -- ${quote(target)} && { [ -e .git ] || { ${START_REPO}; }; }`);
  // Hook scripts Git ignores never arrive, and a missing one can block Claude Code's every Bash call, so say which (#3273).
  const hooks = job.localPath ? await ignoredHookScripts(job.localPath) : [];
  const names = (items: string[], room: number) => {
    const listed = items.join(", ");
    return listed.length > room ? `${listed.slice(0, room - 1)}…` : listed;
  };
  // A hard link's or a linked folder's contents could be a file the agent's sandbox hides, so they stay on the Mac (docs/scopes/security.md).
  const why: Record<string, string> = { many_names: "a hard link", link_in_path: "in a linked folder", too_big: "too big", changed: "changed while it was read", denied: "permission denied" };
  const warning = [
    left.length ? `These files weren't copied: ${names(left.map(({ path, reason }) => `\`${path}\` (${why[reason] ?? "not a file"})`), 150)}.` : "",
    hooks.length ? `These hook scripts are Git-ignored and weren't copied: ${names(hooks.map((path) => `\`${path}\``), left.length ? 100 : 200)}. Commit them or remove the hook, or Claude Code's Bash may be blocked in Cloud.` : "",
  ].filter(Boolean).join(" ");
  // An error keeps only 500 characters (copyProject), so it is cut first and the warning always fits.
  const note = (message?: string) => warning ? [message?.slice(0, Math.max(0, 499 - warning.length)), warning].filter(Boolean).join(" ") : message;
  // A quiet failure whose fallback upload sent files still shows the warning in the app.
  const failed = (message: string) => Object.assign(new Error(note(message)), warning && sent ? { warning } : {});
  if (cloneError) throw failed(`The ${gitlabRepository(job.repository) ? "GitLab" : "GitHub"} clone failed${scope === "all" && !partial ? ", so your files were copied without Git history" : ""}. ${cloneError}`);
  if (job.copyAll && job.branch) throw failed(`Could not check out base branch ${job.branch}. The project was copied without Git. Add a GitHub or GitLab remote and push the branch first.`);
  if (late) throw failed(late);
  return { partial: note(partial), ...(warning ? { warning } : {}) };
}

/** Tells the agent why its project folder is empty or incomplete, since it otherwise waits for files that never come. */
async function writeFailureNote(client: CloudroomClient, job: ProjectCopyJob, message: string): Promise<void> {
  const target = (await client.workspace(job.workspace))?.path;
  if (!target) return;
  const next = job.localPath && !job.experiment
    ? localFilesNote(job.localPath)
    : "Tell the user, since the files are not available anywhere else.";
  const note = `Cloudroom could not copy this project into the cloud, so do not wait for more files.\n\n${message}\n\n${next}\n`;
  await vm(client, `mkdir -p -- ${quote(`${target}/.cloudroom`)} && cat > ${quote(`${target}/${FAILURE_NOTE}`)}`, Buffer.from(note));
}

/** What `room-cli files wait` reads (ADR 0209): `copying`, then `ready` or `failed: REASON`, in a file next to the
 *  project folder (a workspace ID, or a path), so Git never sees it. With `onlyIfCopying`, it changes only a copy still
 *  marked `copying`. Next to the sandbox root (`/code`), only root can write, so it falls back to sudo. With `alive`, a
 *  heartbeating copy follows, so its silence counts from this write, even if no later beat lands (#2168). */
export async function writeFilesState(client: CloudroomClient, workspace: string, state: string, onlyIfCopying = false, alive = false): Promise<void> {
  await retry(async () => {
    const target = workspace.startsWith("/") ? workspace : (await client.workspace(workspace))?.path;
    if (!target) return;
    const file = `${target}.cloudroom-files`;
    const write = `state=$(cat) && { printf %s "$state" 2>/dev/null > ${quote(`${file}.tmp`)} && mv -f -- ${quote(`${file}.tmp`)} ${quote(file)} || printf %s "$state" | sudo -n tee ${quote(file)} >/dev/null; }`;
    const beat = alive ? ` && { touch -- ${quote(`${target}${ALIVE}`)} 2>/dev/null || true; }` : "";
    await vm(client, onlyIfCopying ? `if [ "$(cat -- ${quote(file)} 2>/dev/null)" = copying ]; then ${write}; fi` : `${write}${beat}`, Buffer.from(state));
  });
}

async function vm(client: CloudroomClient, command: string, bytes?: Buffer<ArrayBuffer>, raw = false): Promise<void> {
  const signal = bytes && AbortSignal.timeout(PIECE_TIMEOUT);
  const result = raw ? await client.runOnVm({ command }, signal, bytes) : await client.runOnVm({ command, stdin: bytes?.toString("hex") ?? "" }, signal);
  if (result.code !== 0) throw new Error(Buffer.from(result.stderr, "hex").toString().trim() || `Cloud command failed (${result.code})`);
}

const dropped = (error: unknown) => error instanceof CloudroomError && error.retryable;
/** Retries dropped connections and busy clouds for about 90 seconds, so a network blip doesn't end the copy.
 *  `again` says which failures to retry instead. */
export async function retry<T>(attempt: () => Promise<T>, signal?: AbortSignal, again = dropped): Promise<T> {
  for (let tries = 1; ; tries++) {
    try {
      signal?.throwIfAborted();
      return await attempt();
    } catch (error) {
      if (tries === 7 || !again(error)) throw error;
      const ms = Math.min(2_000 * 2 ** (tries - 1), 30_000);
      if (signal) await waitWithAbort(ms, signal);
      else await new Promise((resolve) => setTimeout(resolve, ms));
    }
  }
}

async function git(cwd: string, args: string[], timeout = 0): Promise<string | null> {
  // Never run programs the checkout's own config names, and never lazy-fetch missing objects.
  return await repoConfigSafety(cwd, { env: { ...process.env, ...GIT_NO_FETCH_ENV } })
    .then(({ env }) => exec("git", [...gitSafetyArgs(), "-C", cwd, ...args], { env, maxBuffer: 256 * 1024 * 1024, windowsHide: true, timeout }))
    .then((result) => result.stdout, () => null);
}

/** A folder's repo top and its path in it (`gems/pkg/`, or "" at the top). A Cloud clone holds the whole repo, so a
 *  project in a subfolder of its repo (a monorepo package) maps its paths through these (#626). */
export async function repoPlace(folder: string): Promise<{ top: string; prefix: string } | null> {
  const [top, prefix = ""] = (await git(folder, ["rev-parse", "--show-toplevel", "--show-prefix"]))?.split(/\r?\n/) ?? [];
  return top ? { top, prefix } : null;
}

/** Where a project folder sits in the repo its Cloud clone holds: only a subfolder of the project's own cloud repo (that
 *  repo's origin matches it), never in a home folder's repo, so files never map into an unrelated parent repo, such as a
 *  dotfiles repo in `~` (#626). */
export async function clonePlace(folder: string | null, repository: string | null): Promise<{ top: string; prefix: string; repository: string } | null> {
  if (!folder || !repository) return null;
  const place = await repoPlace(folder);
  if (!place?.prefix || homeFolder(place.top)) return null;
  const origin = stripGitUrlCredentials((await git(place.top, ["remote", "get-url", "origin"]))?.trim() ?? "");
  return remoteKey(origin) === remoteKey(repository) ? { ...place, repository } : null;
}

/** The project's cloud repo, from its folder here like its copy's (#2548). The personal project has none. */
export async function projectRepository(deps: Deps, projectId: string, path: string): Promise<string | null> {
  const project = projectId === PERSONAL_PROJECT_ID ? undefined : getProject(deps.db, projectId);
  return project ? cloudRepository(await projectRemote(deps, project, localProjectPath(deps, project.id) ?? path)) : null;
}

/** Returns null once the clone is in place, or why it failed. gc.auto=0: auto-packing during `git log -S` in a blobless
 * clone fills the sandbox disk with deleted packs the search still holds open. `link`: an experiment's, whose code is
 * downloaded as files instead. */
async function clone(client: CloudroomClient, target: string, repository: string, branch?: string, requireBranch = false, link?: string): Promise<string | null> {
  const gitlab = Boolean(gitlabRepository(repository));
  // Check out a remote branch explicitly. A bare name can resolve to a tag or detach HEAD.
  const base = requireBranch && !link && branch && branch !== "HEAD" ? branch.replace(/^origin\//, "") : undefined;
  const temporary = quote(`${target}.cloudroom-clone`);
  // Holds the clone's shell PID while it runs, so an answer the connection lost can be checked against what really happened.
  // A clone a dropped request left running (#1970) ends before this one replaces its folder.
  const running = quote(`${target}.cloudroom-clone.pid`);
  const deadline = Date.now() + CLONE_TIMEOUT;
  const result = await client.runOnVm({
    command: [
      // Never on itself: after a cold restart, a stale PID can be this shell's own.
      `p=${running}; while q=$(cat -- "$p" 2>/dev/null) && [ "$q" != $$ ] && grep -qs cloudroom-clone "/proc/$q/cmdline"; do sleep 2; done`,
      // A clone that already landed (a resumed copy) is not repeated.
      `[ -e ${quote(`${target}/.git`)} ] && [ ! -e ${temporary} ] && exit 0`,
      `echo $$ > "$p"; trap 'rm -f -- "$p"' EXIT`,
      "export GIT_TERMINAL_PROMPT=0",
      `rm -rf -- ${temporary}`,
      // Git's words in English, so the reason finds them in any language (#3784). LANGUAGE beats LC_ALL and LC_MESSAGES
      // for messages only, and leaves every other locale setting as the user has it.
      link ? `set -o pipefail; mkdir -p -- ${temporary} && curl -fsSL --retry 3 "$(cat)" | tar -xzf - -C ${temporary} --strip-components=1 && (cd -- ${temporary} && ${START_REPO}) || { rm -rf -- ${temporary}; exit 1; }`
        : `LANGUAGE=en git clone --quiet --filter=blob:none -c gc.auto=0 -- ${quote(repository)} ${temporary} || { rm -rf -- ${temporary}; printf '\\035'; ${gitlab ? ':' : 'timeout 10 gh api user --jq .login 2>/dev/null'}; exit 1; }`,
      base ? `ref=${quote("refs/remotes/origin/" + base)}` : "",
      base && base !== branch ? `git -C ${temporary} show-ref --verify --quiet "$ref" || ref=${quote("refs/remotes/origin/" + branch)}` : "",
      base ? `git -C ${temporary} checkout --quiet -B ${quote(base)} "$ref" -- || { rm -rf -- ${temporary}; exit 4; }`
        : branch && branch !== "HEAD" && !link && !requireBranch ? `git -C ${temporary} checkout --quiet ${quote(branch)} 2>/dev/null || true` : "",
      // Merged, never skipping a folder or replacing a file: Teleport may have put a file the chat mentioned (`src/new.ts`) in
      // the folder already, and it wins over the clone's copy. Hard links are fast; a plain copy covers another disk.
      `mkdir -p -- ${quote(target)} && { cp -a -l -n -- ${temporary}/. ${quote(target)}/ 2>/dev/null || cp -a -n -- ${temporary}/. ${quote(target)}/; } || true`,
      `rm -rf -- ${temporary}`,
      `test -e ${quote(`${target}/.git`)} || { echo 'The clone did not reach the project folder.' >&2; exit 1; }`,
    ].join("\n"),
    // Never in the command, which Core's diagnostics keep.
    stdin: Buffer.from(link ?? "").toString("hex"),
    keep: true,
  }, AbortSignal.timeout(CLONE_TIMEOUT)).catch((error: unknown) => {
    if (error instanceof CloudroomError && error.retryable) return error;
    throw error;
  });
  // A proxy's 504 or 524 or a dropped connection loses the answer, not the clone: Core keeps it running (`keep`, #1970) and it
  // can land later (#1524). So wait for its shell to end: a clone that landed is done, and only one that didn't fails as
  // before, so no copy competes with it. Older Cores end the clone with its request, so it is found dead.
  // Each check waits up to 44 s in the sandbox, under a proxy's timeout, since Core saves every VM command as a diagnostic row.
  if (result instanceof CloudroomError) {
    const check = `for _ in $(seq 22); do kill -0 "$(cat -- ${running} 2>/dev/null)" 2>/dev/null || { [ ! -e ${temporary} ] && [ -e ${quote(`${target}/.git`)} ]; exit; }; sleep 2; done; exit 3`;
    for (;;) {
      const { code } = await retry(() => client.runOnVm({ command: check, stdin: "" }));
      if (code === 0) return null;
      if (code !== 3) throw result;
      if (Date.now() >= deadline) throw new Error(`The Git clone did not finish in ${CLONE_TIMEOUT / 60_000} minutes.`);
    }
  }
  if (result.code === 0) return null;
  if (result.code === 4) throw new Error(`Could not check out base branch ${branch}. Check the branch name and push it first.`);
  const error = gitSaid(Buffer.from(result.stderr, "hex").toString()) || `git clone exited with code ${result.code}`;
  if (gitlab && !Buffer.from(result.stdout, "hex").includes(0x1d)) return `Git said: ${error}`;
  if (gitlab) return `Check access to this project in Settings → Cloud environment → GitLab. Git said: ${error}`;
  const stdout = Buffer.from(result.stdout, "hex");
  const mark = stdout.indexOf(0x1d);
  const login = mark < 0 ? "" : stdout.subarray(mark + 1).toString().trim();
  return `${cloneHint(error, /^[A-Za-z0-9-]{1,39}$/.test(login) ? login : "")} Git said: ${error}`;
}

/** Git's last 300 characters without the footer a failed checkout ends with, and before them the last line that names
 * the cause if they miss it, like an LFS download's 404 (#3784). A long line keeps its end, where Git puts why. Redacted
 * before the cut, since it reaches the failure note, the copy status, and `room-cli files wait` (#1847); any word with "@",
 * "?" or "//" is hidden whole too, like an LFS download's signed URL. Only one quote on each side stays, for cloneHint. */
export function gitSaid(stderr: string): string {
  const lines = redactSecrets(stderr.replace(/(^|\s)(['"]?)\S*(@|\?|\/\/)(\S*[^'"\s]|\S*(['"]))?(?!\S)/g, "$1$2[link hidden]$5"), []).split("\n");
  const footer = lines.findIndex((line, index) => index > 0 && line.startsWith("warning: Clone succeeded, but checkout failed"));
  if (footer > 0) lines.length = footer;
  const said = lines.join("\n").trim().slice(-300);
  const cause = [...lines].reverse().find((line) => /Error downloading|[Ss]mudge error|^(error|fatal):/.test(line) && !said.includes(line));
  return cause ? `${cause.length > 200 ? `${cause.slice(0, 60)}...${cause.slice(-137)}` : cause}\n${said}` : said;
}

function cloneHint(error: string, login: string): string {
  const fix = "in Settings → Cloud environment → GitHub, then start a new thread";
  // A dropped or slow connection, not access (#555).
  if (/HTTP (408|429|5\d\d)|RPC failed|expected 'packfile'|early EOF|promisor remote|Could not resolve host|timed out|Connection reset/i.test(error)) return "GitHub timed out or dropped the connection. That is usually temporary, not an access problem.";
  if (/could not read Username/i.test(error)) return `Cloud sandboxes have no working GitHub login, so they can only clone public repositories. Connect or switch the account ${fix}.`;
  if (/Authentication failed|Invalid username or token/i.test(error)) return `GitHub rejected the cloud's GitHub login, which may have expired. Connect or switch the account ${fix}.`;
  if (!/repository .*not found/i.test(error)) return "Check that the project's GitHub remote exists and you can access it.";
  return login
    ? `Cloud sandboxes use GitHub account @${login}, which can't see this repository, or it doesn't exist. Give @${login} access (Change repos, if Cloudroom only has specific repos), or use Switch account ${fix}.`
    : `The cloud's GitHub login can't see this repository, or it doesn't exist. Check the account ${fix}.`;
}

/** Whether this checkout writes CRLF line endings: core.autocrlf is true in any of Git's spellings (yes, on, 1). `input` writes LF. */
export async function checksOutCrlf(path: string): Promise<boolean> {
  return (await git(path, ["config", "--bool", "--get", "core.autocrlf"]))?.trim() === "true";
}

const isEnv = (path: string) => basename(path).startsWith(".env");

function resolvedPath(path: string): string {
  try { return realpathSync(path); }
  // A folder on another host may not exist here; still check its written path.
  catch { return resolve(path); }
}

/** Whether a folder is a home folder or holds one: this computer's, or any `/home/<name>` or `/Users/<name>`, such as a
 *  WSL home seen from Windows (#1120). */
export function homeFolder(root: string): boolean {
  const folder = resolvedPath(root), above = relative(folder, resolvedPath(homedir()));
  return (!isAbsolute(above) && above.split(sep)[0] !== "..") || [resolve(root), folder].some(path => {
    const [top, , deeper] = relative(parse(path).root, path).split(sep);
    return !deeper && (!top || /^(home|users)$/i.test(top));
  });
}

/** Why a project folder's `.env` files are other projects' secrets, so none may leave this computer (#1120): the folder is
 *  a home folder or holds one, or a GitHub project's folder is no Git checkout below home. #140's rule still covers a
 *  workspace folder picked on purpose. */
export function envRefusal(root: string, repository: string | null): string | undefined {
  if (homeFolder(root))
    return `The \`.env\` files were not copied, because the project's folder \`${root}\` is a home folder or holds one, so they include other projects' secrets. Set the project's folder to the project itself to copy them.`;
  const home = resolvedPath(homedir());
  const checkout = (path: string): boolean => path !== home && (existsSync(join(path, ".git")) || (dirname(path) !== path && checkout(dirname(path))));
  if (repository && !checkout(resolvedPath(root)))
    return `The \`.env\` files were not copied, because the project's folder \`${root}\` is not a Git checkout of ${repository}, so they may belong to other projects. Set the project's folder to its checkout to copy them.`;
}

// Scans running now. Cloud threads of one project that start within 5 seconds share one instead of each running its own
// (#267). A later caller scans on its own, so a stalled scan never holds up the project's later starts.
const scans = new Map<string, { at: number; scan: Promise<string[]> }>();
const SHARE_SCAN = 5_000;

/** `all`: every project file; `changed`: uncommitted and untracked files; `env`: only `.env` files. Ignored `.env` files always count.
 *  `env` leaves out ones the last commit has and Git still tracks, even edited: the clone brings them, and edits stay here (#1405).
 *  Throws once the files pass `limit` bytes. A scan of the same folder that started under 5 seconds ago answers for this call too. */
export function localFiles(root: string, scope: "all" | "changed" | "env", limit = MAX_TOTAL): Promise<string[]> {
  const key = JSON.stringify([root, scope, limit]);
  const running = scans.get(key);
  if (running && performance.now() - running.at < SHARE_SCAN) return running.scan;
  const scan = listFiles(root, scope, limit).finally(() => { if (scans.get(key)?.scan === scan) scans.delete(key); });
  scans.set(key, { at: performance.now(), scan });
  return scan;
}

async function listFiles(root: string, scope: "all" | "changed" | "env", limit: number): Promise<string[]> {
  const listed = await git(root, ["ls-files", "-z", scope === "all" ? "--cached" : "--modified", "--others", "--exclude-standard", "--exclude=.pnpm-store/"]);
  // `--modified` skips staged edits and staged new files, so add what the index changed since the last commit, in this folder
  // and relative to it like `ls-files` (#626).
  const staged = listed === null || scope === "all" ? "" : await git(root, ["diff", "-z", "--name-only", "--cached", "--relative", "--ignore-submodules=dirty"]) ?? "";
  const ignored = listed === null ? "" : await git(root, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory", "--", ":(exclude,glob)**/.pnpm-store/**"]) ?? "";
  // A repo root keeps ignored `.env` files at any depth, since monorepo apps need theirs. Any other folder (a workspace, or a
  // folder inside a checkout) keeps them only at its root and nested repo roots, so it doesn't send every secret under it (#140).
  const place = listed === null ? null : (await git(root, ["rev-parse", "--show-prefix"]))?.trim() ?? null;
  const repoRoot = place === "";
  const envAt = (path: string) => repoRoot || dirname(path) === "." || existsSync(join(root, dirname(path), ".git"));
  const env = ignored.split("\0").filter((path) => path && !path.endsWith("/") && isEnv(path) && envAt(path));
  // Unignored `.env` files follow the same rule, unless Git tracks them (a committed `.env.example` is project code).
  const tracked = (repoRoot && scope !== "env") || listed === null ? null : new Set((await git(root, ["ls-files", "-z", "--cached"]) ?? "").split("\0"));
  const committed = scope !== "env" || listed === null ? null : new Set((await git(root, ["ls-tree", "-r", "-z", "--name-only", "HEAD"]) ?? "").split("\0"));
  const found = listed === null ? walk(root, "") : [...new Set([...listed.split("\0"), ...staged.split("\0"), ...env].filter(Boolean))];
  const files: string[] = [], links: string[] = [];
  let total = 0;
  for await (const path of found) {
    if (scope === "env" && !isEnv(path)) continue;
    if (isEnv(path) && !envAt(path) && !tracked?.has(path)) continue;
    if (committed?.has(path) && tracked?.has(path)) continue;
    const info = await lstat(join(root, path)).catch(() => null);
    if (!info || !(info.isFile() || info.isSymbolicLink()) || info.size > MAX_FILE) continue;
    total += info.size;
    if (total > limit) throw new Error("This project is over 1 GB without ignored and large files.");
    files.push(path);
    if (isEnv(path) && info.isSymbolicLink()) links.push(path);
  }
  if (!links.length) return files;
  // Git can fail inside a checkout, including one opened through a symlink to a subfolder.
  const inGit = (path: string): boolean => existsSync(join(path, ".git")) || (dirname(path) !== path && inGit(dirname(path)));
  const top = listed !== null ? place : inGit(resolvedPath(root)) ? null : "";
  return top === null ? files : withoutStrayLinks(root, files, links, top, listed !== null);
}

/** Leaves out the untracked `.env` links that can never work in Cloud, on any branch, fork or copy (F#4170, F#4230): an
 *  absolute target, or a relative one leading out of the checkout (`prefix` is the folder's path in it, "" outside one).
 *  Every other link goes as before, and so does each one Git tracks or can't say it doesn't. Only link texts are read (#1370). */
async function withoutStrayLinks(root: string, files: string[], links: string[], prefix: string, checkout: boolean): Promise<string[]> {
  const stray = new Set<string>();
  const byRepo = new Map<string, string[]>();
  for (const path of links) {
    const to = (await readlink(join(root, path)).catch(() => "")).replaceAll(sep, "/");
    const target = posix.join(prefix, posix.dirname(path), to);
    if (!to || !(isAbsolute(to) || target === ".." || target.startsWith("../"))) continue;
    stray.add(path);
    // Outside Git, envAt only admits nested links at the root of their own repo. Check that index too.
    const folder = checkout ? "." : posix.dirname(path);
    if (!checkout && folder === ".") continue;
    const names = byRepo.get(folder) ?? [];
    names.push(checkout ? path : posix.basename(path));
    byRepo.set(folder, names);
  }
  for (const [folder, names] of byRepo) {
    const tracked = await git(join(root, folder), ["ls-files", "-z", "--cached", "--", ...names.map((name) => `:(literal)${name}`)]);
    for (const name of tracked === null ? names : tracked.split("\0")) stray.delete(posix.join(folder, name));
  }
  return stray.size ? files.filter((path) => !stray.has(path)) : files;
}

/** The scripts inside `root` that its `.claude/settings*.json` hooks run and Git ignores, like
 *  `python3 "$CLAUDE_PROJECT_DIR"/.claude/hooks/x.py`. A settings file Git ignores (usually `settings.local.json`) isn't
 *  copied either, so its hooks never run in Cloud and are skipped. Paths are only compared, never followed or read. Only
 *  regular settings files up to 256 KB are read, and any error counts as no hooks, so the copy never waits or fails on this. */
export async function ignoredHookScripts(root: string): Promise<string[]> {
  try {
    const commands = new Map<string, string[]>();
    const collect = (settings: string, value: unknown): void => {
      if (value && typeof value === "object") for (const [key, item] of Object.entries(value)) {
        if (key === "command" && typeof item === "string") commands.set(settings, [...commands.get(settings) ?? [], item]);
        else collect(settings, item);
      }
    };
    const folder = join(root, ".claude");
    if (!(await lstat(folder)).isDirectory()) return [];
    for (const name of ["settings.json", "settings.local.json"]) {
      const info = await lstat(join(folder, name)).catch(() => null);
      if (info?.isFile() && info.size <= 256 * 1024)
        collect(`.claude/${name}`, await readFile(join(folder, name), "utf8").then((text) => (JSON.parse(text) as { hooks?: unknown } | null)?.hooks).catch(() => null));
    }
    const inside = (word: string) => {
      const path = relative(root, resolve(root, word));
      // Other variables and `~` aren't expanded, so their paths are skipped.
      return !/^[$~]/.test(word) && path && path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path) ? path.split(sep).join("/") : undefined;
    };
    // The script is the command itself when it's a path, or an interpreter's first operand: `python3 -u x.py`, `deno run x.ts`.
    const script = (line: string): string | undefined => {
      const words: string[] = [];
      for (const token of line.match(/(?:"[^"]*"|'[^']*'|[^\s"';&|()<>])+|[;&|()<>]/g) ?? []) {
        if (/^[;&|()<>]$/.test(token)) break;
        words.push(token.replace(/["']/g, "").replace(/\$\{?CLAUDE_PROJECT_DIR\}?/g, () => root));
      }
      const [first = "", ...rest] = words, program = basename(first);
      const own = /[/\\]/.test(first) ? inside(first) : undefined;
      if (own) return own;
      if (!/^(python[\d.]*|node|bash|sh|bun|deno|ruby|perl)$/.test(program)) return undefined;
      for (const word of program === "deno" && rest[0] === "run" ? rest.slice(1) : rest) {
        if (/^-[cem]$/.test(word)) return undefined;
        if (!word.startsWith("-")) return inside(word);
      }
    };
    const scripts = new Map([...commands].map(([settings, lines]) => [settings, lines.map(script).filter((path): path is string => Boolean(path))]));
    const paths = [...new Set([...scripts.values()].flat())].slice(0, 200);
    if (!paths.length) return [];
    // One Git call for the settings files and scripts together; it exits 1 when none is ignored.
    const { env } = await repoConfigSafety(root, { env: { ...process.env, ...GIT_NO_FETCH_ENV } });
    const check = exec("git", [...gitSafetyArgs(), "-C", root, "check-ignore", "-z", "--stdin"], { env, timeout: 10_000, windowsHide: true });
    check.child.stdin?.on("error", () => {}).end([...scripts.keys(), ...paths].map((path) => `${path}\0`).join(""));
    const ignored = new Set((await check.then((result) => result.stdout, () => "")).split("\0").filter(Boolean));
    return [...new Set([...scripts].filter(([settings]) => !ignored.has(settings)).flatMap(([, list]) => list))].filter((path) => ignored.has(path));
  } catch {
    return [];
  }
}

// A generator, so a size check can stop early in a huge folder. An unreadable subfolder is skipped, not fatal. With
// `checkouts`, a folder holding `.git` is skipped whole, since its ignored files can't be told apart (#4243).
async function* walk(root: string, folder: string, checkouts = false): AsyncGenerator<string> {
  const entries = await readdir(join(root, folder), { withFileTypes: true }).catch((error: unknown) => { if (!folder) throw error; return []; });
  if (checkouts && entries.some((entry) => entry.name === ".git")) return;
  for (const entry of entries) {
    if (SKIPPED.has(entry.name)) continue;
    const path = folder ? `${folder}/${entry.name}` : entry.name;
    if (entry.isDirectory()) yield* walk(root, path, checkouts);
    else yield path;
  }
}

// Project skills Claude Code and Codex read, sent with a project's `.env` files when nothing else brings them (#4243).
const SKILL_FOLDERS = [".claude/skills", ".agents/skills"];
const SKILLS_LIMIT = 10 * 1024 * 1024;

/** The files in the project's skill folders that Git doesn't ignore, but none over 10 MB in all, in a home folder (its
 *  skills are the user's own), or on any error, so a copy never waits or fails on them. Links are never followed, so
 *  each file is in the project itself, and a Git checkout Git can't list sends none, since a walk would send ignored files. */
export async function skillFiles(root: string): Promise<string[]> {
  try {
    if (homeFolder(root)) return [];
    const top = await realpath(root);
    const own = async (path: string) => (await realpath(join(top, path)).catch(() => null)) === join(top, path);
    const folders: string[] = [];
    // `.claude`, `.agents` or a skills folder that is its own checkout is skipped, since its ignored files can't be told apart.
    const nested = (folder: string) => folder.split("/").some((_, index, parts) => existsSync(join(top, ...parts.slice(0, index + 1), ".git")));
    for (const folder of SKILL_FOLDERS) if (await own(folder) && !nested(folder)) folders.push(folder);
    const checkout = (path: string): boolean => existsSync(join(path, ".git")) || (dirname(path) !== path && checkout(dirname(path)));
    const listed = folders.length && checkout(top) ? await git(top, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...folders]) : null;
    if (listed === null && checkout(top)) return [];
    const found = listed?.split("\0").filter(Boolean) ?? (async function* () { for (const folder of folders) yield* walk(top, folder, true); })();
    const files: string[] = [];
    let total = 0;
    for await (const path of found) {
      if (isEnv(path)) continue;
      const info = await lstat(join(top, path)).catch(() => null);
      if (!info?.isFile() || !(await own(path))) continue;
      if ((total += info.size) > SKILLS_LIMIT) return [];
      files.push(path);
    }
    return files;
  } catch {
    return [];
  }
}

/** Lists and packs the files on the Mac, from the folder's real path, resolved once before anything is listed (`pack`).
 *  A full copy that fails here for any reason (too large, cloud-only Dropbox or iCloud files, unreadable files) packs
 *  only the `.env` files instead and says why. Clones and uncommitted edits never fall back. `files` are the ones
 *  packed, `left` the ones left out for any reason but being gone. */
async function packProject(root: string, scope: "all" | "changed" | "env", archive: string, noEnv = false, repository: string | null = null): Promise<{ files: string[]; left: PackSkip[]; partial?: string }> {
  // `.env` files other projects own stay here, and the agent is told why (#1120).
  const refused = noEnv ? undefined : envRefusal(root, repository);
  const top = await realpath(root);
  const packed = async (files: string[]) => {
    const { packed, skipped } = files.length ? await pack(top, files, archive, MAX_TOTAL, PACK_TIMEOUT, scope) : { packed: [], skipped: [] };
    return { files: packed, left: skipped.filter(({ reason }) => reason !== "missing") };
  };
  try {
    const listed = await localFiles(top, scope);
    const files = listed.filter(path => !(noEnv || refused) || !isEnv(path));
    return { ...(await packed(files)), ...(refused && files.length < listed.length ? { partial: refused } : {}) };
  } catch (error) {
    if (scope !== "all" || noEnv || refused) throw error;
    const files = await localFiles(top, "env").catch(() => { throw error; });
    const reason = error instanceof Error ? error.message : String(error);
    return { ...(await packed(files).catch(() => { throw error; })), partial: `Only the \`.env\` files were copied, because the ${COMPUTER} could not pack the rest: ${reason}`.slice(0, 500) };
  }
}

/** Why `pack` left a listed path out: a reason from files-without-links.ts, `too_big` for a file over 50 MB or past
 *  the limit, or `changed` for one that kept changing while it was read (`steadyRead`). */
export type PackSkip = { path: string; reason: string };

/** Packs `files`, relative to `root`, into a gzipped tar. `root` is the real path its caller resolved once, before it
 *  listed them, or the pack fails. Code outside every sandbox reads these folders, which agents can write, so each file
 *  is opened once with no link anywhere in its path and read only from that handle, and only a regular file with one
 *  name goes: a folder swapped for a link, or a hard link, sends nothing from outside the folder
 *  (docs/scopes/security.md). A link at the end of a path goes as the link. Anything else is left out and named in
 *  `skipped`, and so is a file that kept changing while it was read, a file over 50 MB, or one that would take the
 *  handles' sizes past `limit`, so a file that grew since it was listed can't pass it. Node writes the archive, with
 *  each name in a PAX header, since `tar` reopens names, and Windows' tar.exe can't read UTF-8 ones (#2224). */
export async function pack(root: string, files: string[], archive: string, limit = MAX_TOTAL, timeout = PACK_TIMEOUT, scope?: "all" | "changed" | "env"): Promise<{ packed: string[]; skipped: PackSkip[] }> {
  if ((await realpath(root)) !== root) throw new Error("Could not pack the project files, because the project folder moved or turned into a link.");
  const packed: string[] = [], skipped: PackSkip[] = [];
  const pad = (size: number) => Buffer.alloc(-size & 511);
  let total = 0;
  async function* blocks() {
    for (const path of files) {
      const entry = await openFileOrLinkWithoutLinks(root, path).catch((error: unknown) => {
        // A loop snapshot must stay complete. A full copy still falls back to .env if it can't read project code.
        if (!scope || (scope === "all" && !isEnv(path))) throw error;
        if (isFsErrorWithCode(error, "EACCES") || isFsErrorWithCode(error, "EPERM")) return { skipped: "denied" };
        throw error;
      });
      if ("skipped" in entry) {
        skipped.push({ path, reason: entry.skipped });
        continue;
      }
      // A link gets time 0, so the same links pack the same bytes and a loop's `.env` upload stays cached (project-loops.ts).
      let body: Buffer = Buffer.alloc(0), mode = 0o777, mtime = 0, link = "";
      // Windows' links can use either slash; a Mac or Linux link's backslash is part of a name.
      if ("link" in entry) link = process.platform === "win32" ? entry.link.replaceAll("\\", "/") : entry.link;
      else {
        try {
          const read = await steadyRead(entry.handle, Math.min(MAX_FILE, limit - total));
          if (typeof read === "string") {
            skipped.push({ path, reason: read });
            continue;
          }
          total += read.body.length;
          body = read.body;
          mode = read.info.mode & 0o777;
          mtime = Math.max(0, Math.floor(read.info.mtimeMs / 1000));
        } finally {
          await entry.handle.close();
        }
      }
      const pax = Buffer.from(paxRecord("path", path) + (link ? paxRecord("linkpath", link) : ""));
      yield Buffer.concat([tarHeader("PaxHeader", "x", pax.length, 0o644, 0), pax, pad(pax.length)]);
      yield tarHeader(path, link ? "2" : "0", body.length, mode, mtime);
      if (body.length) yield body;
      if (body.length % 512) yield pad(body.length);
      packed.push(path);
    }
    yield Buffer.alloc(1024);
  }
  const signal = AbortSignal.timeout(timeout);
  const piped = pipeline(Readable.from(blocks()), createGzip(), createWriteStream(archive), { signal });
  // An aborted pipeline still waits for a read in progress, which may never end (a cloud-only file, a hung network
  // disk), so the deadline ends the pack on its own. That read's handle closes once it returns.
  const deadline = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  deadline.catch(() => {});
  await Promise.race([piped, deadline]).catch((error: unknown) => {
    piped.catch(() => {});
    throw new Error(`Could not pack the project files${signal.aborted ? ` within ${timeout / 60_000} minutes` : ""}. ${error instanceof Error ? error.message : String(error)}`);
  });
  return { packed, skipped };
}

/** A file's bytes and the stat they match, read up to 3 times until the file holds still between two stats. A file
 *  rewritten while it is read could otherwise go cut short, like `{"` of a JSON file: GNU tar's "file changed as we
 *  read it". `too_big` past `max` bytes, `changed` when it never held still. */
async function steadyRead(handle: FileHandle, max: number): Promise<{ info: Stats; body: Buffer } | "too_big" | "changed"> {
  for (let tries = 0; tries < 3; tries++) {
    const info = await handle.stat();
    if (info.size > max) return "too_big";
    const body = await readHandleBytes(handle, info.size), after = await handle.stat();
    if (body.length === info.size && after.size === info.size && after.mtimeMs === info.mtimeMs && after.ctimeMs === info.ctimeMs) return { info, body };
  }
  return "changed";
}

/** Packs the project's skills like any copy, from the folder's real path, resolved once before they are listed, and up
 *  to their 10 MB (#4243). False when none went. */
export async function packSkills(root: string, archive: string, files?: string[]): Promise<boolean> {
  const top = await realpath(root);
  files ??= await skillFiles(top);
  return files.length > 0 && (await pack(top, files, archive, SKILLS_LIMIT)).packed.length > 0;
}

/** A PAX record starts with its own length, digits included. */
function paxRecord(key: string, value: string): string {
  const size = Buffer.byteLength(` ${key}=${value}\n`), length = size + String(size).length;
  return `${length + (String(length).length > String(size).length ? 1 : 0)} ${key}=${value}\n`;
}

/** A ustar header, like the VPS app's (docker.ts). The PAX header before it holds the real name. */
function tarHeader(name: string, type: string, size: number, mode: number, mtime: number): Buffer {
  const header = Buffer.alloc(512);
  const field = (value: string, offset: number, length: number) => header.write(value, offset, length, "latin1");
  const octal = (value: number, offset: number, length: number) => field(`${value.toString(8).padStart(length - 1, "0")}\0`, offset, length);
  field(name, 0, 100);
  octal(mode, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(size, 124, 12);
  octal(mtime, 136, 12);
  field("        ", 148, 8);
  field(type, 156, 1);
  field("ustar\u000000", 257, 8);
  octal(header.reduce((sum, byte) => sum + byte, 0), 148, 7);
  return header;
}

/** Unpacks the archive into the project folder, never replacing a file. With `edits` (Teleport's uncommitted edits), it
 *  replaces checkout files, but only with `apply` and while `room-cli files wait` hasn't let the agent start: the status
 *  still reads `copying` and no go-ahead is marked, under the folder's lock Core takes to mark one (older Cores mark
 *  none). Otherwise the agent may be working, as a lost answer or a resumed copy can land hours later, so the archive
 *  goes to `edits.aside` and only missing `.env` files (`env`) are added; then it returns false (#1970). The `env` files stay
 *  untracked, but a Git checkout refuses commits that add them (#2824). Files land under `prefix` in the folder (#626). */
async function send(client: CloudroomClient, archive: string, target: string, report: (progress: ProjectCopyProgress) => void, env: string[], edits?: { aside: string; apply: boolean }, prefix = ""): Promise<boolean> {
  const remote = `.cache/cloudroom/copy-${randomUUID()}.tgz`;
  try {
    const size = (await stat(archive)).size;
    // Older cores lack raw input (404) and take hex, which doubles the upload.
    const raw = await retry(() => client.runOnVm({ command: "true" }, AbortSignal.timeout(PIECE_TIMEOUT), new Uint8Array()).then(() => true, (error: unknown) => {
      if (error instanceof CloudroomError && error.status === 404) return false;
      throw error;
    }));
    const chunk = raw ? UPLOAD_PART : UPLOAD_PART / 2;
    const started = Date.now();
    const handle = await open(archive);
    try {
      for (let offset = 0; offset < size; offset += chunk) {
        const { buffer, bytesRead } = await handle.read(Buffer.alloc(Math.min(chunk, size - offset)), 0, Math.min(chunk, size - offset), offset);
        // Truncating first lets a resent piece replace itself instead of repeating.
        await retry(() => vm(client, `mkdir -p .cache/cloudroom && truncate -s ${offset} ${remote} && cat >> ${remote}`, buffer.subarray(0, bytesRead), raw));
        const sent = offset + bytesRead;
        report({ phase: "uploading", completed: sent, total: size, secondsLeft: Math.round(((Date.now() - started) / sent) * (size - sent) / 1000) });
      }
    } finally {
      await handle.close();
    }
    const t = quote(target), into = prefix ? quote(`${target}/${prefix}`) : t;
    // Made only where it unpacks, so a copy that only sets edits aside never recreates a folder the agent moved.
    const make = prefix ? `mkdir -p -- ${into} && ` : "";
    const unpack = edits ? [
      edits.apply ? `{ flock -x -w 60 9 && [ "$(cat -- ${quote(`${target}.cloudroom-files`)} 2>/dev/null)" = copying ] && [ ! -e ${quote(`${target}${GAVE_UP}`)} ] && { ${make}tar -xzf ${remote} -C ${into}; exit; }; } 9< ${t}` : "",
      // A folder that ignores itself, so the edits never get committed by accident.
      `a=${t}/${quote(edits.aside)}; mkdir -p -- "$a" && printf '*\\n' > "$a/../.gitignore" && tar -xzf ${remote} -C "$a" || exit 1`,
      env.length ? `${make}tar -xzf ${remote} -C ${into} --skip-old-files -- ${env.map(quote).join(" ")} || exit 1` : "",
      "exit 3",
    ].join("\n") : `${make}tar -xzf ${remote} -C ${into} --skip-old-files`;
    const guard = env.length ? `; { [ $code = 0 ] || [ $code = 3 ]; } && bash -c ${quote(ENV_GUARD)} guard ${t}` : "";
    const { code, stderr } = await client.runOnVm({ command: `mkdir -p -- ${t} && (\n${unpack}\n) </dev/null; code=$?; rm -f ${remote}${guard}; exit $code`, stdin: Buffer.from(env.map((path) => `${prefix}${path}\0`).join("")).toString("hex") });
    if (code === 3 && edits) return false;
    if (code !== 0) throw new Error(Buffer.from(stderr, "hex").toString().trim() || `Cloud command failed (${code})`);
    return true;
  } finally {
    await client.runOnVm({ command: `rm -f ${remote}`, stdin: "" }).catch(() => {});
  }
}
