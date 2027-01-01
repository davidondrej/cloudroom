#!/usr/bin/env python3
"""Workflow scan readers: one hidden cloud child of the lead per slice. Hidden children never wake their parent;
the sidebar shows them as one progress grid under the lead,
and each spawn and wait saves progress for the scan's progress card (room-cli loop scan-progress).

  readers.py spawn DIR PROVIDER MODEL  -> starts a reader per DIR/slices/slice-NN.txt, saving DIR/readers.json after each;
                                          run it again after a failure to start only the missing readers. When Cloud
                                          threads land on the user's own VPS, it starts only the first WAVE: wait starts
                                          the rest
  readers.py wait DIR [--max 540]      -> blocks until every reader is done or --max seconds pass; restarts a failed,
                                          archived or never-started (pending 5 minutes) reader once, unless a retry
                                          can't change why it failed (DENIED); prints "done" (and
                                          writes DIR/lines.txt, without chat IDs that are not in a reader's slice) or
                                          "running: N/M read, F failed, P not started yet"; a failed room-cli read is retried until --max, then it exits with the error.
                                          At "done", it names readers that could not run and why (a failed retry spawn, Cloud's error or wait notice,
                                          or the error an idle reader's turn failed on)
  readers.py archive DIR               -> archives every reader thread

Other scans reuse it (the Cyber scan): SCAN_READER_PROMPT, SCAN_TITLE and SCAN_READER_REASONING, set on spawn, replace
this folder's reader.md, "Workflow scan" and "low". They are saved in readers.json, so wait restarts readers the same way.
"""
import collections, glob, hashlib, json, os, re, shutil, subprocess, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
PROJECT = os.environ.get("ROOM_PROJECT_ID") or "proj_personal"
WIN = sys.platform == "win32"
CMD = os.environ.get("ROOM_CLI_CMD") or ""  # the app's own room-cli.cmd: it starts even when room-cli is not on PATH (#2810)
CLI = ((CMD if os.path.isfile(CMD) else shutil.which("room-cli")) if WIN else None) or "room-cli"
# A chat ID as extract.py writes it, or one a reader shortened, lengthened or uppercased (4-12 hex with a digit), plus the
# separator after it. drop_invented checks the odd ones only where chat IDs go, so names like A-1234 stay (#5536).
ID = re.compile(r"(?<![A-Za-z0-9-])([a-z]-[0-9a-f]{8}|(?=[A-Za-z]-[0-9A-Fa-f]*\d)[A-Za-z]-[0-9A-Fa-f]{4,12})(?![A-Za-z0-9])(?:, *| +)?")
EXACT = re.compile(r"[a-z]-[0-9a-f]{8}")
ONLY_IDS = re.compile(r"[\s,;`*]*(?:[A-Za-z]-[0-9A-Za-z]+[\s,;`*]*)+")  # a stretch of text that holds nothing but chat IDs
LEAD = re.compile(r"[\s#|*_`>\[(\d.)+-]*")  # markup before a chat line's own ID: headings, tables, lists, bold, code
NOT_READ = re.compile(r"^[\s`*>-]*(error \| .*?)[\s`*]*$", re.I | re.M)  # the Cyber reader's clone-error row, on any line, fenced or not (#2710)
CYBER_ROW = re.compile(r"^[\s`*>-]*(critical|high|medium|none) \| ", re.I | re.M)  # a Cyber reader's report row (cyber-scan/reader.md)
# A refusal a retry can't change, read from a failed turn's or Cloud's error, never from an answer (#5181): Uncensored's
# plan or notice gate, or a model the account can't use. Other 403s, like Cloudflare's challenge, can pass.
DENIED = re.compile(r"""\bUncensored requires\b|Confirm the one-time Uncensored notice|issue with the selected model|no longer offers the selected model|doesn't know the selected model|refused model |model is not supported when using Codex with a ChatGPT account|login can't use this model|\b(?:model_not_found|modelNotFound|invalid_model|model_rejected)\b|\bthe model ["'`]?[\w./:@-]+["'`]? (?:does not exist|is not (?:available|offered))|\bmodel ["'`][\w./:@-]+["'`] (?:does not exist|(?:was )?not found|is not (?:available|offered))|\bmodels/[\w./:@-]+ (?:is )?not found|\bmodel is unavailable on Cloud""", re.I)
PENDING = 300  # seconds a reader may wait to start; past it, it is restarted once, then failed (#2515)
WAVE = 3  # readers started at once on the user's own VPS: 31 at once took one offline before its busy check saw them
OWN_CORE = "cloudroom_own_core"  # the app's code for --secrets on the user's own Core server (cloudroom/messaging.ts create)


