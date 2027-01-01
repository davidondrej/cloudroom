#!/usr/bin/env python3
"""Workflow scan extractor (docs/scopes/workflow-scan.md). Runs on the user's computer, standard library only.

Reads local agent chats (Claude Code, Codex, Pi, OpenCode, Hermes), keeps only the user's own messages
(trimmed, secrets masked), flags automated chats, and writes small text files for cloud readers.

  extract.py index OUT [--days 90]                      -> OUT/index.jsonl, OUT/stats.json
  extract.py slices OUT [--max-readers N] [--chars 900] -> OUT/slices/slice-NN.txt (~100 KB each; with N, the newest chats that fit)
  extract.py groups OUT [--top 12] [--per 15] [--chars 2500] -> OUT/groups/group-NN.txt + OUT/groups/overview.txt
  extract.py sessions OUT --ids c-1a2b3c4d,x-... [--chars 6000]  -> prints those chats
  extract.py reduce OUT [--top 25]                       -> counts the tags in OUT/reports/*.txt, prints a compact digest
  extract.py cleanup OUT                                 -> deletes OUT, only a folder `index` made, with no symlinks
"""
import glob, hashlib, io, itertools, json, locale, os, re, shutil, sys, time
from collections import Counter, defaultdict

H = os.path.expanduser("~")
MARKER = ".cloudroom-scan"
# A PEM header or footer may wrap onto the next line ("-----BEGIN RSA\nPRIVATE KEY-----").
SECRET = re.compile(r"-----BEGIN\s[A-Z\s]*PRIVATE\s+KEY-----.*?-----END\s[A-Z\s]*PRIVATE\s+KEY-----"
                    r"|(sk-[A-Za-z0-9_\-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}"
                    r"|xox[abpr]-[A-Za-z0-9\-]{10,}|eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}|\b[A-Za-z0-9_\-]{40,}\b)"
                    r"|AIza[0-9A-Za-z_\-]{35}|\b[rsp]k_(?:live|test)_[0-9A-Za-z]{16,}|\bBearer\s+[A-Za-z0-9._~+/\-]{12,}=*"
                    # Known prefixes too short for the 40-character rule (#5340): DeepAPI, Tavily, GitLab, Groq, Hugging Face, Firecrawl
                    # and Telegram bot tokens (also after "bot" in their URL). Words like fc-barcelona or hf_hub_download stay readable.
                    # An ASCII boundary, not \b: Python counts Chinese or Japanese letters as word characters ("密钥是hf_...").
                    r"|(?<![A-Za-z0-9_])(?:tvly-|gl(?:pat|dt|rt|ptt|cbt)-|(?:dapi|gsk)_(?=[A-Za-z0-9_\-]{0,39}\d))[A-Za-z0-9_\-]{20,}|(?<![A-Za-z0-9_])hf_[A-Za-z0-9]{30,}"
                    r"|(?<![A-Za-z0-9_])fc-(?=[a-z0-9]{0,31}\d)[a-z0-9]{32}"
                    r"|(?<!\d)\d{5,16}:AA[A-Za-z0-9_\-]{30,}", re.S)
URL_PASSWORD = re.compile(r"(\b[a-z][a-z0-9+.\-]*://[^\s:/@]+:)[^\s@/]+(@)", re.I)
# English labels; their value may still sit on the next line ("password:\nHunter22!"), as before #2478.
SECRET_VALUE = re.compile(r"(?i)(\b[\w.\-]*(?:passw(?:or)?d|pwd|secret|token|api[_\-]?key|access[_\-]?key|auth|credential)s?[\w.\-]*[\"']?\s*[:=]\s*[\"']?)"
                          r"(?!\[masked\])[^\s\"'&,;]{6,}")
# Password labels in common languages. LINE_VALUE and SPACED_PASSWORD mask a value on the label's own line only (#2478).
PASSWORD = r"passw(?:or)?d|passwort|kennwort|(?<![a-z])pw(?![a-z])|mot de passe|contrase[ñn]a|(?:senha|has[łl]o|heslo)(?![a-z])|wachtwoord|пароль|密码|パスワード"
VALUE = r"[^\s\"'&,;，。、；]"
# A value that looks like a secret: it has a digit or a symbol inside a word.
SHAPE = rf"{VALUE}*?(?:\d|\w[^\w\s\"'&,;，。、；./\-]\w)"
# A whole word that holds a label and ends in : or =. Checking the : or = first keeps plain words fast.
# Unquoted CJK text without that shape is a sentence ("密码：修改后无法登录"), not a secret.
LINE_VALUE = re.compile(rf"(?i)((?<![\w.\-])(?=[\w.\-]*[\"']? ?[:=：])(?=[\w.\-]*?(?:{PASSWORD}|(?<![a-z])passe?(?![a-z])|pwd|secret|token|api[_\-]?key|access[_\-]?key|auth|credential))"
                        rf"[\w.\-]*[\"']? ?[:=：] ?[\"']?)(?!\[masked\])(?!(?<![\"'])(?=[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af])(?!{SHAPE})){VALUE}{{6,}}")
# A password label and a space, then a value with a digit or an inner symbol. Never a key ("pw DB2_PASS: x") or a word holding [masked].
SPACED_PASSWORD = re.compile(rf"(?i)(\b(?:{PASSWORD}) [\"']?)(?={SHAPE})(?!{VALUE}*\[masked\])"
                             rf"{VALUE}{{6,}}(?!{VALUE})(?<![:=：])(?![\"']? ?[:=：])")
