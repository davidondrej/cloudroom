// A website's files on this computer and their upload to R2, for `room-cli deploy`, `room-cli storage`, the Share menu's
// "The site" (docs/scopes/hosting-offering.md) and the file preview's Save card (docs/scopes/storage-offering.md).
import { constants } from "node:fs";
import { lstat, open, readdir, readlink, realpath, type FileHandle } from "node:fs/promises";
import { request } from "node:https";
import { basename, extname, isAbsolute, join, relative, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export const IGNORED_DIRS = new Set([".git", "node_modules", ".next", ".cloudroom", ".turbo", ".vercel"]);
const UPLOAD_CONCURRENCY = 6;
const MIME: Record<string, string> = {
  ".html": "text/html", ".htm": "text/html", ".js": "text/javascript", ".mjs": "text/javascript",
  ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png",
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".avif": "image/avif", ".gif": "image/gif",
  ".ico": "image/x-icon", ".woff2": "font/woff2", ".woff": "font/woff", ".pdf": "application/pdf",
  ".txt": "text/plain", ".xml": "application/xml", ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime",
};

export type LocalFile = { rel: string; full: string; size: number; changedAt: number; contentType: string };
/** A site file as it was listed, so its upload sends this same file or fails. Never sent as JSON, which has no bigint. */
export type ListedFile = LocalFile & { dev: bigint; ino: bigint };
/** A file opened once for its upload: every try reads this handle from its first byte. The caller closes it. */
export type UploadSource = { handle: FileHandle; size: number; name: string };

export const mimeFor = (filePath: string) => MIME[extname(filePath).toLowerCase()] ?? "application/octet-stream";

export async function collectFiles(root: string, dir: string, out: LocalFile[]): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const name = entry.name;
    if (name === ".DS_Store" || name === ".env" || name.startsWith(".env.") || IGNORED_DIRS.has(name)) continue;
    const full = join(dir, name);
    const info = await lstat(full);
    if (info.isSymbolicLink()) continue;
    if (info.isDirectory()) {
      await collectFiles(root, full, out);
    } else if (info.isFile()) {
      const rel = relative(root, full).replaceAll("\\", "/");
      if (rel === "_storage" || rel.startsWith("_storage/") || rel.startsWith("__cloudroom_")) continue;
      out.push({ rel, full, size: info.size, changedAt: info.mtimeMs, contentType: mimeFor(full) });
    }
  }
}

// Sandboxed agents can write a site's folder and swap a link in at any moment, and its upload runs outside every sandbox
// (docs/scopes/security.md). So each file is checked on its open handle: no link anywhere in its path (macOS:
// O_NOFOLLOW_ANY, which Node has no name for, and never with O_NOFOLLOW, or every open fails; Linux: the kernel's own
// path for the handle), a regular file (O_NONBLOCK: a FIFO can't hang the open), and one name, as a hard link can be a
// file the agent may not read (chat-file-copies.ts). Windows has neither check, but no Windows agent sandbox hides a file
// from reads.
const SITE_FILE_FLAGS =
  constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (process.platform === "darwin" ? 0x20000000 : (constants.O_NOFOLLOW ?? 0));
/** What a link, or a file that went away, gives on open: such a file is left out. */
const LEFT_OUT = new Set(["ELOOP", "EMLINK", "ENOENT", "ENOTDIR"]);

class NotASiteFile extends Error {}
const leftOut = (error: unknown) => error instanceof NotASiteFile || LEFT_OUT.has((error as NodeJS.ErrnoException).code ?? "");

async function openSiteFile(full: string) {
  const handle = await open(full, SITE_FILE_FLAGS);
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || info.nlink !== 1n) throw new NotASiteFile(full);
    if (process.platform === "linux" && (await readlink(`/proc/self/fd/${handle.fd}`)) !== full) throw new NotASiteFile(full);
    return { handle, info };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** A site's files in `folder` of `root`, for an upload. `root` is a folder no agent can swap: a thread's own, or one a
 *  person named, which is followed as named. Below it, only regular files with one name that no link leads to count;
 *  anything else is left out, as links always were. `only`: just these files of the folder. */
