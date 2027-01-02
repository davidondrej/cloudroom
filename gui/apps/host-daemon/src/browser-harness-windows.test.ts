import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { gitShell } from "@cloudroom/process-utils";
import { afterEach, expect, it } from "vitest";
import { BROWSER_HARNESS_LOCK } from "./browser-harness-lock.js";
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
      'spawn = {"_process_start_time": {1: "t"}.get, "sys": sys}',
      'exec(runpy.run_path(sys.argv[1])["SPAWN"], spawn)',
      'alive, gone = spawn["_CloudroomDaemon"](1), spawn["_CloudroomDaemon"](2)',
      'print(alive.poll(), gone.poll(), spawn["_cloudroom_spawn"]({"ROOM_HOST_DAEMON_PORT": "1"}))',
    ].join("\n");
    const run = spawnSync(anyPython, ["-I", "-c", check, launcher], {
      encoding: "utf8",
    });
    expect(run.stdout.trim()).toBe("None 1 None");
    // #4221: the retry here says why.
    expect(run.stderr).toContain("can't see the one it started, process 2,");
  },
);

// #4221: a fallback to starting the daemon in the command says why, once, and an admin.py patched before (silent) gets
// that too. Runs patch() and _cloudroom_spawn on any OS with the host daemon's replies faked.
it.runIf(anyPython && spawnSync(anyPython, ["-V"]).status === 0)(
  "a daemon started in the command says why Cloudroom didn't start it (#4221)",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "browser-harness-windows-"));
    roots.push(root);
    const bin = await installWindowsBrowserHarness(root);
    writeFileSync(
      join(root, "admin.py"),
      "import json, re, sys, urllib.request\nfrom pathlib import Path\n_process_start_time = lambda pid: 't'\n" +
        "def _cloudroom_spawn(env): return None\n\ndef ensure_daemon(wait=None, name=None, env=None):\n" +
        "    p = (local and _cloudroom_spawn(e)) or subprocess.Popen(\n    )\n",
    );
    const code = String.raw`
import io, json, runpy, sys, urllib.error, urllib.request
from pathlib import Path
root = Path(sys.argv[2])
runpy.run_path(sys.argv[1])["patch"](root)
sys.executable = str(root / "browser-harness" / "0.1.16" / "Scripts" / "python.exe")
mine, other = root / "caller-proofs", root / "other" / "caller-proofs"
mine.mkdir(); other.mkdir(parents=True)
g = runpy.run_path(str(root / "admin.py"))
replies, proof = {}, {"id": "0" * 12 + "-" + "0" * 32, "claim": "c"}
class Opener:
    def open(self, request, timeout):
        reply = replies[request.full_url.split("/", 3)[3]]
        if type(reply) is int:
            raise urllib.error.HTTPError(request.full_url, reply, "", {}, io.BytesIO(b'{"error": "Not browser-harness\'s own Python"}'))
        return io.BytesIO(json.dumps(reply).encode())
urllib.request.build_opener = lambda *a: Opener()
replies.update({"caller-proofs": {**proof, "directory": str(other)}, "caller-proofs/" + proof["id"]: {"token": "t"}})
for directory, started in [(other, 400), (mine, 400), (mine, 400), (mine, {"pid": 5})]:
    replies.update({"caller-proofs": {**proof, "directory": str(directory)}, "browser-harness/daemon": started})
    print(getattr(g["_cloudroom_spawn"]({"ROOM_HOST_DAEMON_PORT": "1"}), "pid", None), file=sys.stderr)
    if directory == other: g["_CloudroomDaemon"].told = False  # Each reason once: the next one may say its own.
`;
    const run = spawnSync(
      anyPython,
      ["-I", "-c", code, join(bin, "browser-harness.py"), root],
      { encoding: "utf8" },
    );
    const lines = run.stderr.trim().split(/\r?\n/);
    expect(lines).toHaveLength(6);
    expect(lines[0]).toMatch(
      /\(its caller proof .*other.* is not in .*\), so it starts here/,
    );
    expect(lines.slice(1)).toEqual([
      "None",
      expect.stringContaining("(HTTP 400: Not browser-harness's own Python)"),
      "None",
      "None",
      "5",
    ]);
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