# More to hide (#2823). These rules only add ranges to the text the rules above masked, so nothing those hide can show again.
# A label is a word of its own, never part of a code name or call (getAccessToken(), token.length, DB_PASSWORD).
# Counts and names match first, so "max tokens", "8k tokens", "Input tokens", "Token cost" and "secret name" are no label.
KEYS = r"secret|token|api[ _\-]?(?:key|token|schlüssel)|access[ _\-]?(?:key|token)|credential|creds?|cl[ée] (?:d['’])?api|clave (?:de )?(?:la )?api"
END = r"(?![A-Za-z0-9_\-(]|\.\w)"
LABEL = re.compile(rf"(?i)(?<![A-Za-z0-9_.\-$])(?:(?P<count>max[ _\-]?(?:[a-z]{{1,20}}[ _\-])?tokens?|(?:number|count) of tokens|(?:input|output|prompt|completion|total|cached) tokens?"
                   rf"|tokens? ?(?:count|limit|usage|budget|cost)|tokens ?(?:[:=] ?\d|used|per)|(?:{PASSWORD}|{KEYS})s? ?names?|\d[\d.,]{{0,15}}[kmb]? ?tokens)"
                   rf"|(?P<pw>(?:{PASSWORD}|(?:pass|seed|recovery) ?phrase|passcode|pwd)s?){END}|(?P<key>(?:{KEYS})s?|密钥){END}|(?P<weak>keys?){END})")
# A table cell that is only a label: "| **Password** |", a Pwd column. "Input tokens" or "Tokens used" cells are counts.
# An older version's flattened table has no line start: there, "Pwd |" starts a header when a "---" row follows.
CELL = re.compile(rf"(?i)(?P<flat>(?<!\S)[*_`]*pwd[ *_`]*(?=\|.{{0,200}}?---))"
                  rf"|(?:^|(?<=\|))[ *_`]*(?:(?:{PASSWORD}|pwd|passphrase|secret|api[ _\-]?(?:key|token)|access[ _\-]?key|credential|密钥)s?|token)[ *_`]*(?=\||---|$)")
CLOSE = r"(?:['’]s(?= )|</?[a-z]{1,10}>|[*_`\"'”’»)\]?]){0,6}"  # markup after a label: "**Password:**", "<b>Password</b>"
FOR = r"(?: (?:for|on|at|of)(?: [^\s:=|]{1,20}){1,4}?)?"  # which login: "password for staging is"
LINK = (r" ?(?:[:=：＝→]|[-=]>|[–—])| - | (?:(?:is|was|has been) )?(?:now |set |changed |reset )to(?!\w)| (?:is|are|was|were|should be|will be|ist|sind|war|lautet|est|sont|était"
        r"|es|son|era|é|è|são|je|jest|это|был[аио]?)(?: now)?(?!\w)| ?[是为為は]")
OPEN = r"(?:</?[a-z]{1,10}>|[ *_`\"'“‘«„‚‹「『(:=>])*"
DIRECT = re.compile(rf"(?i){CLOSE}{FOR}(?:{LINK})(?P<open>{OPEN})")  # "password is", "API key:** `"
CHANGE = re.compile(r"(?i)\b(?:changed?|set|reset|updated?) (?:\w+ ){0,3}$")
TO = re.compile(rf"(?i){CLOSE} to\b(?P<open>{OPEN})")
BESIDE = re.compile(rf"(?i){CLOSE}{OPEN}")
TRAIL = re.compile(rf"(?i){CLOSE}{FOR}\W*$")  # the label ends its line: "Password", "Passwords for staging:"
POINT = re.compile(rf"(?i){CLOSE}(?: [^\s:=|]{{1,20}}){{0,3}}?(?:{LINK})")  # "password is", "the password we use is"
# What follows "password is" when the line only talks about it, or is code.
READABLE = re.compile(r"(?i)(?:not|no|never|still|always|also|only|just|required|optional|needed|missing|empty|blank|invalid|valid|expired|revoked|rotated|wrong|incorrect|broken"
                      r"|correct|set|stored|saved|sent|shown|hidden|masked|hashed|encrypted|generated|created|deleted|removed|used|loaded|reset|changed|updated|refreshed|validated|passed|synced|rejected|being|too|the|a|an"
                      r"|in|on|at|from|for|to|of|with|by|there|here|what|why|how|where|when|if|working|failing|leaked|gone|lost|and|or|but|that|this|it|we|you|please|same"
                      r"|string|number|null|none|undefined|true|false)(?![\w-])|\[masked\](?![&,;，、；]\S)|process\.env|os\.(?:environ|getenv)|\$\{?[A-Z_]|\w+(?:\.\w+)*\(")
# A value before its label: quoted, whatever its words ('"orchid grove" as the password'), or one long word ("fk7Qa92LmZx8 is my key").
BEFORE = re.compile(r"(?:[`\"'“‘«]([^`\"“”«»]{1,80})[`\"'”’»]|(?<![^\s*_(])([^\s`\"'*_()]{6,80}))[*_)]*,? (?:is|was|as|=)(?: [^\s:=]{1,20}){0,3} [*_`]{0,4}$")
WORD = re.compile(r"[^\s`\"'“”‘’«»()<>\[\]|*\u3000-\u30ff\u3400-\u9fff\uac00-\ud7af\uff00-\uffef]+")  # CJK text is no word of a secret
ID = re.compile(r"[0-9a-f]{6,40}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|thr_\w+|v?\d[\d.]*|\d{4}-\d\d-\d\d\S*|[A-Z][A-Z\d]*-\d+|\w+://\S*"
                r"|[\w.+\-]+@[\w\-]+(?:\.[\w\-]+)+|[\w.\-/~]*\.[a-z]{1,5}|[~.]*/[\w.\-/]+")  # commits, UUIDs, threads, versions, dates, tickets, URLs, emails, files
AUTH = re.compile(r"(?i)authorization[\"']?[ \t]*[:=][ \t]*[\"']?(?:basic|bearer|token)[ \t]+(?=([^\s\"']+))")  # the value may be a next header
MASKS = 1  # raise it when the rules hide more: load() and readers.py then mask text an older version saved again
NOISE_TOKEN = re.compile(r"\[MESSAGE FROM NON-USER SOURCE - NOT USER INPUT\]\s*Automatic Cloudroom note: this session has started or resumed\. Messages after this note come from the user\."
                         r"|</?(system-reminder|(?:local-)?command-[a-z-]+|environment_context|user_instructions|cloudroom_custom_instructions)>"
                         r"|\[Cloud workspace context\]", re.S)
# Chats an agent or an automation started, not the user: they are not habits (loops already run them).
AUTO = ["Loop note", "room-cli loop report", "<webhook_events>", "[Local fork]", "You are a subagent", "Cloudroom messages you when", "This is an automated", "automation run",
        "# AGENTS.md instructions", "<INSTRUCTIONS>"]


