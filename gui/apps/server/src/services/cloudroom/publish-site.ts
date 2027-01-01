import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { getProjectSourceByHost } from "@cloudroom/db";
import type { HostedSite, ThreadPublish } from "@cloudroom/sdk";
import { z } from "zod";
import { CLOUDROOM_PUBLISH_SITE_SCRIPT_PATH } from "../../cloudroom-workspace-asset.js";
import { ApiError } from "../../errors.js";
import type { AppDeps } from "../../types.js";
import { isColocatedPrimaryHost } from "../hosts/local-file-stream.js";
import { callHostOnlineRpcForWork } from "../hosts/online-rpc.js";
import { requirePublicThread, requireReadyEnvironment } from "../lib/entity-lookup.js";
import { CloudroomError } from "./client.js";
import { cloudExecution, cloudroom } from "./commands.js";
import { savedWorkspacePath } from "./git.js";
import { countSites, lastMessageAt, projectSlug, savedSite, saveSite } from "./hosting-tab.js";
import { isCloudThread } from "./protocol.js";
import { binding } from "./store.js";
import { folderAt, hostingRequest, namesFor, siteNames, WEB_FILE, type Upload } from "./thread-site.js";

// The built-in browser's Publish button (docs/scopes/hosting-offering.md#publish-button). It finds the site behind a
// thread's localhost page where the project lives, with `assets/publish-site.mjs`, then puts it on cloudroom.page as the
// Share menu does (thread-site.ts). Only a Cloud thread's sandbox builds it: on the user's computer, sandboxed agents can
// write the project, so none of its code runs there (docs/scopes/security.md). There the agent builds it.
// An HTML file the agent made goes online the same way, by its `file:` address (#a-page-the-agent-made in that doc).

const BUILD_MS = 10 * 60_000;
/** Never part of a site, nor a reason to ask about a folder without a build: dotfiles, and what describes the project. */
const NOT_THE_SITE = /(?:^|\/)(?:\.|(?:readme|license|changelog)[^/]*$|package(?:-lock)?\.json$)/iu;
/** What the website takes in one go (web/lib/hosted-sites.ts). */
const MAX_FILES = 2_000, MAX_BYTES = 100 * 1024 * 1024, SITE_PATH = /^(?!.*\.\.)[\w./@()+, -]{1,255}$/;

const answerSchema = z.union([
  // `page`: only this HTML file, and the `files` beside it that it uses.
  z.object({ ok: z.literal(true), root: z.string(), folder: z.string(), built: z.boolean(), local: z.boolean(), page: z.string().optional(), files: z.array(z.string()).default([]) }),
  z.object({ ok: z.literal(false), code: z.string(), output: z.string().optional(), folder: z.string().optional(), message: z.string().optional() }),
]);
type Built = Extract<z.infer<typeof answerSchema>, { ok: true }>;
/** No `public` keeps what the address has. */
export const publishSchema = z.object({ url: z.string().url(), slug: z.string().min(1).max(63), public: z.boolean().optional() }).strict();
type Publish = z.infer<typeof publishSchema>;
type Thread = ReturnType<typeof requirePublicThread>;
/** What goes online: the site behind a localhost page's port, or an HTML file, offered if it changed `since` the chat began. */
type Target = { port: number } | { page: string; since: number };

function targetOf(thread: Thread, url: string): Target {
  const cloud = isCloudThread(thread);
  // A sandbox's path is a Linux one on every computer.
  return url.startsWith("file:") ? { page: fileURLToPath(url, cloud ? { windows: false } : {}), since: thread.createdAt } : { port: pagePort(url, cloud) };
}

/** Threads publishing now, and why the last try failed. An app restart forgets both. */
const jobs = new Map<string, { asked: Publish } & ({ step: "building" | "uploading" } | { step: null; error: NonNullable<ThreadPublish["error"]>; failedAt: number; live: boolean })>();

/** What a thread has online, and what its publish is doing. Never calls the website. */
export function publishState(deps: AppDeps, threadId: string): ThreadPublish {
  const { db } = deps, thread = requirePublicThread(db, threadId), site = savedSite(db, threadId);
  const job = jobs.get(threadId), sent = lastMessageAt(db, threadId);
  // Old news once the agent got a message, or the site was updated, went online or went offline another way.
  const error = job?.step === null && Math.max(sent, site?.updatedAt ?? 0) <= job.failedAt && job.live === Boolean(site) ? job.error : null;
  return {
    step: job?.step ?? null,
    error,
    site,
    sites: countSites(db),
    behind: site !== null && sent > site.includes,
    form: job && (job.step || error) ? { slug: job.asked.slug, public: job.asked.public } : { slug: projectSlug(db, thread) ?? newSlug(deps, thread) },
  };
}