it.runIf(anyPython && spawnSync(anyPython, ["-V"]).status === 0)(
  "retries a cut-short uv ZIP once with curl and checks the replacement hash (#5861)",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "browser-harness-windows-"));
    roots.push(root);
    const bin = await installWindowsBrowserHarness(root);
    const driver = [
      "import hashlib, io, runpy, subprocess, sys, zipfile",
      "from pathlib import Path",
      "g = runpy.run_path(sys.argv[1])['install'].__globals__; g['HOME'].mkdir()",
      "z = io.BytesIO()",
      "with zipfile.ZipFile(z, 'w') as archive: archive.writestr('uv.exe', '')",
      "data = z.getvalue(); g['UV_SIZE'] = len(data); g['UV_SHA256'] = hashlib.sha256(data).hexdigest()",
      "g['urllib'].request.urlopen = lambda url, timeout: io.BytesIO(data[:30])",
      "def run(args, **kw):",
      "    if Path(args[0]).name == 'curl.exe':",
      "        print('curl'); Path(args[-2]).write_bytes(replacement)",
      "    elif args[1] == 'venv': g['VENV'].mkdir()",
      "    return subprocess.CompletedProcess(args, 0)",
      "g['subprocess'].run = run",
      "for replacement in [data + b'wrong', data]:",
      "    try: g['install']()",
      "    except RuntimeError as e: print(str(e).split(':')[0])",
      "print((g['VENV'] / '.ready').exists())",
    ];
    const run = spawnSync(
      anyPython,
      ["-I", "-c", driver.join("\n"), join(bin, "browser-harness.py")],
      { encoding: "utf8" },
    );
    expect(run.stdout.trim().split(/\r?\n/), run.stderr).toEqual([
      "curl",
      "uv checksum mismatch",
      "curl",
      "True",
    ]);
  },
);

// #3227: a checksum mismatch says what came instead of uv, so the user knows to retry or check their network.
it.runIf(anyPython && spawnSync(anyPython, ["-V"]).status === 0)(
  "a wrong download instead of uv fails with its size and a recovery step",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "browser-harness-windows-"));
    roots.push(root);
    const bin = await installWindowsBrowserHarness(root);
    const code = [
      "import runpy, subprocess, sys",
      "g = runpy.run_path(sys.argv[1])['install'].__globals__; g['HOME'].mkdir(exist_ok=True)",
      "def curl(args, **kw): print('curl'); return subprocess.CompletedProcess(args, 0)",
      "g['subprocess'].run = curl; g['UV_URL'] = sys.argv[2]; g['install']()",
    ].join("\n");
    for (const [body, said, fix, retry = ""] of [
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
        "curl",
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
      expect(run.stdout.trim()).toBe(retry);
    }
  },
);

// #5439: uv installs the hashed lock at the launcher's VERSION, wheels only, and the lock's file goes with the install's
// temp folder. Runs install() on any OS with the uv download and uv faked.
it.runIf(anyPython && spawnSync(anyPython, ["-V"]).status === 0)(
  "installs the hashed lock, wheels only",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "browser-harness-windows-"));
    roots.push(root);
    const launcher = join(
      await installWindowsBrowserHarness(root),
      "browser-harness.py",
    );
    const code = [
      "import hashlib, io, json, runpy, sys, zipfile",
      "g = runpy.run_path(sys.argv[1])['install'].__globals__; g['HOME'].mkdir()",
      "z = io.BytesIO(); f = zipfile.ZipFile(z, 'w'); f.writestr('uv.exe', ''); f.close()",
      "g['download'] = lambda url, path: open(path, 'wb').write(z.getvalue())",
      "g['UV_SHA256'], calls = hashlib.sha256(z.getvalue()).hexdigest(), []",
      "def run(args, **kw):",
      "    calls.append(args[1:] + ([open(args[-1]).read()] if args[1] == 'pip' else []))",
      "    if args[1] == 'venv': g['VENV'].mkdir()",
      "g['subprocess'].run = run; g['install'](); print(json.dumps(calls[1]))",
    ].join("\n");
    const run = spawnSync(anyPython, ["-I", "-c", code, launcher], {
      encoding: "utf8",
    });
    const call = JSON.parse(run.stdout);
    expect(call.slice(0, 4)).toEqual(["pip", "install", "--quiet", "--python"]);
    expect(call.slice(5, 9)).toEqual([
      "--require-hashes",
      "--only-binary",
      ":all:",
      "-r",
    ]);
    expect(call[10]).toBe(`${BROWSER_HARNESS_LOCK}\n`);
    const version = /^browser-harness==(\S+) /m.exec(BROWSER_HARNESS_LOCK)?.[1];
    expect(readFileSync(launcher, "utf8")).toContain(`VERSION = "${version}"`);
    expect(readdirSync(join(root, "browser-harness"))).toEqual([version]);
  },
);

