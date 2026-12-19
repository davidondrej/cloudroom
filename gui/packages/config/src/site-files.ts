// A website's files on this computer and their upload to R2, for `room-cli deploy`, `room-cli storage` and the Share
// menu's "The site" (docs/scopes/hosting-offering.md).
import { createReadStream } from "node:fs";
import { lstat, readdir, stat } from "node:fs/promises";
import { request } from "node:https";
import { basename, extname, join, relative } from "node:path";
import { pipeline } from "node:stream/promises";

export const IGNORED_DIRS = new Set([".git", "node_modules", ".next", ".cloudroom", ".turbo", ".vercel"]);
const UPLOAD_CONCURRENCY = 6;
const MIME: Record<string, string> = {
  ".html": "text/html", ".htm": "text/html", ".js": "text/javascript", ".mjs": "text/javascript",
  ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png",
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif",
  ".ico": "image/x-icon", ".woff2": "font/woff2", ".woff": "font/woff", ".pdf": "application/pdf",
  ".txt": "text/plain", ".xml": "application/xml", ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime",
};

export type LocalFile = { rel: string; full: string; size: number; changedAt: number; contentType: string };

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

/** Streams the file from disk, so a 5 GB video never sits in memory. A dropped or stalled upload starts over twice. */
export async function uploadToR2(url: string, fullPath: string, contentType: string, retries = 2): Promise<void> {
  const { size } = await stat(fullPath);
  const failure = await new Promise<string | null>((done, reject) => {
    const upload = request(url, { method: "PUT", timeout: 60_000, headers: { "content-type": contentType, "content-length": size } }, (res) => {
      res.resume();
      done(res.statusCode === 200 ? null : `HTTP ${res.statusCode}`);
    });
    upload.on("timeout", () => upload.destroy(new Error("stalled for a minute")));
    upload.on("error", reject); // pipeline stops listening once the file is sent, before R2 answers.
    pipeline(createReadStream(fullPath), upload).catch(reject);
  }).catch((error: unknown) => String(error));
  if (failure && retries > 0) return uploadToR2(url, fullPath, contentType, retries - 1);
  if (failure) throw new Error(`Upload failed for ${basename(fullPath)} (${failure})`);
}

export async function uploadAll(items: { uploadUrl: string; full: string; contentType: string }[]): Promise<void> {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(UPLOAD_CONCURRENCY, items.length) }, async () => {
    while (cursor < items.length) {
      const item = items[cursor++]!;
      await uploadToR2(item.uploadUrl, item.full, item.contentType);
    }
  });
  await Promise.all(workers);
}