export async function listSiteFiles(root: string, folder = ".", only?: readonly string[]): Promise<ListedFile[]> {
  const base = await realpath(root), dir = join(base, folder), inside = relative(base, dir);
  if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) throw new Error(`${folder} is not inside ${root}`);
  const found: LocalFile[] = (only ?? []).map((rel) => {
    const full = join(dir, rel), fileInside = relative(dir, full);
    if (fileInside === ".." || fileInside.startsWith(`..${sep}`) || isAbsolute(fileInside)) throw new Error(`${rel} is not inside ${dir}`);
    return { rel, full, size: 0, changedAt: 0, contentType: mimeFor(rel) };
  });
  if (!only) await collectFiles(dir, dir, found);
  const files: ListedFile[] = [];
  for (const file of found) {
    const opened = await openSiteFile(file.full).catch((error: unknown) => {
      if (leftOut(error)) return null;
      throw error;
    });
    if (!opened) continue;
    await opened.handle.close();
    const { size, mtimeMs, dev, ino } = opened.info;
    files.push({ ...file, size: Number(size), changedAt: Number(mtimeMs), dev, ino });
  }
  return files;
}

/** A listed file opened for its upload: still the file listed, reached the same way, or an error. Its size must match
 *  too, as an upload's link is signed for it, unless `anySize`: then it has the size it has now (a log that grew). */
export async function openListedFile(file: ListedFile, anySize = false): Promise<UploadSource> {
  const changed = () => new Error(`${file.rel} changed after it was listed, so it was not uploaded`);
  const { handle, info } = await openSiteFile(file.full).catch((error: unknown) => {
    throw leftOut(error) ? changed() : error;
  });
  if (info.dev !== file.dev || info.ino !== file.ino || (!anySize && info.size !== BigInt(file.size))) {
    await handle.close();
    throw changed();
  }
  return { handle, size: Number(info.size), name: basename(file.full) };
}

/** A file a person named (`room-cli storage put`), opened once and followed as named, as any command does. Its size
 *  goes to the website first, and every upload try then reads this same handle. */
