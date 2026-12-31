import { chmod, readFile, rename, rm, writeFile } from "node:fs/promises";

export const BROWSER_HARNESS_VERSION = "0.1.16";
export const UV_VERSION = "0.13.4";
export const NON_BROWSER_COMMANDS = [
  "skill", "--help", "-h", "--version", "-V", "--reload", "--doctor", "doctor",
  "stop", "auth", "telemetry", "recordings", "video", "--update", "feedback", "mac-approve",
] as const;

type Pair = readonly [oldText: string, newText: string];
type Patch = { file: string; marker?: string; grepGuard?: string; extraGuard?: string; pairs: readonly Pair[] };
export type CloudroomHintEntry = readonly [markers: readonly string[], hint: string];

export const REMOTE_DEBUGGING_HINT =
  "The browser is running without remote debugging. Run 'room-cli computer-use setup --browser' to show the one-click setup card (or ask the user to tick 'Allow remote debugging for this browser instance' on their browser's inspect/#remote-debugging page), then retry.";
const OLD_REMOTE_DEBUGGING_HINT =
  "Chrome is running without remote debugging. Ask the user to open chrome://inspect/#remote-debugging in Chrome and tick 'Allow remote debugging for this browser instance', then retry.";

const SELECT_OPTION_ANCHOR = '_CREDENTIAL_HEADERS = {"authorization", "cookie", "proxy-authorization"}';

// Shared 0.1.16 patches applied on macOS, Linux, and Windows: focus emulation (#1962),
// press_key, JS dialog timeout (#1233), <select> timeout (#3763), click_at_xy curve, and select_option (#3763).
const SHARED_PATCHES: readonly Patch[] = [
  {
    file: "daemon.py",
    marker: "Cloudroom (focus emulation)",
    pairs: [
      [
        '            *(send(f"{d}.enable") for d in ("Page", "DOM", "Runtime", "Network")),',
        String.raw`            # Cloudroom (focus emulation): keep hidden tabs painting and taking input without raising the window.
            # Omit Runtime.enable: nothing listens to Runtime.* events, Runtime.evaluate works without it, and enabling it leaks to bot detectors.
            *(send(f"{d}.enable") for d in ("Page", "DOM", "Network")),
            send("Emulation.setFocusEmulationEnabled", {"enabled": True}),`,
      ],
      [
        '                await _silent(asyncio.wait_for(self.cdp.send_raw(f"Network.{verb}", session_id=sid), timeout=2))',
        String.raw`                await _silent(asyncio.wait_for(self.cdp.send_raw(f"Network.{verb}", session_id=sid), timeout=2))
                await _silent(asyncio.wait_for(self.cdp.send_raw("Emulation.setFocusEmulationEnabled", {"enabled": verb == "enable"}, session_id=sid), timeout=2))`,
      ],
    ],
  },
  {
    file: "helpers.py",
    grepGuard: 'type="char", text=text',
    pairs: [
      ['**({} if printable_char or not text else {"text": text})', '**({"text": text} if text else {})'],
      ['    if printable_char:\n        cdp("Input.dispatchKeyEvent", type="char", text=text, **{k: v for k, v in base.items() if k != "text"})\n', ""],
    ],
  },
  {
    file: "helpers.py",
    marker: "Cloudroom (#1233)",
    pairs: [[
      String.raw`    return _send(
        {"method": method, "params": params, "session_id": session_id},
        response_timeout=_response_timeout,
    ).get("result", {})
`,
      String.raw`    try:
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
`,
    ]],
  },
  {
    file: "helpers.py",
    marker: "Cloudroom (#3763 timeout)",
    pairs: [[
      '(accept=False stays)") from None\n        raise\n',
      String.raw`(accept=False stays)") from None
        # Cloudroom (#3763 timeout): a hint, not a check: a page call would outlive this timeout in the daemon and could
        # take the one-time tab-closed warning meant for the next command.
        if method == "Input.dispatchMouseEvent":
            raise _IPCResponseTimeout(f"{e}. If a native <select> menu is open on this tab, it can hold mouse input: choose with select_option(selector, value) instead of clicking it, and if clicks keep timing out, ask the user to close that menu") from None
        raise
`,
    ]],
  },
  {
    file: "helpers.py",
    marker: "Cloudroom (click approach)",
    pairs: [[
      '    cdp("Input.dispatchMouseEvent", type="mousePressed", x=x, y=y, button=button, clickCount=clicks)\n    cdp("Input.dispatchMouseEvent", type="mouseReleased", x=x, y=y, button=button, clickCount=clicks)',
      String.raw`    # Cloudroom (click approach): short curved mouseMoved trail + brief press dwell so clicks aren't zero-motion.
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
    cdp("Input.dispatchMouseEvent", type="mouseReleased", x=x, y=y, button=button, clickCount=clicks)`,
    ]],
  },
  {
    file: "helpers.py",
    marker: "def select_option(",
    pairs: [[
      SELECT_OPTION_ANCHOR,
      String.raw`def select_option(target, value):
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


` + SELECT_OPTION_ANCHOR,
    ]],
  },
];

const MAC_RUN_HINT_PAIR: Pair = [
  '                return ". " + hint',
  String.raw`                if os.environ.get("ROOM_CLOUD_MAC_RUN") == "1":
                    hint = hint.replace("room-cli computer-use setup --browser", "room-cli mac computer-use setup --browser")
                return ". " + hint`,
];