def cli(*args, check=False, timeout=None):
    # Windows: subprocess can't start room-cli.cmd by bare name, and cmd.exe would re-parse its arguments
    # (cutting a prompt at its first newline). room-cli reads them from ROOM_CLI_ARGV instead, like room-cli.ps1 passes them.
    env = {**os.environ, "ROOM_CLI_ARGV": json.dumps(args)} if WIN else None
    return subprocess.run([CLI] if WIN else [CLI, *args], env=env, check=check, capture_output=True, encoding="utf-8", errors="replace",
                          timeout=timeout)


def room(*args):
    return json.loads(cli(*args, "--json", check=True).stdout)


def read(errors, *args):
    """wait()'s room-cli reads. A failed one (a timeout, a busy app) returns None and adds to errors: the next pass tries
    again, and it never counts as a failed reader, so it never restarts or archives one (#2157)."""
    try:
        return room(*args)
    except (subprocess.CalledProcessError, ValueError) as e:
        errors.append(((getattr(e, "stderr", None) or "").strip() or str(e)).splitlines()[-1])


def load(d):
    return json.load(open(os.path.join(d, "readers.json")))


def save(d, state):
    path = os.path.join(d, "readers.json")
    with open(path + ".tmp", "w") as f:
        json.dump(state, f, indent=1)
    os.replace(path + ".tmp", path)


def on_vps():
    """Whether new Cloud threads land on the user's own VPS (ADR 0319). Unknown counts as no, as before waves."""
    try:
        vps = room("cloud", "status").get("vps") or {}
    except (subprocess.CalledProcessError, ValueError, AttributeError):
        return False
    return bool(vps.get("connected") and vps.get("useForCloud"))


def missing(d, state):
    """Slices with no reader yet: on a VPS, the ones wait has not started yet."""
    names = [os.path.basename(p)[6:-4] for p in sorted(glob.glob(os.path.join(d, "slices", "slice-*.txt")))]
    return [n for n in names if n not in state["readers"]]


def starting(state, status):
    """Whether a reader of the last wave is still starting. Once none is, the VPS's busy check sees their load, and it
    sends the next wave to Cloud when the VPS is full. A reader stuck past PENDING never holds the rest back."""
    return any(status.get(r["id"]) in ("pending", "starting") and time.time() - r.get("at", 0) < PENDING
               for r in state["readers"].values() if "output" not in r)


def cli_error(e):
    """One-line reason from a failed room-cli call; never reads e.cmd, which holds the chat-containing prompt (#2376)."""
    if isinstance(e, subprocess.CalledProcessError):
        lines = [line.strip() for line in (e.stderr or "").splitlines() if line.strip()]
        errors = [line[7:].strip() for line in lines if line.startswith("Error: ") and line[7:].strip()]
        fallback = [line for line in lines if line != "Error:"]
        return errors[-1] if errors else (fallback[-1] if fallback else f"room-cli exited with status {e.returncode}")
    if isinstance(e, OSError):  # a reader prompt or slice that is gone (#3494); its path, never its text
        return f"{e.strerror or 'could not open'}: {e.filename}" if e.filename else str(e)
    return "room-cli returned unreadable output"


def start_all(d, state, names, status=None):
    for n in names:
        try:
            got = start(d, state, n)
        except (subprocess.CalledProcessError, ValueError, OSError) as e:  # never print e: it holds the spawn command and its chat-containing prompt (#2376)
            why = cli_error(e)
            fix = "Cloud readers need Cloudroom sign-in: ask the user to sign in, then run" if "sign in" in why.lower() and "cloudroom" in why.lower() else "Run"
            sys.exit(f"Reader {n} could not start: {why}\n{len(state['readers'])} reader threads created. {fix} the same command again: it starts only the missing readers.")
        if status is not None:
            status[state["readers"][n]["id"]] = got or "pending"
        save(d, state)


