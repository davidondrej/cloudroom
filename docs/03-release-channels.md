# Release channels — `latest` and `nightly`

This file defines how `npx cloudroom-npx@latest` and
`npx cloudroom-npx@nightly` work, how versions are chosen, and what CI is
allowed to publish.

For the nightly failure, rollback, and known-good tracking procedure, see the
[Nightly release runbook](releases/nightly-runbook.md).

## 1. The two commands

### Stable

```bash
npx cloudroom-npx@latest
```

- Resolves the npm `latest` dist-tag.
- Starts the same launcher as Cloudroom's `room-runtime`.
- Uses the default data folder and ports unless the user overrides them.
- Should be the version a normal user runs.

### Nightly

```bash
npx cloudroom-npx@nightly
```

- Resolves the npm `nightly` dist-tag.
- Built from the fork's `npx` branch after each upstream sync (the sync chain
  checks daily; 03:00 UTC fallback).
- May be unstable.
- Moves independently of `latest`.
- Uses the same smoke gate before publishing.

Both commands are one command in one terminal. `Ctrl+C` stops the server, host
daemon, and provider children.

## 2. npm dist-tags

| Tag | Purpose | Version rule |
|---|---|---|
| `latest` | Stable release | Non-prerelease, for example `0.1.0`. |
| `nightly` | Automated build from `npx` | Prerelease, for example `0.1.1-nightly.123456789.1`. |
| `alpha` / `beta` | Optional later channel | Prerelease only. Not required for v1. |

A dist-tag is only a pointer. It does not change the package contents. If a
stable release is broken, publish a fixed version and move the tag forward;
an emergency backward move is a manual decision, never automatic. For nightly,
follow the forward recovery path in the
[nightly runbook](releases/nightly-runbook.md). Never republish the same
version.

## 3. Versioning

The stable version lives in:

```text
gui/packages/room-runtime/npx/release.json
```

Initial content:

```json
{
  "version": "0.1.0"
}
```

Rules:

- The first stable release is `0.1.0`, not a prerelease, so `@latest` works on
  day one.
- Before a later stable release, bump `release.json` to the next version.
- The nightly version is derived from the stable base:

  ```text
  <major>.<minor>.<patch + 1>-nightly.<GITHUB_RUN_ID>.<GITHUB_RUN_ATTEMPT>
  ```

  Example: base `0.1.0` → `0.1.1-nightly.123456789.1`.
- Nightly versions are not committed to `release.json`. The staging script
  receives the generated version through `--version`.
- Never publish a version that already exists on npm.
- Never use `0.0.0` or `0.0.0-dev` in a published package.

The `prepare-nightly-version.mjs` script implements the derivation. It must:

- read `release.json`,
- validate a `major.minor.patch` semver core,
- require positive integer run id and attempt,
- print only the derived version to stdout,
- exit non-zero with a clear message on invalid input.

## 4. Release flow

```text
local build
  -> source smoke (smoke:boot)
  -> build Rust core
  -> stage dist-publish/
  -> npm pack
  -> basic tarball smoke (install, start, health, shutdown)
  -> upload tarball artifact
  -> lifecycle smoke on Node 22 and Node 24 (non-root)
  -> CI publish exact tarball with `--tag nightly`
  -> verify npm version + `nightly` dist-tag
  -> move `nightly-latest` forward after verification
  -> post-publish health on the exact published version
```

The publish step must use the exact tarball that passed the smoke tests. Do not
rebuild between smoke and publish. A failure opens or updates the
`nightly-failure` issue. The previous version remains available on npm and no
automatic rollback runs.

## 5. CI workflow

The workflow is:

```text
.github/workflows/publish-npx.yml
```

### Triggers

```yaml
on:
  workflow_dispatch:
    inputs:
      npm_tag:
        type: choice
        options: [latest, nightly]
        default: latest
      dry_run:
        type: boolean
        default: true
      approve_latest:
        description: Explicit approval for a stable latest publish
        type: boolean
        default: false
      commit_sha:
        description: Exact 40-character commit SHA to publish (optional)
        type: string
        required: false
        default: ""
      automated:
        description: Set by sync-upstream; skip when nightly-latest already matches
        type: boolean
        default: false
  schedule:
    # Fallback only: the normal path is the sync chain dispatching the exact
    # commit. Stable `latest` has no schedule.
    - cron: "0 3 * * *"
```