def strip_noise(text):
    # Pair tags in one pass. A lazy dot regex retries every unclosed opener and takes quadratic time on malformed chats.
    tokens = [(m, "context" if m.group(0).startswith("[Cloud workspace context]") else "command" if m.group(1) and "command-" in m.group(1) else m.group(1))
              for m in NOISE_TOKEN.finditer(text)]
    next_close, closing = [None] * len(tokens), {}
    for i in range(len(tokens) - 1, -1, -1):
        m, kind = tokens[i]
        if m.group(0).startswith("</"):
            closing[kind] = i
        next_close[i] = i if kind is None or kind == "context" else closing.get(kind)
    out, end, i = [], 0, 0
    while i < len(tokens):
        m, _ = tokens[i]
        close = next_close[i] if not m.group(0).startswith("</") else None
        if close is not None:
            out.extend((text[end:m.start()], " "))
            context = m.group(0).startswith("[Cloud workspace context]")
            end = len(text) if context else tokens[close][0].end()
            i = len(tokens) if context else close + 1
        else:
            i += 1
    return "".join(out) + text[end:]


def hide(text, spans, gaps=None):
    # Every rule looks at the same text and all values they find are masked, so one rule's match can't hide another's value.
    merged = []
    for a, b in sorted(spans):
        if merged and a < merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], b)
        else:
            merged.append([a, b])
    out, end = "", 0
    for a, b in merged:
        out += text[end:a] + "[masked]"
        if gaps is not None and b - a > len("[masked]"):
            gaps.append((len(out), b - a - len("[masked]")))
        end = b
    return out + text[end:]


def tidy(text):
    """The rules above up to their ranges, with the line breaks kept."""
    text = strip_noise(text or "")
    # One space per gap, but a line break stays a line break until the end, so a label's value never comes from the next line.
    text = re.sub(r"\s+", lambda m: "\n" if "\n" in m.group() else " ", text)
    return URL_PASSWORD.sub(r"\1[masked]\2", SECRET.sub("[masked]", text))


def scrub(text, flat=False):
    """The range rules on tidy()'s text. flat: they read the text as one line, as for an untitled chat's title."""
    seen = text.replace("\n", " ") if flat else text
    return hide(text, [(m.end(1), m.end()) for rule in (SECRET_VALUE, LINE_VALUE, SPACED_PASSWORD) for m in rule.finditer(seen)])


def looks(text, password, at=0, a=0, b=None):
    """(start, end) of the words in text[a:b] that may be the secret: a letter, and for a password a digit or a symbol (6+ characters),
    else a digit (12+ characters). Never an ID or a function's name. A word's last . , ; : or ? is the sentence's."""
    found = ((m, m.group().rstrip(".,;:?")) for m in WORD.finditer(text, a, len(text) if b is None else b))
    return [(at + m.start(), at + m.start() + len(w)) for m, w in found if len(w) >= (6 if password else 12) and re.search(r"[A-Za-z]", w)
            and re.search(r"\d|\w[^\w\s.,;:?/\-'’=]" if password else r"\d", w) and not ID.fullmatch(w) and text[m.end():m.end() + 1] != "("]


def block_end(lines, i):
    """The last line of the block at line i: a code block to its closing fence, list items or table rows, else line i. At most 40 lines."""
    if lines[i].startswith(("```", "~~~")):
        return next((j for j in range(i + 1, min(i + 40, len(lines))) if lines[j].startswith(lines[i][:3])), min(i + 39, len(lines) - 1))
    kind = lambda line: "|" in line or 2 * bool(re.match(r"(?:[-*+•]|\d+[.)]) ", line))
    j = i
    while kind(lines[i]) and j + 1 < min(i + 40, len(lines)) and kind(lines[j + 1]) == kind(lines[i]):
        j += 1
    return j


