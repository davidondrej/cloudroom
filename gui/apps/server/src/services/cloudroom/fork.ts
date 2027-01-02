import { CLOUD_NATIVE_FORK_PROVIDERS as FORK_HARNESSES, COMPUTER, ENV_GUARD, findLocalPathProjectSourceForHost, PERSONAL_PROJECT_ID, stripGitUrlCredentials, type GitBranchSelection, type PromptInput } from "@cloudroom/domain";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { lstat, readFile, realpath, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve as resolvePath } from "node:path";
import { promisify } from "node:util";
import { and, asc, eq, gt, isNull, sql } from "drizzle-orm";
import { events, findLastCompletedRootStoredTurn, findLastRootStoredTurnStarted, getEnvironment, getThread, listProjectSourcesByProjectIds, listStoredTurnCompletedRowsByTurnIds, type DbConnection, type EnvironmentRow } from "@cloudroom/db";
import type { Thread, ThreadCreateOrigin } from "@cloudroom/domain";
import { GIT_NO_FETCH_ENV, gitSafetyArgs, repoConfigSafety } from "@cloudroom/host-workspace";
import { restoreParkedWorktree } from "../environments/environment-engine.js";
import { gitShell, msysPathToWindows } from "@cloudroom/process-utils";
import { z } from "zod";
import type { CreateThreadEnvironmentArgs } from "@cloudroom/server-contract";
import type { AppDeps } from "../../types.js";
import { ApiError } from "../../errors.js";
import { checkTurnForkCutoff, messageForkPoint, nativeForkPoint, resolveThreadForkPoint } from "../threads/thread-fork-history.js";
import { rehydrateThreadJournalToSqlite, withReadOnlyJournalEvents } from "../threads/history-timeline.js";
import { getLastExecutionOptions } from "../threads/thread-events.js";
import { runLiveHostCommand } from "../hosts/live-command.js";
import { resolvePrimaryHostId } from "../hosts/primary-host.js";
import { DEFAULT_ENVIRONMENT_PROVIDER_ID } from "../environments/environment-provider-ids.js";
import {
  worktreeProviderInputs,
  worktreeSourcePath,
} from "../threads/thread-environment-placement.js";
import { workspaceContextFromPath } from "../environments/workspace-command-target.js";
import { CloudroomError, UPLOAD_PART, type CloudroomClient, type Harness, type TeleportManifest } from "./client.js";
import { cloudroom } from "./commands.js";
import { homeFolder, OWN_FILES, PACK_TIMEOUT, PIECE_TIMEOUT, retry, SKIPPED } from "./project-copy.js";
import { staleSandboxAddress } from "./protocol.js";
import type { CloudRuntime } from "./runtime.js";
import { sandboxThread } from "./sandboxes.js";
import { binding, isDead } from "./store.js";
import { allowance, codexLineage, conversationParser, download, findNative, git, vm } from "./teleport-local.js";

/** A Cloud fork: a new Cloud thread, in its own sandbox, that continues another Cloud thread's conversation
 *  from a chosen turn, with that thread's code (docs/scopes/sandboxes.md). Saved in the fork's first message. */
export const cloudForkSchema = z.object({
  source_thread_id: z.string(),
  end_sequence: z.number(),
  through: z.string().min(1).optional(),
  before: z.string().optional(),
  last_turn_id: z.string().optional(),
  transfer: z.string().optional(),
  local: z.object({ native_id: z.string(), checkpoint: z.string().optional() }).optional(),
});
export type CloudFork = z.infer<typeof cloudForkSchema>;
/** A thread's code: a Git bundle, or a .tgz of its files when its folder has no Git history, plus its `origin` URL.
 *  `ref` names the bundle's ref (`refs/cloudroom/<ref>`). `full` packs a complete bundle, for a folder without the
 *  commits a thin bundle leaves out. */
type Code = { data: Buffer; origin: string; ref: string; full?: () => Promise<Buffer>; local?: { repo: string; commit: string } };
export const isFiles = (data: Buffer) => data[0] === 0x1f && data[1] === 0x8b;
/** Reads the commit SHA for `refs/cloudroom/<ref>` from a Git bundle header, or undefined. */
function bundleHead(data: Buffer, ref: string): string | undefined {
  const lf = data.indexOf("\n\n"), crlf = data.indexOf("\r\n\r\n");
  const end = lf > 0 && crlf > 0 ? Math.min(lf, crlf) : lf > 0 ? lf : crlf;
  if (end <= 0) return undefined;
  const suffix = ` refs/cloudroom/${ref}`;
  for (const line of data.subarray(0, end).toString("utf8").split(/\r?\n/u)) {
    if (!line.endsWith(suffix)) continue;
    const sha = line.slice(0, -suffix.length);
    if (/^[0-9a-f]{40,64}$/u.test(sha)) return sha;
  }
  return undefined;
}
/** Untracked dependencies and caches a Git source leaves out, so a repo without a .gitignore fits the copy (#604). */
export const UNPACKED = ["node_modules", ".venv", "venv", "__pycache__", ".next", ".turbo", ".pnpm-store", ".cache", "target"];
const skippedNames = () => [...SKIPPED, ".cloudroom"].map((name) => `-name ${quote(name)}`).join(" -o ");
/** `applyForkCode`'s exit code when the folder lacks history the bundle needs. */
const MISSING_HISTORY = 3;
/** Before unpacking a source's files: removes symlinks on the way to an archive file, so tar never writes through them.
 *  A folder with no Git repository also loses the files the archive lacks, and folders it holds as files. Exact names,
 *  so any file name works. Skipped names (dependencies, build output, `.cloudroom`) stay. An empty archive removes nothing.
 *  A subfolder with its own `.git` stays whole: no copy ever brings one, so the agent made it here, like a clone (#588).
 *  An archive file inside one, or in place of a folder holding one at any depth, fails the copy before anything changes. */
const PRUNE = `import os,shutil,sys,tarfile
root,skip=sys.argv[1],set(sys.argv[3:])
repo=lambda p:os.path.lexists(os.path.join(p,".git"))
with tarfile.open(sys.argv[2]) as t: names={os.path.normpath(m.name) for m in t if not m.isdir()}
if not names: sys.exit()
repos=[]
for d,dirs,_ in os.walk(root):
    dirs[:]=[x for x in dirs if x not in skip and not os.path.islink(os.path.join(d,x))]
    for x in [x for x in dirs if repo(os.path.join(d,x))]: repos.append(os.path.relpath(os.path.join(d,x),root)); dirs.remove(x)
def refuse(n,r): sys.exit(f"{r} is a Git repository made in this sandbox, and the source's file {n} would overwrite it, so nothing was changed")
for n in names:
    for r in repos:
        if n.startswith(r+os.sep): refuse(n,r)
    p=os.path.join(root,n)
    if os.path.isdir(p) and not os.path.islink(p):
        for d,ds,fs in os.walk(p):
            if ".git" in ds+fs: refuse(n,os.path.relpath(d,root))
for n in names:
    parts=n.split(os.sep)
    for i in range(1,len(parts)):
        p=os.path.join(root,*parts[:i])
        if os.path.islink(p): os.remove(p)
if os.path.lexists(os.path.join(root,".git")): sys.exit()
for d,dirs,files in os.walk(root):
    links=[x for x in dirs if os.path.islink(os.path.join(d,x))]
    dirs[:]=[x for x in dirs if x not in skip and x not in links and not repo(os.path.join(d,x))]
    for f in files+links:
        p=os.path.join(d,f)
        if f not in skip and os.path.relpath(p,root) not in names: os.remove(p)
for n in names:
    p=os.path.join(root,n)
    if os.path.isdir(p) and not os.path.islink(p): shutil.rmtree(p)
`;

export { FORK_HARNESSES };
export const FORK_HINT = "[Cloud fork]\nThis conversation was forked from another thread and now runs in its own new sandbox. Cloudroom is copying that thread's code (its commits and uncommitted changes, without dependencies or gitignored files; allowed `.env` files may come from the user's computer or the source; nested Git repos arrive empty or without history) into this folder. Run `room-cli files wait` before you read or change files; it returns once the code lands. Never recreate missing files.";
// Core takes teleport uploads in 1 MB parts.
const PART = 1024 * 1024;
export const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const exec = promisify(execFile);

export function cloudForkOf(input: string | undefined): CloudFork | null {
  const fork = input ? (JSON.parse(input) as { fork?: unknown }).fork : undefined;
  return fork ? cloudForkSchema.parse(fork) : null;
}