def slice_progress(d):
    try:
        with open(os.path.join(d, "slices", "progress.json")) as f:
            progress = json.load(f)
        return progress if isinstance(progress, dict) else {}
    except (OSError, ValueError):
        return {}


def report(d, state, stage):
    if not os.environ.get("ROOM_THREAD_ID"):
        return
    progress = slice_progress(d)
    if not progress:
        return
    finished = [n for n, r in state["readers"].items() if r.get("output")]  # a failed reader read nothing (#2515)
    read = [0] * len(progress["days"])
    for n in finished:
        for day, count in progress["slices"].get(n, {}).items():
            read[int(day)] += count
    data = {"stage": stage, "chats": progress["chats"], "days": progress["days"], "read": read,
            "readers": len(state["readers"]) + len(missing(d, state)), "readersDone": len(finished), "secrets": progress["secrets"]}
    cli("loop", "scan-progress", "--data=" + json.dumps(data))


def prompt_file(state):
    """The reader prompt spawn saved: a scan's own (SCAN_READER_PROMPT) or this folder's reader.md. The app stages skills
    in a folder that moves across its restarts and updates: a saved path gone since is the same skill's file here (#3494)."""
    path = state.get("prompt") or os.path.join(HERE, "reader.md")
    here = os.path.join(os.path.dirname(HERE), os.path.basename(os.path.dirname(path)), os.path.basename(path))
    return here if not os.path.isfile(path) and os.path.isfile(here) else path


def slice_text(d, n):
    """What a reader gets of slice n. A slice an older extract.py saved is masked again, all but its chats' header lines (#2823)."""
    text = open(os.path.join(d, "slices", f"slice-{n}.txt"), encoding="utf-8").read()
    if not os.path.isfile(os.path.join(d, "index.jsonl")):  # another scan's slices (the Cyber scan) hold no chats
        return text
    if HERE not in sys.path:  # Python's safe path mode omits the script directory.
        sys.path.insert(0, HERE)
    import extract
    masks = slice_progress(d).get("masks")
    return text if masks == extract.MASKS else "".join(l if l.startswith("### ") else extract.clean(l, old=True) + "\n" * l.endswith("\n")
                                                          for l in text.splitlines(True))


def start(d, state, n):
    prompt = open(prompt_file(state), encoding="utf-8").read() + slice_text(d, n)
    prompt = prompt.replace("\0", " ")  # a chat's NUL byte would stop the launch: process arguments can't hold one (#2569)
    prompt_args = ["--prompt", prompt]
    if WIN:  # too long for ROOM_CLI_ARGV (32K); room-cli reads the file back as UTF-8
        prompt_args = ["--prompt-file", os.path.join(d, "slices", f"prompt-{n}.txt")]
        with open(prompt_args[1], "wb") as f:
            f.write(prompt.encode())
    parent = ["--parent-self"] if os.environ.get("ROOM_THREAD_ID") else []
    tries = state["readers"].get(n, {}).get("tries", 0) + 1
    request = f"scan-{hashlib.sha1(os.path.abspath(d).encode()).hexdigest()[:12]}-{n}-{tries}"
    args = ["thread", "spawn", *parent, "--request-id", request, "--visibility", "hidden", "--project", PROJECT, "--machine", "cloud", "--provider", state["provider"],
             "--model", state["model"], "--reasoning-level", state.get("reasoning") or "low", "--title", f"{state.get('title') or 'Workflow scan'} · reader {n}", *prompt_args]
    # Readers read untrusted chats and repos: no saved API keys, .env files or user's computer; they keep the account's
    # logins (#5340). Where that can't hold, the spawn fails, never starts with every key. Only the user's own Core server
    # (one set of keys, on their own server) refuses it with OWN_CORE, before making anything: there it starts as before.
    try:
        thread = room(*args, "--secrets", "none")
    except subprocess.CalledProcessError as e:
        try:
            code = json.loads(e.stdout or "").get("code")
        except (ValueError, AttributeError):
            code = None
        if code != OWN_CORE:
            raise
        thread = room(*args)
    state["readers"][n] = {"id": thread["id"], "tries": tries, "at": time.time()}
    state["all"].append(thread["id"])
    return thread.get("status")


