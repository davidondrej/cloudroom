import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  constants,
  openSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  createBrowserHarnessShimInstaller,
  installBrowserHarnessShim,
} from "./browser-harness.js";
import { BROWSER_HARNESS_LOCK } from "./browser-harness-lock.js";

const roots: string[] = [];
const daemons: ChildProcess[] = [];

const CLOUDROOM_ROUTING_ENV = new Set([
  "ROOM_THREAD_ID",
  "ROOM_PROJECT_ID",
  "ROOM_SERVER_URL",
  "ROOM_CLI",
  "ROOM_CLI_CMD",
  "ROOM_DATA_DIR",
  "ROOM_HOST_DAEMON_PORT",
  "CLOUDROOM_SERVER_URL",
]);

function shimEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!CLOUDROOM_ROUTING_ENV.has(key)) env[key] = value;
  }
  return { ...env, ...overrides };
}

afterEach(() => {
  for (const child of daemons.splice(0)) child.kill();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

// #1087: one failed write, or a deleted shim, used to leave agents without browser-harness until the
// daemon restarted. A file where the folder goes fails the write even as root. Repairs after start
// never hold the caller: overlapping ones still leave a whole shim, and a blocked read (a FIFO) returns.
it.skipIf(process.platform === "win32").each([
  ["a write that failed at daemon start", "start", 1],
  ["a shim deleted after start", "deleted", 0],
  ["overlapping repairs", "overlap", 0],
  ["a shim whose read blocks", "stuck", 0],
  ["a write that fails after a good start", "later", 1],
] as const)("each refresh repairs %s", async (_name, when, errorCount) => {
  const root = mkdtempSync(join(tmpdir(), "browser-harness-"));
  roots.push(root);
  const reference = await installBrowserHarnessShim(join(root, "reference"));
  const shimText = readFileSync(
    join(reference ?? "", "browser-harness"),
    "utf8",
  );
  const bin = join(root, "bin");
  const shim = join(bin, "browser-harness");
  const errors: unknown[] = [];
  const install = createBrowserHarnessShimInstaller(root, (error) =>
    errors.push(error),
  );
  if (when === "start") writeFileSync(bin, "");
  expect(await install()).toBe(when === "start" ? undefined : bin);
  rmSync(when === "start" || when === "later" ? bin : shim, {
    recursive: true,
    force: true,
  });
  if (when === "later") writeFileSync(bin, "");
  if (when === "stuck") spawnSync("mkfifo", [shim]);
  const calls = when === "overlap" ? 5 : 1;
  expect(await Promise.all(Array.from({ length: calls }, install))).toEqual(
    Array(calls).fill(bin),
  );
  // Unblocks the read with an empty FIFO once it has started, so the repair can replace it.
  if (when === "stuck") {
    await vi.waitFor(() =>
      closeSync(openSync(shim, constants.O_WRONLY | constants.O_NONBLOCK)),
    );
  }
  await vi.waitFor(() => expect(errors).toHaveLength(errorCount));
  if (when === "later") return expect(existsSync(shim)).toBe(false);
  await vi.waitFor(() =>
    expect(statSync(shim).isFile() && readFileSync(shim, "utf8")).toBe(
      shimText,
    ),
  );
  expect(readdirSync(bin)).toEqual(["browser-harness"]);
});

const supported =
  ["darwin", "linux"].includes(process.platform) &&
  ["arm64", "x64"].includes(process.arch);

// #4496: a stand-in daemon whose command is exactly `<python> -m browser_harness.daemon[ extra]`, as ps shows a real one,
// and whether it still runs (a stopped child shows as a zombie until Node reaps it). It ends when its stdin closes.
// Its own session, as a real daemon's: `sh -m` turns on job control and would take over the terminal vitest runs in.
function daemon(python: string, ...extra: string[]) {
  const cwd = mkdtempSync(join(tmpdir(), "browser-harness-daemon-"));
  roots.push(cwd);
  writeFileSync(join(cwd, "browser_harness.daemon"), "read x\n");
  const child = spawn("/bin/sh", ["-m", "browser_harness.daemon", ...extra], {
    argv0: python,
    cwd,
    detached: true,
    stdio: ["pipe", "ignore", "ignore"],
  });
  daemons.push(child);
  return child;
}
const running = (pid?: number) =>
  /^[^Z]/.test(
    spawnSync("ps", ["-o", "stat=", "-p", String(pid)], {
      encoding: "utf8",
    }).stdout.trim(),
  );

// A first run of the shim with a fake `curl` that saves where it downloads to,
// waits `delay` seconds, then fails the checksum check, so nothing is fetched
// or run. A space in the data folder's path must not matter.
async function firstRun(delay: number) {
  const root = mkdtempSync(join(tmpdir(), "browser-harness-"));
  roots.push(root);
  const dataDir = join(root, "data folder");
  const temp = join(root, "temp");
  const fakeBin = join(root, "fake-bin");
  mkdirSync(temp);
  mkdirSync(fakeBin);
  writeFileSync(
    join(fakeBin, "curl"),
    `#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && out=$2; shift; done\nprintf %s "$out" > "$CURL_OUTPUT"\nsleep ${delay}\nprintf junk > "$out"\n`,
  );
  chmodSync(join(fakeBin, "curl"), 0o755);
  const bin = await installBrowserHarnessShim(dataDir);
  return {
    fakeBin,
    home: join(dataDir, "browser-harness"),
    output: join(root, "curl-output"),
    shim: join(bin ?? "", "browser-harness"),
    temp,
    env: shimEnv({
      CURL_OUTPUT: join(root, "curl-output"),
      PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
      TMPDIR: temp,
    }),
  };
}

it.skipIf(!supported)("stops waiting without removing another installer's lock", async () => {
  const { home, fakeBin, shim, env, output } = await firstRun(0);
  const lock = join(home, "install.lock");
  mkdirSync(lock, { recursive: true });
  writeFileSync(join(fakeBin, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  const result = spawnSync(shim, ["--version"], { env, encoding: "utf8", timeout: 5000 });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("timed out waiting for the install lock");
  expect(existsSync(lock)).toBe(true);
  expect(existsSync(output)).toBe(false);
});

it.skipIf(!supported)("waits for another install but fails when the sandbox denies the lock", async () => {
  const { home, fakeBin, shim, env, output } = await firstRun(0);
  const run = () => spawnSync(shim, ["--version"], { cwd: home, env, encoding: "utf8", timeout: 2000 });
  mkdirSync(home);
  // Deny the lock mkdir even when tests run as root.
  const mkdir = join(fakeBin, "mkdir");
  writeFileSync(mkdir, '#!/bin/sh\n[ "$1" = -p ]\n', { mode: 0o755 });
  const denied = run();
  expect(denied.status).toBe(1);
  expect(denied.stderr).toContain("cannot create the install lock");
  expect(existsSync(output)).toBe(false);

  rmSync(mkdir);
  mkdirSync(join(home, "install.lock"));
  writeFileSync(
    join(fakeBin, "sleep"),
    '#!/bin/sh\nif [ "$1" = 1 ]; then rmdir install.lock && echo released; fi\n',
    { mode: 0o755 },
  );
  const waited = run();
  expect(waited.stdout).toContain("released");
  expect(waited.stderr).toContain("uv checksum mismatch");
  expect(readdirSync(home)).toEqual([]);
});

it.skipIf(!supported)(
  "downloads uv into the data folder, never the OS temp folder",
  async () => {
    // uv runs from this download outside any sandbox. Read-only Mac commands
    // and sandboxed agents can change files in the OS temp folder.
    const run = await firstRun(0);

    const result = spawnSync(run.shim, ["--version"], {
      encoding: "utf8",
      env: run.env,
    });

    expect(result.stderr).toContain("uv checksum mismatch");
    const download = readFileSync(run.output, "utf8");
    expect(download.startsWith(`${run.home}/install.`)).toBe(true);
    expect(download.endsWith("/uv.tgz")).toBe(true);
    expect(readdirSync(run.temp)).toEqual([]);
    // The download and the install lock are gone.
    expect(readdirSync(run.home)).toEqual([]);
  },
);

it.skipIf(!supported)(
  "removes its download and lock when it is stopped mid-install",
  async () => {
    const run = await firstRun(30);
    // In its own process group, like an agent's command that times out.
    const child = spawn(run.shim, ["--version"], {
      detached: true,
      env: run.env,
      stdio: "ignore",
    });
    const exited = new Promise((resolve) => child.once("exit", resolve));
    const pid = child.pid;
    if (pid === undefined) throw new Error("The shim did not start");
    await vi.waitFor(() => expect(existsSync(run.output)).toBe(true), {
      timeout: 10_000,
    });

    process.kill(-pid, "SIGTERM");
    await exited;

    expect(readdirSync(run.home)).toEqual([]);
  },
);

// #3606: antivirus or a cleanup tool can remove an executable and leave .ready, so every run failed at exec.
it.skipIf(!supported).each(["browser-harness", "python"])(
  "reinstalls when .ready remains but bin/%s is gone",
  async (gone) => {
    const run = await firstRun(0);
    const venv = join(run.home, "0.1.16");
    mkdirSync(join(venv, "bin"), { recursive: true });
    writeFileSync(join(venv, ".ready"), "");
    for (const name of ["browser-harness", "python"]) {
      if (name !== gone)
        writeFileSync(join(venv, "bin", name), "#!/bin/sh\n", { mode: 0o755 });
    }

    const result = spawnSync(run.shim, ["--version"], {
      encoding: "utf8",
      env: run.env,
    });

    expect(result.stderr).toContain("installing 0.1.16");
    expect(result.stderr).toContain("uv checksum mismatch");
  },
);

// #5439: the lock pins each package to one version with its hashes, browser-harness at the version the shim names.
it.skipIf(process.platform === "win32")(
  "locks browser-harness at the shim's version, every package hashed",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "browser-harness-"));
    roots.push(root);
    const shim = join(
      (await installBrowserHarnessShim(root)) ?? "",
      "browser-harness",
    );
    const version = /^version=(\S+)$/m.exec(readFileSync(shim, "utf8"))?.[1];
    expect(/^browser-harness==(\S+) /m.exec(BROWSER_HARNESS_LOCK)?.[1]).toBe(
      version,
    );
    for (const line of BROWSER_HARNESS_LOCK.split("\n"))
      expect(line).toMatch(
        /^[a-z0-9-]+==[\w.]+( --hash=sha256:[0-9a-f]{64})+$/,
      );
  },
);

// #4330: uv's own connection can fail to reach PyPI where curl's works, so the install retries with every download
// through curl, served to uv on loopback (past any proxy uv reads). When curl fails too, the error names curl's.
// #5439: both tries install the hashed lock, wheels only.
it.skipIf(!supported).each([
  ["", true, "0.1.16 from the mirror|127.0.0.1,example.com"],
  ["1", false, "curl could not either (curl: (7) Failed to connect"],
])(
  "retries a uv install with downloads through curl (curl fails: %j)",
  async (curlFails, ok, expected) => {
    const root = mkdtempSync(join(tmpdir(), "browser-harness-"));
    roots.push(root);
    const shim = join(
      (await installBrowserHarnessShim(join(root, "data"))) ?? "",
      "browser-harness",
    );
    // The shim's own uv target and checksum for this machine.
    const machine = spawnSync("uname", ["-sm"], { encoding: "utf8" });
    const [, target, sum] =
      new RegExp(
        `${machine.stdout.trim().replace(" ", "-")}[^)]*\\) target=(\\S+) sum=(\\w+)`,
      ).exec(readFileSync(shim, "utf8")) ?? [];
    const fake = join(root, "fake-bin");
    mkdirSync(join(root, "uv", `uv-${target}`), { recursive: true });
    mkdirSync(fake);
    // A uv that can't reach PyPI itself, but installs a "wheel" from the index it is given. It notes each install's flags
    // and requirements file.
    const installs = join(root, "installs");
    writeFileSync(
      join(root, "uv", `uv-${target}`, "uv"),
      [
        "#!/usr/bin/env python3",
        "import json, os, sys, urllib.request",
        "a = sys.argv[1:]",
        `if a[0] == "pip": open(${JSON.stringify(installs)}, "a").write(json.dumps([a[-5:-1], open(a[-1]).read()]) + "\\n")`,
        'if a[0] == "venv":',
        '    os.makedirs(a[-1] + "/bin")',
        '    open(a[-1] + "/bin/python", "w").write(\'#!/bin/sh\\nexec python3 "$@"\\n\')',
        '    os.chmod(a[-1] + "/bin/python", 0o755)',
        'elif "--index-url" not in a:',
        '    sys.exit("error: Failed to fetch: https://pypi.org/simple/browser-harness/")',
        "else:",
        '    index = a[a.index("--index-url") + 1]',
        '    page = urllib.request.urlopen(index + "browser-harness/").read().decode()',
        '    wheel = page.split(\'href="\')[1].split("#")[0]',
        '    assert wheel.startswith(index.replace("/simple/", "/files/")), wheel',
        '    out = os.path.dirname(a[a.index("--python") + 1]) + "/browser-harness"',
        '    open(out, "w").write("#!/bin/sh\\nprintf %s \'" + urllib.request.urlopen(wheel).read().decode() + "|" + os.environ["NO_PROXY"] + "\'\\n")',
        "    os.chmod(out, 0o755)",
      ].join("\n"),
      { mode: 0o755 },
    );
    spawnSync("tar", [
      "-czf",
      join(root, "uv.tgz"),
      "-C",
      join(root, "uv"),
      `uv-${target}`,
    ]);
    writeFileSync(join(fake, "sha256sum"), `#!/bin/sh\necho ${sum}\n`, {
      mode: 0o755,
    });
    // curl hands over the uv download, then serves PyPI's index and file, filling in its -w template.
    writeFileSync(
      join(fake, "curl"),
      [
        "#!/bin/sh",
        'while [ $# -gt 1 ]; do case "$1" in -o) out=$2 ;; -w) w=$2 ;; esac; shift; done',
        `[ -z "$out" ] || exec cp "${join(root, "uv.tgz")}" "$out"`,
        'code=404; case "$1" in',
        `  https://pypi.org/simple/browser-harness/) printf '<a href="https://files.pythonhosted.org/p/bh.whl#sha256=0">bh</a>'; code=200 ;;`,
        "  https://files.pythonhosted.org/p/bh.whl) printf '0.1.16 from the mirror'; code=200 ;;",
        "esac",
        `[ -z "${curlFails}" ] || { echo "curl: (7) Failed to connect to pypi.org port 443: Couldn't connect to server" >&2; code=000; }`,
        `printf %s "$w" | sed -e 's/%{stderr}//' -e "s/%{http_code}/$code/" -e 's|%{content_type}|text/html|' >&2`,
        '[ "$code" != 000 ] || exit 7',
      ].join("\n"),
      { mode: 0o755 },
    );

    // #4496: an old version's daemon stops before its venv goes, and only then.
    const old = daemon(
      join(root, "data", "browser-harness", "0.1.13", "bin", "python"),
    );

    const result = spawnSync(shim, ["--version"], {
      encoding: "utf8",
      env: shimEnv({
        NO_PROXY: "example.com",
        PATH: `${fake}:${process.env.PATH ?? ""}`,
      }),
    });

    expect(result.stderr).toContain("retrying with downloads through curl");
    expect(ok ? result.stdout : result.stderr).toContain(expected);
    expect(result.status === 0).toBe(ok);
    const flags = ["--require-hashes", "--only-binary", ":all:", "-r"];
    expect(
      readFileSync(installs, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toEqual(Array(2).fill([flags, `${BROWSER_HARNESS_LOCK}\n`]));
    await vi.waitFor(() => expect(running(old.pid)).toBe(!ok));
  },
);

// #4496: upgrades before this removed old venvs and left their daemons running; 0.1.13's per-thread ones never exit on
// their own. While their markers' folder is there, the shim stops other versions' daemons here once, and only those.
it.skipIf(!supported)(
  "stops daemons other versions here left running, once (#4496)",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "browser-harness-"));
    roots.push(root);
    const bin = await installBrowserHarnessShim(join(root, "data folder"));
    const home = join(root, "data folder", "browser-harness");
    const venv = join(home, "0.1.16");
    mkdirSync(join(venv, "bin"), { recursive: true });
    mkdirSync(join(home, "active"));
    writeFileSync(join(venv, ".ready"), "");
    for (const name of ["browser-harness", "python"])
      writeFileSync(join(venv, "bin", name), "#!/bin/sh\n", { mode: 0o755 });
    const old = join(home, "0.1.13", "bin", "python");
    // The current version's, one with other arguments, and the user's own browser-harness elsewhere keep running.
    const started = [
      daemon(old),
      daemon(join(venv, "bin", "python")),
      daemon(old, "x"),
      daemon(join(root, "browser-harness", "0.1.13", "bin", "python")),
    ];

    const result = spawnSync(
      join(bin ?? "", "browser-harness"),
      ["--version"],
      {
        env: shimEnv(),
      },
    );

    expect(result.status).toBe(0);
    await vi.waitFor(() =>
      expect(started.map((d) => running(d.pid))).toEqual([
        false,
        true,
        true,
        true,
      ]),
    );
    expect(existsSync(join(home, "active"))).toBe(false);
  },
);