/** A child's parent (`code_from`), Cloud or Local, whose code it starts with (ADR 0229, 20261226-203400). */
export function codeFromOf(input: string | undefined): string | undefined {
  return input ? z.object({ code_from: z.string().optional() }).parse(JSON.parse(input)).code_from : undefined;
}

export function forkTurn(db: DbConnection, threadId: string, sourceSeqEnd: number | undefined) {
  const started = sourceSeqEnd === undefined ? findLastCompletedRootStoredTurn(db, { threadId }) : findLastRootStoredTurnStarted(db, { threadId, atOrBeforeSequence: sourceSeqEnd });
  const completed = started && listStoredTurnCompletedRowsByTurnIds(db, { threadId, turnIds: [started.turnId] }).at(-1);
  if (!started || !completed) throw new ApiError(400, "fork_source_session_unavailable", "Fork from a message whose turn has finished.");
  if (sourceSeqEnd !== undefined) checkTurnForkCutoff(db, threadId, started.turnId, sourceSeqEnd, completed.sequence);
  return { turnId: started.turnId, endSequence: completed.sequence, nativeId: completed.providerThreadId };
}

export function textForkSequence(db: DbConnection, source: Thread, selected: number | undefined): number {
  return selected !== undefined && messageForkPoint(db, source, selected)
    ? selected : forkTurn(db, source.id, selected).endSequence;
}

/** A rewind can copy old messages under new UUIDs. Only accept a retained
 * checkpoint if the active transcript still contains it. Return only the match from the VM. */
async function retainedClaudeCheckpoint(
  deps: Parameters<typeof cloudroom>[0], threadId: string, nativeId: string,
  checkpoint: string, role: "assistant" | "user",
) {
  if (!/^[A-Za-z0-9_-]+$/.test(nativeId)) return false;
  const client = await cloudroom(deps).threadClient(threadId);
  const script = `import json, pathlib, sys
root = pathlib.Path.home() / ".claude/projects"
files = list(root.glob("*/" + sys.argv[1] + ".jsonl"))
if len(files) == 1:
    with files[0].open("rb") as rows:
        for line in rows:
            if not line.endswith(b"\\n") or not line.strip(): continue
            row = json.loads(line)
            if row.get("uuid") != sys.argv[2] or row.get("type") != sys.argv[3] or row.get("isSidechain"): continue
            if sys.argv[3] == "assistant" or (not row.get("isMeta") and row.get("parentUuid")):
                print("found")
                sys.exit(0)`;
  const match = await vm(client, `python3 -c ${quote(script)} ${quote(nativeId)} ${quote(checkpoint)} ${role}`);
  if (binding(deps.db, threadId)?.nativeId !== nativeId) {
    throw new ApiError(409, "fork_source_unavailable", "The source was edited again. Choose the reply again.");
  }
  return match.toString().trim() === "found";
}

export async function cloudForkPoint(deps: Parameters<typeof cloudroom>[0], source: Thread, sourceSeqEnd: number | undefined): Promise<CloudFork> {
  const { db } = deps;
  const exact = messageForkPoint(db, source, sourceSeqEnd);
  const nativeId = source.providerId === "claude-code" ? binding(db, source.id)?.nativeId : null;
  if (exact && sourceSeqEnd !== undefined && nativeId) {
    const through = exact.sourceProviderCheckpointId;
    if (nativeId === exact.sourceProviderThreadId || await retainedClaudeCheckpoint(deps, source.id, nativeId, through, "assistant")) {
      return { source_thread_id: source.id, end_sequence: sourceSeqEnd, through };
    }
  }
  const turn = forkTurn(db, source.id, sourceSeqEnd);
  const codex = source.providerId === "codex";
  const previousSession = exact !== null || (source.providerId === "claude-code" && !!turn.nativeId && turn.nativeId !== nativeId);
  const next = codex ? null : db.select({ turnId: events.turnId, nativeId: events.providerThreadId }).from(events).where(and(
    eq(events.threadId, source.id), eq(events.type, "turn/started"), isNull(events.parentToolCallId), gt(events.sequence, turn.endSequence),
  )).orderBy(asc(events.sequence)).limit(1).get();
  // The prompt starting the very next turn is the exclusive cutoff. A later prompt would leak intervening work.
  const checkpoint = db.select({ id: sql<string>`json_extract(${events.data}, '$.metadata.id')` })
    .from(events)
    .where(and(
      eq(events.threadId, source.id),
      eq(events.type, "system/operation"),
      sql`json_extract(${events.data}, '$.operation') = 'checkpoint'`,
      sql`json_type(${events.data}, '$.metadata.id') = 'text'`,
      sql`json_extract(${events.data}, '$.metadata.request_id') = ${codex ? turn.turnId : next?.turnId ?? null}`,
      codex ? undefined : gt(events.sequence, turn.endSequence),
    ))
    .orderBy(asc(events.sequence)).limit(1).get();
  const fork = { source_thread_id: source.id, end_sequence: turn.endSequence };
  if (codex) {
    if (!checkpoint) throw new ApiError(400, "fork_source_session_unavailable", "That turn has no saved checkpoint to fork from.");
    return { ...fork, last_turn_id: checkpoint.id };
  }
  if (checkpoint) {
    const before = checkpoint.id;
    if (!previousSession || (nativeId && nativeId === next?.nativeId)) return { ...fork, before };
    if (nativeId && await retainedClaudeCheckpoint(deps, source.id, nativeId, before, "user")) return { ...fork, before };
  }
  if (previousSession || next) {
    throw new ApiError(409, "fork_source_session_unavailable", "The next turn has no saved checkpoint yet.");
  }
  return fork;
}

type ForkFile = { path: string; kind: "native" | "lineage"; data: Buffer };
type ForkSource = { nativeId: string; files: (transfer: string) => Promise<ForkFile[]>; code: (id: string) => Promise<Code | null> };
const asError = (error: unknown) => error instanceof Error ? error : new Error(String(error));

export function localForkPoint(deps: Pick<AppDeps, "db" | "providerRegistry" | "historyStore">, source: Thread, sourceSeqEnd: number | undefined): CloudFork {
  rehydrateThreadJournalToSqlite(deps.db, source.id, deps.historyStore);
  const point = resolveThreadForkPoint(deps, { sourceSeqEnd: sourceSeqEnd ?? forkTurn(deps.db, source.id, undefined).endSequence, sourceThread: source });
  const nativeId = point?.descriptor.sourceProviderThreadId;
  if (point?.history?.kind !== "thread" || !nativeId || !/^[A-Za-z0-9_-]+$/.test(nativeId))
    throw new ApiError(400, "fork_source_session_unavailable", "Fork from a message whose turn has finished.");
  const checkpoint = point.descriptor.sourceProviderCheckpointId;
  return {
    source_thread_id: source.id,
    end_sequence: point.history.endSequence,
    ...(source.providerId === "claude-code" && checkpoint ? { through: checkpoint } : {}),
    local: { native_id: nativeId, ...(source.providerId === "codex" && checkpoint ? { checkpoint } : {}) },
  };
}

/** Copies the source conversation into this thread's new sandbox and waits until its agent is ready. The code
 *  snapshot starts at the same time and is applied once the project copy lands (`landForkCode`). */
