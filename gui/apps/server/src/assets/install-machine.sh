#!/bin/sh

set -eu

usage() {
  cat >&2 <<'EOF'
Usage: install.sh --join-code <code> --host-id <host-id> --server <url> [--host-daemon-port <port>]
       install.sh --bootstrap-env <NAME>
       install.sh --start|--stop|--uninstall|--repair --host-id <host-id> [--server-url <url>] [--data-dir <path>]

The first three options are required.
By default, the installer assigns this enrolled daemon its own local API port.
EOF
  exit 2
}

bootstrap_env=
join_code=
host_id=
server_url=
requested_host_daemon_port=
lifecycle_action=
requested_data_dir=

CURL_CONNECT_TIMEOUT_SECONDS=10
PACKAGE_DOWNLOAD_TIMEOUT_SECONDS=300
PACKAGE_DOWNLOAD_RETRIES=3
DAEMON_WAIT_ATTEMPTS=60
WAIT_PROGRESS_EVERY_ATTEMPTS=5

use_color=no
if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  use_color=yes
fi

color() {
  color_code=$1
  shift
  if [ "$use_color" = yes ]; then
    printf '\033[%sm%s\033[0m' "$color_code" "$*"
  else
    printf '%s' "$*"
  fi
}

bold() {
  color 1 "$1"
}

cyan() {
  color 36 "$1"
}

dim() {
  color 2 "$1"
}

green() {
  color 32 "$1"
}

red() {
  color 31 "$1"
}

yellow() {
  color 33 "$1"
}

log() {
  printf '  %s  %s\n' "$1" "$2"
}

log_error() {
  printf '  %s  %s\n' "$1" "$2" >&2
}

active_step() {
  log "$(dim "○")" "$1"
}

complete_step() {
  log "$(green "✓")" "$1"
}

warning_step() {
  log_error "$(yellow "!")" "$1"
}

fail_step() {
  log_error "$(red "✗")" "$1"
}

detail() {
  log " " "$(dim "$1")"
}

ready_row() {
  ready_label=$(printf '%-7s' "$1")
  log " " "$(dim "$ready_label") $2"
}

