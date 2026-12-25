# Cloudroom launcher

Runs Cloudroom's server and host daemon as child processes, restarts either one if it crashes, and captures their logs in `<data-dir>/logs/*-stdio.log`. Over 10 MiB, a log's last 10 MiB move to `*-stdio.log.1`.

- `room-runtime` (or `start`) starts the whole app. The desktop app and `pnpm start` run this.
- `room-runtime status [--json]` reads the runtime record and reports the state, version, channel, URL, data folder, ports, auth mode, PID, and launch id. It exits 0 only when the instance is running.
- `room-runtime version` prints `<package version> (<channel>)` without resolving the data folder or ports.
- `room-runtime stop` stops the verified owner recorded in the data folder.
- `room-runtime url` prints the running app's URL; `room-runtime open` also opens it. In required auth mode both print a fresh proof URL.
- `room-runtime help` prints usage.
- `room-runtime host-daemon [join]` runs only the host daemon on a joined machine. `install-machine.sh` runs it.
- `room-cli` finds this machine's server and runs the bundled CLI.

Only `start` validates the bind host, port collisions, and data-folder collisions.
`status`, `version`, `url`, `open`, and `stop` resolve only the channel and data
folder, so they still work with a stale port or bind-host setting.

Code: `src/start.ts` (whole app), `src/host.ts` (joined machine, `room-cli`), `src/context.ts` (folders, ports, environment), `src/processes.ts` (child processes and health checks).

The server serves the host tarball at `/install/room-runtime.tgz` (and keeps `/install/bb-app.tgz` as an alias for older joined machines).
