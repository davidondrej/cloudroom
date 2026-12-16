# Upstream tracking automation — implementation plan

Companion to `SPEC.md`. Synthesised from the design sessions; no new decisions here.
Adapter note: `to-spec` normally omits file paths because they go stale. This plan keeps
a concrete **Build map** at the end on purpose — the implementing thread needs exact
targets, and the paths are inside one folder.

## Problem Statement

The fork's default branch received every upstream release automatically, roughly daily,
before the owner could read it. Upstream publishes release snapshots of 200+ files with
no per-feature history, so "review the commits" is not a thing a person can do by hand.
The owner needs every upstream change surfaced, grouped into decisions, with the fork's
own divergence flagged, and nothing merged until they say so.

## Solution

A two-pass review automation that runs locally, costs zero tokens when idle, and makes a
new visible Cloudroom thread for every run:

1. A zero-token script watcher polls upstream every two hours while Cloudroom runs,
   parks new SHAs in `automations/state/pending.json`, and starts the review loop once
   per batch with a fresh trigger marker.
2. Each review run spawns a new thread, renames it `Upstream review · <date> · <n>
   commits`, and does the work there. No long-lived thread is re-prompted.
3. Pass 1 covers every pending commit from metadata and the upstream changelog. It
   posts a commit map, a Mermaid workflow graph, per-item `requires`, `collides`,
   `risk`, and a numbered production path.
4. After the digest, a batch over 120 files or 4,000 diff lines automatically fans out
   to at most four area children for detail. The parent merges their handoffs into a
   second workflow update in the same thread. Smaller batches wait for `deep`.
5. Applying happens in a worktree child on `sync/upstream`; pushing and the PR require a
   separate instruction. Every review and child thread stays open.

## User Stories

1. As the fork owner, I want every upstream commit recorded in a ledger, so that nothing
   ships silently and nothing is reviewed twice.
2. As the fork owner, I want an idle automation that costs no tokens, so that tracking
   does not compete with my build budget.
3. As the fork owner, I want the watcher to run while Cloudroom runs, so that opening the
   app is enough to start tracking.
4. As the fork owner, I want the watcher to start the review by itself, so that I do
   not have to press Run now for every batch.
5. As the fork owner, I want pass 1 to cover every new commit, so that no change hides
   behind a summarisation cap.
6. As the fork owner, I want items grouped by changelog entry, so that release plumbing
   does not masquerade as a feature.
7. As the fork owner, I want a Mermaid graph per batch, so that I can see how commits and
   items relate before reading details.
8. As the fork owner, I want `requires` edges shown, so that I never approve a change
   whose prerequisite I skipped.
9. As the fork owner, I want collisions with my own divergence shown per item, so that I
   know where my distribution layer is at risk.
10. As the fork owner, I want the API surface diff called out, so that core contract
    changes never slip through as a minor release.
11. As the fork owner, I want a large batch summarised first and then detailed by area
    children, so that 500-file releases get both context and depth.
12. As the fork owner, I want fan-out capped at four children, so that a big release does
    not multiply my token spend without limit.
13. As the fork owner, I want every review run to be its own visible thread, so that I
    can watch it work, read it later, and keep it as history.
14. As the fork owner, I want to change the review loop's model in the Loops UI, so that
    I can follow the model lineup as it changes.
15. As the fork owner, I want the next fresh run to use that model, so that I do not have
    to edit the prompt.
16. As the fork owner, I want a workflow graph of commits, items, areas, and the ship
    path, so that I can see how a release reaches production.
17. As the fork owner, I want each area child to write a handoff file, so that the parent
    merges findings without ingesting four transcripts.
18. As the fork owner, I want per-area models in a config file, so that children can run a
    cheaper or different model than the parent.
19. As the fork owner, I want a fallback chain, so that a dead model does not fail a
    review.
20. As the fork owner, I want the digest to name the model each area used, so that I know
    when a fallback happened.
21. As the fork owner, I want to approve with shorthand, so that reviewing ten items takes
    one reply.
22. As the fork owner, I want ambiguous replies asked back once, so that a typo never
    applies the wrong change.
23. As the fork owner, I want skipped items recorded with a reason, so that the same
    decision is not re-asked next month.
24. As the fork owner, I want approved items applied on a rolling branch, so that a bad
    decision can be dropped without rewriting my default branch.
25. As the fork owner, I want applying to happen in a worktree, so that my checkout stays
    clean.
26. As the fork owner, I want analysis children to share the checkout, so that four
    full checkouts are not created for read-only work.
27. As the fork owner, I want every review and child thread kept open, so that I can read
    the work later and nothing disappears from the sidebar.
28. As the fork owner, I want pushing and PR creation to be separate instructions, so that
    local review never implies a public push.
29. As the fork owner, I want failures to leave the ledger untouched, so that a network
    blip cannot lose a commit.
30. As the fork owner, I want an upstream force-push detected, so that a rewritten history
    does not silently poison the ledger.
31. As the fork owner, I want the digest to show a backlog count, so that I know when I am
    behind.
32. As the fork owner, I want the automation to refuse to touch a dirty tree, so that it
    never clobbers work from another thread.
33. As the fork owner, I want the whole design in `automations/`, so that one folder
    explains the automation to me or any agent.
34. As an implementing agent, I want a handoff with exact commands, so that I can build
    without re-deriving the design.
35. As an implementing agent, I want tests that run without new dependencies, so that CI
    and a fresh machine behave the same.

## Implementation Decisions

- **Fresh-thread loop, not a re-prompt loop.** The review loop has no target thread.
  Each run spawns a new visible thread, names it with the date and commit count, and
  does the review there. The loop's provider and model are the run's agent.
