# Run Cloudroom on Ubuntu 24.04

Cloudroom Core runs Codex or Pi through an HTTP API. No Cloudroom account or GUI is required. Start with Codex below; [Pi configuration](harnesses.md#configure) uses the same service and API.

Use a **fresh VM for one trusted user**, with sudo access, systemd, cgroup v2, and space for your repositories and tools. Disk warnings start at 5 GB available; there is no fixed agent allowance or additional reserve. The installer does not configure quotas or change `/etc/fstab`. Running Core itself inside a container, and other Linux distributions, are outside this guide.

Agents run without approval prompts and share their account's files. Do not give that account sudo or access to a Docker socket. To give each thread its own container instead, see [One container per thread](#one-container-per-thread); the agent has no sudo there either.

## Quick install

On an x86_64 or arm64 machine (a VPS, a home server, or a spare laptop), one script does most of the manual setup below, using the newest CI-tested release instead of a source build:

```sh
curl -fsSL https://cloudroom.dev/install.sh -o install.sh
sudo bash install.sh
```

It checks the download's checksum, installs Node.js 24 if it is missing, creates both accounts, writes `/etc/cloudroom/core.env` with a new token, and starts the service. It never prints the token. History stays on this machine ([saved history](#3-saved-history)). When it finishes, it prints the remaining step: sign in to a harness. Use `--version X.Y.Z` to pick a release. It refuses to run over an existing installation.

To build from source instead, follow the manual steps below.

## 1. Install tools and build

Run these commands in an SSH terminal on the VM, as your administrator account:

```sh
sudo apt-get update
sudo apt-get install -y build-essential curl git ca-certificates pkg-config python3 openssl
```

Install [current stable Rust](https://rustup.rs/) and [Node.js 24](https://nodejs.org/en/download). Node and npm must be installed system-wide, under `/usr/local/bin` or `/usr/bin`, not only in your administrator's nvm directory.

```sh
git clone https://github.com/davidondrej/cloudroom.git
cd cloudroom/core
cargo build --locked --release --jobs 2
sudo npm install --global --prefix /usr/local @openai/codex@0.154.0
```

Run the remaining commands from `core/`. Codex 0.154.0 is the previously tested version; newer harness versions may change their protocols.

## 2. Create the service and agent accounts

The service keeps credentials and history separate from agent work. These commands are for a new installation:

```sh
sudo useradd --system --user-group --create-home --home-dir /var/lib/cloudroom --shell /usr/sbin/nologin cloudroom
sudo useradd --create-home --user-group --shell /bin/bash cloudroom-agent
sudo chmod 700 /var/lib/cloudroom /home/cloudroom-agent
sudo install -d -m 700 -o cloudroom -g cloudroom /var/lib/cloudroom/history
sudo install -d -m 750 -o root -g cloudroom /etc/cloudroom
sudo install -d -m 755 /usr/local/lib/cloudroom
sudo install -d -m 700 -o cloudroom-agent -g cloudroom-agent /code
sudo install -m 755 target/release/cloudroom /usr/local/lib/cloudroom/cloudroom
sudo install -m 755 install/configure.py /usr/local/lib/cloudroom/configure.py
sudo install -m 644 install/cloudroom.service /etc/systemd/system/cloudroom.service
sudo install -d -m 700 -o cloudroom-agent -g cloudroom-agent /code/example
sudo -u cloudroom-agent -H git -C /code/example init
sudo -u cloudroom-agent -H /usr/local/bin/codex login --device-auth
```

Complete the login in your browser. If device login is unavailable for your account, use [Codex's supported login methods](https://developers.openai.com/codex/auth/) under the same `cloudroom-agent` account. Do not put inference credentials in the service environment.

### Retire standalone shell agents

Keep Codex/Pi setup under the agent account. SSH remains for administration; tasks go through the core API. After shell-owned agents exit, run `sudo python3 install/agent-home.py --shell-user YOUR_SSH_USER` to preview, then repeat with `--apply`.

This preserves the old setup in a root-private archive, copies only missing supported settings, and blocks the administrator's normal Codex/Pi commands and default auth writes. Core logins, processes and histories stay untouched. Conflicts and symlinked settings remain archived for review; do not restore stale tokens automatically. `--check` detects competing shell setup without deleting it. This is an operational guard, not a sandbox against a VM administrator.

Recreated files under a previously retired home are archived separately, never used as runtime credentials. Unmarked conflicting setup fails closed.

## 3. Saved history

Core records every session in its journal on this machine (`CLOUDROOM_STATE_DIR`) before anything else happens. Self-hosted, that journal is the history: set `CLOUDROOM_LOCAL_HISTORY=1` and back the directory up yourself (ADR 0237). No database is needed.

Cloudroom's managed sandboxes also save history off the machine: Core sends it to `CLOUDROOM_API_URL`, our website, which stores it as gzip files in object storage. Any server that answers the same five calls can stand in for it; `tests/fake_api.py` is a minimal one. Core refuses to start without one of the two settings, so a managed machine never silently keeps history only on its disk.

## 4. Configure the service

Generate a token directly into a protected file, then edit it:

```sh
sudo sh -c 'umask 077; set -C; printf "CLOUDROOM_TOKEN=%s\n" "$(openssl rand -hex 32)" > /etc/cloudroom/core.env'
sudoedit /etc/cloudroom/core.env
```

Keep the generated `CLOUDROOM_TOKEN` line. Add the following, replacing the model ID.

```ini
CLOUDROOM_LISTEN=127.0.0.1:9840
CLOUDROOM_STORE=self-hosted
CLOUDROOM_LOCAL_HISTORY=1
CLOUDROOM_STATE_DIR=/var/lib/cloudroom/history
CLOUDROOM_ACCOUNT_HOME=/home/cloudroom-agent
CLOUDROOM_REPOSITORY=/code/example
CLOUDROOM_CODEX_BINARY=/usr/local/bin/codex
CLOUDROOM_CODEX_HOME=/home/cloudroom-agent/.codex
CLOUDROOM_CODEX_MODEL=REPLACE_WITH_A_MODEL_YOUR_ACCOUNT_SUPPORTS
```

The service unit already sets `CLOUDROOM_STORAGE_POLICY=/etc/cloudroom/storage.json`. Keep the token out of Git, prompts, and agent-owned files.

```sh
sudo chown cloudroom:cloudroom /etc/cloudroom/core.env
sudo chmod 600 /etc/cloudroom/core.env
sudo python3 install/configure.py --storage-only /etc/cloudroom
sudo install -m 755 install/previews.py /usr/local/lib/cloudroom/previews.py
sudo python3 /usr/local/lib/cloudroom/previews.py --tunnel /var/lib/cloudroom/history
sudo systemctl daemon-reload
sudo systemctl enable --now cloudroom.service
```

`previews.py --tunnel` sets up Mac access, secret requests, and previews. It adds no account beyond the two above and doesn't change SSH.

Do not bypass failed protection setup with `CLOUDROOM_UNPROTECTED_TEST_MODE`. See [disk setup and existing-VM upgrades](storage.md#provisioning).

## 5. Run your first task

Keep using the administrator's SSH terminal. This helper reads the token without placing it in curl's command-line arguments:

```sh
api() {
  sudo awk -F= '/^CLOUDROOM_TOKEN=/{print "header = \"Authorization: Bearer " $2 "\""}' /etc/cloudroom/core.env |
    curl --config - --silent --show-error --fail-with-body "$@"
}
api http://127.0.0.1:9840/v1/ready
api --json '{"request_id":"quickstart","harness":"codex"}' http://127.0.0.1:9840/v1/sessions
api http://127.0.0.1:9840/v1/sessions/cr_quickstart
```

Readiness should return `{"ready":true}`. Session creation is asynchronous: repeat the last command until `session.state` is `idle`, then send a task:

```sh
api --json '{"request_id":"hello","text":"Create hello.txt containing Hello from Cloudroom."}' \
  http://127.0.0.1:9840/v1/sessions/cr_quickstart/prompts
api --no-buffer http://127.0.0.1:9840/v1/sessions/cr_quickstart/stream
```

HTTP 202 means the request was accepted, not completed. Watch for the `hello` receipt to become `completed`. Ctrl+C or disconnecting SSH only closes your view; the service keeps working.

Reconnect, define `api` again, and read the saved events or send another message:

```sh
api http://127.0.0.1:9840/v1/sessions/cr_quickstart/events
sudo -u cloudroom-agent cat /code/example/hello.txt
api --json '{"request_id":"followup","text":"Read hello.txt and tell me what it contains."}' \
  http://127.0.0.1:9840/v1/sessions/cr_quickstart/prompts
```

Follow-ups sent while the agent is busy queue on the VM. Reuse a request ID only to retry the same command; use a new ID for new work. Event pages contain at most 256 records; request `?after=LAST_SEQUENCE` for the next page. The stream also accepts that cursor.

When finished, release the session's agent slot without deleting its history:

```sh
api --json '{"request_id":"close-quickstart"}' http://127.0.0.1:9840/v1/sessions/cr_quickstart/close
```

## Use your repository and connect an app

- Start sessions in [cloud folders](#cloud-folders) without cloning or copying first. Requests without a workspace keep using `CLOUDROOM_REPOSITORY` (or the configured agent home). Existing sessions retain their recorded directory.
- The API serves plaintext HTTP and defaults to the VM's loopback address. For remote apps, use [Tailscale](#reach-it-from-your-other-devices), or an HTTPS reverse proxy that supports SSE without buffering and forwards `Authorization`. Keep port 9840 private; never send bearer tokens over public HTTP.
- Restarting the core interrupts running work. [Session lifecycle](session-lifecycle.md) explains recovery and uncertain outcomes. History saved externally survives VM loss; files in your workspace and pending history uploads do not have that guarantee.

### Non-loopback backends and upgrades

A proxy or hosting gateway outside the VM's loopback interface may need a non-loopback `CLOUDROOM_LISTEN`. Set `CLOUDROOM_ALLOW_NON_LOOPBACK_HTTP=1` in the protected service environment only after restricting backend access to that proxy over a protected connection. This applies to private IPs and IPv6 too. The setting permits plaintext HTTP; it does not enable TLS, configure a firewall, or verify the proxy. Storage protection is separate, and unprotected test mode remains loopback-only.

**Before upgrading an existing non-loopback installation**, review its HTTPS and backend access controls, then add this setting to its existing `core.env`. Without it, the new binary refuses startup. Loopback installations need no change. For fresh installations, `configure.py` copies an explicitly supplied value of `1`; retries never add it to or overwrite existing configuration.

## Reach it from your other devices

[Tailscale](https://tailscale.com) gives Core an HTTPS address inside your private network: no domain, no open ports, and no proxy to configure.

1. Install Tailscale on this machine and on your laptop, signed in to the same account: `curl -fsSL https://tailscale.com/install.sh | sh && sudo tailscale up`.
2. In the Tailscale admin console, under **DNS**, turn on MagicDNS and HTTPS certificates.
3. Run `sudo tailscale serve --bg 9840`. Core keeps listening on localhost.
4. `tailscale serve status` shows your Core's URL, like `https://my-server.tail1234.ts.net`. Only your devices can reach it, and every request still needs the token.

Never use `tailscale funnel` for Core: it opens the API to the whole internet.

## Connect the desktop app

In the [Cloudroom app](https://github.com/davidondrej/cloudroom/releases/latest), open **Settings → Cloudroom account → Connect your own Core** (v83 or newer). From v154, first-run setup also offers **Use my own Core** at the top right. Enter the HTTPS URL and the token from `sudo grep ^CLOUDROOM_TOKEN= /etc/cloudroom/core.env`; the whole `CLOUDROOM_TOKEN=…` line works too. No Cloudroom account is needed. Cloud threads then run on this machine and share its files.

## One container per thread

By default every thread runs on the host, as the one `cloudroom-agent` account. With a `sandbox` entry in `storage.json`, Core runs each thread's agent in its own Docker or Podman container instead. It is off until you add the entry. Core, its journal, the API and the queue stay on the host. [ADR 0002](../adr/0002-container-per-session.md) has the design and what it does not isolate.

**What a container separates:** other threads' project folders, processes, `/tmp` and the virtual screen (computer use gets its own `:99` per thread). **What it does not:** the agent home, which holds every login (Codex, Claude Code and the rest), is mounted into every container, and Core still runs some programs from it on the host (probes and logins). A compromised thread can read those tokens, and by replacing such a program it can run code on the host as the agent account, which reads every thread's folder. Use this to keep well-behaved threads apart and limit what one runaway thread breaks, not to run code you do not trust.

### Set it up

You need Core installed as above, with cgroup v2 (`cgroup_root` set in `storage.json`; a sandbox is refused without it). Starting from a clean Ubuntu 24.04 server:

```sh
sudo apt-get install -y docker.io
sudo docker info > /dev/null && echo ok
```

On a fresh machine, the quick install does the rest:

```sh
sudo bash install.sh --sandbox docker
```

It checks the engine first, installs the image files under `/usr/local/lib/cloudroom/sandbox/`, then runs `configure.py --sandbox docker`. If that last step fails, it prints the command to rerun.

On a machine that already has Core, install the image files yourself, then configure and restart. Run these from the unpacked release folder (`core-$v/`, as in [Upgrade](#upgrade)) or from `core/` in a source checkout. Restarting interrupts running work, so do it when agents are idle:

```sh
sudo install -d -m 755 /usr/local/lib/cloudroom/sandbox
sudo install -m 644 install/sandbox/Dockerfile /usr/local/lib/cloudroom/sandbox/Dockerfile
sudo install -m 755 install/sandbox/build.sh /usr/local/lib/cloudroom/sandbox/build.sh
sudo python3 /usr/local/lib/cloudroom/configure.py --storage-only /etc/cloudroom \
  --sandbox docker --sandbox-memory 2g --sandbox-cpus 2 --sandbox-pids 1024
sudo systemctl restart cloudroom
```

On a fresh source build, install the image files, then run the same `configure.py` command in step 4 instead of the plain one, before you start the service. The limits are optional; leave one out and that limit is off. The sandbox options go last, after `--storage-only /etc/cloudroom`.

What `configure.py` does:

- Docker: adds `cloudroom` to the `docker` group. That group is root on this machine. Core already holds root-like powers ([ADR 0001](../adr/0001-accept-privileged-core-service.md)); the agent account never joins the group, and the engine's socket is never mounted into a container. The group applies once the service restarts.
- Runs `docker info` as `cloudroom`, then builds the image as `cloudroom`, so it lands in the store Core uses. The tag is `cloudroom-sandbox:<core version>`. It is Debian 13 with Node.js 24, git, Chromium, Xvfb, D-Bus, AT-SPI, openbox and Cua Driver, plus an agent user with the host agent's UID, GID and home. It has no sudo, and Core runs every container with no capabilities and `no-new-privileges`: the mounts are the host's own folders, so root inside could leave a setuid-root file there for the host. Agents install tools in their home instead (`npm --prefix ~/.local`, `pip install --user`, `cargo install`).
- Writes the `sandbox` entry into `/etc/cloudroom/storage.json` and keeps everything else in it. See [the entry](storage.md#sandbox-one-container-per-session). Running it again with the same entry writes nothing but does rebuild the image.

Harnesses installed as in step 1 work unchanged. A harness in a system folder (`/usr`, `/usr/local`) is mounted alone, without the folder around it: a single binary as its file, an npm package (`npm --global --prefix /usr/local`) as its package folder, and Core runs the package's own script inside. Anything else in the agent home is mounted with it. A harness home outside the agent home (such as `CLOUDROOM_CODEX_HOME`) is mounted too.

### Check it

```sh
api http://127.0.0.1:9840/v1/capabilities     # contains "sandbox": {"engine": "docker", "image": ...}
sudo docker ps --filter label=cloudroom.session
```

Start a session ([first task](#5-run-your-first-task)). Its container is named `cloudroom-<session id>`, for example `cloudroom-cr_quickstart`, and carries the label `cloudroom.session=<session id>`. If the container cannot start, the thread fails with "The session's container could not start" and the engine's own message.

### What is inside

Each container has the same paths as the host, so every path Core hands the agent stays true:

| Mount | Mode |
| --- | --- |
| the session's folder | read-write |
| the agent home (`/home/cloudroom-agent`), with every login | read-write |
| `/run/cloudroom`: agent helpers and Core's `mac` and `preview` sockets | read-only |
| `/usr/local/lib/cloudroom/cloudroom` (the file, which is `room-cli`) | read-only |
| `cache_dir` (the npm cache) | read-write |
| a harness home outside the agent home | read-write |
| a harness binary outside the agent home | read-only (the file alone when it sits in `/usr`, `/bin`, `/sbin` or `/lib`, else its folder) |

Everything else, including `/tmp`, is the container's own. The container's init is the engine's `--init` running `sleep infinity`; Core runs the agent with `exec` as the agent's UID, so files it writes keep their host owner. Core tracks each container's processes through its cgroup and stops, freezes and counts them as it does on the host.

Terminals opened in a session run in that session's container. Terminals without a session stay on the host.

### Limits

`memory`, `cpus` and `pids` apply to **each** container, not to all threads together. A limit you do not set is off. Disk is not limited per container; the [disk guard](storage.md) still watches the host. When `cpus` is set, tools that size themselves from the CPU count (OpenMP, Python, Node) follow it.

### Sleep, wake, close

- A thread's container is created on its first launch. A thread that is idle for 30 minutes sleeps: its agent stops and so does its container (`docker stop`). Files in the mounts stay, and so does the rest of the container's filesystem. A session's open terminal keeps its container running while the agent sleeps; it stops once that terminal closes.
- The next prompt starts the same container again and resumes the conversation.
- Close or archive removes it (`docker rm -f`), along with anything outside the mounts.
- At Core start, every labelled container is stopped, and those whose thread is closed or archived are removed. At Core shutdown some containers may stop and others keep running; the next start clears them either way.
- Limits, image and mounts are set when a container is created. Each container carries a hash of them; a stopped container whose settings changed (a new image after an upgrade, new limits) is made again on its next start. A running one keeps its own until it stops, at the latest when its session sleeps or Core restarts. Making it again drops anything written outside the mounts; project files and the agent home, where agents install their tools, stay.

### What does not work, or is unverified

- **Previews:** a dev server must listen on `0.0.0.0`; `127.0.0.1` or `::1` gets a clear error, because Core dials the container's IP. Only [tunnel mode](previews.md#machines-without-inbound-ssh) (`previews.py --tunnel`) works. SSH-mode previews refuse container servers. Two threads may both serve the same port; the first one's preview stays, and the second is asked to use another port. Previews from a container have not been run against a real engine yet.
- **OpenClaw** and **Hermes v0.23+** refuse to start, because their shared gateway runs every session's tools on the host.
- **Chromium** runs with `--no-sandbox` (set in the image): without capabilities it can make neither of its own sandboxes, and the container is the boundary. A headless Chromium starts in the image; computer use driving it has not been tested.
- **Upgrades** (`update.py upgrade`) install the new image files and build `cloudroom-sandbox:<new version>` as `cloudroom` before Core stops, then point `storage.json` at it after the swap (and back on a rollback). A failed build is reported in the upgrade's notes and keeps the old image. This needs the release folder to include `install/sandbox/`.
- Tested on Docker 29 with the image above (`tests/sandbox_e2e.rs` and an ignored `Workload` test, run with `--ignored`). Podman has not been run.

### Podman

Core drives `podman` with the same arguments, but only **rootful** Podman works: rootless Podman maps the agent's UID to another one and puts containers outside the cgroup Core watches, so the installer refuses it (it checks `podman info` as `cloudroom`). Give `cloudroom` access to the rootful service yourself (enable `podman.socket`, allow the `cloudroom` group on it, and set `remote = true` in `cloudroom`'s `containers.conf`), install `catatonit` for `--init`, then run `configure.py` with `--sandbox podman`. Podman has not been run against this code yet.

## Your own server vs Cloudroom Cloud

**Works on your own server:**

- Codex and Pi, set up in `core.env`. Claude Code, Cursor, OpenCode, Hermes, Devin, Droid, Kimi Code, fx, OpenClaw, and Agent Zero's `a0` bridge turn on once they are installed and signed in under the agent account.
- Cloud threads from the desktop app, with Mac access, web previews, secret requests, and synced skills and logins.
- Saved history, kept on this machine.
- Computer use, only with [containers](#one-container-per-thread) on: each thread gets its own screen.

**Cloudroom Cloud only:**

- GPUs and Cloud loops. Local loops still work.
- Settings → Cloud environment (API keys, repos, setup script). Install your tools on the server yourself.
- Phone access while your Mac is off.
- A separate machine per thread. Here every thread shares one machine, so use it for one trusted user. With [containers](#one-container-per-thread) off, threads share one account and its files. With them on, each thread has its own container (project files, processes, `/tmp`, screen) on the same kernel, but all of them share the agent home and its logins.

**History:** to back it up, run `sudo systemctl stop cloudroom`, copy `CLOUDROOM_STATE_DIR` (default `/var/lib/cloudroom/history`), then start it again. Moving history from Cloudroom Cloud to your server isn't supported yet.

## Upgrade

Pick a `core-v` version from the [releases](https://github.com/davidondrej/cloudroom/releases), then:

```sh
v=X.Y.Z; a=$(uname -m)
curl -fsSLO https://github.com/davidondrej/cloudroom/releases/download/core-v$v/cloudroom-core-$v-linux-$a.tar.gz
mkdir core-$v && tar -xzf cloudroom-core-$v-linux-$a.tar.gz -C core-$v
sudo python3 core-$v/install/update.py upgrade "$PWD/core-$v"
sudo cat /var/lib/cloudroom-update/state.json
```

The script waits until agents are idle, backs up the old core, swaps it, checks every session, and rolls back on failure. A large history can take many minutes to load; the script keeps waiting while Core is busy loading it, for up to 2 hours. Your settings, logins, and history stay. `"result": "updated"` means done; `waiting` means agents were busy, so run it again later. It never downgrades.

Upgrades don't add accounts or change SSH when `CLOUDROOM_STORE=self-hosted`. Mac access, secret requests, and previews run over Core's own port. A server already on SSH previews keeps them untouched.

## If something fails

```sh
sudo journalctl -u cloudroom.service -n 50 --no-pager
api http://127.0.0.1:9840/v1/health
sudo -u cloudroom-agent -H /usr/local/bin/codex login status
```

A failed readiness check usually means the journal or disk protection needs attention. A failed agent start may mean login or model configuration. There is no fixed limit on open harness sessions; actual concurrency depends on available VM resources. Keep logs private when asking for help.

## Machines without systemd

Run `install/sandbox-start.sh` as root, detached, on every boot. It parses (never sources) `image.env` and `/etc/cloudroom/core.env`, creates the agents' cgroup, runs Core as `cloudroom` with only the capabilities it needs, and restarts it after a crash. Containers without cgroups run Core in [container mode](storage.md#containers). A second start is a no-op. The log is `/var/log/cloudroom/core.log`. With `"agent_sudo": true` in `storage.json`, agents keep sudo on that machine. Before a stop, `POST /v1/drain {"hold":true}` refuses new work and reports whether anything still runs, plus the thread's lifetime prompt counts (`work`: `prompts`, `failed`) for the website's sleep event; `{"hold":false}` reopens it.

## Cloud folders

Send `"workspace":"PROJECT_ID"` and optional `"workspace_name":"project-name"` with `POST /v1/sessions`. The core creates an empty directory under `/code` and starts the harness. Repeated workspace IDs reuse their recorded directory; name collisions never overwrite another folder. No Git repository, local source folder, archive upload, or sync worker is required. The agent can clone a repository or install dependencies after starting. Send `"workspace":"root"` to start in `/code` itself, outside any project folder.

`GET /v1/workspaces/PROJECT_ID` returns the mapping; `GET /v1/sessions/SESSION_ID/workspace` returns the actual directory and Git metadata, which may be null. `/code` belongs to the unprivileged agent; the installer prepares it. Existing folders, nested mappings, session IDs, and history remain intact. No new environment variable or SQL migration is required.

The capability is `direct_workspaces: true`. Archive import, preparation, and activation endpoints are removed. Old project-sync requests are rejected, including reads, so an empty cloud folder cannot trigger local deletions.

## Skills and login sync

Run `python3 src/sync/client.py configure LOCAL_SYNC_DIR --connection PRIVATE_CONNECTION_JSON` on the Mac or Linux. The private JSON contains the existing core `url`, `token`, and optional `gateToken`; use mode 0600. This installs an independent background job for skills, supported settings, and Codex login only: a LaunchAgent on macOS, a systemd user service on Linux. Python 3.11+ is needed for Codex TOML settings. `status` reports state; `stop` removes the job. Other systems, such as Windows, can configure with `--no-start`, then supervise `run` themselves. Do not start your own `run` for a folder that the app or `configure` already started; setup then fails with "Another sync helper is still running".

Project files, unpublished Git changes, and project `.env` files no longer sync. Use Git or explicit message attachments. Conflicting skill/settings changes are preserved; offline changes catch up. `POST /v1/sync` handles device registration/status, file operations remain under `/v1/sync/{id}`, and `GET /v1/settings` is read-only.

On upgrade, stop old repository-sync workers before releasing pending starts. Reconfiguring the helper removes repository roots and aliases without deleting original files, old baselines, or recovery copies. Review queued prompts before restarting the core: previously waiting sessions can now start. Verify with `python3 tests/workspaces.py` and `python3 tests/sync_e2e.py`.