The 03:00 UTC schedule is the fallback and publishes `nightly` for real. A
manual run defaults to a dry run so a mistaken click cannot publish.
`commit_sha` pins an exact commit. `automated=true` is set by the sync dispatch
and by scheduled runs; it is what allows the no-op skip.

### Jobs

0. **prepare**
   - Resolve the exact publish target:
     - the `commit_sha` input when supplied (must be a full lowercase
       40-character Git SHA; any other form is rejected),
     - otherwise the current `origin/npx` tip for the 03:00 schedule,
     - otherwise `GITHUB_SHA` for a manual dispatch without `commit_sha`.
   - Validate that the commit exists and is an ancestor of `origin/npx`.
   - Refuse a scheduled or automated run that requests anything except the
     `nightly` channel.
   - For a real `latest` publish, require `workflow_dispatch`,
     `dry_run=false`, `automated=false`, and `approve_latest=true`.
   - Read the lightweight Git tag `nightly-latest`; a 404 means the tag is
     absent, any other API error fails the run.
   - For `nightly`, reject a target that is `behind` or `diverged` from
     `nightly-latest`; the tag only moves forward.
   - Set `skip=true` only when `npm_tag=nightly`, `automated=true`, and
     `nightly-latest` already equals the target.
   - Output `commit_sha`, `short_sha`, `skip`, and `reason`.

1. **build-and-smoke**
   - Check out the exact `needs.prepare.outputs.commit_sha`, never the
     dispatching ref or `GITHUB_SHA`.
   - Skip when `prepare` reports `skip=true`.
   - Set up pnpm from `gui/package.json` (`10.34.9`).
   - Set up Node from `gui/.nvmrc` (`22.23.4`).
   - Run Node/pnpm steps in `gui/` (`working-directory: gui`).
   - `pnpm install --frozen-lockfile`.
   - `pnpm exec turbo run build --filter=room-runtime`.
   - Install Rust 1.89+ and build the core from the repository root:
     `cargo build --release --locked --manifest-path core/Cargo.toml`.
     From `gui/`, the manifest path is `../core/Cargo.toml`.
   - `pnpm --filter room-runtime smoke:boot`.
   - Resolve the version:
     - `latest`: read `npx/release.json`.
     - `nightly`: run `prepare-nightly-version.mjs`.
   - Stage: `node packages/room-runtime/npx/stage-package.mjs --version "$VERSION"`.
   - Pack: `cd packages/room-runtime/dist-publish && npm pack --json`.
   - Run `node packages/room-runtime/npx/smoke-tarball.mjs <tarball>`.
   - Upload the `.tgz` as an artifact.
   - Use `timeout-minutes: 60` and cache pnpm/Cargo.

2. **smoke-nightly**
   - Needs `prepare` and `build-and-smoke`.
   - Check out the same exact target SHA.
   - Download the artifact.
   - Matrix over Node 22 and Node 24.
   - Install the tarball as a non-root user and exercise start, restart, re-run,
     a second instance, stale lock, loopback, browser cache, and shutdown.
   - Upload the lifecycle transcript, logs, and screenshot on failure.

3. **publish**
   - Runs only when `dry_run == false`.
   - Needs `prepare`, `build-and-smoke`, and `smoke-nightly`.
   - Re-runs
     `.github/scripts/nightly-release-gates.sh publish` before doing anything.
     That gate refuses dry runs, scheduled/automated non-nightly channels, and
     a real `latest` without the manual approval inputs.
   - Check out the same exact target SHA.
   - Downloads the exact artifact.
   - Verifies the tarball, version, and provenance before publishing:
     ```bash
     npm publish ./cloudroom-npx-"$VERSION".tgz --tag "$NPM_TAG"
     ```
   - Has `environment: npm-release`.
   - Has `permissions: contents: read, id-token: write` only if using npm
     trusted publishing. For a first release, `NPM_TOKEN` in the
     `npm-release` environment is simpler.
   - Must never print the token.

