import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, extname, isAbsolute, parse } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { lookupMimeType } from "@cloudroom/config/mime-types";
import { openThreadFile, uploadToStorage, type StoragePlace } from "@cloudroom/config/site-files";
import { getEnvironment, getProject, getProjectSourceByHost, listStoredEventRows } from "@cloudroom/db";
import { PERSONAL_PROJECT_ID, STORED_FILE_LIMIT_BYTES, storedFileKey } from "@cloudroom/domain";
import { isPathWithinDirectory } from "@cloudroom/process-utils";
import type { AttachmentBatchSave, ThreadFileSave } from "@cloudroom/sdk";
import { z } from "zod";
import { ApiError } from "../../errors.js";
import type { AppDeps } from "../../types.js";
import { isColocatedPrimaryHost } from "../hosts/local-file-stream.js";
import { requirePublicThread } from "../lib/entity-lookup.js";
import {
  projectAttachmentDir,
  resolveAttachmentPath,
  uploadedAttachmentName,
} from "../projects/attachments.js";
import { threadOutputText } from "../threads/thread-data.js";
import { CloudroomError } from "./client.js";
import { cloudroom } from "./commands.js";
import { retry } from "./project-copy.js";
import { isCloudThread, publicError } from "./protocol.js";
import { hostingRequest, quote } from "./thread-site.js";

// The file preview's Save card (docs/scopes/storage-offering.md#save-card): puts a chat's file into the account's cloud
// storage, as `room-cli storage put` does for an agent. Its bytes go straight to R2, from this computer or from the
// thread's sandbox. A full Cloud disk's "Move to Cloud Storage" (#full-disk there) is the same upload, and then the
// sandbox's copy goes.

type Thread = ReturnType<typeof requirePublicThread>;
type Version = { size: number; changedAt: number };
/** `sent`: these bytes went up from here, so the copy at `key` is this file and not another one with its name and size. */
type Stored = { version: Version | null; key: string | null; sent: boolean };
/** `move`: the sandbox's copy goes once the file is stored. */
type Uploading = Stored & { percent: number; move: boolean };
/** Each file's upload, or how its last one ended. An app restart forgets them. */
const saves = new Map<string, Uploading | (Stored & { error: string | null })>();
const idOf = (threadId: string, path: string) => `${threadId}\0${path}`;

/** As long as Core lets a kept command run. */
const UPLOAD_MS = 15 * 60_000;
export const savePathSchema = z.string().max(4096).refine((path) => isAbsolute(path) && !path.includes("\0"));

/** The thread's folders on this computer, or null when its files are on another one. */
function foldersOf(deps: AppDeps, thread: Thread): string[] | null {
  const environment = thread.environmentId ? getEnvironment(deps.db, thread.environmentId) : null;
  if (!environment?.path || !isColocatedPrimaryHost(deps, environment.hostId)) return null;
  const project = getProjectSourceByHost(deps.db, thread.projectId, environment.hostId)?.path;
  return project ? [environment.path, project] : [environment.path];
}

/** The file as it is now. Null when it isn't there or can't be read. Never wakes a sandbox. */
async function versionOf(deps: AppDeps, thread: Thread, path: string): Promise<Version | null> {
  try {
    if (isCloudThread(thread)) {
      const found = await cloudroom(deps).runInCheckout(thread.id, `[ -f ${quote(path)} ] && stat -Lc '%s %Y' -- ${quote(path)}`);
      const [size = NaN, seconds = NaN] = found.toString().split(" ").map(Number);
      return Number.isSafeInteger(size) ? { size, changedAt: seconds * 1000 } : null;
    }
    const info = foldersOf(deps, thread) && await stat(path, { bigint: true });
    return info && info.isFile() ? { size: Number(info.size), changedAt: Number(info.mtimeMs) } : null;
  } catch {
    return null;
  }
}

