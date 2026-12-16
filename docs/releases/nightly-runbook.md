# Nightly release runbook — `cloudroom-npx@nightly`

This runbook covers the automated nightly channel only. Stable
`cloudroom-npx@latest` is manual, requires explicit approval, and is out of
scope here. Remote/mobile access is also out of scope.

For the channel overview and version rules, see
[`docs/03-release-channels.md`](../03-release-channels.md).

## Nightly flow

```text
sync-upstream (24h self-dispatch chain, 01:15 UTC cron backup)
  |
  +-- merge upstream main into npx
  |     conflict -> abort, keep npx unchanged, open/update upstream-sync issue
  |                 with the run URL and conflicting files; no publish
  |
  +-- clean -> push merge commit -> dispatch publish-npx.yml with
        commit_sha=<exact merge SHA>, npm_tag=nightly, dry_run=false,
        automated=true
              |
              v
publish-npx (nightly)
  |
  +-- prepare: validate exact 40-char SHA, ancestry, channel, and tag direction
  |     nightly-latest behind/diverged -> refuse; tag == target -> no-op
  |
  +-- build-and-smoke: checkout exact SHA, build, pack, basic tarball smoke
  +-- smoke-nightly (Node 22 and 24): install the packed tarball as a non-root
  |     user and exercise start/restart/re-run/second instance/stale lock/
  |     loopback/browser-cache/shutdown
  +-- publish: re-validate the gate and tamper checks, publish the tested
  |     tarball with `--tag nightly`
  +-- verify-publish: wait for the exact version and the `nightly` dist-tag,
  |     then move `nightly-latest` forward only (ahead/identical)
  +-- post-publish-health: download the exact published version and rerun the
  |     lifecycle smoke
  +-- nightly-failure: on any failure, open/update one `nightly-failure` issue
        with the run URL, failed jobs, and failed-job log tail
```

`nightly-latest` is a lightweight Git tag that records the commit that is live
on npm `nightly`. It is not the npm dist-tag. It moves only after npm
verification and never moves backwards.

## Release gates

| Gate | Contract |
|---|---|
| Exact commit | `prepare` accepts only a full lowercase 40-character SHA, requires it to exist, and requires it to be an ancestor of `origin/npx`. Build, smoke, publish, and health all check out that SHA. |
| Sync conflict | The merge is aborted, nothing is pushed, the `upstream-sync` issue is opened or updated with the run URL and conflicting files, and publish is never dispatched. |
| Tag direction | `ahead` and `identical` are allowed. `behind` and `diverged` are refused in `prepare` and again immediately before the tag move. |
| Nightly smoke | The packed tarball must pass the lifecycle smoke on Node 22 and Node 24 as a non-root user before publish. |
| Publish | The exact tested tarball is published with `--tag nightly`; stable `latest` is refused for scheduled or automated runs. |
| Verify | The exact version and the `nightly` dist-tag must be visible on npm before the tag move. |
| Stable | `latest` requires `workflow_dispatch`, `dry_run=false`, `approve_latest=true`, no `automated` flag, and the protected `npm-release` environment. |
| Failure | A nightly failure opens/updates one labeled issue. The previous version remains available and no automatic npm or Git-tag rollback runs. |

The pure decisions live in
[`.github/scripts/nightly-release-gates.sh`](../../.github/scripts/nightly-release-gates.sh)
and are tested by
[`gui/packages/scripts/test/nightly-release-gates.test.ts`](../../gui/packages/scripts/test/nightly-release-gates.test.ts).

## Known-good nightly

Record each nightly that has a green publish, tag, and post-publish health run.
The table is the conscious rollback reference; do not infer it from the moving
tag alone.

| Date (UTC) | Version | Run URL | Commit | `nightly-latest` | Notes |
|---|---|---|---|---|---|
| _pending_ | _pending first green nightly after this runbook_ | _pending_ | _pending_ | _pending_ | Placeholder: fill from the green `publish-npx` run and verify with `npm view`. |

