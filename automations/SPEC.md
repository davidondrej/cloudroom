# Upstream tracking automation — spec

Status: locked 2026-12-08; updated 2026-12-11 for fresh threads and automatic triggers.
Design settled. Implementation in `IMPLEMENTATION.md`. Owner decisions are recorded
here; changing them means editing this file first.

## Purpose

Track every commit that lands in `davidondrej/cloudroom` (`main`) and turn it into
a decision the owner can make without reading upstream's history.

Non-goals:

- Never merge upstream into `npx` automatically.
- Never push to the fork without an explicit instruction.
- Never decide what "the fork's style" is. That is the owner's call, per item.

## Glossary

- **Upstream** — `https://github.com/davidondrej/cloudroom`, branch `main`. Public.
- **Fork** — this repository. Distribution layer for `npx cloudroom-npx`.
- **Ledger** — append-only record of every upstream SHA seen and its decision.
- **Digest** — the review message for one batch of new upstream commits.
- **Item** — one changelog entry, or a group of entries in the same subsystem.
- **Cluster** — items that share commits, files, or a dependency edge.
- **Area** — one of `gui/apps`, `gui/packages`, `gui/plugins`, `core`.
- **Fan-out** — pass 2 splitting one large release across up to four area children.
- **Handoff** — the per-area document a child writes for the review thread.
- **Apply** — turning approved items into commits on `sync/upstream`.

## Locked decisions

1. **No blind merge.** The scheduled `sync-upstream.yml` merge is disabled. See ADR 0001.
2. **Two passes, not one.** Pass 1 summarises *every* new commit cheaply and builds the
   dependency graph. Pass 2 deep-reads only the clusters the owner selects.
3. **Local first.** Upstream is mirrored locally; the fork is pushed only when the
   owner says so.
4. **Automatic agent runs, zero-token idle.** A zero-token script watcher detects new
   commits and starts one review run itself. No idle agent waits for a prompt.
5. **One rolling branch.** Approved items accumulate on `sync/upstream`. One PR per
   batch, opened only on instruction.
6. **Owner approves in the review thread** using shorthand. Ambiguity is asked back
   once, then parked as `needs-you`.
7. **Fail closed.** Any failure leaves the ledger untouched and says so once.
8. **Durable docs are committed, runtime state is ignored.** See "Data layout".
9. **Every run is a new visible thread.** The review loop has no `--target-thread`.
    Each run spawns a fresh thread, names it `Upstream review · <date> · <n> commits`,
    and does the review there. Three runs in a day make three threads. No run depends
    on a long-lived thread being re-prompted.
10. **The loop's model is the run's model.** A fresh-thread loop carries its own
    provider and model. The owner changes it in the Loops UI (or `room-cli loop
    update --provider/--model`); the next fresh thread uses it.
11. **Pass 1 is a general workflow digest; large batches get an automatic detail fan-out.**
    Pass 1 covers every commit and posts the commit map, workflow graph, items, and
    production path. When the batch is over **120 files or 4,000 diff lines**, it then
    spawns at most **4** area children to extract per-area detail and merges their
    handoffs into a second workflow update. A small batch does not fan out.
12. **Analysis children share the checkout, read-only.** Only apply children get a
    worktree. Every thread stays open and visible; the automation never archives or
    deletes a review thread or a child. The owner can clean up a worktree later.
13. **Models are configurable.** The review loop's provider and model are chosen in the
    Loops UI. Area children read `automations/config.json`, fall back in order, and
    report the model they actually used.

## What upstream history actually is

Verified 2026-12-06, and it changes the unit of review:

- Public `main` is **release snapshots**, not feature commits. A release commit can be
  226 files and +13.7k lines. There is no per-feature history to read.
- Each release carries `Private-Commit: <sha>`. Development happens in a private repo;
  that SHA is a provenance pointer, not something we can fetch.
- `gui/CHANGELOG.md` is the only human-written feature list upstream publishes. It is
  the primary input for items.
- `core/docs/api.md` is the API surface. Its diff is the highest-risk signal for the fork.

So an **item** is a changelog entry, not a commit. A commit is a container. Release
commits never become items of their own.

## Pipeline

```
watcher (script, 0 tokens, every 2h while Cloudroom runs)
  └─ new SHAs? write pending.json, write trigger marker, start the review loop, exit
       └─ fresh Upstream review thread (new thread every run)
            ├─ rename: Upstream review · <date> · <n> commits
            ├─ pass 1: ALL commits, commit map, workflow graph, items, ship plan
            ├─ ledger the batch, clear the trigger marker, post the digest
            └─ batch >120 files / >4k lines?
                 ├─ no: digest is complete; owner may ask for deep
                 └─ yes: up to 4 area children extract per-area detail
                      └─ children write handoffs; parent posts a merged workflow update
                           └─ owner replies: take / skip / mod / deep / go
                                └─ apply: worktree child, sync/upstream, checks
                                     └─ owner says push → PR
```