export async function saveState(deps: AppDeps, threadId: string, path: string): Promise<ThreadFileSave> {
  const thread = requirePublicThread(deps.db, threadId), id = idOf(threadId, path), before = saves.get(id);
  const now = before && "percent" in before ? null : await versionOf(deps, thread, path);
  // An upload can start or end while the file is read.
  const save = saves.get(id), size = now?.size ?? save?.version?.size ?? null;
  if (save && "percent" in save) return { size, percent: save.percent, key: null, error: null };
  // The agent changed it since, so there is a new version to save. A sleeping sandbox can't change one.
  const changed = now && save?.version && (now.size !== save.version.size || now.changedAt !== save.version.changedAt);
  return { size, percent: null, key: (!changed && save?.key) || null, error: save?.error ?? null };
}

/** `move` also takes the file out of its Cloud sandbox, to free the disk. */
export function startSave(deps: AppDeps, threadId: string, path: string, move = false): ThreadFileSave {
  const thread = requirePublicThread(deps.db, threadId), id = idOf(threadId, path), last = saves.get(id);
  if (move && !isCloudThread(thread)) throw new ApiError(400, "not_in_cloud", "Only a Cloud thread's file can be moved.");
  // A second click, or another window, follows the upload under way.
  if (last && "percent" in last) {
    last.move ||= move;
    return { size: last.version?.size ?? null, percent: last.percent, key: null, error: null };
  }
  const save: Uploading = { version: last?.version ?? null, key: last?.key ?? null, sent: last?.sent ?? false, percent: 0, move };
  saves.set(id, save);
  const end = (error: string | null) => { saves.set(id, { version: save.version, key: save.key, sent: save.sent, error }); };
  void upload(deps, thread, path, save).then(async (key) => {
    save.key = key;
    if (save.move) await takeOut(deps, threadId, path, save);
    end(null);
  }).catch((error: unknown) => {
    // A CloudroomError says why a sandbox can't wake, like no credits.
    const reason = error instanceof ApiError || error instanceof CloudroomError ? error.message : null;
    if (reason === null) deps.logger.warn({ err: error, threadId }, "A file could not be saved to cloud storage");
    end(reason ?? (save.key ? "The file is in Cloud Storage, but it could not leave the disk. Try again." : "The file did not upload. Try again."));
  });
  return { size: save.version?.size ?? null, percent: 0, key: null, error: null };
}

/** Every file a process has open. */
const OPEN_FILES = String.raw`find /proc/[0-9]*/fd -type l -printf '%l\n' 2>/dev/null`;

/** Big files on the checkout's disk, each after its size. Not one Git tracks, or one that is open. Writes nothing: the disk
 *  can be full. */
const BIG_FILES = String.raw`disk=$(stat -c %d .)
open=$(${OPEN_FILES})
find "$PWD" "$HOME" /repos /tmp -xdev \( -name .git -o -name node_modules -o -path "$HOME/.*" \) -prune -o -type f -size +500000000c -size -${STORED_FILE_LIMIT_BYTES + 1}c -printf '%D %s %p\n' 2>/dev/null | sort -u | while read -r on size path; do
  [ "$on" = "$disk" ] && ! printf '%s\n' "$open" | grep -qxF -- "$path" && ! git -C "$(dirname "$path")" ls-files --error-unmatch -- "$path" >/dev/null 2>&1 && echo "$size $path"
done
true`;

/** Finished work. A database or a model can be as big, but an app may need it where it is. */
const RESULT = /\.(?:mov|mp4|m4v|mkv|webm|avi|mxf|wav|aiff?|flac|psd|tiff?|zip|tar|tgz|gz|zst|7z|pdf|csv)$/i;

/** The file to offer on a low Cloud disk: a result the agent told the user about, so never junk. Null when there is none.
 *  As few as needed: the smallest that ends the warning (at 24% free, web/lib/sandbox/runtime.ts), or else the biggest.
 *  Never wakes a sandbox. */