it.runIf(anyPython && spawnSync(anyPython, ["-V"]).status === 0)(
  "recovers an interrupted venv and reuses the finished install (#5364)",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "browser-harness-windows-"));
    roots.push(root);
    const bin = await installWindowsBrowserHarness(root);
    const driver = [
      "import hashlib, io, runpy, sys, zipfile",
      "g = runpy.run_path(sys.argv[1])['main'].__globals__",
      "g.update(lock=lambda: None, unlock=lambda held: None, patch=lambda pkg: None, caller_runtime=lambda env: None)",
      "scripts = g['VENV'] / 'Scripts'; scripts.mkdir(parents=True)",
      "(scripts / 'python.exe').touch()",
      "z = io.BytesIO()",
      "with zipfile.ZipFile(z, 'w') as archive: archive.writestr('uv.exe', '')",
      "g['download'] = lambda url, path: path.write_bytes(z.getvalue())",
      "g['UV_SHA256'] = hashlib.sha256(z.getvalue()).hexdigest()",
      "def uv(args, **kw):",
      "    if args[1] == 'venv':",
      "        print('venv')",
      "        cfg = g['VENV'] / 'pyvenv.cfg'",
      "        if scripts.exists() and not cfg.is_file(): raise RuntimeError('uv refuses to clear a non-venv')",
      "        scripts.mkdir(parents=True, exist_ok=True); cfg.touch(); (scripts / 'python.exe').touch()",
      "    if args[1] == 'pip': (scripts / 'browser-harness.exe').touch()",
      "g['subprocess'].run = uv",
      "g['subprocess'].call = lambda argv, env: 0",
      "for _ in range(2): print(g['main'](['--doctor']))",
    ];
    const run = spawnSync(
      anyPython,
      ["-I", "-c", driver.join("\n"), join(bin, "browser-harness.py")],
      { encoding: "utf8" },
    );
    expect(run.stdout.trim().split(/\r?\n/), run.stderr).toEqual([
      "venv",
      "0",
      "0",
    ]);
  },
);

it.runIf(anyPython && spawnSync(anyPython, ["-P", "-V"]).status === 0)(
  "runs browser commands when Windows blocks the console stub (#5717)",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "browser-harness-windows-"));
    roots.push(root);
    const bin = await installWindowsBrowserHarness(root);
    // A project file must not shadow the installed package.
    writeFileSync(join(root, "browser_harness.py"), "");
    const driver = [
      "import os, runpy, sys, venv",
      "main = runpy.run_path(sys.argv[1])['main']",
      "g = main.__globals__",
      "g.update(lock=lambda: None, unlock=lambda held: None, install=lambda: sys.exit('unexpected install'))",
      "v = g['VENV']",
      "venv.create(v)",
      "if os.name != 'nt': g.update(SCRIPTS='bin', EXE='', SITE=('lib', 'python%d.%d' % sys.version_info[:2], 'site-packages'))",
      "(v / '.ready').touch()",
      "(v / g['SCRIPTS'] / ('browser-harness' + g['EXE'])).touch()",
      "pkg = v.joinpath(*g['SITE'], 'browser_harness')",
      "pkg.mkdir()",
      `(pkg / 'run.py').write_text("import sys\\nprint(sys.argv[1:], sys.stdin.read())\\nsys.exit(7)")`,
      "sys.exit(main(['--doctor']))",
    ];
    const run = spawnSync(
      anyPython,
      ["-I", "-c", driver.join("\n"), join(bin, "browser-harness.py")],
      {
        cwd: root,
        encoding: "utf8",
        input: "hello",
        env: { PATH: process.env.PATH, HOME: root, USERPROFILE: root },
      },
    );
    expect(run.status, run.stderr).toBe(7);
    expect(run.stdout.trim()).toBe("['--doctor'] hello");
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
      "m.subprocess.call = lambda argv, env: print(argv[0] == str(scripts / 'python.exe'), end=' ') or 0",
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

