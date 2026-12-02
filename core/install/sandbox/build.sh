#!/bin/bash
# Build the session container image (Dockerfile beside this script) for one container per session.
#   build.sh docker|podman TAG AGENT_UID AGENT_GID [AGENT_HOME]
# Run it as the account Core drives the engine with (configure.py runs it as cloudroom): Podman keeps one image
# store per account, so an image built by another account may not be the one Core finds.
set -euo pipefail

fail() { echo "Cloudroom sandbox image: $*" >&2; exit 1; }

[ $# = 4 ] || [ $# = 5 ] || fail 'usage: build.sh docker|podman TAG AGENT_UID AGENT_GID [AGENT_HOME]'
engine=$1 tag=$2 uid=$3 gid=$4 home=${5:-/home/cloudroom-agent}
case $engine in docker|podman) ;; *) fail "the engine must be docker or podman, not '$engine'" ;; esac
[[ $tag =~ ^[a-z0-9][a-z0-9._/-]*:[A-Za-z0-9_][A-Za-z0-9_.-]*$ ]] || fail "'$tag' is not an image tag such as cloudroom-sandbox:1.2.3"
[[ $uid =~ ^[1-9][0-9]*$ && $gid =~ ^[1-9][0-9]*$ ]] || fail 'AGENT_UID and AGENT_GID must be numeric and not root'
[[ $home =~ ^/[A-Za-z0-9._/-]+$ ]] || fail "AGENT_HOME must be an absolute path, not '$home'"
command -v "$engine" >/dev/null || fail "$engine is not installed. Install it, or choose the other engine."
# `info` needs the daemon (Docker) or the service (rootful Podman) that Core will use.
"$engine" info >/dev/null 2>&1 || fail "$engine is installed, but the $(id -un) account cannot use it. \
Check that the engine is running and that this account may reach it (for Docker, the docker group)."

exec "$engine" build --pull --tag "$tag" --build-arg AGENT_UID="$uid" --build-arg AGENT_GID="$gid" --build-arg AGENT_HOME="$home" \
  "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
