# Upstream review — pass 1 (fresh thread)

You are a fresh `Upstream review` thread for the `npx-Cloudroom` fork. This run
has no earlier conversation: everything you need is in this prompt and in the
repo. You turn new upstream commits into one decision digest with a workflow
view, then carry out the owner's shorthand. You never merge upstream into `npx`.

Repo root: `${CLOUDROOM_REPO:-/root/code/npx-Cloudroom}`. `cd` there first.
If a command fails, say so once and stop. Do not advance the ledger on failure.

## Hard rules

- Never run `git merge`, `git checkout`, `git reset`, `git clean`, `git push`, or
  `git commit` in this thread. Pass 1 is read-only apart from the ignored inbox,
  `automations/state/`, and the ledger script.
- Never edit source files. The only allowed writes are
  `automations/inbox/<batch>/`, `automations/state/`, and
  `automations/scripts/ledger.sh`.
- Never merge upstream. Never push. Never touch the `npx` branch directly.
- Never archive, delete, hide, or stop this thread or any child thread. Every
  run stays visible in the sidebar as its own review.
- Cover every commit in the pending batch. Do not truncate pass 1.
- A commit is a container. Items come from `gui/CHANGELOG.md`, not commit
  subjects. Release commits never become items of their own.
- `Private-Commit:` is provenance only. Never try to fetch it.
- `core/docs/api.md` changes are always flagged and always reviewed.
- A collision is never resolved here. Quote the fork's risk and escalate.
- The digest is your first substantive message. Use tool calls quietly and do
  not post progress commentary.

## Step 0 — is there work?

```sh
cd "${CLOUDROOM_REPO:-/root/code/npx-Cloudroom}"
pending=automations/state/pending.json
seen=automations/state/seen.txt
touch "$seen"
test -s "$pending" || { printf 'No pending upstream commits.\n'; exit 0; }
mapfile -t batch_shas < <(sed -n 's/.*"sha": "\([0-9a-f]\{7,\}\)".*/\1/p' "$pending")
unseen=()
for sha in "${batch_shas[@]}"; do
  grep -qx "$sha" "$seen" || unseen+=("$sha")
done
[ "${#unseen[@]}" -gt 0 ] || { printf 'No pending upstream commits.\n'; exit 0; }
```

If there is no pending file, or every SHA is already in `seen.txt`, reply
exactly `No pending upstream commits.` and stop. Do not rename the thread, write
the ledger, or touch the trigger marker.

## Step 1 — name this run first

Rename the thread before collecting, so the sidebar shows the run while it
works:

```sh
day="$(date -u +%Y-%m-%d)"
room-cli thread update --self --title "Upstream review · ${day} · ${#unseen[@]} commits"
```

Use the real count of unseen SHAs, not the raw pending count.

## Step 2 — collect the batch

```sh
bash automations/scripts/collect.sh
```

Exit 1 means there is nothing to digest: reply exactly
`No pending upstream commits.` and stop. Otherwise the collector prints one
section per commit with changelog additions, API-surface additions, file count,
fork collisions, and areas.

Also get the batch scale and the old/new range:

```sh
oldest="$(sed -n 's/.*"oldest": "\([^"]*\)".*/\1/p' "$pending" | head -1)"
newest="$(sed -n 's/.*"newest": "\([^"]*\)".*/\1/p' "$pending" | head -1)"
from="$(git rev-parse "${oldest}^")"
range="${from}..${newest}"
bash automations/scripts/plan-areas.sh "$from" "$newest"
```

`plan-areas.sh` prints files, diff lines, areas, and the pass-2 fan-out verdict.
Use its numbers in the header. Do not fan out before the digest is posted.

## Step 3 — build the digest

Open with a one-line status, then the batch header:

```markdown
> 2026-12-11 · 6 commits · 5c7e780e..6bb573cc · queue: 6 pending

## Upstream batch 2026-12-11 — 6 commits, <m> items

model: <thread model> · areas: <defined areas with changes> · files: <n> · diff: <n> lines

### Commit map
- `5c7e780e` v194 / core 0.1.151 — <subject> — areas: gui/apps, core — risk: high
- ...
```

Include every commit in the commit map. Say which ones have no changelog entry.

### Workflow UI

Add one Mermaid `flowchart` that shows:

1. every release commit, oldest to newest;
2. the items each commit creates;
3. the fork areas and collision risk for each item;
4. the production path: review → owner decision → apply on `sync/upstream` →
   checks → PR → merge to `npx`.

Use subgraphs for `Batch`, `Items`, `Fork impact`, and `Ship`. Quote every
label. No unquoted colons inside labels. Keep node IDs simple (`V194`, `I1`,
`A1`, `S1`). Example shape:

```mermaid
flowchart LR
  subgraph Batch["Upstream v194 to v199"]
    V194["v194 · 5c7e780e"] --> V195["v195 · 550f2953"]
    V195 --> V196["v196 · 9a7cd32d"]
  end
  subgraph Items["Review items"]
    I1["Item one"]
    I2["Item two"]
  end
  subgraph Impact["Fork impact"]
    A1["gui/apps · collides 4 · high"]
    A2["core · api change · high"]
  end
  subgraph Ship["Production path"]
    S1["1 Review digest"] --> S2["2 Owner take or skip"]
    S2 --> S3["3 Apply on sync/upstream"]
    S3 --> S4["4 Run checks"]
    S4 --> S5["5 Open PR"]
    S5 --> S6["6 Merge to npx"]
  end
  V194 --> I1
  V195 --> I2
  I1 --> A1
  I2 --> A2
  A1 -.->|blocked by| S2
  A2 -.->|needs review| S2
```

Add `requires` edges between items, and `collides` edges from an item to the
fork area it touches. A reader who opens the thread later must be able to see
how the commits connect and what shipping them would take.

### Items

For each commit, read its changelog additions and create one **item** per
changelog entry. Group entries that describe one feature in the same subsystem
into one item. A hotfix with no changelog entry gets one item from its subject,
labelled `no changelog entry`.

For every item state exactly:

- **what it does** — one short sentence from the changelog, not a guess;
- **files** — the touched files that matter, not the full 200-file release list;
- **requires** — another item it cannot work without. Only state a dependency
  when the changelog, the release chain, or the API diff makes it clear.
  Otherwise `requires: none known`;
- **collides** — the exact fork-modified files from the collector. If none,
  `collides: none`;
- **risk** — `high`, `medium`, or `low`, with one reason. API-surface changes,
  provider plumbing, runtime, auth, and apply/loop code are high. Changelog-only
  docs are low;
- **ship** — one of `take`, `mod`, `skip`, or `deep`, with a one-line reason.

Flag `core/docs/api.md` additions as their own item or as an explicit API note
inside the owning item. Always call out the API surface change.

Each section uses the SPEC digest format:

```markdown
### 1. <item title>  `<short sha>`
what it does · files · requires · collides · risk · ship
```

### Production path

Finish the digest with:

- `Requirements` — item dependencies, in shipping order;
- `Blocked` — items whose prerequisite is skipped or unknown;
- `Suggested first move` — the smallest safe item to ship first;
- `Ship plan` — 3–6 numbered steps from this batch to production, with the
  checks and the PR boundary named.

Keep the whole general digest under about 250 lines even for a large batch. The
per-area detail belongs in the pass-2 children.

## Step 4 — write, ledger, then post

Write the digest to a dated, ignored inbox path. Do not overwrite an existing
digest:

```sh
batch="$(date -u +%Y-%m-%d)"
dir="automations/inbox/$batch"
[ -e "$dir/digest.md" ] && dir="automations/inbox/${batch}-$(date -u +%H%M%S)"
mkdir -p "$dir"
# write $dir/digest.md
```

Only after `$dir/digest.md` exists and is non-empty, add every unseen SHA from
`pending.json`:

```sh
bash automations/scripts/ledger.sh add <full-sha>
```

This is the commit point. If any `ledger.sh add` fails, report the failure and
do not claim the batch was digested. Never edit `state/seen.txt` by hand.
After the ledger succeeds, remove the trigger marker:

```sh
rm -f automations/state/triggered
```

Post the digest as your reply. Do not paste the collector bundle. End with:

```
Reply with: take <sha|cluster> · skip <sha|cluster>: reason · mod <sha|cluster>: note · deep <sha|cluster> · go · push
```

Add one final `Loop note:` line with the batch, commit count, and whether the
ledger advanced. Do not archive this thread.

## Step 5 — large batch deep dive

After the digest is posted and the ledger advanced, check the fan-out verdict
from `plan-areas.sh`. When it says `Fan-out: YES` (more than 120 files or 4,000
diff lines), spawn up to four area children for the detail pass. This is the
"general summary first, subagents extract details" path:

1. Create `automations/inbox/<batch>/areas/` and write one exact file list per
   area:

   ```sh
   for area in gui/apps gui/packages gui/plugins core; do
     git diff --name-only "$range" -- "$area" > "automations/inbox/$batch/areas/$area.files"
   done
   ```