// #4281: every command that may start the shared daemon gets the default browser, not only bare runs and -c.
it.runIf(anyPython && spawnSync(anyPython, ["-V"]).status === 0)(
  "every browser command prefers the default browser (#4281)",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "browser-harness-windows-"));
    roots.push(root);
    const bin = await installWindowsBrowserHarness(root);
    const driver = [
      "import importlib.util, sys",
      "spec = importlib.util.spec_from_file_location('launcher', sys.argv[1])",
      "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
      "m.lock, m.unlock, m.patch = (lambda: None), (lambda held: None), (lambda pkg: None)",
      "m.default_profile = lambda: 'Brave'",
      "m.subprocess.call = lambda argv, env: print(env.get('BH_CLOUDROOM_PREFER_PROFILE', '-')) or 0",
      "scripts = m.VENV / 'Scripts'",
      "scripts.mkdir(parents=True); (m.VENV / '.ready').touch()",
      "for name in ['browser-harness.exe', 'python.exe']: (scripts / name).touch()",
      "for args in [[], ['-c', 'x'], ['--debug-clicks'], ['--doctor']]: m.main(args)",
    ];
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !/^(ROOM_|BU_)/i.test(key)),
    );
    const run = spawnSync(
      anyPython,
      ["-I", "-c", driver.join("\n"), join(bin, "browser-harness.py")],
      { encoding: "utf8", env },
    );
    expect(run.stdout.trim().split(/\r?\n/)).toEqual([
      "Brave",
      "Brave",
      "Brave",
      "-",
    ]);
  },
);

// Security fix: each daemon's port file holds the token that drives the user's browser. It always lands in the one
// runtime folder Windows Read-only hides (browser_harness_runtime in client.py), whatever runtime env the caller set,
// and _ipc.py pins it too, or the run fails. A remote browser's name and a BH_CDP_DENY mode in the caller's own folder
// move there. Runs main() on any OS.
it.runIf(anyPython && spawnSync(anyPython, ["-V"]).status === 0)(
  "pins the runtime folder Windows Read-only hides, over the caller's env",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "browser-harness-windows-"));
    roots.push(root);
    const bin = await installWindowsBrowserHarness(root);
    const driver = [
      "import importlib.util, sys",
      "from pathlib import Path",
      "spec = importlib.util.spec_from_file_location('launcher', sys.argv[1])",
      "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
      "m.lock, m.unlock = (lambda: None), (lambda held: None)",
      "m.default_profile = lambda: ''",
      "m.subprocess.call = lambda argv, env: print(env['BH_RUNTIME_DIR']) or 0",
      "scripts = m.VENV / 'Scripts'",
      "scripts.mkdir(parents=True); (m.VENV / '.ready').touch()",
      "for name in ['browser-harness.exe', 'python.exe']: (scripts / name).touch()",
      "ipc = m.VENV.joinpath(*m.SITE, 'browser_harness', '_ipc.py')",
      "ipc.parent.mkdir(parents=True)",
      `ipc.write_text('import os\\nfrom pathlib import Path\\nBH_TMP_DIR = os.environ.get("BH_TMP_DIR")\\nBH_RUNTIME_DIR = os.environ.get("BH_RUNTIME_DIR") or BH_TMP_DIR\\n')`,
      "for args in [['-c', 'x'], ['--doctor']]: m.main(args)",
      "ns = {}; exec(ipc.read_text(), ns); print(ns['BH_RUNTIME_DIR'])",
      "old, runtime = Path(sys.argv[2]), Path.home() / '.config' / 'browser-harness' / 'runtime'",
      "old.mkdir()",
      "for name in ['bu-work.remote', 'bu-work.deny', 'bu-work.port']: (old / name).write_text(name)",
      "m.main(['-c', 'x'])",
      "print(sorted(p.name for p in old.iterdir()), sorted(p.read_text() for p in runtime.iterdir()))",
      "ipc.write_text('BH_RUNTIME_DIR = None\\n')  # Another version's line: the pin can't go in.",
      "print(m.main(['-c', 'x']))",
    ];
    const elsewhere = join(root, "elsewhere");
    const moved = [
      "BH_RUNTIME_DIR",
      "BH_TMP_DIR",
      "BH_HOME",
      "BROWSER_HARNESS_HOME",
      "XDG_CONFIG_HOME",
    ];
    const env = {
      ...Object.fromEntries(
        Object.entries(process.env).filter(
          ([key]) =>
            !/^(ROOM_|BU_|BH_)/i.test(key) &&
            ![...moved, "HOME", "USERPROFILE"].includes(key.toUpperCase()),
        ),
      ),
      ...Object.fromEntries(moved.map((key) => [key, elsewhere])),
      // Python's home: HOME on macOS and Linux, USERPROFILE on Windows.
      HOME: root,
      USERPROFILE: root,
    };
    const run = spawnSync(
      anyPython,
      [
        "-I",
        "-c",
        driver.join("\n"),
        join(bin, "browser-harness.py"),
        elsewhere,
      ],
      { encoding: "utf8", env },
    );
    const runtime = join(root, ".config", "browser-harness", "runtime");
    expect(run.stdout.trim().split(/\r?\n/)).toEqual([
      runtime,
      runtime,
      runtime,
      runtime,
      "['bu-work.port'] ['bu-work.deny', 'bu-work.remote']",
      "1",
    ]);
    expect(run.stderr).toContain(
      "couldn't pin browser-harness's runtime folder",
    );
  },
);

