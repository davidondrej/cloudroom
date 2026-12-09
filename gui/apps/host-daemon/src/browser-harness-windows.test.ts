import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { gitShell } from "@cloudroom/process-utils";
import { afterEach, expect, it } from "vitest";
import { installWindowsBrowserHarness } from "./browser-harness-windows.js";

// Windows only (#782): both starters hand the launcher -I, their arguments, their input, and its exit code, from
// cmd.exe and from Git Bash, also when Git's usr/bin/bash.exe runs with no /usr/bin on PATH (#2004).
const windows = process.platform === "win32";
const shell = windows ? await gitShell().catch(() => null) : null;
const python = windows
  ? (spawnSync("where", ["python"], { encoding: "utf8" }).stdout ?? "")
      .split(/\r?\n/)[0]
      ?.trim()
  : "";
const expected = "launcher 1 ['-c', 'x'] print(1)";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { force: true, recursive: true });
});

async function starters(): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), "browser-harness-windows-"));
  roots.push(root);
  const bin = await installWindowsBrowserHarness(root);
  // Stands in for the real launcher, which would install browser-harness.
  writeFileSync(
    join(bin, "browser-harness.py"),
    'import sys\nprint("launcher", sys.flags.isolated, sys.argv[1:], sys.stdin.read().strip())\nsys.exit(7)\n',
  );
  return bin;
}

// Windows env names ignore case, so drop every PATH spelling before setting one.
function withPath(base: NodeJS.ProcessEnv, path: string): NodeJS.ProcessEnv {
  const env = Object.fromEntries(
    Object.entries(base).filter(([key]) => key.toUpperCase() !== "PATH"),
  );
  return { ...env, PATH: path, ROOM_PYTHON: python };
}

it.runIf(windows && python)(
  "cmd.exe and PowerShell run the launcher through browser-harness.cmd",
  async () => {
    const bin = await starters();
    const run = spawnSync(
      "cmd.exe",
      ["/d", "/c", "browser-harness", "-c", "x"],
      {
        encoding: "utf8",
        env: withPath(process.env, `${bin};${process.env.PATH ?? ""}`),
        input: "print(1)",
      },
    );
    expect(run.stdout).toContain(expected);
    expect(run.status).toBe(7);
  },
);

it.runIf(windows && python && shell)(
  "Git Bash runs the launcher, also with no /usr/bin on PATH",
  async () => {
    const bin = await starters();
    for (const path of [`${bin};${shell?.env.PATH ?? ""}`, bin]) {
      const run = spawnSync(
        shell?.command ?? "",
        ["-c", "browser-harness -c x"],
        {
          encoding: "utf8",
          env: withPath(shell?.env ?? {}, path),
          input: "print(1)",
        },
      );
      expect(run.stdout).toContain(expected);
      expect(run.status).toBe(7);
    }
  },
);

// #3120: the guide, help and version come from pinned copies before the install lock, so reading them writes and
// downloads nothing. Runs on any OS: off Windows, taking the lock would fail at its msvcrt import.
const anyPython = (windows ? python : "python3") || "";
it.runIf(anyPython && spawnSync(anyPython, ["-V"]).status === 0)(
  "skill, --help and --version install nothing",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "browser-harness-windows-"));
    roots.push(root);
    const bin = await installWindowsBrowserHarness(root);
    for (const [args, text, status] of [
      [["skill"], "name: browser-harness", 0],
      [["--help"], "Browser Harness", 0],
      [["--version"], "0.1.16", 0],
      [["skill", "--help"], "usage: browser-harness skill", 2],
    ] as const) {
      const run = spawnSync(
        anyPython,
        ["-I", join(bin, "browser-harness.py"), ...args],
        {
          encoding: "utf8",
          env: { ...process.env, HTTPS_PROXY: "http://127.0.0.1:9" },
        },
      );
      expect(run.stdout + run.stderr).toContain(text);
      expect(run.status).toBe(status);
    }
    expect(readdirSync(root)).toEqual(["bin"]);
  },
);