run_lifecycle() {
  case "$host_id" in *[!A-Za-z0-9_-]*|'') fail_step "Invalid machine host ID."; exit 2 ;; esac
  lifecycle_data_dir=${requested_data_dir:-${ROOM_DATA_DIR:-${BB_DATA_DIR:-}}}
  installation=$(node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const [home, requested, hostId, expectedServer] = process.argv.slice(1);
    const roots = [path.join(home, ".cloudroom-machines"), path.join(home, ".bb-machines")];
    const canonicalRoots = [];
    for (const root of roots) {
      try { canonicalRoots.push(fs.realpathSync(root)); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    if (canonicalRoots.length === 0) process.exit(3);
    let candidates;
    if (requested) candidates = [path.resolve(requested)];
    else {
      candidates = [];
      for (const root of roots) {
        try { candidates.push(...fs.readdirSync(root).map((name) => path.join(root, name))); }
        catch (error) { if (error.code !== "ENOENT") throw error; }
      }
    }
    const matches = [];
    for (const candidate of candidates) {
      let auth;
      try { auth = JSON.parse(fs.readFileSync(path.join(candidate, "auth.json"), "utf8")); }
      catch (error) { if (error.code === "ENOENT") continue; throw error; }
      if (auth.hostId !== hostId) {
        if (requested) throw new Error("Machine data directory belongs to another host.");
        continue;
      }
      const dataDir = fs.realpathSync(candidate);
      if (!canonicalRoots.includes(path.dirname(dataDir)) || fs.lstatSync(candidate).isSymbolicLink()) {
        throw new Error("Refusing a machine data directory outside its installer-owned root.");
      }
      const config = JSON.parse(fs.readFileSync(path.join(dataDir, "config.json"), "utf8"));
      const serverUrl = new URL(config.serverUrl).href.replace(/\/+$/u, "");
      if (expectedServer && serverUrl !== new URL(expectedServer).href.replace(/\/+$/u, "")) {
        throw new Error("Machine data directory belongs to another server.");
      }
      matches.push({ dataDir, serverUrl });
    }
    if (matches.length > 1) throw new Error("Host identity matches multiple machine installations; specify --data-dir.");
    if (matches.length === 0) process.exit(3);
    process.stdout.write(JSON.stringify(matches[0]));
  ' "$HOME" "$lifecycle_data_dir" "$host_id" "$server_url") || {
    lifecycle_status=$?
    if [ "$lifecycle_status" -eq 3 ]; then
      case "$lifecycle_action" in start|repair) fail_step "Machine installation was not found."; exit 1 ;; esac
      return 0
    fi
    exit "$lifecycle_status"
  }
  data_dir=$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).dataDir)' "$installation")
  server_url=$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).serverUrl)' "$installation")
  host_daemon_port=$(sed -n '1p' "$data_dir/host-daemon-port")
  case "$host_daemon_port" in *[!0-9]*|'') fail_step "Refusing an invalid daemon port."; exit 1 ;; esac
  if [ "$host_daemon_port" -lt 1024 ] || [ "$host_daemon_port" -gt 65535 ] || [ "$host_daemon_port" -eq 38886 ] || [ "$host_daemon_port" -eq 38887 ]; then
    fail_step "Refusing an invalid or default daemon port."
    exit 1
  fi
  lifecycle_server_host=$(node -e 'process.stdout.write(new URL(process.argv[1]).host.replace(/[^a-zA-Z0-9.-]/gu, "-"))' "$server_url")
  lifecycle_slug=$(printf '%s-%s' "$lifecycle_server_host" "$host_id" | tr '.' '-')
  systemd_scope=--user
  if [ "$platform" = darwin ]; then
    service_name="dev.cloudroom.host-daemon.$lifecycle_slug"
    service_file="$HOME/Library/LaunchAgents/$service_name.plist"
    legacy_lifecycle_file="$HOME/Library/LaunchAgents/app.getbb.host-daemon.$lifecycle_slug.plist"
    if [ ! -e "$service_file" ] && [ -e "$legacy_lifecycle_file" ]; then
      service_name="app.getbb.host-daemon.$lifecycle_slug"
      service_file="$legacy_lifecycle_file"
    fi
  else
    service_name="cloudroom-host-daemon-$lifecycle_slug.service"
    service_file="$HOME/.config/systemd/user/$service_name"
    system_service_file="$data_dir/systemd/$service_name"
    legacy_service_name="bb-host-daemon-$lifecycle_slug.service"
    legacy_user_file="$HOME/.config/systemd/user/$legacy_service_name"
    legacy_system_file="$data_dir/systemd/$legacy_service_name"
    if [ ! -e "$service_file" ] && [ ! -f "$system_service_file" ]; then
      if [ -f "$legacy_system_file" ] || [ -e "$legacy_user_file" ]; then
        service_name=$legacy_service_name
        service_file=$legacy_user_file
        system_service_file=$legacy_system_file
      fi
    fi
    if [ -f "$system_service_file" ]; then
      [ "$(id -u)" -eq 0 ] || { fail_step "Machine system service requires root."; exit 1; }
      [ ! -e "$service_file" ] || { fail_step "Machine has both user and system services."; exit 1; }
      [ ! -L "${system_service_file%/*}" ] || { fail_step "Refusing a symlinked machine system service directory."; exit 1; }
      service_file=$system_service_file
      systemd_scope=--system
    fi
  fi
  if [ -e "$service_file" ]; then
    [ ! -L "$service_file" ] || { fail_step "Machine service belongs to another installation."; exit 1; }
    ROOM_LIFECYCLE_DATA_DIR="$data_dir" node -e '
      const fs = require("node:fs");
      const service = fs.readFileSync(process.argv[1], "utf8");
      const dataDir = process.env.ROOM_LIFECYCLE_DATA_DIR;
      const escaped = dataDir.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\"", "&quot;").replaceAll("'"'"'", "&apos;");
      const systemd = dataDir.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"").replaceAll("%", "%%");
      const matchesPlist =
        service.includes(`<key>ROOM_DATA_DIR</key><string>${escaped}</string>`) ||
        service.includes(`<key>BB_DATA_DIR</key><string>${escaped}</string>`);
      const matchesSystemd =
        service.includes(`Environment="ROOM_DATA_DIR=${systemd}"`) ||
        service.includes(`Environment="BB_DATA_DIR=${systemd}"`);
      if (!matchesPlist && !matchesSystemd) {
        process.stderr.write(`Machine service does not reference ${dataDir}.\n`);
        process.exit(1);
      }
    ' "$service_file" || { fail_step "Machine service belongs to another installation."; exit 1; }
  fi
  daemon_matches() {
    node -e '
      const [port, hostId, serverUrl] = process.argv.slice(1);
      void fetch(`http://127.0.0.1:${port}/status`, { signal: AbortSignal.timeout(750) })
        .then(async (response) => {
          const status = await response.json();
          const normalize = (value) => new URL(String(value)).href.replace(/\/+$/u, "");
          process.exit(status.hostId === hostId && normalize(status.serverUrl) === normalize(serverUrl) ? 0 : 1);
        }).catch(() => process.exit(1));
    ' "$host_daemon_port" "$host_id" "$server_url" >/dev/null 2>&1
  }
  pid_file="$data_dir/install-daemon.pid"
  daemon_pid=
  if [ -f "$pid_file" ]; then daemon_pid=$(sed -n '1p' "$pid_file"); fi
  owned_pid() {
    [ -n "$daemon_pid" ] || return 1
    case "$daemon_pid" in *[!0-9]*|'0'|'1') fail_step "Invalid installed daemon PID."; exit 1 ;; esac
    daemon_command=$(ps -p "$daemon_pid" -o command= 2>/dev/null) || return 1
    launcher="$data_dir/npm/bin/room-runtime"
    legacy_launcher="$data_dir/npm/bin/bb-app"
    # Whole argv elements, never substrings of one argument (#1027). Without
    # /proc (macOS) nothing matches, as before.
    if [ -r "/proc/$daemon_pid/cmdline" ] && node -e '
      const [pid, launcher, legacyLauncher, port, serverUrl] = process.argv.slice(1);
      const argv = require("node:fs").readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
      const value = (name) => argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined;
      let at = argv.indexOf(launcher);
      if (at === -1) at = argv.indexOf(legacyLauncher);
      // The launch is the exact launcher, or node running it (its shebang).
      const launched = at === 0 || (at === 1 && /(^|\/)node$/u.test(argv[0]));
      process.exit(launched && argv[at + 1] === "host-daemon" &&
        value("--host-daemon-port") === port &&
        [serverUrl, `${serverUrl}/`].includes(value("--server-url")) ? 0 : 1);
    ' "$daemon_pid" "$launcher" "$legacy_launcher" "$host_daemon_port" "$server_url"; then return 0; fi
    fail_step "Recorded daemon PID belongs to another process."
    exit 1
  }
  if [ "$lifecycle_action" = start ]; then
    rm -f "$data_dir/machine-suspended"
    if daemon_matches; then return 0; fi
    if [ -f "$service_file" ]; then
      if [ "$platform" = darwin ]; then
        launchctl bootstrap "gui/$(id -u)" "$service_file"
      else
        systemctl "$systemd_scope" enable "$service_file" >/dev/null
        systemctl "$systemd_scope" start "$service_name"
      fi
    elif ! owned_pid; then
      start_launcher="$data_dir/npm/bin/room-runtime"
      if [ ! -x "$start_launcher" ] && [ -x "$data_dir/npm/bin/bb-app" ]; then
        start_launcher="$data_dir/npm/bin/bb-app"
      fi
      ROOM_APP_NPM_PREFIX="$data_dir/npm" ROOM_DATA_DIR="$data_dir" nohup "$start_launcher" host-daemon --auto-update --host-daemon-port "$host_daemon_port" --server-url "$server_url" >"$data_dir/install-daemon.log" 2>&1 &
      daemon_pid=$!
      (umask 077 && printf '%s\n' "$daemon_pid" >"$pid_file")
    fi
    lifecycle_attempt=0
    while [ "$lifecycle_attempt" -lt 80 ]; do
      if daemon_matches; then return 0; fi
      lifecycle_attempt=$((lifecycle_attempt + 1))
      sleep 0.25
    done
    fail_step "Machine daemon did not start within 20 seconds."
    exit 1
  fi
  if [ -f "$service_file" ]; then
    if [ "$platform" = darwin ]; then
      launchctl bootout "gui/$(id -u)" "$service_file" >/dev/null 2>&1 || true
    elif [ "$lifecycle_action" = uninstall ]; then
      systemctl "$systemd_scope" disable --now "$service_name"
    else
      systemctl "$systemd_scope" stop "$service_name"
    fi
  fi
  if owned_pid; then kill "$daemon_pid"; fi
  lifecycle_attempt=0
  while [ "$lifecycle_attempt" -lt 80 ]; do
    if ! daemon_matches && ! owned_pid; then break; fi
    lifecycle_attempt=$((lifecycle_attempt + 1))
    sleep 0.25
  done
  [ "$lifecycle_attempt" -lt 80 ] || { fail_step "Machine daemon did not stop within 20 seconds."; exit 1; }
  rm -f "$pid_file"
  [ "$lifecycle_action" != repair ] || return 0
  if [ "$lifecycle_action" = uninstall ]; then
    # A detached install has no service file, and maybe no systemd (#1027).
    if [ -f "$service_file" ]; then
      rm -f "$service_file"
      if [ "$platform" = linux ]; then systemctl "$systemd_scope" daemon-reload; fi
    fi
    node -e 'require("node:fs").rmSync(process.argv[1], { recursive: true })' "$data_dir"
  fi
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --bootstrap-env|--join-code|--host-id|--server|--server-url|--host-daemon-port|--data-dir)
      [ "$#" -ge 2 ] || usage
      [ -n "$2" ] || usage
      case "$1" in
        --bootstrap-env) bootstrap_env=$2 ;;
        --join-code) join_code=$2 ;;
        --host-id) host_id=$2 ;;
        --server) server_url=$2 ;;
        --server-url) server_url=$2 ;;
        --host-daemon-port) requested_host_daemon_port=$2 ;;
        --data-dir) requested_data_dir=$2 ;;
      esac
      shift 2
      ;;
    --start|--stop|--uninstall|--repair)
      [ -z "$lifecycle_action" ] || usage
      lifecycle_action=${1#--}
      shift
      ;;
    -h|--help) usage ;;
    *)
      fail_step "Unknown option: $1"
      usage
      ;;
  esac