export async function startCloudFork(
  deps: Parameters<typeof cloudroom>[0], client: CloudroomClient, threadId: string, fork: CloudFork,
  start: Omit<TeleportManifest, "request_id" | "harness" | "native_id" | "files" | "handoff" | "queued" | "fork">,
  save: (patch: Partial<CloudFork>) => void,
): Promise<{ sessionId: string; transfer: string; code: Promise<Code | Error | null> }> {
  const harness = getThread(deps.db, fork.source_thread_id)?.providerId;
  if (!harness || !FORK_HARNESSES.includes(harness))
    throw new ApiError(409, "fork_source_unavailable", "The source thread has no saved conversation to fork.");
  const source = fork.local ? localForkSource(deps, fork.source_thread_id, fork.local.native_id, harness) : await cloudForkSource(deps, fork.source_thread_id, harness);
  const snapshot = (id: string) => source.code(id).catch(asError);
  // A retry after activation keeps the started fork instead of starting a second one. Only Core's own "not found"
  // proves the saved transfer never started: a timeout (Core busy loading a big conversation) retries later, since a
  // second copy of the same conversation is always rejected.
  const done = fork.transfer ? await client.teleportStatus(fork.transfer).catch((error: unknown) => {
    if (error instanceof CloudroomError && error.status === 404 && error.message.endsWith("session not found")) return null;
    throw error;
  }) : null;
  if (fork.transfer && done?.session_id) {
    await idle(client, done.session_id);
    return { sessionId: done.session_id, transfer: fork.transfer, code: snapshot(fork.transfer) };
  }
  const transfer = `fork_${randomUUID().replaceAll("-", "")}`;
  const code = snapshot(transfer);
  const files = await source.files(transfer);
  if (files.some((entry) => entry.kind === "lineage") && (await client.capabilities()).teleport_lineage !== true)
    throw new ApiError(409, "fork_update", "Forking this Codex chat needs a newer cloud core. Try again after the next Cloudroom update.");
  const native = files.find((entry) => entry.kind === "native")!;
  // An older destination Core can fork at the tip too. Give it only the selected prefix.
  const through = fork.through ?? (harness === "claude-code" ? fork.local?.checkpoint : undefined);
  if (through) native.data = claudeTranscriptThrough(native.data, through);
  const codexTurn = harness === "codex" ? fork.local?.checkpoint?.replace(/^bt[0-9a-f]{8}-\d+-/, "") : undefined;
  save({ transfer, ...(codexTurn ? { last_turn_id: codexTurn } : {}) });
  const entries = files.map((entry) => ({ ...entry, sha256: createHash("sha256").update(entry.data).digest("hex") }));
  await client.prepareTeleport({
    ...start, request_id: transfer, harness: harness as Harness, native_id: source.nativeId, handoff: "", queued: [], fork: true,
    files: entries.map((entry) => ({ path: entry.path, size: entry.data.length, sha256: entry.sha256, kind: entry.kind, executable: false })),
  });
  for (const [index, entry] of entries.entries())
    for (let offset = 0; offset < entry.data.length; offset += PART)
      await client.uploadTeleport(transfer, index, offset, entry.sha256, entry.data.subarray(offset, offset + PART), entry.data.length);
  const sessionId = (await client.activateTeleport(transfer)).session_id;
  if (!sessionId) throw new ApiError(503, "fork_start_failed", "The fork's sandbox did not start its agent.");
  await idle(client, sessionId);
  return { sessionId, transfer, code };
}

export const isPermanentForkError = (error: ApiError) =>
  error.status === 409 && !error.body.retryable && error.body.code.startsWith("fork_");

const forkSandbox = (rt: CloudRuntime, sourceId: string) =>
  sandboxThread(binding(rt.host.db, sourceId)?.coreUrl ?? "") ?? sourceId;

export function releaseForkSource(rt: CloudRuntime, sourceId: string, excludeThreadId?: string): void {
  const sandbox = forkSandbox(rt, sourceId);
  if (!rt.archiveDeferred(sandbox, excludeThreadId)) void rt.sync.flushPendingArchive(sandbox);
}

export function releaseForkThread(rt: CloudRuntime, threadId: string): void {
  const thread = rt.host.getThread(threadId);
  if (thread?.originKind === "fork" && thread.sourceThreadId) releaseForkSource(rt, thread.sourceThreadId, threadId);
}

export function holdForkSource(rt: CloudRuntime, sourceId: string): () => void {
  const sandbox = forkSandbox(rt, sourceId);
  const entry = rt.state(sandbox);
  entry.forkReads = (entry.forkReads ?? 0) + 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = rt.peek(sandbox);
    if (current?.forkReads) current.forkReads -= 1;
    releaseForkSource(rt, sourceId);
  };
}

function wrapForkSourceLookup(error: unknown, codeOnly = false): never {
  if (error instanceof CloudroomError && error.code === "sandbox_archived")
    throw new ApiError(409, "fork_source_unavailable", codeOnly ? "The source thread is archived, so its code could not be copied." : "The source thread is archived. Restore it, then retry this fork.");
  if (error instanceof CloudroomError && error.status === 410)
    throw new ApiError(409, "fork_source_unavailable", codeOnly ? "The source thread was deleted, so its code could not be copied." : "The source thread was deleted, so this fork can't copy its conversation.");
  throw error;
}

/** Runs `read` against a Cloud source thread's sandbox. Translates website archived/deleted refusals cleanly, and
 *  forgets a stale cached Core address (404/410/401) once so a sleeping source wakes instead of looking deleted. */
export async function withSourceClient<T>(
  deps: Parameters<typeof cloudroom>[0],
  sourceId: string,
  read: (client: CloudroomClient) => Promise<T>,
  codeOnly = false,
): Promise<T> {
  const service = cloudroom(deps);
  const sandbox = sandboxThread(binding(deps.db, sourceId)?.coreUrl ?? "");
  for (let retried = false; ; retried = true) {
    const client = await service.threadClient(sourceId).catch((error) => wrapForkSourceLookup(error, codeOnly));
    try {
      return await read(client);
    } catch (error) {
      if (retried || !sandbox || !staleSandboxAddress(error)) throw error;
      service.sandboxes.forget(sandbox);
    }
  }
}

async function cloudForkSource(deps: Parameters<typeof cloudroom>[0], sourceId: string, harness: string): Promise<ForkSource> {
  const source = binding(deps.db, sourceId);
  if (!source?.sessionId || !source.nativeId || !/^[A-Za-z0-9_-]+$/.test(source.nativeId))
    throw new ApiError(409, "fork_source_unavailable", "The source Cloud thread has no saved conversation to fork.");
  const { sessionId, nativeId } = source;
  const workspace = await withSourceClient(deps, sourceId, async (from) => (await from.sessionWorkspace(sessionId)).path);
  return {
    nativeId,
    code: (id) => withSourceClient(deps, sourceId, (from) => sourceCode(from, workspace, id), true),
    files: () => withSourceClient(deps, sourceId, async (from) => {
      const path = (await vm(from, findNative(harness as "codex" | "claude-code", nativeId))).toString().trim();
      if (!path) throw new ApiError(409, "fork_source_unavailable", "The source conversation file was not found in its sandbox.");
      // The conversation and its parents are all held at once, so they share one allowance.
      const allowed = allowance();
      const file = await download(from, path, allowed);
      // The source may be writing its next turn; a partial last line is not part of the fork.
      const files: ForkFile[] = [{ path: basename(path), kind: "native", data: file.subarray(0, file.lastIndexOf(10) + 1) }];
      // A source that is itself a Codex fork (a rewind) needs its parent files too.
      for (const parent of harness === "codex" ? await codexLineage(from, path) : [])
        files.push({ path: basename(parent), kind: "lineage", data: await download(from, parent, allowed) });
      return files;
    }),
  };
}

function localForkSource(deps: Parameters<typeof cloudroom>[0], sourceId: string, nativeId: string, harness: string): ForkSource {
  const thread = getThread(deps.db, sourceId);
  const environment = thread?.environmentId ? getEnvironment(deps.db, thread.environmentId) : null;
  if (!environment?.path) throw new ApiError(409, "fork_source_unavailable", `The source thread's folder is not on this ${COMPUTER}.`);
  const { hostId, path } = environment;
  const target = { threadId: sourceId, environmentId: environment.id, workspaceContext: workspaceContextFromPath({ path }) };
  return {
    nativeId,
    code: async (id) => {
      if (hostId !== resolvePrimaryHostId(deps as AppDeps)) return null;
      await restoreParkedWorktree(deps, sourceId, environment.id);
      return localCode(path, id, worktreeCheckout(deps, environment, thread?.projectId));
    },
    files: async (transferId) => {
      const run = (command: { action: "capture" | "read"; sessions?: { threadId: string; nativeId: string; harness: "codex" | "claude-code" }[]; keepImages?: boolean; index?: number; offset?: number }) => runLiveHostCommand(deps as AppDeps, { hostId, timeoutMs: 120_000, command: { type: "thread.teleport", transferId, ...target, ...command } });
      const capture = await run({ action: "capture", keepImages: true, sessions: [{ threadId: sourceId, nativeId, harness: harness === "codex" ? "codex" : "claude-code" }] });
      const files: ForkFile[] = [];
      for (const [index, file] of (capture.files ?? []).entries()) {
        if (file.kind !== "native" && file.kind !== "lineage") continue;
        const parts: Buffer[] = [];
        for (let offset = 0, waits = 0; ;) {
          const chunk = await run({ action: "read", index, offset });
          if (chunk.pending) {
            if (++waits > 20) throw new ApiError(503, "fork_source_busy", `${file.path} kept changing. Try the fork again.`);
            await new Promise((resolve) => setTimeout(resolve, 500));
            continue;
          }
          if (chunk.data === undefined || chunk.size === undefined) throw new Error("A local transfer chunk is missing.");
          const data = Buffer.from(chunk.data, "base64");
          parts.push(data);
          offset += data.length;
          if (offset >= chunk.size || data.length === 0) break;
        }
        files.push({ path: file.path, kind: file.kind, data: Buffer.concat(parts) });
      }
      if (!files.some((file) => file.kind === "native")) throw new ApiError(409, "fork_source_unavailable", "The source conversation was not captured.");
      return files;
    },
  };
}

