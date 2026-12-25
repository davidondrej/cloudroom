# cloudroom-npx

Run Cloudroom locally with one command.

## Quick start

Stable channel (recommended):

```bash
npx cloudroom-npx@latest
```

Nightly channel, built from the latest synced `npx` branch:

```bash
npx cloudroom-npx@nightly
```

Wait for the ready block, then open the `app` URL it prints, for example:

```text
app    http://127.0.0.1:41886
```

By default, npx trusts browsers and local processes on this machine's loopback
connection, so the bare URL opens the app with no login, cookie, or caller
token. A request from another machine is still refused. Set
`ROOM_CALLER_AUTH=required` (or the legacy `BB_CALLER_AUTH=required`) to restore
the one-time caller-proof flow; the ready block then prints an `open` URL such
as `http://127.0.0.1:41886/auth/browser?id=...&claim=...`. That URL sets the
`cloudroom_caller` cookie and expires about 30 seconds after it is printed;
restart the launcher for a fresh one.

## Commands

`start` (the default) is the only command that needs the full launch config.
It resolves channel defaults, the loopback bind lock, ports, and the data
folder, then starts the server and host daemon.

```bash
npx cloudroom-npx@nightly status
npx cloudroom-npx@nightly status --json
npx cloudroom-npx@nightly version
npx cloudroom-npx@nightly url
npx cloudroom-npx@nightly open
npx cloudroom-npx@nightly stop
npx cloudroom-npx@nightly help
```

`status` reads the runtime record and prints the state (`running`, `stale`,
`stopped`, or `unreadable`), version, channel, app URL, data folder, server and
host-daemon ports, auth mode, PID, launch id, and record path. It exits 0 only
when the instance is running. The human output is stable enough to paste into a
bug report; use `--json` for scripts:

```json
{
  "state": "running",
  "version": "0.1.1-nightly.42.1",
  "channel": "nightly",
  "url": "http://127.0.0.1:42886",
  "dataDir": "/home/you/.cloudroom-npx-nightly",
  "serverPort": 42886,
  "daemonPort": 42887,
  "authMode": "local",
  "pid": 12345,
  "launchId": "…",
  "recordPath": "/home/you/.cloudroom-npx-nightly/room-runtime.json"
}
```

`stale` means a record exists but its process or health check no longer
matches; `unreadable` means the record is corrupt. With no record, the state is
`stopped`; the runtime fields are `null` and `version` falls back to the
installed package. Unknown values are `null` in JSON and `-` in human output.
`authMode` is `local`, `required`, or `null`. `version` and `--version` print
`<package version> (<channel>)` without reading the data folder or ports.
`help`, `--help`, and `-h` print usage and exit without resolving config.

`url` prints the URL; `open` also hands it to your browser. In local-trust mode
that is the bare app URL. In required mode both print a fresh proof URL you can
paste into a browser. If Cloudroom is not running, they say so and exit
non-zero. The ready block also includes the app URL, data folder, database,
logs, lock, version, channel, auth mode, and launch id, and it prints again
after a supervised restart.

`stop` signals only the verified recorded process and exits non-zero when
nothing is running or the recorded PID no longer matches the record. It never
signals a PID whose command or start time does not match the runtime record.

Only `start` validates the bind host, port collisions, and data-folder
collisions. `status`, `version`, `url`, `open`, and `stop` read only the
channel and data folder, so they still work when a port or bind-host setting
is stale.

## npm and npx