4. **verify-publish**
   - Needs `prepare` and `publish`.
   - Retries `npm view` until the version and tag are visible.
   - Checks:
     ```bash
     npm view cloudroom-npx@"$VERSION" version
     npm view cloudroom-npx@"$NPM_TAG" version dist-tags
     ```
   - Fails on timeout.
   - After npm verification succeeds, for a real `nightly` publish only, moves
     the lightweight `nightly-latest` Git tag to the exact target SHA with up
     to three attempts and a final read-back.
   - Re-checks the comparison immediately before the move and refuses
     `behind` or `diverged`; a tag already at the target is a no-op.
   - Skips the tag move for `latest` and for dry runs.

5. **post-publish-health**
   - Nightly only, after a real publish and tag move.
   - Downloads the exact published version from npm and reruns the lifecycle
     smoke as a non-root user.
   - Uploads its transcript and logs on failure.

6. **nightly-failure**
   - Runs with `always()` after any failed or cancelled nightly job, including
     post-publish health.
   - Opens or updates the single `nightly-failure` issue with the run URL,
     failed job names, and the failed-job log tail.
   - Never publishes, never moves an npm or Git tag, and never triggers a
     rollback. Stable runs and forks with `ENABLE_NIGHTLY` unset are skipped.

7. **03:00 fallback schedule**
   - Runs the same `prepare` -> build -> smoke -> publish -> verify path.
   - Uses the current `npx` tip as the target.
   - `prepare` skips the run when `nightly-latest` already points at that tip.
   - Never touches `latest`.

### Concurrency

- All nightly publishes share one concurrency group so two runs cannot move the
  `nightly` tag at the same time.
- Stable publishes use a per-run group so they never wait on the nightly cron.

### Repository guard

Scheduled workflows run on forks too. To prevent a fork from publishing, guard
the schedule with a repository variable:

```yaml
if: github.event_name != 'schedule' || vars.ENABLE_NIGHTLY == 'true'
```

Set `ENABLE_NIGHTLY=true` only in the canonical fork. Manual dispatch still
works if the variable is unset.

## 6. Stable publish details

- `latest` must be a non-prerelease version.
- A manual dry run must produce an artifact and pass both smoke paths before a
  real publish is allowed.
- A real `latest` publish requires `workflow_dispatch`, `dry_run=false`,
  `automated=false`, and `approve_latest=true`. The `approve_latest` input is
  the recorded user approval; it is not implied by `dry_run=false`.
- Scheduled and automated runs are refused for `latest` both in `prepare` and
  again in the `publish` gate.
- The first real `latest` publish is T17. It requires:
  - T09 complete,
  - T11–T16 complete,
  - explicit user approval.
- After publishing, run a clean-machine test:
  ```bash
  cd /tmp
  npx --yes cloudroom-npx@latest
  ```
- Verify the app opens on `41886`, no Cloudroom account is required, and
  `Ctrl+C` stops the tree.

## 7. Nightly details

- The normal path is:
  1. `sync-upstream.yml` runs on a 24-hour self-dispatch chain (a manual start,
     then four 5h55m hops; a daily `:15` cron is the backup). It merges
     upstream `main` into `npx`, pushes the merge, and dispatches
     `publish-npx.yml` with `commit_sha=<exact merge SHA>`, `npm_tag=nightly`,
     `dry_run=false`, and `automated=true`.
  2. `prepare` resolves that exact SHA, reads `nightly-latest`, and sets
     `skip=true` when the tag already points at the target. A skipped
     automated nightly finishes green without building or publishing.
  3. `build-and-smoke`, `smoke-nightly` (Node 22 and 24), and `publish` check
     out the same exact target SHA and publish the tested tarball.
  4. `verify-publish` waits for npm, then moves the lightweight `nightly-latest`
     Git tag to the exact target SHA. The tag never moves before npm
     verification and never moves backwards.
  5. If any job fails, `nightly-failure` opens or updates one
     `nightly-failure` issue with the run URL and failed-job log tail. The
     previous version remains available and no automatic rollback runs.
