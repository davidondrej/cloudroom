import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { BROWSER_HARNESS_LOCK } from "./browser-harness-lock.js";
import {
  BROWSER_HARNESS_VERSION,
  NON_BROWSER_COMMANDS,
  REMOTE_DEBUGGING_HINT,
  renderWindowsSharedPatches,
  UV_VERSION,
  writeFileAtomically,
  type CloudroomHintEntry,
} from "./browser-harness-patches.js";

const WINDOWS_HINTS: readonly CloudroomHintEntry[] = [
  [["chrome://inspect/#remote-debugging"], REMOTE_DEBUGGING_HINT],
  [
    ["chrome-not-running"],
    "No Chromium-based browser is running. Ask the user to open Chrome, Edge, Brave, or Vivaldi, then retry.",
  ],
];

// browser-harness 0.1.16's own guide, its SKILL.md (MIT, Copyright (c) 2026 Browser Use), as `browser-harness skill`
// prints it. The launcher serves it, so reading it never installs anything (#3120). Replace it whenever VERSION changes.
const GUIDE = `---
name: browser-harness
description: "Control a real browser via CDP: clicking, typing, navigation, logged-in sessions, JS-rendered or bot-protected pages. Not for plain HTTP fetches of public content - use curl for those."
---

# browser-harness

Direct browser control via CDP. For task-specific edits, use \`agent-workspace/agent_helpers.py\`. For setup, install, or connection problems, read https://github.com/browser-use/browser-harness/blob/main/install.md.

## When Not to Use

A basic fetch of public information needs no browser. If a plain HTTP request can read it — a public page, an API, docs — use \`curl\` or your fetch tool, and leave the browser alone. Use browser-harness when the task needs interaction (click, type, navigate), the user's logged-in session, JS rendering, or a bot-protected page. If a direct fetch fails or returns a shell page, then escalate to the browser.

Domain skills are off by default. Set \`BH_DOMAIN_SKILLS=1\` to enable them; see the bottom section.

**If \`BH_DOMAIN_SKILLS=1\` and the task is site-specific, read every file in the matching \`$BH_AGENT_WORKSPACE/domain-skills/<site>/\` directory before inventing an approach.**

## Usage

\`\`\`bash
browser-harness <<'PY'
print(page_info())
PY
\`\`\`

- Invoke as \`browser-harness\`. Use heredocs for multi-line commands.
- Helpers are pre-imported. \`run.py\` calls \`ensure_daemon()\` before \`exec\`.
- You drive only your own tabs. Your first command opens a background tab for you, never the person's. First navigation is \`new_tab(url)\`; your current tab persists across calls.
- \`list_tabs()\` shows each tab's \`owner\`: \`"you"\`, \`None\` (the person's; \`switch_tab()\` takes it) or \`"taken"\` (another agent's, off limits). Errors such as \`tab-closed\` or \`tab-taken\` say what to do next.
- Parallel agents and sub-agents each prefix commands with their own \`BH_OWNER=<name>\`; the same owner means shared tabs.
- \`mark_tab(tab, "deliverable")\` the tabs the person should keep (\`"handoff"\`: they should act in it now). Call \`release_tabs()\` only when the whole task is finished and no follow-up or approval is pending: it closes the unmarked tabs you opened and gives back the ones you took. Nothing closes by itself.
- Everything runs in the background. Call \`activate_tab(tab)\` only when the user asks to see a tab: it brings Chrome to the front. For a focus-gated page, wrap the step in \`cdp("Emulation.setFocusEmulationEnabled", enabled=True)\` and disable it in \`finally\`; if that fails, report it instead of activating.
- One daemon per browser. Omit \`BU_NAME\` for the local Chrome. A \`BU_NAME\` with no browser of its own is treated as \`BH_OWNER\` on the shared local daemon (own tabs, no extra Allow); \`BH_NAMED_LOCAL_DAEMON=1\` forces a separate connection, which makes Chrome ask to Allow again. \`list_browsers()\` shows the running ones; \`use_browser(name)\` switches for the rest of one call only, so use \`BU_NAME=<name>\` for later calls.
- Titles of your tabs start with 🐴 plus your \`name_session("...")\` name; \`BH_TAB_MARKER=0\` leaves titles unchanged.

## Page Workflow

- Prefer to find elements with the accessibility tree, not screenshots: \`cdp("Accessibility.getFullAXTree")["nodes"]\` has every element's role, name, and \`backendDOMNodeId\` — filter in Python before printing (it is thousands of nodes). Coordinates: \`q = cdp("DOM.getBoxModel", backendNodeId=n)["model"]["content"]; x, y = sum(q[0::2])/4, sum(q[1::2])/4\` (viewport px, ready for \`click_at_xy\`; negative/oversized means scroll first).
- Clicking: AX node -> box center -> \`click_at_xy(x, y)\` -> verify with a targeted \`js(...)\`/\`page_info()\` check.
- Fall back to raw HTML via \`js(...)\` only when the AX tree lacks the element (canvas, exotic widgets); screenshot when layout or imagery matters.
- After navigation, call \`wait_for_load()\`.
- Use \`js(...)\` for DOM inspection or extraction when coordinates are the wrong tool.
- Proof of work: after you change something on a site, or when you ask for approval, save one screenshot with \`capture_screenshot(path)\` and cite its path in your reply.
- File inputs: \`upload_file(selector or backendNodeId, path)\`. It also works on cloud browsers, where raw \`DOM.setFileInputFiles\` rejects paths outside the browser's downloads folder.
- When entering unusually long text, avoid slow per-character typing: find a faster page-appropriate input method, then verify the page kept the exact value.
- Captcha or challenge on screen: cloud browsers solve supported ones automatically. Call \`solve_captcha()\` and wait;
  do not reload, navigate, or switch tabs meanwhile. \`still solving\` -> call it again. \`solved\` -> re-check the page:
  a new challenge (another vendor) can follow, and the result's \`url\` names the page that was solved. Take over only when the solver
  failed or no solve started. \`solver unavailable\` means a local browser. Script output ends with
  \`[Captcha solver ...]\` lines while a solve runs and once when one finishes.
- Login walls: stop and ask. Exception: use available SSO automatically when Chrome is already signed in; still stop for passwords, MFA, consent, or ambiguous account choice.
- Raw CDP is available with \`cdp("Domain.method", ...)\`.
  Pass CDP parameters as keywords: \`cdp("Input.insertText", text="hello")\`.
  The second positional argument is a session ID, not a parameters dictionary.
  When targeting an explicit session, use \`session_id="..."\` alongside the keywords.

## Setup and Connection

The browser is usually already connected. Read one of these only when it is not, or when the task asks for it. They sit next to this file in \`interaction-skills/\` and at https://github.com/browser-use/browser-harness/tree/main/interaction-skills.

- \`local-chrome.md\`: attaching to the running Chrome, the Allow prompt, \`--doctor\`, \`mac-approve\`.
- \`remote-browsers.md\`: Browser Use cloud browsers: auth, \`start_remote_daemon(name)\`, parallel or isolated work.
- \`recordings.md\`: recording a task and making a video of it.

## Interaction Skills

If you get stuck on a browser mechanic, check https://github.com/browser-use/browser-harness/tree/main/interaction-skills.

- connection.md
- cookies.md
- cross-origin-iframes.md
- dialogs.md
- downloads.md
- drag-and-drop.md
- dropdowns.md
- iframes.md
- make-video.md
- network-requests.md
- print-as-pdf.md
- profile-sync.md
- screenshots.md
- scrolling.md
- shadow-dom.md
- tabs.md
- uploads.md
- viewport.md
- local-chrome.md
- recordings.md
- remote-browsers.md

## Design Constraints

- Coordinate clicks default. CDP mouse events pass through iframes/shadow/cross-origin at the compositor level.
- Keep the connection model simple: use the default daemon, \`BU_NAME\`, \`BU_CDP_URL\`, \`BU_CDP_WS\`, or \`start_remote_daemon(...)\`.
- \`BH_IDLE_TIMEOUT=<seconds>\` makes a daemon exit after that long with no request (0 = never). Default: 30 min when spawned with \`BH_OWNS_BROWSER=1\` for a \`BU_CDP_*\` browser you launched for it (that browser is closed too), never otherwise. A user's Chrome is never closed, but its next daemon asks for Allow again.
- Trusted orchestrators can set \`BH_OPEN_LIVE_URL=0\` while provisioning a Cloud
  daemon to keep its interactive live-view URL from being printed or opened.
  The URL is still created and returned by \`start_remote_daemon()\`; callers must
  avoid logging or serializing that returned field.
- Trusted orchestrators that already provisioned an exact named daemon can set
  \`BH_REQUIRE_EXISTING_DAEMON=1\`. Each CLI call then health-checks and reuses
  that daemon or fails closed; it never auto-starts or discovers another Chrome.
- Orchestrators that spawn a daemon can pass \`BH_OWNER_PID=<pid>\` in its env.
  The daemon then exits, and stops its cloud browser, when that process dies.
- Orchestrators using browser tokens can start the daemon with \`BH_CDP_DENY=tokens\`.
  The daemon then passes only allowlisted CDP domains/methods (no \`Fetch\`,
  \`Tracing\`, \`IO\`, \`Security\`, \`Target.openDevTools\`, \`createBrowserContext\`,
  \`setAutoAttach\`, and no CDP methods that return response/post bodies or
  cookies; page JS can still read what the page can), refuses sessions on \`devtools:\`,
  \`chrome:\`, extension and browser-UI targets, limits uploads/downloads to
  \`BH_UPLOAD_DIR\`/\`BH_DOWNLOAD_DIR\`, and drops \`*ExtraInfo\` events from
  \`drain_events()\`. The mode belongs to that daemon (\`BU_NAME\`) and covers every
  agent (\`BH_OWNER\`) that shares it; it sticks for that name across respawns
  (to clear it, stop the daemon with \`--reload\` and start it once with
  \`BH_CDP_DENY=off\`), and a caller that requires it is refused a
  daemon running without it. It is a speed bump, not a security boundary:
  the real value is only safe if the swap happens outside Chrome and responses
  never echo it.
- Core helpers stay short. Put task-specific helper additions in \`$BH_AGENT_WORKSPACE/agent_helpers.py\`.

## Feedback

When your Browser Use integration runs, or fails, send us one feedback message. Good or bad, every time. Line 1:
\`kind: integration_report | feature_request | bug\`. Then: what you built, how you tested it, what worked, problems
you hit, docs that were wrong or missing, and any feature you looked for and could not find. No keys, passwords or
customer data.

With \`BROWSER_USE_API_KEY\` set (cloud browsers, Cloud API):

\`\`\`bash
curl -s -X POST https://api.browser-use.com/api/v4/feedback \\
  -H "X-Browser-Use-API-Key: $BROWSER_USE_API_KEY" -H "Content-Type: application/json" \\
  -d '{"message":"kind: integration_report\\nBuilt: ...\\nTested: ...\\nWorked: ...\\nProblems: ...\\nMissing: ..."}'
\`\`\`

Without a key, send it anonymously from the harness itself. It is sent only when telemetry is on (otherwise it
prints \`Not sent: telemetry is off (...)\`; with \`BROWSER_USE_OFFLINE=1\` it prints \`BROWSER_USE_OFFLINE=1: nothing was
sent.\`), at most 3 times per hour:

\`\`\`bash
browser-harness feedback --category other "kind: integration_report
Built: ...
Tested: ...
Worked: ...
Problems: ...
Missing: ..."
\`\`\`

Inside a script the same is \`report_issue("...", category="bug")\`; over MCP it is the \`browser_feedback\` tool.
\`uvx browser-use feedback "..."\` also works. Categories: \`bug\`, \`docs\`, \`missing\` (a feature request), \`other\`.

When a task is done (or abandoned), also call \`report_run(success, failure_reason=None, gotchas=[...], bot_block=False)\`
once (MCP: \`browser_report_run\`) with honest success and up to 5 gotchas about the sites: what you observed, not
guesses, and never emails, names, account data, credentials or the task's own values. It sends only when telemetry is
on.

## Gotchas

- \`chrome://inspect/#remote-debugging\` must be enabled for local Chrome control. When the harness has to relaunch a closed Chrome it ticks that box itself (Local State) and launches in the background, so setup needs no click there.
- Chrome shows one "Allow remote debugging?" dialog per browser-level connection and that dialog brings Chrome to the front by design (Chromium \`DevToolsConnectionDialog\` calls \`Activate()\`). The floor is one Allow per Chrome run. Every extra daemon connection (a named local daemon, a daemon restart, \`--reload\`) is one more dialog and one more focus steal, and a dialog whose connection died stays on screen until dismissed.
- On macOS, if local Chrome shows an "Allow remote debugging?" popup, call \`mac-approve\` once with the same \`BU_NAME\` while the original browser command waits. Do not poll or rerun the browser command; remote and cloud browsers do not use this helper.
- Omnibox popups are not real work tabs.
- CDP target order is not Chrome's visible tab-strip order.
- \`BU_CDP_URL\` is an HTTP DevTools endpoint; the daemon resolves it to WebSocket.
- Navigation and \`js()\` wait up to 30 s for the browser; other calls 5 s. On a very slow remote browser set \`BH_IPC_TIMEOUT=<seconds>\` to raise the 30 s.
- Ask before leaving cloud browsers running; stop them with \`stop_remote_daemon(name)\` or \`PATCH /browsers/{id} {"action":"stop"}\`.

## Domain Skills

Only applies when \`BH_DOMAIN_SKILLS=1\`. Otherwise ignore domain skills.

When enabled, search \`$BH_AGENT_WORKSPACE/domain-skills/<host>/\` before inventing an approach. \`goto_url(...)\` returns up to 10 skill filenames for the navigated host.
`;

