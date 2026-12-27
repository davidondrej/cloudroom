#!/bin/bash
# AppImage launcher (#75): the AppImage unmounts when this exits, and a Chromium helper still
# running from the mount then dies with SIGBUS. Run the app as a child, then kill leftovers first.
# Only from its own mount: extracted or unpacked copies share a folder with other instances.

# Packaged npm starts Electron with an empty PATH. Keep that PATH intact for the child.
self="$(command -p readlink -f "$0")" || exit 1
appdir="${self%/*}"
app="$self.bin"

# WSL saves a full memory dump of each crashed process even with core files off (#2875): hundreds of MB
# each, with whatever was in memory. With core files off, keep only headers. The app's children inherit this.
read -r core_pattern 2>/dev/null < /proc/sys/kernel/core_pattern
if [[ "$core_pattern" == "|/wsl-capture-crash"* ]] && [ "$(ulimit -c)" = 0 ]; then
  echo 0 2>/dev/null > /proc/self/coredump_filter
fi

mounted=0
while read -r _ _ _ _ point _; do
  [ "$point" = "${appdir// /\\040}" ] && mounted=1 && break
done < /proc/self/mountinfo

if [ -n "$ELECTRON_RUN_AS_NODE" ] || [ "$mounted" -eq 0 ]; then
  exec -a "$0" "$app" "$@"
fi

( trap - INT QUIT; exec -a "$0" "$app" "$@" ) &
pid=$!
for signal in TERM INT HUP QUIT; do
  trap "kill -$signal $pid 2>/dev/null" "$signal"
done

wait "$pid"
status=$?
while [ "$status" -gt 128 ]; do
  if kill -0 "$pid" 2>/dev/null; then
    wait "$pid"
    status=$?
  else
    wait "$pid" 2>/dev/null
    reaped=$?
    [ "$reaped" -ne 127 ] && status=$reaped
    break
  fi
done
trap - TERM INT HUP QUIT

is_node_child() {
  local kv
  while IFS= read -r -d '' kv || [ -n "$kv" ]; do
    [ "$kv" = "ELECTRON_RUN_AS_NODE=1" ] && return 0
  done < "$1/environ" 2>/dev/null
  return 1
}

# Kill leftover Chromium helpers so unmounting won't SIGBUS them, but spare
# ELECTRON_RUN_AS_NODE=1 backend processes so Local agents survive a window crash (#75).
for ((round = 0; round < 20; round++)); do
  left=()
  for proc in /proc/[0-9]*; do
    exe="$(readlink "$proc/exe" 2>/dev/null)" || continue
    [[ "$exe" == "$appdir"/* ]] || continue
    is_node_child "$proc" && continue
    left+=("${proc#/proc/}")
  done
  [ "${#left[@]}" -eq 0 ] && break
  kill -KILL "${left[@]}" 2>/dev/null
  sleep 0.1
done

# Keep the AppImage mount open while any surviving backend process runs from it.
trap '' HUP
while :; do
  backend=0
  for proc in /proc/[0-9]*; do
    exe="$(readlink "$proc/exe" 2>/dev/null)" || continue
    [[ "$exe" == "$appdir"/* ]] && is_node_child "$proc" && { backend=1; break; }
  done
  [ "$backend" -eq 0 ] && break
  sleep 0.5
done

exit "$status"