export async function movableFile(deps: AppDeps, threadId: string): Promise<{ path: string; size: number } | null> {
  const thread = requirePublicThread(deps.db, threadId), disk = cloudroom(deps).threadStatus(threadId)?.disk;
  if (!isCloudThread(thread) || !disk) return null;
  const found = await cloudroom(deps).runInCheckout(threadId, BIG_FILES).then(String, (error: unknown) => { throw new ApiError(503, "cloud_files_unread", publicError(error)); });
  const said = found && listStoredEventRows(deps.db, { threadId, types: ["item/completed"], itemKinds: ["agentMessage"], order: "desc", limit: 100 }).map(threadOutputText).join("\n");
  // The whole name: export.csv isn't named by final_export.csv.
  const named = (name: string) => said.split(name).some((before, at, parts) => at < parts.length - 1 && !/[\w-]$/.test(before) && !/^[\w-]/.test(parts[at + 1]!));
  const results = found.split("\n").map((line) => ({ size: Number(line.split(" ", 1)[0]), path: line.slice(line.indexOf(" ") + 1) })).filter(({ path }) => RESULT.test(path));
  // Two files with one name are told apart by their folder.
  const files = results.filter(({ path }) => named(results.filter((other) => basename(other.path) === basename(path)).length > 1 ? path.split("/").slice(-2).join("/") : basename(path)))
    .sort((a, b) => a.size - b.size);
  const total = disk.totalBytes ?? 0, free = total - (disk.usedBytes ?? 0);
  return files.find(({ size }) => free + size >= Math.min(total * 0.24, 13.2e9)) ?? files.at(-1) ?? null;
}

/** A moved file leaves the sandbox, unless it changed since its upload began or something is using it. A note takes its
 *  place, so an agent that looks for the file finds out where it went. */
async function takeOut(deps: AppDeps, threadId: string, path: string, { version, key, sent }: Stored): Promise<void> {
  // As when the move joined a save that found a file like it in storage. The next try sends this one.
  if (!version || !key || !sent) throw new Error("The stored file may be another one");
  const file = quote(path), note = `Moved to Cloud Storage to free up disk space. Get it back: room-cli storage get ${quote(key)} --out ${file}`;
  const { code } = await cloudroom(deps).runOnVm({ command: `[ "$(stat -Lc '%s %Y' -- ${file})" = '${version.size} ${version.changedAt / 1000}' ] && ! ${OPEN_FILES} | grep -qxF -- ${file} && rm -- ${file} && { echo ${quote(note)} >${quote(`${path}.moved.txt`)} || true; }` }, threadId, AbortSignal.timeout(30_000));
  if (code !== 0) throw new ApiError(409, "file_in_use", "The file changed or is in use, so it stays on the disk too.");
  await cloudroom(deps).measureDisk(threadId).catch(() => {});
}

/** Uploads the file and answers its name in storage. */
async function upload(deps: AppDeps, thread: Thread, path: string, save: Uploading): Promise<string> {
  // 100 only once the website counted it.
  const onPercent = (percent: number) => { save.percent = Math.min(99, Math.floor(percent)); };
  if (isCloudThread(thread)) {
    await cloudroom(deps).threadClient(thread.id); // Wakes a sandbox that fell asleep since.
    const version = await versionOf(deps, thread, path);
    if (!version) throw new ApiError(404, "file_missing", "This file is no longer in the sandbox.");
    // The name these bytes went up under before: in a save, or in a move that couldn't finish.
    const sentAs = save.sent && save.version?.size === version.size && save.version.changedAt === version.changedAt ? save.key : null;
    Object.assign(save, { version, key: null, sent: false });
    const key = await store(deps, thread, path, version, async (place) => { await sendFromSandbox(deps, thread.id, path, version.size, place, onPercent); save.sent = true; }, save.move ? sentAs : undefined);
    save.sent ||= key === sentAs;
    return key;
  }
  const folders = foldersOf(deps, thread);
  if (!folders) throw new ApiError(409, "file_elsewhere", "This file is on another computer, so it can’t be saved from here.");
  // The upload runs outside the agent's sandbox, so it follows no link below these (docs/scopes/security.md).
  const root = [...folders, homedir(), tmpdir(), "/tmp"].find((folder) => isPathWithinDirectory(folder, path)) ?? parse(path).root;
  const file = await openThreadFile(root, path);
  if (!file) throw new ApiError(409, "file_linked", "This file moved, or it is a link to another one, so it can’t be saved.");
  try {
    save.version = { size: file.size, changedAt: file.changedAt };
    return await store(deps, thread, path, save.version, (place) => uploadToStorage(place, file, (bytes) => onPercent(bytes / file.size * 100)));
  } finally {
    await file.handle.close();
  }
}

