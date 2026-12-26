import { createWriteStream } from "node:fs";
import { lstat, rm, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Command } from "commander";
import { listSiteFiles, mimeFor, openNamedFile, uploadAll, uploadToStorage, type StoragePlace } from "@cloudroom/config/site-files";
import { action } from "../action.js";
import { cliFetch } from "../client.js";
import { outputJson, type JsonOutputOptions } from "./helpers.js";

type SiteSummary = { slug: string; url: string; visibility: string; status: string };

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

/** What to deploy: a folder you name, followed as named, or one picked here, which must be a real folder in this one.
 *  A link there could be an agent's, pointing at files it may not read. */
async function resolveDeployDir(dirArg?: string): Promise<{ root: string; folder: string }> {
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
  throw new Error("No build folder found (checked dist/, build/, out/, and ./index.html). Pass a directory: room-cli deploy <dir>.");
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
      const { root, folder } = await resolveDeployDir(dir);
      const files = await listSiteFiles(root, folder);
      if (!files.length) throw new Error(`No deployable files found in ${join(root, folder)}`);

      const init = await callHosting<{ siteId: string; deployId: string; uploads: { path: string; uploadUrl: string; contentType: string }[] }>(
        getUrl(),
        {
          action: "deploy-init",
          slug: opts.name ?? opts.slug,
          public: Boolean(opts.public),
          files: files.map((f) => ({ path: f.rel, size: f.size, contentType: f.contentType })),
        },
      );
      const byPath = new Map(files.map((f) => [f.rel, f]));
      await uploadAll(init.uploads.map((u) => {
        const file = byPath.get(u.path);
        if (!file) throw new Error(`Missing local file: ${u.path}`);
        return { uploadUrl: u.uploadUrl, file, contentType: u.contentType };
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
    // Opened once: the size sent here and the bytes uploaded come from this same file.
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
