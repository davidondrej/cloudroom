// The Share menu's "The site" (docs/scopes/hosting-offering.md#share-menu): finds the website in a thread's folder and
// puts it on cloudroom.page, as `room-cli deploy` does for an agent.
import { createHash } from "node:crypto";
import { glob, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { collectFiles, IGNORED_DIRS, mimeFor, uploadAll, type LocalFile } from "@cloudroom/config/site-files";
import { getEnvironment, getProject } from "@cloudroom/db";
import { PERSONAL_PROJECT_ID } from "@cloudroom/domain";
import type { HostedSite, ThreadSite } from "@cloudroom/sdk";
import { ApiError } from "../../errors.js";
import type { AppDeps } from "../../types.js";
import { isColocatedPrimaryHost } from "../hosts/local-file-stream.js";
import { requirePublicThread } from "../lib/entity-lookup.js";
import { CloudroomError } from "./client.js";
import { cloudroom } from "./commands.js";
import { savedSites, saveSite } from "./hosting-tab.js";
import { isCloudThread } from "./protocol.js";

const BUILDS = ["dist", "build", "out"];
/** Where a build lands, in the project or one of its packages. Node's glob and bash read it alike. */
const BUILT_PAGES = `{,*/,apps/*/,packages/*/}{${BUILDS.join(",")}}/index.html`;
/** All a folder without a build may hold to go online in one click, so notes, data and keys beside the page never do. */
const WEB_FILE = /\.(html?|css|m?js|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|mp4|webm|mp3)$/i;
const isBuild = (folder: string) => BUILDS.includes(basename(folder));

type SiteFile = { path: string; size: number; contentType: string };
type Upload = { path: string; uploadUrl: string; contentType: string };
/** A thread's folder, on this computer or in its Cloud sandbox. */
interface Folder {
  /** The newest page, and whether its source changed after that build. */
  newest(): Promise<{ page: string; builtAt: number; stale: boolean } | null>;
  files(folder: string): Promise<SiteFile[]>;
  upload(folder: string, uploads: Upload[]): Promise<void>;
}

function localFolder(root: string, pages: string[]): Folder {
  const list = async (folder: string) => { const files: LocalFile[] = []; await collectFiles(join(root, folder), join(root, folder), files); return files; };
  return {
    async newest() {
      let page = "", builtAt = 0;
      for await (const found of glob(pages, { cwd: root })) {
        const { mtimeMs } = await stat(join(root, found));
        if (mtimeMs > builtAt) { page = found; builtAt = mtimeMs; }
      }
      if (!page) return null;
      const build = dirname(page);
      const stale = isBuild(build) && (await list(dirname(build))).some((file) => file.changedAt > builtAt && !file.rel.startsWith(`${basename(build)}/`) && !file.rel.endsWith(".log"));
      return { page, builtAt, stale };
    },
    files: async (folder) => (await list(folder)).map(({ rel, size, contentType }) => ({ path: rel, size, contentType })),
    upload: (folder, uploads) => uploadAll(uploads.map((upload) => ({ ...upload, full: join(root, folder, upload.path) }))),
  };
}

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
function cloudFolder(run: (script: string, stdin?: Buffer) => Promise<Buffer>, pages: string[]): Folder {
  const ignored = [...IGNORED_DIRS].map((name) => `-name ${name}`).join(" -o ");
  return {
    async newest() {
      const [found = "", changed] = (await run(`f=$(ls -t ${pages.join(" ")} 2>/dev/null | head -n1); [ -n "$f" ] || exit 0
stat -c '%Y %n' "$f"; build=$(dirname "$f"); from=$(dirname "$build"); name=$(basename "$build")
case $name in ${BUILDS.join("|")}) find "$from" \\( ${ignored} -o -path "$from/$name" \\) -prune -o -type f ! -name '*.log' -newer "$f" -print -quit;; esac`)).toString().split("\n");
      const [, seconds, page] = /^(\d+) (.+)$/.exec(found) ?? [];
      return page ? { page, builtAt: Number(seconds) * 1000, stale: Boolean(changed) } : null;
    },
    async files(folder) {
      const listed = await run(`cd ${quote(folder)} && find . \\( ${ignored} \\) -prune -o -type f ! -name .DS_Store ! -name .env ! -name '.env.*' -printf '%s %P\\0'`);
      return listed.toString().split("\0").filter(Boolean).map((line) => {
        const path = line.slice(line.indexOf(" ") + 1);
        return { path, size: Number.parseInt(line, 10), contentType: mimeFor(path) };
      });
    },
    async upload(folder, uploads) {
      const put = `curl -gfsS --retry 2 --retry-all-errors --speed-time 30 --speed-limit 1 -T "$0" -H "content-type: $1" "$2"`;
      await run(`cd ${quote(folder)} && xargs -0 -n3 -P12 sh -c '${put}'`, Buffer.from(uploads.map(({ path, contentType, uploadUrl }) => `./${path}\0${contentType}\0${uploadUrl}\0`).join("")));
    },
  };
}

function folderOf(deps: AppDeps, thread: ReturnType<typeof requirePublicThread>): Folder | null {
  // A projectless thread's folder holds only what it made, so a page right inside a subfolder is its site too.
  const pages = ["index.html", BUILT_PAGES, ...(thread.projectId === PERSONAL_PROJECT_ID ? ["*/index.html"] : [])];
  if (isCloudThread(thread)) return cloudFolder((script, stdin) => cloudroom(deps).runInCheckout(thread.id, script, stdin), pages);
  const environment = thread.environmentId ? getEnvironment(deps.db, thread.environmentId) : null;
  // Looking inside the home folder's own folders makes macOS ask for access to them.
  if (!environment?.path || environment.path === homedir() || !isColocatedPrimaryHost(deps, environment.hostId)) return null;
  return localFolder(environment.path, pages);
}

async function findSite(folder: Folder | null) {
  const found = await folder?.newest();
  if (!folder || !found) return null;
  const site = dirname(found.page);
  const ready = isBuild(site) ? !found.stale : (await folder.files(site)).every((file) => WEB_FILE.test(file.path));
  return { folder: site, builtAt: found.builtAt, ready };
}

/** What to call a new site: its project (or thread) and package, and a spare when someone has that name. */
function siteNames(deps: AppDeps, thread: ReturnType<typeof requirePublicThread>, folder: string): [string, string] {
  const personal = thread.projectId === PERSONAL_PROJECT_ID, home = isBuild(folder) ? dirname(folder) : folder;
  const words = [personal ? null : getProject(deps.db, thread.projectId)?.name, home === "." ? null : basename(home)].filter(Boolean).join(" ") || thread.title || thread.titleFallback || "";
  const name = words.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40).replace(/^-|-$/g, "") || "site";
  return [name, `${name}-${createHash("sha256").update(`${personal ? thread.id : thread.projectId} ${home}`).digest("hex").slice(0, 4)}`];
}