/** Sends the file to its place in storage, unless it is there already. */
async function store(deps: AppDeps, thread: Thread, path: string, version: Version, send: (place: StoragePlace) => Promise<void>, sentAs?: string | null): Promise<string> {
  const { key, upload } = await placeInStorage(deps, thread.projectId, basename(path), version, sentAs);
  if (!upload) return key;
  await send(upload);
  await commitStored(deps, upload, version.size);
  return key;
}

/** Tells the website the whole file was sent. It joins one that went up in parts. */
export async function commitStored(deps: AppDeps, { key, upload }: StoragePlace, size: number): Promise<void> {
  const stored = await hostingRequest<{ size: number }>(deps, { action: "storage-commit", key, upload, size }, "storage");
  if (stored.size !== size) throw new Error("The stored file has another size");
}

/** Takes a name in the project's folder. Another file is never replaced: like Save to Downloads, a taken name gets a
 *  number. A file already in storage, and not changed since, isn't sent again: its `upload` is null. A move deletes the
 *  original, so for one that isn't enough: only the name it went up under before (`sentAs`), if it's still there. */
export async function placeInStorage(deps: AppDeps, projectId: string, name: string, { size, changedAt }: Version, sentAs?: string | null): Promise<{ key: string; upload: StoragePlace | null }> {
  const clean = (text: string) => text.replace(/[\\/\p{Cc}]+/gu, "-");
  const project = projectId === PERSONAL_PROJECT_ID ? undefined : getProject(deps.db, projectId)?.name, file = clean(name);
  const end = extname(file), start = `${project ? `${clean(project)}/` : ""}${file.slice(0, file.length - end.length)}`;
  const ask = <T>(body: Record<string, unknown>) => hostingRequest<T>(deps, body, "storage");
  const init = async (key: string) => ({ key, upload: await ask<StoragePlace>({ action: "storage-init", key, size, contentType: lookupMimeType(file) || "application/octet-stream", parts: true }) });
  return init(`${start}${end}`).catch(async (error: unknown) => {
    if (!(error instanceof ApiError) || error.status !== 409) throw error;
    const { files } = await ask<{ files: { key: string; size: number; modified_at: string }[] }>({ action: "storage-list" });
    const stored = new Map(files.map((each) => [each.key, each]));
    let collisions = 0;
    for (let copy = 1; ; copy++) {
      const key = `${start}${copy === 1 ? "" : `-${copy}`}${end}`, taken = stored.get(key);
      if (!taken) {
        try {
          return await init(key);
        } catch (conflict: unknown) {
          if (!(conflict instanceof ApiError) || conflict.status !== 409 || ++collisions >= 5) throw conflict;
          continue;
        }
      }
      if (taken.size === size && (sentAs === undefined ? Date.parse(taken.modified_at) > changedAt : key === sentAs)) return { key, upload: null };
    }
  });
}

/** The sandbox uploads its own file. */
async function sendFromSandbox(deps: AppDeps, threadId: string, path: string, size: number, { uploadUrl, uploadUrls = [], partBytes = size, contentType }: StoragePlace, onPercent: (percent: number) => void): Promise<void> {
  if (uploadUrl) return sendWhole(deps, threadId, path, uploadUrl, contentType, onPercent);
  // Each part is held in memory, as the disk can be full, and sent again if it drops.
  for (const [index, url] of uploadUrls.entries()) {
    const command = `dd if=${quote(path)} iflag=skip_bytes,count_bytes bs=1M skip=${index * partBytes} count=${partBytes} status=none | curl -gfsS -o /dev/null --speed-time 30 --speed-limit 1 -X PUT -H 'content-type: application/octet-stream' --data-binary @- ${quote(url)}`;
    for (let tries = 1; ; tries++) {
      const failed = await cloudroom(deps).runOnVm({ command }, threadId, AbortSignal.timeout(UPLOAD_MS)).then(({ code }) => (code === 0 ? null : new Error("The sandbox did not upload the file")), (error: unknown) => error);
      if (!failed) break;
      if (tries === 3) throw failed;
    }
    onPercent((index + 1) / uploadUrls.length * 100);
  }
}