// #1115: attach a fixed Cloudroom hint when a daemon startup failure matches a known cause.
function adminHintsPatches(
  entries: readonly CloudroomHintEntry[],
  upgradeOldRemoteHint: boolean,
): readonly Patch[] {
  const rows = entries
    .map(([markers, hint]) => `    ((${markers.map((m) => `b${JSON.stringify(m)}`).join(", ")}${markers.length === 1 ? "," : ""}), ${JSON.stringify(hint)}),`)
    .join("\n");
  const hintsCode = String.raw`# Cloudroom (#1115): fixed hints for known daemon failures. Log text is never shown.
_CLOUDROOM_HINTS = (
${rows}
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
    return ""`;
  return [
    {
      file: "admin.py",
      marker: "_CLOUDROOM_HINTS",
      pairs: [
        ["def ensure_daemon(wait=None, name=None, env=None):\n", `${hintsCode}\n\ndef ensure_daemon(wait=None, name=None, env=None):\n`],
        ["\n                p = subprocess.Popen(\n", "\n                cloudroom_log = _cloudroom_log_state(name)\n                p = subprocess.Popen(\n"],
        ['\n        raise RuntimeError(msg or f"daemon {name or NAME} didn\'t come up -- check {ipc.log_path(name or NAME)}")\n', '\n        raise RuntimeError((msg or f"daemon {name or NAME} didn\'t come up -- check {ipc.log_path(name or NAME)}") + _cloudroom_hint(name, locals().get("cloudroom_log")))\n'],
        ['\n    raise RuntimeError(f"daemon {name or NAME} didn\'t come up -- check {ipc.log_path(name or NAME)}")\n', '\n    raise RuntimeError(f"daemon {name or NAME} didn\'t come up -- check {ipc.log_path(name or NAME)}" + _cloudroom_hint(name, locals().get("cloudroom_log")))\n'],
      ],
    },
    {
      file: "admin.py",
      marker: "ROOM_CLOUD_MAC_RUN",
      extraGuard: `grep -qsF '_CLOUDROOM_HINTS' "$admin"`,
      pairs: [
        ...(upgradeOldRemoteHint
          ? [[`    ((b"chrome://inspect/#remote-debugging",), ${JSON.stringify(OLD_REMOTE_DEBUGGING_HINT)}),`, `    ((b"chrome://inspect/#remote-debugging",), ${JSON.stringify(REMOTE_DEBUGGING_HINT)}),`] as const]
          : []),
        MAC_RUN_HINT_PAIR,
      ],
    },
  ];
}

const pyPairs = (pairs: readonly Pair[]) =>
  `[${pairs.map(([a, b]) => `(${JSON.stringify(a)}, ${JSON.stringify(b)})`).join(", ")}]`;
const shQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

function renderPosixBlock(fileVar: string, patch: Patch): string {
  const check = patch.grepGuard !== undefined
    ? `grep -qsF ${shQuote(patch.grepGuard)} "$${fileVar}"`
    : `! grep -qsF ${shQuote(patch.marker ?? "")} "$${fileVar}"`;
  const extra = patch.extraGuard ? ` && ${patch.extraGuard}` : "";
  return `if [ -f "$${fileVar}" ]${extra} && ${check}; then
  "$venv/bin/python" -I - "$${fileVar}" <<'PY' 2>/dev/null || true
import os, sys
path = sys.argv[1]
src = open(path, encoding="utf-8").read()
pairs = ${pyPairs(patch.pairs)}
if all(src.count(a) == 1 for a, _ in pairs):
    for a, b in pairs: src = src.replace(a, b, 1)
    tmp = f"{path}.tmp{os.getpid()}"
    open(tmp, "w", encoding="utf-8").write(src)
    os.replace(tmp, path)
PY
fi`;
}

/** Renders the shared POSIX shell Python-patch blocks for `file` (`daemon.py`, `helpers.py`, or `admin.py`). */
export function renderPosixSharedPatches(
  fileVar: string,
  file: "daemon.py" | "helpers.py" | "admin.py",
  hints?: readonly CloudroomHintEntry[],
): string {
  const list = file === "admin.py" ? adminHintsPatches(hints ?? [], false) : SHARED_PATCHES.filter((p) => p.file === file);
  return list.map((patch) => renderPosixBlock(fileVar, patch)).join("\n");
}

/** Renders all shared Windows `swap(...)` statements for `daemon.py`, `helpers.py`, and `admin.py`. */
export function renderWindowsSharedPatches(
  file: "daemon.py" | "helpers.py" | "admin.py",
  targetExpr: string,
  hints?: readonly CloudroomHintEntry[],
): string {
  const list = file === "admin.py" ? adminHintsPatches(hints ?? [], true) : SHARED_PATCHES.filter((p) => p.file === file);
  return list
    .map((p) => `    swap(${targetExpr}, ${pyPairs(p.pairs)}${p.marker ? `, ${JSON.stringify(p.marker)}` : ""})`)
    .join("\n");
}

/** Writes `content` to `file` atomically via temp file + rename, falling back to an in-place write. */
export async function writeFileAtomically(file: string, content: string, mode?: number): Promise<void> {
  if ((await readFile(file, "utf8").catch(() => "")) === content) {
    if (mode !== undefined) await chmod(file, mode);
    return;
  }
  const temp = `${file}.${process.pid}.tmp`;
  try {
    await writeFile(temp, content);
    if (mode !== undefined) await chmod(temp, mode);
    await rename(temp, file);
  } catch {
    await rm(temp, { force: true }).catch(() => undefined);
    await writeFile(file, content);
    if (mode !== undefined) await chmod(file, mode);
  }
}