done

# Before the bootstrap bundle's node -e parsing, which would report usage instead (#3897).
if ! command -v node >/dev/null 2>&1; then
  fail_step "room-runtime requires Node.js 22.19 or newer (22.19, 24, and 26 are tested), but node is not on PATH."
  exit 1
fi

if [ -n "$lifecycle_action" ]; then
  [ -z "$bootstrap_env$join_code$requested_host_daemon_port" ] || usage
elif [ -n "$bootstrap_env" ]; then
  if [ -n "$join_code$host_id$server_url" ]; then usage; fi
  # The bundle holds a relay key, and macOS lets any process of this user read
  # another program's environment. So it leaves the environment before any
  # program starts, and programs get it through pipes.
  case "$bootstrap_env" in [!A-Za-z_]*|*[!A-Za-z0-9_]*) usage ;; esac
  eval "bootstrap_payload=\${$bootstrap_env-}"
  unset "$bootstrap_env"
  host_id=$(printf '%s' "$bootstrap_payload" | node -e '
    try {
      const bundle = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
      if (typeof bundle.hostId !== "string" || !bundle.hostId) process.exit(2);
      process.stdout.write(bundle.hostId);
    } catch { process.exit(2); }
  ') || usage
  server_url=$(printf '%s' "$bootstrap_payload" | node -e '
    try {
      const bundle = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
      const url = new URL(bundle.serverUrl);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) process.exit(2);
      process.stdout.write(url.href.replace(/\/$/u, ""));
    } catch { process.exit(2); }
  ') || usage
else
  [ -n "$join_code" ] || usage
fi
[ -n "$host_id" ] || usage
if [ -z "$lifecycle_action" ]; then [ -n "$server_url" ] || usage; fi
printf '\n  %s\n\n' "$(bold "Cloudroom machine setup")"
active_step "Setting up this machine as $host_id${server_url:+ for $server_url}"

case "$(uname -s)" in
  Darwin) platform=darwin ;;
  Linux) platform=linux ;;
  *)
    fail_step "Cloudroom machine installation supports macOS and Linux only."
    exit 1
    ;;
esac