def max_readers():
    """The scan's reader cap that the app saved on its thread (Free plans, #2645); None when uncapped or unknown."""
    if not os.environ.get("ROOM_THREAD_ID"):
        return None
    try:
        return json.loads(cli("loop", "scan-progress", "--data={}", "--json", check=True, timeout=60).stdout).get("maxReaders")
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired, ValueError, AttributeError):
        return None


def verify_cloud_reader(provider):
    """Fail fast before spawning Cloud readers when the chosen agent has no Cloud login, or the account can't use
    Uncensored: each refused reader would still spend a Cloud thread (#5181). Never silently switch plans."""
    sub = {"claude-code": "claude", "codex": "codex", "uncensored": "uncensored"}.get(provider)
    if not sub:
        return
    try:
        got = room("cloud", sub, "status")
        state = got.get("state")
    except (subprocess.CalledProcessError, ValueError, AttributeError):
        got, state = {}, None
    if sub == "uncensored":
        if state == "ready":
            return
        why = got.get("message") or "Could not verify Uncensored access. Retry room-cli cloud uncensored status."
        sys.exit(f"{why}\nNo new readers started. Connect Claude Code or Codex in Cloud (Settings → Agents), or retry once Uncensored is ready.")
    if state in ("missing", "expired", "error", "waiting"):
        name = "Claude Code" if provider == "claude-code" else "Codex"
        detail = "sign-in is still in progress" if state == "waiting" else "is not connected in Cloud"
        sys.exit(f"{name} {detail}. Finish connecting {name} in Settings → Agents (or use a connected Cloud provider), then run again.")


def spawn(d, provider, model):
    started = os.path.exists(os.path.join(d, "readers.json"))
    state = load(d) if started else {"provider": provider, "model": model, "readers": {}, "all": [],
                                     "prompt": os.environ.get("SCAN_READER_PROMPT"), "title": os.environ.get("SCAN_TITLE"),
                                     "reasoning": os.environ.get("SCAN_READER_REASONING"), "wave": on_vps()}
    verify_cloud_reader(state["provider"])
    paths = sorted(glob.glob(os.path.join(d, "slices", "slice-*.txt")))
    cap = max_readers()
    if cap is not None and len(paths) > cap:  # the lead skipped --max-readers: start none rather than spend Free's threads
        sys.exit(f"The Free plan allows {cap} readers here, not {len(paths)}. Run step 1 again with --max-readers {cap}, then spawn again.")
    todo = missing(d, state)
    start_all(d, state, todo[:WAVE] if state.get("wave") else todo)
    report(d, state, "reading")
    queued = len(missing(d, state))
    # a created thread can still be pending, or fail before it runs: wait says which ones ran (#2675)
    print(f"{len(state['readers'])} reader threads created" + (f"; wait starts the other {queued}, {WAVE} at a time, so the user's VPS keeps up" if queued else "")
          + "; wait shows how many read, failed or have not started yet")


def slice_ids(d, n):
    try:
        return set(re.findall(r"^### ([a-z]-[0-9a-f]{8}) ", open(os.path.join(d, "slices", f"slice-{n}.txt"), encoding="utf-8").read(), re.M))
    except (OSError, ValueError):
        return set()