it.skipIf(!supported)("rejects an empty CDP endpoint before using the shared browser (#5111)", async () => {
  const root = mkdtempSync(join(tmpdir(), "browser-harness-"));
  roots.push(root);
  const bin = (await installBrowserHarnessShim(root)) ?? "";
  const venv = join(root, "browser-harness", "0.1.16");
  mkdirSync(join(venv, "bin"), { recursive: true });
  writeFileSync(join(venv, ".ready"), "");
  for (const cmd of ["osascript", "xdg-settings"])
    writeFileSync(join(bin, cmd), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(venv, "bin", "python"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(
    join(venv, "bin", "browser-harness"),
    '#!/bin/sh\necho "${BU_NAME:-shared}"\n',
    { mode: 0o755 },
  );
  const run = (env: NodeJS.ProcessEnv) =>
    spawnSync(join(bin, "browser-harness"), ["-c", "list_tabs()"], {
      encoding: "utf8",
      env: { HOME: root, PATH: `${bin}:${process.env.PATH}`, ROOM_THREAD_ID: "thr_1", ...env },
    });

  expect(run({}).stdout).toBe("shared\n");
  expect(run({ BU_CDP_WS: "", BU_CDP_URL: "http://127.0.0.1:9333" }).stdout).toMatch(/^thr_1-/);
  for (const env of [{ BU_CDP_WS: "" }, { BU_CDP_URL: "" }, { BU_CDP_WS: " \t" }]) {
    const result = run(env);
    expect(result.stdout).toBe("");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("BU_CDP_WS");
  }
});

// #1335: a lease's ws:// endpoint in BU_CDP_URL made browser-harness poll /json/version for 30 s and fail.
it.skipIf(!supported).each([
  ["ws://127.0.0.1:1/cdp/a", "", "ws://127.0.0.1:1/cdp/a|"],
  ["wss://host/x", "ws://explicit", "ws://explicit|"],
  ["http://127.0.0.1:9333", "", "|http://127.0.0.1:9333"],
])(
  "passes BU_CDP_URL=%s on as BU_CDP_WS only when it is a WebSocket",
  async (url, ws, expected) => {
    const root = mkdtempSync(join(tmpdir(), "browser-harness-"));
    roots.push(root);
    const bin = await installBrowserHarnessShim(root);
    const venv = join(root, "browser-harness", "0.1.16");
    mkdirSync(join(venv, "bin"), { recursive: true });
    writeFileSync(join(venv, ".ready"), "");
    writeFileSync(
      join(venv, "bin", "browser-harness"),
      '#!/bin/sh\nprintf %s "$BU_CDP_WS|$BU_CDP_URL"\n',
    );
    chmodSync(join(venv, "bin", "browser-harness"), 0o755);
    writeFileSync(join(venv, "bin", "python"), "#!/bin/sh\n", { mode: 0o755 });

    const result = spawnSync(
      join(bin ?? "", "browser-harness"),
      ["--version"],
      {
        encoding: "utf8",
        env: shimEnv({
          BU_CDP_URL: url,
          BU_CDP_WS: ws,
          BU_NAME: "test",
          ROOM_THREAD_ID: "",
        }),
      },
    );

    expect(result.stdout).toBe(expected);
  },
);

it.skipIf(!supported)(
  "shares the local daemon via BH_OWNER and gives each explicit CDP endpoint its own daemon name (#1275)",
  async () => {
    // Plain local threads share one daemon (one Chrome Allow prompt per browser run) with BH_OWNER per thread.
    // An explicit CDP endpoint still gets its own daemon name, so one thread's second endpoint doesn't reuse the first.
    const root = mkdtempSync(join(tmpdir(), "browser-harness-"));
    roots.push(root);
    const bin = await installBrowserHarnessShim(join(root, "data"));
    const venv = join(root, "data", "browser-harness", "0.1.16");
    mkdirSync(join(venv, "bin"), { recursive: true });
    writeFileSync(join(venv, ".ready"), "");
    writeFileSync(
      join(venv, "bin", "browser-harness"),
      '#!/bin/sh\nprintf %s "$BU_NAME|$BH_OWNER|$BH_TAB_MARKER|$BROWSER_USE_OFFLINE"\n',
    );
    chmodSync(join(venv, "bin", "browser-harness"), 0o755);
    writeFileSync(join(venv, "bin", "python"), "#!/bin/sh\n", { mode: 0o755 });
    const run = (env: Record<string, string | undefined>) =>
      spawnSync(join(bin ?? "", "browser-harness"), ["--version"], {
        encoding: "utf8",
        env: { PATH: process.env.PATH, ROOM_THREAD_ID: "thr_1", ...env },
      }).stdout.split("|");
    const a = { BU_CDP_URL: "http://127.0.0.1:9222" };
    const b = { BU_CDP_URL: "http://127.0.0.1:9232" };
    const [plain, a1, a2, b1, ws, own, long, markerOn] = [
      {},
      a,
      a,
      b,
      { ...a, BU_CDP_WS: "ws://127.0.0.1:9232/devtools/browser/x" },
      { ...b, BU_NAME: "mine" },
      { ...b, ROOM_THREAD_ID: "t".repeat(80) },
      { BH_TAB_MARKER: "1" },
    ].map(run);

    expect(plain).toEqual(["", "thr_1", "0", "1"]);
    expect(markerOn).toEqual(["", "thr_1", "1", "1"]);
    expect(a1?.[0]).toMatch(/^thr_1-\d+$/);
    expect(a2?.[0]).toBe(a1?.[0]);
    expect(new Set([a1?.[0], b1?.[0], ws?.[0]]).size).toBe(3);
    expect(own?.[0]).toBe("mine");
    expect(long?.[0]).toMatch(/^t{53}-\d{1,10}$/);
  },
);

// #3130: on Linux the harness attached to an open Brave while the setup card named the default Snap Chromium,
// whose folder it never scanned. It now prefers the card's browser: the xdg default, else the first one installed.
it.skipIf(!supported || process.platform !== "linux")(
  "prefers the browser the Linux setup card names, Snap Chromium included (#3130)",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "browser-harness-"));
    roots.push(root);
    const bin = await installBrowserHarnessShim(join(root, "data"));
    const venv = join(root, "data", "browser-harness", "0.1.16");
    const pkg = join(
      venv,
      "lib",
      "python3.12",
      "site-packages",
      "browser_harness",
    );
    mkdirSync(join(venv, "bin"), { recursive: true });
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(venv, ".ready"), "");
    writeFileSync(
      join(venv, "bin", "browser-harness"),
      '#!/bin/sh\nprintf %s "$BH_CLOUDROOM_PREFER_PROFILE"\n',
    );
    chmodSync(join(venv, "bin", "browser-harness"), 0o755);
    writeFileSync(join(venv, "bin", "python"), "#!/bin/sh\n", { mode: 0o755 });
    // The last folder in 0.1.16's _LINUX_PROFILES, verbatim.
    writeFileSync(
      join(pkg, "daemon.py"),
      '    ".var/app/com.microsoft.Edge/config/microsoft-edge",\n',
    );
    const home = join(root, "home");
    mkdirSync(join(home, ".config", "BraveSoftware", "Brave-Browser"), {
      recursive: true,
    });
    mkdirSync(join(home, "snap", "chromium", "common", "chromium"), {
      recursive: true,
    });
    const fakeBin = join(root, "fake-bin");
    mkdirSync(fakeBin);
    const prefer = (desktop: string, args: string[] = []) => {
      writeFileSync(
        join(fakeBin, "xdg-settings"),
        `#!/bin/sh\necho ${desktop}\n`,
      );
      chmodSync(join(fakeBin, "xdg-settings"), 0o755);
      return spawnSync(join(bin ?? "", "browser-harness"), args, {
        encoding: "utf8",
        env: { HOME: home, PATH: `${fakeBin}:${process.env.PATH ?? ""}` },
      }).stdout;
    };

    expect(prefer("chromium_chromium.desktop")).toBe("chromium");
    expect(prefer("com.brave.Browser.desktop")).toBe("Brave-Browser");
    // No Chromium default: the card's order, Chromium before Brave.
    expect(prefer("firefox_firefox.desktop")).toBe("chromium");
    // #4281: every command that may start the daemon gets it, not only bare runs and -c; --version needs no browser.
    expect(prefer("com.brave.Browser.desktop", ["--debug-clicks"])).toBe(
      "Brave-Browser",
    );
    expect(prefer("com.brave.Browser.desktop", ["--version"])).toBe("");
    expect(readFileSync(join(pkg, "daemon.py"), "utf8")).toContain(
      '"snap/chromium/common/chromium", ".config/google-chrome-unstable",',
    );
  },
);