To add a row, use the values from the green run:

- version: `npm view cloudroom-npx@nightly version`
- run URL: the `publish-npx` workflow run that published it
- commit: the run's exact `commit_sha` / `nightly-latest` target
- `nightly-latest`: `gh api repos/<owner>/<repo>/git/ref/tags/nightly-latest --jq '.object.sha'`

## Failure handling

A failed nightly build/smoke/publish/verify/health run:

1. For any failure before publish, keeps the previous npm `nightly` version and
   the previous `nightly-latest` target. A failure after `npm publish` can
   already have moved `nightly` and, after verification, `nightly-latest`; the
   previous version stays available on npm but is not restored automatically.
   Failed jobs never publish a rollback or move a tag backwards.
2. Opens or comments on the single issue titled
   `Cloudroom nightly pipeline failed` with the `nightly-failure` label. The
   body links the run, names the failed jobs, and includes the failed-job log
   tail when Actions logs are readable.
3. Uploads the lifecycle transcript, launcher/server logs, and browser
   screenshot as a run artifact when the failure is in a smoke or health job.
4. Leaves stable `latest` completely untouched.

Start from the issue's run URL. Reproduce locally with the packed tarball and
the exact commit:

```bash
node gui/packages/room-runtime/npx/smoke-nightly.mjs \
  --artifacts-dir /tmp/cloudroom-nightly-failure \
  /path/to/cloudroom-npx-<version>.tgz
```

The harness must run as a normal user. Do not use root. Do not dispatch a
workflow, publish, or move a tag while diagnosing.

## Rollback and recovery

The supported recovery is forward:

1. Fix the problem on `npx`.
2. Let the sync chain publish a new nightly, or dispatch `publish-npx.yml` with
   `npm_tag=nightly`, `dry_run=false`, and the exact fixed `commit_sha`.
3. Wait for the npm version/dist-tag verification and the post-publish health
   job to pass.
4. Confirm `nightly-latest` points at the fixed commit.

`nightly-latest` never moves backwards. If npm verification passes but the tag
move fails, a maintainer may move `nightly-latest` forward manually to the exact
published commit after verifying npm, then record the manual move and the run
URL. Do not move it to an older commit.

Do not run an automatic rollback. An emergency manual npm dist-tag change is a
separate human decision; if one is ever made, record the version, tag, run URL,
and reason in the issue and in the known-good table. The default path remains:
publish a fixed nightly and leave the previous one documented.

Stable `latest` is not part of this rollback path. Do not publish or move
`latest` from this runbook.

## Residual risk: tag before health

The spec order is `verify -> move nightly-latest -> post-publish health`. That
means a green npm verification followed by a failed health check can leave npm
`nightly` and `nightly-latest` on a build that only fails the deeper lifecycle
checks. This is a known, accepted risk for this ticket, not an invitation to
change the order unilaterally. The failure issue is the signal; the recovery is
a fixed nightly published forward. If the order is changed later, update the
workflow, tests, and this runbook together.

## Verification commands

These are read-only:

```bash
npm view cloudroom-npx version dist-tags --json
npm view cloudroom-npx@nightly version
gh api repos/<owner>/<repo>/git/ref/tags/nightly-latest --jq '.object.sha'
gh run list --repo <owner>/<repo> --workflow publish-npx.yml --limit 5 \
  --json databaseId,event,status,conclusion,createdAt,headSha,url
gh issue list --repo <owner>/<repo> --label nightly-failure --state all
```

## Out of scope

- Stable `latest` releases and their approval ceremony (documented separately
  in [`docs/03-release-channels.md`](../03-release-channels.md)).
- Remote/mobile access, LAN exposure, public tunnels, and hosted accounts.
- Automatic rollback of npm dist-tags or Git tags.
- Changing the spec's publish/health order in this ticket.