// #3763: the launcher adds select_option and the open <select> menu timeout hint to helpers.py once, as the macOS
// and Linux shim does; the hint goes on top of the #1233 dialog one. Runs patch() on any OS.
it.runIf(anyPython && spawnSync(anyPython, ["-V"]).status === 0)(
  "adds select_option and the <select> timeout hint to helpers.py once (#3763)",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "browser-harness-windows-"));
    roots.push(root);
    const bin = await installWindowsBrowserHarness(root);
    const helpers = join(root, "helpers.py");
    writeFileSync(
      helpers,
      [
        "",
        "    return _send(",
        '        {"method": method, "params": params, "session_id": session_id},',
        "        response_timeout=_response_timeout,",
        '    ).get("result", {})',
        '_CREDENTIAL_HEADERS = {"authorization", "cookie", "proxy-authorization"}',
        "",
      ].join("\n"),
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
    expect(src.split("Cloudroom (#3763 timeout)")).toHaveLength(2);
    expect(src).toMatch(
      /Cloudroom \(#1233\)[\s\S]*Cloudroom \(#3763 timeout\)/,
    );
  },
);

// #4204: Windows uses UserChoiceLatest only once it sets HashVersion, so a leftover one never beats UserChoice.
// Runs default_profile() on any OS with winreg and whoami faked.
it.runIf(anyPython && spawnSync(anyPython, ["-V"]).status === 0)(
  "the default browser comes from UserChoiceLatest only with HashVersion set (#4204)",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "browser-harness-windows-"));
    roots.push(root);
    const bin = await installWindowsBrowserHarness(root);
    const code = String.raw`
import runpy, subprocess, sys, types
g = runpy.run_path(sys.argv[1])['default_profile'].__globals__
values = {r'Latest\ProgId': 'MSEdgeHTM', r'\UserChoice': 'ChromeHTML'}
class Key(str):
    __enter__ = lambda self: self
    __exit__ = lambda self, *a: None
def query(key, name):
    value = next((v for k, v in values.items() if key.endswith(k)), None)
    if value is None: raise OSError(2, 'missing')
    return value, 1
sys.modules['winreg'] = types.SimpleNamespace(HKEY_CURRENT_USER=0, HKEY_LOCAL_MACHINE=1, OpenKey=lambda root, key: Key(key), QueryValueEx=query)
g['subprocess'].run = lambda args, **kw: subprocess.CompletedProcess(args, 0, '"pc\\tester","S-1-5-21-1-2-3"', '')
for version in (None, 0, 1):
    if version is not None: values[r'S-1-5-21-1-2-3\AnyoneRead\AppDefaults'] = version
    print(g['default_profile']())
`;
    const run = spawnSync(
      anyPython,
      ["-I", "-c", code, join(bin, "browser-harness.py")],
      { encoding: "utf8" },
    );
    expect(run.stdout.trim().split(/\r?\n/)).toEqual([
      "Google/Chrome/User Data",
      "Google/Chrome/User Data",
      "Microsoft/Edge/User Data",
    ]);
  },
);

