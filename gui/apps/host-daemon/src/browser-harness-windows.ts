import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

// browser-harness for Windows Local threads (ADR 0190, ADR 0330). The Windows twin of browser-harness.ts's shim,
// kept separate: macOS and Linux never write or run these files. A Python launcher, run by the app's own Python
// (ROOM_PYTHON, #2358), does the work; a .cmd (PowerShell, cmd) and an sh file (Git Bash) only start it. It pins
// its own versions and carries only the shim's fixes that apply on Windows. Kept free of `${` and backticks.
const LAUNCHER = String.raw`# Written by the Cloudroom host daemon (ADR 0190); edits are overwritten.
import hashlib, os, re, shutil, subprocess, sys, tempfile, time, urllib.request, zipfile, zlib
from pathlib import Path

VERSION = "0.1.13"
UV_URL = "https://github.com/astral-sh/uv/releases/download/0.13.4/uv-x86_64-pc-windows-msvc.zip"
UV_SHA256 = "ccec7508a07d9933d7cb1261880633efcf1f30d6e6eddab21823f1dae6f23225"
UV_EXE, SCRIPTS, EXE, SITE = "uv.exe", "Scripts", ".exe", ("Lib", "site-packages")
HOME = Path(__file__).resolve().parent.parent / "browser-harness"
VENV = HOME / VERSION
NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0) | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
# The default browser's https handler, to its profile folder under %LOCALAPPDATA%, as browser-harness names it.
PROFILES = {"chromehtml": "Google/Chrome/User Data", "msedgehtm": "Microsoft/Edge/User Data",
            "bravehtml": "BraveSoftware/Brave-Browser/User Data", "chromiumhtm": "Chromium/User Data"}


def lock():
    """install.lock for this process. Windows drops the lock when its process dies, killed too, so a stopped install
    never blocks the next run. Held for the install and the patches, never while browser-harness runs."""
    import msvcrt
    HOME.mkdir(parents=True, exist_ok=True)
    held = open(HOME / "install.lock", "a+b")
    for tries in range(1 << 30):
        try:
            held.seek(0)
            msvcrt.locking(held.fileno(), msvcrt.LK_NBLCK, 1)
            return held
        except OSError:
            if tries == 10:
                print("browser-harness: waiting for another install to finish...", file=sys.stderr)
            time.sleep(0.2)


def unlock(held):
    import msvcrt
    try:
        held.seek(0)
        msvcrt.locking(held.fileno(), msvcrt.LK_UNLCK, 1)
    finally:
        held.close()


def install():
    print(f"browser-harness: installing {VERSION} (first use only)...", file=sys.stderr)
    # uv runs from this download, so it stays in the data folder, never the OS temp folder. Killed installs leave theirs.
    for old in HOME.glob("tmp.*"):
        shutil.rmtree(old, ignore_errors=True)
    tmp = Path(tempfile.mkdtemp(prefix="tmp.", dir=HOME))
    try:
        archive = tmp / "uv.zip"
        with urllib.request.urlopen(UV_URL, timeout=120) as response, open(archive, "wb") as out:
            shutil.copyfileobj(response, out)
        if hashlib.sha256(archive.read_bytes()).hexdigest() != UV_SHA256:
            raise RuntimeError("uv checksum mismatch")
        with zipfile.ZipFile(archive) as z:
            z.extractall(tmp)
        env = dict(os.environ, UV_PYTHON_INSTALL_DIR=str(HOME / "python"), UV_CACHE_DIR=str(HOME / "cache"),
                   UV_PYTHON_PREFERENCE="only-managed", UV_NO_CONFIG="1")
        # No stdin: it holds the agent's script, which browser-harness reads next.
        uv = lambda *args: subprocess.run([str(tmp / UV_EXE), *args], env=env, stdin=subprocess.DEVNULL, check=True)
        uv("venv", "--quiet", "--clear", "--python", "3.12", str(VENV))
        uv("pip", "install", "--quiet", "--python", str(VENV / SCRIPTS / ("python" + EXE)), f"browser-harness=={VERSION}")
        for old in HOME.glob("0.*"):
            if old != VENV:
                shutil.rmtree(old, ignore_errors=True)
        (VENV / ".ready").touch()
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def swap(path, pairs, marker=None):
    """Replace each old text once, only when every old text appears exactly once. Swapped in by rename, so a
    running browser-harness never reads a cut-short file. A file Windows keeps open (Defender) gets 3 tries, then a
    later run patches it."""
    try:
        src = path.read_text(encoding="utf-8")
    except OSError:
        return
    if (marker and marker in src) or not all(src.count(old) == 1 for old, _ in pairs):
        return
    for old, new in pairs:
        src = src.replace(old, new, 1)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    try:
        with open(tmp, "w", encoding="utf-8", newline="\n") as out:
            out.write(src)
        for _ in range(3):
            try:
                return os.replace(tmp, path)
            except PermissionError:
                time.sleep(0.1)
    except OSError:
        pass
    tmp.unlink(missing_ok=True)


# The shim's fixes to 0.1.13 that apply on Windows; each skips itself once a release changes its lines.
def patch(pkg):
    # #981: check the default browser's profile folder (BH_CLOUDROOM_PREFER_PROFILE) first; unchanged without it.
    swap(pkg / "daemon.py", [("\nPROFILES = profile_dirs()\n", '\nPROFILES = sorted(profile_dirs(), key=lambda p, pref=os.environ.get("BH_CLOUDROOM_PREFER_PROFILE"): not (pref and p.as_posix().endswith("/" + pref)))\n')])
    # #1962: hidden tabs stay unfocused, so Chromium pauses frames and times out screenshots and input. Emulate focus.
    swap(pkg / "daemon.py", [
        ('        await asyncio.gather(*(enable_one(d) for d in ("Page", "DOM", "Runtime", "Network")))', '''        # Cloudroom (focus emulation): keep hidden tabs painting and taking input without raising the window.
        await asyncio.gather(
            *(enable_one(d) for d in ("Page", "DOM", "Runtime", "Network")),
            _silent(asyncio.wait_for(
                self.cdp.send_raw("Emulation.setFocusEmulationEnabled", {"enabled": True}, session_id=session_id),
                timeout=4,
            )),
        )'''),
        ("                tasks.append(disable_old())", '''                tasks.append(disable_old())
                tasks.append(_silent(asyncio.wait_for(
                    self.cdp.send_raw("Emulation.setFocusEmulationEnabled", {"enabled": False}, session_id=old_session),
                    timeout=2,
                )))'''),
    ], "Cloudroom (focus emulation)")
    # Upstream PR 377: requests over asyncio's 64 KiB line limit failed. Windows serves on TCP; raise it to 64 MiB.
    swap(pkg / "_ipc.py", [('asyncio.start_server(handler, "127.0.0.1", 0)', 'asyncio.start_server(handler, "127.0.0.1", 0, limit=1 << 26)')])
    # A snippet variable like "time" or "sys" replaced run.py's own module. Run each snippet in its own module.
    swap(pkg / "run.py", [("exec(code, globals())", 'snippet = __import__("types").ModuleType("browser_harness_snippet"); snippet.__dict__.update(globals(), __name__=snippet.__name__); sys.modules[snippet.__name__] = snippet; exec(code, snippet.__dict__)')])
    helpers = pkg / "helpers.py"
    # press_key sent a printable key's text as a separate char event, so a page that cancels the keydown still got it.
    swap(helpers, [
        ('**({} if printable_char or not text else {"text": text})', '**({"text": text} if text else {})'),
        ('''    if printable_char:
        cdp("Input.dispatchKeyEvent", type="char", text=text, **{k: v for k, v in base.items() if k != "text"})
''', ""),
    ])
    # #1215: switch_tab attached a new CDP session on every call. Keep the live one when it is already on the tab.
    attach = '''    sid = cdp("Target.attachToTarget", targetId=target_id, flatten=True)["sessionId"]
    _send({"meta": "set_session", "session_id": sid, "target_id": target_id})
'''
    swap(helpers, [(attach, '''    # Cloudroom (#1215): keep the daemon's live session on this tab instead of attaching another.
    try:
        status = _send({"meta": "connection_status"})
        if status.get("target_id") == target_id and status.get("session_id"):
            cdp("Runtime.evaluate", session_id=status["session_id"], expression="0")
            _mark_tab()
            return status["session_id"]
    except Exception:
        pass
''' + attach)], "Cloudroom (#1215)")
    # #1233: a JS dialog freezes its tab, so calls only timed out. Name the dialog when the daemon saw one open.
    swap(helpers, [('''    return _send(
        {"method": method, "params": params, "session_id": session_id},
        response_timeout=_response_timeout,
    ).get("result", {})
''', '''    try:
        return _send(
            {"method": method, "params": params, "session_id": session_id},
            response_timeout=_response_timeout,
        ).get("result", {})
    except _IPCResponseTimeout as e:
        # Cloudroom (#1233): a JS dialog blocks this tab; say so instead of a bare timeout. Each ask, connect included,
        # gets 1 s; a missing or empty id on either side is no match.
        def ask(req):
            c, token = ipc.connect(NAME, timeout=1)
            try:
                return ipc.request(c, token, req)
            finally:
                c.close()
        try:
            d = {} if session_id else ask({"meta": "pending_dialog"}).get("dialog") or {}
            frame = d.get("frameId")
            hit = bool(frame) and frame == ask({"meta": "current_tab"}).get("targetId")
        except Exception:
            hit = False
        if hit:
            raise _IPCResponseTimeout(f"{e}: a {d.get('type')} dialog is open on this tab and blocks it; answer it with cdp('Page.handleJavaScriptDialog', accept=True) (accept=False stays)") from None
        raise
''')], "Cloudroom (#1233)")
    admin = pkg / "admin.py"
    # #1115: a daemon that exits at startup reported only "didn't come up". Add a fixed hint for known failures.
    final = '\n    raise RuntimeError(f"daemon {name or NAME} didn' + "'" + 't come up -- check {ipc.log_path(name or NAME)}")\n'
    swap(admin, [
        ("\ndef ensure_daemon(wait=None, name=None, env=None):\n", "\n" + HINTS + "\n\ndef ensure_daemon(wait=None, name=None, env=None):\n"),
        ("\n                    p = subprocess.Popen(\n", "\n                    cloudroom_log = _cloudroom_log_state(name)\n                    p = subprocess.Popen(\n"),
        (final, final[:-2] + ' + _cloudroom_hint(name, locals().get("cloudroom_log")))\n'),
    ], "_CLOUDROOM_HINTS")
    # #1702: Chrome rejects a connection at once, with no popup, while it has no open window. Name the fix.
    swap(admin, [('\n                    "browser-harness did not retry or create another connection."\n', '\n                    "browser-harness did not retry or create another connection. Chrome rejects the connection at once, with no popup, when it has no open browser window. Ask the user to open a Chrome window and confirm, then retry once; they click Allow on the popup that appears. Do not retry before they confirm."\n')])
    # #2521: a wait on Chrome's Allow popup had no time limit. Give up after 90 s; the popup stays up for a later click.
    swap(admin, [("\n    approval_wait = None if local and not explicit_wait else startup_wait\n", "\n    approval_wait = 90.0 if local and not explicit_wait else startup_wait\n")])
    swap(admin, [('\n                "Approve that exact popup; browser-harness did not retry or create another connection."\n', '\n                "Approve that exact popup; browser-harness did not retry or create another connection. In an unattended run, stop and tell the user to click Allow in Chrome."\n')])


HINTS = '''# Cloudroom (#1115): fixed hints for known daemon failures. Log text is never shown.
_CLOUDROOM_HINTS = (
    ((b"chrome://inspect/#remote-debugging",), "Chrome is running without remote debugging. Ask the user to open chrome://inspect/#remote-debugging in Chrome and tick 'Allow remote debugging for this browser instance', then retry."),
    ((b"chrome-not-running",), "No Chromium-based browser is running. Ask the user to open Chrome, then retry."),
)


def _cloudroom_log_state(name):
    try:
        st = ipc.log_path(name or NAME).stat()
        return st.st_size, st.st_mtime_ns
    except OSError:
        return 0, None


def _cloudroom_hint(name, before):
    """Fixed hint for a known failure in the log bytes written since before, else ""."""
    try:
        size, mtime = before
        log = ipc.log_path(name or NAME)
        st = log.stat()
        if (st.st_size, st.st_mtime_ns) == (size, mtime):
            return ""
        # The daemon truncates its log when it starts: a log that did not grow was rewritten.
        start = size if st.st_size > size else 0
        with open(log, "rb") as f:
            f.seek(max(start, st.st_size - 65536))
            data = f.read(65536)
        for markers, hint in _CLOUDROOM_HINTS:
            if all(m in data for m in markers):
                return ". " + hint
    except Exception:
        pass
    return ""'''


def default_profile():
    """The default browser's profile folder, so it wins over other open browsers; "" when unknown."""
    try:
        import winreg
    except ImportError:
        return ""
    base = r"Software\Microsoft\Windows\Shell\Associations\UrlAssociations\https" + "\\"
    # Newer Windows 11 keeps the choice in UserChoiceLatest\ProgId. Per-user installs add ".<hash>" (ChromeHTML.ABC).
    for key in ("UserChoiceLatest\\ProgId", "UserChoiceLatest", "UserChoice"):
        try:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, base + key) as k:
                prog = str(winreg.QueryValueEx(k, "ProgId")[0])
        except OSError:
            continue
        return PROFILES.get(prog.lower().split(".", 1)[0], "")
    return ""


def main(args):
    # Under the lock, so parallel first runs install once and never patch the same file at the same time.
    held = lock()
    try:
        if not (VENV / ".ready").is_file():
            install()
        patch(VENV.joinpath(*SITE, "browser_harness"))
    except Exception as e:
        print(f"browser-harness: install failed ({e}). Retry once; if it fails again, tell the user.", file=sys.stderr)
        return 1
    finally:
        unlock(held)
    exe = str(VENV / SCRIPTS / ("browser-harness" + EXE))
    # UTF-8 mode, so Git Bash heredocs and output keep non-English text instead of the console code page.
    env = dict(os.environ, BH_TELEMETRY="0", BH_UPDATE_CHECK="0")
    env.setdefault("PYTHONUTF8", "1")
    # #1335: 0.1.13 reads BU_CDP_URL as an HTTP address. Pass a ws:// or wss:// one on as BU_CDP_WS.
    if env.get("BU_CDP_URL", "").startswith(("ws://", "wss://")):
        env["BU_CDP_WS"] = env.get("BU_CDP_WS") or env["BU_CDP_URL"]
        del env["BU_CDP_URL"]
    if (not args or args[0] == "-c") and not (env.get("BU_CDP_WS") or env.get("BU_CDP_URL") or env.get("BU_NAME")):
        env["BH_CLOUDROOM_PREFER_PROFILE"] = default_profile()
    # One daemon per thread, so parallel agents never act in each other's tab. Daemons never exit on
    # their own: stop the ones whose thread hasn't used the browser for 2 hours. They restart on next use.
    active, name = HOME / "active", env.get("BU_NAME", "")
    if not name and env.get("ROOM_THREAD_ID"):
        name = re.sub(r"[^A-Za-z0-9_-]", "_", env["ROOM_THREAD_ID"])[:64]
        # A thread's own endpoint gets its own daemon: a daemon is reused by name alone (#1275).
        endpoint = env.get("BU_CDP_WS") or env.get("BU_CDP_URL")
        if endpoint:
            name = f"{name[:53]}-{zlib.crc32(endpoint.encode())}"
        env["BU_NAME"] = name
        active.mkdir(parents=True, exist_ok=True)
        (active / name).touch()
        for idle in active.iterdir():
            try:
                if time.time() - idle.stat().st_mtime < 7200:
                    continue
                idle.unlink()
                subprocess.Popen([exe, "--reload"], env=dict(env, BU_NAME=idle.name), stdin=subprocess.DEVNULL,
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, creationflags=NO_WINDOW)
            except OSError:
                pass
    elif re.fullmatch(r"[A-Za-z0-9_-]+", name) and (active / name).is_file():
        # Using a per-thread daemon by its explicit name counts as use too (#1174). Other names never get a marker.
        (active / name).touch()
    try:
        return subprocess.call([exe, *args], env=env)
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
`;