export async function openNamedFile(path: string): Promise<UploadSource> {
  const handle = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error(`Not a file: ${path}`);
    return { handle, size: info.size, name: basename(path) };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** One file of a chat, for the file preview's Save card, opened once. An agent picked its path, so no link below `root`,
 *  a folder no agent can swap, may lead to it. Null when one does, or when the file is gone. */
export async function openThreadFile(root: string, path: string): Promise<(UploadSource & { changedAt: number }) | null> {
  const full = join(await realpath(root), relative(root, path));
  const opened = await openSiteFile(full).catch((error: unknown) => {
    if (leftOut(error)) return null;
    throw error;
  });
  return opened && { handle: opened.handle, size: Number(opened.info.size), name: basename(full), changedAt: Number(opened.info.mtimeMs) };
}

/** `size` bytes of an open file from byte `start`, read by position, or `shorter` as the error. A file stream would close
 *  the handle when a failed try destroys it, even with `autoClose: false`, and the next try needs it. */
async function* bytesOf(handle: FileHandle, start: number, size: number, shorter: string, onSent?: (bytes: number) => void) {
  for (let at = 0; at < size; ) {
    const want = Math.min(65_536, size - at);
    const { bytesRead, buffer } = await handle.read(Buffer.allocUnsafe(want), 0, want, start + at);
    if (bytesRead === 0) throw new Error(shorter);
    at += bytesRead;
    yield buffer.subarray(0, bytesRead);
    onSent?.(at);
  }
}

/** A ustar header, like project-copy.ts's. The PAX header before it holds the real name, long or not ASCII. */
function tarHeader(name: string, type: "0" | "x", size: number, mode: number, mtime: number): Buffer {
  const header = Buffer.alloc(512);
  const octal = (value: number, at: number, length: number) => header.write(`${value.toString(8).padStart(length - 1, "0")}\0`, at, length, "latin1");
  header.write(name, 0, 100, "latin1");
  octal(mode, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(size, 124, 12);
  octal(mtime, 136, 12);
  header.write(`        ${type}`, 148, 9, "latin1");
  header.write("ustar\u000000", 257, 8, "latin1");
  octal(header.reduce((sum, byte) => sum + byte, 0), 148, 7);
  return header;
}
const tarPadding = (size: number) => Buffer.alloc(-size & 511);

/** A PAX record starts with its own length, digits included. */
function paxRecord(key: string, value: string): string {
  const size = Buffer.byteLength(` ${key}=${value}\n`), length = size + String(size).length;
  return `${length + (String(length).length > String(size).length ? 1 : 0)} ${key}=${value}\n`;
}

/** Listed files as one tar, for a full-stack deploy's source bundle. Each is read from one checked handle, as an upload
 *  is, so a file swapped for a link or given a second name after the listing fails the pack instead of packing what the
 *  link leads to. A running app may still write its files: each goes at the size it has when opened, so a growing log
 *  packs that much, as GNU tar does, but one that gets shorter while it is read fails, where tar padded it with zeros. */
export async function* tarListedFiles(files: readonly ListedFile[]): AsyncGenerator<Buffer> {
  for (const file of files) {
    const { handle, size } = await openListedFile(file, true);
    try {
      if (size > 0o77777777777) throw new Error(`${file.rel} is over 8 GB, too big to deploy.`);
      const { mode, mtimeMs } = await handle.stat();
      const pax = Buffer.from(paxRecord("path", file.rel));
      yield Buffer.concat([tarHeader("PaxHeader", "x", pax.length, 0o644, 0), pax, tarPadding(pax.length)]);
      yield tarHeader(file.rel, "0", size, mode & 0o777, Math.max(0, Math.floor(mtimeMs / 1000)));
      yield* bytesOf(handle, 0, size, `${file.rel} got shorter while it was packed. Deploy again.`);
      if (size % 512) yield tarPadding(size);
    } finally {
      await handle.close();
    }
  }
  yield Buffer.alloc(1024);
}

/** Streams an opened file, or one part of it, to R2, so a big video never sits in memory: exactly the size its link was
 *  signed for, from the first byte on every try. A dropped or stalled upload starts over twice. */
export async function uploadToR2(url: string, source: UploadSource, contentType: string, onSent?: (bytes: number) => void, part = { start: 0, size: source.size }, retries = 2): Promise<void> {
  const { handle, name } = source, { start, size } = part;
  if ((await handle.stat()).size !== source.size) throw new Error(`${name} changed while it was uploading`);
  const failure = await new Promise<string | null>((done, reject) => {
    const upload = request(url, { method: "PUT", timeout: 60_000, headers: { "content-type": contentType, "content-length": size } }, (res) => {
      res.resume();
      done(res.statusCode === 200 ? null : `HTTP ${res.statusCode}`);
    });
    upload.on("timeout", () => upload.destroy(new Error("stalled for a minute")));
    upload.on("error", reject); // pipeline stops listening once the file is sent, before R2 answers.
    pipeline(Readable.from(bytesOf(handle, start, size, `${name} changed while it was uploading`, onSent)), upload).catch(reject);
  }).catch((error: unknown) => String(error));
  if (failure && retries > 0) return uploadToR2(url, source, contentType, onSent, part, retries - 1);
  if (failure) throw new Error(`Upload failed for ${name} (${failure})`);
}

/** Where the website puts a file in cloud storage (`storage-init` in web/lib/user-storage.ts): one link, or one for each
 *  `partBytes` of a file over the 5 GB R2 takes in a request. `storage-commit` needs `upload` to join those. */
export type StoragePlace = { key: string; contentType: string; uploadUrl?: string; upload?: string; partBytes?: number; uploadUrls?: string[] };

/** Uploads an opened file to its place in storage. In parts, only one that dropped is sent again. */
export async function uploadToStorage(place: StoragePlace, source: UploadSource, onSent?: (bytes: number) => void): Promise<void> {
  const { contentType, partBytes = source.size, uploadUrls = [place.uploadUrl!] } = place;
  for (const [index, url] of uploadUrls.entries()) {
    const start = index * partBytes;
    await uploadToR2(url, source, contentType, (sent) => onSent?.(start + sent), { start, size: Math.min(partBytes, source.size - start) });
  }
}

/** Uploads listed site files, each from one handle checked to still be the file listed. After a failure no other file
 *  starts, and it returns once the ones under way end. */
export async function uploadAll(items: { uploadUrl: string; file: ListedFile; contentType: string }[]): Promise<void> {
  let cursor = 0, failed = false;
  const workers = Array.from({ length: Math.min(UPLOAD_CONCURRENCY, items.length) }, async () => {
    while (!failed && cursor < items.length) {
      const item = items[cursor++]!;
      try {
        const source = await openListedFile(item.file);
        try {
          await uploadToR2(item.uploadUrl, source, item.contentType);
        } finally {
          await source.handle.close();
        }
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  });
  const failure = (await Promise.allSettled(workers)).find((result) => result.status === "rejected");
  if (failure) throw failure.reason;
}