- **Watcher stays script-only.** It writes state, starts the review loop, and exits.
  It never runs an agent itself. Quiet ticks produce no output, so the loop records
  nothing and costs nothing.
- **One trigger per batch.** `state/triggered` holds the trigger epoch and run id.
  It is fresh for 90 minutes, which is longer than a normal review and shorter than
  the 2h watcher interval. A failed review leaves a stale marker, retried next tick.
- **Ledger is a plain text file.** One SHA per line, append-only. JSON in bash invites
  escaping bugs for no benefit. Decisions live in a committed markdown log.
- **Items come from `gui/CHANGELOG.md`, not commit subjects.** Release commits are
  containers.
- **Collisions are computed, not guessed.** Intersect the commit's file list with
  `git diff --name-only $(git merge-base upstream/main HEAD) HEAD`.
- **The digest is a workflow, not a list.** Every batch gets a commit map and a Mermaid
  flowchart with commit → item → area edges, `requires` and `collides` edges, and the
  production path through `sync/upstream`, checks, PR, and `npx`.
- **Fan-out is automatic only over the hard cap.** The parent computes per-area file
  counts; over 120 files or 4,000 diff lines it posts the general digest, then spawns at
  most four area children with the area prompt. Smaller batches wait for `deep`.
- **Children report by file.** Handoff path is passed in the prompt; the parent reads
  files and never asks children for their transcript.
- **Model resolution is config → fallback → unreviewed.** The child prompt carries the
  resolved provider and model, because spawning already fixed them.
- **Apply is a separate child with a worktree.** It commits to `sync/upstream`, runs the
  repo's checks, and stops. Push and PR are a later, explicit instruction.
- **Threads are permanent.** The loop never archives or deletes a review or child
  thread. `cleanup.sh` stays for manual owner use only.
- **No new dependencies.** Bash, git, gh, room-cli. No jq, no yq, no bats.

## Testing Decisions

Good tests here exercise the scripts' external behaviour on a real git range and assert
on the produced files, not on internal functions. Prior art: the repo's shell-based
nightly smoke tests under `gui/packages/room-runtime/npx/`.

- `collect.sh` against a known range (`HEAD..upstream/main`): asserts one section per
  commit, a changelog block when present, a collision count, and exit 1 on an empty range.
- `watch-upstream.sh`: run twice with a scratch ledger and a fake `room-cli`; first run
  writes `pending.json` and one trigger, second run is silent and does not duplicate
  SHAs or triggers.
- Trigger marker: fresh marker suppresses a second trigger; stale marker retriggers
  once; a failed trigger clears the marker; an empty queue clears pending and marker.
- Ledger writer: mark a SHA, re-run the watcher, assert it is not re-reported.
- Model resolution: given a config with a dead first choice, the resolver emits the
  fallback and marks the area's model in the output.
- Mermaid output: the graph block parses as valid mermaid (balanced brackets, no unquoted
  colons inside labels).
- Prompt contract: empty queue reply, self-rename, workflow graph, production path,
  large-batch fan-out, and no thread archiving.
- Loop wiring: `room-cli loop show auto_edzklb7bvn0` reports `targetThreadId` absent and
  `mode: agent`; `auto_7jb4-woiag4` stores the trigger script.

## Out of Scope

- Any change to upstream or to `davidondrej/cloudroom`.
- Automatic conflict resolution.
- Cloud loops or cloud sandboxes (not signed in, not wanted).
- Publishing to the project issue tracker.
- Rewriting the fork's distribution layer.
- A UI for the ledger.

## Further Notes

- Upstream ships 2–3 release commits a day; 47 of the fork's 95 modified files were
  touched upstream in the last 30 days. Collision counts will grow.
- Antigravity has no models on this machine. Kilo free is primary while OpenCode's
  free tier is rate-limited; OpenCode is the fallback until it resets.
- `room-cli provider models <provider>` is the source of truth for model IDs.
- The watcher loop is `auto_7jb4-woiag4`, every 2 hours; the review loop is
  `auto_edzklb7bvn0`, paused and fresh-thread.
- A loop-created thread cannot create loops. The watcher starts the review loop, and
  review threads can still spawn child threads with `room-cli thread spawn --parent-self`.

## Build map

1. `automations/config.json` — area models + fallback chain.
2. `automations/scripts/ledger.sh` — `add <sha>`, `mark <sha> take|skip|mod:reason`,
   `list`; edits `state/seen.txt` and appends to `decisions.md`.
3. `automations/scripts/plan-areas.sh` — given a range, print area → file count and the
   fan-out verdict against the threshold.
4. `automations/prompts/pass1.md` — review-thread prompt: run `collect.sh`, read
   `pending.json`, produce the digest, never modify the repo.
5. `automations/prompts/area.md` — child prompt: area, file list, handoff path, model,
   collision rule, 15-line summary contract.
6. `automations/prompts/apply.md` — apply child prompt: branch, worktree, checks, commit
   message, stop-before-push rule.
7. `automations/scripts/cleanup.sh` — manual owner cleanup; the loop does not call it.
8. `automations/test/collect.test.sh` — assertions above.
9. Create the fresh review loop:
   `room-cli loop create --project proj_ht6svf2z25 --name "Upstream review"
   --in 24h --disabled --prompt-file automations/prompts/pass1.md
   --provider acp-kilo --model kilo/kilo-auto/free
   --permission-mode full --environment /root/code/npx-Cloudroom`
   (no `--target-thread`; the watcher and Run now both start a new thread).
10. Update the watcher loop snapshot after any script change, and the review loop
    snapshot after any prompt change.