/** One short word is likely taken, or one of the website's own (`app`, `test`), so it gets a second. */
function newSlug(deps: AppDeps, thread: Thread): string {
  const words = siteNames(deps, thread, ".")[0].split("-").slice(0, 4), name = words.join("-");
  return words.length > 1 || name.length >= 10 ? name : name === "site" ? "my-site" : `${name}-site`;
}

/** An HTML file's address is its own name, or its folder's for an index.html, and a spare. One short word gets the project's
 *  name too, as in `newSlug`. */
function pageNames(deps: AppDeps, thread: Thread, page: string): [string, string] {
  const dir = dirname(page), folder = /^(?:dist|build|out)$/.test(basename(dir)) ? dirname(dir) : dir, id = `${thread.id} ${page}`;
  const names = namesFor(/^index\.html?$/i.test(basename(page)) ? basename(folder) : basename(page).replace(/\.html?$/i, ""), id), [name] = names;
  if (name.includes("-") || name.length >= 10) return names;
  const project = siteNames(deps, thread, ".")[0];
  return namesFor(name === project ? `${name} site` : `${project} ${name}`, id);
}

export function startPublish(deps: AppDeps, threadId: string, asked: Publish): ThreadPublish {
  const thread = requirePublicThread(deps.db, threadId), cloud = isCloudThread(thread);
  if (jobs.get(threadId)?.step) throw new ApiError(409, "site_publishing", "This site is already being deployed.");
  const target = targetOf(thread, asked.url), sent = lastMessageAt(deps.db, threadId);
  jobs.set(threadId, { asked, step: "building" });
  deps.telemetry.recordFeatureUsage(cloud ? cloudExecution(deps, threadId) : "local", { site_publish: 1 });
  void publish(deps, threadId, target, asked).then(({ site, folder, local }) => {
    // A message still being answered may change more code.
    saveSite(deps.db, threadId, site, { folder, local, includes: thread.status === "idle" || thread.status === "error" ? sent : sent - 1 });
    jobs.delete(threadId);
  }).catch((error: unknown) => {
    if (!(error instanceof ApiError)) deps.logger.warn({ err: error, threadId }, "A site could not be published");
    const { code, message, details } = error instanceof ApiError ? error.body
      : { code: "site_publish_failed", message: error instanceof CloudroomError ? error.message : "The site could not be deployed. Try again.", details: undefined };
    const { output, folder } = z.object({ output: z.string().optional(), folder: z.string().optional() }).safeParse(details).data ?? {};
    jobs.set(threadId, { asked, step: null, error: { code, message, ...(output ? { output } : {}), ...(folder ? { folder } : {}) }, failedAt: Date.now(), live: Boolean(savedSite(deps.db, threadId)) });
  });
  return publishState(deps, threadId);
}

/** Builds the page's site and puts it online, or replaces what its address has. */
async function publish(deps: AppDeps, threadId: string, target: Target, asked: Publish) {
  const thread = requirePublicThread(deps.db, threadId), { public: open } = asked;
  let { slug } = asked;
  const start = (files: { path: string; size: number; contentType: string }[]) =>
    hostingRequest<{ siteId: string; deployId: string; uploads: Upload[] }>(deps, { action: "deploy-init", slug, files, public: open === true });
  // Takes the address first, so a taken name, a public site on Free, or no credits says so before a build that can take minutes.
  // The website drops an address that never gets a site after a day.
  const home = [{ path: "index.html", size: 0, contentType: "text/html" }];
  await start(home).catch((error: unknown) => {
    // Someone else's name, or one the website keeps for itself. An HTML file then takes the spare: names like `landing-page` go fast.
    const [offered, spare] = "page" in target ? pageNames(deps, thread, target.page) : [];
    if (!spare || slug !== offered || !(error instanceof ApiError) || (error.status !== 400 && error.status !== 409)) throw error;
    slug = spare;
    return start(home);
  });
  const found = await build(deps, threadId, target), { root, folder, built, local, page } = found;
  jobs.set(threadId, { asked, step: "uploading" });
  const project = folderAt(deps, thread, root), files = await filesOf(project, found);
  const other = built ? undefined : files.find((file) => !WEB_FILE.test(file.path));
  if (other) throw new ApiError(409, "site_other_files", `This folder has more than the site, like ${other.path}, so the agent should pick what goes online.`);
  const { siteId, deployId, uploads } = await start(files);
  await project.upload(folder, page ? uploads.map((upload) => upload.path === "index.html" ? { ...upload, from: page } : upload) : uploads).catch((error: unknown) => {
    deps.logger.warn({ err: error, threadId }, "A site's files did not upload");
    throw new ApiError(502, "site_upload_failed", "The files did not upload. Try again.");
  });
  const { site } = await hostingRequest<{ site: HostedSite }>(deps, { action: "deploy-commit", siteId, deployId, public: open === true, private: open === false });
  // One HTML file is not the project's site, so the chat remembers it by the file.
  return { site, folder: "page" in target ? asked.url : folder, local };
}