def more(text, old=False, shape=None):
    """(start, end) of more to hide on lines that name a credential: after "password is" or "API key:" the rest of the line,
    the next line or block when nothing follows, and the words on those lines that look like the secret.
    old: text an older version saved, its line breaks gone, so everything after a label is hidden.
    shape: the text before the range rules, whose code fences they may have masked ("password:\n```text" keeps no fence)."""
    lines, spans, covered = text.split("\n"), [m.span(1) for m in AUTH.finditer(text)], -1
    shape = shape.split("\n") if shape and shape.count("\n") == len(lines) - 1 else lines
    starts = list(itertools.accumulate((len(line) + 1 for line in lines), initial=0))
    rule = lambda j: j < len(lines) and "-" in lines[j] and "|" in lines[j] and re.fullmatch(r"[ :|\-]+", lines[j])  # a table's |---|---| line
    for i, line in enumerate(lines):
        if i <= covered:
            continue
        at, labels = starts[i], [m for m in LABEL.finditer(line) if m.lastgroup != "count"]
        cells = list(CELL.finditer(line)) if "|" in line else []
        if cells and i + 2 < len(lines) and rule(i + 1):
            covered = i + 1  # a table whose header names a credential: its rows hold the values
            while covered + 1 < len(lines) and "|" in lines[covered + 1]:
                covered += 1
            spans.append((starts[i + 2], starts[covered] + len(lines[covered])))
            continue
        # "| Password | x |". A bare "pwd |" starting a line is the shell command ("pwd | pbcopy").
        spans += [(at + m.end(), at + len(line)) for m in cells if m["flat"] or line[m.start() - 1:m.start()] == "|" or "pwd" not in m.group().lower()]
        done = {True: 0, False: 0}  # how far each shape was checked on this line, so many labels stay linear
        for m in labels:
            kind, end, direct = m.lastgroup, m.end(), DIRECT.match(line, m.end())
            if not direct and kind == "pw" and CHANGE.search(line, max(0, m.start() - 60), m.start()):
                direct = TO.match(line, end)
            v = direct.end() if direct else end
            word = WORD.match(line, v)
            key = looks(line, False, at, v, word.end()) if word else []  # the word after "key is", if it looks like a key
            value = direct and re.search(r"\w", line[v:v + 200])  # something follows "password is"
            if m.group().lower().startswith("pwd") and not (value and word and looks(line, True, at, v, word.end())):
                continue  # "pwd" is the shell command unless a password follows: "the pwd is Hunter22x"
            ends = TRAIL.match(line, end) or direct and not value  # "Password", "My API key is:"
            # The words it points at: "the password we use is X", "password is wrong, use X", "the API key X". Old text: all after it,
            # as its next line may follow on the same line now ("my key: X").
            w = WORD.match(line, BESIDE.match(line, end).end())
            stop = len(line) if old or kind != "weak" and POINT.match(line, end) else w.end() if w and kind != "weak" else end
            spans += looks(line, kind == "pw", at, max(end, done[kind == "pw"]), stop) + (key if value else [])
            done[kind == "pw"] = max(done[kind == "pw"], stop)
            # "Use 'orchid grove' as the password", "<key> is my key". Old text: the label may have ended its line.
            before = (ends or old and kind != "weak" or key and value) and BEFORE.search(line, max(0, m.start() - 160), m.start())
            g = 1 if kind == "pw" and before and before[1] else 2  # "Use Bluebird! as your password"
            if before and before[g] and (g == 1 or looks(before[g], kind == "pw")):
                spans.append((at + before.start(g), at + before.end(g)))
            if old and kind != "weak":
                spans.append((at + BESIDE.match(line, end).end(), at + len(line)))
                continue
            if value and kind != "weak":
                if kind == "pw" and re.search(r"[`\"'“‘«„‚‹「『]", direct["open"]) or not (READABLE.match(line, v) or kind == "key" and key):
                    spans.append((at + v, at + len(line)))  # later labels may still end the line: "my token is x password" + value
                continue
            intro = not ends and len(line) - v <= 20 and re.search(r"(?i)\b(?:here|these|below|following)\b", line)  # "Here are the passwords we use"
            if i + 1 == len(lines) or not (ends or intro):
                continue
            # The label ends its line ("Password", "API key:"): the value is on the next line or block. A bare "key" only hides a key there.
            alone = kind != "weak" and (intro or direct or not re.search(r"\w", line[:m.start()]))  # nothing else on the line: "**Password**"
            j = block_end(shape, i + 1) if alone else i + 1
            block = lines[i + 1:j + 1]
            if line.endswith("?") or line.lower().endswith("should be:") and block[0].startswith(("- ", "* ", "• ")):
                for k in range(i + 1, j + 1):  # keep questions and policy lists, still check each line for values
                    spans += looks(lines[k], kind == "pw", starts[k])
                continue
            limit = 24 if "phrase" in m.group().lower() else 6
            # A table has its own header ("| Model | Input tokens |"), or is a credential's only when its label is one: not a bare "Tokens:".
            table = "|" in block[0] and (rule(i + 2) or kind == "key" and re.fullmatch(r"(?i)tokens?", m.group()))
            if alone and not table and (shape[i + 1].startswith(("```", "~~~")) and len(block) < 6 or all(b.count(" ") < limit for b in block if "|" not in b)):
                spans.append((starts[i + 1], starts[j] + len(lines[j])))
                covered = j
                break
            spans += looks(lines[i + 1], kind == "pw", starts[i + 1])  # "My password" then "Bluebird!42 (for staging)"
    return [(a, b) for a, b in spans if re.compile(r"\w").search(text, a, b)]


def clean(text, title=False, old=False, n=None, gaps=None):
    """Masks secrets. title: main's rules a second time on the flattened text, as an untitled chat's title always had.
    old: text an older version of this file saved. n: cut to n characters where main cut its own masked text, so the new masks
    never bring in text it left out. The new ranges come from the whole text, so a value across the cut stays hidden."""
    shape = tidy(text)
    text = scrub(shape)
    if title:
        text = scrub(tidy(text), flat=True)
    text = text.strip()
    spans = more(text, old, shape.strip())
    b = n - 1 if n and len(text) > n else len(text)
    out = hide(text[:b], [(x, min(y, b)) for x, y in spans if x < b], gaps).replace("\n", " ")
    return out + "…" if b < len(text) else out


def cut(text, n):
    return text if len(text) <= n else text[: n - 1] + "…"


def excerpt(text, n, gaps):
    """Charge shortened masks against the original display budget, including across messages."""
    used = min(n, len(text) + sum(size for _, size in gaps))
    for end, size in gaps:
        if end >= n:
            break
        if end + size >= n:
            return text[:end] + ("…" if len(text) > end else ""), used
        n -= size
    return cut(text, n), used


def messages(users, reply, old=False):
    gaps = {}

    def field(name, text):
        sizes = []
        masked = clean(text, old=old, n=600, gaps=sizes)
        if sizes:
            gaps[name] = sizes
        return masked

    return {"user": [field(str(i), u) for i, u in enumerate(users)], "reply": field("reply", reply), "gaps": gaps}


UNREADABLE = []  # chat files we could not read: skipped and counted, never the end of an agent's chats (#2512)


def recent(paths, cutoff):
    """(path, mtime) of the chat files changed since cutoff."""
    for path in paths:
        if os.name == "nt" and not path.startswith("\\\\"):  # Windows can't read a path over 260 characters (MAX_PATH) without this prefix
            path = "\\\\?\\" + os.path.abspath(path)
        try:
            mtime = os.path.getmtime(path)
        except OSError:
            UNREADABLE.append(path)
            continue
        if mtime >= cutoff:
            yield path, mtime


def lines(path, keep=None, skip=None):
    try:
        with open(path, "rb") as f:
            for raw in f:
                if keep and not any(k in raw for k in keep):
                    continue
                if skip and any(k in raw for k in skip):
                    continue
                try:
                    yield json.loads(raw)
                except Exception:
                    pass
    except OSError:
        UNREADABLE.append(path)


def iso(ts):
    return time.strftime("%Y-%m-%d", time.localtime(ts))


def parse_ts(value):
    if isinstance(value, (int, float)):
        return value / 1000 if value > 1e11 else value
    try:
        return time.mktime(time.strptime(str(value)[:19], "%Y-%m-%dT%H:%M:%S"))
    except Exception:
        return None