it.runIf(anyPython && spawnSync(anyPython, ["-V"]).status === 0)(
  "the launcher requests Brave for Firefox and keeps an Edge default (#5995)",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "browser-harness-windows-"));
    roots.push(root);
    const bin = await installWindowsBrowserHarness(root);
    const code = String.raw`
import os, runpy, subprocess, sys, types
from contextlib import nullcontext
from pathlib import Path
root = Path(sys.argv[2])
os.environ.clear()
os.environ.update(USERPROFILE=str(root), HOME=str(root), LOCALAPPDATA=str(root), PROGRAMFILES=str(root / 'pf'))
os.environ['PROGRAMFILES(X86)'] = str(root / 'x86')
for file in ('Google/Chrome/User Data/Local State', 'BraveSoftware/Brave-Browser/User Data/Local State',
             'Microsoft/Edge/User Data/Local State', 'pf/BraveSoftware/Brave-Browser/Application/brave.exe',
             'x86/Microsoft/Edge/Application/msedge.exe'):
    (root / file).parent.mkdir(parents=True)
    (root / file).touch()
sys.modules['winreg'] = types.SimpleNamespace(HKEY_CURRENT_USER=0, OpenKey=lambda root, key: nullcontext(key),
                                            QueryValueEx=lambda key, name: (prog, 1))
main = runpy.run_path(sys.argv[1])['main']
main.__globals__.update(lock=lambda: None, unlock=lambda held: None, install=lambda: None, patch=lambda pkg: None)
subprocess.call = lambda argv, env: print(env['BH_CLOUDROOM_PREFER_PROFILE']) or 0
for prog in ('FirefoxURL', 'MSEdgeHTM'):
    main(['-c', 'pass'])
`;
    const run = spawnSync(
      anyPython,
      ["-I", "-c", code, join(bin, "browser-harness.py"), root],
      { encoding: "utf8" },
    );
    expect(run.stdout.trim().split(/\r?\n/)).toEqual([
      "BraveSoftware/Brave-Browser/User Data",
      "Microsoft/Edge/User Data",
    ]);
  },
);

