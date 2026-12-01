import { execFileSync } from "node:child_process";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { RoomPluginApi, PluginCliContext, PluginCliResult } from "@cloudroom/plugin-sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import gpuPlugin, { mergeStagedInto } from "./server.js";

const FAKE_URL = "https://gpu.example.test/signed";
const isPosix = process.platform !== "win32";
const REAL_TAR = isPosix ? execFileSync("which", ["tar"], { encoding: "utf8" }).trim() : "tar";

interface ThreadSetup {
  permissionMode?: "accept-edits" | "auto" | "plan" | "full" | null;
  environmentId?: string | null;
  hostId?: string;
  envPath?: string | null;
  primaryHostId?: string | null;
  failDefaultOptions?: boolean;
}

interface RegisteredCli {
  run: (argv: string[], ctx: PluginCliContext) => Promise<PluginCliResult>;
}

interface CurlMeta {
  argv: string[];
  cwd: string;
  filePath?: string;
  fileMode?: number;
  dirMode?: number;
}

function makeTgzFromDir(srcDir: string, outFile: string, member = "."): void {
  execFileSync(REAL_TAR, ["-czf", outFile, "-C", srcDir, "--", member]);
}

function listTgzMembers(tgzFile: string): string[] {
  const out = execFileSync(REAL_TAR, ["-tzf", tgzFile], { encoding: "utf8" });
  return out
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

function readTgzMember(tgzFile: string, member: string): string {
  return execFileSync(REAL_TAR, ["-xOzf", tgzFile, "--", member], { encoding: "utf8" });
}

describe.skipIf(!isPosix)("gpu plugin local file copy security", () => {
  let root: string;
  let workspace: string;
  let outside: string;
  let dataDir: string;
  let binDir: string;
  let capturedTgz: string;
  let capturedCurlMeta: string;
  let capturedTarArgs: string;
  let downloadTgz: string;
  let savedPath: string | undefined;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "bb-gpu-sec-")));
    workspace = join(root, "workspace");
    outside = join(root, "outside");
    dataDir = join(root, "cloudroom-data");
    binDir = join(root, "bin");
    capturedTgz = join(root, "uploaded.tgz");
    capturedCurlMeta = join(root, "curl-meta.json");
    capturedTarArgs = join(root, "tar-args.json");
    downloadTgz = join(root, "download.tgz");
    await Promise.all([
      mkdir(workspace, { recursive: true }),
      mkdir(outside, { recursive: true }),
      mkdir(dataDir, { recursive: true, mode: 0o700 }),
      mkdir(binDir, { recursive: true }),
    ]);
    await writeFile(join(outside, "secret.txt"), "HOST_SECRET_TOKEN\n");
    await writeFile(join(workspace, "hello.txt"), "workspace-data\n");

    const fakeTar = join(binDir, "tar");
    await writeFile(
      fakeTar,
      `#!${process.execPath}
const fs = require("node:fs");
const cp = require("node:child_process");
const args = process.argv.slice(2);
const logFile = process.env.BB_GPU_TEST_TAR_ARGS;
if (logFile) {
  let prev = [];
  try { prev = JSON.parse(fs.readFileSync(logFile, "utf8")); } catch {}
  prev.push({ argv: args, cwd: process.cwd() });
  fs.writeFileSync(logFile, JSON.stringify(prev));
}
const res = cp.spawnSync(process.env.BB_GPU_TEST_REAL_TAR, args, { stdio: "inherit" });
process.exit(res.status ?? 1);
`,
    );
    await chmod(fakeTar, 0o755);

    const fakeCurl = join(binDir, "curl");
    await writeFile(
      fakeCurl,
      `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const meta = { argv: args, cwd: process.cwd() };
const formIdx = args.indexOf("-F");
if (formIdx >= 0) {
  const spec = args[formIdx + 1] || "";
  const match = /^file=@(.+)$/.exec(spec);
  if (!match) process.exit(2);
  const srcPath = path.resolve(process.cwd(), match[1]);
  meta.filePath = srcPath;
  meta.fileMode = fs.statSync(srcPath).mode & 0o777;
  meta.dirMode = fs.statSync(path.dirname(srcPath)).mode & 0o777;
  fs.copyFileSync(srcPath, process.env.BB_GPU_TEST_CAPTURE_TGZ);
  fs.writeFileSync(process.env.BB_GPU_TEST_CURL_META, JSON.stringify(meta));
  process.exit(0);
}
fs.writeFileSync(process.env.BB_GPU_TEST_CURL_META, JSON.stringify(meta));
const dl = process.env.BB_GPU_TEST_DOWNLOAD_TGZ;
if (!dl || !fs.existsSync(dl)) process.exit(3);
fs.createReadStream(dl).pipe(process.stdout);
`,
    );
    await chmod(fakeCurl, 0o755);

    savedPath = process.env.PATH;
    savedEnv = {
      BB_GPU_TEST_REAL_TAR: process.env.BB_GPU_TEST_REAL_TAR,
      BB_GPU_TEST_TAR_ARGS: process.env.BB_GPU_TEST_TAR_ARGS,
      BB_GPU_TEST_CAPTURE_TGZ: process.env.BB_GPU_TEST_CAPTURE_TGZ,
      BB_GPU_TEST_CURL_META: process.env.BB_GPU_TEST_CURL_META,
      BB_GPU_TEST_DOWNLOAD_TGZ: process.env.BB_GPU_TEST_DOWNLOAD_TGZ,
    };
    process.env.PATH = `${binDir}:${savedPath ?? ""}`;
    process.env.BB_GPU_TEST_REAL_TAR = REAL_TAR;
    process.env.BB_GPU_TEST_TAR_ARGS = capturedTarArgs;
    process.env.BB_GPU_TEST_CAPTURE_TGZ = capturedTgz;
    process.env.BB_GPU_TEST_CURL_META = capturedCurlMeta;
    process.env.BB_GPU_TEST_DOWNLOAD_TGZ = downloadTgz;
  });

  afterEach(async () => {
    process.env.PATH = savedPath;
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });

  async function setupPlugin(
    reply: Record<string, unknown>,
    threadSetup?: ThreadSetup,
  ): Promise<RegisteredCli> {
    let cli: RegisteredCli | undefined;
    const primaryHostId =
      threadSetup && "primaryHostId" in threadSetup ? threadSetup.primaryHostId : "host_local";
    const hostId = threadSetup?.hostId ?? "host_local";
    const environmentId =
      threadSetup && "environmentId" in threadSetup ? threadSetup.environmentId : "env_1";
    const envPath = threadSetup && "envPath" in threadSetup ? threadSetup.envPath : workspace;

    const room = {
      server: {
        experimental_dataDir: dataDir,
      },
      agents: { configure() {} },
      cli: {
        register(def: RegisteredCli) {
          cli = def;
        },
      },
      sdk: {
        cloudroom: {
          async gpu() {
            return reply;
          },
        },
        system: {
          async config() {
            return primaryHostId ? { primaryHostId } : {};
          },
        },
        threads: {
          async defaultExecutionOptions() {
            if (threadSetup?.failDefaultOptions) throw new Error("boom");
            return threadSetup?.permissionMode !== undefined
              ? { permissionMode: threadSetup.permissionMode }
              : { permissionMode: "accept-edits" };
          },
          async get() {
            return { id: "thr_1", environmentId };
          },
        },
        environments: {
          async get() {
            return { id: environmentId, hostId, path: envPath };
          },
        },
      },
    } as unknown as RoomPluginApi;

    await gpuPlugin(room);
    if (!cli) throw new Error("gpu CLI was not registered");
    return cli;
  }

  async function readCurlMeta(): Promise<CurlMeta | null> {
    return await readFile(capturedCurlMeta, "utf8")
      .then((text) => JSON.parse(text) as CurlMeta)
      .catch(() => null);
  }

  async function readTarCalls(): Promise<Array<{ argv: string[]; cwd: string }>> {
    return await readFile(capturedTarArgs, "utf8")
      .then((text) => JSON.parse(text) as Array<{ argv: string[]; cwd: string }>)
      .catch(() => []);
  }

  it("refuses Manual thread upload of an absolute path outside its workspace", async () => {
    const cli = await setupPlugin(
      { output: "", exit_code: 0, upload: { url: FAKE_URL, path: join(outside, "secret.txt") } },
      { permissionMode: "accept-edits" },
    );

    const res = await cli.run(["push", "sess", join(outside, "secret.txt")], {
      cwd: workspace,
      threadId: "thr_1",
    });

    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/outside/i);
    expect(await readCurlMeta()).toBeNull();
  });

  it("refuses Auto thread upload escaping its workspace via .. or forged cwd", async () => {
    const cliRel = await setupPlugin(
      { output: "", exit_code: 0, upload: { url: FAKE_URL, path: "../outside/secret.txt" } },
      { permissionMode: "auto" },
    );
    const resRel = await cliRel.run(["push", "sess", "../outside/secret.txt"], {
      cwd: workspace,
      threadId: "thr_1",
    });
    expect(resRel.exitCode).toBe(1);
    expect(await readCurlMeta()).toBeNull();

    const cliCwd = await setupPlugin(
      { output: "", exit_code: 0, upload: { url: FAKE_URL, path: "secret.txt" } },
      { permissionMode: "auto" },
    );
    const resCwd = await cliCwd.run(["push", "sess", "secret.txt"], {
      cwd: outside,
      threadId: "thr_1",
    });
    expect(resCwd.exitCode).toBe(1);
    expect(await readCurlMeta()).toBeNull();
  });

  it("refuses Manual thread upload following a file or directory symlink outside its workspace", async () => {
    await symlink(join(outside, "secret.txt"), join(workspace, "leak.txt"));
    await symlink(outside, join(workspace, "outside-dir"));

    const cliFile = await setupPlugin(
      { output: "", exit_code: 0, upload: { url: FAKE_URL, path: "leak.txt" } },
      { permissionMode: "accept-edits" },
    );
    expect((await cliFile.run(["push", "sess", "leak.txt"], { cwd: workspace, threadId: "thr_1" })).exitCode).toBe(1);
    expect(await readCurlMeta()).toBeNull();

    const cliDir = await setupPlugin(
      { output: "", exit_code: 0, upload: { url: FAKE_URL, path: "outside-dir/secret.txt" } },
      { permissionMode: "accept-edits" },
    );
    expect(
      (await cliDir.run(["push", "sess", "outside-dir/secret.txt"], { cwd: workspace, threadId: "thr_1" })).exitCode,
    ).toBe(1);
    expect(await readCurlMeta()).toBeNull();
  });

  it("fails closed when thread permissionMode cannot be read or thread runs on a remote host", async () => {
    const cliUnreadable = await setupPlugin(
      { output: "", exit_code: 0, upload: { url: FAKE_URL, path: join(outside, "secret.txt") } },
      { failDefaultOptions: true },
    );
    expect(
      (await cliUnreadable.run(["push", "sess", join(outside, "secret.txt")], { cwd: workspace, threadId: "thr_1" }))
        .exitCode,
    ).toBe(1);
    expect(await readCurlMeta()).toBeNull();

    const cliRemoteFull = await setupPlugin(
      { output: "", exit_code: 0, upload: { url: FAKE_URL, path: "hello.txt" } },
      { permissionMode: "full", hostId: "host_remote", primaryHostId: "host_local" },
    );
    expect(
      (await cliRemoteFull.run(["push", "sess", "hello.txt"], { cwd: workspace, threadId: "thr_1" })).exitCode,
    ).toBe(1);
    expect(await readCurlMeta()).toBeNull();
  });

  it("prefixes non-dot tar members with ./ after -- to neutralize bsdtar @archive, -Cdir, and GNU tar options", async () => {
    await writeFile(join(workspace, "spec.mtree"), `stolen.txt type=file contents=${join(outside, "secret.txt")}\n`);
    await writeFile(join(workspace, "@spec.mtree"), "literal-at-file\n");
    await writeFile(join(workspace, "-Coutside"), "literal-dash-c-file\n");
    await writeFile(join(workspace, "--checkpoint=1"), "literal-option-file\n");
    await mkdir(join(workspace, "@types"), { recursive: true });
    await writeFile(join(workspace, "@types", "index.d.ts"), "export type Ok = true;\n");

    for (const [name, expectedText] of [
      ["./@spec.mtree", "literal-at-file\n"],
      ["./-Coutside", "literal-dash-c-file\n"],
      ["./--checkpoint=1", "literal-option-file\n"],
    ] as const) {
      await rm(capturedTarArgs, { force: true });
      await rm(capturedTgz, { force: true });
      const base = name.slice(2);
      const cli = await setupPlugin(
        { output: "", exit_code: 0, upload: { url: FAKE_URL, path: name } },
        { permissionMode: "accept-edits" },
      );
      const res = await cli.run(["push", "sess", name], { cwd: workspace, threadId: "thr_1" });
      expect(res.exitCode, `${name}: ${res.stderr ?? ""}`).toBe(0);

      const tarCalls = await readTarCalls();
      expect(tarCalls).toHaveLength(1);
      const args = tarCalls[0]!.argv;
      const dashDash = args.indexOf("--");
      expect(dashDash).toBeGreaterThan(-1);
      expect(args[dashDash + 1]).toBe(`./${base}`);

      const members = listTgzMembers(capturedTgz);
      expect(members).toEqual([`./${base}`]);
      expect(readTgzMember(capturedTgz, `./${base}`)).toBe(expectedText);
    }

    await rm(capturedTarArgs, { force: true });
    await rm(capturedTgz, { force: true });
    const cliScoped = await setupPlugin(
      { output: "", exit_code: 0, upload: { url: FAKE_URL, path: "@types" } },
      { permissionMode: "accept-edits" },
    );
    const resScoped = await cliScoped.run(["push", "sess", "@types"], { cwd: workspace, threadId: "thr_1" });
    expect(resScoped.exitCode).toBe(0);
    expect(readTgzMember(capturedTgz, "./@types/index.d.ts")).toBe("export type Ok = true;\n");
  });

  it("writes the temporary upload archive inside a 0700 server-private dataDir temp folder with 0600 mode and cleans it up", async () => {
    const cli = await setupPlugin(
      { output: "", exit_code: 0, upload: { url: FAKE_URL, path: "hello.txt" } },
      { permissionMode: "accept-edits" },
    );
    const res = await cli.run(["push", "sess", "hello.txt"], { cwd: workspace, threadId: "thr_1" });
    expect(res.exitCode).toBe(0);

    const meta = await readCurlMeta();
    expect(meta?.filePath).toBeTruthy();
    expect(meta!.filePath!.startsWith(join(dataDir, ".cloudroom-tmp"))).toBe(true);
    expect(meta!.dirMode).toBe(0o700);
    expect(meta!.fileMode).toBe(0o600);
    expect(await lstat(meta!.filePath!).then(() => true, () => false)).toBe(false);
  });

  it("does not leak target contents when pushing a workspace folder containing an outbound symlink", async () => {
    await mkdir(join(workspace, "bundle"), { recursive: true });
    await writeFile(join(workspace, "bundle", "ok.txt"), "ok\n");
    await symlink(join(outside, "secret.txt"), join(workspace, "bundle", "bad-link"));

    const cli = await setupPlugin(
      { output: "", exit_code: 0, upload: { url: FAKE_URL, path: "bundle" } },
      { permissionMode: "accept-edits" },
    );
    const res = await cli.run(["push", "sess", "bundle"], { cwd: workspace, threadId: "thr_1" });
    expect(res.exitCode).toBe(0);
    const rawArchive = await readFile(capturedTgz);
    expect(rawArchive.includes(Buffer.from("HOST_SECRET_TOKEN"))).toBe(false);
  });

  it("refuses Manual thread download outside its workspace or through a symlinked/dangling target directory", async () => {
    const src = join(root, "dl-src");
    await mkdir(src, { recursive: true });
    await writeFile(join(src, "pwn.txt"), "OVERWRITTEN\n");
    makeTgzFromDir(src, downloadTgz);

    await symlink(outside, join(workspace, "link-out"));
    await symlink(join(outside, "missing-dir"), join(workspace, "dangling-out"));

    for (const badDir of [outside, "../outside", "link-out", "dangling-out/nested"]) {
      const cli = await setupPlugin(
        { output: "", exit_code: 0, download: { url: FAKE_URL, dir: badDir } },
        { permissionMode: "accept-edits" },
      );
      const res = await cli.run(["pull", "sess", "remote", badDir], {
        cwd: workspace,
        threadId: "thr_1",
      });
      expect(res.exitCode, badDir).toBe(1);
    }
    expect(await readdir(outside)).toEqual(["secret.txt"]);
  });

  it("stages restricted download inside server-private dataDir (never inside the agent-writable workspace)", async () => {
    const src = join(root, "dl-src");
    await mkdir(src, { recursive: true });
    await writeFile(join(src, "result.txt"), "good-output\n");
    makeTgzFromDir(src, downloadTgz);

    const cli = await setupPlugin(
      { output: "", exit_code: 0, download: { url: FAKE_URL, dir: "out" } },
      { permissionMode: "accept-edits" },
    );
    const res = await cli.run(["pull", "sess", "remote", "out"], {
      cwd: workspace,
      threadId: "thr_1",
    });
    expect(res.exitCode, res.stderr).toBe(0);
    expect(await readFile(join(workspace, "out", "result.txt"), "utf8")).toBe("good-output\n");

    const curlMeta = await readCurlMeta();
    expect(curlMeta?.cwd.startsWith(join(dataDir, ".cloudroom-tmp"))).toBe(true);
    expect(curlMeta?.cwd.startsWith(workspace)).toBe(false);

    const tarCalls = await readTarCalls();
    expect(tarCalls).toHaveLength(1);
    const cIndex = tarCalls[0]!.argv.indexOf("-C");
    expect(cIndex).toBeGreaterThan(-1);
    const extractDir = tarCalls[0]!.argv[cIndex + 1]!;
    expect(extractDir.startsWith(join(dataDir, ".cloudroom-tmp"))).toBe(true);
    expect(extractDir.startsWith(workspace)).toBe(false);
    // Staging dir is cleaned up after merge.
    expect(await lstat(extractDir).then(() => true, () => false)).toBe(false);
  });

  it("refuses restricted download overwriting a pre-existing file or directory symlink in the workspace", async () => {
    const src = join(root, "dl-src");
    await mkdir(join(src, "sub"), { recursive: true });
    await writeFile(join(src, "secret.txt"), "OVERWRITTEN\n");
    await writeFile(join(src, "sub", "injected.txt"), "INJECTED\n");
    makeTgzFromDir(src, downloadTgz);

    const dest = join(workspace, "target");
    await mkdir(dest, { recursive: true });
    await symlink(join(outside, "secret.txt"), join(dest, "secret.txt"));

    const cli1 = await setupPlugin(
      { output: "", exit_code: 0, download: { url: FAKE_URL, dir: "target" } },
      { permissionMode: "accept-edits" },
    );
    expect((await cli1.run(["pull", "sess", "remote", "target"], { cwd: workspace, threadId: "thr_1" })).exitCode).toBe(1);
    expect(await readFile(join(outside, "secret.txt"), "utf8")).toBe("HOST_SECRET_TOKEN\n");

    await rm(join(dest, "secret.txt"));
    await symlink(outside, join(dest, "sub"));

    const cli2 = await setupPlugin(
      { output: "", exit_code: 0, download: { url: FAKE_URL, dir: "target" } },
      { permissionMode: "accept-edits" },
    );
    expect((await cli2.run(["pull", "sess", "remote", "target"], { cwd: workspace, threadId: "thr_1" })).exitCode).toBe(1);
    expect(await readdir(outside)).toEqual(["secret.txt"]);
  });

  it("refuses restricted download containing escaping, absolute, or dangling symlinks without leaving partial files", async () => {
    for (const [label, target] of [
      ["escaping-rel", "../../outside/secret.txt"],
      ["absolute", join(outside, "secret.txt")],
      ["dangling", "does-not-exist"],
    ] as const) {
      const src = join(root, `dl-${label}`);
      await mkdir(src, { recursive: true });
      await writeFile(join(src, "innocent.txt"), "hello\n");
      await symlink(target, join(src, "bad-link"));
      makeTgzFromDir(src, downloadTgz);

      const outDir = join(workspace, `out-${label}`);
      const cli = await setupPlugin(
        { output: "", exit_code: 0, download: { url: FAKE_URL, dir: `out-${label}` } },
        { permissionMode: "accept-edits" },
      );
      const res = await cli.run(["pull", "sess", "remote", `out-${label}`], {
        cwd: workspace,
        threadId: "thr_1",
      });
      expect(res.exitCode, label).toBe(1);
      expect(await readdir(outDir).catch(() => [])).toEqual([]);
    }
  });

  it("allows restricted thread download with safe internal symlinks and read-only nested directories", async () => {
    const src = join(root, "dl-good");
    await mkdir(join(src, "ro-dir"), { recursive: true });
    await writeFile(join(src, "ro-dir", "weights.bin"), "weights\n");
    await symlink("ro-dir/weights.bin", join(src, "latest.bin"));
    await chmod(join(src, "ro-dir"), 0o555);
    try {
      makeTgzFromDir(src, downloadTgz);
    } finally {
      await chmod(join(src, "ro-dir"), 0o755);
    }

    const cli = await setupPlugin(
      { output: "", exit_code: 0, download: { url: FAKE_URL, dir: "nested/output" } },
      { permissionMode: "accept-edits" },
    );
    const res = await cli.run(["pull", "sess", "remote", "nested/output"], {
      cwd: workspace,
      threadId: "thr_1",
    });
    expect(res.exitCode, res.stderr).toBe(0);
    expect(await readFile(join(workspace, "nested", "output", "ro-dir", "weights.bin"), "utf8")).toBe("weights\n");
    expect(await readFile(join(workspace, "nested", "output", "latest.bin"), "utf8")).toBe("weights\n");
    await chmod(join(workspace, "nested", "output", "ro-dir"), 0o755);
  });

  it("keeps Full Access local threads and direct CLI invocations working outside the workspace", async () => {
    const cliFull = await setupPlugin(
      { output: "", exit_code: 0, upload: { url: FAKE_URL, path: join(outside, "secret.txt") } },
      { permissionMode: "full" },
    );
    const resFull = await cliFull.run(["push", "sess", join(outside, "secret.txt")], {
      cwd: workspace,
      threadId: "thr_1",
    });
    expect(resFull.exitCode, resFull.stderr).toBe(0);
    expect(readTgzMember(capturedTgz, "./secret.txt")).toBe("HOST_SECRET_TOKEN\n");

    const cliUser = await setupPlugin({
      output: "",
      exit_code: 0,
      upload: { url: FAKE_URL, path: join(outside, "secret.txt") },
    });
    const resUser = await cliUser.run(["push", "sess", join(outside, "secret.txt")], {
      cwd: workspace,
    });
    expect(resUser.exitCode, resUser.stderr).toBe(0);
  });

  it("supports symlinked workspace roots and pushing '.' or the workspace folder itself", async () => {
    const workspaceAlias = join(root, "workspace-alias");
    await symlink(workspace, workspaceAlias);

    const cliDot = await setupPlugin(
      { output: "", exit_code: 0, upload: { url: FAKE_URL, path: "." } },
      { permissionMode: "accept-edits", envPath: workspaceAlias },
    );
    const resDot = await cliDot.run(["push", "sess", "."], { cwd: workspaceAlias, threadId: "thr_1" });
    expect(resDot.exitCode, resDot.stderr).toBe(0);
    expect(readTgzMember(capturedTgz, "./hello.txt")).toBe("workspace-data\n");

    const cliSelf = await setupPlugin(
      { output: "", exit_code: 0, upload: { url: FAKE_URL, path: workspaceAlias } },
      { permissionMode: "accept-edits", envPath: workspaceAlias },
    );
    const resSelf = await cliSelf.run(["push", "sess", workspaceAlias], { cwd: workspaceAlias, threadId: "thr_1" });
    expect(resSelf.exitCode, resSelf.stderr).toBe(0);
    expect(readTgzMember(capturedTgz, "./workspace/hello.txt")).toBe("workspace-data\n");
  });

  it("refuses a symlinked dataDir/.cloudroom-tmp staging base", async () => {
    await symlink(outside, join(dataDir, ".cloudroom-tmp"));
    const cli = await setupPlugin(
      { output: "", exit_code: 0, upload: { url: FAKE_URL, path: "hello.txt" } },
      { permissionMode: "accept-edits" },
    );
    const res = await cli.run(["push", "sess", "hello.txt"], { cwd: workspace, threadId: "thr_1" });
    expect(res.exitCode).toBe(1);
    expect(await readCurlMeta()).toBeNull();
  });

  it("refuses mid-merge parent directory symlink swaps before rename", async () => {
    const stage = join(dataDir, ".cloudroom-tmp", "stage-race");
    await mkdir(join(stage, "sub"), { recursive: true });
    await writeFile(join(stage, "sub", "payload.txt"), "ESCAPED\n");

    const dest = join(workspace, "out");
    await mkdir(join(dest, "sub"), { recursive: true });

    let swapped = false;
    await expect(
      mergeStagedInto(workspace, stage, dest, {
        rename,
        async beforeEntry(destDir, name) {
          if (!swapped && destDir === join(dest, "sub") && name === "payload.txt") {
            swapped = true;
            await rm(destDir, { recursive: true, force: true });
            await symlink(outside, destDir);
          }
        },
      }),
    ).rejects.toThrow(/symlink/i);

    expect(await readdir(outside)).toEqual(["secret.txt"]);
  });

  it("falls back to safe copy and unlink on EXDEV for files, read-only dirs, and internal symlinks", async () => {
    const stage = join(dataDir, ".cloudroom-tmp", "stage-exdev");
    await mkdir(join(stage, "ro-dir"), { recursive: true });
    await writeFile(join(stage, "ro-dir", "readonly.txt"), "exdev-readonly\n");
    await chmod(join(stage, "ro-dir", "readonly.txt"), 0o444);
    await writeFile(join(stage, "top.txt"), "exdev-top\n");
    await symlink("ro-dir/readonly.txt", join(stage, "latest.txt"));
    await chmod(join(stage, "ro-dir"), 0o555);

    const dest = join(workspace, "exdev-out");
    await mkdir(dest, { recursive: true });

    const exdevRename = async (src: string, dst: string) => {
      // Simulate cross-device failure whenever moving from stage into dest, while allowing same-dir atomic renames.
      if (dirname(src) !== dirname(dst)) {
        const err = new Error("EXDEV: cross-device link not permitted") as NodeJS.ErrnoException;
        err.code = "EXDEV";
        throw err;
      }
      await rename(src, dst);
    };

    let roDirMode = 0;
    try {
      await mergeStagedInto(workspace, stage, dest, { rename: exdevRename });
      roDirMode = (await lstat(join(dest, "ro-dir"))).mode & 0o777;
    } finally {
      await chmod(join(stage, "ro-dir"), 0o755).catch(() => {});
      await chmod(join(dest, "ro-dir"), 0o755).catch(() => {});
    }

    expect(roDirMode).toBe(0o555);
    expect(await readFile(join(dest, "top.txt"), "utf8")).toBe("exdev-top\n");
    expect(await readFile(join(dest, "ro-dir", "readonly.txt"), "utf8")).toBe("exdev-readonly\n");
    expect((await lstat(join(dest, "ro-dir", "readonly.txt"))).mode & 0o777).toBe(0o444);
    expect(await readlink(join(dest, "latest.txt"))).toBe("ro-dir/readonly.txt");
    // Staged files were unlinked after copy.
    expect(await readdir(stage)).toEqual(["ro-dir"]);
    expect(await readdir(join(stage, "ro-dir"))).toEqual([]);
  });
});
