import { createWriteStream } from "node:fs";
import { lstat, rm, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import type { Command } from "commander";
import { listSiteFiles, mimeFor, openListedFile, openNamedFile, tarListedFiles, uploadAll, uploadToStorage, type ListedFile, type StoragePlace } from "@cloudroom/config/site-files";
import { action } from "../action.js";
import { cliFetch } from "../client.js";
import { outputJson, type JsonOutputOptions } from "./helpers.js";

type SiteSummary = { slug: string; url: string; visibility: string; status: string; target?: string };
const SERVER_MARKERS = new Set(["server.ts", "server.js", "server.mjs", "app.py", "main.py", "requirements.txt", "pyproject.toml", "next.config.js", "next.config.ts", "next.config.mjs"]);
const SERVER_DEPS = ["next", "express", "fastify", "koa", "hono", "elysia"];
const EXTRA_IGNORED = new Set([".venv", "__pycache__", ".npmrc", ".pypirc", ".ssh", ".aws"]);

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

async function looksLikeServer(files: ListedFile[]): Promise<boolean> {
  if (files.some((f) => SERVER_MARKERS.has(f.rel))) return true;
  const listed = files.find((f) => f.rel === "package.json");
  if (!listed) return false;
  try {
    // The listed file, read from its checked handle like the upload (site-files.ts): never what a link swapped in leads to.
    const { handle } = await openListedFile(listed, true);
    const text = await handle.readFile("utf8").finally(() => handle.close());
    const pkg = JSON.parse(text) as { dependencies?: Record<string, unknown>; scripts?: Record<string, unknown> };
    return SERVER_DEPS.some((d) => typeof pkg.dependencies?.[d] === "string")
      || (typeof pkg.scripts?.start === "string" && pkg.scripts.start.trim().length > 0);
  } catch {
    return false;
  }
}

async function resolveDeployDir(dirArg: string | undefined, staticOnly: boolean): Promise<{ root: string; folder: string }> {
  if (dirArg) {
    const abs = resolve(dirArg);
    if (!(await isDir(abs))) throw new Error(`Directory not found: ${dirArg}`);
    return { root: abs, folder: "." };
  }
  const here = async (name: string) => {
    const found = await lstat(resolve(name)).catch(() => null);
    if (found?.isSymbolicLink()) throw new Error(`${name} is a link. Pass the folder to deploy: room-cli deploy <dir>.`);
    return found;
  };
  for (const folder of ["dist", "build", "out"]) if ((await here(folder))?.isDirectory()) return { root: process.cwd(), folder };
  if ((await here("index.html"))?.isFile()) return { root: process.cwd(), folder: "." };
  if (!staticOnly) {
    for (const marker of [...SERVER_MARKERS, "package.json"]) {
      if ((await here(marker))?.isFile()) return { root: process.cwd(), folder: "." };
    }
  }
  throw new Error("No build or app folder found. Pass a directory: room-cli deploy <dir>.");
}

async function readRuntimeStdin(): Promise<Record<string, string>> {
  if (process.stdin.isTTY) throw new Error("Pipe a JSON object to --env-stdin.");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 32_768) throw new Error("Runtime env exceeds 32 KB.");
    chunks.push(chunk as Buffer);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, string>;
  } catch { /* Never echo secret values in error messages. */ }
  throw new Error("Expected a JSON object on stdin.");
}

// The website's own limit for a deploy (MAX_DEPLOY_BYTES in web/lib/hosting-files.ts).
const MAX_BUNDLE_BYTES = 100 * 1024 * 1024;

/** A full-stack app's source bundle: the .tar.gz the build host unpacks, packed once from the listed files' checked
 *  handles and kept in memory, never on disk: sandboxed agents can write the temp folder, and Codex denies the data
 *  folder's private one even to a command the user approved (docs/scopes/security.md). The upload sends this snapshot,
 *  so a running app's writes during the deploy change nothing. It stops at the website's limit, so memory stays bounded. */
