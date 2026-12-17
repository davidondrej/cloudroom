import { createReadStream, createWriteStream } from "node:fs";
import { lstat, readdir, rm, stat } from "node:fs/promises";
import { request } from "node:https";
import { basename, extname, join, relative, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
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
  ".txt": "text/plain", ".xml": "application/xml", ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime",
};

type SiteSummary = { slug: string; url: string; visibility: string; status: string };
export type LocalFile = { rel: string; full: string; size: number; contentType: string };

const mimeFor = (filePath: string) => MIME[extname(filePath).toLowerCase()] ?? "application/octet-stream";

/** Sends `body` to the website as this account, through the app's server. */
export async function callAccount<T>(baseUrl: string, path: string, body: Record<string, unknown>): Promise<T> {
  const res = await cliFetch(`${baseUrl}/api/v1/cloudroom/account/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as { message?: string; error?: string } & T;
  if (!res.ok) throw new Error(data.message ?? data.error ?? `Cloudroom ${path} request failed (HTTP ${res.status})`);
  return data;
}
const callHosting = <T>(baseUrl: string, body: Record<string, unknown>, product: "hosting" | "storage" = "hosting") => callAccount<T>(baseUrl, product, body);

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
      out.push({ rel, full, size: info.size, contentType: mimeFor(full) });
    }
  }
}

/** Streams the file from disk, so a 5 GB video never sits in memory. A dropped or stalled upload starts over twice. */
async function uploadToR2(url: string, fullPath: string, contentType: string, retries = 2): Promise<void> {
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

type StorageOptions = JsonOutputOptions & { site?: string; key?: string; out?: string; replace?: boolean };
type StorageReply = { key: string; text: string; url: string; uploadUrl: string; contentType: string };

/** The user's own private files (docs/scopes/storage-offering.md). With `--site`, a hosted website's public ones. */
export function registerStorageCommands(program: Command, getUrl: () => string): void {
  const storage = program.command("storage").description("Store private files up to 5 GB each, and pay only for what you store");
  const call = (action: string, opts: StorageOptions, body: Record<string, unknown> = {}) =>
    callHosting<StorageReply>(getUrl(), { action: `storage-${action}`, slug: opts.site, ...body }, opts.site ? "hosting" : "storage");
  const print = (opts: StorageOptions, reply: StorageReply) => { if (!outputJson(opts, reply)) console.log(reply.text); };
  const add = (usage: string, description: string, run: (arg: string, opts: StorageOptions) => Promise<StorageReply>) =>
    storage.command(usage).description(description).option("--json", "Print JSON")
      .action(action(async (...args: unknown[]) => { const opts = args.at(-2) as StorageOptions; print(opts, await run(String(args[0]), opts)); }));
  const SITE = ["--site <slug>", "Use a hosted website's public files instead"] as const;

  add("put <file>", "Upload a file", async (file, opts) => {
    const full = resolve(file), info = await stat(full);
    if (!info.isFile()) throw new Error(`Not a file: ${file}`);
    const init = await call("init", opts, { key: opts.key ?? basename(full), size: info.size, contentType: mimeFor(full), replace: opts.replace });
    await uploadToR2(init.uploadUrl, full, init.contentType);
    return call("commit", opts, { key: init.key });
  }).option("--key <name>", "Name to store it under, like clients/acme/cut-1.mp4").option("--replace", "Replace the stored file with this name").option(...SITE);
  add("get <key>", "Download a file", async (key, opts) => {
    const link = await call("link", opts, { key }), out = resolve(opts.out ?? basename(key)), res = await fetch(link.url);
    if (!res.ok || !res.body) throw new Error(`Download failed for ${key} (HTTP ${res.status})`);
    await pipeline(Readable.fromWeb(res.body as never), createWriteStream(out, { flags: "wx" })).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") await rm(out, { force: true });
      throw error;
    });
    return { ...link, text: `Saved ${out}` };
  }).option("--out <path>", "Where to save it (default: its name, in this folder)");
  add("list", "List stored files", (_, opts) => call("list", opts)).option(...SITE);
  add("link <key>", "Print a link that opens a file for 1 hour", (key, opts) => call("link", opts, { key }));
  add("delete <key>", "Delete a file", (key, opts) => call("delete", opts, { key })).option(...SITE);
  add("usage", "Show how much you store and the Cloud Credits it uses", (_, opts) => call("usage", opts));
}