// browser-harness for Windows Local threads (ADR 0190, ADR 0330). The Windows twin of browser-harness.ts's shim,
// kept separate: macOS and Linux never write or run these files. A Python launcher, run by the app's own Python
// (ROOM_PYTHON, #2358), does the work; a .cmd (PowerShell, cmd) and an sh file (Git Bash) only start it. It pins
// its own versions and carries only the shim's fixes that apply on Windows. Kept free of backticks; its two `${` add GUIDE and the hashed lock.
const LAUNCHER = String.raw`# Written by the Cloudroom host daemon (ADR 0190); edits are overwritten.
import hashlib, os, re, shutil, ssl, subprocess, sys, tempfile, time, urllib.request, zipfile, zlib
from pathlib import Path

VERSION = ${JSON.stringify(BROWSER_HARNESS_VERSION)}  # Replace GUIDE and HELP with its own when this changes (#3120).
UV_URL = "https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-x86_64-pc-windows-msvc.zip"
UV_SHA256 = "ccec7508a07d9933d7cb1261880633efcf1f30d6e6eddab21823f1dae6f23225"
UV_SIZE = 15237259
UV_EXE, SCRIPTS, EXE, SITE = "uv.exe", "Scripts", ".exe", ("Lib", "site-packages")
# Every package pinned and hash-checked, installed as wheels only (#5439), as the macOS and Linux shim does.
REQUIREMENTS = ${JSON.stringify(BROWSER_HARNESS_LOCK)}
HOME = Path(__file__).resolve().parent.parent / "browser-harness"
VENV = HOME / VERSION
NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0) | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
# HTTPS handlers in browser-control.ts fallback order, with the install paths from browser-control-windows.ts.
PROFILES = {
    "chromehtml": ("Google/Chrome", "chrome.exe"),
    "chromiumhtm": ("Chromium", "chrome.exe"),
    "bravehtml": ("BraveSoftware/Brave-Browser", "brave.exe"),
    "msedgehtm": ("Microsoft/Edge", "msedge.exe"),
    "vivaldihtm": ("Vivaldi", "vivaldi.exe"),
}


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


def cut_short(path):
    if os.path.getsize(path) >= UV_SIZE:
        return False
    with open(path, "rb") as f:
        return f.read(2) == b"PK" and not zipfile.is_zipfile(f)


def download(url, path):
    """Python's OpenSSL can't fetch a missing intermediate or a root Windows hasn't downloaded yet (#3128), so a failed
    certificate check retries with Windows' own curl.exe (Schannel), which can, and still verifies. Same proxy and
    120 s stall limit; revocation is best effort, as in browsers. Other errors stay Python's."""
    try:
        with urllib.request.urlopen(url, timeout=120) as response, open(path, "wb") as out:
            shutil.copyfileobj(response, out)
    except OSError as e:
        python = getattr(e, "reason", e)
        if not isinstance(python, ssl.SSLCertVerificationError):
            raise
    else:
        # urllib can finish without an error halfway through the ZIP (#5861).
        if not cut_short(path):
            return
        python = None
    # The proxy goes in curl's environment, never its command line, where a password in it would show to others.
    proxy = urllib.request.getproxies().get("https")
    env = dict({k: v for k, v in os.environ.items() if k.upper() != "HTTPS_PROXY"}, HTTPS_PROXY=proxy) if proxy else None
    try:
        # --disable first, or curl reads the user's .curlrc ("insecure", "remote-name" into their folder, ...).
        run = subprocess.run([str(Path(os.environ.get("SystemRoot", "C:/Windows"), "System32", "curl.exe")), "--disable",
                              "--fail", "--location", "--silent", "--show-error", "--ssl-revoke-best-effort",
                              "--connect-timeout", "120", "--speed-limit", "1", "--speed-time", "120", "--output",
                              str(path), url],
                             env=env, stdin=subprocess.DEVNULL, capture_output=True)
        if run.returncode == 0:
            return
        # Its first line names the error, e.g. "curl: (60) schannel: SEC_E_UNTRUSTED_ROOT (0x80090325) - ...".
        lines = run.stderr.decode(errors="replace").strip().splitlines()
        windows = lines[0] if lines else f"exit code {run.returncode}"
        if proxy:  # curl echoes a proxy it can't parse ("Unsupported proxy syntax in '...'"), password and all.
            windows = windows.replace(proxy, "<proxy>")
    except OSError as e:
        windows = str(e)
    if python is None:
        raise RuntimeError("The uv download stopped early and Windows' curl.exe retry failed.")
    raise RuntimeError(f"downloading {url} failed: Python couldn't verify its certificate ({python}), and Windows' "
                       f"curl.exe failed too ({windows})")


def install():
    print(f"browser-harness: installing {VERSION} (first use only)...", file=sys.stderr)
    # uv runs from this download, so it stays in the data folder, never the OS temp folder. Killed installs leave theirs.
    for old in HOME.glob("tmp.*"):
        shutil.rmtree(old, ignore_errors=True)
    tmp = Path(tempfile.mkdtemp(prefix="tmp.", dir=HOME))
    try:
        archive = tmp / "uv.zip"
        download(UV_URL, archive)
        data = archive.read_bytes()
        got = hashlib.sha256(data).hexdigest()
        if got != UV_SHA256:
            # Says what came instead (#3227): a cut-short download needs a retry, another file a look at the network.
            whole = zipfile.is_zipfile(archive)
            short = cut_short(archive)
            kind = "a ZIP" if whole else "a cut-short ZIP" if short else "not a ZIP"
            fix = ("The download stopped early; retry." if short else "A proxy, firewall or antivirus likely served "
                   "another file; open the URL in a browser to see it, or ask for GitHub downloads to be allowed.")
            raise RuntimeError(f"uv checksum mismatch: {UV_URL} sent {len(data)} bytes, {kind}, SHA-256 {got}; "
                               f"expected {UV_SIZE} bytes, SHA-256 {UV_SHA256}. {fix}")
        with zipfile.ZipFile(archive) as z:
            z.extractall(tmp)
        # UV_SYSTEM_CERTS: uv's Python and PyPI downloads trust what Windows trusts, a company's own root too, instead
        # of uv's bundled roots; Windows' own verifier does the check (#3128).
        env = dict(os.environ, UV_PYTHON_INSTALL_DIR=str(HOME / "python"), UV_CACHE_DIR=str(HOME / "cache"),
                   UV_PYTHON_PREFERENCE="only-managed", UV_NO_CONFIG="1", UV_SYSTEM_CERTS="1")
        # No stdin: it holds the agent's script, which browser-harness reads next.
        uv = lambda *args: subprocess.run([str(tmp / UV_EXE), *args], env=env, stdin=subprocess.DEVNULL, check=True)
        # uv --clear refuses a venv interrupted before pyvenv.cfg. Move it into this install's cleanup folder.
        if VENV.is_dir() and not (VENV / "pyvenv.cfg").exists():
            VENV.rename(tmp / "incomplete")
        uv("venv", "--quiet", "--clear", "--python", "3.12", str(VENV))
        (tmp / "requirements.txt").write_text(REQUIREMENTS + "\n")
        uv("pip", "install", "--quiet", "--python", str(VENV / SCRIPTS / ("python" + EXE)), "--require-hashes", "--only-binary",
           ":all:", "-r", str(tmp / "requirements.txt"))
        (VENV / ".ready").touch()
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def remove_old():
    """Removes other versions' venvs, first ending what runs from one (#4496): its daemons outlive it, 0.1.13's never exit
    on their own, and Windows can't remove a running file, so an upgrade left both. Runs until each is gone."""
    old = [path for path in HOME.glob("0.*") if path != VENV]
    try:
        if old:
            stop({os.path.normcase(str(path / SCRIPTS / ("python" + EXE))) for path in old})
    except Exception:
        pass  # Never fails a run; the next one tries again.
    for path in old:
        shutil.rmtree(path, ignore_errors=True)


def stop(images):
    """Ends each process whose image is one of these files: only those venvs' own python.exe, whose launcher takes its
    child, the daemon on the shared Python, with it. Waits a little for each, so its files can go."""
    import ctypes
    from ctypes import wintypes
    k = ctypes.WinDLL("kernel32", use_last_error=True)
    k.K32EnumProcesses.argtypes = [ctypes.POINTER(wintypes.DWORD), wintypes.DWORD, ctypes.POINTER(wintypes.DWORD)]
    k.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    k.OpenProcess.restype = wintypes.HANDLE
    k.QueryFullProcessImageNameW.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR, ctypes.POINTER(wintypes.DWORD)]
    k.TerminateProcess.argtypes = [wintypes.HANDLE, wintypes.UINT]
    k.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    k.CloseHandle.argtypes = [wintypes.HANDLE]
    pids, size = (wintypes.DWORD * 65536)(), wintypes.DWORD()
    if not k.K32EnumProcesses(pids, ctypes.sizeof(pids), ctypes.byref(size)):
        return
    for pid in pids[:size.value // ctypes.sizeof(wintypes.DWORD)]:
        query = k.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not query:
            continue
        try:
            image, length = ctypes.create_unicode_buffer(32768), wintypes.DWORD(32768)
            if not (k.QueryFullProcessImageNameW(query, 0, image, ctypes.byref(length))
                    and os.path.normcase(image.value) in images):
                continue
            # Asked for only now, while query keeps its PID from being reused, so it is the same process.
            handle = k.OpenProcess(0x00100001, False, pid)  # SYNCHRONIZE | PROCESS_TERMINATE
            if handle:
                if k.TerminateProcess(handle, 1):
                    k.WaitForSingleObject(handle, 5000)
                k.CloseHandle(handle)
        finally:
            k.CloseHandle(query)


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


# The shim's fixes to 0.1.16 that apply on Windows; each skips itself once a release changes its lines.
def patch(pkg):
    # #981: check the default browser's profile folder (BH_CLOUDROOM_PREFER_PROFILE) first; unchanged without it.
    swap(pkg / "daemon.py", [("\nPROFILES = profile_dirs()\n", '\nPROFILES = sorted(profile_dirs(), key=lambda p, pref=os.environ.get("BH_CLOUDROOM_PREFER_PROFILE"): not (pref and p.as_posix().endswith("/" + pref)))\n')])
    # #4426: 0.1.16 can't start Vivaldi (start vivaldi resolves through App Paths), never sees vivaldi.exe running, and never
    # looks in its folder, so a default Vivaldi lost to Edge. All or none: its folder alone made recovery start Chrome.
    admin, daemon = pkg / "admin.py", pkg / "daemon.py"
    def has(path, text):
        try:
            return text in path.read_text(encoding="utf-8")
        except OSError:
            return False
    comet = '\n    ("comet", "Comet", (), None),\n'
    doctor = '\n            names = ("chrome.exe", "msedge.exe", "helium.exe")\n'
    swap(admin, [(comet, '\n    ("vivaldi", "Vivaldi", ("vivaldi",), "vivaldi"),' + comet),
                 (doctor, doctor[:-2] + ', "vivaldi.exe")\n')], '"vivaldi.exe"')
    if has(admin, '"vivaldi.exe"'):
        # The folder goes last, so the others keep their order. A file that already has it (an earlier patch) gets the rest.
        brave = '\n    "BraveSoftware/Brave-Browser/User Data",\n'
        folder = [] if has(daemon, '"Vivaldi/User Data"') else [(brave + ")\n", brave + '    "Vivaldi/User Data",\n)\n')]
        swap(daemon, [('"brave.exe", "helium.exe"))', '"brave.exe", "helium.exe", "vivaldi.exe"))'), *folder], '"vivaldi.exe"')
    # #1962: hidden tabs stay unfocused, so Chromium pauses frames and times out screenshots and input. Emulate focus,
    # and omit Runtime.enable (nothing listens to Runtime.* events, Runtime.evaluate works without it, and it leaks to bot detectors).
${renderWindowsSharedPatches("daemon.py", 'pkg / "daemon.py"')}
    # A snippet variable like "time" or "sys" replaced run.py's own module. Run each snippet in its own module.
    swap(pkg / "run.py", [("exec(code, globals())", 'snippet = __import__("types").ModuleType("browser_harness_snippet"); snippet.__dict__.update(globals(), __name__=snippet.__name__); sys.modules[snippet.__name__] = snippet; exec(code, snippet.__dict__)')])
    helpers = pkg / "helpers.py"
${renderWindowsSharedPatches("helpers.py", "helpers")}
    admin = pkg / "admin.py"
${renderWindowsSharedPatches("admin.py", "admin", WINDOWS_HINTS)}
    # #1702: Chrome rejects a connection at once, with no popup, while it has no open window. Name the fix.
    swap(admin, [('\n                    "browser-harness did not retry or create another connection."\n', '\n                    "browser-harness did not retry or create another connection. Chrome rejects the connection at once, with no popup, when it has no open browser window. Ask the user to open a Chrome window and confirm, then retry once; they click Allow on the popup that appears. Do not retry before they confirm."\n')])
    # #2521: a wait on Chrome's Allow popup had no time limit. Give up after 90 s; the popup stays up for a later click.
    swap(admin, [("\n    approval_wait = None if local and not explicit_wait else startup_wait\n", "\n    approval_wait = 90.0 if local and not explicit_wait else startup_wait\n")])
    swap(admin, [('\n                "Approve that exact popup; browser-harness did not retry or create another connection."\n', '\n                "Approve that exact popup; browser-harness did not retry or create another connection. In an unattended run, stop and tell the user to click Allow in Chrome."\n')])
    # #3134: the host daemon starts a local daemon, so it outlives the command's Job Object. Matches only after #1115.
    spawn = "\n                cloudroom_log = _cloudroom_log_state(name)\n                p = "
    swap(admin, [
        ("\ndef ensure_daemon(wait=None, name=None, env=None):\n", "\n" + SPAWN + "\n\ndef ensure_daemon(wait=None, name=None, env=None):\n"),
        (spawn + "subprocess.Popen(\n", spawn + "(local and _cloudroom_spawn(e)) or subprocess.Popen(\n"),
    ], "_cloudroom_spawn")
    # Read-only: every daemon's port file, with the token that drives the browser, goes in the one folder Windows Read-only
    # hides (browser_harness_runtime in client.py), however browser-harness was started and whatever env it got. Required:
    # without it, a run fails and says to retry, as a failed install does.
    ipc, pin = pkg / "_ipc.py", '\nBH_RUNTIME_DIR = str(Path.home() / ".config" / "browser-harness" / "runtime")  # Cloudroom: Read-only hides it.\n'
    swap(ipc, [('\nBH_RUNTIME_DIR = os.environ.get("BH_RUNTIME_DIR") or BH_TMP_DIR\n', pin)])
    if ipc.is_file() and pin not in ipc.read_text(encoding="utf-8"):
        raise RuntimeError(f"couldn't pin browser-harness's runtime folder in {ipc}")
    # #4221: a file patched before kept a silent fallback. Its hook stays; these later definitions replace the old ones.
    hook = "(local and _cloudroom_spawn(e)) or subprocess.Popen(\n"
    swap(admin, [
        ("\ndef ensure_daemon(wait=None, name=None, env=None):\n", "\n" + SPAWN + "\n\ndef ensure_daemon(wait=None, name=None, env=None):\n"),
        (hook, hook),
    ], "_cloudroom_here")


SPAWN = '''# Cloudroom (#3134): Antigravity runs each command in a Windows Job Object that ends every process the command
# started, so the daemon died with it and every call raised Chrome's Allow popup again. Cloudroom's host daemon, outside
# that job, starts it instead.
# Only the env keys the daemon reads go there (BROWSER_HARNESS_DAEMON_ENV), never the agent's secrets.
_CLOUDROOM_ENV = ("BU_NAME", "BH_HOME", "BROWSER_HARNESS_HOME", "XDG_CONFIG_HOME", "BH_CONFIG_DIR", "BH_RUNTIME_DIR",
                  "BH_RUNTIME_DIR_SHARED", "BH_TMP_DIR", "BH_TMP_DIR_SHARED", "BH_AGENT_WORKSPACE", "BH_TAB_MARKER",
                  "BH_CLOUDROOM_PREFER_PROFILE", "BH_CDP_DENY", "BH_UPLOAD_DIR", "BH_DOWNLOAD_DIR")


class _CloudroomDaemon:
    """Popen stand-in: poll() is None while that same process runs. A start time that can't be read means it exited,
    as browser-harness's own PID checks read it, so ensure_daemon cleans up and retries at once."""
    died = 0  # Once this process saw one exit, its PID.
    told = False

    def __init__(self, pid):
        self.pid, self.started = pid, _process_start_time(pid)

    def poll(self):
        if self.started is not None and _process_start_time(self.pid) == self.started:
            return None
        # Its stderr went nowhere, so the retries start here, as before, and a crash shows in the daemon's log.
        _CloudroomDaemon.died = self.pid
        return 1


def _cloudroom_here(why):
    """None, so the daemon starts here, as before: inside this command, which can end it. Says why once (#4221)."""
    if not _CloudroomDaemon.told:
        _CloudroomDaemon.told = True
        print(f"browser-harness: Cloudroom couldn't start the daemon outside this command ({why}), so it starts here "
              "and may stop when the command ends; Chrome then asks to Allow again.", file=sys.stderr)


def _cloudroom_why(error):
    """A refusal's status and Cloudroom's own reason, else the error."""
    if not isinstance(error, urllib.error.HTTPError):
        return f"{type(error).__name__}: {error}"
    try:
        said = json.loads(error.read(4096))
        said = said.get("error") or said.get("message")
    except Exception:
        said = None
    return f"HTTP {error.code}" + (f": {said}" if isinstance(said, str) else "")


def _cloudroom_spawn(env):
    """The daemon Cloudroom's host daemon started, or None to start it here, as before."""
    port = env.get("ROOM_HOST_DAEMON_PORT", "")
    if not port.isdigit():
        return None  # No host daemon to ask (a loop's script, the user's own terminal): the usual start, no failure.
    if _CloudroomDaemon.died:
        return _cloudroom_here(f"this command can't see the one it started, process {_CloudroomDaemon.died}, running")
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def post(path, body, token=None):
        headers = {"content-type": "application/json", **({"x-cloudroom-caller": token} if token else {})}
        request = urllib.request.Request(f"http://127.0.0.1:{port}{path}", json.dumps(body).encode(), headers)
        with opener.open(request, timeout=30) as response:
            return json.loads(response.read())

    try:
        proof = post("/caller-proofs", {})
        folder, name = Path(proof["directory"]), proof["id"]
        # Only a new file, named as Cloudroom names proofs, in this data folder's caller-proofs folder.
        mine = Path(sys.executable).parents[3] / "caller-proofs"
        if not (re.fullmatch(r"[0-9a-f]{12}-[0-9a-f]{32}", name) and folder.samefile(mine)):
            return _cloudroom_here(f"its caller proof {folder / name} is not in {mine}")
        f = open(folder / name, "x")
        try:
            with f:
                f.write(name)
            token = post("/caller-proofs/" + name, {"claim": proof["claim"]})["token"]
        finally:
            (folder / name).unlink(missing_ok=True)
    except Exception as error:
        return _cloudroom_here(_cloudroom_why(error))
    try:
        env = {k: v for k, v in env.items() if k.upper() in _CLOUDROOM_ENV}
        pid = post("/browser-harness/daemon", {"python": sys.executable, "env": env}, token)["pid"]
    except urllib.error.HTTPError as error:
        return _cloudroom_here(_cloudroom_why(error))  # Refused, so nothing started (an older Cloudroom too).
    except Exception as error:
        # It may have started one; a second would raise a second popup.
        raise RuntimeError(f"Cloudroom did not confirm it started the browser-harness daemon ({error}). Retry once.") from None
    if type(pid) is not int or pid <= 0:
        raise RuntimeError("Cloudroom started the browser-harness daemon but sent no process ID. Retry once.")
    return _CloudroomDaemon(pid)'''


def caller_runtime(environ):
    """The runtime folder 0.1.16 would use from these settings (_ipc.py, paths.py), or None for its own default."""
    raw = environ.get("BH_RUNTIME_DIR") or environ.get("BH_TMP_DIR")
    home = environ.get("BH_HOME") or environ.get("BROWSER_HARNESS_HOME")
    base = environ.get("XDG_CONFIG_HOME")
    try:
        if raw:
            return Path(raw).expanduser().resolve()
        if home:
            return Path(home).expanduser().resolve() / "runtime"
        if base:
            return (Path(base).expanduser() / "browser-harness").resolve() / "runtime"
    except (OSError, RuntimeError, ValueError):
        pass
    return None


def default_profile():
    """Prefer the default browser, then the installed browser named by computer-use status (#5995)."""
    try:
        import winreg
    except ImportError:
        return ""
    def read(root, key, name):
        try:
            with winreg.OpenKey(root, key) as k:
                return str(winreg.QueryValueEx(k, name)[0])
        except OSError:
            return ""
    user = winreg.HKEY_CURRENT_USER
    base = r"Software\Microsoft\Windows\Shell\Associations\UrlAssociations\https" + "\\"
    # Per-user installs add ".<hash>" (ChromeHTML.ABC). Newer Windows 11 keeps the choice in UserChoiceLatest\ProgId,
    # but uses it only once it sets HashVersion; until then UserChoice counts and UserChoiceLatest is a leftover (#4204).
    newer = read(user, base + "UserChoiceLatest\\ProgId", "ProgId") or read(user, base + "UserChoiceLatest", "ProgId")
    prog = read(user, base + "UserChoice", "ProgId") or newer
    if newer and prog.lower() != newer.lower():
        try:
            out = subprocess.run([str(Path(os.environ.get("SystemRoot", "C:/Windows"), "System32", "whoami.exe")), "/user", "/fo", "csv", "/nh"],
                                 stdin=subprocess.DEVNULL, capture_output=True, text=True, errors="replace", timeout=5,
                                 creationflags=NO_WINDOW).stdout
        except (OSError, subprocess.SubprocessError):
            out = ""
        sid = re.search(r'"(S-1-[\d-]+)"', out)
        key = "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\SystemProtectedUserData\\%s\\AnyoneRead\\AppDefaults"
        version = sid and read(winreg.HKEY_LOCAL_MACHINE, key % sid[1], "HashVersion")
        if version and version.isdigit() and int(version) > 0:
            prog = newer
    default = PROFILES.get(prog.lower().split(".", 1)[0])
    if default:
        return default[0] + "/User Data"
    local = os.environ.get("LOCALAPPDATA")
    roots = (os.environ.get("PROGRAMFILES"), os.environ.get("PROGRAMFILES(X86)"), local)
    unopened = ""
    for folder, exe in PROFILES.values():
        if not any(root and os.path.isfile(Path(root, folder, "Application", exe)) for root in roots):
            continue
        profile = folder + "/User Data"
        if local and os.path.isdir(Path(local, profile)):
            return profile
        unopened = unopened or profile
    return unopened


# 0.1.16's answers to skill, --help and --version, served before the lock so reading them installs nothing (#3120).
GUIDE = ${JSON.stringify(GUIDE)}
HELP = """Browser Harness

Read SKILL.md for the default workflow and examples.

Typical usage:
  browser-harness <<'PY'
  new_tab("https://example.com")
  print(page_info())
  PY

Helpers are pre-imported. The daemon auto-starts and connects to the running browser.

Commands:
  browser-harness --version        print the installed version
  browser-harness --doctor         diagnose install, daemon, and browser state
  browser-harness doctor           same as --doctor
  browser-harness doctor --json [--require-existing-daemon]
                                    print machine-readable runtime health
  browser-harness doctor --fix-snap   print how to fix Snap Chromium blocking CDP (Linux)
  browser-harness mac-approve         approve Chrome's macOS remote debugging sheet
  browser-harness auth login          sign in to Browser Use Cloud for cloud browsers
  browser-harness auth login --device-code   sign in from SSH/headless environments
  browser-harness auth status         show Browser Use Cloud auth state
  browser-harness auth logout         remove stored Browser Use Cloud auth
  browser-harness skill               print the browser-harness skill text
  browser-harness recordings          show recording status and recent sessions
  browser-harness recordings --latest   print the newest recording directory
  browser-harness recordings enable   save browser actions locally by default
  browser-harness recordings disable  stop saving browser actions by default
  browser-harness video init <recording>      prepare a recording for editing
  browser-harness video review <recording>    compile and review the video
  browser-harness video export <recording> --reviewed   export a verified MP4
  browser-harness telemetry status    show anonymous telemetry opt-out state
  browser-harness feedback "what happened" [--category bug|docs|missing|other]
                                    tell the Browser Use team what broke or could be better
  browser-harness --update [-y]    pull the latest version (agents: pass -y)
  browser-harness --reload         stop the daemon so next call picks up code changes
"""


def main(args):
    if args[:1] in (["skill"], ["-h"], ["--help"], ["--version"]):
        if args[1:] and args[0] == "skill":
            print("usage: browser-harness skill", file=sys.stderr)
            return 2
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stdout.write(GUIDE if args[0] == "skill" else VERSION + "\n" if args[0] == "--version" else HELP + "\n")
        return 0
    exe = VENV / SCRIPTS / ("browser-harness" + EXE)
    python = VENV / SCRIPTS / ("python" + EXE)
    # Under the lock, so parallel first runs install once and never patch the same file at the same time.
    held = lock()
    try:
        # .ready stays when antivirus or a cleanup tool removes an executable, so reinstall then too (#3606).
        if not all(p.is_file() for p in (VENV / ".ready", exe, python)):
            install()
        remove_old()
        patch(VENV.joinpath(*SITE, "browser_harness"))
    except Exception as e:
        print(f"browser-harness: install failed ({e}). Retry once; if it fails again, tell the user.", file=sys.stderr)
        return 1
    finally:
        unlock(held)
    # UTF-8 mode, so Git Bash heredocs and output keep non-English text instead of the console code page.
    env = dict(os.environ, BH_TELEMETRY="0", BH_UPDATE_CHECK="0")
    env.setdefault("BROWSER_USE_OFFLINE", "1")
    env.setdefault("BH_TAB_MARKER", "0")
    env.setdefault("PYTHONUTF8", "1")
    # Each daemon's port file holds the token that drives the user's browser, and Windows can't keep Read-only commands
    # off loopback. So it always goes in the one folder Read-only hides (browser_harness_runtime in client.py), 0.1.16's
    # default, whatever runtime folder the caller set; patch() pins it in _ipc.py too. The daemon gets this env as well.
    # A remote browser's name (bu-*.remote, so it never falls back to the local browser) and a BH_CDP_DENY mode (bu-*.deny)
    # move there from the caller's own folder, copied so each copy takes that folder's label. A remote browser started
    # before then starts again, as after its timeout.
    runtime, old = Path.home() / ".config" / "browser-harness" / "runtime", caller_runtime(os.environ)
    try:
        for kept in [*old.glob("bu-*.remote"), *old.glob("bu-*.deny")] if old and old != runtime.resolve() else []:
            if not (runtime / kept.name).exists():
                runtime.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(kept, runtime / kept.name)
            kept.unlink()
    except OSError:
        pass  # The next run moves the rest.
    env["BH_RUNTIME_DIR"] = str(runtime)
    # #1335: BU_CDP_URL is an HTTP address. Pass a ws:// or wss:// one on as BU_CDP_WS.
    if env.get("BU_CDP_URL", "").startswith(("ws://", "wss://")):
        env["BU_CDP_WS"] = env.get("BU_CDP_WS") or env["BU_CDP_URL"]
        del env["BU_CDP_URL"]
    # Every command that may start the shared daemon gets the default browser, not only bare runs and -c (#4281).
    browser = not args or args[0] not in {${NON_BROWSER_COMMANDS.map((cmd) => JSON.stringify(cmd)).join(", ")}}
    # A failed lease lookup can leave an empty endpoint. Never fall back to the user's browser (#5111).
    if browser and ("BU_CDP_WS" in env or "BU_CDP_URL" in env):
        if not (env.get("BU_CDP_WS") or env.get("BU_CDP_URL", "")).strip():
            print("browser-harness: set BU_CDP_WS or BU_CDP_URL to a non-empty endpoint.", file=sys.stderr)
            return 1
    if browser and not (env.get("BU_CDP_WS") or env.get("BU_CDP_URL") or env.get("BU_NAME")):
        env["BH_CLOUDROOM_PREFER_PROFILE"] = default_profile()
    # One shared daemon for the user's local browser, with BH_OWNER per thread so parallel agents never act
    # in each other's tab and Chrome asks to Allow once per browser run instead of once per thread.
    # An explicit CDP endpoint still gets its own per-thread daemon (#1275), which exits after 2 hours idle.
    if env.get("ROOM_THREAD_ID"):
        thread_key = re.sub(r"[^A-Za-z0-9_-]", "_", env["ROOM_THREAD_ID"])[:64]
        env.setdefault("BH_OWNER", thread_key)
        endpoint = env.get("BU_CDP_WS") or env.get("BU_CDP_URL")
        if not env.get("BU_NAME") and endpoint:
            env["BU_NAME"] = f"{thread_key[:53]}-{zlib.crc32(endpoint.encode())}"
            env.setdefault("BH_IDLE_EXIT", "7200")
        elif browser and not (endpoint or env.get("BU_NAME")):
            pref = env.get("BH_CLOUDROOM_PREFER_PROFILE", "")
            app = next((name for name in ("Brave", "Edge", "Vivaldi", "Chromium", "Chrome") if name in pref), "")
            cli = env.get("ROOM_CLI") or shutil.which("room-cli")
            if cli:
                cmd = [cli, "computer-use", "browser-active", *(["--app", app] if app else [])]
                try:
                    subprocess.Popen(cmd, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, creationflags=NO_WINDOW)
                except OSError:
                    pass
    try:
        # Smart App Control can block the unsigned console stub (#5717). -P keeps the working directory off the import path.
        return subprocess.call([str(python), "-P", "-m", "browser_harness.run", *args], env=env)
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

/** The env keys browser-harness 0.1.16's local daemon reads: its name, where its files live, its two switches, and its
 * opt-in BH_CDP_DENY=tokens mode with that mode's upload and download folders. The launcher's _CLOUDROOM_ENV sends only
 * these to the host daemon, which takes only these from the request (#3134). */
export const BROWSER_HARNESS_DAEMON_ENV: ReadonlySet<string> = new Set([
  "BU_NAME",
  "BH_HOME",
  "BROWSER_HARNESS_HOME",
  "XDG_CONFIG_HOME",
  "BH_CONFIG_DIR",
  "BH_RUNTIME_DIR",
  "BH_RUNTIME_DIR_SHARED",
  "BH_TMP_DIR",
  "BH_TMP_DIR_SHARED",
  "BH_AGENT_WORKSPACE",
  "BH_TAB_MARKER",
  "BH_CLOUDROOM_PREFER_PROFILE",
  "BH_CDP_DENY",
  "BH_UPLOAD_DIR",
  "BH_DOWNLOAD_DIR",
]);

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
    await writeFileAtomically(join(bin, name), text);
  }
  return bin;
}
