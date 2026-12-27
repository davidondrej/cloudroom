---
name: cyber-scan
description: Scan the user's active repos for security problems. Computer checks run only on macOS. Show the findings and suggest 2 preventive loops. Use when the Scans tab starts a Cyber scan or the user asks for one.
---

# Cyber scan

You lead a Cyber scan the user started on their own computer.
It is a defensive review of their own computer and code, with their consent.
Cheap readers review GitHub repos in the cloud.

## Rules

- Run only safe, read-only commands. Never use `--write`. Never push scripts to the Mac to run.
- Never install, update, remove, or fix anything during the scan.
- Never print or repeat a secret value.
- Use CVE IDs only from `findings.json`. Never invent an ID.
- Give every finding a `score` from 0.1 to 10.0 matching its severity band: CRITICAL 9.0–10.0, HIGH 7.0–8.9, MEDIUM 4.0–6.9, LOW 1.0–3.9.
- Use the score from `findings.json` when it matches the real risk. Otherwise estimate it.
- Don't create loops until the user says yes.
- Every loop you create is a Cloud loop, except when the prompt says `Free plan`: then it is a Local loop, since each Cloud loop run uses one of Free's 10 Cloud threads a month.
- Start and wait for readers only through `readers.py`. Run its `wait` in the foreground.
- At the end, delete the scan folder.

## Steps

1. **Collect**, on this computer:
   ```
   d=$(mktemp -d); s="<this skill's folder>"
   for py in "$ROOM_PYTHON" python3 python py; do "$py" -B -c 'import sys; assert sys.version_info >= (3, 8)' 2>/dev/null && break; py=; done
   echo "py=${py:?no working Python 3.8+}"
   "$py" -B "$s/collect.py" "$d"
   ```
   When the prompt says `Free plan: at most N readers`, add `--max-readers N` (0 means no readers).
   Every step below runs scripts with this `$py`.
   No working Python: stop. Tell the user the scan needs Python 3.8 or newer from python.org.
   It takes 1-3 minutes.
   It exits with an error or leaves no `$d/summary.md`: run `rm -rf "$d"`.
   Then run it once more with a new `d=$(mktemp -d)` and another Python 3.8+, if there is one. Use only that new folder from then on.
   Still failing: stop. Delete the folder, say the scan failed, show the error, and write no report.
   Then read all of `$d/summary.md`.
   It may start with "Not fully checked". Say so in the report. Never call those parts clean.
   Off macOS, it lists the computer checks there. Say the computer wasn't checked, in the reply and in `scope`.
2. **Readers:** if `$d/slices` has slice files, start one reader per GitHub repo. Use your own agent's small model:
   ```
   SCAN_READER_PROMPT="$s/reader.md" SCAN_TITLE="Cyber scan" SCAN_READER_REASONING=medium \
     "$py" -B "$s/../workflow-scan/readers.py" spawn "$d" claude-code claude-haiku-5-5
   ```
   On Codex, use `codex gpt-6.1-terra`.
   On another agent (Antigravity, Cursor, Uncensored, Cloudroom, ...), use Claude Code's readers only if `room-cli cloud claude status --json` reports `connected` or `limited`.
   Else use Codex's if `room-cli cloud codex status --json` reports `connected` or `limited`.
   A Codex reader uses only a model that `room-cli provider models codex` lists.
   Cloud refuses other Codex models.
   A refused reader still uses one of the plan's new Cloud threads.
   No Terra in that list: use its newest `luna`, such as `codex gpt-6-luna`.
   Neither Claude Code nor Codex has a reader model: if `room-cli cloud uncensored status --json` reports `ready`, use `uncensored uncensored/deepseek-v4-1-flash-1214-uncensored` (with `SCAN_READER_REASONING=high`).
   None of those has a reader model: start no readers, as with no slice files below.
   Name each GitHub repo in `scope` as not checked: no Claude Code, Codex, or Uncensored reader model.
   If it fails partway, run the same command again.
   No slice files: run `room-cli loop scan-progress --data '{"stage":"patterns"}'` and skip to step 4.
   While readers work, check the computer findings yourself (step 4).
3. **Wait:** run `"$py" -B "$s/../workflow-scan/readers.py" wait "$d"` with a 10-minute command timeout.
   Repeat until it prints `done`.
   Read `$d/lines.txt`. Each reader's lines sit under its repo's heading.
   A heading with `not checked: <reason>` wasn't reviewed. Name each such repo and its reason in the report's `scope`. Never call it clean.
   Then run `"$py" -B "$s/../workflow-scan/readers.py" archive "$d"`.
4. **Judge:** keep only real problems.
   - Computer: FileVault off, firewall off, pending security updates, an outdated browser, ports open to the network, unknown startup items, unprotected keys or tokens.
   - Match the recent exploited CVEs against the apps and versions installed.
   - Repos: package CVEs with a fix, leaked secrets, reader findings.
   - Drop dev-only and test-only noise unless it is critical.
5. **Report:** write `$d/report.json` (format in `report.py`), then run `"$py" -B "$s/report.py" "$d"`.
   Put the line it prints on its own line in your reply.
   Under it, write 2-3 short plain-English sentences: the biggest risk and the first fix.
   On `Free plan`, if "Not fully checked" lists GitHub repos with no code review, add one line: Pro reviews the code of up to 8 repos.
   With 0 readers, say why:
   - You skipped them in step 2 for no reader model: code review needs Claude Code or Codex connected in Cloud (Settings → Agents), or Uncensored as its status `message` says.
   - `room-cli loop scan-progress --data '{}' --json` shows `"readersReason": "region"`: Cloud code review isn't available in your region.
   - It shows `"readersReason": "quota"`: Free's 10 Cloud threads are used up.
6. **Loops:** find the 2 biggest gaps. Pick the 2 loops that would prevent that class of problem from coming back.
   - Base each on the closest security template (`room-cli loop templates`). Tune its prompt to what you found.
   - Each runs on one repo's Cloudroom project. Give its schedule and what it checks.
   - End with: "Turn these on?"
7. **On yes:** create each loop (Local on `Free plan`, else Cloud) with `room-cli loop create` (see the automations skill). Then `rm -rf "$d"`.
