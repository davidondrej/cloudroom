# 0001 — Local-first upstream tracking, no blind merge

Date: 2026-12-06
Status: accepted

## Context

The fork merged `davidondrej/cloudroom` `main` into `npx` every 24 hours and
published nightly. Upstream ships 2–3 commits a day, mostly release bumps. The fork
carries ~13.8k lines of its own across 95 files, and 47 of those files were touched
upstream in the last 30 days. The owner cannot review what already merged, and does
not want upstream product decisions applied to the distribution layer without a look.

## Decision

1. Upstream is mirrored locally and reviewed commit by commit. Nothing merges into
   `npx` automatically.
2. Pass 1 summarises every new commit from metadata only and clusters it. Pass 2
   deep-reads only clusters the owner selects.
3. Approved items land on `sync/upstream` in an isolated worktree. Pushing to the
   fork and opening the PR are separate, explicit owner instructions.
4. The scheduled `sync-upstream.yml` merge is disabled; `workflow_dispatch` remains.

## Consequences

- The fork can fall behind upstream by design. That is accepted: review latency is
  preferred over unreviewed product changes.
- Every item needs a decision from the owner. The automation's job is to make that
  decision cheap, not to make it.
- Conflict resolution stays manual. The 47-file overlap is expected to grow, and
  automatic resolution would hide exactly the cases that need a human.
