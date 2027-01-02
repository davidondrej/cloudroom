import { execFile, spawn, type ExecFileException } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { backup, DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { chmod, cp, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import {
  cloudroomCommands,
  cloudroomThreads,
  createEventId,
  createQueuedThreadMessageInTransaction,
  findProjectEnvironmentByHostPath,
  getEnvironment,
  getPreparingEnvironment,
  getProject,
  getProjectSourceByHost,
  getThread,
  listProjectSourcesByHost,
  listProjectSourcesByProjectIds,
  threadPluginMetadata,
  threads,
} from "@cloudroom/db";
import { chatImagePaths, getHostPathComparisonKey, legacyChatFileCopySegments, PERSONAL_PROJECT_ID, THREAD_TELEPORT_LOCAL_OPERATION, threadScope, type PromptInput, type TeleportLocalStep, type Thread, COMPUTER } from "@cloudroom/domain";
import { chatFileCopyPath, readRegularFile } from "@cloudroom/config/chat-file-copies";
import { GIT_NO_FETCH_ENV, gitSafetyArgs, repoConfigSafety } from "@cloudroom/host-workspace";
import { ensureDataTempDir, folderOpenerCommand, tarCommand } from "@cloudroom/process-utils";
import { moveAntigravityConversation } from "@cloudroom/process-utils/antigravity-status";
import type { CreateThreadEnvironmentArgs } from "@cloudroom/server-contract";
import type { AppDeps } from "../../types.js";
import { ApiError } from "../../errors.js";
import { readPrimaryHostIdFromDataDir, resolvePrimaryHostId } from "../hosts/primary-host.js";
import { runLiveHostCommand } from "../hosts/live-command.js";
import {
  cancelProviderEnvironmentCreation,
  markProviderEnvironmentAttached,
  staleWorkspaceMessage,
} from "../environments/environment-engine.js";
import { ENVIRONMENT_HOOK_TIMEOUT_MS } from "../environments/environment-hooks.js";
import { workspaceContextFromPath } from "../environments/workspace-command-target.js";
import { getEnvironmentProvider } from "../plugins/plugin-environment-provider-registry.js";
import { buildEnvironmentProvisionCommand } from "../threads/thread-create-helpers.js";
import { provisionUnmanagedEnvironmentForPath } from "../threads/thread-environment-directory.js";
import { appendThreadEventInTransaction, getLastProviderThreadId } from "../threads/thread-events.js";
import type { ThreadForkPoint } from "../threads/thread-fork-history.js";
import { resolveNewWorktreeOperationContext, worktreeProviderInputs } from "../threads/thread-environment-placement.js";
import { createWorktree } from "../threads/thread-worktree-move.js";
import { ensureProjectCheckoutForThread } from "../projects/project-source-setup.js";
import { resolveStableThreadRequestEnvironment } from "../threads/thread-request-eligibility.js";
import { DEFAULT_ENVIRONMENT_PROVIDER_ID } from "../environments/environment-provider-ids.js";
import { requestQueuedMessageDispatch } from "../threads/queued-message-dispatch.js";
import { settleDanglingBackgroundTasksForStoppedThreadInTransaction } from "../threads/background-task-reconciliation.js";
import { NotificationBuffer } from "../lib/notification-buffer.js";
import { requireHostDataDir, saveChatFileCopyForThread } from "../threads/thread-storage.js";
import { cloudroom } from "./commands.js";
import { byGuest } from "./cloud-threads.js";
import { CloudroomError, RECORD_VALUES, values, type CloudroomClient } from "./client.js";
import { clonePlace, projectRepository, remoteKey, retry, SKIPPED } from "./project-copy.js";
import { sessionNotFound, telemetryErrorCode } from "./protocol.js";
import { SandboxBusyError, sandboxThread } from "./sandboxes.js";
import { scrub } from "./setup-telemetry.js";
import { claudeTranscriptThrough, cloudForkPoint, FORK_HARNESSES, isFiles, localCheckpoint, sourceCode } from "./fork.js";
import { assertTeleportAllowed } from "./teleport.js";
import { binding, localTeleports, teleportProgress, type Binding } from "./store.js";

type Harness = "codex" | "pi" | "uncensored" | "cloudroom-agent" | "claude-code" | "acp-cursor" | "acp-opencode" | "acp-antigravity" | "acp-grok";
const VM_SESSIONS: Record<Harness, string> = {
  codex: "$HOME/.codex/sessions",
  pi: "$HOME/.pi/agent/sessions",
  uncensored: "$HOME/.pi/agent/sessions",
  "cloudroom-agent": "$HOME/.pi/agent/sessions",
  "claude-code": "$HOME/.claude/projects",
  "acp-cursor": "$HOME/.cursor/chats",
  "acp-opencode": "$HOME/.local/share/opencode",
  "acp-antigravity": "$HOME/.gemini/antigravity-cli/conversations",
  "acp-grok": "$HOME/.grok/agent-host/sessions",
};
/** Agents that keep each chat in one SQLite file, and the query that finds its ID there. The Cloud agent may still run,
 *  so SQLite makes the copy. */
const DATABASES: Partial<Record<Harness, { file: (id: string) => string; identity: string }>> = {
  "acp-antigravity": {
    file: (id) => `.gemini/antigravity-cli/conversations/${id}.db`,
    identity: "select 1 from trajectory_meta where cascade_id=? limit 1",
  },
  "acp-grok": {
    file: (id) => `.grok/agent-host/sessions/${id}/session.sqlite`,
    identity: "select 1 from ItemTable where key='agentHost:sessionManifest' and json_extract(value,'$.sessionId')=?",
  },
};
export const TELEPORT_LOCAL_HARNESSES = "Teleport to Local needs a Codex, Pi, Uncensored, Claude Code, Grok Build, opencode, Antigravity, or Cursor cloud parent thread.";
export const teleportsToLocal = (harness: string | null | undefined): harness is Harness => !!harness && Object.hasOwn(VM_SESSIONS, harness);
const CHUNK = 3 * 1024 * 1024;
const PREVIEW_MB = 20;
const DOWNLOAD_MB = 200;
/** What one Teleport, Fork, or copy downloads in all: the Mac holds it at once, and the sandbox reports every size. */
const MAX_DOWNLOAD_MB = 1024;
/** Parsing tiny JSON values (`[{},{},...]`) takes about 30 times their bytes in memory, so a byte limit alone doesn't bound
 *  it: one conversation file holds at most this many values, over all its lines, which caps its parse at about 512 MB of
 *  heap. Tool-heavy Claude chats hold one value per about 30 bytes, so this is about 500 MB of them, where V8 can no longer
 *  hold the file as one string anyway. */
const CONVERSATION_VALUES = 64 * RECORD_VALUES;
/** The bytes left for one operation's downloads, which they share. */
export type Allowance = { mb: number; bytes: number; signal?: AbortSignal };
export const allowance = (mb = MAX_DOWNLOAD_MB): Allowance => ({ mb, bytes: mb * 1024 * 1024 });
const exec = promisify(execFile);
// User-facing wording: Windows says "PC", as in claude-token.ts.
const computer = process.platform === "win32" ? "PC" : COMPUTER;
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
// Cloud files must never land in a .git folder, where Git runs hooks and config commands on the Mac, or in .cloudroom.
// Lowercase and NFC, because macOS treats ".GIT" as ".git". Windows reads ".git::$DATA" as .git itself, most of its
// programs drop trailing dots and spaces, and GIT~1 is .git's usual short name (8.3 names have at most 8 characters),
// so names are cut the same way, like Git's core.protectNTFS (#3544). `inside` catches other short names by real name.
const parts = (path: string) => path.normalize("NFC").toLowerCase().split(/[\\/]/).map((part) => part.replace(/:.*/, "").replace(/[. ]+$/, ""));
const inGit = (path: string) => parts(path).some((part) => part === ".git" || /^git~\d{1,4}$/.test(part));
const inCloudroom = (path: string) => parts(path).some((part) => part === ".cloudroom" || /^cloudr~\d$/.test(part));
/** Packs the NUL-separated paths on stdin in the cloud. Windows can't make symlinks without Developer Mode, so a Windows
 *  host gets copies of what changed links point to, and only dangling links are left out. A folder link would arrive
 *  empty, and a link out of the project would copy cloud files (say, credentials) into it, so either fails the pack with
 *  its path, like any other unreadable file: Teleport stops and the thread stays in Cloud. */
export function packChangesCommand(archive: string, windows = process.platform === "win32"): string {
  if (!windows) return `tar -czf ${archive} --null -T -`;
  const refuse = (why: string) => `printf '%s ${why}. Remove it in the cloud, then try again. The thread stays in Cloud.\\n' "$f" >&2; exit 3`;
  // Windows tar silently replaces these characters with underscores or treats a backslash as a separator.
  const checkName = `case "$f" in *[':*?"<>|\\']*) ${refuse("has a name this Windows PC cannot use")};; esac`;
  const add = `add() { [ -L "$f" ] && [ ! -e "$f" ] && return; if [ -L "$f" ] && [ -d "$f" ]; then ${refuse("is a folder link, which this Windows PC cannot create")}; fi; ${checkName}; case "$(realpath -- "$f")" in "$root"/*) ;; *) ${refuse("points outside the project, so Teleport will not copy it to this Windows PC")};; esac; printf '%s\\0' "$f"; }`;
  // PAX marks non-ASCII paths as UTF-8. Windows tar reads plain GNU headers in the local code page.
  return `( set -o pipefail; root=$(pwd -P); ${add}; { while IFS= read -r -d '' f; do if [ -d "$f" ] && [ ! -L "$f" ]; then find "$f" -name .git -prune -o \\( -type f -o -type l \\) -print0 | { while IFS= read -r -d '' f; do add; done; } || exit; else add; fi; done; } | tar -czhf ${archive} --format=pax --no-recursion --hard-dereference --null -T - )`;
}

export const teleportingToLocal = (threadId: string) => localTeleports.has(threadId);

export async function teleportToLocal(deps: AppDeps, threadId: string): Promise<{ conflicts: number }> {
  if (localTeleports.has(threadId)) throw new ApiError(409, "teleport_in_progress", "Teleport to Local is already running.");
  const startedAt = Date.now();
  const thread = getThread(deps.db, threadId);
  assertTeleportAllowed(thread);
  const provider = thread?.providerId ?? "unknown";
  let stage = "preflight";
  const step = (value?: TeleportLocalStep) => {
    if (value) localTeleports.set(threadId, value);
    else localTeleports.delete(threadId);
    deps.hub.notifyThread(threadId, ["status-changed"]);
  };
  step("stopping");
  let client: CloudroomClient | undefined;
  try {
    const result = await run(deps, threadId, step, (next) => { stage = next; }, (value) => { client = value; });
    const ms = Math.max(0, Date.now() - startedAt);
    deps.logger.info({ threadId, direction: "to_local", provider, ms, conflicts: result.conflicts }, "Teleport to Local completed");
    deps.telemetry.capture({
      name: "teleport",
      properties: { direction: "to_local", provider, outcome: "ok", step: null, code: null, ms, conflicts: result.conflicts, error_message: null },
    });
    return result;
  } catch (caught) {
    const error = (client && await sessionGone(deps, threadId, client, caught)) || caught;
    const ms = Math.max(0, Date.now() - startedAt);
    const code = telemetryErrorCode(error);
    const message = error instanceof Error ? error.message : String(error);
    deps.logger.warn({ threadId, direction: "to_local", provider, step: stage, code, ms, err: error }, "Teleport to Local failed");
    deps.telemetry.capture({
      name: "teleport",
      properties: { direction: "to_local", provider, outcome: "failed", step: stage, code, ms, error_message: scrub(message) },
    });
    throw error;
  } finally {
    // A Teleport that didn't land lets go of Core's freeze at once, instead of after its 5 minutes (#237).
    const frozen = freezes.get(threadId);
    freezes.delete(threadId);
    frozen?.end(getThread(deps.db, threadId)?.executionTarget === "cloud");
    step();
  }
}

/** An older thread's sandbox can come back without its Core session, and so without a conversation to move (#4278).
 *  Its own sandbox starts a new session on the next message (delivery's recoverMissingSession), which can then move.
 *  Core gives the same 404 for a session without a workspace, so only the session itself confirms it's gone. */
async function sessionGone(deps: AppDeps, threadId: string, client: CloudroomClient, error: unknown): Promise<ApiError | null> {
  // Delivery wraps Core's answer to Stop; its cause is Core's own error.
  const saved = binding(deps.db, threadId);
  if (!saved?.sessionId || !sessionNotFound(error instanceof ApiError ? error.cause : error)) return null;
  // A short probe: Teleport still holds the thread, and a stalled answer falls back to the original error, as on main.
  if (!sessionNotFound(await client.session(saved.sessionId, AbortSignal.timeout(3_000)).then(() => null, (e: unknown) => e))) return null;
  const own = sandboxThread(saved.coreUrl) === threadId;
  return new ApiError(409, "teleport_unavailable", `This thread's Cloud session is gone from its sandbox, so there is no Cloud conversation to move. The thread stays in Cloud${own ? ": send it a message to start a new Cloud session, then Teleport again." : "."}`);
}

async function localTransferClient(deps: AppDeps, thread: Thread, sessionId: string, fork = false): Promise<CloudroomClient> {
  const service = cloudroom(deps);
  const code = fork ? "fork_source_unavailable" : "teleport_unavailable";
  // Forks use the source thread's own connection and ownership check.
  const pending = fork ? service.threadClient(thread.id, true, "teleport_local") : service.teleportClient(thread.id, "teleport_local");
  const client = await pending.catch((error: unknown) => {
    if (error instanceof SandboxBusyError) throw new ApiError(409, code, error.message, { retryable: true });
    if (error instanceof CloudroomError && error.code === "transfer_changed") throw new ApiError(409, code, error.message);
    throw error;
  });
  // Login sync can outlast the session, before the sandbox starts tracking the transfer.
  const current = deps.db.select({ session: cloudroomThreads.sessionId, parent: threads.parentThreadId,
    project: threads.projectId, provider: threads.providerId, archived: threads.archivedAt })
    .from(threads).innerJoin(cloudroomThreads, eq(cloudroomThreads.threadId, threads.id))
    .where(and(eq(threads.id, thread.id), eq(threads.executionTarget, "cloud"), isNull(threads.deletedAt))).get();
  if (current?.session !== sessionId || current.parent !== thread.parentThreadId || current.project !== thread.projectId ||
      current.provider !== thread.providerId || current.archived !== thread.archivedAt)
    throw new ApiError(409, code, "The thread changed during transfer.");
  return client;
}

const freezes = new Map<string, NonNullable<Awaited<ReturnType<ReturnType<typeof cloudroom>["freezeForTeleport"]>>>>();

async function run(deps: AppDeps, threadId: string, step: (value: TeleportLocalStep) => void, onStage: (stage: string) => void, onClient: (client: CloudroomClient) => void): Promise<{ conflicts: number }> {
  const thread = getThread(deps.db, threadId);
  const saved = binding(deps.db, threadId);
  const harness = thread?.providerId as Harness | undefined;
  const phase = teleportProgress(deps.db, threadId)?.phase;
  // Name the real blocker instead of the generic refusal (#1974). An unfinished move comes first: the thread may be about
  // to change place, so say nothing about where it is. "This computer" is only its own saved host id, never a fallback guess.
  if (phase && !["complete", "cancelled", "error"].includes(phase))
    throw new ApiError(409, "teleport_unavailable", `A Teleport for this thread is still in progress (${phase}). Try again once it finishes.`);
  if (thread && thread.executionTarget !== "cloud") {
    const hostId = thread.environmentId ? getEnvironment(deps.db, thread.environmentId)?.hostId : undefined;
    throw new ApiError(409, "teleport_unavailable", hostId && hostId === readPrimaryHostIdFromDataDir({ dataDir: deps.config.dataDir }) ? `This thread is already on this ${computer}.` : "This thread is not in Cloud.");
  }
  if (!thread || thread.parentThreadId || thread.archivedAt || thread.deletedAt || !teleportsToLocal(harness))
    throw new ApiError(409, "teleport_unavailable", TELEPORT_LOCAL_HARNESSES);
  const nativeId = getLastProviderThreadId(deps, threadId);
  if (!saved?.sessionId || !nativeId || !/^[A-Za-z0-9_-]+$/.test(nativeId))
    throw new ApiError(409, "teleport_unavailable", "This cloud thread has no saved conversation yet.");
  // The move is saved under this account (#5304). Signed out there is nothing to save: a sandbox thread can't even be
  // reached, and an own Core's has no website row.
  const account = (await cloudroom(deps).sandboxes.account().catch(() => null))?.userId;
  const checkout = await localEnvironment(deps, thread);
  const worktreeRecord = thread.projectId !== PERSONAL_PROJECT_ID
    ? getEnvironmentProvider(DEFAULT_ENVIRONMENT_PROVIDER_ID.gitWorktree) ?? null
    : null;
  const canWorktree = worktreeRecord !== null && (await git(checkout.path, ["rev-parse", "-q", "--verify", "HEAD"])) !== null;
  const client = await localTransferClient(deps, thread, saved.sessionId);
  onClient(client);
  // Other computers' sends wait until this lands (Core's freeze, #237); every message Core queued must be here first.
  onStage("freeze");
  const frozen = await cloudroom(deps).freezeForTeleport(threadId, client, saved.sessionId);
  if (frozen) freezes.set(threadId, frozen);
  await frozen?.check();

  onStage("stop");
  try {
    await cloudroom(deps).control(threadId, "stop");
  } catch (error) {
    const cause = error instanceof ApiError ? error.cause : error;
    if (!(cause instanceof CloudroomError && cause.status === 409 && cause.message.endsWith("process unavailable; history does not restore execution"))) throw error;
    // Closed sessions get the same refusal. Only a crashed agent with no turn left can be rescued.
    const session = await client.session(saved.sessionId);
    if (session.current_request !== null || (session.state !== "process_lost" && session.state !== "failed")) throw error;
  }
  await waitUntilStopped(client, saved.sessionId);
  onStage("download");
  step("downloading");

  const vmPath = (await vm(client, findNative(harness, nativeId))).toString().trim();
  if (DATABASES[harness] && !/^\/tmp\/cloudroom-chat-[A-Za-z0-9_]+\.db$/.test(vmPath)) throw new ApiError(409, "teleport_unavailable", "The cloud conversation could not be copied. The thread stays in Cloud.");
  if (!vmPath) throw new ApiError(409, "teleport_unavailable", "The cloud conversation file was not found. The thread stays in Cloud.");
  const cloud = await client.sessionWorkspace(saved.sessionId);
  const lineage = harness === "codex" ? await codexLineage(client, vmPath) : [];
  const reads = new AbortController();
  const allowed = { ...allowance(), signal: reads.signal };
  const transferId = `teleport_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const place = canWorktree ? null : await clonePlace(checkout.path, await projectRepository(deps, thread.projectId, checkout.path));
  const commits = canWorktree ? null : await localCommits(checkout.path);
  const [session, packedCode, fallbackChanges, parents] = await Promise.all([
    download(client, vmPath, allowed),
    canWorktree ? sourceCode(client, cloud.path, transferId) : Promise.resolve(null),
    canWorktree ? Promise.resolve(null) : cloudChanges(client, cloud.path, commits, thread.createdAt, allowed, place?.repository),
    downloadEach(client, lineage, allowed),
  ]).catch((error: unknown) => {
    reads.abort();
    throw error;
  });
  const bundle = packedCode && !isFiles(packedCode.data) ? packedCode : null;
  const nonGitPlace = !bundle && canWorktree ? await clonePlace(checkout.path, await projectRepository(deps, thread.projectId, checkout.path)) : place;
  const changes = bundle ? null : fallbackChanges ?? await cloudChanges(client, cloud.path, await localCommits(checkout.path), thread.createdAt, allowed, nonGitPlace?.repository);
  onStage("copy");
  step("copying");
  if (harness === "acp-cursor" || harness === "acp-opencode" || DATABASES[harness]) await vm(client, `rm -f ${quote(vmPath)}`).catch(() => {});

  let environment = checkout;
  let worktreePathKey: string | null = null;
  let switched = false;
  const aside = randomUUID();
  let kept: string[] = [];
  try {
    if (bundle) {
      const tempBranch = `cloudroom/${transferId}`;
      const pathKey = `${threadId}-${transferId}`;
      await fetchBundle(checkout.path, `refs/cloudroom/${transferId}:refs/heads/${tempBranch}`, bundle, "teleport_unavailable", deps.config.dataDir);
      try {
        worktreePathKey = pathKey;
        environment = await createTeleportWorktree(deps, thread, checkout, worktreeRecord!, tempBranch, transferId, pathKey);
      } finally {
        await git(checkout.path, ["update-ref", "-d", `refs/heads/${tempBranch}`]);
      }
    } else if (changes) {
      kept = await applyChanges(checkout.path, changes.archive, aside, changes.base, deps.config.dataDir, changes.top ? nonGitPlace?.top : undefined, changes.older);
    }

    // A parent file that differs on the Mac is set aside, unless another Local thread is still using it.
    const inUse = (id: string) => deps.db.select({ id: threads.id }).from(threads)
      .where(and(eq(threads.providerId, "codex"), eq(threads.executionTarget, "local"), isNull(threads.archivedAt), isNull(threads.deletedAt))).all()
      .some((row) => row.id !== threadId && getLastProviderThreadId(deps, row.id) === id);
    for (const [index, path] of lineage.entries()) await installNative("codex", "", path, parents[index]!, environment.path, inUse);
    if (harness === "acp-antigravity") {
      if (deps.db.select({id: threads.id}).from(threads).where(and(eq(threads.providerId, harness), eq(threads.executionTarget, "local"), isNull(threads.archivedAt), isNull(threads.deletedAt))).all()
        .some(row => row.id !== threadId && getLastProviderThreadId(deps, row.id) === nativeId)) throw new Error("This Antigravity conversation is already open in another Local thread.");
      await importAntigravity(nativeId, session, cloud.path, environment.path);
    }
    else if (harness === "acp-opencode") await importOpenCode(deps, threadId, environment, nativeId, session);
    else await installNative(harness, nativeId, vmPath, session, environment.path);
    const local = { branch: await git(environment.path, ["branch", "--show-current"]), head: await git(environment.path, ["rev-parse", "HEAD"]) };
    // Before the save below, which also stops the move when the account changed while the website answered this.
    const hold = await teammateHold(deps, saved);
    // Saved before the switch: a failed save on the website, or an app quit right after, is sent again (#3640, #5304).
    if (account && !await cloudroom(deps).sync.willMoveToLocal(threadId, saved.sessionId, account))
      throw new ApiError(409, "teleport_unavailable", "This computer could not save the move, or the Cloudroom account changed. Try again.");
    // The freeze still holds and nothing new was queued, so nothing sent meanwhile is lost.
    await frozen?.check();
    onStage("switch");
    step("switching");

    const queued = cloudroom(deps).queue(threadId);
    const hub = new NotificationBuffer();
    deps.db.transaction((tx) => {
      // Background tasks still open died with the Cloud agent; the Mac would never close them (#1554).
      settleDanglingBackgroundTasksForStoppedThreadInTransaction(
        { db: tx, hub, logger: deps.logger },
        { threadId },
      );
      for (const message of queued) {
        const guest = byGuest(message.id);
        const held = guest ? TEAMMATE_WROTE : hold;
        createQueuedThreadMessageInTransaction(tx, {
          threadId, guest, content: message.content, model: message.model, reasoningLevel: message.reasoningLevel,
          permissionMode: message.permissionMode, serviceTier: message.serviceTier,
          waitingOn: null, sendAt: null, payload: { kind: "inline" }, systemNotice: null, ...(held ? { failureReason: held } : {}),
        });
      }
      tx.delete(cloudroomCommands).where(eq(cloudroomCommands.threadId, threadId)).run();
      tx.delete(cloudroomThreads).where(eq(cloudroomThreads.threadId, threadId)).run();
      tx.delete(threadPluginMetadata).where(and(eq(threadPluginMetadata.threadId, threadId), inArray(threadPluginMetadata.pluginId, ["cloudroom.teleport", "cloudroom.project-copy"]))).run();
      tx.update(threads).set({ executionTarget: "local", environmentId: environment.id, status: "idle", updatedAt: Date.now() }).where(eq(threads.id, threadId)).run();
      if (worktreePathKey) markProviderEnvironmentAttached(tx, threadId, environment.id);
      // The agent's next turn, a queued one too, starts with this note (#1818).
      appendThreadEventInTransaction(tx, {
        threadId, environmentId: environment.id, type: "system/operation", scope: threadScope(),
        data: { operation: THREAD_TELEPORT_LOCAL_OPERATION, operationId: createEventId(), status: "completed", message: "Moved to Local", metadata: { seed: [handoffNote(cloud, local, kept, aside, Boolean(changes?.top), worktreePathKey ? environment.path : null)] } },
      });
    });
    switched = true;
    hub.flushInto(deps.hub);
  } catch (error) {
    if (!switched && account) await cloudroom(deps).sync.forgetMoveToLocal(threadId, saved.sessionId, account);
    if (worktreePathKey && !switched && getPreparingEnvironment(deps.db, threadId)?.environmentProviderInstanceKey === worktreePathKey)
      await cancelProviderEnvironmentCreation(deps, threadId).catch((cleanup: unknown) =>
        deps.logger.warn({ threadId, error: cleanup }, "Teleport worktree cleanup failed"));
    throw error;
  }
  // Before its Cloud subagents' next report: `kickMovesToLocal` can wait behind another move, or never go out (#5871).
  cloudroom(deps).sandboxes.recheckReach();
  cloudroom(deps).detach(threadId);
  cloudroom(deps).threadStates.set(threadId, null);
  deps.hub.notifyThread(threadId, ["status-changed", "queue-changed"]);
  deps.hub.notifyProject(thread.projectId, ["threads-changed"]);
  requestQueuedMessageDispatch(deps, { kind: "thread-ready", threadId });
  if (account) cloudroom(deps).sync.kickMovesToLocal({ account, threadId, session: saved.sessionId });
  await client.close(saved.sessionId, randomUUID(), frozen?.id).catch((error: unknown) =>
    deps.logger.warn({ threadId, error }, "Cloud session did not close after Teleport to Local"));
  return { conflicts: kept.length };
}

const TEAMMATE_WROTE = "A teammate wrote this in Cloud. It runs on this computer only if you click Send now.";
const TEAMMATE_STEERS = "A teammate could steer this thread in Cloud, so this waits for you. Check it, then click Send now.";
const TEAMMATE_UNCHECKED = "Cloudroom couldn't confirm that no teammate could steer this thread in Cloud, so this waits for you. Check it, then click Send now.";

/** Why a message Cloud queued waits for the user's Send now once the thread is Local (its `failureReason`), or null to
 *  run as before (docs/scopes/organizations.md#multiplayer-threads). A teammate's own (web/lib/org-guests.ts `say`)
 *  always waits. In a thread a teammate may steer, every one waits: its agent has root in its sandbox, so its Core can
 *  make up any queued message or edit, also one that reads as the user's (docs/scopes/security.md). So does each one of a
 *  sandbox the website can't answer for. Asked once Core's freeze holds, when no teammate can queue anything, and fresh,
 *  so a lost signal (`recheckReach`) leaves no older answer. An owner's unlock ends the mark, so it counts as none. A
 *  thread without a sandbox (a VM's) has no teammates. */
async function teammateHold(deps: AppDeps, saved: Binding): Promise<string | null> {
  const sandbox = sandboxThread(saved.coreUrl);
  const reach = sandbox ? await cloudroom(deps).sandboxes.sandboxReach(sandbox, true, false).catch(() => undefined) : null;
  return reach === undefined ? TEAMMATE_UNCHECKED : reach?.guest ? TEAMMATE_STEERS : null;
}

const WORKTREE_SETUP_TIMEOUT_MS = 20 * 60_000;
type PackedBundle = { data: Buffer; origin: string; full?: () => Promise<Buffer> };

/** Fetches `refspec` from a packed Cloud Git bundle into `folder`'s .git without touching its working tree or HEAD.
 *  When `verifyParent` is set, the bundle is unpacked in an isolated bare repo first and rejected unless its sole
 *  parent commit is approved before any object enters `folder`. Returns that verified parent SHA, or undefined. */
export async function fetchBundle(
  folder: string,
  refspec: string,
  code: PackedBundle,
  errorCode: string,
  dataDir: string,
  verifyParent?: { commonDir: string; allow: (parent: string) => Promise<boolean> },
): Promise<string | undefined> {
  const temporary = await mkdtemp(join(ensureDataTempDir(dataDir), "cloudroom-bundle-"));
  let originTimedOut = false;
  try {
    const file = join(temporary, "code.bundle");
    await writeFile(file, code.data);
    const inspect = verifyParent ? join(temporary, "inspect") : null;
    if (inspect && verifyParent) {
      await exec("git", [...gitSafetyArgs(), "init", "-q", "--bare", inspect], { env: { ...process.env, ...GIT_NO_FETCH_ENV }, windowsHide: true });
      const objects = join(verifyParent.commonDir, "objects").replaceAll("\\", "\\\\").replaceAll('"', '\\"');
      await writeFile(join(inspect, "objects", "info", "alternates"), `"${objects}"\n`);
    }
    const sourceRef = refspec.replace(/^\+/, "").split(":")[0]!;
    const bundleEnv = { ...bundleOnlyEnv(), ...GIT_NO_FETCH_ENV, GIT_ALLOW_PROTOCOL: "file" };
    // GIT_ALLOW_PROTOCOL=file: a checkout's `url.*.insteadOf` can't turn the local bundle into a proxy or SSH fetch.
    const fetchInto = async (dir: string, spec: string) =>
      exec("git", [...gitSafetyArgs(), "-C", dir, "fetch", "-q", "--no-tags", file, spec], {
        env: dir === folder ? (await repoConfigSafety(folder, { env: bundleEnv })).env : bundleEnv,
        windowsHide: true,
      });
    const fetch = () => fetchInto(inspect ?? folder, inspect ? sourceRef : refspec);
    await fetch().catch(async () => {
      await repoConfigSafety(folder, { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } })
        .then(({ env }) => exec("git", [...gitSafetyArgs(), "-C", folder, "fetch", "-q", "origin"], { env, timeout: 60_000, windowsHide: true }))
        .catch((error: unknown) => {
          const execError = error as ExecFileException | null;
          originTimedOut = execError?.killed === true && execError.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
        });
      await fetch().catch(async (error: unknown) => {
        const localOrigin = (await git(folder, ["remote", "get-url", "origin"]))?.trim() ?? "";
        const sameRepo = !code.origin || !localOrigin || remoteKey(code.origin) === remoteKey(localOrigin);
        if (!sameRepo) {
          originTimedOut = false;
          throw error;
        }
        if (!code.full) throw error;
        await writeFile(file, await code.full());
        originTimedOut = false;
        await fetch();
      });
      originTimedOut = false;
    });
    if (!inspect || !verifyParent) return undefined;
    const lineage = (await exec("git", [...gitSafetyArgs(), "-C", inspect, "rev-list", "--parents", "-n", "1", "FETCH_HEAD"], {
      env: bundleEnv,
      windowsHide: true,
    })).stdout.trim().split(/\s+/u).filter(Boolean);
    const parent = lineage.length === 2 ? lineage[1] : undefined;
    if (!parent || !(await verifyParent.allow(parent))) {
      throw new ApiError(409, errorCode, "The Cloud subagent's edits are based on an untrusted commit that is not in this repository.");
    }
    await fetchInto(folder, refspec);
    return parent;
  } catch (error) {
    if (error instanceof ApiError && !(originTimedOut && error.body.code === "cloud_file_too_large")) throw error;
    const reason = error instanceof Error && "stderr" in error ? String(error.stderr).trim() : "";
    const timeoutNote = "git fetch origin timed out after 60 seconds. Run git fetch origin in the local repository, then try again.";
    const detail = originTimedOut ? (reason ? `${timeoutNote} (${reason})` : timeoutNote) : (reason || "git fetch failed");
    throw new ApiError(409, errorCode, `The Cloud thread's code could not be copied to this ${computer}: ${detail}`);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

/** Creates a fresh Local worktree from a fetched Cloud bundle branch and unpacks its uncommitted-changes snapshot. */
async function createTeleportWorktree(
  deps: AppDeps,
  thread: Thread,
  checkout: { hostId: string; path: string },
  record: NonNullable<ReturnType<typeof getEnvironmentProvider>>,
  branch: string,
  transferId: string,
  pathKey: string,
) {
  const expectedSha = (await git(checkout.path, ["rev-parse", `refs/heads/${branch}`]))?.trim();
  const inputs = worktreeProviderInputs({ kind: "named", name: branch }, checkout.path, { kind: "default" });
  const baseContext = await resolveNewWorktreeOperationContext(deps, thread, checkout.hostId, inputs, record);
  // An old pre-Cloud worktree (kept 2 days) can still hold this thread's branch; suffix to avoid colliding with it.
  const branchTaken = (await git(checkout.path, ["show-ref", "--verify", "--quiet", `refs/heads/${baseContext.suggestedBranchName}`])) !== null;
  const context = branchTaken ? { ...baseContext, suggestedBranchName: `${baseContext.suggestedBranchName}-${transferId.slice(-4)}` } : baseContext;
  const created = await createWorktree(deps, record, context, pathKey);
  if (!created.path) throw new Error("The new worktree has no path.");
  const actualSha = (await git(created.path, ["rev-parse", "HEAD"]))?.trim();
  if (!expectedSha || actualSha !== expectedSha)
    throw new Error("The new worktree did not check out the Cloud snapshot.");
  // Unpack sourceCode's temporary uncommitted-changes commit back into real uncommitted edits (0 edits => clean tree).
  if ((await git(created.path, ["reset", "-q", "--soft", "HEAD~1"])) === null || (await git(created.path, ["read-tree", "-m", "HEAD"])) === null)
    throw new Error("Could not unpack Cloud changes in the new worktree.");
  if (created.status !== "ready") {
    const attached = await runLiveHostCommand(deps, {
      hostId: checkout.hostId,
      command: buildEnvironmentProvisionCommand({
        environmentId: created.id,
        hostId: checkout.hostId,
        initiator: null,
        path: created.path,
        setupScriptTimeoutMs: ENVIRONMENT_HOOK_TIMEOUT_MS,
        // Hooks come from the trusted default branch, never untrusted Cloud commits.
        hookBaseBranch: created.mergeBaseBranch ?? null,
      }),
      timeoutMs: WORKTREE_SETUP_TIMEOUT_MS,
    });
    if (attached.path !== created.path) throw new Error(staleWorkspaceMessage(attached.path));
  }
  const ready = getEnvironment(deps.db, created.id);
  if (ready?.status !== "ready" || !ready.path) throw new Error(ready?.statusMessage ?? "The worktree setup did not finish.");
  return { ...ready, path: ready.path };
}

/** What the resumed agent can't see for itself after Teleport to Local. */
function handoffNote(cloud: { branch: string | null; head: string | null }, local: { branch: string | null; head: string | null }, kept: string[], aside: string, top = false, worktreePath: string | null = null): PromptInput {
  const at = ({ branch, head }: typeof cloud) => [branch?.trim() && `branch ${branch.trim()}`, head?.trim() && `commit ${head.trim().slice(0, 12)}`].filter(Boolean).join(", ");
  const lines = [
    "[Teleport to Local]",
    worktreePath
      ? `The user moved this thread from Cloud to a new Local worktree on their ${computer} (${worktreePath}).`
      : `The user moved this thread from Cloud to their ${computer}.`,
    "Background jobs, servers, and tools installed in Cloud did not move.",
    !worktreePath && "Cloud deletions were not applied here.",
    // Only Git knows ignored files; a folder without it copies every file changed since the thread started.
    cloud.head && (worktreePath
      ? "Git-ignored files (build output, .env) were not copied from Cloud; local worktree setup files apply."
      : "Git-ignored files (build output, .env) were not copied."),
    at(cloud) && `Cloud: ${at(cloud)}.`,
    at(local) && `Here: ${at(local)}.`,
    ...(worktreePath ? [
      "This worktree holds the Cloud branch, commits, deletions, and uncommitted edits; the primary checkout was not touched.",
    ] : [
      "Cloudroom copied the Cloud changes here as uncommitted edits.",
      top && "This folder is part of a larger repo, so they landed at their paths from the repo's top folder, and file paths below start there.",
      "They may include earlier Cloud commits.",
      "Review them before committing.",
      ...kept.length ? [
        "These files also changed here, so they kept the local version:",
        ...kept.slice(0, 20).map((path) => `- ${path}`),
        ...kept.length > 20 ? [`- and ${kept.length - 20} more`] : [],
        `Their Cloud versions are in .cloudroom/teleport/${aside}/.`,
      ] : [],
    ]),
  ];
  return { type: "text", text: lines.filter(Boolean).join("\n"), mentions: [], visibility: "agent-only" };
}

function requireThisMac(deps: AppDeps, requested: CreateThreadEnvironmentArgs): void {
  const target = requested.type === "reuse" ? getEnvironment(deps.db, requested.environmentId)?.hostId
    : requested.type === "host" ? requested.hostId
    : requested.type === "provider" ? requested.machine && (requested.machine.type === "existing" ? requested.machine.hostId : "new") : undefined;
  if (target !== undefined && target !== resolvePrimaryHostId(deps))
    throw new ApiError(409, "fork_unavailable", `A Cloud thread forks to Local only on this ${computer}. Pick a folder or worktree on this ${computer}.`);
}

export async function prepareLocalFork(deps: AppDeps, source: Thread, request: { sourceSeqEnd?: number; environment: CreateThreadEnvironmentArgs }): Promise<{ fork: ThreadForkPoint; environment: CreateThreadEnvironmentArgs; note: PromptInput }> {
  requireThisMac(deps, request.environment);
  const saved = binding(deps.db, source.id);
  const harness = source.providerId as Harness;
  if (!saved?.sessionId || !saved.nativeId || !/^[A-Za-z0-9_-]+$/.test(saved.nativeId) || !FORK_HARNESSES.includes(harness))
    throw new ApiError(409, "fork_source_unavailable", `Only a started Claude Code or Codex Cloud thread can be forked to this ${computer}.`);
  const point = await cloudForkPoint(deps, source, request.sourceSeqEnd);
  const client = await localTransferClient(deps, source, saved.sessionId, true);
  const vmPath = (await vm(client, findNative(harness, saved.nativeId))).toString().trim();
  if (!vmPath) throw new ApiError(409, "fork_source_unavailable", "The source conversation file was not found in its sandbox.");
  const lineage = harness === "codex" ? await codexLineage(client, vmPath) : [];
  const allowed = allowance();
  const [file, parents] = await Promise.all([download(client, vmPath, allowed), downloadEach(client, lineage, allowed)]);
  const session = point.through ? claudeTranscriptThrough(file, point.through) : file.subarray(0, file.lastIndexOf(10) + 1);
  const checkpoint = point.through ?? localCheckpoint(harness, session, point);
  const nativeId = harness === "claude-code" ? randomUUID() : saved.nativeId;
  const parse = conversationParser();
  const data = harness === "claude-code" ? Buffer.from(session.toString("utf8").split("\n").map((line) => line && JSON.stringify({ ...parse(line), sessionId: nativeId })).join("\n")) : session;
  const folder = await localForkFolder(deps, source);
  const inUse = (id: string) => deps.db.select({ id: threads.id }).from(threads)
    .where(and(eq(threads.providerId, "codex"), eq(threads.executionTarget, "local"), isNull(threads.archivedAt), isNull(threads.deletedAt))).all()
    .some((row) => getLastProviderThreadId(deps, row.id) === id);
  for (const [index, path] of lineage.entries()) await installNative("codex", "", path, parents[index]!, folder, inUse);
  await installNative(harness, nativeId, vmPath, data, folder);
  return {
    fork: { descriptor: { sourceProviderThreadId: nativeId, ...(checkpoint ? { sourceProviderCheckpointId: checkpoint } : {}) }, history: { kind: "thread", sourceThreadId: source.id, endSequence: point.end_sequence } },
    ...(await prepareLocalForkCode(deps, source, folder, request.environment)),
  };
}

export async function prepareLocalForkCode(deps: AppDeps, source: Thread, folder: string | null, requested: CreateThreadEnvironmentArgs): Promise<{ environment: CreateThreadEnvironmentArgs; note: PromptInput }> {
  requireThisMac(deps, requested);
  const saved = binding(deps.db, source.id);
  if (!saved?.sessionId) throw new ApiError(409, "fork_source_unavailable", "The source Cloud thread has not started yet.");
  const client = await localTransferClient(deps, source, saved.sessionId, true);
  const cloud = await client.sessionWorkspace(saved.sessionId);
  const code = await landLocalForkCode(deps, client, source, cloud.path, folder ?? await localForkFolder(deps, source), requested);
  return {
    environment: code.environment,
    note: { type: "text", text: `[Local fork]\nThis conversation was forked from a Cloud thread and now runs on the user's ${computer}. ${code.note}`, mentions: [], visibility: "agent-only" },
  };
}

async function localForkFolder(deps: AppDeps, source: Thread): Promise<string> {
  return (await localEnvironment(deps, source).catch((error: unknown) => {
    throw error instanceof ApiError && error.body.code === "teleport_unavailable"
      ? new ApiError(409, "fork_unavailable", `This project has no folder on this ${computer} and no repository to clone. Add its folder here, or fork to Cloud.`)
      : error;
  })).path;
}

async function landLocalForkCode(deps: AppDeps, client: CloudroomClient, source: Thread, cloudPath: string, folder: string, requested: CreateThreadEnvironmentArgs): Promise<{ environment: CreateThreadEnvironmentArgs; note: string }> {
  const id = randomUUID().replaceAll("-", "").slice(0, 12);
  if (requested.type === "reuse" || requested.type === "host") resolveStableThreadRequestEnvironment(deps, { environment: requested, projectId: source.projectId });
  const inputs = requested.type === "provider" ? requested.inputs as { path?: string; branch?: { kind?: string } | null } | null : null;
  const switching = requested.type === "host"
    ? requested.workspace.type === "unmanaged" && requested.workspace.branch !== undefined
    : requested.type === "provider" && requested.environmentProviderId === DEFAULT_ENVIRONMENT_PROVIDER_ID.projectCheckout && inputs?.branch != null;
  const checkout = requested.type === "provider" && requested.environmentProviderId === DEFAULT_ENVIRONMENT_PROVIDER_ID.projectCheckout && !switching
    ? inputs?.path ?? folder : null;
  const path = requested.type === "reuse" ? getEnvironment(deps.db, requested.environmentId)?.path
    : requested.type === "host" && requested.workspace.type === "unmanaged" && !switching ? requested.workspace.path ?? folder
    : checkout;
  if (path) {
    const place = await clonePlace(path, await projectRepository(deps, source.projectId, path));
    const changes = await cloudChanges(client, cloudPath, await localCommits(path), source.createdAt, undefined, place?.repository);
    const conflicts = (await applyChanges(path, changes.archive, id, changes.base, deps.config.dataDir, changes.top ? place?.top : undefined, changes.older)).length;
    return { environment: requested, note: `Cloudroom copied the files the Cloud thread changed into ${changes.top ? "this repo, at their paths from its top folder" : "this folder"}.${conflicts ? ` ${conflicts} of them also changed here, so the Cloud copies are in .cloudroom/teleport/${id}/.` : ""}` };
  }
  const personal = source.projectId === PERSONAL_PROJECT_ID || (requested.type === "host" && requested.workspace.type === "personal")
    || (requested.type === "provider" && requested.environmentProviderId === DEFAULT_ENVIRONMENT_PROVIDER_ID.personalWorkspace);
  const named = (requested.type === "host" && requested.workspace.type === "managed-worktree" && requested.workspace.baseBranch.kind === "named")
    || (requested.type === "provider" && requested.environmentProviderId === DEFAULT_ENVIRONMENT_PROVIDER_ID.gitWorktree && inputs?.branch?.kind === "named");
  const hostId = resolvePrimaryHostId(deps);
  const code = personal || named || switching || !hostId || (await git(folder, ["rev-parse", "--git-dir"])) === null ? null : await sourceCode(client, cloudPath, id).then((packed) => packed && !isFiles(packed.data) ? packed : null);
  if (!code) return { environment: requested, note: "The Cloud thread's code was not copied here." };
  const branch = `cloudroom/fork-${id}`;
  await fetchBundle(folder, `refs/cloudroom/${id}:refs/heads/${branch}`, code, "fork_code_unavailable", deps.config.dataDir);
  return {
    environment: { type: "provider", environmentProviderId: DEFAULT_ENVIRONMENT_PROVIDER_ID.gitWorktree, machine: { type: "existing", hostId: hostId! }, inputs: worktreeProviderInputs({ kind: "named", name: branch }, undefined, { kind: "default" }) },
    note: `It runs in a new worktree based on branch ${branch}, which holds the Cloud thread's code. The last commit, "Cloudroom fork: uncommitted changes", holds the work the Cloud thread had not committed.`,
  };
}

/** Copies the cloud thread's branch and its commits into the Mac project as a local branch. The agent keeps
 *  working, and uncommitted cloud changes stay in the cloud. The Mac's working tree is never touched. */
export async function copyToMac(deps: AppDeps, threadId: string): Promise<{ branch: string }> {
  const thread = getThread(deps.db, threadId);
  const saved = binding(deps.db, threadId);
  if (!thread || thread.executionTarget !== "cloud" || thread.parentThreadId || thread.deletedAt || !saved?.sessionId)
    throw new ApiError(409, "copy_unavailable", `Copy to ${computer} needs a started cloud thread.`);
  const environment = await localEnvironment(deps, thread);
  if (await git(environment.path, ["rev-parse", "--git-dir"]) === null)
    throw new ApiError(409, "copy_unavailable", `This project's folder on this ${computer} is not a Git repository.`);
  const client = await localTransferClient(deps, thread, saved.sessionId);
  const cloud = await client.sessionWorkspace(saved.sessionId);
  const folder = await mkdtemp(join(ensureDataTempDir(deps.config.dataDir), "cloudroom-copy-"));
  try {
    // First only the commits the remote lacks; the whole branch if this Mac lacks their base.
    for (const full of [false, true]) {
      const name = `.cache/cloudroom/copy-${randomUUID()}.bundle`;
      const packed = (await vm(client, [
        `cd ${quote(cloud.path)} || exit 1`,
        "branch=$(git symbolic-ref --quiet --short HEAD) || { echo 'no-branch'; exit 0; }",
        "mkdir -p ~/.cache/cloudroom",
        `git bundle create -q ~/${name} "refs/heads/$branch"${full ? "" : " --not --remotes"} 2>/dev/null || { echo 'empty'; exit 0; }`,
        `echo "$branch" ~/${name}`,
      ].join("\n"))).toString().trim().split("\n").pop() ?? "";
      if (packed === "no-branch") throw new ApiError(409, "copy_unavailable", "The cloud project is not on a branch.");
      if (packed === "empty") continue;
      const [branch, path] = packed.split(" ");
      if (!branch || !path || !/^[A-Za-z0-9._/-]+$/.test(branch)) throw new Error("The cloud branch could not be packed.");
      const file = join(folder, "branch.bundle");
      try { await writeFile(file, await download(client, path)); }
      finally { await vm(client, `rm -f ${quote(path)}`).catch(() => {}); }
      if (!full && await git(environment.path, ["bundle", "verify", "-q", file]) === null) continue;
      try { await exec("git", [...gitSafetyArgs(), "-C", environment.path, "fetch", "-q", file, `refs/heads/${branch}:refs/heads/${branch}`], { env: (await repoConfigSafety(environment.path, { env: bundleOnlyEnv() })).env, windowsHide: true }); }
      catch (error) {
        const reason = error instanceof Error && "stderr" in error ? String(error.stderr).trim() : "";
        throw new ApiError(409, "copy_unavailable", /checked out|rejected|non-fast-forward/.test(reason)
          ? `Your ${computer}'s ${branch} is checked out or has other commits. Switch branches or rename it, then retry.`
          : `The branch could not be copied: ${reason || "git fetch failed"}`);
      }
      return { branch };
    }
    throw new ApiError(409, "copy_unavailable", "The cloud branch has no commits to copy yet.");
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

/** Save to Downloads: copies a cloud file into ~/Downloads under a free name and shows it, never opens it. */
export async function openOnMac(deps: AppDeps, threadId: string, path: string): Promise<{ path: string }> {
  if (getThread(deps.db, threadId)?.executionTarget !== "cloud")
    throw new ApiError(409, "open_unavailable", "Only cloud threads have cloud files.");
  const data = await download(await cloudroom(deps).threadClient(threadId), path, DOWNLOAD_MB);
  const folder = join(homedir(), "Downloads");
  await mkdir(folder, { recursive: true });
  const name = basename(path);
  const stem = name.slice(0, name.length - extname(name).length);
  let target = join(folder, name);
  for (let copy = 2; existsSync(target); copy++) target = join(folder, `${stem} ${copy}${extname(name)}`);
  await writeFile(target, data, { flag: "wx" });
  if (process.platform === "darwin") await exec("open", ["-R", target]);
  else spawn(folderOpenerCommand(), [folder], { detached: true, stdio: "ignore" }).on("error", () => {}).unref();
  return { path: target };
}

type ImageDeps = Pick<AppDeps, "db" | "hub" | "config" | "providerRegistry">;
/** This Mac's data folder, which keeps a Cloud thread's copies of the files its chat showed. */
function imageDataDir(deps: ImageDeps): string {
  const hostId = resolvePrimaryHostId(deps);
  if (!hostId) throw new ApiError(409, "host_unavailable", "This computer's local host is not ready.");
  return requireHostDataDir(deps, hostId);
}

/** This Mac's copies of a cloud file the chat showed, so it still shows once the sandbox no longer has it: the current
 *  one, then where copies were saved before 2026-11-23 (read only, since agents can write thread storage). */
function savedCloudFiles(dataDir: string, threadId: string, path: string): string[] {
  const copy = chatFileCopyPath(dataDir, threadId, path);
  const legacy = legacyChatFileCopySegments(path);
  if (!copy || !legacy) throw new ApiError(400, "invalid_path", "Cloud file paths must be absolute.");
  return [copy, join(dataDir, "thread-storage", threadId, ...legacy)];
}

/** When a turn ends, its sandbox is still awake: saves the images its messages (oldest first) show, so they still show
 *  after the sandbox is rebuilt from a copy without /tmp (a failover's move home, cold storage). Never wakes the sandbox.
 *  The last message's images go first, so a sandbox lost midway still leaves the ones main always saved. */
export async function saveCloudImages(deps: ImageDeps, threadId: string, texts: string[]): Promise<void> {
  const paths = [...new Set([...texts.slice(-1), ...texts.slice(0, -1)].flatMap(chatImagePaths))].filter((path) => path.startsWith("/"));
  if (!paths.length) return;
  const requireThread = Boolean(getThread(deps.db, threadId));
  const client = await cloudroom(deps).threadClient(threadId, false).catch(() => null);
  if (!client) return;
  const dataDir = imageDataDir(deps);
  let failure: unknown;
  for (const path of paths) {
    const data = await download(client, path, PREVIEW_MB).catch(() => null);
    // Keep going: the other images can still be saved. The first error is still reported.
    if (data) await saveChatFileCopyForThread(deps, { data, dataDir, filePath: path, requireThread, threadId }).catch((error: unknown) => { failure ??= error; });
  }
  if (failure !== undefined) throw failure;
}

export async function cloudFile(deps: AppDeps, threadId: string, path: string, opts?: { ifRange?: string }): Promise<Buffer> {
  if (!isAbsolute(path)) throw new ApiError(400, "invalid_path", "Cloud file paths must be absolute.");
  const requireThread = Boolean(getThread(deps.db, threadId));
  const dataDir = imageDataDir(deps);
  let saved: Buffer | null = null;
  for (const file of savedCloudFiles(dataDir, threadId, path)) {
    saved = await readRegularFile(file, PREVIEW_MB * 1024 * 1024);
    if (saved) break;
  }
  // Follow-up Range requests with a matching strong ETag reuse the validated local copy without re-downloading from the VM.
  if (saved && opts?.ifRange) {
    const tag = `"${createHash("sha256").update(saved).digest("hex")}"`;
    if (opts.ifRange.trim() === tag) return saved;
  }
  try {
    // Only a copy that can be shown spares a sleeping sandbox the wake.
    const data = await download(await cloudroom(deps).threadClient(threadId, saved === null), path, PREVIEW_MB);
    // A copy that can't be saved still leaves the file to show.
    await saveChatFileCopyForThread(deps, { data, dataDir, filePath: path, requireThread, threadId }).catch(() => {});
    return data;
  } catch (error) {
    if (saved) return saved;
    throw error instanceof ApiError ? error : new ApiError(502, "cloud_file_unavailable", `Could not read ${path} from the cloud. ${error instanceof Error ? error.message : ""}`.trim());
  }
}

/** Which absolute paths exist in a thread's sandbox. A sleeping sandbox stays asleep and answers nothing. */
export async function cloudFilesExist(deps: AppDeps, threadId: string, paths: string[]): Promise<Record<string, boolean>> {
  const absolute = paths.filter((path) => isAbsolute(path));
  const client = absolute.length ? await cloudroom(deps).threadClient(threadId, false).catch(() => null) : null;
  if (!client) return {};
  const output = (await vm(client, `printf '\\035'\nfor p in ${absolute.map(quote).join(" ")}; do [ -e "$p" ] && echo 1 || echo 0; done`)).toString();
  const found = output.slice(output.indexOf("\x1d") + 1).trim().split("\n");
  if (!output.includes("\x1d") || found.length !== absolute.length || found.some((line) => line !== "0" && line !== "1")) return {};
  return Object.fromEntries(absolute.map((path, index) => [path, found[index] === "1"]));
}

async function localEnvironment(deps: AppDeps, thread: Thread) {
  const hostId = resolvePrimaryHostId(deps);
  if (!hostId) throw new ApiError(409, "host_unavailable", "This computer's local host is not ready.");
  const teleported = deps.db.select({ input: cloudroomCommands.input }).from(cloudroomCommands)
    .where(and(eq(cloudroomCommands.threadId, thread.id), eq(cloudroomCommands.command, "teleport")))
    .orderBy(desc(cloudroomCommands.createdAt)).get();
  const previous = teleported ? (JSON.parse(teleported.input) as { environmentId?: string }).environmentId : undefined;
  const folders = thread.projectId === PERSONAL_PROJECT_ID ? [await projectlessFolder(deps, hostId)] : listProjectSourcesByProjectIds(deps.db, [thread.projectId])
    .filter((source) => source.path && source.hostId === hostId)
    .sort((a, b) => Number(b.isDefault) - Number(a.isDefault))
    .map((source) => source.path!);
  const left = previous ? getEnvironment(deps.db, previous) : null;
  const candidates = [
    // Not a worktree this thread left (deleted soon) or its old project's folder. The project's own can be a worktree (#5093).
    left && !left.isWorktree && left.projectId === thread.projectId ? left : null,
    ...folders.map((path) => findProjectEnvironmentByHostPath(deps.db, thread.projectId, hostId, path)),
  ];
  const environment = candidates.find((candidate) => candidate && candidate.hostId === hostId && candidate.path && existsSync(candidate.path));
  if (environment?.path) return { ...environment, path: environment.path };
  // A project that is only on GitHub is cloned here first, as for a new Local thread.
  const project = folders.length ? null : getProject(deps.db, thread.projectId);
  if (project) await ensureProjectCheckoutForThread(deps, { project, hostId });
  const folder = project ? getProjectSourceByHost(deps.db, project.id, hostId)?.path : folders.find((path) => existsSync(path));
  if (!folder)
    throw new ApiError(409, "teleport_unavailable", folders.length
      ? "This project's folder is no longer on this computer. Set its new place in the project's settings, then retry."
      : "This project has no folder on this computer and no repository to clone. Choose Add local path in the project's menu, then retry.");
  const created = await provisionUnmanagedEnvironmentForPath(deps, { hostId, path: folder, projectId: thread.projectId });
  if ("failure" in created) throw new ApiError(409, "teleport_unavailable", `${created.failure} The thread stays in Cloud.`);
  return created;
}

// Projectless threads run in the folder holding most of the user's repos, else ~/Developer.
async function projectlessFolder(deps: AppDeps, hostId: string): Promise<string> {
  const counts = new Map<string, number>();
  for (const source of listProjectSourcesByHost(deps.db, hostId))
    if (source.path) counts.set(dirname(source.path), (counts.get(dirname(source.path)) ?? 0) + 1);
  const parent = [...counts].sort((a, b) => b[1] - a[1]).map(([path]) => path).find((path) => path !== homedir() && existsSync(path));
  if (parent) return parent;
  const developer = join(homedir(), "Developer");
  await mkdir(developer, { recursive: true });
  return developer;
}

async function waitUntilStopped(client: CloudroomClient, sessionId: string) {
  for (let attempt = 0; attempt < 120; attempt++) {
    if ((await client.session(sessionId)).current_request === null) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new ApiError(409, "teleport_stop_timeout", "The cloud agent did not stop. The thread stays in Cloud; try again.");
}

export async function vm(client: CloudroomClient, command: string, signal?: AbortSignal): Promise<Buffer> {
  const result = await client.runOnVm({ command, stdin: "" }, signal);
  if (result.code !== 0 || result.truncated)
    throw new Error(Buffer.from(result.stderr, "hex").toString().trim() || `Cloud command failed (${result.code})`);
  return Buffer.from(result.stdout, "hex");
}

export function findNative(harness: Harness, nativeId: string): string {
  const database = DATABASES[harness];
  if (database) {
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(nativeId)) throw new Error("Invalid conversation ID");
    const script = `import os,sqlite3,sys,tempfile
from pathlib import Path
p=Path.home()/sys.argv[2]
if not p.is_file() or p.is_symlink(): sys.exit(1)
src=sqlite3.connect(p.as_uri()+"?mode=ro",uri=True)
src.execute("pragma trusted_schema=off")
if not src.execute(sys.argv[3],(sys.argv[1],)).fetchone(): sys.exit(1)
fd,out=tempfile.mkstemp(prefix="cloudroom-chat-",suffix=".db"); os.close(fd)
dst=sqlite3.connect(out); src.backup(dst); dst.close(); src.close(); print(out)`;
    return `python3 -I -c ${[script, nativeId, database.file(nativeId), database.identity].map(quote).join(" ")}`;
  }
  // OpenCode 2 moved export under `session` (#2686); `--standalone` leaves no background service running. An unreadable
  // version runs OpenCode 1's.
  if (harness === "acp-opencode")
    return `export OPENCODE_DISABLE_AUTOUPDATE=1; v=$(opencode --version 2>/dev/null </dev/null | grep -oE '[0-9]+\\.[0-9]+\\.[0-9]+' | head -1); c=export; [ "\${v%%.*}" -ge 2 ] 2>/dev/null && c="session export --standalone"
mkdir -p ~/.cache/cloudroom && f=~/.cache/cloudroom/opencode-${nativeId}.json && opencode $c ${nativeId} > "$f" </dev/null && echo "$f"`;
  // A Cursor chat is a folder (meta.json plus a SQLite store), so it travels as one archive.
  if (harness === "acp-cursor")
    return `d=$(ls -d "${VM_SESSIONS[harness]}"/*/${nativeId} 2>/dev/null | head -n1); [ -f "$d/meta.json" ] || exit 0
mkdir -p ~/.cache/cloudroom && tar -czf ~/.cache/cloudroom/cursor-${nativeId}.tgz -C "$d" --exclude='*-shm' . && echo ~/.cache/cloudroom/cursor-${nativeId}.tgz`;
  return `find "${VM_SESSIONS[harness]}" -name '*.jsonl' -printf '%T@ %p\\n' 2>/dev/null | sort -rn | cut -d' ' -f2- | while IFS= read -r f; do
  case "$f" in *${nativeId}*) echo "$f"; exit 0;; esac
  head -n1 "$f" | grep -qF '"id":"${nativeId}"' && { echo "$f"; exit 0; }
done; exit 0`;
}

/** A Codex fork stores only its new turns and reads the rest from its parents' files at saved byte offsets.
 *  Returns those parent files on the VM, nearest first, searched like Codex: active sessions, then archived. */
export async function codexLineage(client: CloudroomClient, path: string): Promise<string[]> {
  const script = `import json, os, sys
home, path = os.path.expanduser("~/.codex"), sys.argv[1]
for _ in range(64):
    with open(path, "rb") as f: base = (json.loads(f.readline()).get("payload") or {}).get("history_base")
    if not base: break
    id = base["thread_id"]
    path = next((os.path.join(d, n) for r in ("sessions", "archived_sessions") for d, _, names in os.walk(os.path.join(home, r))
                 for n in names if n.endswith(("-%s.jsonl" % id, "_%s.jsonl" % id))), None)
    if not path: sys.exit("The parent conversation %s of this forked Codex chat is missing." % id)
    print(path)
else: sys.exit("This forked Codex chat has too many parents.")`;
  const parents = (await vm(client, `python3 -I -c ${quote(script)} ${quote(path)}`)).toString().split("\n").filter(Boolean);
  // The script stops at 64, but a replaced Core can answer anything.
  if (parents.length > 64) throw new Error("This forked Codex chat has too many parents.");
  return parents;
}

export async function download(client: CloudroomClient, path: string, limit: number | Allowance = MAX_DOWNLOAD_MB, read?: (command: string) => Promise<Buffer>): Promise<Buffer> {
  const allowed = typeof limit === "number" ? allowance(limit) : limit;
  // Only Teleport retries. Keep Core's five-minute read budget and stop when a sibling fails.
  const signal = allowed.signal;
  const run = read ?? ((command: string) => signal
    ? retry(() => vm(client, command, AbortSignal.any([signal, AbortSignal.timeout(5 * 60_000)])), signal)
    : vm(client, command));
  const reported = (await run(`[ -f ${quote(path)} ] && wc -c < ${quote(path)} || echo -1`)).toString().trim();
  const size = Number(reported);
  if (size < 0) throw new ApiError(404, "cloud_file_missing", `${path} is not a file in the cloud.`);
  if (!reported || !Number.isSafeInteger(size)) throw new Error(`The cloud sent no valid size for ${basename(path)}.`);
  if (size > allowed.bytes) throw new ApiError(413, "cloud_file_too_large", `${basename(path)} is over the ${allowed.mb} MB limit.`);
  allowed.bytes -= size;
  const parts: Buffer[] = [];
  for (let offset = 0; offset < size; offset += CHUNK) {
    const wanted = Math.min(CHUNK, size - offset);
    const part = await run(`tail -c +${offset + 1} ${quote(path)} | head -c ${wanted}`);
    // `head -c` never sends more, so a download keeps at most its reported size, even of a file still growing.
    if (part.length > wanted) throw new Error(`The cloud sent more of ${basename(path)} than was asked for.`);
    if (part.length < wanted) throw new Error(`The cloud sent only part of ${basename(path)}.`);
    parts.push(part);
  }
  return Buffer.concat(parts);
}

/** JSON.parse for one conversation file, whole or line by line with the same parser. */
export function conversationParser() {
  let left = CONVERSATION_VALUES;
  return (text: string) => {
    left -= values(text, left);
    if (left < 0) throw new ApiError(413, "conversation_too_complex", "This conversation is too complex to copy safely, so it stays where it is.");
    return JSON.parse(text);
  };
}

/** One file at a time, so a sandbox can't start many reads at once. */
async function downloadEach(client: CloudroomClient, paths: string[], allowed: Allowance): Promise<Buffer[]> {
  const files: Buffer[] = [];
  for (const path of paths) files.push(await download(client, path, allowed));
  return files;
}

/** Sums the changed files (NUL-separated on stdin) before packing, so changes over the limit fail in a second, not after
 *  a minute of gzip, and say which folders are big (a user's 1.3 GB of changes, 2026-11-26). Prints nothing under it. */
const SIZE_CHECK = `import json, os, sys
limit, sizes = int(sys.argv[1]), {}
def lsize(path):
    try: return os.lstat(path).st_size
    except OSError: return 0
def size(path):
    if os.path.islink(path) or not os.path.isdir(path): return lsize(path)
    total = 0
    for folder, dirs, names in os.walk(path):
        dirs[:] = [name for name in dirs if name != ".git"]
        total += sum(lsize(os.path.join(folder, name)) for name in names)
    return total
for path in filter(None, sys.stdin.buffer.read().split(b"\\0")):
    path = os.fsdecode(path)
    top = path.removeprefix("./").split("/")[0] + ("/" if "/" in path.removeprefix("./") else "")
    sizes[top] = sizes.get(top, 0) + size(path)
if sum(sizes.values()) > limit:
    print(json.dumps({"git": sys.argv[2] == "git", "bytes": sum(sizes.values()), "top": sorted(sizes.items(), key=lambda item: -item[1])[:3]}))`;

const mb = (bytes: number) => bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;

/** `repository`: the cloud repo whose top a Mac subfolder project's paths start at (#626). `top` says the cloud folder is
 *  that repo's top, by Git: its origin is that repo, or it shares history with the Mac's commit. */
export async function cloudChanges(client: CloudroomClient, workspace: string, localCommits: string | null, since: number, allowed: number | Allowance = MAX_DOWNLOAD_MB, repository?: string | null): Promise<{ archive: Buffer; base: string | null; top: boolean; older: boolean }> {
  // `localCommits`: the Mac's HEAD, then its older commits (`localCommits()`), one per line. `older`: the base is one of those.
  const [head, ...older] = (localCommits ?? "").split(/\s+/).filter((sha) => /^[0-9a-f]{40,64}$/.test(sha));
  const id = randomUUID();
  const archive = `.cache/cloudroom/teleport-local-${id}.tgz`;
  const list = `~/.cache/cloudroom/teleport-local-${id}.list`;
  const limit = (typeof allowed === "number" ? allowed : allowed.mb) * 1024 * 1024;
  const skipped = [...SKIPPED, ".cloudroom"].map((name) => `-name ${quote(name)}`).join(" -o ");
  const command = [
    `cd ${quote(workspace)} || exit 1`,
    "mkdir -p ~/.cache/cloudroom",
    "origin=",
    "if git rev-parse --git-dir >/dev/null 2>&1; then",
    "  scan=git",
    // A repo's top folder prints its origin, or `-` without one.
    repository ? `  [ -n "$(git rev-parse --show-prefix 2>/dev/null)" ] || origin=$(git remote get-url origin 2>/dev/null || echo -)` : "",
    "  proven=0; start=$(git reflog --format=%H HEAD 2>/dev/null | tail -n 1); [ -n \"$start\" ] || start=HEAD; base=$start",
    head ? `  git cat-file -e '${head}^{commit}' 2>/dev/null && shared=$(git merge-base HEAD ${head} 2>/dev/null) && { base=$shared; proven=1; }` : "",
    // A Mac HEAD the cloud lacks: the newest older one in the cloud's history is the shared base (#3323). No fetches.
    older.length ? `  [ $proven = 1 ] || for c in ${older.join(" ")}; do GIT_NO_LAZY_FETCH=1 git merge-base --is-ancestor $c HEAD 2>/dev/null && { base=$c; proven=2; break; }; done` : "",
    // When the Mac is behind where Cloud started, diff from Cloud's start so upstream commits aren't copied as fake edits.
    `  diff_base="$base"; [ $proven -gt 0 ] && [ "$start" != "$base" ] && GIT_NO_LAZY_FETCH=1 git merge-base --is-ancestor "$base" "$start" 2>/dev/null && GIT_NO_LAZY_FETCH=1 git merge-base --is-ancestor "$start" HEAD 2>/dev/null && diff_base="$start"`,
    `  { git diff -z --name-only --no-renames --diff-filter=d "$diff_base"; git ls-files -z --others --exclude-standard; } > ${list}`,
    "else",
    "  scan=find",
    `  proven=0; find . \\( ${skipped} \\) -prune -o \\( -type f -o -type l \\) -newermt @${Math.floor(since / 1000) - 600} -print0 > ${list}`,
    "fi",
    // Only an early answer: without Python, the download's own size check still holds.
    `big=$(python3 -I -c ${quote(SIZE_CHECK)} ${limit} "$scan" < ${list} 2>/dev/null) || big=`,
    `if [ -n "$big" ]; then rm -f ${list}; echo "too-large $big"; exit 0; fi`,
    `${packChangesCommand(`~/${archive}`)} < ${list} || { rm -f ~/${archive} ${list}; exit 1; }`,
    `rm -f ${list}`,
    `echo "$proven" "$base" ~/${archive} "$origin"`,
  ].join("\n");
  try {
    const slow = "The cloud file changes took over 4 minutes to pack. The thread stays in Cloud.";
    const created = (await vm(client, `timeout -k 5s 240s bash -c ${quote(command)} || { code=$?; [ $code = 124 ] && echo ${quote(slow)} >&2; exit $code; }`)).toString().trim();
    const last = created.split("\n").pop() ?? "";
    if (last.startsWith("too-large ")) {
      const big = JSON.parse(last.slice(10)) as { git: boolean; bytes: number; top: [string, number][] };
      if (!Number.isFinite(big?.bytes) || !Array.isArray(big.top)) throw new Error("The cloud sent an invalid size report.");
      const advice = big.git ? "Delete them in the cloud or add them to .gitignore" : "Move large files out of the cloud project";
      throw new ApiError(413, "cloud_changes_too_large", `The cloud changed ${mb(big.bytes)} of files, over the ${mb(limit)} limit for copying them here. Biggest: ${big.top.map(([path, bytes]) => `${String(path)} (${mb(Number(bytes))})`).join(", ")}. ${advice}, then try again. Nothing was moved.`);
    }
    const [proven, base, path, origin] = last.split(" ");
    if (!path) throw new Error("The cloud file changes could not be packed. The thread stays in Cloud.");
    const shared = proven === "1" || proven === "2";
    const top = Boolean(repository && origin && (shared || remoteKey(origin) === remoteKey(repository)));
    return { archive: await download(client, path, allowed), base: shared && base && /^[0-9a-f]{40,64}$/.test(base) ? base : null, top, older: proven === "2" };
  } finally {
    await vm(client, `rm -f ~/${archive} ${list}`).catch(() => {});
  }
}

const copying = new Map<string, Promise<unknown>>();

/** One Teleport or Fork copy per project at a time, so another copy can't add a link between a check and a write.
 *  Returns the files that kept the Mac's version, whose cloud copies went to `.cloudroom/teleport/<id>/` in `folder`.
 *  `top`: the repo's top when the cloud's paths start there and `folder` is a subfolder of it (#626). Files then land on
 *  their real paths, in other folders of the repo too, behind the same dirty-file check. */
export async function applyChanges(folder: string, archive: Buffer, id: string, base: string | null, dataDir: string, top = folder, older = false): Promise<string[]> {
  const real = await realpath(top), own = top === folder ? real : await realpath(folder);
  const key = getHostPathComparisonKey(real) ?? real;
  const run = (copying.get(key) ?? Promise.resolve()).catch(() => {}).then(() => copyChanges(top, real, archive, join(folder, ".cloudroom", "teleport", id), own, base, dataDir, older));
  const done = run.catch(() => {});
  copying.set(key, done);
  try {
    return await run;
  } finally {
    if (copying.get(key) === done) copying.delete(key);
  }
}

/** `own`: the project folder's real path, which holds the set-aside copies (`aside`); `real`: the folder files land in.
 *  `older`: `base` is an older Mac commit, so only plainly tracked regular files replace in place; others (a submodule too) are set aside. */
async function copyChanges(root: string, real: string, archive: Buffer, aside: string, own: string, base: string | null, dataDir: string, older = false): Promise<string[]> {
  if (!(await inside(own, join(aside, "file"))))
    throw new ApiError(409, "teleport_unavailable", "This project's .cloudroom folder points outside the project. The thread stays in Cloud.");
  const folder = await mkdtemp(join(ensureDataTempDir(dataDir), "cloudroom-teleport-local-"));
  try {
    const file = join(folder, "changes.tgz");
    const staged = join(folder, "files");
    await writeFile(file, archive);
    await mkdir(staged);
    await exec(tarCommand(), ["-xzf", file, "-C", staged], { windowsHide: true });
    const listed = (await exec(tarCommand(), ["-tzf", file], { maxBuffer: 64 * 1024 * 1024, windowsHide: true })).stdout;
    const allowed = (path: string) => path && !path.endsWith("/") && !isAbsolute(path) && !path.split("/").includes("..")
      && !inGit(path) && !inCloudroom(path);
    let paths = listed.split(process.platform === "win32" ? /\r?\n/ : "\n")
      .map((path) => path.split("/").filter((part) => part !== ".").join("/")).filter(allowed);
    // macOS tar can list AppleDouble metadata but merge it into the paired file during extraction.
    if (process.platform === "darwin" && listed.includes("._")) {
      const absorbed = new Set<string>();
      for (const path of paths) {
        const name = basename(path);
        if (!name.startsWith("._")) continue;
        const sibling = name.slice(2);
        if (!sibling || sibling === "..") continue;
        try {
          await lstat(join(staged, path));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          const paired = await lstat(join(staged, dirname(path), sibling)).catch(() => null);
          if (paired?.isFile() || paired?.isDirectory()) absorbed.add(path);
        }
      }
      paths = paths.filter((path) => !absorbed.has(path));
    }
    // tar can print escapes, Windows code page bytes or '?' for unrepresentable characters. Read the actual names, but still refuse
    // two archive entries that collapsed into one file during extraction on a case-insensitive disk.
    if (listed.includes("\\") || (process.platform === "win32" && /[\P{ASCII}?]/u.test(listed))) {
      const files = (await readdir(staged, { recursive: true, withFileTypes: true }))
        .filter((entry) => !entry.isDirectory())
        .map((entry) => relative(staged, join(entry.parentPath, entry.name)).split(sep).join("/")).filter(allowed);
      if (files.length !== paths.length)
        throw new ApiError(409, "teleport_unavailable", "The extracted file count changed. Check whether two cloud files are the same file on this computer. The thread stays in Cloud.");
      paths = files;
    }
    const top = (await git(root, ["rev-parse", "--show-toplevel"]))?.trim();
    const dirty = base && top && (await realpath(top).catch(() => null)) === real ? await dirtyPaths(root, base) : null;
    // `H`: tracked with no assume-unchanged or skip-worktree flag, which would hide edits from `git status`.
    const tracked = older && dirty ? new Set((await git(root, ["ls-files", "-v", "-z"]))?.split("\0").filter((entry) => entry.startsWith("H ")).map((entry) => entry.slice(2))) : null;
    const keys = await Promise.all(paths.map((path) => landsAt(root, path)));
    const dirtyKeys = dirty && new Set(await Promise.all([...dirty].map((path) => landsAt(root, path))));
    const first = new Map<string, string>();
    for (const [index, key] of keys.entries()) {
      const other = first.get(key);
      if (other !== undefined)
        throw new ApiError(409, "teleport_unavailable", `The cloud files ${other} and ${paths[index]} are the same file on this ${process.platform === "win32" ? "PC" : COMPUTER}. Rename one in the cloud, then try again. The thread stays in Cloud.`);
      first.set(key, paths[index]!);
    }
    const kept: string[] = [];
    for (const [index, path] of paths.entries()) {
      const incoming = join(staged, path);
      let target = join(root, path);
      const existing = await lstat(target).catch(() => null);
      if (existing && (await same(incoming, target))) continue;
      const replace = !existing || (dirtyKeys !== null && !dirtyKeys.has(keys[index]!) && !existing.isSymbolicLink() && (!tracked || (tracked.has(path) && existing.isFile())));
      if (!replace || !(await inside(real, target))) {
        target = join(aside, path);
        kept.push(path);
        if (!(await inside(own, target)))
          throw new ApiError(409, "teleport_unavailable", `The cloud file ${path} would land outside this project. The thread stays in Cloud.`);
      }
      await cp(incoming, target, { force: true, verbatimSymlinks: true });
    }
    return kept;
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

async function landsAt(root: string, path: string): Promise<string> {
  let folder = join(root, path);
  const rest: string[] = [];
  while (!(await lstat(folder).catch(() => null)) && dirname(folder) !== folder) {
    rest.unshift(basename(folder));
    folder = dirname(folder);
  }
  const real = join(await realpath(folder).catch(() => folder), ...rest);
  return getHostPathComparisonKey(real) ?? real;
}

async function inside(root: string, path: string): Promise<boolean> {
  // A file already there counts by its real name: on Windows, any short name of a worktree's .git file is .git (#3544).
  // A link counts by its folder, since `cp` replaces the link, not what it points to.
  let folder = (await lstat(path).catch(() => null))?.isSymbolicLink() === false ? path : dirname(path);
  while (!(await lstat(folder).catch(() => null))) folder = dirname(folder);
  const real = await realpath(folder).catch(() => null);
  const prefix = root.endsWith(sep) ? root : root + sep;
  // A symlink from an earlier teleport could still point into .git.
  return !!real && (real === root || real.startsWith(prefix)) && !inGit(real.slice(root.length));
}

async function dirtyPaths(root: string, base: string): Promise<Set<string> | null> {
  const [status, committed] = await Promise.all([
    git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=dirty"]),
    git(root, ["diff", "-z", "--name-only", "--no-renames", "--ignore-submodules=dirty", base, "HEAD"]),
  ]);
  if (status === null || committed === null) return null;
  const dirty = new Set(committed.split("\0").filter(Boolean));
  const entries = status.split("\0");
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!;
    if (entry.length < 4) continue;
    dirty.add(entry.slice(3));
    if (entry[0] === "R" || entry[0] === "C") index++;
  }
  return dirty;
}

async function same(a: string, b: string): Promise<boolean> {
  return Promise.all([readFile(a), readFile(b)]).then(([left, right]) => left.equals(right), () => false);
}

/** Env for fetching a local bundle file: no other transport, so repo config can't redirect it. */
const bundleOnlyEnv = () => ({ ...process.env, GIT_ALLOW_PROTOCOL: "file" });

/** HEAD and up to 30 parents, for `cloudChanges` to find shared history. Stops at a merge, which it includes: past it,
 *  a newer shared commit could hide on the merge's other side. */
export async function localCommits(cwd: string): Promise<string | null> {
  const chain: string[] = [];
  for (const [sha, ...parents] of ((await git(cwd, ["rev-list", "--first-parent", "--parents", "--max-count=31", "HEAD"])) ?? "").split("\n").map((line) => line.split(" "))) {
    if (sha) chain.push(sha);
    if (parents.length !== 1) break;
  }
  return chain.join("\n") || null;
}

/** Stdout, or null when Git fails. Runs no program the checkout's own config names, and never lazy-fetches. */
export async function git(cwd: string, args: string[]): Promise<string | null> {
  return repoConfigSafety(cwd, { env: { ...process.env, ...GIT_NO_FETCH_ENV } })
    .then(({ env }) => exec("git", [...gitSafetyArgs(), "-C", cwd, ...args], { env, maxBuffer: 64 * 1024 * 1024, windowsHide: true }))
    .then((result) => result.stdout, () => null);
}

/** `lineage`: a Codex fork's parent file (see `codexLineage`), kept byte-for-byte. A Mac copy that already holds
 *  those bytes stays, since its own forks may read further; any other copy is set aside unless it is in use. */
async function installNative(harness: Harness, nativeId: string, vmPath: string, bytes: Buffer, cwd: string, lineage?: (id: string) => boolean) {
  if (harness === "acp-cursor") return installCursor(nativeId, bytes, cwd);
  if (harness === "acp-grok") return installGrok(nativeId, bytes, cwd);
  const end = bytes.indexOf(10);
  if (end < 0) throw new Error("The cloud conversation file is empty.");
  let data = bytes;
  if (lineage) nativeId = /^rollout-.{19}-(.+)\.jsonl$/.exec(basename(vmPath))?.[1] ?? "";
  else if (harness !== "claude-code") {
    const header = conversationParser()(bytes.subarray(0, end).toString("utf8"));
    if (harness === "codex" && header.type === "session_meta") {
      const { cwd: source, runtime_workspace_roots: roots } = header.payload;
      header.payload.cwd = cwd;
      // Codex refuses to resume with another platform's roots: the old cwd maps here, other foreign roots go.
      if (typeof source === "string" && Array.isArray(roots) && source.startsWith("/") !== cwd.startsWith("/")) {
        const key = (path: string) => (path.startsWith("/") ? path : path.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase());
        const mapped = [...new Set(roots.filter((root) => typeof root === "string" && (key(root) === key(source) || root.startsWith("/") === cwd.startsWith("/")))
          .map((root: string) => (key(root) === key(source) ? cwd : root)))];
        header.payload.runtime_workspace_roots = mapped.length || !roots.length ? mapped : [cwd]; // [] would mean "no workspace"
      }
    }
    if ((harness === "pi" || harness === "uncensored" || harness === "cloudroom-agent") && header.type === "session") header.cwd = cwd;
    data = Buffer.concat([Buffer.from(JSON.stringify(header)), bytes.subarray(end)]);
  }
  if (!nativeId) throw new Error("The cloud conversation file has an unexpected name.");
  const target = await nativeTarget(harness, nativeId, basename(vmPath), cwd);
  if (lineage && existsSync(target)) {
    if ((await readFile(target)).subarray(0, data.length).equals(data)) return;
    if (lineage(nativeId.split("_")[0]!))
      throw new ApiError(409, "teleport_unavailable", "This forked chat's parent conversation is open in another Local thread with different history. The thread stays in Cloud.");
  }
  await mkdir(dirname(target), { recursive: true });
  if (existsSync(target)) await rename(target, `${target}.before-teleport-${Date.now()}`);
  const temporary = `${target}.${randomUUID()}.tmp`;
  await writeFile(temporary, data, { mode: 0o600 });
  await rename(temporary, target);
}

/** SQLite's backup includes the WAL. Preserve an existing Local copy and refuse to replace a diverged conversation. */
async function importAntigravity(id: string, bytes: Buffer, from: string, to: string) {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id))
    throw new Error("Invalid Antigravity conversation ID");
  const folder = join(homedir(), ".gemini", "antigravity-cli", "conversations");
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const target = join(folder, id + ".db"),
    staged = join(folder, "." + randomUUID() + ".db");
  await writeFile(staged, bytes, { mode: 0o600, flag: "wx" });
  try {
    try {
      moveAntigravityConversation(staged, id, from, to);
    } catch {} // Commands then still run in the Cloud folder (#2453), as before.
    const incoming = new DatabaseSync(staged, { readOnly: true });
    try {
      incoming.exec("PRAGMA trusted_schema=OFF");
      if (!incoming.prepare("SELECT 1 FROM trajectory_meta WHERE cascade_id=? LIMIT 1").get(id))
        throw new Error("Antigravity conversation identity mismatch");
      if (existsSync(target)) {
        if (!(await lstat(target)).isFile())
          throw new Error("Antigravity conversation is not a regular file");
        incoming.prepare("ATTACH DATABASE ? AS previous").run(target);
        if (
          !incoming
            .prepare("SELECT 1 FROM previous.trajectory_meta WHERE cascade_id=? LIMIT 1")
            .get(id) ||
          incoming
            .prepare("SELECT * FROM previous.steps EXCEPT SELECT * FROM main.steps LIMIT 1")
            .get()
        )
          throw new Error(
            "This Local Antigravity conversation changed. The thread stays in Cloud.",
          );
        const previous = target + ".before-teleport-" + randomUUID();
        await writeFile(previous, "", { flag: "wx", mode: 0o600 });
        await backup(incoming, previous, { source: "previous" });
        incoming.exec("DETACH DATABASE previous");
        await chmod(target, 0o600);
        await backup(incoming, target);
      } else {
        await link(staged, target);
      }
    } finally {
      incoming.close();
    }
  } finally {
    await Promise.all(["", "-wal", "-shm"].map((suffix) => rm(staged + suffix, { force: true })));
  }
}

async function importOpenCode(deps: AppDeps, threadId: string, environment: { id: string; hostId: string; path: string }, nativeId: string, data: Buffer) {
  conversationParser()(data.toString("utf8"));
  const folder = await mkdtemp(join(ensureDataTempDir(deps.config.dataDir), "cloudroom-teleport-local-"));
  try {
    const file = join(folder, `${nativeId}.json`);
    await writeFile(file, data, { mode: 0o600 });
    await runLiveHostCommand(deps, {
      hostId: environment.hostId,
      timeoutMs: 120_000,
      command: {
        type: "thread.teleport",
        action: "import",
        transferId: randomUUID(),
        threadId,
        environmentId: environment.id,
        workspaceContext: workspaceContextFromPath({ path: environment.path }),
        sessions: [{ threadId, nativeId, harness: "opencode" }],
        file,
      },
    });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

/** Cloud archives are untrusted: a symlink or hard link in one would let a later write land outside the folder. */
async function assertPlainTree(folder: string): Promise<void> {
  for (const entry of await readdir(folder, { recursive: true, withFileTypes: true })) {
    const info = await lstat(join(entry.parentPath, entry.name));
    if (!info.isDirectory() && !(info.isFile() && info.nlink === 1))
      throw new ApiError(409, "teleport_unavailable", "The cloud chat contains a link, so it was not copied. The thread stays in Cloud.");
  }
}

// Local Cursor keeps each chat in ~/.cursor/acp-sessions/<id>/, the folder the host's Teleport capture reads.
async function installCursor(nativeId: string, archive: Buffer, cwd: string) {
  const target = join(homedir(), ".cursor", "acp-sessions", nativeId);
  const staged = `${target}.${randomUUID()}.tmp`;
  await mkdir(staged, { recursive: true, mode: 0o700 });
  try {
    await writeFile(`${staged}.tgz`, archive, { mode: 0o600 });
    await exec(tarCommand(), ["-xzf", `${staged}.tgz`, "-C", staged], { windowsHide: true });
    await assertPlainTree(staged);
    const meta = join(staged, "meta.json");
    await writeFile(meta, JSON.stringify({ ...conversationParser()(await readFile(meta, "utf8")), cwd }));
    if (existsSync(target)) await rename(target, `${target}.before-teleport-${Date.now()}`);
    await rename(staged, target);
  } finally {
    await rm(`${staged}.tgz`, { force: true });
    await rm(staged, { recursive: true, force: true });
  }
}

/** Grok opens a session through its meta.json, which the database repeats. Commands run in `workspacePaths`. */
async function installGrok(id: string, bytes: Buffer, cwd: string) {
  const target = join(process.env.GROK_HOME || join(homedir(), ".grok"), "agent-host", "sessions", id);
  const staged = `${target}.${randomUUID()}.tmp`;
  await mkdir(staged, { recursive: true, mode: 0o700 });
  try {
    await writeFile(join(staged, "session.sqlite"), bytes, { mode: 0o600 });
    const db = new DatabaseSync(join(staged, "session.sqlite"));
    try {
      db.exec("PRAGMA trusted_schema=OFF");
      const saved = (key: string) =>
        conversationParser()(String(db.prepare("SELECT value FROM ItemTable WHERE key=?").get(`agentHost:${key}`)?.value ?? "{}"));
      const manifest = saved("sessionManifest");
      if (manifest.sessionId !== id) throw new Error("Grok Build conversation identity mismatch");
      const meta = { schemaVersion: 1, isArchived: false, updatedAtMs: manifest.createdAtMs, ...manifest, ...saved("listingProjection"), workspacePaths: [cwd] };
      await writeFile(join(staged, "meta.json"), JSON.stringify(meta), { mode: 0o600 });
    } finally {
      db.close();
    }
    if (existsSync(target)) await rename(target, `${target}.before-teleport-${Date.now()}`);
    await rename(staged, target);
  } finally {
    await rm(staged, { recursive: true, force: true });
  }
}

async function nativeTarget(harness: Harness, nativeId: string, name: string, cwd: string): Promise<string> {
  if (harness === "pi" || harness === "uncensored" || harness === "cloudroom-agent")
    return join(
      process.env.ROOM_PI_BRIDGE_SESSION_DIR?.trim() ||
        process.env.BB_PI_BRIDGE_SESSION_DIR?.trim() ||
        join(homedir(), ".gui-cloudroom", "pi-bridge-sessions"),
      `${nativeId}.jsonl`,
    );
  if (harness === "claude-code")
    return join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"), `${nativeId}.jsonl`);
  const sessions = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "sessions");
  const existing = (await readdir(sessions, { recursive: true }).catch(() => [] as string[])).find((file) => file.endsWith(`-${nativeId}.jsonl`));
  if (existing) return join(sessions, existing);
  const date = /^rollout-(\d{4})-(\d{2})-(\d{2})T/.exec(name);
  return join(sessions, ...(date ? date.slice(1) : ["teleport"]), name);
}