/** One request for the whole file. Its progress is read from curl's log, kept in memory: the disk can be full. */
async function sendWhole(deps: AppDeps, threadId: string, path: string, url: string, contentType: string, onPercent: (percent: number) => void): Promise<void> {
  const log = `log=$([ -w /dev/shm ] && echo /dev/shm || echo /tmp)/cloudroom-save-${randomUUID()}`, started = Date.now();
  const run = (command: string, keep = false) => cloudroom(deps).runOnVm({ command: `${log}; ${command}`, keep }, threadId, AbortSignal.timeout(keep ? UPLOAD_MS : 5_000));
  const curl = `curl -gf --progress-bar -o /dev/null --retry 2 --retry-all-errors --speed-time 30 --speed-limit 1 -T ${quote(path)} -H ${quote(`content-type: ${contentType}`)} ${quote(url)}`;
  let lost = false, silent = 0;
  const request = run(`${curl} 2>$log; code=$?; echo $code >$log.end; exit $code`, true).then(({ code }) => code, (error: unknown) => {
    // A proxy can drop a long request. The upload goes on (`keep`), and its log tells how it ends.
    if (Date.now() - started < 20_000) throw error;
    lost = true;
    return undefined;
  });
  try {
    while (silent < 20 && Date.now() - started < UPLOAD_MS) {
      const second = sleep(1_000, undefined);
      let code = await (lost ? second : Promise.race([request, second]));
      if (code === undefined) {
        const seen = await run("cat $log.end 2>/dev/null || tail -c 12 $log").then(({ stdout }) => Buffer.from(stdout, "hex").toString().trim(), () => "");
        const percent = /([\d.]+)%$/.exec(seen)?.[1];
        if (percent) onPercent(Number(percent));
        if (lost) silent = seen ? 0 : silent + 1;
        if (/^\d+$/.test(seen)) code = Number(seen);
      }
      if (code === 0) return;
      if (code !== undefined) break;
    }
    throw new Error("The sandbox did not upload the file");
  } finally {
    void run("rm -f $log $log.end").catch(() => {});
  }
}

// Auto-saving uploaded chat attachments to Cloud Storage (docs/scopes/storage-offering.md#auto-save-uploads).
const saveAttachmentsInputSchema = z
  .object({
    projectId: z.string().min(1).max(200),
    paths: z.array(z.string().min(1).max(1024)).min(1).max(50),
  })
  .strict();

interface AttachmentBatchRecord {
  signature: string;
  state: AttachmentBatchSave;
}

const attachmentBatches = new Map<string, AttachmentBatchRecord>();
const attachmentBatchBySignature = new Map<string, string>();
let attachmentSaveQueue: Promise<void> = Promise.resolve();
const ATTACHMENT_BATCH_TTL_MS = 30 * 60_000;

function snapshotBatch(state: AttachmentBatchSave): AttachmentBatchSave {
  return { ...state, keys: [...state.keys] };
}

function scheduleBatchForget(id: string, signature: string): void {
  setTimeout(() => {
    attachmentBatches.delete(id);
    if (attachmentBatchBySignature.get(signature) === id) {
      attachmentBatchBySignature.delete(signature);
    }
  }, ATTACHMENT_BATCH_TTL_MS).unref();
}

export function saveAttachmentsState(id: string): AttachmentBatchSave {
  const record = attachmentBatches.get(id);
  if (!record) throw new ApiError(404, "not_found", "Upload status is no longer available.");
  return snapshotBatch(record.state);
}