def repo_of(cwd):
    if not cwd or cwd.rstrip("/") == H:
        return "~"
    return os.path.basename(cwd.rstrip("/")) or "~"


def record(agent, sid, path, start, cwd, title, users, reply):
    # Notes from Cloudroom or other agents (child results, relayed messages) are not the user's words.
    # Main's masked text picks the messages; the stored fields then hide more inside the same cuts.
    users = [(c, u) for u in users if (c := scrub(tidy(u)).replace("\n", " ").strip()) and not c.startswith("[MESSAGE FROM NON-USER SOURCE")]
    deduped = [u for i, u in enumerate(users) if i == 0 or u[0] != users[i - 1][0]]
    if not deduped or start is None:
        return None
    first, raw = deduped[0]
    why = next((m for m in AUTO if m.lower() in first[:3000].lower()), None)
    return {"id": f"{agent[0]}-{hashlib.sha1(sid.encode()).hexdigest()[:8]}", "agent": agent, "sid": sid, "path": path,
            "start": iso(start), "ts": start, "repo": repo_of(cwd), "title": clean(title or raw, not title, n=120),
            "n_user": len(deduped), "first": clean(raw, n=1500), "auto": bool(why), "why": why, "masks": MASKS,
            **messages((u for _, u in deduped[:20]), reply or "")}


def claude(cutoff):
    paths = [p for p in glob.glob(f"{H}/.claude/projects/*/*.jsonl") if not os.path.basename(p).startswith("agent-")]
    for path, _ in recent(paths, cutoff):
        users, reply, cwd, start, title = [], None, None, None, None
        for l in lines(path, keep=[b'"user"', b'"assistant"', b'"summary"'], skip=[b'"tool_result"', b'"tool_use"']):
            start = start or parse_ts(l.get("timestamp"))
            cwd = cwd or l.get("cwd")
            if l.get("type") == "summary" and l.get("summary"):
                title = l["summary"]
            if l.get("isSidechain"):
                continue
            m = l.get("message") or {}
            c = m.get("content") if isinstance(m, dict) else None
            if l.get("type") == "user" and not l.get("isMeta") and (l.get("origin") or {}).get("kind", "human") == "human":
                t = c if isinstance(c, str) else " ".join(b.get("text", "") for b in c if isinstance(b, dict) and b.get("type") == "text") if isinstance(c, list) else ""
                command = re.search(r"<command-name>(/?[^<]+)</command-name>", t)
                if command:  # a slash command or skill the user ran: a strong habit signal
                    args = re.search(r"<command-args>(.*?)</command-args>", t, re.S)
                    users.append(f"{command.group(1)} {args.group(1) if args else ''}")
                elif "User request:" in t and "Skill: /" in t:  # Cloudroom's selected-skills wrapper
                    skills = " ".join(re.findall(r"Skill: (/[\w\-:]+)", t))
                    users.append(f"[{skills}] " + t.split("User request:", 1)[1])
                elif t.strip() and not t.lstrip().startswith(("<local-command", "Base directory for this skill:")):
                    users.append(t)
            elif l.get("type") == "assistant" and isinstance(c, list):
                t = " ".join(b.get("text", "") for b in c if isinstance(b, dict) and b.get("type") == "text")
                if t.strip():
                    reply = t
        r = record("claude-code", os.path.basename(path)[:-6], path, start, cwd, title, users, reply)
        if r and r["ts"] >= cutoff:
            yield r


def codex(cutoff):
    files = glob.glob(f"{H}/.codex/sessions/**/rollout-*.jsonl", recursive=True) + glob.glob(f"{H}/.codex/archived_sessions/**/rollout-*.jsonl", recursive=True)
    for path, _ in recent(files, cutoff):
        users, reply, cwd, start, sid, origin = [], None, None, None, None, None
        for l in lines(path, keep=[b"session_meta", b"user_message", b"agent_message", b"UserMessage", b"AgentMessage"]):
            p = l.get("payload") or {}
            if l.get("type") == "session_meta":
                sid, cwd, origin = p.get("id"), p.get("cwd"), p.get("originator")
                start = parse_ts(p.get("timestamp") or l.get("timestamp"))
                continue
            if l.get("type") != "event_msg":
                continue
            item = p.get("item") if p.get("type") == "item_completed" else None
            if p.get("type") == "user_message":
                users.append(p.get("message") or "")
            elif item and item.get("type") == "UserMessage" and isinstance(item.get("content"), list):
                users.append(" ".join(x.get("text", "") for x in item["content"] if isinstance(x, dict)))
            elif p.get("type") == "agent_message":
                reply = p.get("message") or reply
            elif item and item.get("type") == "AgentMessage" and isinstance(item.get("content"), list):
                reply = " ".join(x.get("text", "") for x in item["content"] if isinstance(x, dict)) or reply
        r = record("codex", sid or os.path.basename(path), path, start, cwd, None, users, reply)
        if r and r["ts"] >= cutoff:
            if origin in ("codex_exec",):
                r["auto"], r["why"] = True, "codex exec"
            yield r


def text_of(content):
    if isinstance(content, str):
        try:
            content = json.loads(content)
        except Exception:
            return content
    if isinstance(content, list):
        return " ".join(x.get("text", "") if isinstance(x, dict) else str(x) for x in content)
    return content if isinstance(content, str) else ""


def pi(cutoff):
    roots = (".gui-cloudroom/pi-bridge-sessions", ".bb/pi-bridge-sessions", ".pi/agent/sessions")
    paths = (path for root in roots for path in glob.iglob(f"{H}/{root}/**/*.jsonl", recursive=True))
    seen = set()
    for path, mtime in recent(paths, cutoff):
        users, reply, cwd, start, sid, title = [], None, None, None, None, None
        for l in lines(path):
            # Uncensored shares the bridge folder. Keep the whole chat out of cloud readers' input.
            if l.get("type") == "model_change" and l.get("provider") == "uncensored":
                break
            if l.get("type") == "session":
                sid, cwd, start = l.get("id"), l.get("cwd"), parse_ts(l.get("timestamp"))
            elif l.get("type") == "session_info" and l.get("name"):
                title = l["name"]
            elif l.get("type") == "message":
                m = l.get("message") or {}
                if m.get("provider") == "uncensored":
                    break
                if m.get("role") == "user":
                    users.append(text_of(m.get("content")))
                elif m.get("role") == "assistant":
                    reply = text_of(m.get("content")) or reply
        else:
            r = record("pi", sid or path, path, start or mtime, cwd, title, users, reply)
            if r and r["ts"] >= cutoff and r["sid"] not in seen:
                seen.add(r["sid"])
                yield r