/** The files that go online: a folder's, or one HTML file as the `index.html` with the files it uses. */
async function filesOf(project: ReturnType<typeof folderAt>, { folder, built, page, files: uses }: Built) {
  const listed = await project.files(folder, page ? [...new Set([page, ...uses])] : undefined);
  return !page ? listed.filter((file) => built || !NOT_THE_SITE.test(file.path))
    : listed.flatMap((file) => [...(file.path === page ? [{ ...file, path: "index.html" }] : []), ...(uses.includes(file.path) ? [file] : [])]);
}

/** Whether the website takes an HTML file's site, so none is offered that it then refuses. On the user's computer the
 *  listing leaves links out, so a page or a picture that is one would be missing online. */
async function fits(deps: AppDeps, thread: Thread, found: Built): Promise<boolean> {
  const files = await filesOf(folderAt(deps, thread, found.root), found);
  return (found.page ? files.length === found.files.length + 1 : files.some((file) => file.path === "index.html"))
    && files.length <= MAX_FILES && files.every((file) => SITE_PATH.test(file.path)) && files.reduce((sum, file) => sum + file.size, 0) <= MAX_BYTES;
}

const otherFolder = (message = "This page doesn’t run in this thread’s project, so it can’t be deployed from here.") => new ApiError(409, "site_other_folder", message);

/** The port behind the page. A Cloud preview carries its sandbox's own port in its name (`p5173-1a2b3c4d.localhost`). */
function pagePort(url: string, cloud: boolean): number {
  const page = new URL(url), preview = /^p(\d+)-[0-9a-f]{8}\.localhost$/u.exec(page.hostname)?.[1];
  if (cloud !== (preview !== undefined)) throw otherFolder();
  return Number(preview ?? (page.port || (page.protocol === "https:" ? 443 : 80)));
}

/** The first of a reply's pages that can go online, now or after a build. False: none can. Null: that can't be told, as in a
 *  sleeping sandbox, which stays asleep. Builds nothing. `slug`: an HTML file's own address. A chat remembers one site, so
 *  once its project's is online, no HTML file takes its place. */
export async function publishable(deps: AppDeps, threadId: string, urls: string[]): Promise<{ url: string; needsBuild: boolean; slug?: string } | false | null> {
  const thread = requirePublicThread(deps.db, threadId), site = savedSite(deps.db, threadId);
  let unknown = false;
  for (const url of site && !site.folder?.startsWith("file:") ? urls.filter((one) => !one.startsWith("file:")) : urls) {
    try {
      const target = targetOf(thread, url);
      const found = await build(deps, threadId, target, true);
      if ("page" in target && !(await fits(deps, thread, found))) continue;
      return { url, needsBuild: false, ...("page" in target ? { slug: pageNames(deps, thread, target.page)[0] } : {}) };
    } catch (error) {
      const code = error instanceof ApiError ? error.body.code : null;
      if (code === "site_needs_build") return { url, needsBuild: true };
      if (code !== "site_needs_server" && code !== "site_other_folder") unknown = true;
    }
  }
  return unknown ? null : false;
}

