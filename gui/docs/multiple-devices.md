# Using bb on multiple devices

There are two separate ways to use more than one device with bb:

- A browser device is a control surface for one bb server. It can view projects,
  send prompts, and manage threads, but it does not execute them.
- An execution machine runs a host daemon. One bb server can dispatch project
  sources and thread environments across several enrolled machines.

You can use either story independently or combine them.

## Open bb from another browser

The simplest managed route is **Cloudroom Connect**. Once you are signed in to
Cloudroom, the server registers itself with our relay at cloudroom.run, holds the
tunnel, and reconnects after restart. On a phone, open cloudroom.dev/m and sign in
with your Cloudroom account (`room-cli connect phone` prints the link).

For a private tailnet route, keep bb on its loopback default and publish it
through Tailscale Serve:

```bash
tailscale serve --bg --https=443 http://127.0.0.1:38886
```

Then set `ROOM_APP_URL` to `https://<machine>.<tailnet>.ts.net` in the data folder's
`config.json` (`{"config": {"ROOM_APP_URL": "…"}}`) and restart the app.

Start bb with `npx bb-app` and open the HTTPS URL. Tailscale ACLs are the access
boundary for this route; do not expose the server through Funnel or the public
internet. Cloudroom Connect addresses only open on phones and browsers signed in
to that Mac.

Existing remote host daemons that target a direct tailnet IP or
`http://<machine>.<tailnet>.ts.net:38886` must migrate before restarting an
upgraded server. Prefer signing in to Cloudroom and re-adding the machine from
Settings → Machines so its installer records the cloudroom.run route. The
private alternative: pick **Manual** under Connection method, save an HTTPS address the target can reach, and re-run the Add machine installer. Machines refuse a non-loopback
`http://` server URL. On a trusted network only, set
`ROOM_ALLOW_INSECURE_SERVER_URL=1` in the server's `env.json`; new install
commands pass it on, and an existing machine needs it in its own `env.json`
(in `~/.cloudroom-machines/<server-host>`).

For compatibility only, `npx bb-app --server-bind-host 0.0.0.0` restores direct
IPv4 network access. The public API is unauthenticated and permits command
execution and file reads, so use wildcard binding only behind a trusted network
boundary and never through Funnel or the public internet.

Inside a container, `0.0.0.0` listens on the container's IPv4 interfaces; the
container runtime must still publish that port to the host (for example,
`docker run -p 3000:3000 ...`). Host firewall and upstream network rules also
remain separate from bb's bind setting.

### Use editors installed on the browser device

Local editor integration is optional. It connects the remote bb page to the
loopback-only helper started by the bb desktop app or `npx bb-app` on the
computer running the browser. The helper discovers installed editors and opens
paths without exposing its API to the network.

If that browser should open work-host files in its local editor, first make
sure bb is running on the browser device. Verify `ssh <work-host>` succeeds
there, then map the server/work-host to that SSH target:

```json
{ "servers": { "<bb-server-origin>": { "hosts": { "<work-host-id>": { "sshAuthority": "<ssh-target>" } } } } }
```

Save that as `client.json` in the browser device's data folder. Copy the
work-host ID from `room-cli machine list`. A browser running on an enrolled execution
machine needs no SSH mapping for that same machine: connected daemons report
their helper ports to the server, and the browser discovers the matching local
helper after you enable integration.

Then open Settings → Files in that browser and enable **Local editor
integration**. The browser may ask once for permission to connect to software
on the computer. bb does not request that permission during normal remote page
loads; it is only needed for discovering and launching local editors.

If Settings reports that it cannot connect to the helper:

1. Confirm the bb desktop app or `npx bb-app` is running on the browser device.
2. Confirm the browser allows local network access for the bb page.
3. A helper enrolled with this exact server trusts its origin automatically.
   For a separate local bb helper serving a custom HTTPS or Tailscale browser,
   set that exact origin as `ROOM_APP_URL` in `config.json` and restart the app.
4. Return to Settings → Files and choose **Retry**.

Phones and tablets need no helper; editor-launch actions are simply unavailable.

## Use Cloudroom on your phone

The phone runs the same Cloudroom app as a PWA, at app.cloudroom.run. Open
cloudroom.dev/m, or scan the QR code in Settings → Cloudroom Connect, sign in, and
tap Open Cloudroom. Then use Add to Home Screen. Settings → Cloudroom Connect → Sign out all phones ends every
phone session.

### Notifications

There is no mobile push. The built-in Push notifications plugin shows system
notifications only in open Cloudroom desktop windows and browser tabs. See
[Configuration](configuration.md) for its switches.

## Open another of your Macs

