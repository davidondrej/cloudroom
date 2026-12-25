# Agent start: nightly lifecycle smoke

The nightly lifecycle harness is `smoke-nightly.mjs`, which requires Linux x64
like the published package. It installs a packed `cloudroom-npx` tarball and
exercises startup, local-trust auth, ownership, restart, stale reclaim, the
loopback lock, the browser `hello` regression, and shutdown.

Run it as a normal user from the repository root:

```bash
node gui/packages/room-runtime/npx/smoke-nightly.mjs \
  [--keep] [--artifacts-dir <path>] \
  /path/to/cloudroom-npx-<version>.tgz
```

The final success line is:

```text
PASS [<elapsed>s] nightly lifecycle smoke completed
```

Every phase prints a `PASS [<elapsed>s] ...` line. On failure the harness keeps
the temp root, prints the launcher/server log tails and transcript path, and
prints the exact reproduction command.

The harness refuses `uid 0`. Run it as a normal user; `CLOUDROOM_SMOKE_ALLOW_ROOT=1`
is a test-only override for disposable containers and is never release proof.
The browser phase needs Playwright and Chromium and prints `SKIP [...] browser`
locally when they are unavailable. CI sets `CLOUDROOM_SMOKE_REQUIRE_BROWSER=1`
so the same condition fails the release gate.

See [README.md](README.md#lifecycle-smoke-nightly-validation) for the full
command, expected PASS lines, Playwright setup, and how CI runs the harness on
Node 22 and Node 24 before publish and again against the exact published
version.