node_version=$(node -p 'process.versions.node')
# Open-ended floor rather than an allow-list of tested majors: Pi only requires
# >=22.19, and a closed list turns every future release line into a hard
# install failure on the day it ships.
node_supported=$(node -e '
  const [major, minor] = process.versions.node.split(".").map(Number);
  const supported = major > 22 || (major === 22 && minor >= 19);
  process.exit(supported ? 0 : 1);
' && echo yes || echo no)
if [ "$node_supported" != yes ]; then
  fail_step "Node.js $node_version is too old; room-runtime requires Node.js 22.19 or newer (22.19, 24, and 26 are tested)."
  exit 1
fi
node_bin=$(command -v node)

if [ -z "${HOME:-}" ]; then
  HOME=$(node -e 'const home = require("node:os").homedir(); if (!require("node:path").isAbsolute(home)) process.exit(1); process.stdout.write(home);')
  export HOME
fi

# The desktop app runs this installer without XDG_RUNTIME_DIR. systemctl --user
# needs it; without it the daemon runs detached inside the app and dies with it.
if [ "$platform" = linux ] && [ -z "${XDG_RUNTIME_DIR:-}" ] && [ -d "/run/user/$(id -u)" ]; then
  export XDG_RUNTIME_DIR="/run/user/$(id -u)"
fi

if [ -n "$lifecycle_action" ]; then
  run_lifecycle
  [ "$lifecycle_action" = repair ] || exit 0
  # A repair stopped the daemon found above. It now reinstalls the server's
  # package there with that machine's own server URL, then starts it again the
  # way it ran before: as its service, or detached (#3421).
  ROOM_DATA_DIR=$data_dir
  [ -e "$service_file" ] || ROOM_INSTALL_SKIP_SERVICE=1
  complete_step "Stopped $host_id's daemon for $server_url"
fi

require_npm() {
  if ! command -v npm >/dev/null 2>&1; then
    fail_step "room-runtime installation requires npm."
    exit 1
  fi
}

server_host=$(node -e '
  const url = new URL(process.argv[1]);
  process.stdout.write(url.host.replace(/[^a-zA-Z0-9.-]/gu, "-"));
' "$server_url" 2>/dev/null) || {
  fail_step "Could not parse the server URL $server_url."
  exit 1
}
host_slug=$(printf '%s' "$host_id" | tr -c 'a-zA-Z0-9_.-' '-')
service_slug=$(printf '%s-%s' "$server_host" "$host_slug" | tr '.' '-')
legacy_service_slug=$(printf '%s' "$server_host" | tr '.' '-')

# Each server gets its own data dir and daemon instance, so one machine can
# serve several Cloudroom servers and a full local install keeps ~/.gui-cloudroom to itself.
legacy_default_data_dir="$HOME/.bb-machines/$server_host"
default_data_dir="$HOME/.cloudroom-machines/$server_host"
if [ -z "${ROOM_DATA_DIR:-}" ] && [ -z "${BB_DATA_DIR:-}" ] && \
   [ ! -e "$default_data_dir" ] && [ -f "$legacy_default_data_dir/auth.json" ]; then
  data_dir="$legacy_default_data_dir"
else
  data_dir=${ROOM_DATA_DIR:-${BB_DATA_DIR:-"$default_data_dir"}}
fi
# Another host's folder: stop before changing anything in it, so the printed
# uninstall still finds that host's own port and daemon (#1027).
if [ -f "$data_dir/auth.json" ] && ! clash_hint=$(node -e '
  const fs = require("node:fs");
  const [dataDir, hostId, serverUrl] = process.argv.slice(1);
  const normalize = (value) => {
    const url = new URL(value);
    if (url.hostname === "localhost") url.hostname = "127.0.0.1";
    return url.href.replace(/\/+$/u, "");
  };
  let auth;
  try { auth = JSON.parse(fs.readFileSync(`${dataDir}/auth.json`, "utf8")); } catch { process.exit(1); }
  if (auth.hostId === hostId) process.exit(0);
  try {
    const config = JSON.parse(fs.readFileSync(`${dataDir}/config.json`, "utf8"));
    if (typeof auth.hostId === "string" && auth.hostId && typeof auth.hostKey === "string" && auth.hostKey.trim() && normalize(config.serverUrl) === normalize(serverUrl)) {
      const quote = (value) => "\x27" + value.replaceAll("\x27", "\x27\"\x27\"\x27") + "\x27";
      process.stdout.write(`Remove ${auth.hostId} in Settings → Machines, then run this here and try again: curl -q -fsSg ${quote(new URL("/install.sh", serverUrl).href)} | sh -s -- --uninstall --host-id ${quote(auth.hostId)}`);
    }
  } catch {}
  process.exit(1);
' "$data_dir" "$host_id" "$server_url"); then
  fail_step "$data_dir already holds credentials for a different host, not $host_id."
  detail "${clash_hint:-If this machine was removed from the server, delete $data_dir and rerun this command.}" >&2
  exit 1
fi
# A join code enrolls at /internal/hosts/enroll. A Cloudroom Connect address
# answers 404 there unless the caller has a machine relay key, which a join
# code never carries. Check before installing anything (#1057).
if [ -z "$bootstrap_env" ] && [ ! -f "$data_dir/auth.json" ]; then
  enroll_status=$(curl --silent --output /dev/null --write-out '%{http_code}' \
    --connect-timeout "$CURL_CONNECT_TIMEOUT_SECONDS" --max-time 30 \
    -X POST -H 'content-type: application/json' --data '{}' \
    "${server_url%/}/internal/hosts/enroll" </dev/null) || enroll_status=000
  if [ "$enroll_status" = 404 ]; then
    fail_step "$server_url does not accept join codes, so nothing was installed."
    detail "Cloudroom Connect addresses only let in machines that have their own relay key." >&2
    detail "On your Cloudroom computer, run room-cli machine create --provider manual (or Settings → Machines → Add a machine), then run the command it prints here." >&2
    exit 1
  fi
fi
mkdir -p "$HOME/.local/bin"
machine_cli=$HOME/.local/bin/room-cli
# Line 2 marks the wrapper as this installer's (#2430). Released desktop apps take over
# any wrapper whose line 2 starts with "# Managed by Cloudroom", so it must not.
machine_cli_marker="# Cloudroom machine installer wrapper, rewritten on reinstall. Delete this line to keep your own edits."
shim_file=$(mktemp "$HOME/.local/bin/.room-machine.XXXXXX")
node_path_quoted=$(printf '%s' "${node_bin%/*}" | sed "s/'/'\\''/g")
printf '#!/bin/sh\n%s\nPATH=\047%s\047:"$PATH"\nexport PATH\n' "$machine_cli_marker" "$node_path_quoted" > "$shim_file"
cli_path_quoted=$(printf '%s' "$data_dir/npm/bin/room-cli" | sed "s/'/'\\''/g")
cli_exec_line=$(printf 'if [ -x \047%s\047 ]; then exec \047%s\047 "$@"; fi' "$cli_path_quoted" "$cli_path_quoted")
cat >> "$shim_file" <<'ROOM_MACHINE_EXPLICIT_DATA'
if [ -n "${ROOM_DATA_DIR:-}" ] && [ -x "$ROOM_DATA_DIR/npm/bin/room-cli" ]; then
  exec "$ROOM_DATA_DIR/npm/bin/room-cli" "$@"
fi
ROOM_MACHINE_EXPLICIT_DATA
printf '%s\n' "$cli_exec_line" >> "$shim_file"
cat >> "$shim_file" <<'ROOM_MACHINE_CLI'
unset ROOM_DATA_DIR
for candidate in "$HOME"/.cloudroom-machines/*/npm/bin/room-cli "$HOME"/.bb-machines/*/npm/bin/room-cli; do
  if [ -x "$candidate" ]; then exec "$candidate" "$@"; fi
done
if [ "${1:-}" = machine ] && [ "${2:-}" = uninstall ]; then exit 0; fi
printf '%s\n' 'No installed Cloudroom machine CLI is available.' >&2
exit 1
ROOM_MACHINE_CLI
chmod 755 "$shim_file"
# A rerun refreshes only this enrollment's own wrapper: one with the marker, or an
# unedited one from before it. Any other file or link is the user's and stays.
own_shim=no
if [ -f "$machine_cli" ] && [ ! -L "$machine_cli" ]; then
  case $(sed -n 2p "$machine_cli") in
    "# Cloudroom machine installer wrapper"*) grep -qxF "$cli_exec_line" "$machine_cli" && own_shim=yes ;;
    PATH=*) [ "$(sed 1,2d "$machine_cli")" = "$(sed 1,3d "$shim_file")" ] && own_shim=yes ;;
  esac
fi
if [ "$own_shim" = yes ]; then
  mv -f "$shim_file" "$machine_cli"
elif [ ! -e "$machine_cli" ] && [ ! -L "$machine_cli" ] && ! ln "$shim_file" "$machine_cli" 2>/dev/null; then
  if [ ! -e "$machine_cli" ] && [ ! -L "$machine_cli" ]; then
    rm -f "$shim_file"
    fail_step "Could not publish the machine CLI shim."
    exit 1
  fi
fi
rm -f "$shim_file"

