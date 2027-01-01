// Finds the site behind a localhost page, for the browser's Deploy button (docs/scopes/hosting-offering.md), or checks an
// HTML file the agent linked to (`INPUT.page`, #a-page-the-agent-made there).
// publish-site.ts runs it where the project lives: on the user's computer (`host.run_script`) or in a Cloud sandbox
// (`runOnVm`). Only in a Cloud sandbox (`INPUT.build`) does it run the project's build. On the user's computer it runs
// no project code: sandboxed agents can write the project, and this runs outside every sandbox (docs/scopes/security.md).
// link-name.ts asks it what a shared port shows (`INPUT.describe`), to name its link.
// Node built-ins only. It gets `const INPUT = {…}` as its first line and prints one line of JSON.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";

const SKIP = new Set(["node_modules", "coverage"]);
const NEXT_CONFIGS = ["next.config.js", "next.config.mjs", "next.config.ts", "next.config.cjs"];
const ASTRO_CONFIGS = ["astro.config.mjs", "astro.config.ts", "astro.config.js"];
/** Tools that build a static site. Others may build a server, like Express, Nuxt or Remix. */
const STATIC_TOOLS = ["react-scripts", "astro", "gatsby", "@docusaurus/core", "@11ty/eleventy", "vitepress", "@angular/core", "@sveltejs/adapter-static"];
const VITE_CONFIGS = ["vite.config.ts", "vite.config.js", "vite.config.mts", "vite.config.mjs"];
const LOCKFILES = { "pnpm-lock.yaml": "pnpm", "yarn.lock": "yarn", "bun.lock": "bun", "bun.lockb": "bun", "package-lock.json": "npm" };
/** Where builds put a site. On the user's computer, only a build already there goes online. */
const BUILD_FOLDERS = ["dist", "build", "out", ".output"];
/** Files no build reads: logs, caches (`.eslintcache`), Git's own (`.gitignore`), and Finder's `.DS_Store`. */
const NOT_SOURCES = /\.log$|^\.\w*cache$|^\.git|^\.DS_Store$/i;
/** Windows' own PowerShell: a bare name runs a `powershell.exe` from the current folder first, which is the project's. */
const POWERSHELL = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
/** The programs a site runs on: a package, like Vite, or a plain file server. Any other one is the project's own server, like
 *  `node server.mjs` or a package that runs its code, and nothing works online without it. */