// 0.1.16 messages that sent agents the wrong way: mac-approve sees only English Google Chrome sheets on the
// current Space, yet said to run it again (#1295); Chrome rejects at once while it has no window, yet the
// message named no fix, so every retry failed the same way (#1702); the Allow popup wait had no limit (#2521); a busy
// built-in browser lease looked like a network fault (#1830).
// Each source is 0.1.16's, verbatim.
it.skipIf(!supported).each([
  [
    "mac-approve not-found asks the user to click Allow instead of retrying (#1295)",
    "macos.py",
    "def f():\n" +
      "        return (\n" +
      '            "not-found",\n' +
      '            "retry the browser command and run `browser-harness mac-approve` when the prompt appears",\n' +
      "        )\n",
    "not-found|the Allow sheet was not found here: it can be on another Space or desktop, in another language, or in a browser other than Google Chrome. Do not run mac-approve again. Ask the user to switch to the browser and click Allow; the waiting browser command then continues. If they see no prompt, retry the browser command once",
  ],
  [
    "an approval that ended asks the user to open a Chrome window (#1702)",
    "admin.py",
    "def f():\n" +
      "                return (\n" +
      '                    "permission-blocked: the pending Chrome connection ended before approval; "\n' +
      '                    "browser-harness did not retry or create another connection."\n' +
      "                ,)\n",
    "permission-blocked: the pending Chrome connection ended before approval; browser-harness did not retry or create another connection. Chrome rejects the connection at once, with no popup, when it has no open browser window. Ask the user to open a Chrome window and confirm, then retry once; they click Allow on the popup that appears. Do not retry before they confirm.",
  ],
  [
    "a local Allow popup wait ends after 90 s and says what to do unattended (#2521)",
    "admin.py",
    "def f(local=True, explicit_wait=False, startup_wait=60.0):\n" +
      "    approval_wait = None if local and not explicit_wait else startup_wait\n" +
      "    return (\n" +
      '                "permission-blocked: Chrome\'s Allow popup is still open and the pending daemon was left running. "\n' +
      '                "Approve that exact popup; browser-harness did not retry or create another connection."\n' +
      "    , approval_wait)\n",
    "permission-blocked: Chrome's Allow popup is still open and the pending daemon was left running. Approve that exact popup; browser-harness did not retry or create another connection. In an unattended run, stop and tell the user to click Allow in Chrome.|90.0",
  ],
  [
    "a refused lease endpoint names a busy or ended lease (#1830)",
    "daemon.py",
    "def f():\n" +
      "                return (\n" +
      '                    "This can happen when network policy blocks the connection, the WS URL is wrong or expired, or the remote endpoint is down. "\n' +
      "                ,)\n",
    "On a Cloudroom browser lease (ws://127.0.0.1:PORT/cdp/...), HTTP 409 means another client, such as a browser-harness daemon with another BU_NAME, holds it: keep using that client (in a Cloudroom agent shell leave BU_NAME unset) or stop it, then retry. A refused connection there (Connect call failed) means the browser endpoint is unreachable: the lease may have ended (then acquire a new lease and connection), or the browser host is not reachable from here (check that host, and that loopback is not sent through a proxy). Otherwise this can happen when network policy blocks the connection, the WS URL is wrong or expired, or the remote endpoint is down. ",
  ],
])("%s", async (_name, file, source, expected) => {
  const root = mkdtempSync(join(tmpdir(), "browser-harness-"));
  roots.push(root);
  const bin = await installBrowserHarnessShim(root);
  const venv = join(root, "browser-harness", "0.1.16");
  const pkg = join(venv, "lib", "python3.12", "site-packages");
  mkdirSync(join(venv, "bin"), { recursive: true });
  mkdirSync(join(pkg, "browser_harness"), { recursive: true });
  writeFileSync(join(venv, ".ready"), "");
  writeFileSync(join(venv, "bin", "browser-harness"), "#!/bin/sh\n");
  chmodSync(join(venv, "bin", "browser-harness"), 0o755);
  writeFileSync(join(venv, "bin", "python"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(pkg, "browser_harness", file), source);
  for (const _ of [1, 2]) {
    const run = spawnSync(join(bin ?? "", "browser-harness"), [], {
      env: shimEnv({ BU_NAME: "test" }),
    });
    expect(run.status).toBe(0);
  }

  const result = spawnSync(
    "python3",
    [
      "-c",
      `from browser_harness.${file.slice(0, -3)} import f; print(*f(), sep='|')`,
    ],
    { encoding: "utf8", env: { ...process.env, PYTHONPATH: pkg } },
  );
  expect(result.stdout).toBe(`${expected}\n`);
});

it.skipIf(!supported)(
  "a timeout names a JS dialog on the agent's tab, and a mouse one an open <select> menu (#1233, #3763)",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "browser-harness-"));
    roots.push(root);
    const bin = await installBrowserHarnessShim(root);
    const venv = join(root, "browser-harness", "0.1.16");
    const pkg = join(
      venv,
      "lib",
      "python3.12",
      "site-packages",
      "browser_harness",
    );
    mkdirSync(join(venv, "bin"), { recursive: true });
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(venv, ".ready"), "");
    writeFileSync(
      join(venv, "bin", "python"),
      '#!/bin/sh\nexec python3 "$@"\n',
    );
    writeFileSync(join(venv, "bin", "browser-harness"), "#!/bin/sh\n");
    chmodSync(join(venv, "bin", "python"), 0o755);
    chmodSync(join(venv, "bin", "browser-harness"), 0o755);
    // 0.1.16's _send() and cdp() with its constants inlined; ipc, NAME and OWNER stand in for its imports.
    writeFileSync(
      join(pkg, "helpers.py"),
      [
        'ipc = NAME = None; OWNER = "thr_1"',
        "class _IPCResponseTimeout(TimeoutError): pass",
        "def _send(req, response_timeout=5.0):",
        "    c, token = ipc.connect(NAME, timeout=5.0)",
        "    try:",
        "        c.settimeout(response_timeout)",
        "        try:",
        '            r = ipc.request(c, token, {**req, "owner": OWNER})',
        "        except TimeoutError as e:",
        '            label = req.get("method") or req.get("meta") or "request"',
        "            raise _IPCResponseTimeout(",
        '                f"{label} timed out after {response_timeout:g}s waiting for the daemon"',
        "            ) from e",
        "    finally:",
        "        c.close()",
        '    if "error" in r: raise RuntimeError(r["error"])',
        "    return r",
        "def cdp(method, session_id=None, _response_timeout=5.0, **params):",
        "    return _send(",
        '        {"method": method, "params": params, "session_id": session_id},',
        "        response_timeout=_response_timeout,",
        '    ).get("result", {})',
        "",
      ].join("\n"),
    );
    for (const _ of [1, 2]) {
      const run = spawnSync(join(bin ?? "", "browser-harness"), [], {
        env: shimEnv({ BU_NAME: "test" }),
      });
      expect(run.status).toBe(0);
    }

    // Each row: the daemon's pending dialog ("slow": no answer, "saturated":
    // no connect), its current_tab reply ({} is a dropped reply), an explicit
    // session, and the method that times out. Then whether the timeout names
    // the dialog, the longest connect timeout the dialog check used (0: no
    // check), whether it names select_option, and every request sent: the
    // <select> hint adds none, so the next command still gets its tab-closed.
    const tab = { targetId: "T1" };
    const dialog = { frameId: "T1", type: "beforeunload" };
    const [nav, mouse] = ["Page.navigate", "Input.dispatchMouseEvent"];
    const rows = [
      [
        dialog,
        tab,
        null,
        nav,
        "True 1 False Page.navigate,pending_dialog,current_tab",
      ],
      [
        { ...dialog, frameId: "T2" },
        tab,
        null,
        nav,
        "False 1 False Page.navigate,pending_dialog,current_tab",
      ],
      [null, tab, null, nav, "False 1 False Page.navigate,pending_dialog"],
      [dialog, tab, "S9", nav, "False 0 False Page.navigate"],
      ["slow", tab, null, nav, "False 1 False Page.navigate,pending_dialog"],
      ["saturated", tab, null, nav, "False 1 False Page.navigate"],
      [
        { type: "beforeunload" },
        {},
        null,
        nav,
        "False 1 False Page.navigate,pending_dialog",
      ],
      [
        null,
        tab,
        null,
        mouse,
        "False 1 True Input.dispatchMouseEvent,pending_dialog",
      ],
      [
        dialog,
        tab,
        null,
        mouse,
        "True 1 False Input.dispatchMouseEvent,pending_dialog,current_tab",
      ],
      [dialog, tab, "S9", mouse, "False 0 True Input.dispatchMouseEvent"],
      [
        null,
        tab,
        null,
        "Input.dispatchKeyEvent",
        "False 1 False Input.dispatchKeyEvent,pending_dialog",
      ],
    ] as const;
    const driver = [
      "import importlib.util, json, sys, types",
      'spec = importlib.util.spec_from_file_location("h", sys.argv[1])',
      "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
      "for pending, reply, session, method in json.loads(sys.argv[2]):",
      "    calls, sent = [], []",
      "    def connect(name, timeout, pending=pending):",
      "        calls.append(timeout)",
      '        if pending == "saturated" and len(calls) > 1: raise TimeoutError()',
      "        return types.SimpleNamespace(settimeout=lambda t: None, close=lambda: None), None",
      "    def request(c, token, req, pending=pending, reply=reply):",
      '        assert req.get("owner") == "thr_1"',
      '        sent.append(req.get("method") or req["meta"])',
      '        if "method" in req or pending == "slow": raise TimeoutError()',
      '        return reply if req["meta"] == "current_tab" else {"dialog": pending}',
      "    m.ipc = types.SimpleNamespace(connect=connect, request=request)",
      "    try: m.cdp(method, session_id=session, x=1)",
      "    except TimeoutError as e: print('beforeunload dialog' in str(e), max(calls[1:], default=0), 'select_option' in str(e), ','.join(sent))",
    ];
    const result = spawnSync(
      "python3",
      [
        "-c",
        driver.join("\n"),
        join(pkg, "helpers.py"),
        JSON.stringify(rows.map((row) => row.slice(0, 4))),
      ],
      { encoding: "utf8" },
    );
    expect(result.stdout.trim().split("\n")).toEqual(rows.map((row) => row[4]));
  },
);

