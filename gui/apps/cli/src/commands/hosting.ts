import { lstat, readdir, readFile, stat } from "node:fs/promises";
import { basename, extname, join, relative, resolve } from "node:path";
import type { Command } from "commander";
import { action } from "../action.js";
import { cliFetch } from "../client.js";
import { outputJson, type JsonOutputOptions } from "./helpers.js";

const IGNORED_DIRS = new Set([".git", "node_modules", ".next", ".cloudroom", ".turbo", ".vercel"]);
const UPLOAD_CONCURRENCY = 6;
const MIME: Record<string, string> = {
  ".html": "text/html", ".htm": "text/html", ".js": "text/javascript", ".mjs": "text/javascript",
  ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png",
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif",
  ".ico": "image/x-icon", ".woff2": "font/woff2", ".woff": "font/woff", ".pdf": "application/pdf",
  ".txt": "text/plain", ".xml": "application/xml", ".mp4": "video/mp4", ".webm": "video/webm",
};

type SiteSummary = { slug: string; url: string; visibility: string; status: string };
type LocalFile = { rel: string; full: string; size: number; contentType: string };

const mimeFor = (filePath: string) => MIME[extname(filePath).toLowerCase()] ?? "application/octet-stream";

async function callHosting<T>(baseUrl: string, body: Record<string, unknown>): Promise<T> {
  const res = await cliFetch(`${baseUrl}/api/v1/cloudroom/account/hosting`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as { message?: string; error?: string } & T;
  if (!res.ok) throw new Error(data.message ?? data.error ?? `Hosting request failed (HTTP ${res.status})`);
  return data;
}

async function isDir(p: string): Promise<boolean> {
  return stat(p).then((s) => s.isDirectory(), () => false);
}

async function isFile(p: string): Promise<boolean> {
  return stat(p).then((s) => s.isFile(), () => false);
}

async function resolveDeployDir(dirArg?: string): Promise<string> {
  if (dirArg) {
    const abs = resolve(dirArg);
    if (!(await isDir(abs))) throw new Error(`Directory not found: ${dirArg}`);
    return abs;
  }
  for (const candidate of ["dist", "build", "out"]) {
    const abs = resolve(candidate);
    if (await isDir(abs)) return abs;
  }
  if (await isFile(resolve("index.html"))) return resolve(".");
  throw new Error("No build folder found (checked dist/, build/, out/, and ./index.html). Pass a directory: room-cli deploy <dir>.");
}

async function collectFiles(root: string, dir: string, out: LocalFile[]): Promise<void> {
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
      out.push({ rel, full, size: info.size, contentType: mimeFor(full) });
    }
  }
}

async function uploadToR2(url: string, fullPath: string, contentType: string): Promise<void> {
  const bytes = await readFile(fullPath);
  const res = await fetch(url, {
    method: "PUT",
    headers: { "content-type": contentType, "content-length": String(bytes.byteLength) },
    body: bytes,
  });
  if (!res.ok) throw new Error(`Upload failed for ${basename(fullPath)} (HTTP ${res.status})`);
}

async function uploadAll(items: { uploadUrl: string; full: string; contentType: string }[]): Promise<void> {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(UPLOAD_CONCURRENCY, items.length) }, async () => {
    while (cursor < items.length) {
      const item = items[cursor++]!;
      await uploadToR2(item.uploadUrl, item.full, item.contentType);
    }
  });
  await Promise.all(workers);
}