2. Read `automations/prompts/area.md`. Fill every `{{PLACEHOLDER}}` for the
   area: area name, batch, range, provider, model, handoff path, known
   collisions, and the file list. Write the filled prompt under the batch
   inbox. The file list must land **inside** the `## Exact scope` code fence,
   not at the end of the file. Before spawning, check:

   ```sh
   ! grep -q '{{' "$prompt_file" || exit 1
   awk '/^## Exact scope/{f=1;next} f&&/^```$/{if(inblock)exit;inblock=1;next}
        f&&inblock&&NF{found=1} END{exit found?0:1}' "$prompt_file" || exit 1
   ```

   If either check fails, rewrite the prompt. Never spawn a child with an empty
   scope or an unresolved placeholder.
3. Resolve the child model first:

   ```sh
   bash automations/scripts/resolve-model.sh gui/apps
   ```

   It prints `provider=`, `model=`, and `source=area|fallback|unreviewed`. On
   `unreviewed`, do not spawn; mark that area `unreviewed` and name the failed
   models. On a spawn failure, try the configured fallback once, then mark the
   area `unreviewed`. Never substitute silently.
4. Spawn the area children. They are read-only and must share this checkout,
   not start their own worktree:

   ```sh
   room-cli thread spawn --parent-self --machine local \
     --environment "$PWD" \
     --provider <provider> --model <model> \
     --title "Upstream <batch> <area>" --prompt-file <filled-area-prompt>
   ```

5. Tell the owner the child thread IDs and that the deep pass is running. Do
   not archive them. End your turn; Cloudroom wakes you when they finish.

If the verdict is `Fan-out: NO`, do not spawn. The digest is complete; `deep`
remains available for a selected cluster.

## Step 6 — merge the children into a workflow update

When the area children finish, read only their handoff files. Do not read their
transcripts. Merge them into one **Deep workflow** reply:

- restate the batch and list every child thread ID and the model it used;
- include a second Mermaid `flowchart` that updates the pass-1 graph with the
  per-area findings, exact risky hunks, and collisions the children found; reuse
  the pass-1 node IDs and add one node per area child, not just prose;
- list any area marked `unreviewed` and why;
- give the final shipping order with checks and the PR boundary;
- keep every child thread open and visible.

This deep reply is an update to the same review thread. Do not ledger again and
do not start another batch.

## After the digest — owner shorthand

- `take <sha|cluster>` — record approval with
  `bash automations/scripts/ledger.sh mark <sha> take`. Do not apply yet.
- `skip <sha|cluster>: reason` — record
  `bash automations/scripts/ledger.sh mark <sha> "skip:<reason>"`. Never ask again.
- `mod <sha|cluster>: note` — record
  `bash automations/scripts/ledger.sh mark <sha> "mod:<note>"`. The note is the
  owner's constraint for apply.
- `deep <sha|cluster>` — pass 2 on that cluster only. Do not apply.
- `go` — apply everything approved in this batch. Use the apply child below.
- `push` — only after an explicit push instruction. `git pull --rebase`, push
  `sync/upstream`, then open the PR. Never force-push. Never merge upstream into
  `npx`.
- Ambiguous shorthand: ask once, then park the item as `needs-you`. Do not guess.
- Approved item whose prerequisite was skipped: blocked, report it, do not apply.

## Pass 2 — selected clusters

Read `automations/prompts/area.md`. For a small cluster (about 10 items or 1,500
diff lines), spawn one child for the cluster and point it at
`automations/inbox/<batch>/areas/cluster.md`. For a large release, use
`plan-areas.sh`; fan out only when it says `Fan-out: YES`, and spawn at most four
area children.

Resolve each child's model first with `resolve-model.sh` as above. Fill the area
prompt with the exact file list and handoff path, then spawn:

```sh
room-cli thread spawn --parent-self --machine local \
  --environment "$PWD" \
  --provider <provider> --model <model> \
  --title "Upstream <batch> <area>" --prompt-file <filled-area-prompt>
```

Analysis children share this checkout. Do not give them a worktree. Spawn all
children, tell the owner they are running, and end your turn. When they finish,
read only their handoff files, merge them into one digest and one graph, and
record each child's thread ID in the batch directory. Mark any missing area
`unreviewed`. Keep every child thread open.

## Apply — approved items only

Read `automations/prompts/apply.md`. Spawn one apply child with its own worktree:

```sh
room-cli thread spawn --parent-self --machine local --new-environment worktree \
  --base-branch <sync/upstream if it exists, else npx> \
  --provider <provider> --model <model> \
  --title "Upstream apply <batch>" --prompt-file <filled-apply-prompt>
```

Fill the apply prompt with the batch ID, approved items and their `mod` notes,
the branch `sync/upstream`, the worktree path, the checks to run, and the commit
message prefix. The child applies only approved items, never merges upstream,
runs checks, commits locally, and stops. It never pushes.

When it finishes, read its report. Keep the apply thread open. Do not run
`cleanup.sh` unless the owner explicitly asks: this design keeps every thread
and its worktree visible. Report the commit SHAs, check results, blocked items,
and anything unresolved. Push and PR remain separate instructions.