/** A hosting or storage request to the website as this account. */
export async function hostingRequest<T>(deps: AppDeps, body: Record<string, unknown>, product: "hosting" | "storage" = "hosting"): Promise<T> {
  return cloudroom(deps).sandboxes.hosting(body, product).catch((error: unknown) => {
    const status = error instanceof CloudroomError ? error.status : null;
    throw new ApiError(status === 401 || status === 402 || status === 403 || status === 404 || status === 409 ? status : status ? 400 : 503, "cloud_hosting", error instanceof Error ? error.message : String(error));
  }) as Promise<T>;
}

/** Read each time the Share menu opens, so it stays quick: no website call, and a sleeping sandbox stays asleep. */
export async function threadSite(deps: AppDeps, threadId: string): Promise<ThreadSite> {
  const thread = requirePublicThread(deps.db, threadId);
  const found = await findSite(folderOf(deps, thread)).catch(() => null);
  const names = found ? siteNames(deps, thread, found.folder) : [];
  return { folder: null, builtAt: null, ready: false, ...found, names, online: savedSites(deps.db, thread, found?.folder ?? null, names[0]) };
}

/** Puts the thread's site on cloudroom.page as `name`. A new one is for anyone with the link; an `update` keeps who can open it. */
export async function publishThreadSite(deps: AppDeps, threadId: string, { name, update }: { name: string; update: boolean }): Promise<HostedSite> {
  const thread = requirePublicThread(deps.db, threadId);
  if (isCloudThread(thread)) await cloudroom(deps).threadClient(threadId); // Wakes a sandbox that fell asleep with the menu open.
  const folder = folderOf(deps, thread), site = await findSite(folder);
  if (!folder || !site?.ready) throw new ApiError(409, "site_not_built", "This site needs a build first. Ask the agent to publish it.");
  const files = await folder.files(site.folder);
  const start = (slug: string) => hostingRequest<{ siteId: string; deployId: string; uploads: Upload[] }>(deps, { action: "deploy-init", slug, files });
  const deploy = await start(name).catch((error: unknown) => {
    // Someone else's name, or one the website keeps for itself, like "docs".
    if (update || !(error instanceof ApiError) || (error.status !== 400 && error.status !== 409)) throw error;
    return start(siteNames(deps, thread, site.folder)[1]);
  });
  await folder.upload(site.folder, deploy.uploads);
  const { site: online } = await hostingRequest<{ site: HostedSite }>(deps, { action: "deploy-commit", siteId: deploy.siteId, deployId: deploy.deployId, public: !update });
  saveSite(deps.db, threadId, online.slug, site.folder);
  return online;
}