// #3763: clicking a native <select> open in a background Mac browser stalled later mouse input, so select_option
// chooses through the DOM, with no Input.* event. Added once; a missing element or the page's refusal raises.
it.skipIf(!supported)(
  "adds select_option to helpers.py once (#3763)",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "browser-harness-"));
    roots.push(root);
    const bin = await installBrowserHarnessShim(root);
    const venv = join(root, "browser-harness", "0.1.16");
    const pkg = join(
      venv,
      "lib",
      "python3.12",
      "site-packages",
      "browser_harness",
    );
    mkdirSync(join(venv, "bin"), { recursive: true });
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(venv, ".ready"), "");
    writeFileSync(
      join(venv, "bin", "python"),
      '#!/bin/sh\nexec python3 "$@"\n',
    );
    writeFileSync(join(venv, "bin", "browser-harness"), "#!/bin/sh\n");
    chmodSync(join(venv, "bin", "python"), 0o755);
    chmodSync(join(venv, "bin", "browser-harness"), 0o755);
    writeFileSync(
      join(pkg, "helpers.py"),
      '_CREDENTIAL_HEADERS = {"authorization", "cookie", "proxy-authorization"}\n',
    );
    for (const _ of [1, 2]) {
      const run = spawnSync(join(bin ?? "", "browser-harness"), [], {
        env: shimEnv({ BU_NAME: "test" }),
      });
      expect(run.status).toBe(0);
    }
    const src = readFileSync(join(pkg, "helpers.py"), "utf8");
    expect(src.split("def select_option(")).toHaveLength(2);

    // Each row: target, value, the node DOM.querySelector finds, the page's answer, and the outcome with each CDP call.
    const rows = [
      [
        "#s",
        2,
        5,
        null,
        "ok DOM.getDocument DOM.querySelector DOM.resolveNode Runtime.callFunctionOn=2",
      ],
      [7, "Pro", 0, null, "ok DOM.resolveNode Runtime.callFunctionOn=Pro"],
      [
        "#s",
        "x",
        0,
        null,
        "no element for #s DOM.getDocument DOM.querySelector",
      ],
      [
        7,
        "x",
        0,
        "the <select> is disabled",
        "select_option: the <select> is disabled DOM.resolveNode Runtime.callFunctionOn=x",
      ],
    ] as const;
    const driver = [
      "import json, sys",
      "calls = []",
      "def cdp(method, **p):",
      '    calls.append(method + ("=" + p["arguments"][0]["value"] if "arguments" in p else ""))',
      '    return {"DOM.getDocument": {"root": {"nodeId": 1}}, "DOM.querySelector": {"nodeId": nid}, "DOM.resolveNode": {"object": {"objectId": "o"}}, "Runtime.callFunctionOn": {"result": {"value": err}}}[method]',
      'g = {"cdp": cdp, "_runtime_value": lambda r, fn: r["result"]["value"]}',
      "exec(open(sys.argv[1]).read(), g)",
      "for target, value, nid, err in json.loads(sys.argv[2]):",
      "    calls.clear()",
      "    try: g['select_option'](target, value); out = 'ok'",
      "    except RuntimeError as e: out = str(e)",
      "    print(out, *calls)",
    ];
    const result = spawnSync(
      "python3",
      [
        "-c",
        driver.join("\n"),
        join(pkg, "helpers.py"),
        JSON.stringify(rows.map((row) => row.slice(0, 4))),
      ],
      { encoding: "utf8" },
    );
    expect(result.stdout.trim().split("\n")).toEqual(rows.map((row) => row[4]));
  },
);

