#!/usr/bin/env python3
"""Workflow scan readers: one hidden cloud child of the lead per slice. Hidden children never wake their parent;
the sidebar shows them as one progress grid under the lead,
and each spawn and wait saves progress for the scan's progress card (room-cli loop scan-progress).

  readers.py spawn DIR PROVIDER MODEL  -> starts a reader per DIR/slices/slice-NN.txt, saving DIR/readers.json after each;
                                          run it again after a failure to start only the missing readers. When Cloud
                                          threads land on the user's own VPS, it starts only the first WAVE: wait starts
                                          the rest
  readers.py wait DIR [--max 540]      -> blocks until every reader is done or --max seconds pass; restarts a failed,
                                          archived or never-started (pending 5 minutes) reader once; prints "done" (and
                                          writes DIR/lines.txt, without chat IDs that are not in a reader's slice) or
                                          "running: N/M read, F failed, P not started yet"; a failed room-cli read is retried until --max, then it exits with the error.
                                          At "done", it names readers that could not run and why (a failed retry spawn, or Cloud's error or wait notice)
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
ID = re.compile(r"(?<![A-Za-z0-9-])([a-z]-[0-9a-f]{8})(?![A-Za-z0-9])(?:, *| +)?")  # a chat ID as extract.py writes it, plus the separator after it
LEAD = re.compile(r"[\s#|*_`>\[(\d.)+-]*")  # markup before a chat line's own ID: headings, tables, lists, bold, code
NOT_READ = re.compile(r"^[\s`*>-]*(error \| .*?)[\s`*]*$", re.I | re.M)  # the Cyber reader's clone-error row, on any line, fenced or not (#2710)
CYBER_ROW = re.compile(r"^[\s`*>-]*(critical|high|medium|none) \| ", re.I | re.M)  # a Cyber reader's report row (cyber-scan/reader.md)
PENDING = 300  # seconds a reader may wait to start; past it, it is restarted once, then failed (#2515)
WAVE = 3  # readers started at once on the user's own VPS: 31 at once took one offline before its busy check saw them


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


def report(d, state, stage):
    if not os.environ.get("ROOM_THREAD_ID"):
        return
    try:
        progress = json.load(open(os.path.join(d, "slices", "progress.json")))
    except (OSError, ValueError):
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


def start(d, state, n):
    prompt = open(prompt_file(state), encoding="utf-8").read() + open(os.path.join(d, "slices", f"slice-{n}.txt"), encoding="utf-8").read()
    prompt = prompt.replace("\0", " ")  # a chat's NUL byte would stop the launch: process arguments can't hold one (#2569)
    prompt_args = ["--prompt", prompt]
    if WIN:  # too long for ROOM_CLI_ARGV (32K); room-cli reads the file back as UTF-8
        prompt_args = ["--prompt-file", os.path.join(d, "slices", f"prompt-{n}.txt")]
        with open(prompt_args[1], "wb") as f:
            f.write(prompt.encode())
    parent = ["--parent-self"] if os.environ.get("ROOM_THREAD_ID") else []
    tries = state["readers"].get(n, {}).get("tries", 0) + 1
    request = f"scan-{hashlib.sha1(os.path.abspath(d).encode()).hexdigest()[:12]}-{n}-{tries}"
    thread = room("thread", "spawn", *parent, "--request-id", request, "--visibility", "hidden", "--project", PROJECT, "--machine", "cloud", "--provider", state["provider"],
                  "--model", state["model"], "--reasoning-level", state.get("reasoning") or "low", "--title", f"{state.get('title') or 'Workflow scan'} · reader {n}", *prompt_args)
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


def spawn(d, provider, model):
    started = os.path.exists(os.path.join(d, "readers.json"))
    state = load(d) if started else {"provider": provider, "model": model, "readers": {}, "all": [],
                                     "prompt": os.environ.get("SCAN_READER_PROMPT"), "title": os.environ.get("SCAN_TITLE"),
                                     "reasoning": os.environ.get("SCAN_READER_REASONING"), "wave": on_vps()}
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
    kept, invented = [], set()
    for line in output.split("\n"):
        found = list(ID.finditer(line))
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
            kept.append(ID.sub(lambda m: m[0] if m[1] in ids else "", line).rstrip(", "))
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


def refusals(state, end):
    """At "done": why each reader that read nothing could not run (a failed retry spawn, or Cloud's error/wait notice
    while `thread show` still says error or pending). At most 5 s a reader and 15 s in all, never past --max."""
    found, stop = {}, min(end, time.time() + 15)
    for n, r in state["readers"].items():
        if r["output"]:
            continue
        if r.get("refused"):
            found[n] = r["refused"]
            continue
        if (r.get("last") or "").strip():
            continue
        budget = min(5, stop - time.time())
        if budget <= 0:
            continue
        try:
            got = json.loads(cli("thread", "show", r["id"], "--no-pr", "--json", check=True, timeout=budget).stdout)
            cloud = got.get("cloud") or {}
            why = next((s.strip() for s in (cloud.get("error"), cloud.get("waiting"), got.get("lastError")) if isinstance(s, str) and s.strip()), "")
            if not why and cloud.get("reconnecting"):
                why = "Cloudroom can't reach this thread's cloud"
            if (got.get("thread") or {}).get("status") in ("error", "pending") and why:
                found[n] = why.splitlines()[0].strip()
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired, ValueError, AttributeError):
            pass
    return found


def answer_reason(answer):
    """Failed answers can echo private chats. Keep only known notices or a fixed description (#3982)."""
    text = (answer or "").strip()
    if not text or text.lower() in ("error | - | could not clone the repo | -", "error | clone failed: repo not found"):
        return text
    # Core's plan-limit notice and Claude/Codex's own wording (thread-view/messages.ts).
    if re.match(r"You['’]ve (?:hit|reached) your (?:\S+ ){0,4}limit\b|\w+['’]s plan limit \(not Cloudroom['’]s\)|usage limit\b", text, re.I):
        # a clock time and an optional zone name only (local zones like America/Los_Angeles too), never free text
        reset = re.search(r"\b(?:resets(?: at)?|resumes at) ([0-9]{1,2}(?::[0-9]{2}(?: ?[ap]m)?| ?[ap]m))\b(?: \(([A-Za-z]+(?:/[A-Za-z_+-]+)*)\)| (UTC)\b)?", text, re.I)
        zone = reset and (reset[2] or reset[3])
        return "reader reported a usage limit" + (f" (resets {reset[1]}" + (f" {zone}" if zone else "") + ")" if reset else "")
    if NOT_READ.match(answer):
        return "reader reported an error"
    return "answer contained no scan lines"


def not_checked(r, refused):
    last = answer_reason(r.get("last"))
    if r.get("first"):  # the retry spawned, so last and Cloud's notice both refer to the retry
        if r.get("stuck"):
            return f"{r['first']}; retry never started" + (f": {refused}" if refused else "")
        last, refused = r["first"], last or refused or "no output"
    if last and refused and last != refused:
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
        for n, r in list(state["readers"].items()):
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
                if r["output"]:
                    r.pop("first", None)
                continue
            last = error[1] if error else output.splitlines()[-1].strip() if output else ""
            if r["tries"] < 2:
                cli("thread", "archive", r["id"])
                try:
                    status[state["readers"][n]["id"]] = start(d, state, n) or "pending"  # the replacement counts as not started (#2675)
                    if last:  # keep it separate from "last": refusals() still needs to check the replacement (#3982)
                        state["readers"][n]["first"] = answer_reason(last)
                    continue
                except (subprocess.CalledProcessError, ValueError, OSError) as e:  # Cloud unreachable, start refused or prompt gone; never print e: it holds the prompt (#2376)
                    r["refused"] = cli_error(e)
            # the last try: an answer with no line (a usage limit message) is a failed reader (#2515)
            r["output"], r["stuck"], r["last"] = "", stuck, last
        save(d, state)
        done, queued = sum("output" in r for r in state["readers"].values()), len(missing(d, state))
        finished = done == len(state["readers"]) and not queued
        if not errors:  # its own retries would add ~50 s to a stalled pass
            report(d, state, "patterns" if finished else "reading")
        if finished:
            refused = refusals(state, end)
            with open(os.path.join(d, "lines.txt"), "w", encoding="utf-8") as f:  # other scans list a failed reader's repo, never as clean
                f.write("\n\n".join(heading(d, state, n) + (r["output"] or "not checked: " + not_checked(r, refused.get(n)))
                                    for n, r in state["readers"].items() if r["output"] or state.get("title")))
            failed = [n for n, r in state["readers"].items() if not r["output"]]
            stuck = [n for n, r in state["readers"].items() if r.get("stuck") and not r.get("first")]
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