def opencode(cutoff):
    path = f"{H}/.local/share/opencode/opencode.db"
    if not os.path.exists(path):
        return
    import sqlite3
    db = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    tables = {n for (n,) in db.execute("select name from sqlite_master where type = 'table'")}
    load = lambda data: json.loads(data or "{}") or {}

    def v1(sid):  # OpenCode 1: session, message, part
        for mid, data in db.execute("select id, data from message where session_id = ? order by time_created", (sid,)):
            yield load(data).get("role"), [load(d) for (d,) in db.execute("select data from part where message_id = ? order by time_created", (mid,))]

    def v2(sid):  # OpenCode 2: session_v2, session_message, session_part; older rows keep assistant text inline
        for mid, kind, data in db.execute("select id, type, data from session_message where session_id = ? and type in ('user', 'assistant') order by seq", (sid,)):
            m = load(data)
            if kind == "user":
                yield kind, [{"type": "text", "text": m.get("text") or ""}]
                continue
            rows = db.execute("select data from session_part where message_id = ? order by ordinal", (mid,)) if "session_part" in tables else []
            yield kind, [load(d) for (d,) in rows] + list(m.get("content") or [])

    # OpenCode 2 copies OpenCode 1's sessions into session_v2 under the same IDs: read each one once.
    sources = [("session_v2", "", v2)] if "session_v2" in tables else []
    if "session" in tables:
        sources.append(("session", " and id not in (select id from session_v2)" if sources else "", v1))
    for table, skip, messages in sources:
        for sid, cwd, title, created in db.execute(f"select id, directory, title, time_created from {table} where parent_id is null and time_created >= ?{skip}", (cutoff * 1000,)):
            users, reply = [], None
            for role, ps in messages(sid):
                t = " ".join(p.get("text", "") for p in ps if isinstance(p, dict) and p.get("type") == "text" and not p.get("synthetic"))
                if role == "user" and t.strip():
                    users.append(t)
                elif role == "assistant" and t.strip():
                    reply = t
            r = record("opencode", sid, path, parse_ts(created), cwd, title, users, reply)
            if r:
                yield r


def hermes(cutoff):
    hermes_home = os.environ.get("HERMES_HOME", "").strip()
    if not hermes_home:
        if sys.platform == "win32":
            native = os.path.join(os.environ.get("LOCALAPPDATA", "").strip() or os.path.join(H, "AppData", "Local"), "hermes")
            legacy = os.path.join(H, ".hermes")
            hermes_home = legacy if not os.path.exists(native) and os.path.exists(legacy) else native
        else:
            hermes_home = os.path.join(H, ".hermes")
    path = os.path.join(hermes_home, "state.db")
    if not os.path.exists(path):
        return
    import sqlite3
    db = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    cols = {r[1] for r in db.execute("PRAGMA table_info(sessions)")}
    opt = lambda c: f"s.{c}" if c in cols else "NULL"
    for sid, title, cwd in db.execute(f"select s.id, {opt('title')}, {opt('cwd')} from sessions s where s.source not in ('acp','cron','subagent','delegate')"):
        rows = list(db.execute("select role, content, timestamp from messages where session_id = ? and role in ('user','assistant') order by timestamp, id", (sid,)))
        if not rows or rows[0][2] < cutoff:
            continue
        users = [text_of(c) for role, c, _ in rows if role == "user"]
        reply = next((text_of(c) for role, c, _ in reversed(rows) if role == "assistant"), None)
        r = record("hermes", sid, path, rows[0][2], cwd, title, users, reply)
        if r:
            yield r


def load(out):
    with open(os.path.join(out, "index.jsonl")) as f:
        chats = [json.loads(l) for l in f]
    for c in chats:
        if c.get("masks") != MASKS:  # an index an older version saved (#2823)
            c.update(title=clean(c["title"], old=True), first=clean(c["first"], old=True), **messages(c["user"], c["reply"], old=True))
    return chats


def kept(chats):
    return [c for c in chats if not c["auto"] and len(" ".join(c["user"])) >= 15]