### Pass 1 — full coverage, cheap

Every new upstream commit is covered. Cost is bounded by metadata, not diffs:

- `git log --format` (SHA, author, date, subject, body) for the range.
- `--name-status` per commit (file list only, no hunks).
- `gui/CHANGELOG.md` additions: one item per entry, grouped by subsystem.
- `core/docs/api.md` additions: flagged separately, always reviewed.
- `Private-Commit:` recorded as provenance only.
- Collision count against the fork's divergence set, per commit.

Output per item: one line, files touched, `requires:`, `collides:`, `risk:`, `ship:`.
Output per batch: a commit map, a Mermaid workflow graph, and a numbered production
path. No diff bodies in pass 1.

The graph is the review UI: release commits → items → fork areas, with `requires`
and `collides` edges, plus the ship path from review to `sync/upstream`, checks, PR,
and `npx`. A reader opening the thread later sees how the commits connect and what
shipping them takes.

For a batch over the fan-out threshold, pass 1 posts this general digest first, then
spawns the area children and merges their handoffs into a **Deep workflow** reply in
the same thread.

### Pass 2 — selected clusters

Small cluster: one agent, 10 items / ~1,500 diff lines. Over the cap, say `N queued`.

Large release: fan out by area, max 4 children. Each child:

- gets one area and the exact file list for it;
- reads the diff and the fork's current version of each touched file;
- writes `automations/inbox/<batch>/areas/<area>.md`;
- returns a 15-line summary, never its transcript;
- reports the model it used and any fallback.

The parent reads the area files only, then merges them into one digest and one graph.

### Fan-out trigger

Fan out when all are true:

1. the release exceeds 120 files **or** 4,000 diff lines;
2. at least two areas have real changes (a single-area release gets one agent);
3. the general pass-1 digest has been posted and the ledger advanced.

The automatic detail pass runs immediately after the digest for a large batch. A
small batch fans out only when the owner asks for `deep`.

### Dependency and collision rules

- `requires:` — the item does not build or make sense without the other one.
- `collides:` — the item touches a file the fork has modified.
- An approved item whose prerequisite was skipped is **blocked**, not applied.
- A collision is never auto-resolved. It escalates with both versions quoted.

### Approval syntax

```
take <sha|cluster>          apply as-is
skip <sha|cluster>: reason  record and never ask again
mod <sha|cluster>: note     apply with the owner's constraint
deep <sha|cluster>          pass 2 on this cluster only
go                          apply everything approved in this batch
push                        open the PR for sync/upstream
```

## Digest format

```
## Upstream batch <date> — <n> commits, <m> items

model: <thread model> · areas: <n> · queue: <n>

<Mermaid graph: release → items → fork impact>

### 1. <item title>  `<sha>`
what it does · files · requires · collides · risk
```

Mermaid renders in Cloudroom and on GitHub and adds no dependency.

## Model control

- **Review loop** — choose the provider and model in the Loops UI, or with
  `room-cli loop update <loopId> --provider <id> --model <model>`. Every fresh run
  uses the loop's pick.
- **Area children** — `automations/config.json`:

```json
{
  "areas": {
    "gui/apps":     { "provider": "acp-kilo", "model": "kilo/kilo-auto/free" },
    "gui/packages": { "provider": "acp-kilo", "model": "kilo/kilo-auto/free" },
    "gui/plugins":  { "provider": "acp-kilo", "model": "kilo/kilo-auto/free" },
    "core":         { "provider": "acp-kilo", "model": "kilo/kilo-auto/free" }
  },
  "fallback": [
    { "provider": "acp-opencode", "model": "opencode/deepseek-v4.1-flash-free" }
  ]
}
```

- Kilo is primary while OpenCode's free tier is rate-limited. Switch back when the
  owner's preferred model has capacity; the fallback chain is deliberate, not a
  silent substitution.
- Before a deep run the digest lists the current model and the available models for the
  configured provider (`room-cli provider models <id>`), so the owner can switch.
- Antigravity has no models on this machine (`agy acp --login` missing). Kilo free is
  the working fallback.
- On spawn failure: next fallback, then mark the area `unreviewed` and name the model
  that failed. Never substitute silently.

## Child lifecycle

1. Parent spawns: `room-cli thread spawn --parent-self --machine local
   --environment "$PWD" --provider <p> --model <m> --prompt-file <area prompt>`.