it.skipIf(!supported)(
  "Local daemon omits Runtime.enable and toggles focus emulation on active and previous sessions",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "browser-harness-"));
    roots.push(root);
    const bin = await installBrowserHarnessShim(root);
    const venv = join(root, "browser-harness", "0.1.16");
    const pkg = join(
      venv,
      "lib",
      "python3.12",
      "site-packages",
      "browser_harness",
    );
    mkdirSync(join(venv, "bin"), { recursive: true });
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(venv, ".ready"), "");
    writeFileSync(
      join(venv, "bin", "python"),
      '#!/bin/sh\nexec python3 "$@"\n',
    );
    writeFileSync(join(venv, "bin", "browser-harness"), "#!/bin/sh\n");
    chmodSync(join(venv, "bin", "python"), 0o755);
    chmodSync(join(venv, "bin", "browser-harness"), 0o755);
    // 0.1.16's _enable_default_domains() and _switch(), verbatim.
    writeFileSync(
      join(pkg, "daemon.py"),
      [
        "import asyncio, types",
        "def log(_msg): pass",
        "async def _silent(coro):",
        "    try: await coro",
        "    except Exception: pass",
        "class Daemon:",
        "    def __init__(self, cdp):",
        "        self.cdp = cdp",
        '        self.o = types.SimpleNamespace(tabs={"T1": "S1", "T2": None}, current="T1")',
        "    def _save(self): pass",
        "    async def _session(self, key, o, tid):",
        "        if o.tabs[tid] is None:",
        '            o.tabs[tid] = "S2"',
        '            await self._enable_default_domains("S2")',
        "        return o.tabs[tid]",
        "    async def _enable_default_domains(self, session_id):",
        "        async def send(method, params=None):",
        "            try:",
        "                await asyncio.wait_for(self.cdp.send_raw(method, params, session_id=session_id), timeout=4)",
        "            except Exception as e:",
        '                log(f"{method} on {session_id}: {e}")',
        "        await asyncio.gather(",
        '            *(send(f"{d}.enable") for d in ("Page", "DOM", "Runtime", "Network")),',
        '            send("Target.setAutoAttach", {"autoAttach": True, "waitForDebuggerOnStart": False, "flatten": True}),',
        "        )",
        "    async def _switch(self, key, o, tid):",
        "        old = o.tabs.get(o.current) if o.current != tid else None",
        "        async def network(verb, sid):",
        "            if sid:",
        '                await _silent(asyncio.wait_for(self.cdp.send_raw(f"Network.{verb}", session_id=sid), timeout=2))',
        '        sid, *_ = await asyncio.gather(self._session(key, o, tid), network("disable", old),',
        '                                       network("enable", old and o.tabs.get(tid)), return_exceptions=True)',
        "        if isinstance(sid, BaseException):",
        '            await network("enable", old)',
        "            raise sid",
        "        o.current = tid",
        "        self._save()",
        "        return sid",
        "",
      ].join("\n"),
    );
    for (const _ of [1, 2]) {
      const run = spawnSync(join(bin ?? "", "browser-harness"), [], {
        env: shimEnv({ BU_NAME: "test" }),
      });
      expect(run.status).toBe(0);
    }

    const driver = [
      "import asyncio, importlib.util, json, sys",
      'spec = importlib.util.spec_from_file_location("d", sys.argv[1])',
      "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
      "focus, enabled = [], []",
      "class FakeCDP:",
      "    async def send_raw(self, method, params=None, session_id=None):",
      '        if method == "Emulation.setFocusEmulationEnabled":',
      "            focus.append((session_id, params))",
      '        elif method.endswith(".enable"):',
      "            enabled.append((session_id, method))",
      "async def run():",
      "    d = m.Daemon(FakeCDP())",
      '    await d._switch("k", d.o, "T2")',
      '    await d._switch("k", d.o, "T1")',
      "asyncio.run(run())",
      "print(json.dumps({'focus': focus, 'enabled': enabled}))",
    ];
    const result = spawnSync(
      "python3",
      ["-c", driver.join("\n"), join(pkg, "daemon.py")],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(0);
    const parsed = JSON.parse(result.stdout) as {
      focus: [string, { enabled: boolean }][];
      enabled: [string, string][];
    };
    expect(parsed.enabled.map(([, method]) => method)).not.toContain(
      "Runtime.enable",
    );
    expect(parsed.focus).toEqual([
      ["S2", { enabled: true }],
      ["S1", { enabled: false }],
      ["S2", { enabled: false }],
      ["S1", { enabled: true }],
    ]);
  },
);

