// The Publish button's script (assets/publish-site.mjs), run as the host daemon runs it: Node reads it on stdin. On the
// user's computer it must run no project code, since sandboxed agents can write the project and the script runs outside
// every sandbox (docs/scopes/security.md). Only a Cloud sandbox builds.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CLOUDROOM_PUBLISH_SITE_SCRIPT_PATH } from "../../src/cloudroom-workspace-asset.js";

const POSIX = process.platform !== "win32";
const NOW = Date.now() / 1000;
let home = "", app = "", marker = "";

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "publish-site-")));
  app = join(home, "app");
  marker = join(home, "build-ran");
  // The build an agent could plant: it would run as the user, outside the sandbox.
  write("package.json", JSON.stringify({ scripts: { build: `node -e "const fs = require('fs'); fs.writeFileSync(process.env.MARKER, 'ran'); fs.mkdirSync('dist', { recursive: true }); fs.writeFileSync('dist/index.html', 'built')"` } }), -100);
  write("src/main.js", "console.log(1);", -100);
  write("index.html", "<div id=root></div>", -100);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** Writes a file in the app, `age` seconds from now. */
function write(path: string, text: string, age: number, folder = app) {
  const full = join(folder, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text);
  utimesSync(full, NOW + age, NOW + age);
}

async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function publish(input: { build: boolean; look?: boolean; folders?: string[]; port?: number }) {
  const script = `const INPUT = ${JSON.stringify({ port: input.port ?? await freePort(), folders: input.folders ?? [app], build: input.build, look: input.look })};\n${readFileSync(CLOUDROOM_PUBLISH_SITE_SCRIPT_PATH, "utf8")}`;
  const run = spawnSync(process.execPath, ["--input-type=module", "-"], { input: script, cwd: home, encoding: "utf8", timeout: 60_000, env: { ...process.env, MARKER: marker } });
  return JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "null") as Record<string, unknown>;
}

/** Runs a program that prints its port. */
async function running<T>(args: string[], cwd: string, use: (port: number) => Promise<T>): Promise<T> {
  const server = spawn(process.execPath, args, { cwd, stdio: ["ignore", "pipe", "ignore"] });
  try {
    return await use(Number(await new Promise<string>((resolve) => server.stdout.once("data", (chunk: Buffer) => resolve(chunk.toString())))));
  } finally {
    server.kill();
  }
}