export function registerDeployCommands(program: Command, getUrl: () => string): void {
  const deploy = program
    .command("deploy [dir]")
    .description("Deploy a static web app to *.cloudroom.page (private by default)")
    .option("--name <slug>", "Custom subdomain on cloudroom.page")
    .option("--slug <slug>", "Alias for --name")
    .option("--public", "Publish publicly instead of private (only when asked)")
    .option("--json", "Print JSON")
    .action(action(async (dir: string | undefined, opts: JsonOutputOptions & { name?: string; slug?: string; public?: boolean }) => {
      const root = await resolveDeployDir(dir);
      const files: LocalFile[] = [];
      await collectFiles(root, root, files);
      if (!files.length) throw new Error(`No deployable files found in ${root}`);

      const init = await callHosting<{ siteId: string; deployId: string; uploads: { path: string; uploadUrl: string; contentType: string }[] }>(
        getUrl(),
        {
          action: "deploy-init",
          slug: opts.name ?? opts.slug,
          public: Boolean(opts.public),
          files: files.map((f) => ({ path: f.rel, size: f.size, contentType: f.contentType })),
        },
      );
      const byPath = new Map(files.map((f) => [f.rel, f.full]));
      await uploadAll(init.uploads.map((u) => {
        const full = byPath.get(u.path);
        if (!full) throw new Error(`Missing local file: ${u.path}`);
        return { uploadUrl: u.uploadUrl, full, contentType: u.contentType };
      }));
      const commit = await callHosting<{ site: SiteSummary; files: number }>(getUrl(), {
        action: "deploy-commit",
        siteId: init.siteId,
        deployId: init.deployId,
        public: Boolean(opts.public),
        ...(process.env.ROOM_THREAD_ID ? { thread: process.env.ROOM_THREAD_ID } : {}),
      });
      if (!outputJson(opts, commit)) console.log(`${commit.site.url} (${commit.site.visibility}, ${commit.files} files)`);
    }));

  deploy.command("list").description("List your hosted sites").option("--json", "Print JSON").action(
    action(async (opts: JsonOutputOptions) => {
      const res = await callHosting<{ sites: SiteSummary[] }>(getUrl(), { action: "list" });
      if (outputJson(opts, res)) return;
      if (!res.sites.length) { console.log("No hosted sites yet. Run `room-cli deploy` to publish one."); return; }
      for (const s of res.sites) console.log(`${s.slug}  ${s.visibility}  ${s.status}  ${s.url}`);
    }),
  );

  for (const vis of ["public", "private"] as const) {
    deploy.command(`${vis} <slug>`).description(`Make a hosted site ${vis}`).option("--json", "Print JSON").action(
      action(async (slug: string, opts: JsonOutputOptions) => {
        const res = await callHosting<{ site: SiteSummary }>(getUrl(), { action: "set-visibility", slug, visibility: vis });
        if (!outputJson(opts, res)) console.log(`${res.site.url} is now ${vis}`);
      }),
    );
  }

  deploy.command("rename <oldSlug> <newSlug>").description("Rename a hosted site's subdomain").option("--json", "Print JSON").action(
    action(async (slug: string, newSlug: string, opts: JsonOutputOptions) => {
      const res = await callHosting<{ site: SiteSummary }>(getUrl(), { action: "rename", slug, newSlug });
      if (!outputJson(opts, res)) console.log(`Renamed to ${res.site.url}`);
    }),
  );

  deploy.command("delete <slug>").description("Delete a hosted site and all its files").option("--json", "Print JSON").action(
    action(async (slug: string, opts: JsonOutputOptions) => {
      const res = await callHosting<{ deleted: string }>(getUrl(), { action: "delete", slug });
      if (!outputJson(opts, res)) console.log(`Deleted ${res.deleted}`);
    }),
  );
}

export function registerStorageCommands(program: Command, getUrl: () => string): void {
  const storage = program.command("storage").description("Upload and manage hosted app files on *.cloudroom.page");

  storage.command("put <file>").description("Upload an asset file and print its hosted URL")
    .option("--site <slug>", "Target hosted site slug")
    .option("--key <path>", "Storage path inside /_storage/")
    .option("--json", "Print JSON")
    .action(action(async (file: string, opts: JsonOutputOptions & { site?: string; key?: string }) => {
      const full = resolve(file);
      const info = await stat(full);
      if (!info.isFile()) throw new Error(`Not a file: ${file}`);
      const key = opts.key ?? basename(full);
      const contentType = mimeFor(full);
      const init = await callHosting<{ slug: string; key: string; contentType: string; uploadUrl: string }>(getUrl(), {
        action: "storage-init", slug: opts.site, key, size: info.size, contentType,
      });
      await uploadToR2(init.uploadUrl, full, init.contentType);
      const commit = await callHosting<{ url: string }>(getUrl(), {
        action: "storage-commit", slug: init.slug, key: init.key,
      });
      if (!outputJson(opts, commit)) console.log(commit.url);
    }));

  storage.command("list").description("List stored app files").option("--site <slug>", "Target hosted site slug").option("--json", "Print JSON").action(
    action(async (opts: JsonOutputOptions & { site?: string }) => {
      const res = await callHosting<{ files: { key: string; size: number; url: string }[] }>(getUrl(), { action: "storage-list", slug: opts.site });
      if (outputJson(opts, res)) return;
      if (!res.files.length) { console.log("No stored files."); return; }
      for (const f of res.files) console.log(`${f.key}  ${f.size} bytes  ${f.url}`);
    }),
  );

  storage.command("delete <key>").description("Delete a stored app file").option("--site <slug>", "Target hosted site slug").option("--json", "Print JSON").action(
    action(async (key: string, opts: JsonOutputOptions & { site?: string }) => {
      const res = await callHosting<{ deleted: string }>(getUrl(), { action: "storage-delete", slug: opts.site, key });
      if (!outputJson(opts, res)) console.log(`Deleted ${res.deleted}`);
    }),
  );
}