The launcher itself needs Node, but the app it starts does not need npm or npx
on `PATH`. Plugin installs and updates and registry skill installs run through
the npm CLI bundled in Cloudroom, on the app's Node runtime. `PATH` is a
fallback only when the bundled CLI is genuinely absent. If neither exists, the
error says `npm/npx is missing from this install` and asks you to reinstall
Cloudroom or install Node.js with npm; registry and network failures keep the
registry error instead. See
[configuration](../../../docs/configuration.md#npm-and-npx) for the runner
details.

## Lifecycle smoke (nightly validation)

From a Cloudroom checkout, run a packed tarball through the same lifecycle CI
uses. The harness (like the published package) requires Linux x64. It creates a
temp HOME, data folders, project, and XDG dirs, reserves ports, installs the
tarball, and removes its process tree on success.
On failure it keeps the temp root and prints the log tails, transcript path, and
the exact reproduction command.

```bash
node gui/packages/room-runtime/npx/smoke-nightly.mjs \
  [--keep] [--artifacts-dir <path>] \
  /path/to/cloudroom-npx-<version>.tgz
```

`--keep` retains the successful temp root for inspection. `--artifacts-dir`
writes the transcript and copies the launcher log, server logs, and browser
screenshot there.

Representative PASS lines:

```text
PASS [0.1] installed cloudroom-npx 0.1.1-nightly.123.1 (nightly)
PASS [0.1] ready block: app http://127.0.0.1:42886, channel nightly, auth local, launchId ...
PASS [0.1] sidebar bootstrap read works without a caller cookie or token
PASS [0.1] created project ... and thread ... with no caller credential
PASS [0.1] supervised server restart printed a new ready block and kept the thread (H3/H4)
PASS [0.1] browser H1/H38: seeded room.sidebar-bootstrap.1 with a hello row, but the real app shows server truth and no hello
PASS [0.1] stop cleaned up the main instance with no leftover processes or sockets (H34)
PASS [0.1] nightly lifecycle smoke completed
```

Every phase prints `PASS [<elapsed>s]`, so `PASS ... nightly lifecycle smoke
completed` is the final success line.

The harness refuses to run as root (`uid 0`). Run it as your normal user. In a
disposable container only, `CLOUDROOM_SMOKE_ALLOW_ROOT=1` overrides the guard.
That override is never release proof; the release workflow runs as the
non-root `runner` user.

The browser phase dynamically imports Playwright, seeds
`room.sidebar-bootstrap.1` with a stale `hello` row before the app loads, waits
for server truth, and asserts `hello` is gone. No browser dependency is added
to this repository. Install Playwright somewhere outside the checkout:

```bash
mkdir -p /tmp/cloudroom-playwright
npm install --prefix /tmp/cloudroom-playwright playwright
PLAYWRIGHT_BROWSERS_PATH=/tmp/cloudroom-playwright-browsers \
  /tmp/cloudroom-playwright/node_modules/.bin/playwright install --with-deps chromium
PLAYWRIGHT_MODULE=/tmp/cloudroom-playwright/node_modules/playwright \
PLAYWRIGHT_BROWSERS_PATH=/tmp/cloudroom-playwright-browsers \
  node gui/packages/room-runtime/npx/smoke-nightly.mjs <tarball>
```

Without a usable Playwright module or Chromium, a local run prints an explicit
`SKIP [...] browser ...` line and succeeds. CI sets
`CLOUDROOM_SMOKE_REQUIRE_BROWSER=1`, so a missing browser fails the release
gate. The `smoke-nightly` workflow job runs this harness on Node 22 and Node 24
as a non-root user. After publishing, the post-publish health job installs the
exact published version with `npm pack` and runs the same harness. Any nightly
failure opens or updates the single `nightly-failure` issue with the run URL and
logs without moving the `nightly` dist-tag automatically. See the
[nightly release runbook](../../../../docs/releases/nightly-runbook.md).

## Channels

[![npm latest](https://img.shields.io/npm/v/cloudroom-npx/latest?label=npm%20latest)](https://www.npmjs.com/package/cloudroom-npx)
[![npm nightly](https://img.shields.io/npm/v/cloudroom-npx/nightly?label=npm%20nightly)](https://www.npmjs.com/package/cloudroom-npx)

| Channel                 | Command                     | Description                                                                                                                                                                |
| ----------------------- | --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Stable (`latest`)**   | `npx cloudroom-npx@latest`  | Stable release, currently `0.1.1`. Recommended for everyday use.                                                                                                           |
| **Nightly (`nightly`)** | `npx cloudroom-npx@nightly` | Built from the fork's `npx` branch, published automatically after each upstream sync (daily check via a 24-hour self-dispatch chain); 03:00 UTC fallback; may be unstable. |

Nightly releases move independently and never move `latest`.

To update, run the same command again. npx resolves the tag at run time, so it
fetches the version the tag points to now. If that version is already in the
local npm cache, startup is faster.

## First five minutes

1. Open the `app` URL from the ready block. With `ROOM_CALLER_AUTH=required`,
   open the `open` URL instead; if it expired, restart the launcher and use the
   new one.
2. Choose an existing project or add a project folder.
3. Pick a provider and model. If that provider's CLI is not installed yet,
   install and authenticate it first.
4. Ask anything. Type `@` to mention files in the project, or start from a
   starter prompt if the home screen offers one.
5. Press `Ctrl+C` in the terminal. The launcher stops the server, the host
   daemon, and their provider children.

## Requirements

- Node.js `^22.19.0 || ^24.0.0 || ^26.0.0`.
- Git.
- Linux x64, or WSL2 on Windows. Run the commands inside the WSL2 distribution.
- At least one provider CLI to run an agent. The app starts without one.

## Install and run

`npx` downloads and runs the package in one step; a global install is not
needed. Choose the stable channel:

```bash
npx cloudroom-npx@latest
```

Or the nightly channel:

```bash
npx cloudroom-npx@nightly
```

On npm 12, the explicit native-script variants are:

```bash
npx --allow-scripts=better-sqlite3,node-pty,@parcel/watcher cloudroom-npx@latest
npx --allow-scripts=better-sqlite3,node-pty,@parcel/watcher cloudroom-npx@nightly
```

## Data folder and logs

Each channel keeps its own data folder: the database, runtime record, lock,
plugins, thread storage, logs, and (in `required` mode) caller proofs all live
there.

| Channel           | Default data folder        |
| ----------------- | -------------------------- |
| Stable (`latest`) | `~/.cloudroom-npx`         |
| Nightly           | `~/.cloudroom-npx-nightly` |

Override the folder with `--data-dir <path>` or `BB_DATA_DIR`. Stable and
nightly refuse to share the other channel's default folder or default ports.

The collision check is deterministic from this install alone: it can see the
other channel's defaults, not its custom overrides. If you point both channels
at the same non-default folder or port, this check cannot detect it. Do not
reuse a custom folder across channels; the second start then has to share the
folder or reclaim the same port.

If an older nightly install already used `~/.cloudroom-npx`, startup prints a
notice and keeps using that folder. Nothing is copied automatically. To move
the data, stop Cloudroom, move or copy the folder yourself, then start nightly
again.

Logs are under `<data-dir>/logs/`. Startup failures and crashes that bypass the
logger also go to `<data-dir>/logs/*-stdio.log`.

## Ports

| Channel           | Web app | Host daemon |
| ----------------- | ------- | ----------- |
| Stable (`latest`) | `41886` | `41887`     |
| Nightly           | `42886` | `42887`     |

Override them with `--server-port <port>` and `--host-daemon-port <port>`, or
with `BB_SERVER_PORT` and `BB_HOST_DAEMON_PORT`.

The channel is read from the installed package version: a version containing
`-nightly.` is nightly; everything else is stable. This needs no network call
and does not depend on the current directory.

## Loopback only

The npx launcher binds the server to `127.0.0.1` by default and the host daemon
to `127.0.0.1`. A bind host must be a loopback address: `127.0.0.0/8` or
`::1`. Values such as `0.0.0.0`, `::`, a LAN IP, or a hostname are rejected at
startup.

Remote access is your own workflow. Use your own tunnel if you need it; there
is no public-bind flag, and the Host/Origin guard still applies to every
request.

## Caller authentication

`ROOM_CALLER_AUTH` selects how API and WebSocket callers are authenticated:

- `local` (npx default): trust a request only when both ends of its socket are
  loopback addresses. Reads, mutations, and WebSocket upgrades need no proof,
  cookie, or browser token. A localhost reverse proxy from another machine does
  not qualify because its remote address is not loopback.
- `required`: keep the one-time caller-proof flow. The launcher prints an
  `open` URL that sets the `cloudroom_caller` cookie; the agent/SDK proof routes
  stay available.

The Host/Origin guard runs in both modes. Set `ROOM_CALLER_AUTH=required`
before starting npx to opt in; the older `BB_CALLER_AUTH` name is still read.

## npm 12

npm 12 blocks dependency install scripts by default. On Linux x64 the native
modules ship prebuilt binaries, so the bare `npx cloudroom-npx@latest` and
`npx cloudroom-npx@nightly` commands still start; npm 12 may print
blocked-script warnings, and they do not stop the app. The verified explicit
commands are:

```bash
npx --allow-scripts=better-sqlite3,node-pty,@parcel/watcher cloudroom-npx@latest
npx --allow-scripts=better-sqlite3,node-pty,@parcel/watcher cloudroom-npx@nightly
```

Do not use `npm install --allow-scripts=...` for a project install; npm 12.2.3
rejects it with `EALLOWSCRIPTS`. For a project install, put `allowScripts` in
`package.json` or `.npmrc`.

## Providers

Cloudroom lists seven providers:

- Claude Code
- Codex
- Antigravity
- Cursor
- Pi
- OpenCode
- Kilo Code

OpenCode is the tested day-one provider. The Pi provider integration is built
in. Hermes Agent is installable through ACP. Provider CLIs are not bundled;
install and authenticate the ones you use.

## Git panel

The Git panel uses the bundled Rust core binary. v1 ships that binary for Linux
x64 only.

## Cloud and mobile

Cloud and mobile controls are present in the UI but inactive in v1. They are
not part of this release. Clicking a hosted feature may ask you to sign in at
that point; local startup does not. Local startup needs no Cloudroom account or
signup.

## Memory

Measured on commit `e661037d` with the Linux x64 tarball, using PSS for the
process tree:

- Cloudroom-only idle: **451.34-474.61 MiB**.
- Cloudroom-only web-open: **566.83-582.22 MiB**. The separate 512 MiB
  Cloudroom-only target is **not met** at web-open.
- Single-agent full-tree peak: OpenCode **1,521.78 MiB**, Kilo Code
  **1,508.00 MiB**, Antigravity **1,121.15 MiB**. The maximum is
  **1,521.78 MiB**.
- Two-agent concurrent peak: **1,907.21 MiB** (informational).

The first web-open can be higher while provider catalogs load. The numbers
above are the measured idle, settled web-open, and turn peaks.

## Troubleshooting

- **The app does not open.** Open the `app` URL from the ready block. With
  `ROOM_CALLER_AUTH=required`, use the `open` URL instead; if it expired,
  restart the launcher and use the new one.
- **A port is already in use.** Set both `--server-port` and
  `--host-daemon-port` (or `BB_SERVER_PORT` and `BB_HOST_DAEMON_PORT`) to free
  ports.
- **`Could not locate the bindings file`.** npm 12 blocked the native install
  scripts. Run the `--allow-scripts` command above.
- **Another Cloudroom already runs on this data folder.** Stop it, or start this
  one with a different `--data-dir`.
- **Something failed at startup.** Read `<data-dir>/logs/*-stdio.log`.

## Limitations

- Linux x64 only. There is no macOS or arm64 package in v1.
- WSL2 is supported through its Linux environment.
- Hosted cloud and mobile are inactive in v1.
- Provider CLIs are external and need their own credentials.
- The separate 512 MiB Cloudroom-only web-open target is not met.