mkdir -p "$data_dir"
mkdir -p "$data_dir/logs"
rm -f "$data_dir/machine-suspended"
canonical_data_dir=$(node -e '
  const fs = require("node:fs");
  process.stdout.write(fs.realpathSync(process.argv[1]));
' "$data_dir")
# Keep the package private to this enrollment. Besides avoiding system-prefix
# permissions, this lets one machine follow servers running different builds.
machine_npm_prefix="$canonical_data_dir/npm"
# room-runtime depends on native add-ons whose binaries are fetched or built by npm
# lifecycle scripts. npm >= 12 blocks dependency install scripts by default
# for global installs unless they are named in --allow-scripts (the installed
# package's own package.json#allowScripts is not consulted for -g / npx).
# npm 10 ignores the unknown flag; npm 11 accepts it.
room_runtime_native_modules="better-sqlite3,node-pty,@parcel/watcher"
room_runtime_allow_scripts="--allow-scripts=$room_runtime_native_modules"

valid_port() {
  node -e '
    const rawPort = process.argv[1];
    const port = Number(rawPort);
    process.exit(String(port) === rawPort && Number.isInteger(port) && port >= 1 && port <= 65535 ? 0 : 1);
  ' "$1"
}

port_is_available() {
  node -e '
    const net = require("node:net");
    const server = net.createServer();
    server.once("error", () => process.exit(1));
    server.listen({ host: "127.0.0.1", port: Number(process.argv[1]), exclusive: true }, () => {
      server.close((error) => process.exit(error ? 1 : 0));
    });
  ' "$1" >/dev/null 2>&1
}

daemon_status_matches() {
  node -e '
    const [port, expectedHostId, expectedServerUrl, requireConnected] = process.argv.slice(1);
    const normalize = (value) => {
      const url = new URL(String(value));
      if (url.hostname === "localhost") url.hostname = "127.0.0.1";
      return url.href.replace(/\/$/u, "");
    };
    void (async () => {
      const response = await fetch(`http://127.0.0.1:${port}/status`, {
        signal: AbortSignal.timeout(750),
      });
      if (!response.ok) process.exit(1);
      const status = await response.json();
      const matches =
        status &&
        typeof status === "object" &&
        status.hostId === expectedHostId &&
        normalize(status.serverUrl) === normalize(expectedServerUrl) &&
        (requireConnected !== "yes" || status.connected === true);
      process.exit(matches ? 0 : 1);
    })().catch(() => process.exit(1));
  ' "$1" "$host_id" "$server_url" "$2" >/dev/null 2>&1
}

wait_for_daemon_connection() {
  wait_subject=$1
  active_step "Waiting for $wait_subject to connect (up to about 2 minutes)"
  attempts=0
  while [ "$attempts" -lt "$DAEMON_WAIT_ATTEMPTS" ]; do
    if daemon_status_matches "$host_daemon_port" yes; then
      return 0
    fi
    attempts=$((attempts + 1))
    report_wait_progress "$attempts" "$wait_subject"
    sleep 1
  done
  return 1
}

report_wait_progress() {
  progress_attempt=$1
  progress_subject=$2
  if [ $((progress_attempt % WAIT_PROGRESS_EVERY_ATTEMPTS)) -eq 0 ]; then
    active_step "Still waiting for $progress_subject ($progress_attempt/$DAEMON_WAIT_ATTEMPTS checks)"
  fi
}

find_available_host_daemon_port() {
  candidate_port=38888
  while [ "$candidate_port" -le 65535 ]; do
    if port_is_available "$candidate_port"; then
      printf '%s\n' "$candidate_port"
      return 0
    fi
    candidate_port=$((candidate_port + 1))
  done
  fail_step "Could not find an available host-daemon port."
  return 1
}

host_daemon_port_file="$data_dir/host-daemon-port"
host_daemon_port=
if [ -n "$requested_host_daemon_port" ]; then
  if ! valid_port "$requested_host_daemon_port"; then
    fail_step "--host-daemon-port must be an integer between 1 and 65535."
    exit 2
  fi
  if ! port_is_available "$requested_host_daemon_port" && \
     ! daemon_status_matches "$requested_host_daemon_port" no; then
    fail_step "Host daemon local API port $requested_host_daemon_port is already in use."
    detail "Choose another value for --host-daemon-port and rerun this command." >&2
    exit 1
  fi
  host_daemon_port=$requested_host_daemon_port
elif [ -f "$host_daemon_port_file" ]; then
  stored_host_daemon_port=$(sed -n '1p' "$host_daemon_port_file")
  if valid_port "$stored_host_daemon_port" && \
     { port_is_available "$stored_host_daemon_port" || daemon_status_matches "$stored_host_daemon_port" no; }; then
    host_daemon_port=$stored_host_daemon_port
  else
    warning_step "Stored host-daemon port $stored_host_daemon_port is unavailable; assigning a new port."
  fi
fi

if [ -z "$host_daemon_port" ]; then
  host_daemon_port=$(find_available_host_daemon_port)
fi
host_daemon_port_temp="$host_daemon_port_file.$$.tmp"
(umask 077 && printf '%s\n' "$host_daemon_port" >"$host_daemon_port_temp")
mv "$host_daemon_port_temp" "$host_daemon_port_file"
complete_step "Using local host-daemon port $host_daemon_port"

# Always install the server's own build. Never fall back to a room-runtime on PATH
# or on npm: that could be other people's software (ADR 0147).
# A machine joined before the rename keeps npm's bb-app package while it owns
# the launchers: room-runtime can't replace them (EEXIST, #3421).
package_name=room-runtime
for launcher in room-cli room-runtime; do
  case $(readlink "$machine_npm_prefix/bin/$launcher" 2>/dev/null) in
    */node_modules/bb-app/*) package_name=bb-app ;;
  esac
done
package_url="${server_url%/}/install/$package_name.tgz"
# npm runs this package's install scripts outside any sandbox, so it stays in
# the data folder, never the OS temp folder, which Read-only Mac commands and
# sandboxed agents can change. A stopped install removes it too.
package_dir=$(mktemp -d "$canonical_data_dir/room-runtime-download.XXXXXX")
trap 'rm -rf "$package_dir"' EXIT
trap 'exit 1' HUP INT TERM
package_file="$package_dir/room-runtime.tgz"
# The server's access headers (a relay key) reach curl through a pipe, never a
# file: Read-only Mac commands can read temp folders.
access_headers() {
  [ -z "$bootstrap_env" ] || printf '%s' "$bootstrap_payload" | node -e 'for (const [name,value] of Object.entries(JSON.parse(require("node:fs").readFileSync(0, "utf8")).headers ?? {})) console.log("header = " + JSON.stringify(name + ": " + value))'
}
package_headers="$package_dir/headers"
host_artifact_digest_file="$data_dir/host-artifact.sha256"
installed_artifact_digest=
if [ -x "$machine_npm_prefix/bin/room-runtime" ] && \
   [ -x "$machine_npm_prefix/bin/room-cli" ] && \
   [ -f "$machine_npm_prefix/lib/node_modules/$package_name/host-daemon/dist/daemon-bundle.mjs" ]; then
  installed_artifact_digest=$(node -e '
    const fs = require("node:fs");
    try {
      const digest = fs.readFileSync(process.argv[1], "utf8").trim();
      if (/^[a-f0-9]{64}$/u.test(digest)) process.stdout.write(digest);
    } catch {}
  ' "$host_artifact_digest_file")
fi
# curl's numeric meter shows bytes, rate, percentage, and ETA without the
# animated ASCII bar. Keep redirected installs quiet while preserving errors.
curl_output_mode=--progress-meter
if [ ! -t 2 ]; then
  curl_output_mode=--silent
fi
active_step "Downloading the server's $package_name package (timeout: 5 minutes)"
if [ -n "$installed_artifact_digest" ]; then
  package_status=$(access_headers | curl --config - "$curl_output_mode" --show-error --location \
    --connect-timeout "$CURL_CONNECT_TIMEOUT_SECONDS" \
    --max-time "$PACKAGE_DOWNLOAD_TIMEOUT_SECONDS" \
    --retry "$PACKAGE_DOWNLOAD_RETRIES" \
    --header "If-None-Match: \"sha256-$installed_artifact_digest\"" \
    --dump-header "$package_headers" \
    --output "$package_file" \
    --write-out '%{http_code}' \
    "$package_url") || package_status=000
else
  package_status=$(access_headers | curl --config - "$curl_output_mode" --show-error --location \
    --connect-timeout "$CURL_CONNECT_TIMEOUT_SECONDS" \
    --max-time "$PACKAGE_DOWNLOAD_TIMEOUT_SECONDS" \
    --retry "$PACKAGE_DOWNLOAD_RETRIES" \
    --dump-header "$package_headers" \
    --output "$package_file" \
    --write-out '%{http_code}' \
    "$package_url") || package_status=000
fi

package_digest=$(node -e '
  const fs = require("node:fs");
  try {
    const headers = fs.readFileSync(process.argv[1], "utf8");
    const matches = [...headers.matchAll(/^x-(?:room|bb)-artifact-sha256:\s*([a-f0-9]{64})\s*$/gimu)];
    const digest = matches.at(-1)?.[1];
    if (digest) process.stdout.write(digest);
  } catch {}
' "$package_headers")

room_runtime=
room_runtime_npm_prefix=
if [ "$package_status" = 304 ] && [ -n "$installed_artifact_digest" ]; then
  room_runtime_npm_prefix=$machine_npm_prefix
  complete_step "The identical server host artifact is already installed"
elif [ "$package_status" -ge 200 ] && [ "$package_status" -lt 300 ]; then
  if [ -n "$package_digest" ]; then
    downloaded_digest=$(node -e '
      const crypto = require("node:crypto");
      const fs = require("node:fs");
      process.stdout.write(crypto.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"));
    ' "$package_file")
    if [ "$downloaded_digest" != "$package_digest" ]; then
      rm -rf "$package_dir"
      fail_step "The downloaded Cloudroom host artifact failed SHA-256 verification."
      detail "Expected $package_digest but received $downloaded_digest." >&2
      exit 1
    fi
  fi
  require_npm
  complete_step "Downloaded the server's $package_name package"
  active_step "Installing the server's $package_name build"
  rm -f "$host_artifact_digest_file"
  # The package installs itself, each dependency checked against Cloudroom's
  # lock before npm sees it (#5437).
  if ! tar -xzf "$package_file" -C "$package_dir" ||
     ! node "$package_dir/package/dist/install-locked.mjs" "$room_runtime_allow_scripts" --prefix "$machine_npm_prefix"; then
    rm -rf "$package_dir"
    fail_step "Could not install $package_name for this machine. Check the npm error above, then rerun this command."
    exit 1
  fi
  room_runtime_npm_prefix=$machine_npm_prefix
  complete_step "Installed the server's $package_name build"
else
  server_message=$(node -e '
    try {
      const message = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).message;
      if (typeof message === "string") process.stdout.write(message.split("\n")[0].slice(0, 300));
    } catch {}
  ' "$package_file" 2>/dev/null) || server_message=
  rm -rf "$package_dir"
  fail_step "Could not download the server's $package_name package from $package_url (HTTP $package_status). Check that the server is running and up to date, then rerun this command."
  [ -z "$server_message" ] || detail "Server: $server_message" >&2
  exit 1
fi
rm -rf "$package_dir"
trap - EXIT HUP INT TERM

if [ -n "$room_runtime_npm_prefix" ]; then
  room_runtime="$room_runtime_npm_prefix/bin/room-runtime"
  if [ ! -x "$room_runtime" ]; then
    fail_step "npm installed $package_name, but did not create the expected executable at $room_runtime."
    exit 1
  fi
  # Fail loudly if npm skipped the native add-on install scripts (npm >= 12
  # allowScripts policy, or ignore-scripts=true in an npmrc). Without this
  # check the join only fails later, in the daemon, with a raw stack trace.
  room_runtime_root="$room_runtime_npm_prefix/lib/node_modules/$package_name"
  if ! node -e '
    const root = process.argv[1];
    require(root + "/node_modules/node-pty");
    require(root + "/node_modules/@parcel/watcher");
  ' "$room_runtime_root" >/dev/null 2>&1; then
    fail_step "npm installed $package_name, but its host native add-ons (node-pty, @parcel/watcher) did not load."
    detail "npm did not run their install scripts. Check the npm warnings above. If they mention allowScripts or ignore-scripts, rerun this command with: npm_config_allow_scripts=$room_runtime_native_modules npm_config_ignore_scripts=false" >&2
    exit 1
  fi
  if [ "$package_status" -ge 200 ] && [ "$package_status" -lt 300 ] && [ -n "$package_digest" ]; then
    host_artifact_digest_temp="$host_artifact_digest_file.$$.tmp"
    (umask 077 && printf '%s\n' "$package_digest" >"$host_artifact_digest_temp")
    mv "$host_artifact_digest_temp" "$host_artifact_digest_file"
  fi
fi

room_cli="${room_runtime%/*}/room-cli"
if [ ! -x "$room_cli" ]; then room_cli=$(command -v room-cli || true); fi
if [ -n "$bootstrap_env" ]; then
  if [ -z "$room_cli" ]; then
    fail_step "The installed build does not provide the machine enrollment CLI."
    exit 1
  fi
  printf '%s' "$bootstrap_payload" | ROOM_DATA_DIR="$data_dir" "$room_cli" machine enroll --bootstrap-file /dev/stdin
  bootstrap_payload=
fi

auth_matches_host() {
  node -e '
    const fs = require("node:fs");
    const [dataDir, expectedHost] = process.argv.slice(1);
    const auth = JSON.parse(fs.readFileSync(`${dataDir}/auth.json`, "utf8"));
    process.exit(auth.hostId === expectedHost ? 0 : 1);
  ' "$data_dir" "$host_id" 2>/dev/null
}

already_joined=no
if [ -f "$data_dir/auth.json" ]; then
  if ! auth_matches_host; then
    fail_step "$data_dir already holds credentials for a different host, not $host_id."
    detail "If this machine was removed from the server, delete $data_dir and rerun this command." >&2
    exit 1
  fi
  if [ -f "$data_dir/config.json" ] && node -e '
    const fs = require("node:fs");
    const [dataDir, expectedServer] = process.argv.slice(1);
    const config = JSON.parse(fs.readFileSync(`${dataDir}/config.json`, "utf8"));
    const normalize = (value) => String(value).replace(/\/+$/, "");
    process.exit(normalize(config.serverUrl) === normalize(expectedServer) ? 0 : 1);
  ' "$data_dir" "$server_url" 2>/dev/null; then
    already_joined=yes
    complete_step "This machine is already joined to $server_url as $host_id"
  fi
fi

join_pid=
if [ "$already_joined" = no ] && [ "$lifecycle_action" = repair ]; then
  fail_step "$data_dir is not joined to $server_url, so there is nothing to repair."
  exit 1
fi
if [ "$already_joined" = no ]; then
  join_log="$data_dir/install-join.log"
  active_step "Joining $server_url as $host_id"
  detail "Join progress is logged to $join_log"
  # The daemon passes this prefix back to npm during protocol self-updates.
  ROOM_APP_NPM_PREFIX="$room_runtime_npm_prefix" ROOM_DATA_DIR="$data_dir" nohup "$room_runtime" host-daemon join \
    --auto-update \
    --host-daemon-port "$host_daemon_port" \
    --join-code "$join_code" \
    --host-id "$host_id" \
    --server-url "$server_url" >"$join_log" 2>&1 &
  join_pid=$!
  echo "$join_pid" >"$data_dir/install-daemon.pid"

  joined=no
  attempts=0
  active_step "Waiting for the temporary host daemon to connect (up to about 2 minutes)"
  while [ "$attempts" -lt "$DAEMON_WAIT_ATTEMPTS" ]; do
    if [ -f "$data_dir/auth.json" ] && auth_matches_host && \
       daemon_status_matches "$host_daemon_port" yes; then
      joined=yes
      break
    fi
    if ! kill -0 "$join_pid" 2>/dev/null; then
      wait "$join_pid" || true
      fail_step "Cloudroom host daemon exited before it connected to $server_url."
      detail "See $join_log" >&2
      exit 1
    fi
    attempts=$((attempts + 1))
    report_wait_progress "$attempts" "the temporary host daemon"
    sleep 1
  done
  if [ "$joined" != yes ]; then
    kill "$join_pid" 2>/dev/null || true
    wait "$join_pid" 2>/dev/null || true
    fail_step "Timed out waiting for host daemon $host_id to connect to $server_url."
    detail "See $join_log" >&2
    exit 1
  fi
  complete_step "Joined successfully"
fi

systemd_scope=--user
if [ "$platform" = linux ] && [ "$(id -u)" = 0 ] &&
   [ "$(ps -p 1 -o comm= | tr -d '[:space:]')" = systemd ] &&
   ! systemd-detect-virt --container --quiet >/dev/null 2>&1; then
  systemd_scope=--system
fi
if [ -n "$bootstrap_env" ] && [ "$platform" = linux ] &&
   [ "$systemd_scope" = --user ] && ! systemctl --user show-environment >/dev/null 2>&1; then
  ROOM_INSTALL_SKIP_SERVICE=1
fi

if [ "${ROOM_INSTALL_SKIP_SERVICE:-${BB_INSTALL_SKIP_SERVICE:-0}}" = 1 ]; then
  if [ -z "$join_pid" ] && ! daemon_status_matches "$host_daemon_port" no; then
    daemon_log="$data_dir/install-daemon.log"
    active_step "Starting the host daemon"
    detail "Host daemon output is logged to $daemon_log"
    ROOM_APP_NPM_PREFIX="$room_runtime_npm_prefix" ROOM_DATA_DIR="$data_dir" nohup "$room_runtime" host-daemon \
      --auto-update \
      --host-daemon-port "$host_daemon_port" \
      --server-url "$server_url" >"$daemon_log" 2>&1 &
    join_pid=$!
    echo "$join_pid" >"$data_dir/install-daemon.pid"
    if ! wait_for_daemon_connection "the host daemon"; then
      kill "$join_pid" 2>/dev/null || true
      wait "$join_pid" 2>/dev/null || true
      fail_step "The Cloudroom host daemon did not connect to $server_url."
      detail "See $daemon_log" >&2
      exit 1
    fi
    complete_step "Host daemon connected"
  fi
  if [ -n "$join_pid" ]; then
    warning_step "Service installation skipped; daemon PID $join_pid is still running."
  else
    warning_step "Service installation skipped; the daemon is already running."
  fi
  exit 0
fi

if [ -n "$join_pid" ]; then
  kill "$join_pid" 2>/dev/null || true
  wait "$join_pid" 2>/dev/null || true
fi
rm -f "$data_dir/install-daemon.pid"

active_step "Installing the persistent Cloudroom host daemon service"

xml_escape() {
  printf '%s' "$1" | sed \
    -e 's/&/\&amp;/g' \
    -e 's/</\&lt;/g' \
    -e 's/>/\&gt;/g' \
    -e 's/"/\&quot;/g' \
    -e "s/'/\\\&apos;/g"
}

systemd_escape() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/%/%%/g'
}

if [ "$platform" = darwin ]; then
  service_dir="$HOME/Library/LaunchAgents"
  service_label="dev.cloudroom.host-daemon.$service_slug"
  service_file="$service_dir/$service_label.plist"
  mkdir -p "$service_dir"
  escaped_node_bin=$(xml_escape "$node_bin")
  escaped_room_runtime=$(xml_escape "$room_runtime")
  escaped_room_runtime_npm_prefix=$(xml_escape "$room_runtime_npm_prefix")
  escaped_server=$(xml_escape "$server_url")
  escaped_data_dir=$(xml_escape "$data_dir")
  escaped_legacy_data_dir=$(xml_escape "$legacy_default_data_dir")
  for legacy_service_file in \
    "$service_dir/app.getbb.host-daemon.$service_slug.plist" \
    "$service_dir/app.getbb.host-daemon.$legacy_service_slug.plist" \
    "$service_dir/dev.cloudroom.host-daemon.$legacy_service_slug.plist"; do
    if [ "$legacy_service_file" != "$service_file" ] && [ -f "$legacy_service_file" ] && \
       { { grep -F -- '<string>--host-daemon-port</string>' "$legacy_service_file" >/dev/null 2>&1 && \
           grep -F -- "<string>$host_daemon_port</string>" "$legacy_service_file" >/dev/null 2>&1 && \
           { grep -F -- "<key>ROOM_DATA_DIR</key><string>$escaped_data_dir</string>" "$legacy_service_file" >/dev/null 2>&1 || \
             grep -F -- "<key>BB_DATA_DIR</key><string>$escaped_data_dir</string>" "$legacy_service_file" >/dev/null 2>&1; }; } || \
         grep -F -- "<key>BB_DATA_DIR</key><string>$escaped_legacy_data_dir</string>" "$legacy_service_file" >/dev/null 2>&1; }; then
      launchctl bootout "gui/$(id -u)" "$legacy_service_file" >/dev/null 2>&1 || true
      rm -f "$legacy_service_file"
    fi
  done
  cat >"$service_file" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$service_label</string>
  <key>ProgramArguments</key>
  <array>
    <string>$escaped_node_bin</string>
    <string>$escaped_room_runtime</string>
    <string>host-daemon</string>
    <string>--auto-update</string>
    <string>--host-daemon-port</string>
    <string>$host_daemon_port</string>
    <string>--server-url</string>
    <string>$escaped_server</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>ROOM_APP_NPM_PREFIX</key><string>$escaped_room_runtime_npm_prefix</string>
    <key>ROOM_DATA_DIR</key><string>$escaped_data_dir</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$escaped_data_dir/logs/launchd.log</string>
  <key>StandardErrorPath</key><string>$escaped_data_dir/logs/launchd.log</string>
</dict>
</plist>
EOF
  launchctl bootout "gui/$(id -u)" "$service_file" >/dev/null 2>&1 || true
  if ! launchctl_error=$(launchctl bootstrap "gui/$(id -u)" "$service_file" 2>&1); then
    fail_step "Could not register the Cloudroom host-daemon launch agent $service_label."
    [ -z "$launchctl_error" ] || detail "launchctl: $launchctl_error" >&2
    exit 1
  fi
  if ! wait_for_daemon_connection "the launch agent"; then
    fail_step "The Cloudroom host-daemon launch agent started but did not connect to $server_url."
    detail "See $data_dir/logs/launchd.log for the daemon error." >&2
    exit 1
  fi
  complete_step "Installed and started the launch agent"
  printf '\n'
  log "$(green "●")" "$(bold "Cloudroom machine is ready")"
  printf '\n'
  ready_row "server" "$(cyan "$server_url")"
  ready_row "daemon" "http://127.0.0.1:$host_daemon_port"
  ready_row "data" "$data_dir"
  ready_row "service" "$service_file"
  printf '\n'
  detail "Uninstall: launchctl bootout gui/$(id -u) '$service_file' && rm '$service_file'"
else
  service_dir="$HOME/.config/systemd/user"
  service_target=default.target
  if [ "$systemd_scope" = --system ]; then
    service_dir="$canonical_data_dir/systemd"
    service_target=multi-user.target
    owned_launcher="$canonical_data_dir/npm/bin/room-runtime"
    if [ "$room_runtime" != "$owned_launcher" ]; then
      mkdir -p "$data_dir/npm/bin"
      ln -sf "$room_runtime" "$owned_launcher"
      room_runtime="$owned_launcher"
    fi
  fi
  service_name="cloudroom-host-daemon-$service_slug"
  service_file="$service_dir/$service_name.service"
  mkdir -p "$service_dir"
  escaped_node_bin=$(systemd_escape "$node_bin")
  escaped_room_runtime=$(systemd_escape "$room_runtime")
  escaped_room_runtime_npm_prefix=$(systemd_escape "$room_runtime_npm_prefix")
  escaped_server=$(systemd_escape "$server_url")
  escaped_data_dir=$(systemd_escape "$data_dir")
  escaped_home=$(systemd_escape "$HOME")
  escaped_legacy_data_dir=$(systemd_escape "$legacy_default_data_dir")
  for legacy_service_name in \
    "bb-host-daemon-$service_slug" \
    "bb-host-daemon-$legacy_service_slug" \
    "cloudroom-host-daemon-$legacy_service_slug"; do
    legacy_service_file="$service_dir/$legacy_service_name.service"
    if [ "$legacy_service_file" != "$service_file" ] && [ -f "$legacy_service_file" ] && \
       { { grep -F -- "--host-daemon-port \"$host_daemon_port\"" "$legacy_service_file" >/dev/null 2>&1 && \
           { grep -F -- "Environment=\"ROOM_DATA_DIR=$escaped_data_dir\"" "$legacy_service_file" >/dev/null 2>&1 || \
             grep -F -- "Environment=\"BB_DATA_DIR=$escaped_data_dir\"" "$legacy_service_file" >/dev/null 2>&1; }; } || \
         grep -F -- "Environment=\"BB_DATA_DIR=$escaped_legacy_data_dir\"" "$legacy_service_file" >/dev/null 2>&1; }; then
      systemctl "$systemd_scope" disable --now "$legacy_service_name.service" >/dev/null 2>&1 || true
      rm -f "$legacy_service_file"
    fi
  done
  cat >"$service_file" <<EOF
[Unit]
Description=Cloudroom host daemon for $server_host
After=network-online.target
Wants=network-online.target

[Service]
ExecStart="$escaped_node_bin" "$escaped_room_runtime" host-daemon --auto-update --host-daemon-port "$host_daemon_port" --server-url "$escaped_server"
Environment="ROOM_APP_NPM_PREFIX=$escaped_room_runtime_npm_prefix"
Environment="ROOM_DATA_DIR=$escaped_data_dir"
Environment="HOME=$escaped_home"
Restart=always
RestartSec=2

[Install]
WantedBy=$service_target
EOF
  systemctl "$systemd_scope" daemon-reload
  enable_unit="$service_name.service"
  if [ "$systemd_scope" = --system ]; then enable_unit="$service_file"; fi
  if ! systemctl_error=$(systemctl "$systemd_scope" enable "$enable_unit" 2>&1); then
    fail_step "The Cloudroom host-daemon systemd service could not be enabled."
    [ -z "$systemctl_error" ] || detail "systemctl: $systemctl_error" >&2
    detail "Inspect it with: journalctl $systemd_scope -u $service_name.service" >&2
    exit 1
  fi
  if ! systemctl_error=$(systemctl "$systemd_scope" restart "$service_name.service" 2>&1); then
    fail_step "The Cloudroom host-daemon systemd service was enabled, but it could not be restarted."
    [ -z "$systemctl_error" ] || detail "systemctl: $systemctl_error" >&2
    detail "Inspect it with: journalctl $systemd_scope -u $service_name.service" >&2
    exit 1
  fi
  if ! wait_for_daemon_connection "the systemd service"; then
    fail_step "The Cloudroom host-daemon systemd service started but did not connect to $server_url."
    detail "Inspect it with: journalctl $systemd_scope -u $service_name.service" >&2
    exit 1
  fi
  complete_step "Installed and started the systemd service ($systemd_scope)"
  printf '\n'
  log "$(green "●")" "$(bold "Cloudroom machine is ready")"
  printf '\n'
  ready_row "server" "$(cyan "$server_url")"
  ready_row "daemon" "http://127.0.0.1:$host_daemon_port"
  ready_row "data" "$data_dir"
  ready_row "service" "$service_file"
  printf '\n'
  # Linger starts the user's services at boot and keeps them after logout.
  if [ "$systemd_scope" = --system ] || loginctl enable-linger "$(id -un)" >/dev/null 2>&1; then
    detail "Starts automatically when this machine boots."
  else
    detail "Starts with your systemd user session."
  fi
  detail "Uninstall: systemctl $systemd_scope disable --now $service_name.service && rm '$service_file' && systemctl $systemd_scope daemon-reload"
fi
# end of install.sh