/** Finds the site where the thread's project lives, and builds it only in a Cloud thread's own sandbox. `look`: finds it, no more. */
async function build(deps: AppDeps, threadId: string, target: Target, look = false): Promise<Built> {
  const thread = requirePublicThread(deps.db, threadId);
  const script = async (input: { folders: string[]; build: boolean; answerFile?: string }) => `const INPUT = ${JSON.stringify({ ...target, cloud: isCloudThread(thread), look, ...input })};\n${await readFile(CLOUDROOM_PUBLISH_SITE_SCRIPT_PATH, "utf8")}`;
  let stdout: string;
  if (look && isCloudThread(thread)) {
    stdout = (await cloudroom(deps).runInCheckout(threadId, "node --input-type=module -", Buffer.from(await script({ folders: ["."], build: false })))).toString();
  } else if (isCloudThread(thread)) {
    const folder = savedWorkspacePath(binding(deps.db, threadId)?.lastWorkspace ?? null) ?? savedWorkspacePath(JSON.stringify(await cloudroom(deps).threadWorkspace(threadId)));
    if (!folder) throw otherFolder();
    const answerFile = `/tmp/cloudroom-publish-${randomUUID()}.json`;
    stdout = await inSandbox(deps, threadId, folder, await script({ folders: [folder], build: true, answerFile }), answerFile);
  } else {
    if (!thread.environmentId) throw otherFolder();
    const { hostId, path } = requireReadyEnvironment(deps.db, thread.environmentId);
    // A localhost page on this screen is this computer's, not another one's.
    if (!isColocatedPrimaryHost(deps, hostId)) throw otherFolder();
    const project = getProjectSourceByHost(deps.db, thread.projectId, hostId)?.path;
    ({ stdout } = await callHostOnlineRpcForWork(deps, {
      hostId,
      timeoutMs: BUILD_MS + 15_000,
      command: { type: "host.run_script", script: await script({ folders: project ? [path, project] : [path], build: false }), timeoutMs: BUILD_MS },
    }));
  }
  const line = stdout.trim().split("\n").at(-1);
  if (!line) throw tooSlow();
  const answer = answerSchema.parse(JSON.parse(line));
  if (answer.ok) return answer;
  if (answer.code === "build_failed") throw new ApiError(409, "site_build_failed", "The build failed.", { details: { output: answer.output ?? "" } });
  if (answer.code === "needs_build") throw new ApiError(409, "site_needs_build", "This site needs a new build first.", { details: { folder: answer.folder } });
  if (answer.code === "needs_server") throw new ApiError(409, "site_needs_server", "This app needs a server, and Cloudroom hosts static sites for now.");
  if (answer.code === "other_folder") throw otherFolder(`This page runs from ${answer.folder ?? "another folder"}, not from this thread’s project. Deploy it from a thread there.`);
  throw new ApiError(502, "site_publish_failed", `The site could not be deployed: ${answer.message ?? "unknown error"}`);
}

const tooSlow = () => new ApiError(504, "site_publish_timeout", `The build did not finish in ${BUILD_MS / 60_000} minutes.`);

async function inSandbox(deps: AppDeps, threadId: string, folder: string, script: string, answerFile: string): Promise<string> {
  const sandbox = cloudroom(deps), started = Date.now(), text = (hex: string) => Buffer.from(hex, "hex").toString();
  try {
    const { code, stdout, stderr } = await sandbox.runOnVm({ command: "node --input-type=module -", stdin: Buffer.from(script).toString("hex"), cwd: folder, keep: true }, threadId, AbortSignal.timeout(BUILD_MS));
    if (code !== 0) throw new ApiError(502, "site_publish_failed", `The site could not be deployed: ${text(stderr).trim().slice(-300) || `exit code ${code}`}`);
    return text(stdout);
  } catch (error) {
    // A proxy can drop a long build's request. The build goes on (`keep`) and saves its answer, so wait for that.
    if (!(error instanceof ApiError) || error.body.code !== "cloudroom_vm_run" || Date.now() - started < 20_000) throw error;
    while (Date.now() - started < BUILD_MS) {
      const saved = await sandbox.runOnVm({ command: `for _ in $(seq 20); do [ -s ${answerFile} ] && cat ${answerFile} && exit 0; sleep 2; done; exit 3` }, threadId).catch(() => null);
      if (saved?.code === 0) return text(saved.stdout);
      if (!saved) await sleep(5_000);
    }
    throw tooSlow();
  } finally {
    void sandbox.runOnVm({ command: `rm -f ${answerFile}` }, threadId).catch(() => {});
  }
}