it.skipIf(!supported)(
  "Local daemon skips TCC-locked folders and preserves the Full Disk Access hint",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "browser-harness-"));
    roots.push(root);
    const bin = await installBrowserHarnessShim(root);
    const venv = join(root, "browser-harness", "0.1.16");
    const pkg = join(
      venv,
      "lib",
      "python3.12",
      "site-packages",
      "browser_harness",
    );
    mkdirSync(join(venv, "bin"), { recursive: true });
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(venv, ".ready"), "");
    writeFileSync(
      join(venv, "bin", "python"),
      '#!/bin/sh\nexec python3 "$@"\n',
    );
    writeFileSync(join(venv, "bin", "browser-harness"), "#!/bin/sh\n");
    chmodSync(join(venv, "bin", "python"), 0o755);
    chmodSync(join(venv, "bin", "browser-harness"), 0o755);
    // 0.1.16's _ws_from_devtools_active_port() and get_ws_url() profile scan, verbatim; cdp_path is cdp_urls.py's.
    writeFileSync(
      join(pkg, "daemon.py"),
      [
        "import json, os, time, urllib.error, urllib.request",
        "from urllib.parse import urlparse, urlsplit, urlunsplit",
        "def cdp_path(url, path, scheme=None):",
        "    u = urlsplit(url)",
        '    return urlunsplit((scheme or u.scheme, u.netloc, u.path.rstrip("/") + path, u.query, ""))',
        "PROFILES = []",
        "NO_TOGGLE_GRACE = 0",
        "TOGGLE_BOOT_GRACE = 0",
        "def supported_browser_running(): return False",
        "def remote_debugging_toggle_profiles(): return []",
        "def remote_debugging_user_enabled(): return None",
        "def _ws_from_devtools_active_port(http_url: str) -> str | None:",
        "    p = urlparse(http_url)",
        '    want_port = str(p.port) if p.port else ""',
        "    if not want_port:",
        "        return None",
        "    for base in PROFILES:",
        "        try:",
        '            active = (base / "DevToolsActivePort").read_text(encoding="utf-8", errors="replace").splitlines()',
        "        except (FileNotFoundError, NotADirectoryError):",
        "            continue",
        '        port = active[0].strip() if active else ""',
        '        ws_path = active[1].strip() if len(active) > 1 else ""',
        "        if port == want_port and ws_path:",
        '            return cdp_path(p._replace(path="", params="").geturl(), ws_path, scheme="ws")',
        "    return None",
        "def get_ws_url():",
        "    deadline = time.time() + 30",
        "    next_liveness_check = 0.0",
        "    while time.time() < deadline:",
        "        for base in PROFILES:",
        "            try:",
        '                active = (base / "DevToolsActivePort").read_text(encoding="utf-8", errors="replace").splitlines()',
        "            except (FileNotFoundError, NotADirectoryError):",
        "                continue",
        '            port = active[0].strip() if active else ""',
        '            ws_path = active[1].strip() if len(active) > 1 else ""',
        "            if not port:",
        "                continue",
        "            try:",
        '                return json.loads(urllib.request.urlopen(cdp_path(f"http://127.0.0.1:{port}", "/json/version"), timeout=1).read())["webSocketDebuggerUrl"]',
        "            except urllib.error.HTTPError as e:",
        "                if e.code == 403:",
        '                    raise RuntimeError("permission-blocked")',
        "                if e.code == 404 and ws_path:",
        '                    return f"ws://127.0.0.1:{port}{ws_path}"',
        "            except (OSError, KeyError, ValueError):",
        "                pass",
        "        now = time.time()",
        "        if now >= next_liveness_check:",
        "            if not supported_browser_running():",
        "                raise RuntimeError(",
        '                    "chrome-not-running: no supported Chromium-family browser is running -- start Chrome, then retry"',
        "                )",
        "            next_liveness_check = now + 2",
        "        grace = TOGGLE_BOOT_GRACE if remote_debugging_toggle_profiles() else NO_TOGGLE_GRACE",
        "        if now > deadline - 30 + grace:",
        "            break",
        "        time.sleep(0.2)",
        "    for probe_port in (9222, 9223):",
        "        try:",
        '            with urllib.request.urlopen(cdp_path(f"http://127.0.0.1:{probe_port}", "/json/version"), timeout=1) as r:',
        '                return json.loads(r.read())["webSocketDebuggerUrl"]',
        "        except urllib.error.HTTPError as e:",
        "            if e.code == 403:",
        '                raise RuntimeError("permission-blocked")',
        "        except (OSError, KeyError, ValueError):",
        "            continue",
        "    if remote_debugging_user_enabled() is False:",
        '        raise RuntimeError("remote debugging is turned off")',
        '    raise RuntimeError("DevToolsActivePort not found")',
        "",
      ].join("\n"),
    );
    for (const _ of [1, 2]) {
      const run = spawnSync(join(bin ?? "", "browser-harness"), [], {
        env: shimEnv({ BU_NAME: "test" }),
      });
      expect(run.status).toBe(0);
    }

    const driver = [
      "import importlib.util, io, json, os, sys",
      'spec = importlib.util.spec_from_file_location("d", sys.argv[1])',
      "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
      "class FakeFile:",
      "    def __init__(self, path, mode): self.path, self.mode = path, mode",
      "    def read_text(self, **_kw):",
      '        if self.mode == "perm": raise PermissionError(1, "Operation not permitted", self.path)',
      '        if self.mode == "missing": raise FileNotFoundError(self.path)',
      "        return self.mode",
      "class FakeProfile:",
      "    def __init__(self, path, mode): self.path, self.mode = path, mode",
      "    def as_posix(self): return self.path",
      '    def __truediv__(self, name): return FakeFile(f"{self.path}/{name}", self.mode)',
      "def fake_open(ports):",
      "    def _open(url, timeout=1):",
      "        for port, ws in ports.items():",
      '            if f":{port}/" in url:',
      '                return io.BytesIO(json.dumps({"webSocketDebuggerUrl": ws}).encode())',
      '        raise OSError("refused")',
      "    return _open",
      "out = []",
      "def case(profiles, ports, running, pref=''):",
      "    os.environ['BH_CLOUDROOM_PREFER_PROFILE'] = pref",
      "    m.PROFILES = [FakeProfile(p, mode) for p, mode in profiles]",
      "    m.urllib.request.urlopen = fake_open(ports)",
      "    m.supported_browser_running = lambda: running",
      "    try: out.append(m.get_ws_url())",
      "    except Exception as e: out.append(f'{type(e).__name__}:{e}')",
      'chrome = "/Users/u/Library/Application Support/Google/Chrome"',
      'brave = "/Users/u/Library/Application Support/BraveSoftware/Brave-Browser"',
      // 1. Chrome locked, Brave unlocked -> connects to Brave
      'case([(chrome, "perm"), (brave, "9333\\n/ws/b")], {9333: "ws://brave"}, True, "BraveSoftware/Brave-Browser")',
      // 2. All locked, fallback port 9222 live -> connects to 9222
      'case([(brave, "perm"), (chrome, "perm")], {9222: "ws://9222"}, False, "BraveSoftware/Brave-Browser")',
      // 3. All locked, nothing on 9222/9223 -> preserves PermissionError (FDA hint)
      'case([(brave, "perm"), (chrome, "perm")], {}, False, "BraveSoftware/Brave-Browser")',
      // 4. Preferred Brave readable & running (no port), Chrome locked -> remote debugging error, not Chrome FDA
      'case([(brave, "missing"), (chrome, "perm")], {}, True, "BraveSoftware/Brave-Browser")',
      // 5. Preferred Brave locked, Chrome readable & running (no port) -> Brave PermissionError (FDA hint)
      'case([(brave, "perm"), (chrome, "missing")], {}, True, "BraveSoftware/Brave-Browser")',
      // 6. _ws_from_devtools_active_port skips locked Chrome and matches Brave
      'm.PROFILES = [FakeProfile(chrome, "perm"), FakeProfile(brave, "9444\\n/devtools/browser/ok")]',
      'out.append(m._ws_from_devtools_active_port("http://127.0.0.1:9444"))',
      "print(json.dumps(out))",
    ];
    const result = spawnSync(
      "python3",
      ["-c", driver.join("\n"), join(pkg, "daemon.py")],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(0);
    const out = JSON.parse(result.stdout) as string[];
    expect(out[0]).toBe("ws://brave");
    expect(out[1]).toBe("ws://9222");
    expect(out[2]).toContain("PermissionError");
    expect(out[2]).toContain("Operation not permitted");
    expect(out[2]).toContain("DevToolsActivePort");
    expect(out[3]).toBe("RuntimeError:DevToolsActivePort not found");
    expect(out[4]).toContain("PermissionError");
    expect(out[4]).toContain("Brave-Browser/DevToolsActivePort");
    expect(out[5]).toBe("ws://127.0.0.1:9444/devtools/browser/ok");
  },
);