export function startSaveAttachments(deps: AppDeps, input: unknown): AttachmentBatchSave {
  const { projectId, paths } = saveAttachmentsInputSchema.parse(input);
  const unique = [...new Set(paths)].filter((each) => storedFileKey(each) === null);
  const signature = `${projectId}\0${[...unique].sort().join("\0")}`;
  if (unique.length === 0) {
    return { id: "none", percent: null, total: 0, saved: 0, keys: [], error: null };
  }
  const existingId = attachmentBatchBySignature.get(signature);
  const existing = existingId ? attachmentBatches.get(existingId) : undefined;
  if (existing && (existing.state.percent !== null || existing.state.error === null)) {
    return snapshotBatch(existing.state);
  }
  const id = randomUUID();
  const state: AttachmentBatchSave = {
    id,
    percent: 0,
    total: unique.length,
    saved: 0,
    keys: [],
    error: null,
  };
  attachmentBatches.set(id, { signature, state });
  attachmentBatchBySignature.set(signature, id);
  // Bound to the account that sent the files, so a switch while they wait never saves them to the next one.
  const run = Promise.all([cloudroom(deps).sandboxes.bindLogin(), attachmentSaveQueue]).then(([{ signal }]) => uploadAttachmentBatch(deps, projectId, unique, state, signal));
  attachmentSaveQueue = run.catch(() => {});
  void run
    .then(() => {
      state.percent = null;
      scheduleBatchForget(id, signature);
    })
    .catch((error: unknown) => {
      const left = unique.slice(state.saved), type = String(lookupMimeType(left[0] ?? ""));
      const what = left.length > 1 ? `${left.length} files` : type.startsWith("image/") ? "Image" : "File";
      if (!refused(error)) deps.logger.warn({ err: error, projectId }, "Uploaded attachments could not be saved to cloud storage");
      state.percent = null;
      state.error = refused(error) ? error.message : `${what} not saved to Cloud Storage`;
      scheduleBatchForget(id, signature);
    });
  return snapshotBatch(state);
}

/** The website's own no, such as missing credits. Its words say why, and asking again won't help. */
const refused = (error: unknown): error is ApiError | CloudroomError =>
  (error instanceof ApiError || error instanceof CloudroomError) && error.status !== null && error.status < 500;

/** Anything but a refusal, such as a dropped connection, is tried again for about 90 seconds. */
async function uploadAttachmentBatch(
  deps: AppDeps,
  projectId: string,
  paths: readonly string[],
  state: AttachmentBatchSave,
  signal: AbortSignal,
): Promise<void> {
  const root = projectAttachmentDir(deps.config.dataDir, projectId);
  const opened: { file: NonNullable<Awaited<ReturnType<typeof openThreadFile>>>; name: string }[] = [];
  try {
    for (const rel of paths) {
      const resolved = await resolveAttachmentPath(deps.config.dataDir, projectId, rel);
      const file = await openThreadFile(root, resolved);
      if (!file) throw new ApiError(404, "file_missing", "An attached file is no longer on this computer.");
      opened.push({ file, name: uploadedAttachmentName(basename(resolved)) });
    }
    const totalBytes = Math.max(1, opened.reduce((sum, item) => sum + item.file.size, 0));
    let completedBytes = 0;
    for (const { file, name } of opened) {
      const key = await retry(async () => {
        const { key, upload } = await placeInStorage(deps, projectId, name, { size: file.size, changedAt: file.changedAt });
        if (upload) {
          await uploadToStorage(upload, file, (sent) => {
            state.percent = Math.min(99, Math.floor(((completedBytes + sent) / totalBytes) * 100));
          });
          await commitStored(deps, upload, file.size);
        }
        return key;
      }, signal, (error) => !refused(error));
      completedBytes += file.size;
      state.saved += 1;
      state.keys.push(key);
      state.percent = Math.min(99, Math.floor((completedBytes / totalBytes) * 100));
    }
  } finally {
    await Promise.all(opened.map(({ file }) => file.handle.close().catch(() => {})));
  }
}