- The fork keeps its own `.github/workflows/`. `GITHUB_TOKEN` cannot push
  workflow-file edits without the GitHub App `workflows` permission, which the
  Actions token cannot be granted, so the sync restores the fork's CI
  workflows before committing. All other upstream files merge normally.
- The 03:00 UTC schedule is a fallback. It targets the current `npx` tip and
  `prepare` skips it when `nightly-latest` already points there.
- The version scheme is unchanged:
  `<major>.<minor>.<patch + 1>-nightly.<runId>.<attempt>`.
- Nightly versions are not committed to `release.json`; there is no version
  commit and no `[skip ci]` commit. The moving Git tag records the published
  commit instead.
- The nightly job uses the same source build, Rust core build, staging, pack,
  and tarball smoke as stable.
- It does **not** run typecheck or the full unit test suite again if the same
  commit already passed them. It may run the focused smoke gate only.
- It publishes with `--tag nightly`.
- It never publishes `latest`.
- `nightly-latest` is a Git tag, not the npm `nightly` dist-tag.
- If a nightly fails before publish, `nightly` stays on the previous working
  build. Do not move the npm `nightly` dist-tag by hand. `nightly-latest` may
  be moved by hand only after verifying npm and only forward to the exact
  published commit, as described in the
  [nightly runbook](releases/nightly-runbook.md).
- The failure issue is the single signal for build, smoke, publish, verify,
  and post-publish-health failures. Older nightly failures are recorded there,
  not used to move tags automatically.
- The post-release "republish nightly after a stable release" job from BB is
  optional for v1. The next scheduled run catches up. Add it later if the user
  wants nightly to be ahead immediately after a stable release.

## 8. Upstream sync

`.github/workflows/sync-upstream.yml` keeps the fork's `npx` branch current
with `davidondrej/cloudroom` `main` and starts the exact-commit nightly chain.
The merge/push/dispatch logic lives in `.github/scripts/sync-upstream.sh`.

- Trigger: a 24-hour self-dispatch chain (four 5h55m hops) started once by a
  manual `workflow_dispatch`. GitHub's scheduler has been dropping or delaying
  scheduled runs since August 2026, so the `15 1 * * *` cron is a backup only;
  the 03:00 UTC publish remains the fallback.
- Clean merge: the workflow commits `Sync upstream Cloudroom <sha> (<date>)`,
  pushes it to `origin/npx`, then dispatches `publish-npx.yml` with
  `commit_sha=<exact merge SHA>`, `npm_tag=nightly`, `dry_run=false`, and
  `automated=true`.
- Upstream already current: if `nightly-latest` equals `HEAD`, the sync stops
  without dispatching. If the tag is missing or stale, it dispatches the exact
  current `HEAD` to heal a failed or rolled-out publish.
- Tag recovery: a missing tag or a publish that failed before tagging is
  retried by the next sync cycle; the merge is already pushed, so no data is
  lost.
- Conflict: the workflow aborts the merge, lists the conflicting files in the
  job summary, opens or updates the `Upstream sync conflict` issue with the
  `upstream-sync` label, and exits without pushing or dispatching. The nightly
  stays on the previous `npx` and npm state until a human resolves the
  conflict.
- A manual dispatch defaults to `dry_run: true`: it creates the merge commit
  locally and stops before pushing or dispatching. Scheduled runs push and
  dispatch.
- `ENABLE_NIGHTLY != true`: the sync may still merge and push, but never
  dispatches a publish.
- Permissions are `contents: write` (push), `issues: write` (conflict issue),
  and `actions: write` (dispatch through the GitHub API). The sync uses
  `GITHUB_TOKEN`; it never needs a PAT and never force-pushes or resolves
  conflicts automatically.
- One `sync-upstream` concurrency group queues scheduled and manual runs so
  they never race.