// #3134: a daemon the host daemon started has exited once its start time can't be read (it died before the reply), so
// ensure_daemon retries at once, and the retries start it locally, whose stderr reaches the daemon's log.
it.runIf(anyPython && spawnSync(anyPython, ["-V"]).status === 0)(
  "a daemon the host daemon started counts as exited when its start time can't be read",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "browser-harness-windows-"));
    roots.push(root);
    const launcher = join(
      await installWindowsBrowserHarness(root),
      "browser-harness.py",
    );
    const check = [
      "import runpy, sys",
      'spawn = {"_process_start_time": {1: "t"}.get}',
      'exec(runpy.run_path(sys.argv[1])["SPAWN"], spawn)',
      'alive, gone = spawn["_CloudroomDaemon"](1), spawn["_CloudroomDaemon"](2)',
      'print(alive.poll(), gone.poll(), spawn["_cloudroom_spawn"]({"ROOM_HOST_DAEMON_PORT": "1"}))',
    ].join("\n");
    const run = spawnSync(anyPython, ["-I", "-c", check, launcher], {
      encoding: "utf8",
    });
    expect(run.stdout.trim()).toBe("None 1 None");
  },
);

// #3128: Python's OpenSSL can't fetch a root Windows hasn't downloaded yet, so a failed certificate check retries
// the uv download with Windows' own curl.exe. Its failure, or curl.exe missing, names both errors; a non-certificate
// error is Python's alone. A proxy's password never shows in curl's argv or the error. Runs the launcher's Python
// on any OS, with urlopen and subprocess.run faked.
it.runIf(windows ? python : true)(
  "a failed certificate check retries the uv download with Windows' curl.exe (#3128)",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "browser-harness-windows-"));
    roots.push(root);
    const bin = await installWindowsBrowserHarness(root);
    const driver = [
      "import importlib.util, json, os, ssl, subprocess, sys, urllib.error",
      "from pathlib import Path",
      "spec = importlib.util.spec_from_file_location('launcher', sys.argv[1])",
      "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
      "seen = []",
      "for cert, curl in [(1, 0), (1, 60), (1, 5), (1, None), (0, 0)]:",
      "    def urlopen(url, timeout, cert=cert):",
      "        raise urllib.error.URLError(ssl.SSLCertVerificationError(1, 'unable to get issuer certificate') if cert else TimeoutError('timed out'))",
      "    def run(args, curl=curl, env=None, **kw):",
      "        seen.append((args, env['HTTPS_PROXY']))",
      "        if curl is None: raise FileNotFoundError(2, 'no curl.exe')",
      "        print(Path(args[0]).name, args[-1], end=' ')",
      "        err = 'curl: (60) schannel: SEC_E_UNTRUSTED_ROOT\\r\\nMore details' if curl == 60 else f\"curl: (5) Unsupported proxy syntax in '{os.environ['HTTPS_PROXY']}'\"",
      "        return subprocess.CompletedProcess(args, curl, b'', err.encode())",
      "    m.urllib.request.urlopen, m.subprocess.run = urlopen, run",
      "    try: m.download('https://x/uv.zip', 'uv.zip'); print('ok')",
      "    except Exception as e: print(type(e).__name__, e)",
      "print(json.dumps([a for a, _ in seen])); print(json.dumps([e for _, e in seen]))",
    ];
    const proxy = "http://user:secret@proxy.example:8080";
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => key.toUpperCase() !== "HTTPS_PROXY",
      ),
    );
    const run = spawnSync(
      windows ? python : "python3",
      ["-I", "-c", driver.join("\n"), join(bin, "browser-harness.py")],
      { encoding: "utf8", env: { ...env, HTTPS_PROXY: proxy } },
    );
    const fail =
      "RuntimeError downloading https://x/uv.zip failed: Python couldn't verify its certificate (unable to get issuer certificate), and Windows' curl.exe failed too";
    const lines = run.stdout.split(/\r?\n/);
    expect(lines.slice(0, 5)).toEqual([
      "curl.exe https://x/uv.zip ok",
      `curl.exe https://x/uv.zip ${fail} (curl: (60) schannel: SEC_E_UNTRUSTED_ROOT)`,
      `curl.exe https://x/uv.zip ${fail} (curl: (5) Unsupported proxy syntax in '<proxy>')`,
      `${fail} ([Errno 2] no curl.exe)`,
      "URLError <urlopen error timed out>",
    ]);
    // The proxy reaches curl.exe only through its environment.
    expect(lines[5]).not.toContain("secret");
    // --disable first, so curl.exe never reads the user's .curlrc.
    expect(JSON.parse(lines[5] ?? "").map((argv: string[]) => argv[1])).toEqual(
      Array(4).fill("--disable"),
    );
    expect(JSON.parse(lines[6] ?? "")).toEqual(Array(4).fill(proxy));
  },
);

