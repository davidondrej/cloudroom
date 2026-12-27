import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { request } from "node:https";
import { PassThrough } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { StoragePlace } from "@cloudroom/config/site-files";
import { formatStoredSize, STORED_FILE_LIMIT_BYTES } from "@cloudroom/domain";
import type { StoredFileStart } from "@cloudroom/sdk";
import { z } from "zod";
import { ApiError } from "../../errors.js";
import type { AppDeps } from "../../types.js";
import { commitStored, placeInStorage } from "./save-file.js";

// A file too big to attach (docs/scopes/storage-offering.md#too-big-to-attach). Its bytes are in the app's page, which
// can't send them to R2 itself, so they pass through here in parts, never on disk. One long request would end after
// Node's 5 minutes, or at Connect's 100 MB. R2 takes up to 5 GB in one go, so a dropped upload starts over, and a bigger
// file goes on from the last of the website's own, larger parts (`partBytes`).

const storedFileSchema = z.object({
  projectId: z.string().min(1).max(200),
  name: z.string().min(1).max(300),
  size: z.number().int().positive().max(STORED_FILE_LIMIT_BYTES, `A file can be up to ${formatStoredSize(STORED_FILE_LIMIT_BYTES)}.`),
  changedAt: z.number(),
}).strict();

/** R2's side of an upload: a request that stays open between parts. */
function openPut(url: string, size: number, contentType: string) {
  const body = new PassThrough({ highWaterMark: 1024 * 1024 });
  const done = new Promise<void>((resolve, reject) => {
    const put = request(url, { method: "PUT", timeout: 60_000, headers: { "content-type": contentType, "content-length": size } }, (res) => {
      res.resume();
      if (res.statusCode === 200) resolve();
      else reject(new Error(`HTTP ${res.statusCode}`));
    });
    put.on("timeout", () => put.destroy(new Error("stalled for a minute")));
    put.on("error", reject); // pipeline stops listening once the file is sent, before R2 answers.
    pipeline(body, put).catch(reject);
  });
  done.catch(() => {}); // The part under way reports it.
  const early = done.then(() => { throw new Error("R2 answered before the whole file was sent"); });
  early.catch(() => {});
  return {
    write: async (chunk: Uint8Array) => { if (!body.write(chunk)) await Promise.race([once(body, "drain"), early]); },
    end: async () => { body.end(); await done; },
    stop: () => { body.destroy(); },
  };
}

interface Upload { place: StoragePlace; size: number; partBytes: number; sent: number; put: ReturnType<typeof openPut> | null }
/** By a random ID. R2's link works for an hour, or a day for parts, and an upload that began in time may take longer. */
const uploads = new Map<string, Upload>();
const FORGET_MS = 24 * 3_600_000;

/** Asks the website for the file's place. It refuses here when the account can't pay, before any byte is sent. */
export async function startStoredFile(deps: AppDeps, input: unknown): Promise<StoredFileStart> {
  const file = storedFileSchema.safeParse(input);
  if (!file.success) throw new ApiError(400, "invalid_request", file.error.issues[0]?.message ?? "This file can’t be stored.");
  const { projectId, name, size, changedAt } = file.data;
  const { key, upload } = await placeInStorage(deps, projectId, name, { size, changedAt });
  const partBytes = upload?.partBytes ?? size;
  if (!upload) return { key, upload: null, partBytes };
  const id = randomUUID();
  uploads.set(id, { place: upload, size, partBytes, sent: 0, put: null });
  setTimeout(() => uploads.delete(id), FORGET_MS).unref();
  return { key, upload: id, partBytes };
}

/** Takes the part that starts at byte `at`. The last one ends the upload, once R2 has the whole file. */
export async function sendStoredFilePart(deps: AppDeps, id: string, at: number, part: AsyncIterable<Uint8Array>): Promise<void> {
  const upload = uploads.get(id);
  if (!upload) throw new ApiError(404, "upload_gone", "This upload has ended. Add the file again.");
  const { place, size, partBytes } = upload, end = Math.min(at - at % partBytes + partBytes, size);
  if (at % partBytes === 0 && at < size) {
    upload.put?.stop();
    upload.put = openPut(place.uploadUrls?.[at / partBytes] ?? place.uploadUrl!, end - at, place.contentType);
    upload.sent = at;
  }
  const { put } = upload;
  if (!put || at !== upload.sent) throw new ApiError(409, "upload_dropped", "The upload was interrupted.");
  try {
    for await (const chunk of part) {
      upload.sent += chunk.length;
      if (upload.sent > end) throw new Error("the file changed while it was uploading");
      await put.write(chunk);
    }
    if (upload.sent < end) return;
    await put.end();
    if (end < size) return;
    if (place.upload) await commitStored(deps, place, size); // Only now do its parts become a file.
  } catch (error) {
    put.stop();
    if (upload.put === put) upload.put = null;
    deps.logger.info({ err: error, sent: upload.sent }, "An upload to cloud storage was interrupted");
    throw new ApiError(502, "upload_dropped", "The upload was interrupted.");
  }
  uploads.delete(id);
  // The file is stored. If this count fails, the website's next one, at most a day later, includes it.
  if (!place.upload) await commitStored(deps, place, size).catch((error: unknown) => deps.logger.warn({ err: error }, "A stored file could not be counted"));
}
