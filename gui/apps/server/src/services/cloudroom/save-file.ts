import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, extname, isAbsolute, parse } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { lookupMimeType } from "@cloudroom/config/mime-types";
import { openThreadFile, uploadToR2 } from "@cloudroom/config/site-files";
import { getEnvironment, getProject, getProjectSourceByHost } from "@cloudroom/db";
import { PERSONAL_PROJECT_ID } from "@cloudroom/domain";
import { isPathWithinDirectory } from "@cloudroom/process-utils";
import type { ThreadFileSave } from "@cloudroom/sdk";
import { z } from "zod";
import { ApiError } from "../../errors.js";
import type { AppDeps } from "../../types.js";
import { isColocatedPrimaryHost } from "../hosts/local-file-stream.js";
import { requirePublicThread } from "../lib/entity-lookup.js";
import { CloudroomError } from "./client.js";
import { cloudroom } from "./commands.js";
import { isCloudThread } from "./protocol.js";
import { hostingRequest, quote } from "./thread-site.js";

// The file preview's Save card (docs/scopes/storage-offering.md#save-card): puts a chat's file into the account's cloud
// storage, as `room-cli storage put` does for an agent. Its bytes go straight to R2, from this computer or from the
// thread's sandbox.

type Thread = ReturnType<typeof requirePublicThread>;
type Version = { size: number; changedAt: number };
type Uploading = { version: Version | null; percent: number };
/** Each file's upload, or how its last one ended. An app restart forgets them. */
const saves = new Map<string, Uploading | { version: Version | null; key: string | null; error: string | null }>();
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

export function startSave(deps: AppDeps, threadId: string, path: string): ThreadFileSave {
  const thread = requirePublicThread(deps.db, threadId), id = idOf(threadId, path), last = saves.get(id);
  // A second click, or another window, follows the upload under way.
  if (last && "percent" in last) return { size: last.version?.size ?? null, percent: last.percent, key: null, error: null };
  const save: Uploading = { version: last?.version ?? null, percent: 0 };
  saves.set(id, save);
  void upload(deps, thread, path, save).then((key) => { saves.set(id, { version: save.version, key, error: null }); }, (error: unknown) => {
    // A CloudroomError says why a sandbox can't wake, like no credits.
    const reason = error instanceof ApiError || error instanceof CloudroomError ? error.message : null;
    if (reason === null) deps.logger.warn({ err: error, threadId }, "A file could not be saved to cloud storage");
    saves.set(id, { version: save.version, key: null, error: reason ?? "The file did not upload. Try again." });
  });
  return { size: save.version?.size ?? null, percent: 0, key: null, error: null };
}

/** Uploads the file and answers its name in storage. */
async function upload(deps: AppDeps, thread: Thread, path: string, save: Uploading): Promise<string> {
  // 100 only once the website counted it.
  const onPercent = (percent: number) => { save.percent = Math.min(99, Math.floor(percent)); };
  if (isCloudThread(thread)) {
    await cloudroom(deps).threadClient(thread.id); // Wakes a sandbox that fell asleep since.
    const version = await versionOf(deps, thread, path);
    if (!version) throw new ApiError(404, "file_missing", "This file is no longer in the sandbox.");
    save.version = version;
    return store(deps, thread, path, version, (url, type) => sendFromSandbox(deps, thread.id, path, url, type, onPercent));
  }
  const folders = foldersOf(deps, thread);
  if (!folders) throw new ApiError(409, "file_elsewhere", "This file is on another computer, so it can’t be saved from here.");
  // The upload runs outside the agent's sandbox, so it follows no link below these (docs/scopes/security.md).
  const root = [...folders, homedir(), tmpdir(), "/tmp"].find((folder) => isPathWithinDirectory(folder, path)) ?? parse(path).root;
  const file = await openThreadFile(root, path);
  if (!file) throw new ApiError(409, "file_linked", "This file moved, or it is a link to another one, so it can’t be saved.");
  try {
    save.version = { size: file.size, changedAt: file.changedAt };
    return await store(deps, thread, path, save.version, (url, type) => uploadToR2(url, file, type, (bytes) => onPercent(bytes / file.size * 100)));
  } finally {
    await file.handle.close();
  }
}

/** Takes a name in the project's folder and sends the file there. Another file is never replaced: like Save to Downloads,
 *  a taken name gets a number. A file already in storage, and not changed since, isn't sent again. */
async function store(deps: AppDeps, thread: Thread, path: string, { size, changedAt }: Version, send: (url: string, contentType: string) => Promise<void>): Promise<string> {
  const project = thread.projectId === PERSONAL_PROJECT_ID ? null : getProject(deps.db, thread.projectId)?.name.replace(/[\\/\p{Cc}]+/gu, "-");
  const name = basename(path), end = extname(name), start = `${project ? `${project}/` : ""}${name.slice(0, name.length - end.length)}`;
  const ask = <T>(body: Record<string, unknown>) => hostingRequest<T>(deps, body, "storage");
  const init = (key: string) => ask<{ key: string; uploadUrl: string; contentType: string }>({ action: "storage-init", key, size, contentType: lookupMimeType(name) || "application/octet-stream" });
  const place = await init(`${start}${end}`).catch(async (error: unknown) => {
    if (!(error instanceof ApiError) || error.status !== 409) throw error;
    const { files } = await ask<{ files: { key: string; size: number; modified_at: string }[] }>({ action: "storage-list" });
    const stored = new Map(files.map((file) => [file.key, file]));
    for (let copy = 1; ; copy++) {
      const key = `${start}${copy === 1 ? "" : `-${copy}`}${end}`, taken = stored.get(key);
      if (!taken) return init(key);
      if (taken.size === size && Date.parse(taken.modified_at) > changedAt) return key;
    }
  });
  if (typeof place === "string") return place;
  await send(place.uploadUrl, place.contentType);
  await ask({ action: "storage-commit", key: place.key });
  return place.key;
}

/** The sandbox uploads its own file. Its progress is read from curl's log. */
async function sendFromSandbox(deps: AppDeps, threadId: string, path: string, url: string, contentType: string, onPercent: (percent: number) => void): Promise<void> {
  const log = `/tmp/cloudroom-save-${randomUUID()}`, started = Date.now();
  const run = (command: string, keep = false) => cloudroom(deps).runOnVm({ command, keep }, threadId, AbortSignal.timeout(keep ? UPLOAD_MS : 5_000));
  const curl = `curl -gf --progress-bar -o /dev/null --retry 2 --retry-all-errors --speed-time 30 --speed-limit 1 -T ${quote(path)} -H ${quote(`content-type: ${contentType}`)} ${quote(url)}`;
  let lost = false, silent = 0;
  const request = run(`${curl} 2>${log}; code=$?; echo $code >${log}.end; exit $code`, true).then(({ code }) => code, (error: unknown) => {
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
        const seen = await run(`cat ${log}.end 2>/dev/null || tail -c 12 ${log}`).then(({ stdout }) => Buffer.from(stdout, "hex").toString().trim(), () => "");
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
    void run(`rm -f ${log} ${log}.end`).catch(() => {});
  }
}
