# Cloudroom (npx)

<p align="center">
  <a href="https://www.npmjs.com/package/cloudroom-npx"><img src="https://img.shields.io/npm/v/cloudroom-npx/latest?label=npm%40latest" alt="npm latest version"></a>
  <a href="https://www.npmjs.com/package/cloudroom-npx"><img src="https://img.shields.io/npm/v/cloudroom-npx/nightly?label=npm%40nightly" alt="npm nightly version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-blue.svg" alt="Apache 2.0 license"></a>
</p>

This repository is a personal/self-hosted distribution of [Cloudroom](https://github.com/davidondrej/cloudroom) running locally from npm. It is not a hosted service, and no Cloudroom account or signup is required for local use. Cloudroom is built on [BB](https://github.com/get-bb/bb).

## Quick start

Run the stable channel (recommended):

```bash
npx cloudroom-npx@latest
```

Or run the nightly channel, built from the latest synced `npx` branch:

```bash
npx cloudroom-npx@nightly
```

The launcher starts the web app, local server, and host daemon, then prints a one-time `open` URL in a `Cloudroom is ready` block:

```text
open   http://127.0.0.1:41886/auth/browser?id=...&claim=...
```

Open that printed `open` URL in your browser (not the bare `http://127.0.0.1:41886` address). The URL sets the local `cloudroom_caller` cookie required to access the application; requests without it are refused. The one-time link expires about 30 seconds after it is printed; if it expires, press `Ctrl+C` and restart the launcher for a fresh URL.

## Channels

Cloudroom publishes two npm channels:

| Channel | Command | Description |
| --- | --- | --- |
| **Stable (`latest`)** | `npx cloudroom-npx@latest` | Stable release, currently `0.1.0`. Recommended for everyday use. |
| **Nightly (`nightly`)** | `npx cloudroom-npx@nightly` | Built from the `npx` branch, published automatically after each upstream sync (daily check via a 24-hour self-dispatch chain); 03:00 UTC fallback; may be unstable. |

Nightly releases move independently and never move `latest`. If a nightly build fails smoke tests, `nightly` stays on the previous working build.

## What you get

- **One-command startup**: One command starts the web app, server, and host daemon in your terminal.
- **Local developer workspace**: Local threads, projects, Git panel, and support for seven agent harnesses.
- **No login or signup at startup**: Start using the app immediately without creating a Cloudroom account.
- **Cloud and mobile inactive**: Hosted cloud and mobile controls are present in the interface but inactive in v1.
- **Platform support**: Linux x64 and WSL2 on Windows in v1.

## Requirements

- **Node.js**: `^22.19.0 || ^24.0.0 || ^26.0.0`
- **Git**
- **Operating system**: Linux x64 or WSL2
- **Agent provider CLI**: At least one provider CLI installed and authenticated (OpenCode is the tested day-one provider; the app also lists Claude Code, Codex, Antigravity, Cursor, Pi, and Kilo Code)

## First five minutes

1. **Start the command**:
   ```bash
   npx cloudroom-npx@latest
   ```
   Use `npx cloudroom-npx@nightly` to try the nightly channel instead.
2. **Open the printed URL**: Open the `open` URL printed in the terminal to set your local caller cookie.
3. **Choose or add a project**: Select a local repository or add an existing project folder.
4. **Pick a provider and model**: Choose your configured provider (e.g. OpenCode) and model.
5. **Ask for something**: Ask a question, run a task, or use one of the starter prompts.
6. **Stop**: Press `Ctrl+C` in your terminal when done; the launcher stops the server, daemon, and child processes cleanly.

## Data and ports

- **Default data directory**: `~/.cloudroom-npx`
  - Stores local databases, configuration, and logs (`~/.cloudroom-npx/logs/`).
  - Override with `--data-dir <path>` or the `BB_DATA_DIR` environment variable.
- **Ports**:
  - Web application: `41886` (listens on `127.0.0.1` by default)
  - Host daemon: `41887`
  - Override with `--server-port <port>` and `--host-daemon-port <port>`, or `BB_SERVER_PORT` and `BB_HOST_DAEMON_PORT`.

## npm 12

npm 12 blocks dependency install scripts by default. On Linux x64, the native modules ship prebuilt binaries, so the bare command works directly; any blocked-script warnings printed by npm do not prevent the app from running.

The verified explicit commands are:

```bash
npx --allow-scripts=better-sqlite3,node-pty,@parcel/watcher cloudroom-npx@latest
npx --allow-scripts=better-sqlite3,node-pty,@parcel/watcher cloudroom-npx@nightly
```

Project `npm install --allow-scripts` is rejected by npm 12 with `EALLOWSCRIPTS`; for project-scoped installs, use `allowScripts` in `package.json` or `.npmrc`, or configure your user npm config:

```bash
npm config set allow-scripts=better-sqlite3,node-pty,@parcel/watcher --location=user
```

## What is in this fork / status

- **Stable**: `0.1.0` on npm `latest`.
- **Nightly**: Automated from the latest synced `npx` branch.
- **Upstream**: Forked from [davidondrej/cloudroom](https://github.com/davidondrej/cloudroom); kept current by the daily upstream-sync chain (with a 03:00 UTC publish fallback).
- **Platform**: v1 is Linux x64 only (including WSL2).
- **Memory footprint**: Cloudroom-only idle is ~451–475 MiB. The separate 512 MiB Cloudroom-only web-open target is not met (measured settled web-open is ~567–582 MiB). Single-agent peak full-tree memory across tested providers is ~1,121–1,522 MiB.

## Documentation

- [Package README](gui/packages/room-runtime/npx/README.md) — package details, CLI options, and troubleshooting.
- [Release channels guide](docs/03-release-channels.md) — channel definitions, dist-tags, and publish workflows.
- [0.1.0 Release notes](docs/releases/0.1.0.md) — release summary, verification, and artifact hashes.
- [Upstream Cloudroom repository](https://github.com/davidondrej/cloudroom) — upstream source code and documentation.

## About upstream Cloudroom

Cloudroom runs coding agent harnesses in sandboxes with state persistence and session migration. Upstream harnesses include Claude Code, Codex, Pi, and OpenCode, with a Rust core service managing processes, sandboxes, and recorded histories.

<p align="center">
  <img src=".github/readme/runtime.png" alt="Cloudroom runtime architecture" width="100%">
</p>

### How it works

Every thread runs Cloudroom core next to the agent harness. In this local distribution, Cloudroom core runs as a bundled binary on your machine.

<p align="center">
  <img src="core/docs/architecture.png" alt="Cloudroom architecture" width="80%">
</p>

### Telemetry

The desktop app includes usage statistics code ([`gui/apps/server/src/services/system/telemetry.ts`](gui/apps/server/src/services/system/telemetry.ts)). In local runs, telemetry can be turned off in Settings → General → Privacy & diagnostics, or by setting `CLOUDROOM_TELEMETRY=false` or `DO_NOT_TRACK=1`. Telemetry never transmits your prompts, code, or personal files.

### Security

- Processes run with your user account permissions; do not run untrusted prompts without sandboxing.
- The web app listens on localhost (`127.0.0.1`) by default and uses cookie authentication (`/auth/browser`).
- Conversation history and configuration stay on your local disk under `~/.cloudroom-npx`.
- Report vulnerabilities privately: see [.github/SECURITY.md](.github/SECURITY.md).

### Contributing

See [.github/CONTRIBUTING.md](.github/CONTRIBUTING.md) for contribution guidelines.

Licensed under [Apache 2.0](LICENSE). Upstream BB notices and MIT attribution are preserved in [NOTICE](NOTICE).