const lines = (native: Buffer, parse = conversationParser()) => native.toString("utf8").split("\n").filter(Boolean).map((line) => parse(line) as { type?: string; uuid?: string; parentUuid?: string | null; isMeta?: boolean });
const prompt = (entry: ReturnType<typeof lines>[number]) => entry.type === "user" && entry.isMeta !== true;

export function claudeTranscriptThrough(native: Buffer, uuid: string): Buffer {
  const parse = conversationParser();
  for (let offset = 0; offset < native.length;) {
    const newline = native.indexOf(10, offset);
    if (newline < 0) break;
    const line = native.toString("utf8", offset, newline);
    offset = newline + 1;
    if (!line.trim()) continue;
    const entry = parse(line);
    if (entry?.type === "assistant" && entry.uuid === uuid && !entry.isSidechain) return native.subarray(0, offset);
  }
  throw new ApiError(409, "fork_source_session_unavailable", "That message is missing from the saved Claude conversation.");
}

export function localCheckpoint(harness: string, native: Buffer, fork: Pick<CloudFork, "before" | "last_turn_id">): string | undefined {
  if (harness === "codex") return fork.last_turn_id;
  if (!fork.before) return undefined;
  const parent = lines(native).find((entry) => entry.uuid === fork.before && prompt(entry))?.parentUuid;
  if (!parent) throw new ApiError(409, "fork_source_session_unavailable", "That message is not in the saved conversation.");
  return parent;
}

/** A row click promises the conversation through that message. Legacy turn checkpoints
 * are equivalent only when no more messages or tool work followed it in that turn. */
export async function previewMessageFork(deps: Parameters<typeof cloudroom>[0], source: Thread, sequence: number) {
  const { db } = deps;
  if (source.executionTarget === "local" && deps.historyStore?.hasHistory(source.id)) {
    await deps.providerRegistry.whenRegistrationsSettled();
    const supportsNative = deps.providerRegistry.supportsFork(source.providerId);
    return withReadOnlyJournalEvents(db, source.id, deps.historyStore, (txDb) => {
      const availableSync = (read: () => number | null): number | null => {
        try {
          return read();
        } catch (error) {
          if (error instanceof ApiError && error.body.code === "fork_source_session_unavailable") return null;
          throw error;
        }
      };
      const cutoffSync = (at: number) => {
        const local = supportsNative
          ? availableSync(() => {
              const resolved = resolveThreadForkPoint(
                { db: txDb, historyStore: undefined, providerRegistry: deps.providerRegistry },
                { sourceThread: source, sourceSeqEnd: at },
              );
              return resolved?.history?.kind === "thread" ? resolved.history.endSequence : null;
            })
          : null;
        if (local !== null) return { sequence: local };
        const text = availableSync(() => textForkSequence(txDb, source, at));
        return text === null ? null : { sequence: text };
      };
      const point = cutoffSync(sequence);
      if (point?.sequence === sequence) return { exact: true, ...point };
      const turn = findLastRootStoredTurnStarted(txDb, { threadId: source.id, atOrBeforeSequence: sequence });
      if (!turn) return { exact: false, sequence: null };
      if (point && point.sequence > sequence) {
        const finalReply = txDb.select({ id: events.id }).from(events).where(and(
          eq(events.threadId, source.id), eq(events.sequence, sequence), eq(events.turnId, turn.turnId),
          eq(events.type, "item/completed"), eq(events.itemKind, "agentMessage"), isNull(events.parentToolCallId),
        )).get();
        if (finalReply) return { exact: true, ...point };
      }
      const previous = findLastCompletedRootStoredTurn(txDb, { threadId: source.id, atOrBeforeSequence: turn.sequence - 1 });
      const at = previous?.completedSequence;
      const fallback = at !== undefined && at < sequence ? cutoffSync(at) : null;
      return { exact: false, ...(fallback && fallback.sequence === at ? fallback : { sequence: null }) };
    });
  }
  async function available(read: () => number | null | Promise<number | null>) {
    try {
      return await read();
    } catch (error) {
      if (error instanceof ApiError && error.body.code === "fork_source_session_unavailable") return null;
      throw error;
    }
  }
  async function cutoff(at: number) {
    if (source.executionTarget === "cloud" && FORK_HARNESSES.includes(source.providerId)) {
      const native = await available(async () => (await cloudForkPoint(deps, source, at)).end_sequence);
      return native === null ? null : { sequence: native };
    }
    const local = source.executionTarget === "local" ? (await nativeForkPoint(deps, { sourceThread: source, sourceSeqEnd: at }))?.history : null;
    if (local?.kind === "thread") return { sequence: local.endSequence };
    const text = await available(() => textForkSequence(db, source, at));
    return text === null ? null : { sequence: text };
  }
  const point = await cutoff(sequence);
  if (point?.sequence === sequence) return { exact: true, ...point };
  const turn = findLastRootStoredTurnStarted(db, { threadId: source.id, atOrBeforeSequence: sequence });
  if (!turn) return { exact: false, sequence: null };
  if (point && point.sequence > sequence) {
    const finalReply = db.select({ id: events.id }).from(events).where(and(
      eq(events.threadId, source.id), eq(events.sequence, sequence), eq(events.turnId, turn.turnId),
      eq(events.type, "item/completed"), eq(events.itemKind, "agentMessage"), isNull(events.parentToolCallId),
    )).get();
    if (finalReply) return { exact: true, ...point };
  }
  const previous = findLastCompletedRootStoredTurn(db, { threadId: source.id, atOrBeforeSequence: turn.sequence - 1 });
  const at = previous?.completedSequence;
  const fallback = at !== undefined && at < sequence ? await cutoff(at) : null;
  return { exact: false, ...(fallback && fallback.sequence === at ? fallback : { sequence: null }) };
}

export function forkModel(deps: Pick<AppDeps, "db">, threadId: string): string | undefined {
  return binding(deps.db, threadId)?.model ?? getLastExecutionOptions(deps, threadId)?.model;
}

export const CHILD_HINT = "[Cloud child]\nYou run in your own sandbox. Cloudroom is copying your parent thread's code (its commits and uncommitted changes, without dependencies or gitignored files; allowed `.env` files may come from the user's computer or the source; nested Git repos arrive empty or without history) into this folder. Run `room-cli files wait` before you read or change files; it returns once the code lands. Never recreate missing files.";

/** For a child of a thread on the user's computer: its edits go straight back there (child-edits.ts). */
export const LOCAL_CHILD_HINT = `${CHILD_HINT} When your turn ends, Cloudroom copies your edits to your parent's computer. Don't push them to GitHub unless your task says to.`;

/** Whether a Local thread works in a Git checkout on this computer, whose code its Cloud child can start from. Never a
 *  home folder's (`localCode`). */
export async function hasLocalCode(deps: Parameters<typeof cloudroom>[0], thread: Pick<Thread, "environmentId">): Promise<boolean> {
  const folder = localFolder(deps, thread), repo = folder ? await localRepo(folder).catch(() => null) : null;
  return Boolean(repo?.head && !homeFolder(repo.top));
}

/** A thread's folder, when it is on this computer. */
export function localFolder(deps: Parameters<typeof cloudroom>[0], thread: Pick<Thread, "environmentId">): string | null {
  const environment = thread.environmentId ? getEnvironment(deps.db, thread.environmentId) : null;
  return environment?.path && environment.hostId === resolvePrimaryHostId(deps as AppDeps) ? environment.path : null;
}

const MAX_PACK_MB = 500;
/** How long a parent's pack waits for siblings started in the same fan-out, so they share it. */
export const GATHER_MS = 5_000;
/** Per parent: the pack that children asking while another runs will share, and the last queued pack. */
const nextPack = new Map<string, Promise<Code | Error | null>>();
const lastPack = new Map<string, Promise<unknown>>();

/** Runs `task` once the parent's earlier packs, thin or full, are done. */
export function queuePack<T>(threadId: string, task: () => Promise<T>): Promise<T> {
  const run = (lastPack.get(threadId) ?? Promise.resolve()).catch(() => {}).then(task);
  lastPack.set(threadId, run);
  const done = () => { if (lastPack.get(threadId) === run) lastPack.delete(threadId); };
  void run.then(done, done);
  return run;
}