## 9. Security

- Never commit an npm token.
- Prefer npm trusted publishing (`id-token: write`) when the npm account is
  ready. Otherwise use `NPM_TOKEN` stored in the `npm-release` environment.
- Only the publish job gets the token or OIDC permission.
- Pin GitHub Actions by SHA or version, matching the versions already used in
  `reference/cloudroom/.github/workflows/`.
- Do not publish from WSL2, a laptop, or a local shell.
- Do not upload build artifacts that contain secrets.

## 10. Failure handling

- If the build fails, no publish.
- If `smoke:boot` fails, no publish.
- If the basic tarball smoke fails, no publish.
- If the Node 22/24 lifecycle smoke fails, no publish.
- If `publish` fails, no tag move.
- If the npm publish succeeds but verification times out, no tag move. Do not
  republish the same version. Wait for registry propagation, then move
  `nightly-latest` to the exact target manually after verifying the version, or
  let a later run publish a new run-id version.
- If the tag update fails after npm verification, npm is live and the tag is
  stale. Verify npm and move `nightly-latest` forward to the exact target
  manually before the next sync cycle, otherwise the next run will publish a
  duplicate version.
- If post-publish health fails after verification and the tag move, npm
  `nightly` and `nightly-latest` may already be on the failing build. The
  failure issue records it; recovery is publishing a fixed nightly forward.
  This ordering risk is documented in the nightly runbook.
- Every nightly failure opens or updates one issue titled
  `Cloudroom nightly pipeline failed` with the `nightly-failure` label. Use its
  run URL and failed-job logs as the starting point. The previous version
  remains available and no automatic npm or Git-tag rollback runs. Stable
  `latest` is never touched.
- See the [nightly release runbook](releases/nightly-runbook.md) for the
  known-good nightly record and the forward recovery procedure.
- If the sync cannot dispatch the publish, it exits non-zero and the next
  sync cycle retries because the tag is still stale. The merge is already
  pushed, so nothing is lost.
- `prepare` rejects a target that is `behind` or `diverged` from
  `nightly-latest`; the tag never moves backwards. If a backward move is
  required for recovery, stop and inspect npm first.
- If a published version is broken, publish a new patch and move `latest` to it.
  Moving a tag back to an older version is allowed as an emergency action; record
  it in `STATUS.md`.

## 11. Commands for verification

```bash
REPO=vineetshaw2008-bot/npx-Cloudroom
npm view cloudroom-npx version dist-tags --json
npm view cloudroom-npx@latest version
npm view cloudroom-npx@nightly version
gh api "repos/$REPO/git/ref/tags/nightly-latest" --jq '.object.sha'
gh run list --repo "$REPO" --workflow sync-upstream.yml --limit 5 \
  --json databaseId,event,status,conclusion,createdAt,headSha,url
gh run list --repo "$REPO" --workflow publish-npx.yml --limit 5 \
  --json databaseId,event,status,conclusion,createdAt,headSha,url
npx --yes cloudroom-npx@latest
npx --yes cloudroom-npx@nightly
```

The first five commands are safe. The last two start the app; run them in a
clean temp directory so the npm cache does not hide an install problem.

## 12. First release checklist

- [ ] T08 dry run is green and the artifact is downloadable.
- [ ] T09 publish job exists and the dry-run path is unchanged.
- [ ] T10 nightly derivation is tested.
- [ ] T11 WSL2 artifact test passes.
- [ ] T12 OpenCode completes one turn.
- [ ] T13 no Cloudroom login is required.
- [ ] T14 memory numbers are recorded.
- [ ] T15 npm 12 behavior is documented.
- [ ] T16 README is accurate.
- [ ] User approves the first publish.
- [ ] `release.json` is `0.1.0`.
- [ ] CI publishes the exact tested tarball with `latest`.
- [ ] `npm view cloudroom-npx@latest version` is `0.1.0`.
- [ ] A clean `npx cloudroom-npx@latest` starts and stops cleanly.
- [ ] T18 confirms nightly works and `latest` was not moved by nightly.