// #3227: a checksum mismatch says what came instead of uv, so the user knows to retry or check their network.
it.runIf(anyPython && spawnSync(anyPython, ["-V"]).status === 0)(
  "a wrong download instead of uv fails with its size and a recovery step",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "browser-harness-windows-"));
    roots.push(root);
    const bin = await installWindowsBrowserHarness(root);
    const code =
      "import runpy, sys; g = runpy.run_path(sys.argv[1])['install'].__globals__; g['HOME'].mkdir(exist_ok=True); g['UV_URL'] = sys.argv[2]; g['install']()";
    for (const [body, said, fix] of [
      [
        "<html>Blocked</html>",
        "sent 20 bytes, not a ZIP",
        "open the URL in a browser",
      ],
      // An empty but complete ZIP: another file, not a cut-short download.
      [
        `PK\x05\x06${"\0".repeat(18)}`,
        "sent 22 bytes, a ZIP,",
        "open the URL in a browser",
      ],
      [
        `PK\x03\x04${"\0".repeat(26)}`,
        "sent 30 bytes, a cut-short ZIP",
        "stopped early; retry",
      ],
    ]) {
      writeFileSync(join(root, "download"), body ?? "", "latin1");
      const run = spawnSync(
        anyPython,
        [
          "-I",
          "-c",
          code,
          join(bin, "browser-harness.py"),
          pathToFileURL(join(root, "download")).href,
        ],
        { encoding: "utf8" },
      );
      expect(run.stderr).toContain(said);
      expect(run.stderr).toContain(fix);
    }
  },
);

// #3606: antivirus or a cleanup tool can remove an executable and leave .ready, so every run raised FileNotFoundError.
// Runs main() on any OS with the lock, install, patch and the call faked.
it.runIf(anyPython && spawnSync(anyPython, ["-V"]).status === 0)(
  "reinstalls when .ready remains but an executable is gone",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "browser-harness-windows-"));
    roots.push(root);
    const bin = await installWindowsBrowserHarness(root);
    const driver = [
      "import importlib.util, sys",
      "spec = importlib.util.spec_from_file_location('launcher', sys.argv[1])",
      "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
      "m.lock, m.unlock, m.patch = (lambda: None), (lambda held: None), (lambda pkg: None)",
      "m.install = lambda: print('install', end=' ')",
      "scripts = m.VENV / 'Scripts'",
      "m.subprocess.call = lambda argv, env: print(argv[0] == str(scripts / 'browser-harness.exe'), end=' ') or 0",
      "scripts.mkdir(parents=True); (m.VENV / '.ready').touch()",
      "for gone in [None, 'browser-harness.exe', 'python.exe']:",
      "    for name in ['browser-harness.exe', 'python.exe']: (scripts / name).touch()",
      "    if gone: (scripts / gone).unlink()",
      "    print(m.main(['--doctor']))",
    ];
    const run = spawnSync(
      anyPython,
      ["-I", "-c", driver.join("\n"), join(bin, "browser-harness.py")],
      { encoding: "utf8" },
    );
    expect(run.stdout.trim().split(/\r?\n/)).toEqual([
      "True 0",
      "install True 0",
      "install True 0",
    ]);
  },
);

// #3763: the launcher adds select_option to helpers.py once, as the macOS and Linux shim does. Runs patch() on any OS.
it.runIf(anyPython && spawnSync(anyPython, ["-V"]).status === 0)(
  "adds select_option to helpers.py once (#3763)",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "browser-harness-windows-"));
    roots.push(root);
    const bin = await installWindowsBrowserHarness(root);
    const helpers = join(root, "helpers.py");
    writeFileSync(
      helpers,
      '\n_CREDENTIAL_HEADERS = {"authorization", "cookie", "proxy-authorization"}\n',
    );
    const code =
      "import runpy, sys; from pathlib import Path; p = runpy.run_path(sys.argv[1])['patch']; p(Path(sys.argv[2])); p(Path(sys.argv[2]))";
    const run = spawnSync(
      anyPython,
      ["-I", "-c", code, join(bin, "browser-harness.py"), root],
      { encoding: "utf8" },
    );
    expect(run.status).toBe(0);
    const src = readFileSync(helpers, "utf8");
    expect(src.split("def select_option(")).toHaveLength(2);
    expect(src).toMatch(/def select_option\([\s\S]*\n_CREDENTIAL_HEADERS = /);
  },
);