async function packSourceBundle(files: ListedFile[]): Promise<{ chunks: Buffer[]; bytes: number }> {
  const gzip = createGzip(), chunks: Buffer[] = [];
  // A failed read destroys `gzip` with its error, and leaving the loop ends the pack, closing its open file.
  pipeline(Readable.from(tarListedFiles(files)), gzip).catch(() => {});
  let bytes = 0;
  for await (const chunk of gzip as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes > MAX_BUNDLE_BYTES) throw new Error(`Deploy exceeds the ${MAX_BUNDLE_BYTES / 1024 / 1024} MB limit.`);
    chunks.push(chunk);
  }
  return { chunks, bytes };
}

export function registerAppCommands(program: Command, getUrl: () => string): void {
  const app = program.command("app").description("Manage full-stack hosted apps");
  const specs: [string, string, string][] = [
    ["status <slug>", "status", "Show runtime state, tier, sleep policy, and compute usage"],
    ["logs <slug>", "logs", "Show recent app logs without waking a sleeping app"],
    ["env <slug>", "env", "List configured runtime variable names"],
    ["stop <slug>", "stop", "Keep the app offline until resumed"],
    ["resume <slug>", "resume", "Start a stopped or sleeping app"],
    ["restart <slug>", "restart", "Restart the running app process"],
    ["always-on <slug>", "always-on", "Keep the app awake without idle sleep"],
    ["sleep <slug> <minutes>", "sleep", "Sleep after 1–60 idle minutes"],
    ["size <slug> <tier>", "size", "Set VM tier (256m, 512m, 1g, 2g, 4g)"],
  ];
  for (const [usage, op, desc] of specs) {
    app.command(usage).description(desc).option("--json", "Print JSON").action(action(async (...args: unknown[]) => {
      const opts = args.at(-2) as JsonOutputOptions;
      const extra = op === "sleep" ? { minutes: args[1] } : op === "size" ? { size: args[1] } : {};
      const res = await callHosting<{ text: string }>(getUrl(), { action: "app", op, slug: args[0], ...extra });
      if (!outputJson(opts, res)) console.log(res.text);
    }));
  }
}