describe("on the user's computer", () => {
  it("never runs the project's build, and asks for one when there is none", async () => {
    expect(await publish({ build: false })).toEqual({ ok: false, code: "needs_build", folder: app });
    expect(existsSync(marker)).toBe(false);
  });

  it("tells a static site from an API or a server-rendered app before any build", async () => {
    rmSync(join(app, "index.html"));
    const code = async (tools: string[]) => {
      write("package.json", JSON.stringify({ scripts: { build: "x" }, devDependencies: Object.fromEntries(tools.map((name) => [name, "1"])) }), -100);
      return (await publish({ build: false })).code;
    };
    for (const tools of [[], ["express"], ["nuxt"], ["vite", "@react-router/node"], ["vite", "@sveltejs/kit"], ["next"]]) expect([tools, await code(tools)]).toEqual([tools, "needs_server"]);
    for (const tools of [["astro"], ["react-scripts"], ["vite", "@sveltejs/kit", "@sveltejs/adapter-static"]]) expect([tools, await code(tools)]).toEqual([tools, "needs_build"]);
    write("astro.config.mjs", 'export default { output: "server" }', -100);
    expect(await code(["astro"])).toBe("needs_server");
    write("dist/index.html", "an earlier build", -200);
    expect(await code(["parcel"])).toBe("needs_build");
  });

  it.skipIf(!POSIX)("offers no page that the project's own server shows, nor an API next to the site", async () => {
    const program = "require('http').createServer((_, reply) => reply.end('<!doctype html>')).listen(0, '127.0.0.1', function () { console.log(this.address().port); })";
    const codes = [];
    for (const path of ["server.js", "node_modules/tsx/dist/cli.js", "node_modules/vite/bin/vite.js"]) {
      write(path, program, -100);
      codes.push(await running([path], app, async (port) => (await publish({ build: false, look: true, port })).code));
    }
    expect(codes).toEqual(["needs_server", "needs_server", "needs_build"]);
  });

  it("publishes a build newer than every source, without building", async () => {
    write("dist/index.html", "old build", -10);
    write("dist/assets/app.js", "1", -10);
    expect(await publish({ build: false })).toMatchObject({ ok: true, root: app, folder: "dist", built: true });
    expect(existsSync(marker)).toBe(false);
  });

  it("asks for a new build once a source, hidden ones like .env included, changed after it", async () => {
    write("dist/index.html", "old build", -10);
    write("src/main.js", "console.log(2);", 0);
    expect(await publish({ build: false })).toMatchObject({ code: "needs_build" });
    write("src/main.js", "console.log(2);", -100);
    write(".env", "VITE_API=https://example.com", 0);
    expect(await publish({ build: false })).toMatchObject({ code: "needs_build" });
    write(".env", "VITE_API=https://example.com", -100);
    write(".postcssrc.json", "{}", 0);
    expect(await publish({ build: false })).toMatchObject({ code: "needs_build" });
    expect(existsSync(marker)).toBe(false);
  });

  it("doesn't count what no build reads: Git's files, caches, logs and hidden folders", async () => {
    write("dist/index.html", "old build", -10);
    for (const file of [".gitignore", ".eslintcache", ".DS_Store", "npm-debug.log", ".claude/settings.json", ".idea/workspace.xml"]) write(file, "x", 0);
    expect(await publish({ build: false })).toMatchObject({ ok: true, folder: "dist" });
  });

  it("publishes the site's home page, not a newer page inside it", async () => {
    write("dist/index.html", "home", -20);
    write("dist/docs/index.html", "docs", -10);
    expect(await publish({ build: false })).toMatchObject({ ok: true, folder: "dist" });
  });

  it.skipIf(!POSIX)("never takes a build folder that is a link", async () => {
    write("index.html", "elsewhere", -10, join(home, "elsewhere"));
    symlinkSync(join(home, "elsewhere"), join(app, "dist"));
    expect(await publish({ build: false })).toMatchObject({ code: "needs_build" });
  });

  it("publishes a plain page as it is", async () => {
    write("package.json", "{}", -100);
    write("index.html", "<h1>hi</h1>", -10);
    expect(await publish({ build: false })).toMatchObject({ ok: true, folder: ".", built: false });
  });

  it.skipIf(!POSIX)("counts the repository's other packages as sources of the page's app", async () => {
    const repo = join(home, "repo"), web = join(repo, "apps", "web");
    write(".git/HEAD", "ref: refs/heads/main", -100, repo);
    write("package.json", JSON.stringify({ scripts: { build: "vite build" } }), -100, web);
    write("dist/index.html", "built", -10, web);
    write("packages/ui/src/button.js", "export {}", -100, repo);
    // The page's dev server, in the app's folder: the script finds the app by its port.
    await running(["-e", "const s = require('net').createServer().listen(0, '127.0.0.1', () => console.log(s.address().port))"], web, async (port) => {
      expect(await publish({ build: false, folders: [repo], port })).toMatchObject({ ok: true, root: repo, folder: "apps/web/dist" });
      write("packages/ui/src/button.js", "export const x = 1", 0, repo);
      expect(await publish({ build: false, folders: [repo], port })).toEqual({ ok: false, code: "needs_build", folder: web });
    });
  });
});

describe("in a Cloud sandbox", () => {
  it("runs the project's build", async () => {
    expect(await publish({ build: true })).toMatchObject({ ok: true, folder: "dist", built: true });
    expect(readFileSync(marker, "utf8")).toBe("ran");
  });
});