// No parentheses: the .cmd echoes it inside an if block.
const MISSING_PYTHON =
  "browser-harness: ROOM_PYTHON, Cloudroom's own Python, is not set. Run it from a Cloudroom thread, or update Cloudroom.";

// PowerShell and cmd find this one through PATHEXT.
const CMD = [
  "@echo off",
  "rem Written by the Cloudroom host daemon (ADR 0190); edits are overwritten.",
  "if not defined ROOM_PYTHON (",
  `  echo ${MISSING_PYTHON} 1>&2`,
  "  exit /b 1",
  ")",
  '"%ROOM_PYTHON%" -I "%~dp0browser-harness.py" %*',
  "exit /b %ERRORLEVEL%",
  "",
].join("\r\n");

// Git Bash runs extensionless files that start with #!, as npm's shims do.
const SH = `#!/bin/sh
# Written by the Cloudroom host daemon (ADR 0190); edits are overwritten.
[ -n "$ROOM_PYTHON" ] || { echo "${MISSING_PYTHON}" >&2; exit 1; }
# Git's usr/bin/bash.exe started directly has no /usr/bin on PATH, hence the full path too (#2004).
for c in cygpath /usr/bin/cygpath; do
  command -v "$c" >/dev/null 2>&1 && py=$("$c" -u -- "$ROOM_PYTHON") && sc=$("$c" -w -- "$0") && exec "$py" -I "$sc.py" "$@"
done
echo "browser-harness: Git Bash's cygpath was not found." >&2
exit 1
`;

/** Writes the Windows launcher and its two starters to `<dataDir>/bin` and returns that folder for agents' PATH. */
export async function installWindowsBrowserHarness(
  dataDir: string,
): Promise<string> {
  const bin = join(dataDir, "bin");
  await mkdir(bin, { recursive: true });
  // The launcher first, so a starter never points at a missing file.
  for (const [name, text] of [
    ["browser-harness.py", LAUNCHER],
    ["browser-harness.cmd", CMD],
    ["browser-harness", SH],
  ] as const) {
    const file = join(bin, name);
    if ((await readFile(file, "utf8").catch(() => "")) === text) continue;
    // Renamed into place, so a running or concurrent reader never sees a cut-short file.
    const temp = `${file}.${process.pid}.tmp`;
    try {
      await writeFile(temp, text);
      await rename(temp, file);
    } catch {
      await rm(temp, { force: true }).catch(() => undefined);
      await writeFile(file, text);
    }
  }
  return bin;
}