export function registerDeployCommands(program: Command, getUrl: () => string): void {
  const deploy = program
    .command("deploy [dir]")
    .description("Deploy a static or full-stack app to *.cloudroom.page (private by default)")
    .option("--name <slug>", "Custom subdomain on cloudroom.page")
    .option("--slug <slug>", "Alias for --name")
    .option("--public", "Publish publicly instead of private (only when asked)")
    .option("--static", "Serve files directly as a static site")
    .option("--start <command>", "Run a full-stack server command on $PORT")
    .option("--size <tier>", "VM size tier for full-stack apps (256m, 512m, 1g, 2g, 4g)")
    .option("--sleep <minutes>", "Idle sleep timeout in minutes (1–60)")
    .option("--always-on", "Keep full-stack app running without idle sleep")
    .option("--env-stdin", "Replace runtime variables with a JSON object piped to stdin")
    .option("--json", "Print JSON")
    .action(action(async (dir: string | undefined, opts: JsonOutputOptions & { name?: string; slug?: string; public?: boolean; static?: boolean; start?: string; size?: string; sleep?: string; alwaysOn?: boolean; envStdin?: boolean }) => {
      const explicitServer = Boolean(opts.envStdin || opts.start !== undefined || opts.size !== undefined || opts.sleep !== undefined || opts.alwaysOn);
      if (explicitServer && opts.static) throw new Error("Choose --static or full-stack flags, not both.");
      if (opts.sleep !== undefined && opts.alwaysOn) throw new Error("Choose either --sleep or --always-on.");
      const runtime = opts.envStdin ? await readRuntimeStdin() : undefined;
      const { root, folder } = await resolveDeployDir(dir ?? (explicitServer ? "." : undefined), Boolean(opts.static));
      const baseDir = join(root, folder);
      const files = (await listSiteFiles(root, folder)).filter((f) => !f.rel.split("/").some((p) => EXTRA_IGNORED.has(p)));
      if (!files.length) throw new Error(`No deployable files found in ${baseDir}`);

      const hasHtml = files.some((f) => f.rel === "index.html");
      const detected = !explicitServer && !opts.static && await looksLikeServer(files);
      if (detected && hasHtml) throw new Error("Found both server files and index.html. Pass --start for a full-stack app or --static for static files.");
      const target = explicitServer || detected ? "metal" : "r2";
      const slug = opts.name ?? opts.slug;

      if (target === "metal") {
        const bundle = await packSourceBundle(files);
        const sleep = opts.alwaysOn ? 0 : opts.sleep;
        const init = await callHosting<{ siteId: string; deployId: string; bundleUploadUrl: string }>(getUrl(), {
          action: "deploy-init", target: "metal", slug, public: Boolean(opts.public),
          bundleBytes: bundle.bytes, size: opts.size, sleep, start: opts.start,
        });
        const put = await fetch(init.bundleUploadUrl, {
          method: "PUT", headers: { "content-type": "application/gzip", "content-length": String(bundle.bytes) },
          body: Readable.toWeb(Readable.from(bundle.chunks)) as unknown as BodyInit, duplex: "half",
        } as RequestInit);
        if (!put.ok) throw new Error(`Source upload failed (HTTP ${put.status})`);

        const basePayload = {
          action: "deploy-commit", target: "metal", siteId: init.siteId, deployId: init.deployId,
          public: Boolean(opts.public), size: opts.size, sleep, start: opts.start,
          ...(process.env.ROOM_THREAD_ID ? { thread: process.env.ROOM_THREAD_ID } : {}),
        };
        let commit = await callHosting<{ site?: SiteSummary; pending?: boolean }>(getUrl(), { ...basePayload, runtime });
        for (let attempt = 0; commit.pending; attempt++) {
          if (attempt >= 160) throw new Error("Build timed out.");
          await new Promise((r) => setTimeout(r, 3_000));
          const st = await callHosting<{ pending: boolean }>(getUrl(), { action: "deploy-status", siteId: init.siteId, deployId: init.deployId });
          if (!st.pending) commit = await callHosting<{ site?: SiteSummary; pending?: boolean }>(getUrl(), { ...basePayload, poll: true });
        }
        if (!outputJson(opts, commit) && commit.site) console.log(`${commit.site.url} (${commit.site.visibility}, full-stack)`);
        return;
      }

      const init = await callHosting<{ siteId: string; deployId: string; uploads: { path: string; uploadUrl: string; contentType: string }[] }>(
        getUrl(),
        { action: "deploy-init", target: "r2", slug, public: Boolean(opts.public), files: files.map((f) => ({ path: f.rel, size: f.size, contentType: f.contentType })) },
      );
      const byPath = new Map(files.map((f) => [f.rel, f]));
      await uploadAll(init.uploads.map((u) => {
        const file = byPath.get(u.path);
        if (!file) throw new Error(`Missing local file: ${u.path}`);
        return { uploadUrl: u.uploadUrl, file, contentType: u.contentType };
      }));
      const commit = await callHosting<{ site: SiteSummary; files: number }>(getUrl(), {
        action: "deploy-commit", target: "r2", siteId: init.siteId, deployId: init.deployId, public: Boolean(opts.public),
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
        if (!slug.trim()) throw new Error(`Usage: room-cli deploy ${vis} <slug>`);
        const res = await callHosting<{ site: SiteSummary }>(getUrl(), { action: "set-visibility", slug, visibility: vis });
        if (!outputJson(opts, res)) console.log(`${res.site.url} is now ${vis}`);
      }),
    );
  }

  deploy.command("rename <oldSlug> <newSlug>").description("Rename a hosted site's subdomain").option("--json", "Print JSON").action(
    action(async (slug: string, newSlug: string, opts: JsonOutputOptions) => {
      if (!slug.trim() || !newSlug.trim()) throw new Error("Usage: room-cli deploy rename <old-slug> <new-slug>");
      const res = await callHosting<{ site: SiteSummary }>(getUrl(), { action: "rename", slug, newSlug });
      if (!outputJson(opts, res)) console.log(`Renamed to ${res.site.url}`);
    }),
  );

  deploy.command("delete <slug>").description("Delete a hosted site or app and all its data").option("--json", "Print JSON").action(
    action(async (slug: string, opts: JsonOutputOptions) => {
      if (!slug.trim()) throw new Error("Usage: room-cli deploy delete <slug>");
      const res = await callHosting<{ deleted: string }>(getUrl(), { action: "delete", slug });
      if (!outputJson(opts, res)) console.log(`Deleted ${res.deleted}`);
    }),
  );

  deploy.command("share <slug>")
    .description("Share a private site by email or revocable link")
    .option("--list", "List active shares")
    .option("--email <email>", "Allow a Cloudroom account email to view this private site")
    .option("--link", "Create a secret viewer link (no Cloudroom account needed)")
    .option("--label <text>", "Optional label for a share link")
    .option("--hours <hours>", "Optional expiry in hours for a share link")
    .option("--revoke <id>", "Revoke a share by ID")
    .option("--json", "Print JSON")
    .action(action(async (slug: string, opts: JsonOutputOptions & { list?: boolean; email?: string; link?: boolean; label?: string; hours?: string; revoke?: string }) => {
      const body = opts.email
        ? { action: "share-email", slug, email: opts.email }
        : opts.link
          ? { action: "share-link", slug, label: opts.label, hours: opts.hours }
          : opts.revoke
            ? { action: "share-revoke", slug, shareId: opts.revoke }
            : { action: "share-list", slug };
      const res = await callHosting<{ text: string }>(getUrl(), body);
      if (!outputJson(opts, res)) console.log(res.text);
    }));
}

type StorageOptions = JsonOutputOptions & { site?: string; key?: string; out?: string; replace?: boolean };
type StorageReply = StoragePlace & { text: string; url: string };

/** The user's own private files (docs/scopes/storage-offering.md). With `--site`, a hosted website's public ones. */
export function registerStorageCommands(program: Command, getUrl: () => string): void {
  const storage = program.command("storage").description("Store private files up to 50 GB each, and pay only for what you store");
  const call = (action: string, opts: StorageOptions, body: Record<string, unknown> = {}) =>
    callHosting<StorageReply>(getUrl(), { action: `storage-${action}`, slug: opts.site, ...body }, opts.site ? "hosting" : "storage");
  const print = (opts: StorageOptions, reply: StorageReply) => { if (!outputJson(opts, reply)) console.log(reply.text); };
  const add = (usage: string, description: string, run: (arg: string, opts: StorageOptions) => Promise<StorageReply>) =>
    storage.command(usage).description(description).option("--json", "Print JSON")
      .action(action(async (...args: unknown[]) => { const opts = args.at(-2) as StorageOptions; print(opts, await run(String(args[0]), opts)); }));
  const SITE = ["--site <slug>", "Use a hosted website's public files instead"] as const;

  add("put <file>", "Upload a file", async (file, opts) => {
    const source = await openNamedFile(resolve(file));
    let place: StoragePlace;
    try {
      place = await call("init", opts, { key: opts.key ?? source.name, size: source.size, contentType: mimeFor(source.name), replace: opts.replace, parts: true });
      await uploadToStorage(place, source);
    } finally {
      await source.handle.close();
    }
    return call("commit", opts, { key: place.key, upload: place.upload, size: source.size });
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
