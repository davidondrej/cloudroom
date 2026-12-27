import {
  chmod,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { join } from "node:path";
import { BROWSER_HARNESS_LOCK } from "./browser-harness-lock.js";
import { installWindowsBrowserHarness } from "./browser-harness-windows.js";

// browser-harness for Local threads (ADR 0190). Agents run `browser-harness` exactly as upstream
// documents. The first run installs a pinned copy into Cloudroom's data folder; every run drives the
// user's own browser with telemetry and update checks off. Kept free of backslashes and of `${`, but for the one that
// adds the hashed lock, so the template literal is the script verbatim.
const SHIM = `#!/bin/sh
# Written by the Cloudroom host daemon (ADR 0190); edits are overwritten.
set -e
version=0.1.16
uv_version=0.13.4
home=$(cd "$(dirname "$0")/.." && pwd)/browser-harness
venv="$home/$version"
[ -n "$BROWSER_USE_OFFLINE" ] || BROWSER_USE_OFFLINE=1
[ -n "$BH_TAB_MARKER" ] || BH_TAB_MARKER=0
export BH_TELEMETRY=0 BH_UPDATE_CHECK=0 BROWSER_USE_OFFLINE BH_TAB_MARKER

sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }
# .ready stays when antivirus or a cleanup tool removes an executable (or the Python it links to), so reinstall then too (#3606).
ready() { [ -f "$venv/.ready" ] && [ -x "$venv/bin/browser-harness" ] && [ -x "$venv/bin/python" ]; }
# A daemon outlives the removal of the venv that started it, and 0.1.13's never exit on their own (#4496). Stop each one
# another version here started: its command is exactly that venv's Python as browser-harness starts its daemon, so no
# other program and no browser-harness outside this folder matches. Its folder may be gone already.
stop_old_daemons() {
  ps -axww -o pid= -o command= 2>/dev/null | while read -r pid cmd; do
    case "$cmd" in
      "$venv/bin/python -m browser_harness.daemon" | "$home"/0.*/*"/bin/python -m browser_harness.daemon") ;;
      "$home"/0.*"/bin/python -m browser_harness.daemon") kill "$pid" 2>/dev/null || true ;;
    esac
  done
}

if ! ready; then
  case "$(uname -s)-$(uname -m)" in
    Darwin-arm64) target=aarch64-apple-darwin sum=e0b1d4743ce64c55d9f0f4a444afa6b81125680070ee04e853fcd0f6c1ebf8f1 ;;
    Darwin-x86_64) target=x86_64-apple-darwin sum=7be2dcd316122f4b3e5a0a7889f6248266c14425374e105ff7dc9779184603a6 ;;
    Linux-aarch64 | Linux-arm64) target=aarch64-unknown-linux-gnu sum=1ae72b4718729e2ccc4f1ae2c6d1e531ca8467800e0546e9130b3886023a60ab ;;
    Linux-x86_64) target=x86_64-unknown-linux-gnu sum=2b428396f12572d4429cf210ca234dd599a33b3af0958a4d5ed569d63e3f344f ;;
    *) echo "browser-harness: $(uname -sm) is not supported" >&2; exit 1 ;;
  esac
  mkdir -p "$home"
  # One installer at a time; a lock left by a killed install expires after 10 minutes.
  find "$home" -maxdepth 1 -name install.lock -mmin +10 -exec rmdir {} + 2>/dev/null || true
  until mkdir "$home/install.lock" 2>/dev/null; do sleep 1; done
  # uv runs from this download outside any sandbox, so it stays in the data folder, never the OS temp folder, which
  # Read-only Mac commands and sandboxed agents can change. A stopped install removes it too.
  tmp=$(mktemp -d "$home/install.XXXXXX")
  trap 'rm -rf "$tmp"; rmdir "$home/install.lock" 2>/dev/null' EXIT
  trap 'exit 1' HUP INT TERM
  if ! ready; then
    echo "browser-harness: installing $version (first use only)..." >&2
    curl -fsSL --proto '=https' "https://github.com/astral-sh/uv/releases/download/$uv_version/uv-$target.tar.gz" -o "$tmp/uv.tgz"
    [ "$(sha256 "$tmp/uv.tgz")" = "$sum" ] || { echo 'browser-harness: uv checksum mismatch' >&2; exit 1; }
    tar -xzf "$tmp/uv.tgz" -C "$tmp"
    # Every package pinned and hash-checked, wheels only (#5439): a new PyPI release never installs, and no build code runs.
    cat > "$tmp/requirements.txt" <<'REQ'
${BROWSER_HARNESS_LOCK}
REQ
    export UV_PYTHON_INSTALL_DIR="$home/python" UV_CACHE_DIR="$home/cache" UV_PYTHON_PREFERENCE=only-managed UV_NO_CONFIG=1
    rm -rf "$venv"
    "$tmp/uv-$target/uv" venv --quiet --python 3.12 "$venv"
    if ! "$tmp/uv-$target/uv" pip install --quiet --python "$venv/bin/python" --require-hashes --only-binary :all: -r "$tmp/requirements.txt"; then
      # uv's own connection can fail where curl's works (#4330): uv also reads the proxy set in macOS System Settings,
      # and a firewall can hold a new program. Retry with every PyPI download through curl: uv still resolves and checks
      # hashes, against a mirror on loopback that this Python serves only while uv runs.
      echo 'browser-harness: uv could not install from PyPI directly; retrying with downloads through curl...' >&2
      "$venv/bin/python" -I - "$tmp/uv-$target/uv" "$venv/bin/python" "browser-harness==$version" "$tmp/requirements.txt" <<'PY'
import os, subprocess, sys, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
uv, python, spec, lock = sys.argv[1:5]
nl, errors = chr(10), []
class Mirror(BaseHTTPRequestHandler):
    def do_GET(self):
        simple = self.path.startswith("/simple/")
        if not simple and not self.path.startswith("/files/"):
            return self.send_error(404)
        url = "https://pypi.org" + self.path if simple else "https://files.pythonhosted.org" + self.path[6:]
        accept = ["-H", "Accept: " + self.headers["Accept"]] if self.headers["Accept"] else []
        run = subprocess.run(["curl", "-sSL", "--globoff", "--proto", "=https", "--connect-timeout", "15", "--speed-limit", "1",
                              "--speed-time", "60", *accept, "-w", "%{stderr}" + nl + "mirror %{http_code} %{content_type}" + nl, url],
                             stdin=subprocess.DEVNULL, capture_output=True)
        lines = run.stderr.decode(errors="replace").splitlines()
        code, _, kind = next((l[7:] for l in lines if l.startswith("mirror ")), "000 ").partition(" ")
        if run.returncode or code == "000":
            errors.append(next((l for l in lines if l.startswith("curl:")), "curl exit code %d" % run.returncode))
            return self.send_error(502)
        body = run.stdout.replace(b"https://files.pythonhosted.org/", base + b"/files/") if simple else run.stdout
        self.send_response(int(code))
        self.send_header("Content-Type", kind or "application/octet-stream")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *args):
        pass
server = ThreadingHTTPServer(("127.0.0.1", 0), Mirror)
# uv drops its other downloads when one fails; a reply that then meets a closed socket is no error worth a traceback.
server.handle_error = lambda request, address, show=server.handle_error: isinstance(sys.exc_info()[1], ConnectionError) or show(request, address)
base = b"http://127.0.0.1:%d" % server.server_port
threading.Thread(target=server.serve_forever, daemon=True).start()
# A proxy uv reads must not carry the loopback mirror. uv waits while curl fetches a whole file before answering.
no_proxy = ",".join(filter(None, ("127.0.0.1", os.environ.get("NO_PROXY") or os.environ.get("no_proxy"))))
env = dict(os.environ, NO_PROXY=no_proxy, no_proxy=no_proxy, UV_HTTP_TIMEOUT="300")
code = subprocess.run([uv, "pip", "install", "--quiet", "--python", python, "--index-url", base.decode() + "/simple/",
                       "--require-hashes", "--only-binary", ":all:", "-r", lock], env=env, stdin=subprocess.DEVNULL).returncode
if code and errors:
    print(f"browser-harness: installing {spec} failed: uv could not download it, and curl could not either ({errors[0]}). "
          "Check that this computer can open https://pypi.org and https://files.pythonhosted.org, then retry.", file=sys.stderr)
elif code:
    print(f"browser-harness: installing {spec} failed, directly and with downloads through curl; uv's error is above.", file=sys.stderr)
sys.exit(code)
PY
    fi
    stop_old_daemons
    for old in "$home"/0.*; do [ "$old" = "$venv" ] || rm -rf "$old"; done
    touch "$venv/.ready"
  fi
  rm -rf "$tmp"; rmdir "$home/install.lock"; trap - EXIT HUP INT TERM
fi
# Upgrades before #4496 left them running, and 0.1.13's per-thread daemons never exit. Their markers' folder (until
# 2026-11-30) says this computer may still run some: stop them once.
if [ -d "$home/active" ]; then stop_old_daemons; rm -rf "$home/active" 2>/dev/null || true; fi

# 0.1.16 misses Brave's Linux folders (upstream PRs 650 and 843). Drop once a release has them.
py="$venv/lib/python3.12/site-packages/browser_harness/daemon.py"
if [ "$(uname -s)" = Linux ] && ! grep -qs '".config/BraveSoftware/Brave-Browser"' "$py"; then
  sed -i 's|".config/google-chrome",|".config/google-chrome", ".config/BraveSoftware/Brave-Browser", ".config/BraveSoftware/Brave-Origin",|' "$py" 2>/dev/null || true
fi
# It also misses Snap Chromium (Ubuntu's Chromium) and Chrome Unstable, which the setup card checks (#3130). Last, so
# the order of every other folder stays as it was.
if [ "$(uname -s)" = Linux ] && ! grep -qs '"snap/chromium/common/chromium"' "$py"; then
  sed -i 's|".var/app/com.microsoft.Edge/config/microsoft-edge",|".var/app/com.microsoft.Edge/config/microsoft-edge", "snap/chromium/common/chromium", ".config/google-chrome-unstable",|' "$py" 2>/dev/null || true
fi
# 0.1.16 attaches to the first live browser in a fixed list, Chrome first, so a default Brave lost to an
# open Chrome (#981). Check the profile folder in BH_CLOUDROOM_PREFER_PROFILE first; the order is
# unchanged without it. Swapped in by rename like run.py; skips itself once a release changes the line.
if grep -qs '^PROFILES = profile_dirs()$' "$py"; then
  sed 's|^PROFILES = profile_dirs()$|PROFILES = sorted(profile_dirs(), key=lambda p, pref=os.environ.get("BH_CLOUDROOM_PREFER_PROFILE"): not (pref and p.as_posix().endswith("/" + pref)))|' "$py" > "$py.$$" 2>/dev/null && mv -f "$py.$$" "$py" 2>/dev/null || rm -f "$py.$$"
fi
# 0.1.16 leaves hidden Local tabs unfocused, so Chromium pauses frames and times out screenshots/input behind the
# user's active tab or window (#1962 in Cloud; browser-harness #882). Turn on focus emulation on each active session
# and toggle it in _switch() when moving between tabs, without raising the window. Swapped in by rename.
if [ -f "$py" ] && ! grep -qsF 'Cloudroom (focus emulation)' "$py"; then
  "$venv/bin/python" -I - "$py" <<'PY' 2>/dev/null || true
import os, sys
path = sys.argv[1]
src = open(path, encoding="utf-8").read()
enable_old = '            *(send(f"{d}.enable") for d in ("Page", "DOM", "Runtime", "Network")),'
enable_new = '''            # Cloudroom (focus emulation): keep hidden tabs painting and taking input without raising the window.
            # Omit Runtime.enable: nothing listens to Runtime.* events, Runtime.evaluate works without it, and enabling it leaks to bot detectors.
            *(send(f"{d}.enable") for d in ("Page", "DOM", "Network")),
            send("Emulation.setFocusEmulationEnabled", {"enabled": True}),'''
net_old = '                await _silent(asyncio.wait_for(self.cdp.send_raw(f"Network.{verb}", session_id=sid), timeout=2))'
net_new = '''                await _silent(asyncio.wait_for(self.cdp.send_raw(f"Network.{verb}", session_id=sid), timeout=2))
                await _silent(asyncio.wait_for(self.cdp.send_raw("Emulation.setFocusEmulationEnabled", {"enabled": verb == "enable"}, session_id=sid), timeout=2))'''
if src.count(enable_old) == 1 and src.count(net_old) == 1:
    tmp = f"{path}.tmp{os.getpid()}"
    open(tmp, "w", encoding="utf-8").write(src.replace(enable_old, enable_new, 1).replace(net_old, net_new, 1))
    os.replace(tmp, path)
PY
fi
# 0.1.16 lets a macOS TCC PermissionError on one browser's DevToolsActivePort crash before checking other profiles
# or probing ports 9222/9223 (browser-harness #867). Skip locked folders, keep probing fallbacks, and re-raise the
# saved PermissionError only if nothing connected and the preferred browser or every browser was locked, so the
# Full Disk Access hint (#1115) still fires. Swapped in by rename; skips itself once upstream fixes it.
if [ -f "$py" ] && ! grep -qsF 'Cloudroom (TCC PermissionError)' "$py"; then
  "$venv/bin/python" -I - "$py" <<'PY' 2>/dev/null || true
import os, sys
path = sys.argv[1]
src = open(path, encoding="utf-8").read()
ws_old = '''        except (FileNotFoundError, NotADirectoryError):
            continue
        port = active[0].strip() if active else ""'''
ws_new = '''        except (FileNotFoundError, NotADirectoryError, PermissionError):
            continue
        port = active[0].strip() if active else ""'''
loop_old = '''    deadline = time.time() + 30
    next_liveness_check = 0.0
    while time.time() < deadline:
        for base in PROFILES:
            try:
                active = (base / "DevToolsActivePort").read_text(encoding="utf-8", errors="replace").splitlines()
            except (FileNotFoundError, NotADirectoryError):
                continue'''
loop_new = '''    # Cloudroom (TCC PermissionError): skip locked browser folders, keep probing others and 9222/9223.
    perm_error = None
    preferred_locked = False
    pref = os.environ.get("BH_CLOUDROOM_PREFER_PROFILE")
    deadline = time.time() + 30
    next_liveness_check = 0.0
    while time.time() < deadline:
        for base in PROFILES:
            try:
                active = (base / "DevToolsActivePort").read_text(encoding="utf-8", errors="replace").splitlines()
            except (FileNotFoundError, NotADirectoryError):
                continue
            except PermissionError as e:
                if pref and base.as_posix().endswith("/" + pref):
                    perm_error = e
                    preferred_locked = True
                elif perm_error is None:
                    perm_error = e
                continue'''
live_old = '''        if now >= next_liveness_check:
            if not supported_browser_running():
                raise RuntimeError(
                    "chrome-not-running: no supported Chromium-family browser is running -- start Chrome, then retry"
                )
            next_liveness_check = now + 2'''
live_new = '''        if now >= next_liveness_check:
            if not supported_browser_running():
                if perm_error is not None:
                    break
                raise RuntimeError(
                    "chrome-not-running: no supported Chromium-family browser is running -- start Chrome, then retry"
                )
            next_liveness_check = now + 2'''
err_old = '    if remote_debugging_user_enabled() is False:'
err_new = '''    if perm_error is not None and (preferred_locked or not supported_browser_running()):
        raise perm_error
    if remote_debugging_user_enabled() is False:'''
pairs = ((ws_old, ws_new), (loop_old, loop_new), (live_old, live_new), (err_old, err_new))
if all(src.count(a) == 1 for a, _ in pairs):
    for a, b in pairs:
        src = src.replace(a, b, 1)
    tmp = f"{path}.tmp{os.getpid()}"
    open(tmp, "w", encoding="utf-8").write(src)
    os.replace(tmp, path)
PY
fi
# run.py runs snippets in its own globals, so a snippet variable like "time" or "sys" replaced the
# runner's module and broke every later helper and the error report. Run each snippet in its own module
# instead, registered in sys.modules so dataclasses and pickling still find it. Swapped in by rename, so a
# parallel run never finds run.py missing.
run="$venv/lib/python3.12/site-packages/browser_harness/run.py"
if grep -qs 'exec(code, globals())' "$run"; then
  sed 's|exec(code, globals())|snippet = __import__("types").ModuleType("browser_harness_snippet"); snippet.__dict__.update(globals(), __name__=snippet.__name__); sys.modules[snippet.__name__] = snippet; exec(code, snippet.__dict__)|' "$run" > "$run.$$" 2>/dev/null && mv -f "$run.$$" "$run" 2>/dev/null || rm -f "$run.$$"
fi
# press_key sends a printable key's text as a separate char event, so a page that cancels the keydown (a "?"
# shortcut that opens a search box) still got the character. Put the text on keyDown, as Puppeteer does, so Chromium
# drops it when the page cancels. Changes nothing unless both lines match; swapped in by rename like run.py.
helpers="$venv/lib/python3.12/site-packages/browser_harness/helpers.py"
if grep -qs 'type="char", text=text' "$helpers"; then
  "$venv/bin/python" -I - "$helpers" <<'PY' 2>/dev/null || true
import os, sys
path = sys.argv[1]
src = open(path).read()
down = '**({} if printable_char or not text else {"text": text})'
char = '''    if printable_char:
        cdp("Input.dispatchKeyEvent", type="char", text=text, **{k: v for k, v in base.items() if k != "text"})
'''
if src.count(down) == 1 and src.count(char) == 1:
    open(path + ".tmp%d" % os.getpid(), "w").write(src.replace(down, '**({"text": text} if text else {})').replace(char, ""))
    os.replace(path + ".tmp%d" % os.getpid(), path)
PY
fi
# A JS dialog freezes its tab (beforeunload blocks Page.navigate; any dialog blocks Runtime.evaluate), so calls only timed out
# (#1233). Name the dialog when the daemon saw one open on this tab; any other timeout is unchanged. Swapped in by rename.
if ! grep -qsF 'Cloudroom (#1233)' "$helpers"; then
  "$venv/bin/python" -I - "$helpers" <<'PY' 2>/dev/null || true
import os, sys
path = sys.argv[1]
src = open(path).read()
ret = '''    return _send(
        {"method": method, "params": params, "session_id": session_id},
        response_timeout=_response_timeout,
    ).get("result", {})
'''
named = '''    try:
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
                return ipc.request(c, token, {**req, "owner": OWNER})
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
'''
if src.count(ret) == 1:
    open(path + ".tmp%d" % os.getpid(), "w").write(src.replace(ret, named))
    os.replace(path + ".tmp%d" % os.getpid(), path)
PY
fi
# A <select> menu clicked open in a background Mac browser stalled every later mouse event into these timeouts (#3763).
# A mouse timeout with no dialog now names that case and select_option. It sends nothing more. Swapped in by rename.
if [ -f "$helpers" ] && ! grep -qsF 'Cloudroom (#3763 timeout)' "$helpers"; then
  "$venv/bin/python" -I - "$helpers" <<'PY' 2>/dev/null || true
import os, sys
path = sys.argv[1]
src = open(path).read()
old = '''(accept=False stays)") from None
        raise
'''
new = '''(accept=False stays)") from None
        # Cloudroom (#3763 timeout): a hint, not a check: a page call would outlive this timeout in the daemon and could
        # take the one-time tab-closed warning meant for the next command.
        if method == "Input.dispatchMouseEvent":
            raise _IPCResponseTimeout(f"{e}. If a native <select> menu is open on this tab, it can hold mouse input: choose with select_option(selector, value) instead of clicking it, and if clicks keep timing out, ask the user to close that menu") from None
        raise
'''
if src.count(old) == 1:
    open(path + ".tmp%d" % os.getpid(), "w").write(src.replace(old, new))
    os.replace(path + ".tmp%d" % os.getpid(), path)
PY
fi
# 0.1.16 click_at_xy jumps straight to mousePressed+mouseReleased with zero mouse movement and 0 ms dwell,
# which behavioral WAFs flag as robotic. Move along a short curve first and hold briefly. Swapped in by rename.
if [ -f "$helpers" ] && ! grep -qsF 'Cloudroom (click approach)' "$helpers"; then
  "$venv/bin/python" -I - "$helpers" <<'PY' 2>/dev/null || true
import os, sys
path = sys.argv[1]
src = open(path, encoding="utf-8").read()
old = '''    cdp("Input.dispatchMouseEvent", type="mousePressed", x=x, y=y, button=button, clickCount=clicks)
    cdp("Input.dispatchMouseEvent", type="mouseReleased", x=x, y=y, button=button, clickCount=clicks)'''
new = '''    # Cloudroom (click approach): short curved mouseMoved trail + brief press dwell so clicks aren't zero-motion.
    _rng = __import__("random")
    _prev = globals().get("_cloudroom_last_mouse")
    _sx, _sy = _prev if _prev else (max(1.0, x + _rng.uniform(-140, 140)), max(1.0, y + _rng.uniform(-90, 90)))
    _cx = (_sx + x) / 2 + _rng.uniform(-25, 25)
    _cy = (_sy + y) / 2 + _rng.uniform(-25, 25)
    for _i in range(1, 6):
        _t = _i / 5
        _u = 1 - _t
        _mx = max(0.0, round(_u * _u * _sx + 2 * _u * _t * _cx + _t * _t * x, 1)) if _i < 5 else x
        _my = max(0.0, round(_u * _u * _sy + 2 * _u * _t * _cy + _t * _t * y, 1)) if _i < 5 else y
        cdp("Input.dispatchMouseEvent", type="mouseMoved", x=_mx, y=_my)
        time.sleep(_rng.uniform(0.004, 0.010))
    globals()["_cloudroom_last_mouse"] = (x, y)
    cdp("Input.dispatchMouseEvent", type="mousePressed", x=x, y=y, button=button, clickCount=clicks)
    time.sleep(_rng.uniform(0.035, 0.065))
    cdp("Input.dispatchMouseEvent", type="mouseReleased", x=x, y=y, button=button, clickCount=clicks)'''
if src.count(old) == 1:
    tmp = f"{path}.tmp{os.getpid()}"
    open(tmp, "w", encoding="utf-8").write(src.replace(old, new, 1))
    os.replace(tmp, path)
PY
fi
# 0.1.16 has no helper for a native <select>, so agents clicked it open and chose with keys. In a background Mac browser
# that menu ignored the keys and stalled every later mouse event into 5 s timeouts (#3763). select_option chooses through
# the DOM and never opens the menu. Swapped in by rename; skips itself once a release has its own.
if [ -f "$helpers" ] && ! grep -qsF 'def select_option(' "$helpers"; then
  "$venv/bin/python" -I - "$helpers" <<'PY' 2>/dev/null || true
import os, sys
path = sys.argv[1]
src = open(path, encoding="utf-8").read()
anchor = '_CREDENTIAL_HEADERS = {"authorization", "cookie", "proxy-authorization"}'
helper = '''def select_option(target, value):
    """Choose a <select> option by value, else by its visible text, and fire input and change as a user's choice does,
    without opening the native menu: in a background Mac browser it ignored keys and stalled mouse input (#3763).
    target is a CSS selector or a backendNodeId, as in upload_file. A multiple select adds the option."""
    if isinstance(target, str):
        nid = cdp("DOM.querySelector", nodeId=cdp("DOM.getDocument")["root"]["nodeId"], selector=target)["nodeId"]
        if not nid: raise RuntimeError(f"no element for {target}")
        node = {"nodeId": nid}
    else:
        node = {"backendNodeId": target}
    fn = ("function(v){if(this.localName!=='select')return 'not a <select>: '+this.nodeName;if(this.matches(':disabled'))return 'the <select> is disabled';"
          "const all=[...this.options],ok=all.filter(o=>!o.matches(':disabled')),o=ok.find(o=>o.value===v)||ok.find(o=>o.label.trim()===v.trim());"
          "if(!o)return 'no enabled option has value or text '+JSON.stringify(v)+'; options (value = text): '+JSON.stringify(all.slice(0,30).map(o=>o.value+' = '+o.label));"
          "if(!o.selected){o.selected=true;this.dispatchEvent(new Event('input',{bubbles:true,composed:true}));this.dispatchEvent(new Event('change',{bubbles:true}))}}")
    err = _runtime_value(cdp("Runtime.callFunctionOn", objectId=cdp("DOM.resolveNode", **node)["object"]["objectId"],
                             functionDeclaration=fn, arguments=[{"value": str(value)}], returnByValue=True), fn)
    if err: raise RuntimeError(f"select_option: {err}")


'''
if src.count(anchor) == 1:
    tmp = f"{path}.tmp{os.getpid()}"
    open(tmp, "w", encoding="utf-8").write(src.replace(anchor, helper + anchor, 1))
    os.replace(tmp, path)
PY
fi

# Add a fixed Cloudroom hint when a startup failure matches a known cause (such as macOS TCC blocking
# DevToolsActivePort or remote debugging being off). Log text is never shown, so nothing in it can leak.
# Runs once and swaps the file in by rename; skips itself once a release changes these lines.
admin="$venv/lib/python3.12/site-packages/browser_harness/admin.py"
if [ -f "$admin" ] && ! grep -qsF '_CLOUDROOM_HINTS' "$admin"; then
  "$venv/bin/python" - "$admin" <<'PY' 2>/dev/null || true
import os, sys
path = sys.argv[1]
lines = open(path, encoding="utf-8").read().splitlines()
helpers = '''# Cloudroom (#1115): fixed hints for known daemon failures. Log text is never shown.
_CLOUDROOM_HINTS = (
    ((b"Operation not permitted", b"DevToolsActivePort"), "macOS blocked reading a browser profile folder. Run 'room-cli computer-use setup --browser' so the user can turn on Full Disk Access (System Settings > Privacy & Security > Full Disk Access) and remote debugging, then quit and reopen Cloudroom."),
    ((b"chrome://inspect/#remote-debugging",), "The browser is running without remote debugging. Run 'room-cli computer-use setup --browser' to show the one-click setup card (or ask the user to tick 'Allow remote debugging for this browser instance' on their browser's inspect/#remote-debugging page), then retry."),
    ((b"chrome-not-running",), "No Chromium-based browser is running. Ask the user to open their browser (Chrome, Brave, Edge, Arc, Dia, or Comet), then retry."),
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
                if os.environ.get("ROOM_CLOUD_MAC_RUN") == "1":
                    hint = hint.replace("room-cli computer-use setup --browser", "room-cli mac computer-use setup --browser")
                return ". " + hint
    except Exception:
        pass
    return ""
'''
nl = chr(10)
spawn = "                p = subprocess.Popen("
early = '        raise RuntimeError(msg or f"daemon {name or NAME} didn' + "'" + 't come up -- check {ipc.log_path(name or NAME)}")'
final = '    raise RuntimeError(f"daemon {name or NAME} didn' + "'" + 't come up -- check {ipc.log_path(name or NAME)}")'
anchors = ("def ensure_daemon(wait=None, name=None, env=None):", spawn, early, final)
if all(lines.count(a) == 1 for a in anchors):
    out = []
    for line in lines:
        if line == anchors[0]:
            out.append(helpers)
        elif line == spawn:
            out.append("                cloudroom_log = _cloudroom_log_state(name)")
        elif line == early:
            line = '        raise RuntimeError((msg or f"daemon {name or NAME} didn' + "'" + 't come up -- check {ipc.log_path(name or NAME)}") + _cloudroom_hint(name, locals().get("cloudroom_log")))'
        elif line == final:
            line = line[:-1] + ' + _cloudroom_hint(name, locals().get("cloudroom_log")))'
        out.append(line)
    tmp = f"{path}.{os.getpid()}"
    open(tmp, "w", encoding="utf-8").write(nl.join(out) + nl)
    os.replace(tmp, path)
PY
fi
if [ -f "$admin" ] && grep -qsF '_CLOUDROOM_HINTS' "$admin" && ! grep -qsF 'ROOM_CLOUD_MAC_RUN' "$admin"; then
  "$venv/bin/python" -c 'import os,sys;p=sys.argv[1];s=open(p,encoding="utf-8").read();o="                return \". \" + hint";n="                if os.environ.get(\"ROOM_CLOUD_MAC_RUN\") == \"1\":\n                    hint = hint.replace(\"room-cli computer-use setup --browser\", \"room-cli mac computer-use setup --browser\")\n"+o
if s.count(o)==1:t=f"{p}.tmp{os.getpid()}";open(t,"w",encoding="utf-8").write(s.replace(o,n,1));os.replace(t,p)' "$admin" 2>/dev/null || true
fi
# 0.1.16 mac-approve sees only English sheets on the current Space, yet its not-found answer said to
# run it again, so agents looped while the sheet waited elsewhere (#1295). Say to ask the user instead. Swapped in by
# rename like run.py; skips itself once a release changes the line.
mac="$venv/lib/python3.12/site-packages/browser_harness/macos.py"
old='retry the browser command and run .* when the prompt appears'
if grep -qs "$old" "$mac"; then
  sed "s|$old|the Allow sheet was not found here: it can be on another Space or desktop, in another language, or in a browser other than Google Chrome. Do not run mac-approve again. Ask the user to switch to the browser and click Allow; the waiting browser command then continues. If they see no prompt, retry the browser command once|" "$mac" > "$mac.$$" 2>/dev/null && mv -f "$mac.$$" "$mac" 2>/dev/null || rm -f "$mac.$$"
fi
# Chrome rejects a connection at once, with no popup, while it has no open window (a Mac keeps Chrome running after its
# last window closes), so every retry failed with 0.1.16's bare "ended before approval" (#1702). Name the fix. Swapped in
# by rename like run.py; skips itself once a release changes the line.
old='^                    "browser-harness did not retry or create another connection[.]"$'
new='                    "browser-harness did not retry or create another connection. Chrome rejects the connection at once, with no popup, when it has no open browser window. Ask the user to open a Chrome window and confirm, then retry once; they click Allow on the popup that appears. Do not retry before they confirm."'
if grep -qs "$old" "$admin"; then
  sed "s|$old|$new|" "$admin" > "$admin.$$" 2>/dev/null && mv -f "$admin.$$" "$admin" 2>/dev/null || rm -f "$admin.$$"
fi
# 0.1.16 waits with no time limit while Chrome's Allow popup is open, so an unattended run hung until something killed it
# (#2521). Give up after 90 s, under agents' usual 2-minute command limit: upstream's permission-blocked error then fires
# and the pending daemon keeps the popup up, so a later click still connects. Swapped in by rename like run.py; skips
# itself once a release changes the line.
old='^    approval_wait = None if local and not explicit_wait else startup_wait$'
new='    approval_wait = 90.0 if local and not explicit_wait else startup_wait'
old_msg='^                "Approve that exact popup; browser-harness did not retry or create another connection[.]"$'
new_msg='                "Approve that exact popup; browser-harness did not retry or create another connection. In an unattended run, stop and tell the user to click Allow in Chrome."'
if grep -qs "$old" "$admin"; then
  sed -e "s|$old|$new|" -e "s|$old_msg|$new_msg|" "$admin" > "$admin.$$" 2>/dev/null && mv -f "$admin.$$" "$admin" 2>/dev/null || rm -f "$admin.$$"
fi

# 0.1.16 reads BU_CDP_URL as an HTTP address and polls its /json/version, so a WebSocket address there, such as a
# built-in browser lease's endpoint, failed after 30 s (#1335). Pass a ws:// or wss:// one on as BU_CDP_WS.
case "$BU_CDP_URL" in ws://* | wss://*) [ -n "$BU_CDP_WS" ] || BU_CDP_WS=$BU_CDP_URL; export BU_CDP_WS; unset BU_CDP_URL ;; esac
# A lease's endpoint takes one client at a time, yet 0.1.16 blamed a refusal on the network or a wrong URL, so a busy
# lease looked dead (#1830). Name a busy and an ended lease. Swapped in by rename like run.py; skips itself once a release changes the line.
old='^                    "This can happen when network policy blocks the connection, the WS URL is wrong or expired, or the remote endpoint is down. "$'
new='                    "On a Cloudroom browser lease (ws://127.0.0.1:PORT/cdp/...), HTTP 409 means another client, such as a browser-harness daemon with another BU_NAME, holds it: keep using that client (in a Cloudroom agent shell leave BU_NAME unset) or stop it, then retry. A refused connection there (Connect call failed) means the browser endpoint is unreachable: the lease may have ended (then acquire a new lease and connection), or the browser host is not reachable from here (check that host, and that loopback is not sent through a proxy). Otherwise this can happen when network policy blocks the connection, the WS URL is wrong or expired, or the remote endpoint is down. "'
if grep -qs "$old" "$py"; then
  sed "s|$old|$new|" "$py" > "$py.$$" 2>/dev/null && mv -f "$py.$$" "$py" 2>/dev/null || rm -f "$py.$$"
fi
# Commands that never attach to a browser. Every other one may start the shared daemon, so it gets the default
# browser too: only bare runs and -c did, so a daemon started by another command kept driving Chrome (#4281).
case "$1" in
  skill | --help | -h | --version | -V | --reload | --doctor | doctor | stop | auth | telemetry | recordings | video | --update | feedback | mac-approve) browser_cmd= ;;
  *) browser_cmd=1 ;;
esac
# Use the user's default browser: tell the daemon its profile folder, so it wins over other open
# browsers, and when it is Chromium-based and closed, open it in the background. Prints
# "profile|bundle id to open". Safari and Firefox have no DevTools protocol.
if [ "$(uname -s)" = Darwin ] && [ -n "$browser_cmd" ] && [ -z "$BU_CDP_WS$BU_CDP_URL$BU_NAME" ]; then
  browser=$(osascript -l JavaScript -e '
    ObjC.import("AppKit");
    const url = $.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL($.NSURL.URLWithString("https://example.com"));
    const id = url.isNil() ? "" : ($.NSBundle.bundleWithURL(url).bundleIdentifier.js || "");
    const chromium = /^(com[.]google[.]chrome|com[.]brave[.]browser|com[.]microsoft[.]edgemac|company[.]thebrowser[.](browser|dia)|org[.]chromium[.]chromium|ai[.]perplexity[.]comet)/i;
    const profile = {"com.google.chrome": "Google/Chrome", "com.brave.browser": "BraveSoftware/Brave-Browser", "com.brave.browser.origin": "BraveSoftware/Brave-Origin", "org.chromium.chromium": "Chromium", "com.microsoft.edgemac": "Microsoft Edge", "company.thebrowser.browser": "Arc/User Data", "company.thebrowser.dia": "Dia/User Data", "ai.perplexity.comet": "Comet"}[id.toLowerCase()] || "";
    profile + "|" + (chromium.test(id) && $.NSRunningApplication.runningApplicationsWithBundleIdentifier(id).count === 0 ? id : "");
  ' 2>/dev/null || true)
  app=$(printf %s "$browser" | cut -s -d'|' -f2)
  [ -z "$app" ] || open -g -b "$app" 2>/dev/null || true
  BH_CLOUDROOM_PREFER_PROFILE=$(printf %s "$browser" | cut -s -d'|' -f1)
  export BH_CLOUDROOM_PREFER_PROFILE
elif [ "$(uname -s)" = Linux ] && [ -n "$browser_cmd" ] && [ -z "$BU_CDP_WS$BU_CDP_URL$BU_NAME" ]; then
  # Prefer the browser the setup card names (browser-control.ts): the xdg default when the card knows it, else the
  # first one installed in the card's order (#3130). Each of its folders (native, Flatpak, Snap) ends in this name.
  case $(timeout 5 xdg-settings get default-web-browser 2>/dev/null | tr A-Z a-z) in
    google-chrome | google-chrome.desktop | google-chrome-stable.desktop | com.google.chrome.desktop) pref=google-chrome ;;
    google-chrome-unstable*) pref=google-chrome-unstable ;;
    chromium* | org.chromium.chromium.desktop) pref=chromium ;;
    brave-browser-origin*) pref=Brave-Origin ;;
    brave-browser* | com.brave.browser.desktop) pref=Brave-Browser ;;
    microsoft-edge* | com.microsoft.edge.desktop) pref=microsoft-edge ;;
    *) pref= ;;
  esac
  dirs=".config/google-chrome .var/app/com.google.Chrome/config/google-chrome .config/google-chrome-unstable
    .config/chromium .var/app/org.chromium.Chromium/config/chromium snap/chromium/common/chromium
    .config/BraveSoftware/Brave-Origin .config/BraveSoftware/Brave-Browser .var/app/com.brave.Browser/config/BraveSoftware/Brave-Browser
    .config/microsoft-edge .var/app/com.microsoft.Edge/config/microsoft-edge"
  [ -n "$pref" ] || for dir in $dirs; do
    if [ -d "$HOME/$dir" ]; then pref=$(basename "$dir"); break; fi
  done
  BH_CLOUDROOM_PREFER_PROFILE=$pref
  export BH_CLOUDROOM_PREFER_PROFILE
fi
# One shared daemon for the user's local browser, with BH_OWNER per thread so parallel agents never act
# in each other's tab and Chrome asks to Allow once per browser run instead of once per thread.
# An explicit CDP endpoint still gets its own per-thread daemon (#1275), which exits after 2 hours idle.
if [ -n "$ROOM_THREAD_ID" ]; then
  thread_key=$(printf %s "$ROOM_THREAD_ID" | tr -c 'A-Za-z0-9_-' _ | cut -c1-64)
  [ -n "$BH_OWNER" ] || BH_OWNER=$thread_key
  export BH_OWNER
  endpoint=$BU_CDP_WS; [ -n "$endpoint" ] || endpoint=$BU_CDP_URL
  if [ -z "$BU_NAME" ] && [ -n "$endpoint" ]; then
    BU_NAME="$(printf %s "$thread_key" | cut -c1-53)-$(printf %s "$endpoint" | cksum | cut -d' ' -f1)"
    [ -n "$BH_IDLE_EXIT" ] || BH_IDLE_EXIT=7200
    export BU_NAME BH_IDLE_EXIT
  fi
fi
# Light up this thread's blue computer-use indicator in Cloudroom's sidebar without delaying or holding pipes open.
if [ -n "$ROOM_THREAD_ID" ] && [ -n "$ROOM_SERVER_URL" ]; then
  case "$browser_cmd" in
    "") ;;
    *)
      bh_endpoint=$BU_CDP_WS; [ -n "$bh_endpoint" ] || bh_endpoint=$BU_CDP_URL
      case "$bh_endpoint" in
        "" | *://127.0.0.1:* | *://127.0.0.1/* | *://127.0.0.1 | *://localhost:* | *://localhost/* | *://localhost | *://?::1?:* | *://?::1?/* | *://?::1?)
          case "$BH_CLOUDROOM_PREFER_PROFILE" in
            *Brave*) bh_app=Brave ;;
            *Chrome* | *google-chrome*) bh_app=Chrome ;;
            *Edge* | *microsoft-edge*) bh_app=Edge ;;
            *Arc*) bh_app=Arc ;;
            *Dia*) bh_app=Dia ;;
            *Comet*) bh_app=Comet ;;
            *Chromium* | *chromium*) bh_app=Chromium ;;
            *) bh_app= ;;
          esac
          bh_cli=$ROOM_CLI
          [ -x "$bh_cli" ] || bh_cli=$(command -v room-cli 2>/dev/null || true)
          [ -x "$bh_cli" ] || bh_cli="$HOME/.local/bin/room-cli"
          [ -x "$bh_cli" ] || bh_cli=/Applications/Cloudroom.app/Contents/Resources/app.asar.unpacked/node_modules/room-runtime/host-daemon/dist/room-cli
          if [ -x "$bh_cli" ]; then
            if [ -n "$bh_app" ]; then
              ("$bh_cli" computer-use browser-active --app "$bh_app" </dev/null >/dev/null 2>&1 &)
            else
              ("$bh_cli" computer-use browser-active </dev/null >/dev/null 2>&1 &)
            fi
          fi
          ;;
      esac
      ;;
  esac
fi
exec "$venv/bin/browser-harness" "$@"
`;

/** Writes the shim to `<dataDir>/bin` and returns that folder for agents' PATH. */
export async function installBrowserHarnessShim(
  dataDir: string,
): Promise<string | undefined> {
  if (process.platform === "win32")
    return installWindowsBrowserHarness(dataDir);
  const bin = join(dataDir, "bin");
  const file = join(bin, "browser-harness");
  await mkdir(bin, { recursive: true });
  if ((await readFile(file, "utf8").catch(() => "")) === SHIM) {
    await chmod(file, 0o755);
    return bin;
  }
  // Renamed into place, so a running or concurrent reader never sees a cut-short shim.
  const temp = `${file}.${process.pid}.tmp`;
  try {
    await writeFile(temp, SHIM);
    await chmod(temp, 0o755);
    await rename(temp, file);
  } catch {
    // A folder that takes no new files: write in place, as before.
    await rm(temp, { force: true }).catch(() => undefined);
    await writeFile(file, SHIM);
    await chmod(file, 0o755);
  }
  return bin;
}

// Runs before each runtime shell env refresh, so a shim write that failed at daemon start, or a shim
// deleted later, is repaired on the next thread start instead of at the next daemon restart (#1087).
// One repair at a time. Only the first run (daemon start) waits for it, as before; later runs wait at
// most waitMs while the folder is unknown, so a stuck repair never holds a thread start. Once the
// folder is on PATH it stays there: a later failure is logged and changes nothing else.
export function createBrowserHarnessShimInstaller(
  dataDir: string,
  onError: (error: unknown) => void,
  waitMs = 1000,
): () => Promise<string | undefined> {
  let bin: string | undefined;
  let repair: Promise<void> | undefined;
  let started = false;
  return async () => {
    repair ??= installBrowserHarnessShim(dataDir)
      .then((dir) => {
        bin = dir ?? bin;
      }, onError)
      .finally(() => {
        repair = undefined;
      });
    if (!started) {
      started = true;
      await repair;
    } else if (bin === undefined) {
      await Promise.race([repair, sleep(waitMs, undefined, { ref: false })]);
    }
    return bin;
  };
}