Settings → Machines lists every Mac signed in to the same Cloudroom account,
through Cloudroom Connect on cloudroom.run. Choose Open to use that Mac's
projects and threads in this window. Choose Run threads on it to add that Mac as
a machine: its own Cloudroom installs the machine helper, with nothing to paste. Window → Server shows the
same list, plus a custom URL. When you pick another Mac, the app stops starting
a server on this Mac.

The app remembers the pick and opens that Mac on every launch. If it doesn't
answer, the app keeps trying for 30 seconds, then opens this Mac instead and
shows a banner. When the other Mac comes back online, the banner offers Switch.

The sign-in to the other Mac lasts 30 days. The app renews it a week early. If
the other Mac answers "Sign in required" (for example after Sign out all phones),
the app gets a new sign-in and reloads. If that fails, it reopens the Mac.

The app keeps this Mac's Connect key, encrypted with the OS keychain, so it can
open another Mac without starting its own server. It gets the key from the local
server once, and again if the relay rejects it.

A remote server has no realtime link for keybindings and theme. The app re-reads
them when it starts, when it becomes active, and every five minutes.

## Add an execution machine

Open Settings → Machines → Advanced → Remote hosts and choose Add a machine, or
run `room-cli machine create --provider manual`. Run the generated one-line
installer on the computer that should
execute work. It installs and enrolls a host daemon. Only when the server is
paired with Cloudroom Connect does the installer configure the machine's own
Cloudroom Connect credential, so the machine reaches this Mac through
cloudroom.run. With **Manual**, the installer uses the saved server address.
Signed out, first pick **Manual** under Connection method and save an HTTPS address the target can reach.
Run `room-cli machine create --provider manual` on the computer running the Cloudroom server; an enrolled host can't create machines (it gets HTTP 401 or 403).
The target needs Node.js 22.19 or newer and npm on `PATH`.
The loopback listener is not directly reachable from another machine. When this
Mac is signed out and the server URL is a loopback or unspecified address, the
dialog does not show an installer.

The installer always installs the exact host-only `room-runtime` package exposed by
that server at `/install/room-runtime.tgz`. The package contains the host daemon,
provider/plugin workers, native host dependencies, and bundled `bb` CLI, but no
web app or server. If the server provides no package, installation stops with
an error; it never reuses a `room-runtime` on PATH or installs from npm. Version strings cannot
distinguish unpublished builds, so the route also publishes a SHA-256 digest.
The installer verifies that digest and uses a conditional request on later runs
to skip an identical installed artifact. The package route is public like
`/install.sh`: `room-runtime` is public software, and exposing an unpublished build
slightly early through a paired tunnel is an accepted tradeoff. npm installs
the package into the machine's bb data directory, not its system-wide global
prefix, so enrollment needs neither `sudo` nor a PATH change.

Each joined server gets its own daemon instance, data directory
(`~/.cloudroom-machines/<server-host>`, override with `ROOM_DATA_DIR` when running the
installer), local API port, and launchd/systemd service. The installer persists
the selected port in that data directory. Subsequent runs reuse it; pass
`--host-daemon-port <port>` to the installer to override the selection. One machine can therefore
serve several bb servers at once, and joining never touches a full local bb
install's `~/.bb`. Each instance keeps its own `room-runtime` under that data
directory and self-updates against its own server, so servers running different
bb versions on one machine remain isolated.

The installed launchd/systemd service enables `--auto-update`. If session open
reports a newer server protocol, the daemon downloads the server artifact,
verifies its SHA-256 digest, updates its private install, then exits so the
service manager restarts it. If the identical artifact is already installed,
the server returns `304` and the daemon restarts without downloading or running
npm again.
Failed attempts fall back to normal reconnect behavior with a persisted
exponential retry backoff from 5 seconds to 5 minutes. Settings → Machines and
`bb machine retry-update <id-or-name>` can bypass the current backoff. A daemon
never downgrades itself to an older server protocol. To opt out, remove
`--auto-update` from
`~/Library/LaunchAgents/dev.cloudroom.host-daemon.<server>.plist` or
`~/.config/systemd/user/cloudroom-host-daemon-<server>.service`, then reload the
service.

After it connects:

1. To create a project from that machine, choose New project, select the
   machine, and browse to its folder. To map an existing project there instead,
   add its path or clone source in project settings.
2. Select the machine when creating a thread, or use `bb thread spawn --machine
<id-or-name> ...`.
3. Inspect enrolled machines with `bb machine list`.

Machine names are conveniences and may be duplicated; CLI targeting by name
requires an unambiguous match. IDs are always accepted. Removing a machine from
Settings stops bb from dispatching new work to it and revokes its Cloudroom
Connect credential.

Browser access and execution remain independent: opening bb on a laptop does
not enroll that laptop, and enrolling it as a machine does not expose the bb UI.