// #4426: a default Vivaldi (VivaldiHTM.<hash>) maps to its folder. patch() adds that folder last to 0.1.16's list, with
// vivaldi.exe to its running checks and a way to start Vivaldi, once, and only all together: without admin.py's lines, a
// folder alone made recovery start Chrome. Runs default_profile() and patch() on any OS with winreg faked.
it.runIf(anyPython && spawnSync(anyPython, ["-V"]).status === 0)(
  "a default Vivaldi gets its folder, running check and launch, all or none (#4426)",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "browser-harness-windows-"));
    roots.push(root);
    const bin = await installWindowsBrowserHarness(root);
    const admin =
      '_BROWSER_LAUNCH = (\n    ("comet", "Comet", (), None),\n)\n            names = ("chrome.exe", "msedge.exe", "helium.exe")\n';
    for (const [dir, text] of [
      ["full", admin],
      ["gone", admin.replace("comet", "other")],
    ]) {
      mkdirSync(join(root, dir));
      writeFileSync(join(root, dir, "admin.py"), text);
      writeFileSync(
        join(root, dir, "daemon.py"),
        '_WINDOWS_PROFILES = (\n    "BraveSoftware/Brave-Browser/User Data",\n)\n    return any(n in out for n in ("brave.exe", "helium.exe"))\n',
      );
    }
    const code = String.raw`
import runpy, sys, types
from pathlib import Path
class Key(str):
    __enter__ = lambda self: self
    __exit__ = lambda self, *a: None
def query(key, name):
    if not key.endswith(r'\UserChoice'): raise OSError(2, 'missing')
    return 'VivaldiHTM.7U2CDF7PWTQ7STPC7JS74YBEP4', 1
sys.modules['winreg'] = types.SimpleNamespace(HKEY_CURRENT_USER=0, HKEY_LOCAL_MACHINE=1, OpenKey=lambda root, key: Key(key), QueryValueEx=query)
g = runpy.run_path(sys.argv[1])
print(g['default_profile']())
for name in ('full', 'gone'):
    for _ in range(2): g['patch'](Path(sys.argv[2], name))
    print(name, [l.strip() for f in ('admin.py', 'daemon.py') for l in Path(sys.argv[2], name, f).read_text().splitlines() if 'ivaldi' in l])
`;
    const run = spawnSync(
      anyPython,
      ["-I", "-c", code, join(bin, "browser-harness.py"), root],
      { encoding: "utf8" },
    );
    expect(run.stdout.trim().split(/\r?\n/)).toEqual([
      "Vivaldi/User Data",
      `full ['("vivaldi", "Vivaldi", ("vivaldi",), "vivaldi"),', 'names = ("chrome.exe", "msedge.exe", "helium.exe", "vivaldi.exe")', '"Vivaldi/User Data",', 'return any(n in out for n in ("brave.exe", "helium.exe", "vivaldi.exe"))']`,
      "gone []",
    ]);
  },
);

// #4496: other versions' venvs go, and first what runs from one: its daemons outlived it, and Windows can't remove a
// running file. Only those venvs' own python.exe ends, never the current one's or one elsewhere. On Windows with real
// processes (copies of node.exe); elsewhere with stop() faked, so only what it gets is checked.
it.runIf(anyPython && spawnSync(anyPython, ["-V"]).status === 0)(
  "removes other versions' venvs after ending what runs from them (#4496)",
  async () => {
    const root = realpathSync.native(
      mkdtempSync(join(tmpdir(), "browser-harness-windows-")),
    );
    roots.push(root);
    const bin = await installWindowsBrowserHarness(root);
    const [old, current, elsewhere] = [
      ["browser-harness", "0.1.13"],
      ["browser-harness", "0.1.16"],
      ["other", "0.1.13"],
    ].map((dirs) => join(root, ...dirs, "Scripts", "python.exe"));
    const children = [old, current, elsewhere].map((exe) => {
      mkdirSync(dirname(exe), { recursive: true });
      if (!windows) return writeFileSync(exe, "");
      copyFileSync(process.execPath, exe);
      return spawn(exe, ["-e", "setTimeout(() => {}, 60000)"]);
    });
    const exited = children.map(
      (child) => child && new Promise((resolve) => child.once("exit", resolve)),
    );
    try {
      const code = [
        "import os, runpy, sys",
        "from pathlib import Path",
        'remove_old, home = runpy.run_path(sys.argv[1])["remove_old"], Path(sys.argv[2], "browser-harness")',
        'remove_old.__globals__.update(HOME=home, VENV=home / "0.1.16")',
        'if os.name != "nt": remove_old.__globals__["stop"] = lambda images: print(sorted(images))',
        "remove_old()",
      ].join("\n");

      const run = spawnSync(
        anyPython,
        ["-I", "-c", code, join(bin, "browser-harness.py"), root],
        { encoding: "utf8" },
      );

      expect(run.stdout.trim()).toBe(windows ? "" : `['${old}']`);
      expect([old, current, elsewhere].map((exe) => existsSync(exe))).toEqual([
        false,
        true,
        true,
      ]);
      // Signal 0 on Windows asks whether it still runs.
      const alive = (pid?: number) => {
        try {
          return pid !== undefined && process.kill(pid, 0);
        } catch {
          return false;
        }
      };
      if (windows)
        expect(children.map((child) => alive(child?.pid))).toEqual([
          false,
          true,
          true,
        ]);
    } finally {
      for (const child of children) child?.kill();
      await Promise.all(exited);
    }
  },
);