const SITE_PROGRAM = /^(?!.*[\\/](?:tsx|ts-node|workerd)\b).*(?:node_modules|\bhttp\.server\b|\b(?:serve|http-server|live-server|hugo|jekyll)\b)/s;
/** A call to a server on this computer, which works here but not for visitors. */
const LOCAL_SERVER = /https?:\/\/(?:localhost|127\.0\.0\.1):\d+/;
/** All a page may take online with it (WEB_FILE in thread-site.ts), under names the website takes. */
const PAGE_FILE = /^[\w./@()+, -]+\.(?:html?|css|m?js|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|mp4|webm|mp3)$/i;
/** What a page, a style or a script loads by name. */
const REFS = /\b(?:src|href|poster|srcset)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))|\burl\(\s*["']?([^"')]+)|@import\s+["']([^"']+)|\b(?:from|import|fetch|Worker)\s*\(?\s*["']([^"']+)["']/gi;
/** Blanks that an app or a build fills in. */
const TEMPLATE = /\{\{|\{%|<%|<\?(?:php|=)|%[A-Z]+_[A-Z_]+%/;
/** `native` gives a folder's true letter case, which paths from Windows processes often lack. */
const real = (dir) => realpathSync.native(dir);

function answer(value) {
  const line = JSON.stringify(value);
  // Kept in Cloud, where a proxy can drop a long request and lose only the answer.
  if (INPUT.answerFile) writeFileSync(INPUT.answerFile, line);
  process.stdout.write(`${line}\n`, () => process.exit(0));
  return new Promise(() => {});
}
const fail = (code, details = {}) => answer({ ok: false, code, ...details });
const text = (file) => { try { return readFileSync(file, "utf8"); } catch { return ""; } };
const configText = (dir, names) => names.map((name) => text(join(dir, name))).join("");
const packageJson = (dir) => { try { return JSON.parse(text(join(dir, "package.json"))); } catch { return null; } };
const isApp = (dir) => Boolean(packageJson(dir)?.scripts?.build) || existsSync(join(dir, "index.html"));
const entries = (dir) => readdirSync(dir, { withFileTypes: true }).filter((entry) => !SKIP.has(entry.name) && (!entry.name.startsWith(".") || entry.name === ".output"));
const folders = (dir) => entries(dir).filter((entry) => entry.isDirectory()).map((entry) => join(dir, entry.name));

function ask(command, args) {
  return spawnSync(command, args, { encoding: "utf8", timeout: 15_000, windowsHide: true }).stdout ?? "";
}

/** The folder and command line of the program behind the page, so a repo with several apps publishes the one on screen. */
function listener(port) {
  if (process.platform === "win32") {
    // Windows keeps a process's folder private, but a dev server's own script path names its project.
    const owner = `(Get-NetTCPConnection -State Listen -LocalPort ${Number(port)} -ErrorAction Stop | Select-Object -First 1).OwningProcess`;
    const line = ask(POWERSHELL, ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=$(${owner})").CommandLine`]);
    return [/([A-Za-z]:[^":*?<>|]*?)[\\/]node_modules[\\/]/.exec(line)?.[1], line.trim()];
  }
  if (process.platform === "linux") return linuxListener(port);
  const pid = ask("/usr/sbin/lsof", ["-nP", "-t", "-sTCP:LISTEN", `-iTCP:${Number(port)}`]).trim().split("\n")[0];
  return pid ? [/^n(.+)$/m.exec(ask("/usr/sbin/lsof", ["-a", "-p", pid, "-d", "cwd", "-Fn"]))?.[1], ask("/bin/ps", ["-ww", "-o", "command=", "-p", pid])] : [];
}

/** Linux, sandboxes included, where lsof is often missing. */
function linuxListener(port) {
  const local = `:${Number(port).toString(16).toUpperCase().padStart(4, "0")}`;
  const sockets = ["/proc/net/tcp", "/proc/net/tcp6"].flatMap((file) => text(file).split("\n"))
    .map((line) => line.trim().split(/\s+/)).filter((row) => row[1]?.endsWith(local) && row[3] === "0A").map((row) => `socket:[${row[9]}]`);
  const link = (path) => { try { return readlinkSync(path); } catch { return null; } };
  for (const pid of readdirSync("/proc").filter((name) => /^\d+$/.test(name))) {
    let fds = [];
    try { fds = readdirSync(`/proc/${pid}/fd`); } catch { /* another user's process */ }
    if (fds.some((fd) => sockets.includes(link(`/proc/${pid}/fd/${fd}`)))) return [link(`/proc/${pid}/cwd`), text(`/proc/${pid}/cmdline`).replaceAll("\0", " ")];
  }
  return [];
}

const holds = (root, dir) => dir === root || dir.startsWith(root + sep);

/** The app to publish: the closest one from the page's own folder up to its root, or the only one a level down. A page
 *  can run from the thread's folder or, when that is a worktree, from the project's own. */
async function findApp(roots, port) {
  const [folder, command] = listener(port), served = folder && existsSync(folder) ? real(folder) : folder;
  if (INPUT.look && command && !SITE_PROGRAM.test(command)) await fail("needs_server");
  const root = roots.find((dir) => served && holds(dir, served)) ?? roots[0];
  if (served && !holds(root, served) && isApp(served)) await fail("other_folder", { folder: served });
  for (let dir = served && holds(root, served) ? served : root; holds(root, dir); dir = dirname(dir)) if (isApp(dir)) return { root, app: dir };
  // Looking inside the home folder's own folders makes macOS ask for access to them.
  const nested = root === real(homedir()) ? [] : folders(root).filter(isApp);
  return nested.length === 1 ? { root, app: nested[0] } : await fail("needs_server");
}

function packageManager(root, app) {
  for (let dir = app; ; dir = dirname(dir)) {
    for (const [file, name] of Object.entries(LOCKFILES)) if (existsSync(join(dir, file))) return name;
    if (dir === root || dir === dirname(dir)) return "npm";
  }
}

async function runBuild(root, app) {
  const env = { ...process.env, NO_COLOR: "1" };
  // The build picks its own mode. A dev server's `development` would put a slow debug build online.
  for (const name of ["NODE_ENV", "ELECTRON_RUN_AS_NODE", "FORCE_COLOR"]) delete env[name];
  const child = spawn(`${packageManager(root, app)} run build`, { cwd: app, env, shell: true, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (chunk) => { output = (output + chunk).slice(-6000); });
  const code = await new Promise((done) => { child.once("error", () => done(1)); child.once("close", done); });
  // eslint-disable-next-line no-control-regex
  if (code !== 0) await fail("build_failed", { output: output.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").replace(/\r/g, "").trim() });
}

/** Where the build put the site: the closest index.html it wrote. Source files keep their old times, so they never match. */
function builtFolder(app, since) {
  for (let level = folders(app), depth = 0; level.length > 0 && depth < 4; depth++, level = level.flatMap(folders)) {
    const fresh = level.find((dir) => (statSync(join(dir, "index.html"), { throwIfNoEntry: false })?.mtimeMs ?? 0) >= since);
    if (fresh) return fresh;
  }
  // A cached build writes nothing new.
  return ["dist", "build", "out"].map((name) => join(app, name)).find((dir) => existsSync(join(dir, "index.html"))) ?? null;
}

/** A site as its last build left it: the closest index.html in a build folder. It is `fresh` unless something it may be
 *  built from changed after it. Those are the files of its repository (a monorepo's packages and root configs too),
 *  or of the app alone outside one. Times only hint: a deleted source file goes unseen. */
function lastBuild(root, app) {
  let level = BUILD_FOLDERS.map((name) => join(app, name)).filter((dir) => lstatSync(dir, { throwIfNoEntry: false })?.isDirectory());
  let page = null;
  for (let depth = 0; level.length > 0 && depth < 4 && !page; depth++, level = level.flatMap(folders)) {
    for (const dir of level) {
      const at = lstatSync(join(dir, "index.html"), { throwIfNoEntry: false });
      if (at?.isFile() && at.mtimeMs > (page?.at ?? -Infinity)) page = { dir, at: at.mtimeMs };
    }
  }
  if (!page) return null;
  let sources = app;
  for (let dir = app; holds(root, dir) && sources === app; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) sources = dir;
    if (dir === root) break;
  }
  // Looking inside the home folder's own folders makes macOS ask for access to them.
  if (sources === real(homedir())) sources = app;
  if (sources === real(homedir())) return { dir: page.dir, fresh: false };
  // Hidden files count, like `.env` and `.postcssrc`: a build reads them. Build output, dependencies, logs, caches and
  // hidden folders don't: Git, editors, agents and tools write those all the time. Nor does a folder this account can't
  // read (a container's data).
  const list = (dir) => { try { return readdirSync(dir, { withFileTypes: true }); } catch { return []; } };
  const newer = (dir) => list(dir).some((entry) => {
    if (entry.isDirectory()) return !SKIP.has(entry.name) && !entry.name.startsWith(".") && !BUILD_FOLDERS.includes(entry.name) && newer(join(dir, entry.name));
    return entry.isFile() && !NOT_SOURCES.test(entry.name) && (lstatSync(join(dir, entry.name), { throwIfNoEntry: false })?.mtimeMs ?? 0) > page.at;
  });
  return { dir: page.dir, fresh: !newer(sources) };
}

/** Whether a build that never ran would make a static site: the project has a page, or a tool that makes one. */
const looksStatic = (app, tools) => ["index.html", "src/index.html"].some((page) => existsSync(join(app, page)))
  || (STATIC_TOOLS.some((name) => tools[name]) && !/\boutput\s*:\s*["'`]server["'`]/.test(configText(app, ASTRO_CONFIGS)));

const callsLocalServer = (dir) => entries(dir).some((entry) => {
  const path = join(dir, entry.name);
  return entry.isDirectory() ? callsLocalServer(path) : entry.isFile() && /\.(?:html|m?js)$/.test(path) && statSync(path).size < 8_000_000 && LOCAL_SERVER.test(text(path));
});

async function build() {
  const { root, app } = await findApp(INPUT.folders.filter((dir) => existsSync(dir)).map(real), INPUT.port);
  const built = Boolean(packageJson(app)?.scripts?.build);
  let dir = app;
  if (built) {
    // Known before a build that can take minutes: only an exported Next.js app is static files.
    const { dependencies, devDependencies } = packageJson(app), tools = { ...dependencies, ...devDependencies };
    const next = configText(app, NEXT_CONFIGS), exported = /\boutput\s*:\s*["'`]export["'`]/.test(next);
    if ((next || tools.next) && !exported) await fail("needs_server");
    if (INPUT.build) {
      const since = Date.now() - 2000;
      await runBuild(root, app);
      dir = builtFolder(app, since) ?? await fail("needs_server");
    } else {
      const last = lastBuild(root, app);
      dir = last?.fresh ? last.dir : await fail(last || exported || looksStatic(app, tools) ? "needs_build" : "needs_server", { folder: app });
    }
  }
  await answer({ ok: true, root, folder: relative(root, dir).replaceAll("\\", "/") || ".", built, local: /\bproxy\s*:/.test(configText(app, VITE_CONFIGS)) || callsLocalServer(dir) });
}

/** Whether Git has this file as it was before the chat. A Cloud sandbox's clone gives every file a new time, so only Git
 *  knows there. Never asked on the user's computer: a repository's own config can run commands. */
function oldInGit(file) {
  const git = (...args) => spawnSync("git", ["-C", dirname(file), ...args, "--", file], { encoding: "utf8", timeout: 10_000 });
  const changed = git("status", "--porcelain", "--ignored");
  return changed.status === 0 && !changed.stdout && !git("log", "-1", "--format=%h", `--since=${new Date(INPUT.since).toISOString()}`).stdout;
}

/** An HTML file the agent linked to, with the files beside it that it uses. Only one that changed since the chat began and
 *  works online as it is: not an old file, a template, an app's own index.html, or a page that needs a server. */
async function page() {
  const file = INPUT.page, info = statSync(file, { throwIfNoEntry: false }), no = () => fail("needs_server");
  if (!info?.isFile() || (INPUT.look && (info.mtimeMs < INPUT.since || (INPUT.cloud && oldInGit(file))))) await no();
  const dir = real(dirname(file)), name = basename(file), home = name === "index.html";
  const root = INPUT.folders.filter((folder) => existsSync(folder)).map(real).find((folder) => holds(folder, dir));
  // On the user's computer only the chat's own folders count, as for a localhost page.
  if ((!root && !INPUT.cloud) || /[\\/](?:node_modules|coverage|playwright-report)[\\/]/.test(file)) await no();
  const site = { ok: true, root: root ?? dir, folder: root ? relative(root, dir).replaceAll("\\", "/") || "." : dir, built: true, local: false };
  // A build's home page goes online with its whole folder.
  if (home && BUILD_FOLDERS.includes(basename(dir))) await answer({ ...site, local: callsLocalServer(dir) });
  if (home && packageJson(["src", "public"].includes(basename(dir)) ? dirname(dir) : dir)?.scripts?.build) await no();
  const isFile = (path) => { try { return lstatSync(path).isFile(); } catch { return false; } };
  const files = new Set(), toRead = [name];
  for (const from of toRead) {
    if (!/\.(?:html?|css|m?js|svg)$/i.test(from)) continue;
    let source = text(join(dir, from));
    if (/\.html?$/i.test(from)) {
      // Code that a page only shows loads nothing.
      source = source.replace(/<(pre|code|textarea)\b[\s\S]*?<\/\1>/gi, "");
      if (!/<!doctype html|<html[\s>]/i.test(source) || TEMPLATE.test(source.replace(/<script\b[\s\S]*?<\/script>/gi, ""))) await no();
    }
    if (LOCAL_SERVER.test(source)) await no();
    for (const match of source.matchAll(REFS)) {
      const value = match.slice(1).find((one) => one !== undefined) ?? "";
      for (const part of /^\s*data:/i.test(value) ? [] : value.split(",")) {
        let path = part.trim().split(/[\s?#]/)[0];
        try { path = decodeURI(path); } catch { /* as written */ }
        if (/^(?:file:|[a-z]:[\\/])/i.test(path)) await no();
        if (!path || /^(?:[a-z][\w+.-]*:|\/\/)/i.test(path)) continue;
        const at = [join(dir, path.startsWith("/") ? "" : dirname(from), path), join(dir, path)].find(isFile);
        if (!at) {
          // A missing picture is missing here too. A missing script, style or API comes from a build or a server.
          const code = /\.(?:css|[cm]?[jt]sx?)$/i.test(path) && /^<(?:script|link)\b/i.test(source.slice(source.lastIndexOf("<", match.index), match.index));
          if (code || /^fetch/i.test(match[0]) || (path.startsWith("/") && isFile(path))) await no();
          continue;
        }
        const rel = relative(dir, at).replaceAll("\\", "/");
        if (rel === name && home) continue;
        if (rel.startsWith("..") || rel === "index.html" || !PAGE_FILE.test(rel) || files.size > 100) await no();
        if (rel !== name && !files.has(rel)) toRead.push(rel);
        files.add(rel);
      }
    }
  }
  await answer({ ...site, page: name, files: [...files] });
}

/** The title of a port's page: "" without one, null when no server answers there yet. */
async function pageTitle(port) {
  let url = new URL(`http://localhost:${Number(port)}/`);
  try {
    for (let hop = 0; hop < 4; hop++) {
      // A dev server builds its page on the first visit, which takes a few seconds.
      const response = await fetch(url, { headers: { accept: "text/html" }, redirect: "manual", signal: AbortSignal.timeout(8_000) });
      const next = response.headers.get("location");
      if (!next) return await titleIn(response.body ?? []);
      const to = new URL(next, url);
      // Another site's title, like a sign-in page's, says nothing about this app.
      if (to.host !== url.host) return "";
      url = to;
    }
  } catch (error) {
    if (error?.cause?.code === "ECONNREFUSED") return null;
  }
  return "";
}

async function titleIn(chunks) {
  const decoder = new TextDecoder();
  let html = "";
  for await (const chunk of chunks) {
    html += decoder.decode(chunk, { stream: true });
    if (html.length > 200_000 || /<\/title>/i.test(html)) break;
  }
  return (/<title[^>]*>([^<]*)/i.exec(html)?.[1] ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
}

/** What a port shows, to name its link: the `folder` its server runs in, its end (`place`), and the page's title. `busy`:
 *  the ports in `INPUT.named` with a server from that folder too. Waits for a server that just started. */
async function describe() {
  const since = Date.now();
  let title = await pageTitle(INPUT.port);
  while (title === null && Date.now() - since < 10_000) {
    await new Promise((done) => setTimeout(done, 250));
    title = await pageTitle(INPUT.port);
  }
  if (title === null) await fail("not_running");
  const home = real(homedir()), at = listener(INPUT.port)[0];
  // A container's port belongs to Docker, whose own folder says nothing.
  const folder = at && at !== "/" && at !== home && !at.includes("/Library/Containers/") ? at : null;
  // A server whose first page is elsewhere. Never through a link: a sandboxed agent can write this folder.
  const index = folder && join(folder, "index.html");
  if (!title && index && lstatSync(index, { throwIfNoEntry: false })?.isFile()) title = await titleIn([Buffer.from(text(index))]);
  const others = folder ? INPUT.named.filter((other) => other.port !== INPUT.port && other.folder === folder) : [];
  await answer({
    ok: true, folder, title,
    place: folder ? (holds(home, folder) ? relative(home, folder) : folder).split(/[\\/]/).filter(Boolean).slice(-4).join("/") : "",
    busy: others.filter((other) => listener(other.port)[0] === folder).map((other) => other.port),
  });
}

await (INPUT.describe ? describe() : INPUT.page ? page() : build()).catch((error) => fail("failed", { message: String(error?.message ?? error) }));