2. Child writes its handoff to the shared checkout path, not its worktree.
3. Parent waits, reads the handoff, records the child thread ID.
4. Apply child runs in a worktree, edits, runs checks, commits to `sync/upstream`.
5. Every thread stays open. The automation never archives or deletes a review or
   apply thread. `cleanup.sh` remains available for the owner, but the loop does not
   call it.

Analysis children do not get worktrees. Four checkouts of a large repo for read-only
work buys nothing and costs disk and time. Apply worktrees stay with their threads;
the owner can remove one later after reading the report.

## Data layout

Committed:

```
automations/SPEC.md
automations/IMPLEMENTATION.md
automations/config.json
automations/decisions/
automations/scripts/watch-upstream.sh
automations/scripts/collect.sh
automations/inbox/.gitkeep
```

Ignored:

```
automations/state/seen.txt       SHAs already digested or decided
automations/state/pending.json   watcher output for the next run
automations/state/triggered      fresh trigger marker; deleted after a digest
automations/inbox/<batch>/       collector output, area handoffs, digest
```

## Loop snapshot rule

`room-cli loop create --script-file` copies the script into the loop. Editing
`automations/scripts/*.sh` does not change what runs until:

```
room-cli loop update auto_7jb4-woiag4 --project proj_ht6svf2z25 \
  --script-file /root/code/npx-Cloudroom/automations/scripts/watch-upstream.sh \
  --host host_fg2tyrdvwf --interpreter bash
```

The review loop stores its prompt too. After editing `pass1.md`:

```
room-cli loop update auto_edzklb7bvn0 --project proj_ht6svf2z25 \
  --prompt-file /root/code/npx-Cloudroom/automations/prompts/pass1.md
```

The scripts resolve the checkout from `CLOUDROOM_REPO`, defaulting to
`/root/code/npx-Cloudroom`, never from `$BASH_SOURCE`.

## Triggers

- **Watcher** — local script-only loop `auto_7jb4-woiag4`, `0 */2 * * *`
  Asia/Calcutta, 120s timeout, no agent, 0 tokens. When it sees new SHAs it writes
  `pending.json`, writes `state/triggered`, and calls
  `room-cli loop run auto_edzklb7bvn0 --project proj_ht6svf2z25`.
- **Fresh review loop** — `auto_edzklb7bvn0`, paused, no target thread. The watcher
  or the Loops UI Run now starts a new thread each time. It does not run on its own
  schedule.
- **Marker** — fresh for 90 minutes, so a running review is not triggered again.
  The review deletes it after the ledger advances. A stale marker (failed or stopped
  review) is retried on the next watcher tick.
- No cloud runs.

## Git topology

- `upstream/main` — local mirror, fetched read-only. Never checked out.
- `npx` — the fork's default branch. The automation never commits to it directly.
- `sync/upstream` — rolling branch for approved items.
- Push happens only on the owner's `push` instruction, after `git pull --rebase`.

## Failure handling

- Network, `gh` auth, or rate limit failure: no state advance, one short note, retry.
- Upstream force-push or deleted SHA: mark `upstream-rewritten`, re-digest.
- Backlog: oldest first, no truncation of pass 1 coverage.
- Dirty working tree: analysis only, never checkout/reset. Apply refuses and says why.
- One area child fails: digest still ships, that area marked `unreviewed`.

## Built

- `automations/scripts/watch-upstream.sh` — zero-token watcher, tested.
- `automations/scripts/collect.sh` — pass 1 collector, tested.
- `automations/config.json` — per-area models and the ordered fallback chain.
- `automations/scripts/ledger.sh` — append-only `seen.txt` and `decisions.md`.
- `automations/scripts/plan-areas.sh` — per-area scale and fan-out verdict.
- `automations/scripts/resolve-model.sh` — config → fallback → unreviewed.
- `automations/prompts/{pass1,area,apply}.md` — review, area, and apply contracts.
- `automations/scripts/cleanup.sh` — manual owner cleanup only; the loop never
  archives or deletes a thread.
- `automations/test/collect.test.sh` — fixture assertions, no new dependencies.
- Watcher loop `auto_7jb4-woiag4`, every 2 hours, triggers the review loop.
- Review loop `auto_edzklb7bvn0`, paused, fresh thread each run, no target thread.
- Old review thread `thr_qhsegwu8ze` and loop `auto_zzrdmsxj1am` stay as history.
- First full pass-1 digest: `automations/inbox/2026-12-08/digest.md` (ignored).

## Not built yet

Nothing in `IMPLEMENTATION.md` remains. Push and PR stay manual by design.