def chat_block(c, chars, full=False):
    head = f"### {c['id']} · {c['start']} · {c['agent']} · repo: {c['repo']} · {c['n_user']} msgs\ntitle: {c['title']}\n"
    budget, body, gaps = chars, [], c.get("gaps", {})
    for i, u in enumerate(c["user"]):
        if budget <= 40:
            break
        piece, used = excerpt(u, max(80, budget // 2) if i == 0 else min(300, budget), gaps.get(str(i), []))
        body.append("> " + piece)
        budget -= used
    reply = f"\nlast agent reply: {excerpt(c['reply'], 400, gaps.get('reply', []))[0]}" if full and c["reply"] else ""
    return head + "\n".join(body) + reply + "\n"


def cmd_index(out, days=90):
    cutoff = time.time() - days * 86400
    out = target(out) or sys.exit(f"not a folder index can use: {out!r}")
    os.makedirs(out, mode=0o700, exist_ok=True)
    if not os.listdir(out):  # a new or empty (mktemp -d) folder; else it must already be a scan folder
        open(os.path.join(out, MARKER), "x").close()  # cleanup deletes only a folder with this file
    elif not is_marker(os.path.join(out, MARKER)):
        sys.exit(f"{out} is not empty: give index a new folder")
    chats, counts, t0 = [], Counter(), time.time()
    for source in (claude, codex, pi, opencode, hermes):
        try:
            for r in source(cutoff):
                chats.append(r)
                counts[r["agent"]] += 1
        except Exception as e:
            counts[f"{source.__name__} error: {type(e).__name__}"] += 1
    templates = Counter(re.sub(r"\W+", " ", c["first"][:200].lower()) for c in chats if len(c["first"]) >= 300)
    for c in chats:
        key = re.sub(r"\W+", " ", c["first"][:200].lower())
        if not c["auto"] and len(c["first"]) >= 300 and templates[key] >= 3:
            c["auto"], c["why"] = True, "repeated template prompt"
    with open(os.path.join(out, "index.jsonl"), "w") as f:
        for c in sorted(chats, key=lambda c: c["ts"]):
            f.write(json.dumps(c) + "\n")
    keep = kept(chats)
    repeated = Counter(cut(c["first"], 100) for c in chats if c["auto"] and c["why"] == "repeated template prompt")
    stats = {"days": days, "seconds": round(time.time() - t0, 1), "chats": len(chats), "kept": len(keep), "by_agent": dict(counts),
             "skipped_files": len(UNREADABLE),
             "auto": Counter(c["why"] for c in chats if c["auto"]), "kept_chars": sum(len(" ".join(c["user"])) for c in keep),
             "first": min((c["start"] for c in chats), default=None), "last": max((c["start"] for c in chats), default=None),
             "already_automated": repeated.most_common(15)}
    json.dump(stats, open(os.path.join(out, "stats.json"), "w"), indent=1)
    print(json.dumps(stats, indent=1))


def day_index(ts, days=91):
    first = time.mktime(time.strptime(time.strftime("%Y-%m-%d"), "%Y-%m-%d")) - (days - 1) * 86400
    index = int((ts - first) // 86400)
    return index if 0 <= index < days else None


def cmd_slices(out, chars=900, max_bytes=100_000, max_readers=0):
    """Slices of about max_bytes (~110 chats, what reader.md expects), as few as fit: a small history needs 1-2 readers,
    not 30 (#2645). With max_readers (Free plans), the newest chats that fit in that many slices; older ones are skipped."""
    keep = sorted(kept(load(out)), key=lambda c: c["ts"], reverse=True)
    os.makedirs(os.path.join(out, "slices"), exist_ok=True)
    for old in glob.glob(os.path.join(out, "slices", "slice-*.txt")):  # a re-run with fewer slices: readers.py starts one per file
        os.remove(old)
    blocks, total = [], 0
    for c in keep:
        block = chat_block(c, chars).encode()
        if max_readers and blocks and total + len(block) > max_readers * max_bytes:
            break
        blocks.append((c, block))
        total += len(block)
    skipped = len(keep) - len(blocks)
    blocks.sort(key=lambda b: (b[0]["repo"], b[0]["ts"]))
    # n even slices in (repo, date) order: each is total/n plus at most one chat, so never more than n readers
    n, pos = max(1, -(-total // max_bytes)), 0
    parts = [([], []) for _ in range(n)]
    for c, block in blocks:
        data, chats = parts[min(n - 1, pos * n // max(total, 1))]
        data.append(block)
        chats.append(c)
        pos += len(block)
    slices = [(b"".join(data), chats) for data, chats in parts if chats]
    keep = [c for c, _ in blocks]
    days, per_slice = [0] * 91, {}
    for i, (data, part) in enumerate(slices, 1):
        with open(os.path.join(out, "slices", f"slice-{i:02d}.txt"), "wb") as f:
            f.write(data)
        counts = Counter(d for d in (day_index(c["ts"]) for c in part) if d is not None)
        per_slice[f"{i:02d}"] = counts
        for d, k in counts.items():
            days[d] += k
    progress = {"chats": len(keep), "days": days, "secrets": sum(data.count(b"[masked]") for data, _ in slices), "slices": per_slice, "masks": MASKS}
    json.dump(progress, open(os.path.join(out, "slices", "progress.json"), "w"))
    sizes = [len(data) for data, _ in slices]
    print(f"{len(slices)} slices, {len(keep)} chats, {sum(sizes)} bytes, largest {max(sizes, default=0)}"
          + (f", {skipped} older chats skipped (Free plan reads the newest)" if skipped else ""))


STOP = set("""the and for that this with you your are was have from not but all can will just what when how then they them there
here its it's into out about also some more make sure please need want let lets use using used like get got one two now new
should would could does did done want into over any each very really thing things file files code this that need also ok okay yes
dont don't can't cant im i'm i've ive we're were we've weve it you're youre thats that's whats what's
answer short shorter plain english concise verbose simple simpler format markdown readable newlines attached image images
first local other going create analyze check think look know everything something right still actually maybe without before
after these those which where their every while again today current currently working work works latest great good better best
help start started find found give make made take show tell said says able there's lot lots much many sure""".split())


def features(c):
    text = c["first"][:300]  # the task statement; later messages are mostly follow-ups and style
    low = text.lower()
    words = [w for w in re.findall(r"[a-z][a-z0-9\-]{2,}", low) if w not in STOP]
    feats = {f"cmd:{m}" for m in re.findall(r"(?<![\w/])/[a-z][a-z0-9\-]{2,}(?![\w/.\-])", low)}
    feats |= {f"{a} {b}" for a, b in zip(words, words[1:])}
    feats |= {w for w in words if len(w) >= 5}
    return feats


def cmd_groups(out, top=12, per=15, chars=2500):
    keep = kept(load(out))
    feats = {c["id"]: features(c) for c in keep}
    df, weeks = Counter(), defaultdict(set)
    for c in keep:
        for f in feats[c["id"]]:
            df[f] += 1
            weeks[f].add(time.strftime("%Y-%W", time.localtime(c["ts"])))
    cap = max(20, len(keep) // 25)  # phrases in more chats than this are style ("answer short"), not tasks
    score = {f: df[f] * len(weeks[f]) * (3 if f.startswith("cmd:") else 2 if " " in f else 0.7)
             for f in df if 6 <= df[f] <= cap and len(weeks[f]) >= 3}
    left, groups = {c["id"]: c for c in keep}, []
    for f in sorted(score, key=score.get, reverse=True):
        members = [c for c in left.values() if f in feats[c["id"]]]
        if len(members) >= 6:
            groups.append((f, members))
            for c in members:
                left.pop(c["id"])
        if len(groups) == top:
            break
    os.makedirs(os.path.join(out, "groups"), exist_ok=True)
    lines_out = []
    for i, (f, members) in enumerate(groups, 1):
        members.sort(key=lambda c: c["ts"])
        step = max(1, len(members) / per)
        sample = [members[int(k * step)] for k in range(min(per, len(members)))]
        wk = len({time.strftime("%Y-%W", time.localtime(c["ts"])) for c in members})
        repos = Counter(c["repo"] for c in members).most_common(3)
        head = f"group {i:02d} · key: {f} · {len(members)} chats over {wk} weeks · {members[0]['start']} to {members[-1]['start']} · repos: {repos}\n"
        lines_out.append(head.strip())
        with open(os.path.join(out, "groups", f"group-{i:02d}.txt"), "w", encoding="utf-8") as fh:
            fh.write(head + f"all chat ids: {', '.join(c['id'] for c in members)}\n\n" + "\n".join(chat_block(c, chars, full=True) for c in sample))
    open(os.path.join(out, "groups", "overview.txt"), "w", encoding="utf-8").write("\n".join(lines_out) + "\n")
    print("\n".join(lines_out))
    print(f"{len(keep) - len(left)} of {len(keep)} kept chats fall in these groups")


def cmd_sessions(out, ids, chars=6000):
    want = set(ids.split(","))
    for c in load(out):
        if c["id"] in want:
            print(chat_block(c, chars, full=True))


def cmd_reduce(out, top=25):
    index = {c["id"]: c for c in load(out)}
    tags, abouts = defaultdict(list), {}
    for path in sorted(glob.glob(os.path.join(out, "reports", "*.txt"))):
        raw = open(path, "rb").read()
        try:
            text = raw.decode("utf-8")
        except UnicodeDecodeError:  # a legacy report in the locale's code page (cp1252 on Windows): read it as before
            text = raw.decode(locale.getpreferredencoding(False), "ignore")
        for line in io.StringIO(text, newline=None):
            parts = [x.strip() for x in line.split("|")]
            if len(parts) >= 3 and parts[0] in index:
                abouts[parts[0]] = parts[1]
                for t in re.split(r"[,;]\s*", parts[2].lower()):
                    if t:
                        tags[t.strip()].append(parts[0])
    print(f"{len(abouts)} chats reported, {len(tags)} distinct tags")
    for t, ids in sorted(tags.items(), key=lambda kv: -len(kv[1]))[:top]:
        chats = sorted((index[i] for i in ids), key=lambda c: c["ts"])
        wk = len({time.strftime("%Y-%W", time.localtime(c["ts"])) for c in chats})
        repos = Counter(c["repo"] for c in chats).most_common(3)
        step = max(1, len(chats) / 6)
        examples = [chats[int(k * step)] for k in range(min(6, len(chats)))]
        print(f"\n## {t} · {len(chats)} chats · {wk} weeks · {chats[0]['start']} to {chats[-1]['start']} · repos {repos}")
        for c in examples:
            print(f"- {c['id']} {c['start']} {c['repo']}: {abouts[c['id']]}")
        print(f"  all ids: {','.join(c['id'] for c in chats)}")


def linked(path):
    """A symlink, or on Windows a junction or other reparse point. Never follows it."""
    return os.path.islink(path) or bool(getattr(os.lstat(path), "st_file_attributes", 0) & 0x400)


def is_marker(path):
    return os.path.lexists(path) and not linked(path) and os.path.isfile(path)


def target(raw):
    """raw with its parent resolved (macOS /var is a symlink), or "" for an empty, . or .. name, a symlink or a junction (#3076)."""
    raw = raw.rstrip("/\\")
    if os.path.basename(raw) in ("", ".", ".."):
        return ""
    path = os.path.join(os.path.realpath(os.path.dirname(raw) or "."), os.path.basename(raw))
    return "" if os.path.lexists(path) and linked(path) else path


def cmd_cleanup(out):
    """Deletes a folder `index` made: it holds trimmed chat text. Codex with approval Never refuses rm -rf (#3076)."""
    real = target(out)
    marker = os.path.join(real, MARKER)
    if not real or not os.path.isdir(real) or not is_marker(marker) or any(linked(os.path.join(r, n)) for r, ds, fs in os.walk(real) for n in ds + fs):
        sys.exit(f"not a scan folder, nothing deleted: {out!r}")
    try:  # the marker goes last, so a failed delete can run again
        for p in (os.path.join(real, n) for n in os.listdir(real) if n != MARKER):
            shutil.rmtree(p) if os.path.isdir(p) else os.remove(p)
        os.remove(marker)
        try:
            os.rmdir(real)
        except OSError:
            open(marker, "x").close()
            raise
    except OSError as e:
        sys.exit(f"could not delete the whole scan folder {real}, run cleanup again: {e}")
    print("deleted")


if __name__ == "__main__":
    if sys.platform == "win32":  # a redirected Windows stdout uses the ANSI code page (cp1252), which can't print most chat text
        sys.stdout.reconfigure(encoding="utf-8")
    a = [x for arg in sys.argv[1:] for x in (arg.split("=", 1) if arg.startswith("--") and "=" in arg else [arg])]  # --flag=value too
    opts = {a[i][2:]: a[i + 1] for i in range(2, len(a) - 1, 2) if a[i].startswith("--")}
    num = lambda k, d: int(opts.get(k, d))
    if a[0] == "index":
        cmd_index(a[1], num("days", 90))
    elif a[0] == "slices":
        cmd_slices(a[1], num("chars", 900), max_readers=num("max-readers", 0))
    elif a[0] == "groups":
        cmd_groups(a[1], num("top", 12), num("per", 15), num("chars", 2500))
    elif a[0] == "sessions":
        cmd_sessions(a[1], opts["ids"], num("chars", 6000))
    elif a[0] == "reduce":
        cmd_reduce(a[1], num("top", 25))
    elif a[0] == "cleanup":
        cmd_cleanup(a[1])
