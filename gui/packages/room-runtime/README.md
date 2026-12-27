# Cloudroom launcher

Runs Cloudroom's server and host daemon as child processes, restarts either one if it crashes, and captures their logs in `<data-dir>/logs/*-stdio.log`. Over 10 MiB, a log's last 10 MiB move to `*-stdio.log.1`.

- `room-runtime` starts the whole app. The desktop app and `pnpm start` run this.
- `room-runtime host-daemon [join]` runs only the host daemon on a joined machine. `install-machine.sh` runs it.
- `room-cli` finds this machine's server and runs the bundled CLI.

Code: `src/start.ts` (whole app), `src/host.ts` (joined machine, `room-cli`), `src/context.ts` (folders, ports, environment), `src/processes.ts` (child processes and health checks).

The server serves the host tarball at `/install/room-runtime.tgz` (and keeps `/install/bb-app.tgz` as an alias for older joined machines).