def drop_invented(output, ids):
    """Removes chat IDs that are not in the reader's slice, and lines about such a chat (the IDs it starts with, after
    markup only, are all invented); changes nothing else."""
    if not ids:
        return output, 0
    kept, invented, patterns = [], set(), False
    for line in output.split("\n"):
        patterns = patterns or bool(re.match(r"\W*Patterns\b", line))  # reader.md: chat lines, then Patterns: lines
        # A chat line's ID column (before its first |), or a Patterns line's chat IDs (after its last —)
        lead = LEAD.match(line).end()
        a, b = (line.rfind("—") + 1 or len(line), len(line)) if patterns else (lead, line.find("|", lead))
        spots = [(a, b)] if a < b and ONLY_IDS.fullmatch(line, a, b) else []
        found = [m for m in ID.finditer(line) if EXACT.fullmatch(m[1]) or any(a <= m.start() < b for a, b in spots)]
        bad = {m[1] for m in found if m[1] not in ids}
        invented |= bad
        if not bad:
            kept.append(line)
            continue
        own = found[:1]  # the IDs the line starts with: a real chat among them keeps the line
        for m in found[1:]:
            if m.start() != own[-1].end():
                break
            own.append(m)
        if not (LEAD.fullmatch(line, 0, found[0].start()) and all(m[1] in bad for m in own)):
            drop = {m.start() for m in found if m[1] in bad}
            kept.append(ID.sub(lambda m: "" if m.start() in drop else m[0], line).rstrip(", "))
    return "\n".join(kept).strip(), len(invented)


def heading(d, state, n):
    """Other scans' answers name what they read (their slice's first line), so the lead knows which repo a finding is
    from. Workflow scan lines already carry chat IDs, so they get none."""
    if not state.get("title"):
        return ""
    try:
        return "### " + open(os.path.join(d, "slices", f"slice-{n}.txt"), encoding="utf-8").readline().strip() + "\n"
    except OSError:
        return f"### reader {n}\n"


def _show_reason(thread_id, budget):
    """Cloud's notice for an errored or pending thread, the status `thread show` saw ("" when unread), and whether
    the lookup confirmed Cloud's status (False on timeout, CLI error, missing status, or executionError)."""
    if budget <= 0:
        return "", "", False
    try:
        got = json.loads(cli("thread", "show", thread_id, "--no-pr", "--json", check=True, timeout=budget).stdout)
        cloud = got.get("cloud") or {}
        why = next((s.strip() for s in (cloud.get("error"), cloud.get("waiting"), got.get("lastError")) if isinstance(s, str) and s.strip()), "")
        if not why and cloud.get("reconnecting"):
            why = "Cloudroom can't reach this thread's cloud"
        status = (got.get("thread") or {}).get("status")
        status = status.strip() if isinstance(status, str) else ""
        why = why.splitlines()[0].strip() if status in ("error", "pending") and why else ""
        exec_err = got.get("executionError")
        exec_failed = bool(exec_err.strip()) if isinstance(exec_err, str) else bool(exec_err)
        confirmed = bool(status) and (bool(why) or status not in ("error", "pending") or not exec_failed)
        return why, status, confirmed
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired, ValueError, AttributeError):
        return "", "", False


def show_reason(thread_id, budget):
    """Cloud's notice for an errored or pending thread, and the status `thread show` saw ("" when unread)."""
    return _show_reason(thread_id, budget)[:2]


def refusals(state, end):
    """At "done": why each reader that read nothing could not run (a failed retry spawn or turn, or Cloud's error/wait notice
    while `thread show` still says error or pending, keeping the last confirmed notice if a later lookup fails).
    At most 5 s a reader and 15 s in all, never past --max."""
    found, stop = {}, min(end, time.time() + 15)
    for n, r in state["readers"].items():
        if r["output"]:
            r.pop("notice", None)
            continue
        if r.get("denied") or r.get("refused"):
            r.pop("notice", None)
            found[n] = r.get("denied") or r["refused"]
            continue
        if (r.get("last") or "").strip():
            r.pop("notice", None)
            continue
        why, _, confirmed = _show_reason(r["id"], min(5, stop - time.time()))
        if why:
            r["notice"] = found[n] = why
        elif confirmed:
            r.pop("notice", None)
        else:
            saved = r.get("notice")
            saved = saved.strip().splitlines()[0].strip() if isinstance(saved, str) and saved.strip() else ""
            if saved:
                found[n] = saved
    return found


