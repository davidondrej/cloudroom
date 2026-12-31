# Daily dependency and CLI update checks

This is maintainer-only automation. It does not change the landing page,
release a customer runtime, alter local provider settings, or start a
deployment. See [dependency and CLI maintenance #148](https://github.com/getwinharris/agency/issues/148),
[Cloud agent readiness #146](https://github.com/getwinharris/agency/issues/146)
and [Cloudroom integration #147](https://github.com/getwinharris/agency/issues/147).

## Dependency pull requests

[Dependabot](https://docs.github.com/en/code-security/reference/supply-chain-security/dependabot-options-reference)
checks the GUI pnpm workspace, standalone Admin starter npm lockfile, Core Cargo
lockfile, GitHub Actions, and the dynamic pilot Dockerfile every day after the
configuration is on the default branch. Routine minor and patch updates are
grouped separately per relevant workspace; major versions remain separate. A
minor or patch version is not approval to merge. Preserve deterministic
lockfiles, existing pnpm freshness and install-script policies, immutable
action pins, and ordinary CI, review and rollout gates.

The vendor-only Cloudroom baseline, GUI toolchain pins in workflows, custom
first-party `deploy/web.Dockerfile`, Compose/image compatibility, and unlocked
`core/integrations/bb` package are follow-up coverage, not verified automation
in this change. In particular the production web image is not a pilot image.
Do not assume an update job covers a custom manifest or that a job on a fork
created a PR until observed in that repository's Dependabot logs.

## CLI update audit

The separate read-only Actions workflow checks the exact 12 products represented
by the right side of the diagram. The key icon denotes credentials, not a
package. It queries only fixed public metadata sources, no artifact downloads,
installer, executed prompts, user credentials, secrets, or live/staging
connections. Its output distinguishes unpinned releases, candidates, matching
or newer approved pins, feed failures, and unverified sources. A failed
transport or malformed response blocks the audit result for that feed; it
never falls back to executing a package. GitHub Actions schedules run from the
default branch; inspect the workflow summary for the evidence.

The verified metadata mappings are OpenAI Codex, Claude Code, current native
Kimi Code, Pi, OpenClaw, Hermes Agent, current Kilo Code, and GitHub Copilot CLI.
Cursor and Grok Build need confirmed stable machine-readable feeds for their
actual vendor CLI. ZCode's desktop release is not a standalone CLI release.
OpenCode V1 and V2 share an executable name but the vendor documents breaking
changes; confirm the Agency ACP compatibility and selected release lineage
before tracking an upgrade path. The audit lists all four as holds along with
their vendor docs. A release observation does not verify bapX compatibility or
deployment for any product.

Run the deterministic fixtures:

```sh
node --test gui/apps/cli/scripts/repository-update-audit.test.mjs
```

Run a read-only metadata check, where public source access is authorized:

```sh
node gui/apps/cli/scripts/repository-update-audit.mjs
```

An operator can compare against a locally maintained list of explicitly approved
pins with `--pins FILE` (JSON object, e.g. `{"codex":"1.2.3"}` as a format
example, not an actual pin). The scheduled workflow has no pins and makes no
claim about deployed versions. Before promoting an actual candidate, confirm
vendor provenance and checksum where available, then use a disposable supported
host for platform, version, auth and benign task canary checks. Keep the old
known-good pin and rollback path until a reviewed rollout has been verified.
Do not use this audit to feed the existing opt-in host provider auto-installer.

## bapX upstream sync preflight

Fetch the two refs in an isolated checkout, then run:

```sh
git fetch --no-tags origin main
git fetch --no-tags upstream main
node gui/apps/cli/scripts/repository-upstream-preflight.mjs origin/main upstream/main
```

Use the existing integration PR from #147. The command reports pinned commit
IDs, divergence, conflicts, overlapping paths, and bapX surfaces touched by
upstream. It does not fetch refs, switch branches, edit the working tree,
update refs, or push. Git can write temporary merge objects and may hydrate
missing blobs in a partial clone. Exit 0 means Git
could merge the trees, 1 means conflicts, and 2 means the check could not run.
Clean text merges are not approval: check touched bapX surfaces, especially
report routing, consent, account boundaries, package identity and deploy inputs.

On a busy sync, reconcile current Agency main into the reviewed candidate
first. Take upstream release commits in order, with focused regression tests
at each stage, and keep genuine merge ancestry rather than squashing the
integration. Preserve bapX-specific implementation behind small explicit
interfaces; never use a blanket ours/theirs driver. Record each intentionally
deferred upstream change and its later acceptance test. Resolve GitHub
reporting changes as one coherent UI, RPC and test set rather than accepting
individual conflicting files blindly.