/** A parent's code (its branch plus uncommitted changes) for a child in a sandbox of its own (ADR 0229): from its sandbox,
 *  or its folder on this computer for a Local parent (ADR 20261226-203400). It is applied with `landForkCode` like a
 *  fork's. Null when the parent has no folder. A parent packs one copy at a time,
 *  so a fan-out can't fill its disk: children that ask within `GATHER_MS`, or while a pack runs, share the next one,
 *  which starts after they asked and so holds everything the parent wrote for them. */
export function threadCode(deps: Parameters<typeof cloudroom>[0], threadId: string, id: string): Promise<Code | Error | null> {
  const queued = nextPack.get(threadId);
  if (queued) return queued;
  const code = queuePack(threadId, async () => {
    await new Promise((resolve) => setTimeout(resolve, GATHER_MS));
    nextPack.delete(threadId);
    return parentCode(deps, threadId, id);
  }).then((packed) => packed instanceof Error || !packed?.full ? packed : { ...packed, full: () => queuePack(threadId, packed.full!) });
  nextPack.set(threadId, code);
  return code;
}

async function parentCode(deps: Parameters<typeof cloudroom>[0], threadId: string, id: string): Promise<Code | Error | null> {
  try {
    const source = binding(deps.db, threadId);
    if (!source?.sessionId) {
      const thread = getThread(deps.db, threadId);
      const environment = thread?.environmentId ? getEnvironment(deps.db, thread.environmentId) : null;
      if (!environment?.path || environment.hostId !== resolvePrimaryHostId(deps as AppDeps)) return null;
      await restoreParkedWorktree(deps, threadId, environment.id);
      return await localCode(environment.path, id, worktreeCheckout(deps, environment, thread?.projectId));
    }
    return await withSourceClient(deps, threadId, async (from) => sourceCode(from, (await from.sessionWorkspace(source.sessionId!)).path, id), true);
  } catch (error) { return error instanceof Error ? error : new Error(String(error)); }
}