_MONTH = r"(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)"
_DAY = r"(?:3[01]|[12][0-9]|0?[1-9])(?:st|nd|rd|th)?(?![A-Za-z0-9])"
_ISO_DATE = r"[0-9]{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12][0-9]|3[01])"
_DATE = rf"(?:{_MONTH} {_DAY}(?:, [0-9]{{4}})?|{_DAY} {_MONTH}(?: [0-9]{{4}})?|{_ISO_DATE})"
_CLOCK_24 = r"(?:2[0-3]|[01]?[0-9]):[0-5][0-9](?::[0-5][0-9])?"
_CLOCK = rf"(?:(?:1[0-2]|0?[1-9])(?::[0-5][0-9](?::[0-5][0-9])?)? ?[ap]m|{_CLOCK_24}(?! ?[ap]m\b))"
_NUM_OFF = r"(?:\+(?:1[0-4]|0[0-9])|-(?:1[0-2]|0[0-9])):?[0-5][0-9]"
_UTC_GMT = rf"(?:UTC|GMT)(?:{_NUM_OFF}|(?:\+(?:1[0-4]|0?[0-9])|-(?:1[0-2]|0?[0-9]))(?::[0-5][0-9])?)?"
_IANA = r"(?:Africa|America|Antarctica|Arctic|Asia|Atlantic|Australia|Brazil|Canada|Chile|Etc|Europe|Indian|Mexico|Pacific|US)/[A-Za-z0-9_+-]+(?:/[A-Za-z0-9_+-]+)?"
_TZ_ABBR = r"(?-i:EST|EDT|CST|CDT|MST|MDT|PST|PDT|CET|CEST|EET|EEST|WET|WEST|BST|IST|JST|KST|SGT|HKT|AEST|AEDT|AWST|ACST|ACDT|NZST|NZDT|HST|AKST|AKDT|AST|ADT|ET|PT|CT|MT)"
_Z_END = r"(?![A-Za-z0-9_+/-]|[:.][0-9])"
_T_END = r"(?![A-Za-z0-9+-]|[:.][0-9])"
_ZONE_ATTACH = rf"(?:{_UTC_GMT}|(?-i:Z)|{_NUM_OFF}(?! ?(?:[ap]m|UTC|GMT)\b)){_Z_END}"
RESET = re.compile(
    rf"\b(?:resets(?: at| on)?|resumes at|try again (?:at|on)) "
    rf"(?:(?P<iso_d>{_ISO_DATE})[Tt](?P<iso_t>{_CLOCK_24})(?P<iso_z>{_ZONE_ATTACH}|{_Z_END})"
    rf"|(?P<when>(?:{_DATE}(?:,? at |, | ))?{_CLOCK})(?:(?P<att>{_ZONE_ATTACH})|{_T_END})"
    rf"|(?P<day>{_DATE}){_T_END})"
    rf"(?: ?\((?P<pz>{_IANA}|{_UTC_GMT}|{_NUM_OFF}|{_TZ_ABBR})\)| (?P<sz>{_IANA}|{_UTC_GMT}|{_NUM_OFF}|(?-i:Z)){_Z_END})?",
    re.I,
)


def answer_reason(answer):
    """Failed answers can echo private chats. Keep only known notices or a fixed description (#3982)."""
    text = (answer or "").strip()
    if not text or text.lower() in ("error | - | could not clone the repo | -", "error | clone failed: repo not found"):
        return text
    norm = re.sub(r"[ \t\u00a0\u2009\u202f]+", " ", text.replace("\u2212", "-"))
    # Core's plan-limit notice and Claude/Codex's own wording (thread-view/messages.ts).
    if re.match(r"You['’]ve (?:hit|reached) your (?:\S+ ){0,4}limit\b|\w+['’]s plan limit \(not Cloudroom['’]s\)|usage limit\b", norm, re.I):
        # a structured date/clock time and an optional timezone only (local IANA zones and offsets too), never free text
        reset = RESET.search(norm)
        if not reset:
            return "reader reported a usage limit"
        when = f"{reset['iso_d']} {reset['iso_t']}" if reset["iso_d"] else (reset["when"] or reset["day"])
        zone = reset["iso_z"] or reset["att"] or reset["pz"] or reset["sz"]
        zone = "UTC" if zone == "Z" else zone
        return f"reader reported a usage limit (resets {when}" + (f" {zone}" if zone else "") + ")"
    if NOT_READ.match(answer):
        return "reader reported an error"
    return "answer contained no scan lines"