it.skipIf(!supported)(
  "patches admin.py to attach Cloudroom setup --browser hints on startup failure (#1115)",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "browser-harness-"));
    roots.push(root);
    const bin = await installBrowserHarnessShim(root);
    const venv = join(root, "browser-harness", "0.1.16");
    const pkg = join(
      venv,
      "lib",
      "python3.12",
      "site-packages",
      "browser_harness",
    );
    mkdirSync(join(venv, "bin"), { recursive: true });
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(venv, ".ready"), "");
    writeFileSync(
      join(venv, "bin", "python"),
      '#!/bin/sh\nexec python3 "$@"\n',
    );
    writeFileSync(join(venv, "bin", "browser-harness"), "#!/bin/sh\n");
    chmodSync(join(venv, "bin", "python"), 0o755);
    chmodSync(join(venv, "bin", "browser-harness"), 0o755);
    writeFileSync(
      join(pkg, "admin.py"),
      [
        "def ensure_daemon(wait=None, name=None, env=None):",
        "    for _ in range(1):",
        "        if True:",
        "            if True:",
        "                p = subprocess.Popen(",
        "                    [],",
        "                )",
        '        raise RuntimeError(msg or f"daemon {name or NAME} didn\'t come up -- check {ipc.log_path(name or NAME)}")',
        '    raise RuntimeError(f"daemon {name or NAME} didn\'t come up -- check {ipc.log_path(name or NAME)}")',
        "",
      ].join("\n"),
    );
    for (const _ of [1, 2]) {
      const run = spawnSync(join(bin ?? "", "browser-harness"), [], {
        env: shimEnv({ BU_NAME: "test" }),
      });
      expect(run.status).toBe(0);
    }
    const patched = readFileSync(join(pkg, "admin.py"), "utf8");
    expect(patched).toContain("_CLOUDROOM_HINTS");
    expect(patched).toContain("room-cli computer-use setup --browser");
    expect(patched).toContain("cloudroom_log = _cloudroom_log_state(name)");
    expect(patched).toContain(
      'raise RuntimeError((msg or f"daemon {name or NAME} didn\'t come up -- check {ipc.log_path(name or NAME)}") + _cloudroom_hint(name, locals().get("cloudroom_log")))',
    );
  },
);