/** A fork's first message is a native fork (a rewind), which needs the resumed agent to be idle. */
async function idle(client: CloudroomClient, sessionId: string): Promise<void> {
  for (let tries = 0; ; tries++) {
    const session = await client.session(sessionId);
    if (session.state === "idle" || session.current_request !== null) return;
    if (isDead(session.state) || tries === 240)
      throw new ApiError(503, "fork_start_failed", `The fork's agent did not start (${session.state}).`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/** The source's branch plus its uncommitted changes as one extra commit, packed as a Git bundle. A folder with no Git
 *  history (a project not on GitHub) goes as its files instead, without dependencies or build output. The source is untouched.
 *  `edits`: only what the thread itself changed, as one commit; null when its parent has it all (`codeScript`). */
export async function sourceCode(from: CloudroomClient, workspace: string, id: string, edits?: Edits): Promise<Code | null> {
  return packCode({
    run: async (script, signal = AbortSignal.timeout(PACK_TIMEOUT)) => (await vm(from, script, signal)).toString(),
    read: (path) => download(from, path, MAX_PACK_MB, (command) => retry(() => vm(from, command, AbortSignal.timeout(PIECE_TIMEOUT)))).catch((error: unknown) => {
      if (!(error instanceof ApiError) || error.body.code !== "cloud_file_too_large") throw error;
      throw new ApiError(413, "cloud_file_too_large", `The code is over ${MAX_PACK_MB} MB, usually from large untracked files. Commit and push the source thread's branch, then fetch it`);
    }),
    remove: (path) => vm(from, `rm -f ${quote(path)}`, AbortSignal.timeout(PIECE_TIMEOUT)),
  }, workspace, id, edits);
}

/** A folder's repo on this computer: its common dir (a real path), whether it is a linked worktree, its top folder, and
 *  whether HEAD has a commit. Null outside a repo. Throws for a linked worktree whose `commondir` points outside the repo that holds
 *  its Git dir: Git keeps that Git dir in the repo's `worktrees` folder, and sandboxed agents can write in it. */
type LocalRepo = { commonDir: string; linked: boolean; top: string; head: boolean };
export async function localRepo(folder: string): Promise<LocalRepo | null> {
  // Exits 1, with both dirs printed, when HEAD has no commit yet. Relative dirs are from the folder's real path.
  const found = await exec("git", [...gitSafetyArgs(), "-C", folder, "rev-parse", "--git-dir", "--git-common-dir", "--show-toplevel", "--verify", "-q", "HEAD"], { env: { ...process.env, ...GIT_NO_FETCH_ENV }, windowsHide: true })
    .then(({ stdout }) => ({ stdout, head: true }), (error: { stdout?: unknown }) => ({ stdout: String(error.stdout ?? ""), head: false }));
  const [gitDir, commonDir, top = ""] = found.stdout.split(/\r?\n/u);
  if (!gitDir || !commonDir) return null;
  const cwd = await realpath(folder);
  const [git, common] = await Promise.all([realpath(resolvePath(cwd, gitDir)), realpath(resolvePath(cwd, commonDir))]);
  // Joined, not resolved: a `worktrees` link to the real folder fails too.
  if (git !== common && dirname(git) !== join(common, "worktrees"))
    throw new Error(`${join(git, "commondir")} points outside the repository that holds it, so Cloudroom did not copy this folder's code`);
  return { commonDir: common, linked: git !== common, top, head: found.head };
}

/** The checkout a Cloudroom worktree came from: the project's, or a nested repo's (#971). Agents can't change it, so the
 *  worktree must still be in its repo. Undefined for any other folder. */
function worktreeCheckout(deps: { db: DbConnection }, environment: EnvironmentRow, projectId: string | undefined): string | undefined {
  if (environment.environmentProviderId !== DEFAULT_ENVIRONMENT_PROVIDER_ID.gitWorktree) return undefined;
  return worktreeSourcePath(environment.environmentProviderId, environment.environmentProviderSelection?.inputs)
    ?? (projectId === undefined || projectId === PERSONAL_PROJECT_ID ? undefined : findLocalPathProjectSourceForHost(listProjectSourcesByProjectIds(deps.db, [projectId]), environment.hostId)?.path);
}

/** Runs a script on this computer. Every `git` in it gets `gitSafetyArgs` (#2189) and runs no program the checkout's
 *  own config names (#3721). In a linked worktree it uses `repo`'s common dir, so a `commondir` rewritten meanwhile
 *  can't send it to a config that guard never read (Git ignores the common config's `core.worktree` there anyway).
 *  Disabled clean filters fail during `git add`, before Git writes raw objects to `.git/objects`. Fails with the
 *  script's error output. Windows uses Git for Windows' shell, which prints MSYS paths such as `/c/Users/…`. */
export async function localShell(script: string, workspace: string, repo: LocalRepo): Promise<string> {
  const shell = process.platform === "win32" ? await gitShell() : { command: "sh", env: process.env };
  const base: NodeJS.ProcessEnv = repo.linked ? { ...shell.env, GIT_COMMON_DIR: repo.commonDir } : shell.env;
  // A folder that is gone runs no Git: the script's `cd` into it exits first.
  const { env, offFilters, requiredOff } = existsSync(workspace) ? await repoConfigSafety(workspace, { env: base, strict: true }) : { env: base, offFilters: [] as string[], requiredOff: [] as string[] };
  // Last, where `-c` would put them. Git before 2.31 reads no GIT_CONFIG_COUNT. A disabled clean filter fails during
  // staging (`process` takes precedence over `clean`, including Git LFS when an extension was disabled), before Git
  // writes unfiltered objects. A filter whose `clean` still runs stays `required` so a failure never saves raw content.
  const settings = [
    ...gitSafetyArgs().filter((arg) => arg !== "-c"),
    ...requiredOff.map((name) => `filter.${name}.required=true`),
    ...offFilters.flatMap((name) => [`filter.${name}.process=exit 1`, `filter.${name}.required=true`]),
  ].map((setting) => `'${setting.replaceAll("'", "'\\''")}'`);
  try {
    return (await exec(shell.command, ["-c", script], {
      env: {
        ...env,
        ...(env.LC_ALL === undefined && env.LC_MESSAGES === undefined ? { LC_MESSAGES: "C" } : {}),
        GIT_CONFIG_PARAMETERS: [env.GIT_CONFIG_PARAMETERS, ...settings].filter(Boolean).join(" "),
      },
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    })).stdout;
  } catch (error) {
    // The message would otherwise hold the whole script.
    const stderr = error instanceof Error && "stderr" in error ? String(error.stderr).trim() : "";
    const blocked = /^fatal: (.+): clean filter '(.*)' failed\r?$/mu.exec(stderr);
    if (blocked && offFilters.includes(blocked[2]!)) {
      throw new Error(
        `Cloudroom does not run the Git filter "${blocked[2]}" from this folder's own Git config (like git-crypt or nbstripout), so it did not save ${blocked[1]} without it. Stage or commit it with your own Git, then try again`,
        { cause: error },
      );
    }
    throw new Error(stderr || "Git failed", { cause: error });
  }
}

/** `checkout`: where a Cloudroom worktree came from (`worktreeCheckout`). */
async function localCode(workspace: string, id: string, checkout?: string): Promise<Code | null> {
  const repo = await localRepo(workspace);
  if (!repo?.head) return null;
  // The copy takes the whole repo: one at a home folder (dotfiles) holds other projects' files and logins (#1120).
  if (homeFolder(repo.top)) throw new Error(`${repo.top} is a home folder or holds one, so Cloudroom did not copy its code`);
  // Checked before Git reads them all into its own folder, which happens for every subagent: untracked datasets can be huge.
  const untracked = (await exec("git", [...gitSafetyArgs(), "-C", repo.top, "ls-files", "-z", "--others", "--exclude-standard"], { env: { ...process.env, ...GIT_NO_FETCH_ENV }, maxBuffer: 64 * 1024 * 1024, windowsHide: true })).stdout.split("\0")
    .filter((path) => path && !path.split("/").some((name) => UNPACKED.includes(name)));
  let bytes = 0;
  for (const path of untracked) {
    bytes += (await lstat(join(repo.top, path)).catch(() => null))?.size ?? 0;
    if (bytes > MAX_PACK_MB * 1024 * 1024) throw new Error(`its untracked files are over ${MAX_PACK_MB} MB. Add large ones to .gitignore`);
  }
  if (checkout !== undefined && (await localRepo(checkout))?.commonDir !== repo.commonDir)
    throw new Error(`${workspace} is no longer a worktree of ${checkout}, so Cloudroom did not copy its code`);
  const windows = process.platform === "win32";
  const packed = await packCode({
    run: (script) => localShell(script, workspace, repo),
    read: async (path) => windows ? readFile(msysPathToWindows(path)) : (await exec("cat", [path], { encoding: "buffer", maxBuffer: 1024 * 1024 * 1024 })).stdout,
    remove: (path) => windows ? rm(msysPathToWindows(path), { force: true }) : exec("rm", ["-f", path]),
  }, workspace, id);
  const commit = packed && !isFiles(packed.data) ? bundleHead(packed.data, packed.ref) : undefined;
  return packed && commit ? { ...packed, local: { repo: repo.top, commit } } : packed;
}

/** A Local fork in a new worktree starts from the source folder's code, uncommitted work included, so the two threads
 *  never edit the same files. Every Local fork (fork button, plugin, CLI) passes here. It falls back to the source's
 *  folder when a worktree can't hold that code: a personal thread, no Git commits, or a folder outside the project's
 *  repo. A named base branch is kept; CLI, SDK and plugin forks use the source's repo when it differs (#971).
 *  A source on another machine is left as asked. */
export async function prepareLocalForkWorktree(
  deps: AppDeps,
  source: Thread,
  projectId: string,
  requested: CreateThreadEnvironmentArgs,
  origin: ThreadCreateOrigin | null,
  beforeSnapshot?: (folder: { hostId: string; path: string }) => Promise<void>,
): Promise<{
  environment: CreateThreadEnvironmentArgs;
  note: PromptInput | null;
}> {
  const base: GitBranchSelection | null = requested.type === "provider" && requested.environmentProviderId === DEFAULT_ENVIRONMENT_PROVIDER_ID.gitWorktree
    ? (requested.inputs as { branch?: GitBranchSelection } | null)?.branch ?? { kind: "default" }
    : requested.type === "host" && requested.workspace.type === "managed-worktree" ? requested.workspace.baseBranch : null;
  // A fork starts from the source folder's code, so a parked one comes back first.
  if (base && source.archivedAt === null && source.environmentId) await restoreParkedWorktree(deps, source.id, source.environmentId);
  const folder = source.environmentId ? getEnvironment(deps.db, source.environmentId) : null;
  if (!base || !folder?.path || !folder.hostId || folder.hostId !== resolvePrimaryHostId(deps)) return { environment: requested, note: null };
  const checkout = projectId === PERSONAL_PROJECT_ID ? undefined
    : findLocalPathProjectSourceForHost(listProjectSourcesByProjectIds(deps.db, [projectId]), folder.hostId)?.path;
  if (base.kind === "named") {
    // The app's branch picker lists the project's branches, so keep resolving them in that repo.
    if (origin === "app") return { environment: requested, note: null };
    // `room-cli thread worktree` starts from the thread's own commit, so its worktree comes from the thread's checkout (#971).
    const sourcePath = checkout
      ? await forkWorktreeSource(folder, folder.path, checkout)
      : undefined;
    if (!sourcePath) return { environment: requested, note: null };
    const inputs = worktreeProviderInputs(base, sourcePath);
    return {
      environment:
        requested.type === "host"
          ? {
              type: "provider",
              environmentProviderId:
                DEFAULT_ENVIRONMENT_PROVIDER_ID.gitWorktree,
              machine: {
                type: "existing",
                hostId: requested.hostId ?? folder.hostId,
              },
              inputs,
            }
          : requested.type === "provider"
            ? { ...requested, inputs }
            : requested,
      note: null,
    };
  }
  if (checkout)
    await beforeSnapshot?.({ hostId: folder.hostId, path: folder.path });
  const branch = checkout ? await localForkBranch(folder.path, checkout) : null;
  if (!branch) return { environment: { type: "reuse", environmentId: folder.id }, note: null };
  // Start from the snapshot, but compare against the source's base like any other worktree, not the frozen snapshot.
  const diffBase: GitBranchSelection = folder.mergeBaseBranch && !folder.mergeBaseBranch.startsWith("cloudroom/fork-") ? { kind: "named", name: folder.mergeBaseBranch } : { kind: "default" };
  const inputs = worktreeProviderInputs({ kind: "named", name: branch }, undefined, diffBase);
  return {
    environment: requested.type === "host"
      ? { type: "provider", environmentProviderId: DEFAULT_ENVIRONMENT_PROVIDER_ID.gitWorktree, machine: { type: "existing", hostId: requested.hostId ?? folder.hostId }, inputs }
      : requested.type === "provider" ? { ...requested, inputs } : requested,
    note: { type: "text", text: `[Local fork]\nThis fork runs in its own new worktree on branch ${branch}, not the source thread's folder. The last commit, "Cloudroom fork: uncommitted changes", holds the work the source thread had not committed.`, mentions: [], visibility: "agent-only" },
  };
}

/** The checkout a fork's worktree starts from when the source folder is in another Git repo than the project's
 *  `checkout`: that repo's main checkout, or the one its own worktree came from. Undefined otherwise, so it uses the
 *  project's. The main checkout, not the folder, so a removed subfolder or hand-made worktree can't break a restore. */
async function forkWorktreeSource(
  folder: EnvironmentRow,
  path: string,
  checkout: string,
): Promise<string | undefined> {
  const inherited = worktreeSourcePath(
    folder.environmentProviderId,
    folder.environmentProviderSelection?.inputs,
  );
  if (inherited || path === checkout) return inherited;
  const repo = (dir: string) =>
    exec("git", [
      ...gitSafetyArgs(),
      "-C",
      dir,
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ], { windowsHide: true }).then(
      ({ stdout }) => {
        // Git before 2.31 prints the unknown --path-format flag back and exits 0: then act as before.
        const commonDir = stdout.trim();
        return commonDir.includes("\n") || !isAbsolute(commonDir)
          ? null
          : commonDir;
      },
      () => null,
    );
  const [own, project] = await Promise.all([repo(path), repo(checkout)]);
  if (own === null || own === project) return undefined;
  return own.endsWith("/.git") ? own.slice(0, -"/.git".length) : path;
}

/** The source folder's commits plus its uncommitted work as one extra commit, on a new branch. The source folder is
 *  untouched. Null when the folder has no Git commits or is not in the same repo as the project's `checkout`. */
export async function localForkBranch(workspace: string, checkout: string): Promise<string | null> {
  const branch = `cloudroom/fork-${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  try {
    // Compared here: in the script, every `git` sees only the folder's repo.
    const [repo, project] = await Promise.all([localRepo(workspace), localRepo(checkout)]);
    if (!repo?.head || repo.commonDir !== project?.commonDir) return null;
    const out = await localShell([
      `cd ${quote(workspace)} || exit 0`,
      ...snapshotScript(`refs/heads/${branch}`, true),
      "echo ok",
    ].join("\n"), workspace, repo);
    return out.trim() === "ok" ? branch : null;
  } catch (error) {
    throw new ApiError(409, "fork_code_unavailable", `The source thread's code could not be copied to the fork: ${error instanceof Error ? error.message : "git failed"}`);
  }
}

async function packCode(at: { run: (script: string, signal?: AbortSignal) => Promise<string>; read: (path: string) => Promise<Buffer>; remove: (path: string) => Promise<unknown> }, workspace: string, id: string, edits?: Edits): Promise<Code | null> {
  const pack = async (thin: boolean): Promise<Code | null> => {
    // A dropped request ends the script's shell, not always its tar, so the script's own cleanup may never run.
    const output = await at.run(codeScript(workspace, id, thin, edits)).catch(async (error: unknown) => {
      await at.run(removeTransfer(id), AbortSignal.timeout(CLEANUP_TIMEOUT)).catch(() => {});
      throw error;
    });
    const [path, origin = ""] = output.trim().split("\n");
    if (!path) return null;
    // The origin goes into the sandbox's command and `.git/config`: never its token (#2190).
    try { return { data: await at.read(path), origin: stripGitUrlCredentials(origin.trim()), ref: id }; }
    finally { await at.remove(path).catch(() => {}); }
  };
  const code = await pack(true);
  if (!code || isFiles(code.data)) return code;
  // Once, since children sharing this code would otherwise pack the same ref at the same time.
  let complete: Promise<Buffer> | undefined;
  return {
    ...code,
    full: () => complete ??= pack(false).then((full) => {
      if (!full) throw new Error("The source thread's folder is gone.");
      return full.data;
    }),
  };
}

/** Commits the folder's uncommitted work on top of HEAD to `ref`. A temporary index keeps the folder's own staging
 *  area as it was (an empty file is not a valid index). `keep: false` deletes the ref when the script exits. Untracked
 *  files in folders named in `skip` stay out; tracked changes there still count. `beforeTree` runs once all is staged. */
export function snapshotScript(ref: string, keep: boolean, skip: readonly string[] = [], beforeTree = ""): string[] {
  const add = skip.length
    ? `add -u && add -A ${skip.map((name) => quote(`:(top,exclude,glob)**/${name}/**`)).join(" ")}`
    : "add -A";
  return [
    `tmp=$(mktemp -d) || exit 1`,
    `index="$tmp/index"; paths="$tmp/paths"; subs="$tmp/subs"; err="$tmp/err"`,
    `trap 'rm -f "$index" "$index.lock" "$paths" "$subs" "$err"; rmdir "$tmp"${keep ? "" : `; git update-ref -d ${ref} 2>/dev/null`}' EXIT`,
    // Preserve the index timestamp so Git rechecks same-size edits made in the same second as staging.
    `cp -p "$(git rev-parse --git-path index)" "$index" 2>/dev/null`,
    // Keep Git's quoting and prefix ./ so a leading colon is a filename. Only an ignored
    // parent of a gitlink makes add -A reject its exclusion (#5973).
    String.raw`ignoredParent() (
      cd -P "./$(git rev-parse --show-cdup)" &&
      LC_ALL=C sed -n -e 's|^"\(.*\)/[^/]*$|"./\1"|p' -e 's|^\([^"].*\)/[^/]*$|./\1|p' "$subs" |
        git check-ignore --no-index --stdin >/dev/null
    )`,
    // A submodule's own Git config can run outside the agent sandbox. Exclude gitlinks from add and stage their
    // HEADs with update-index. Refresh before each pass because add -u can turn a tracked file into a gitlink.
    `add() {
      flag=$1; shift
      GIT_INDEX_FILE="$index" git ls-files -s --full-name -- :/ > "$paths" &&
      LC_ALL=C sed -n 's/^160000 [^\t]*\t//p' "$paths" > "$subs" &&
      printf '%s\\n' :/ "$@" > "$paths" &&
      LC_ALL=C sed 's/^"\\{0,1\\}/&:(top,exclude,literal)/' "$subs" >> "$paths" &&
      if [ "$flag" = -A ] && [ -s "$subs" ] && ignoredParent; then
        # With skip rules the first pass already staged tracked files.
        if [ "$#" = 0 ]; then
          GIT_INDEX_FILE="$index" git add -u --pathspec-from-file="$paths" || return 1
        fi
        GIT_INDEX_FILE="$index" git ls-files -z --others --exclude-standard -- :/ "$@" > "$paths" &&
        { [ ! -s "$paths" ] || GIT_INDEX_FILE="$index" git --literal-pathspecs add --pathspec-from-file="$paths" --pathspec-file-nul; }
      else
        GIT_INDEX_FILE="$index" git add "$flag" --pathspec-from-file="$paths"
      fi
    }`,
    `{ ${add}; } >/dev/null 2>"$err" || { cat "$err" >&2; exit 1; }`,
    `[ ! -s "$subs" ] || (cd -P "./$(git rev-parse --show-cdup)" && GIT_INDEX_FILE="$index" git update-index --add --remove --ignore-skip-worktree-entries --stdin < "$subs") || exit 1`,
    ...(beforeTree ? [beforeTree] : []),
    `tree=$(GIT_INDEX_FILE="$index" git write-tree) || exit 1`,
    `commit=$(git -c user.name=Cloudroom -c user.email=cloudroom@localhost commit-tree "$tree" -p HEAD -m '${SNAPSHOT}') || exit 1`,
    `git update-ref ${ref} "$commit" || exit 1`,
  ];
}

/** How long a failed transfer's cleanup may hold its error, and the parent's next pack, when Core doesn't answer. */
const CLEANUP_TIMEOUT = 15_000;
/** The code a child or fork started with, kept in its sandbox so its own edits can be told apart (child-edits.ts).
 *  Set only once that code landed: before, all it never got would look deleted by it. */
const START_REF = "refs/cloudroom/start";
/** The title of the commit that holds a folder's uncommitted changes. */
export const SNAPSHOT = "Cloudroom fork: uncommitted changes";
/** A child's own edits. `known`: the tree of the copy its parent's repo already has. */
type Edits = { known: string | undefined };
/** Removes one transfer's files: its archive, the archive's file list, or its bundle (and the lock `git bundle` writes first). */
const removeTransfer = (id: string) => `rm -f ${["tgz", "tgz.list", "bundle", "bundle.lock"].map((end) => `~/.cache/cloudroom/${id}.${end}`).join(" ")}`;
/** Deletes transfer files a cut-off pack or landing left behind, once a day old, so no running transfer loses one (#2222). */
const SWEEP = String.raw`find ~/.cache/cloudroom -maxdepth 1 -type f \( -name 'child_*' -o -name 'fork_*' -o -name 'teleport_*' \) \( -name '*.tgz' -o -name '*.tgz.list' -o -name '*.bundle' -o -name '*.bundle.lock' \) -mmin +1440 -delete >/dev/null 2>&1`;

/** `edits`: one commit with all that changed since `START_REF`, and nothing when its parent has that. If the code it
 *  started from never landed, that is since GitHub's default branch. Files Cloudroom put there never count: the `.env`
 *  files it copied and `OWN_FILES`. */
function codeScript(workspace: string, id: string, thin: boolean, edits?: Edits): string {
  const ref = `refs/cloudroom/${id}`;
  const snapshot = edits ? [
    ...snapshotScript(ref, false, UNPACKED, `{ printf '%s\\0' ${OWN_FILES.join(" ")}; cat "$(git rev-parse --git-common-dir)/cloudroom-env-files" 2>/dev/null; } | xargs -0 env GIT_INDEX_FILE="$index" git reset -q "$start" -- || exit 1`),
    `[ "$tree" != ${edits.known ?? '"$(git rev-parse "$start^{tree}")"'} ] || exit 0`,
    `commit=$(git -c user.name=Cloudroom -c user.email=cloudroom@localhost commit-tree "$tree" -p "$start" -m 'Edits from a Cloud subagent') && git update-ref ${ref} "$commit" || exit 1`,
  ] : snapshotScript(ref, false, UNPACKED);
  return [
    SWEEP,
    `cd ${quote(workspace)} 2>/dev/null || exit 0`,
    ...(edits ? [`start=$({ git rev-parse -q --verify ${START_REF} || git merge-base HEAD refs/remotes/origin/HEAD; } 2>/dev/null) || { echo "It never got a copy of this folder, so its edits can't be told apart" >&2; exit 1; }`] : []),
    `if ! git rev-parse -q --verify HEAD >/dev/null 2>&1; then f=~/.cache/cloudroom/${id}.tgz && mkdir -p ~/.cache/cloudroom || exit 1`,
    // Listed first, so a folder find can't read fails the copy instead of leaving files out. A file that changes or
    // vanishes while packing (a log) is only a warning: tar exits 1 for it.
    `  l="$f.list" && find . -mindepth 1 \\( ${skippedNames()} \\) -prune -o \\( -type f -o -type l \\) -print0 > "$l" && { tar -czf "$f" --ignore-failed-read --warning=no-file-changed --null -T "$l"; [ $? -le 1 ] && [ -s "$f" ]; } && echo "$f"; code=$?; rm -f "$l"; [ $code -eq 0 ] || rm -f "$f"; exit $code`,
    "fi",
    ...snapshot,
    "mkdir -p ~/.cache/cloudroom || exit 1",
    `f=~/.cache/cloudroom/${id}.bundle`,
    thin
      // A parent has the code its child started with, so that never travels back.
      ? `{ git bundle create -q "$f" ${ref} --not --remotes ${edits ? '"$start" ' : ""}2>/dev/null || git bundle create -q "$f" ${ref}; } && echo "$f" || exit 1`
      : `git bundle create -q "$f" ${ref} && echo "$f" || exit 1`,
    // A thin bundle needs the commits it leaves out, so a target folder with no Git fetches them from here.
    "git remote get-url origin 2>/dev/null; true",
  ].join("\n");
}

/** Writes `data` to `~/file` in `UPLOAD_PART` pieces, since sandbox proxies drop requests over about 8 MB. */
export async function uploadInParts(client: CloudroomClient, file: string, data: Buffer, signal?: AbortSignal): Promise<void> {
  for (let offset = 0; offset < data.length; offset += UPLOAD_PART) {
    const part = new Uint8Array(data.subarray(offset, offset + UPLOAD_PART));
    // Each part overwrites its own place and the file never grows past `data`, so a send that runs late or twice
    // rewrites the same bytes. A busy or waking sandbox refuses for a few seconds: resend unless the caller gave up (#1314).
    const send = (wait?: AbortSignal) => client.runOnVm({ command: `f=~/${file} && mkdir -p ~/.cache/cloudroom && dd of="$f" bs=${UPLOAD_PART} seek=${offset / UPLOAD_PART} conv=notrunc && truncate -s ${data.length} "$f"` }, wait, part);
    const result = await retry(() => { signal?.throwIfAborted(); return send(signal ?? AbortSignal.timeout(PIECE_TIMEOUT)); });
    if (result.code !== 0) throw new Error(Buffer.from(result.stderr, "hex").toString().trim() || "The upload failed.");
  }
}

/** Puts the source's code in the fork's folder once its project copy landed. Returns why it could not, or null. */
export async function landForkCode(client: CloudroomClient, started: { sessionId: string; transfer: string; code: Promise<Code | Error | null> | null }, stop?: AbortSignal): Promise<string | null> {
  const code = await started.code;
  if (!code) return "The source thread's code was not copied, since it has no project folder.";
  try {
    if (code instanceof Error) throw code;
    const landedCommit = await applyForkCode(client, (await client.sessionWorkspace(started.sessionId)).path, started.transfer, code, stop);
    const baseCommit = landedCommit ?? code.local?.commit;
    if (code.local && baseCommit && started.transfer.startsWith("child_")) {
      const childId = started.transfer.slice("child_".length);
      if (/^[A-Za-z0-9_-]+$/u.test(childId)) {
        await git(code.local.repo, ["update-ref", `refs/cloudroom/${childId}-base`, baseCommit]);
      }
    }
    return null;
  } catch (error) {
    // A failed upload, or a dropped landing whose shell never reached its `rm`, leaves the archive behind.
    if (!(code instanceof Error)) await vm(client, removeTransfer(started.transfer), AbortSignal.timeout(CLEANUP_TIMEOUT)).catch(() => {});
    return `The source thread's code could not be copied: ${error instanceof Error ? error.message : String(error)}.`;
  }
}

/** Moves the fork's branch to the source's commit and leaves the source's uncommitted changes uncommitted, unless
 *  the folder already has changes. A folder with no Git repository gets one. Plain files go on top of a GitHub clone
 *  and delete only symlinks in their way; with no clone they replace the folder's files, so files the source deleted are gone here too;
 *  dependencies, build output and `.cloudroom` stay. */
async function applyForkCode(client: CloudroomClient, workspace: string, id: string, code: Code, stop?: AbortSignal): Promise<string | undefined> {
  const files = isFiles(code.data);
  const file = `.cache/cloudroom/${id}.${files ? "tgz" : "bundle"}`;
  let data = code.data;
  await uploadInParts(client, file, data);
  if (files) {
    const skipped = [...SKIPPED, ".cloudroom"].map(quote).join(" ");
    // On a GitHub clone, the source's .env files arrive untracked, so a commit that adds one is refused (#2824).
    await vm(client, `mkdir -p ${quote(workspace)} && cd ${quote(workspace)} && python3 -I -c ${quote(PRUNE)} . ~/${file} ${skipped} && tar -xzf ~/${file}; code=$?; rm -f ~/${file}; [ $code = 0 ] && git ls-files -z --others --exclude-standard 2>/dev/null | ${guard(workspace)}; exit $code`, AbortSignal.timeout(PIECE_TIMEOUT));
    return undefined;
  }
  // Past the copy deadline, `files wait` said failed and the agent may have committed: no reset (#2023).
  const land = () => stop?.aborted ? Promise.reject(new Error("The copy deadline passed, so it was not reset")) : client.runOnVm({
    command: [
      // The child of a project not on GitHub, or whose clone failed, has no repository yet.
      // Never on the default branch, so a push can't reach the user's main; the app renames it to the thread's room/ branch.
      `cd ${quote(workspace)} && { git rev-parse --git-dir >/dev/null 2>&1 || { git init -q && git symbolic-ref HEAD refs/heads/cloudroom/${id}; }; } || { rm -f ~/${file}; exit 1; }`,
      code.origin ? `git remote get-url origin >/dev/null 2>&1 || git remote add origin ${quote(code.origin)}` : "",
      // Never reset over work the agent already did here: keep it and say why the code was not copied.
      `if git rev-parse -q --verify HEAD >/dev/null && ! git diff --quiet HEAD; then echo 'The folder already had changes, so they were kept and the code was not copied in' >&2; rm -f ~/${file}; exit 1; fi`,
      // A thin bundle leaves out commits the source's remote has: fetch them, or ask for a complete bundle.
      `git bundle verify -q ~/${file} >/dev/null 2>&1 || GIT_TERMINAL_PROMPT=0 git fetch -q origin >/dev/null 2>&1; git bundle verify -q ~/${file} >/dev/null 2>&1 || { rm -f ~/${file}; exit ${MISSING_HISTORY}; }`,
      `git fetch -q ~/${file} refs/cloudroom/${code.ref} && git reset -q --hard FETCH_HEAD && git reset -q --soft HEAD~1 && git read-tree -m HEAD && git update-ref ${START_REF} FETCH_HEAD`,
      // The source's new .env files arrive untracked, so a commit that adds one is refused (#2824).
      `code=$?; rm -f ~/${file}; [ $code = 0 ] && git diff-tree -r -z --name-only --no-renames --diff-filter=A HEAD FETCH_HEAD | ${guard(workspace)}; exit $code`,
    ].join("\n"),
    stdin: "",
  }, AbortSignal.timeout(PIECE_TIMEOUT));
  let result = await land();
  if (result.code === MISSING_HISTORY && code.full) {
    data = await code.full();
    await uploadInParts(client, file, data);
    result = await land();
  }
  if (result.code !== 0 || result.truncated)
    throw new Error(Buffer.from(result.stderr, "hex").toString().trim() || (result.code === MISSING_HISTORY ? "It needs Git history this sandbox could not fetch" : `Cloud command failed (${result.code})`));
  return bundleHead(data, code.ref);
}

const guard = (workspace: string) => `bash -c ${quote(ENV_GUARD)} guard ${quote(workspace)}`;