def _same_reason(a, b):
    def norm(s):
        return re.sub(r"^(?:Failed to create thread:\s*)?(?:HTTP \d+:\s*)?", "", s.strip()).rstrip(".")
    na, nb = norm(a or ""), norm(b or "")
    return bool(na) and na == nb


def not_checked(r, refused):
    last = r.get("denied") or answer_reason(r.get("last"))
    if r.get("first"):
        if r.get("stuck") and not r.get("refused"):
            if _same_reason(r["first"], refused):
                return r["first"]
            return f"{r['first']}; retry never started" + (f": {refused}" if refused else "")
        last, refused = r["first"], last or refused or "no output"
    if last and refused and not _same_reason(last, refused):
        return f"{last}; retry failed: {refused}"
    return last or refused or ("never started" if r.get("stuck") else "no output")


def wait(d, limit=540):
    state, end = load(d), time.time() + limit
    while True:
        errors = []
        threads = read(errors, "thread", "list", "--project", PROJECT, "--include-hidden")
        status = {t["id"]: t["status"] for t in threads or []}
        if threads is not None and time.time() < end and not starting(state, status):
            start_all(d, state, missing(d, state)[:WAVE], status)  # the next wave on a VPS; nothing is missing on Cloud
        show_left = 15.0
        for n, r in sorted(state["readers"].items(), key=lambda nr: status.get(nr[1]["id"]) != "idle"):
            if errors:  # a stalled app makes every read wait out its 45 s timeout: end the pass
                break
            now = status.get(r["id"], "error")
            stuck = now == "pending" and time.time() - r.setdefault("at", time.time()) > PENDING  # never started
            if "output" in r or now not in ("idle", "error") and not stuck:
                continue
            if time.time() > end and (now == "idle" or r["tries"] < 2):  # past --max: skip reads and restarts, still record a failed last try (#2675)
                continue
            got = read(errors, "thread", "output", r["id"]) if now == "idle" else {}
            if got is None:
                continue
            output = (got.get("output") or "").strip()
            error = NOT_READ.search(output)
            if " | " in output and not error:  # a clone error is a failed reader, never a read (#2710)
                r["output"], r["invented"] = drop_invented(output, slice_ids(d, n))
                r["ok"] = now == "idle" and bool(CYBER_ROW.search(output))  # it finished and reported its repo; never a clone error (#3144)
                r.pop("first_empty", None)  # its answer is final, even when every line named an invented chat
                r.pop("notice", None)
                if r["output"]:
                    r.pop("first", None)
                    r.pop("first_stuck", None)
                continue
            last = error[1] if error else output.splitlines()[-1].strip() if output else ""
            turn = got.get("error") if isinstance(got.get("error"), str) else ""  # why an idle reader's turn failed (#5181)
            turn = turn.strip().splitlines()[0].strip() if turn.strip() else ""
            if DENIED.search(turn):
                r["denied"] = turn
            elif r["tries"] < 2:
                first = answer_reason(last) if last else turn
                seen = status.get(r["id"])  # a missing ID (archived before a Stop) is no proof try 1 ran
                if not first and now != "idle":
                    at = time.time()
                    budget = min(5, show_left, end - at)
                    if budget > 0:
                        first, shown = show_reason(r["id"], budget)
                        seen = shown or seen
                        show_left = max(0.0, show_left - max(0.0, time.time() - at))
                if time.time() >= end:  # a slow output read or lookup ran out --max: the next wait reads and retries it (#3982)
                    continue
                stuck = seen == "pending"  # a resumed pending reader (absent from thread list) never started either (#3982)
                if not last and DENIED.search(first):  # Cloud can refuse a start before a turn exists.
                    r["denied"] = first
                else:
                    cli("thread", "archive", r["id"])
                    try:
                        status[state["readers"][n]["id"]] = start(d, state, n) or "pending"  # the replacement counts as not started (#2675)
                        if first:  # keep it separate from "last": refusals() still needs to check the replacement (#3982)
                            state["readers"][n]["first"] = first
                            if stuck:
                                state["readers"][n]["first_stuck"] = True
                        elif not stuck and seen in ("idle", "error"):  # try 1 ran but left no reason (#3982)
                            state["readers"][n]["first_empty"] = True
                        continue
                    except (subprocess.CalledProcessError, ValueError, OSError) as e:  # Cloud unreachable, start refused or prompt gone; never print e: it holds the prompt (#2376)
                        if first and not last:
                            r["first"] = first
                            if stuck:
                                r["first_stuck"] = True
                        r["refused"] = cli_error(e)
            # the last try: an answer with no line (a usage limit message) is a failed reader (#2515)
            if r.pop("first_empty", None) and stuck:  # only the retry never started: "no output; retry never started" (#3982)
                r["first"] = "no output"
            if turn and not last:  # refusals() finds no reason for an idle reader (#5181)
                r.setdefault("refused", turn)
            r.pop("notice", None)
            r["output"], r["stuck"], r["last"] = "", stuck, last
        save(d, state)
        done, queued = sum("output" in r for r in state["readers"].values()), len(missing(d, state))
        finished = done == len(state["readers"]) and not queued
        if not errors:  # its own retries would add ~50 s to a stalled pass
            report(d, state, "patterns" if finished else "reading")
        if finished:
            notices = [(n, r["notice"]) for n, r in state["readers"].items() if "notice" in r]
            refused = refusals(state, end)
            if [(n, r["notice"]) for n, r in state["readers"].items() if "notice" in r] != notices:
                save(d, state)
            with open(os.path.join(d, "lines.txt"), "w", encoding="utf-8") as f:  # other scans list a failed reader's repo, never as clean
                f.write("\n\n".join(heading(d, state, n) + (r["output"] or "not checked: " + not_checked(r, refused.get(n)))
                                    for n, r in state["readers"].items() if r["output"] or state.get("title")))
            failed = [n for n, r in state["readers"].items() if not r["output"]]
            stuck = [n for n, r in state["readers"].items() if r.get("stuck") and (not r.get("first") or r.get("first_stuck"))]
            invented = [f"{n} ({r['invented']})" for n, r in state["readers"].items() if r.get("invented")]
            print("done" + (f", no output from readers {', '.join(failed)}" if failed else "")
                  + (f", never started: {', '.join(stuck)}" if stuck else "")
                  + (f", dropped invented chat IDs from readers {', '.join(invented)}" if invented else ""))
            answers = collections.Counter(s for s in ((r.get("last") or "").strip() for r in state["readers"].values()) if s)
            common = next((s for s, count in answers.items() if count * 2 > len(state["readers"])), None)
            if common:  # only a majority tells the Workflow lead to stop
                print(f"{answers[common]} of {len(state['readers'])} readers answered only: {answer_reason(common)}")
            for n in failed:
                r = state["readers"][n]
                last = (r.get("last") or "").strip()
                if common and last == common and r.get("first") in (None, answer_reason(common)):
                    continue
                if r.get("first") or last:
                    refused[n] = not_checked(r, refused.get(n))
            for why in dict.fromkeys(refused.values()):
                print(f"Readers {', '.join(n for n in refused if refused[n] == why)} could not run: {why}")
            return
        if time.time() + 20 > end:  # the next pass would start past --max
            readers = state["readers"].values()  # a reader that failed before starting counts as failed, never as read (#2675)
            ok, pending = sum(bool(r.get("output")) for r in readers), sum("output" not in r and status.get(r["id"]) == "pending" for r in readers)
            running = (f"running: {ok}/{len(readers) + queued} read, {done - ok} failed" + (f", {pending} not started yet" if threads is not None else "")
                       + (f", {queued} waiting for the VPS" if queued else ""))
            if errors:
                sys.exit(f"{running}. room-cli could not read the readers ({errors[-1]}). They keep working: run wait again.")
            return print(running)
        time.sleep(20)


def archive(d):
    for thread_id in load(d)["all"]:
        cli("thread", "archive", thread_id)


if __name__ == "__main__":
    cmd, d, rest = sys.argv[1], sys.argv[2], sys.argv[3:]
    if cmd == "spawn":
        spawn(d, *rest)
    elif cmd == "wait":
        wait(d, int(rest[1]) if rest[:1] == ["--max"] else 540)
    else:
        archive(d)
