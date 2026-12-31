#!/usr/bin/env bash
set -euo pipefail

if [[ ! $GITHUB_SHA =~ ^[0-9a-f]{40}$ ||
      ! $GITHUB_RUN_ID =~ ^[1-9][0-9]*$ ||
      ! $GITHUB_RUN_ATTEMPT =~ ^[1-9][0-9]*$ ]]; then
  echo 'Invalid GitHub release identity.' >&2
  exit 1
fi
if [[ ! $VPS_SSH_HOST =~ ^[a-zA-Z0-9]([a-zA-Z0-9.-]*[a-zA-Z0-9])?$ ||
      -z $VPS_SSH_KNOWN_HOSTS || -z $VPS_SSH_PRIVATE_KEY ]]; then
  echo 'Missing or invalid production SSH configuration.' >&2
  exit 1
fi

host=${VPS_SSH_HOST,,}

umask 077
ssh_dir=$(mktemp -d "$RUNNER_TEMP/agency-web-ssh.XXXXXXXX")
trap 'rm -rf -- "$ssh_dir"' EXIT
printf '%s\n' "$VPS_SSH_PRIVATE_KEY" > "$ssh_dir/key"
printf '%s\n' "$VPS_SSH_KNOWN_HOSTS" > "$ssh_dir/known_hosts"
unset VPS_SSH_PRIVATE_KEY VPS_SSH_KNOWN_HOSTS

status=0
LC_ALL=C ssh -E "$ssh_dir/client.log" -F /dev/null -nT -i "$ssh_dir/key" \
  -o BatchMode=yes -o IdentitiesOnly=yes \
  -o StrictHostKeyChecking=yes -o GlobalKnownHostsFile=/dev/null \
  -o "UserKnownHostsFile=$ssh_dir/known_hosts" \
  -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=2 \
  -- "bapx-web-deploy@$host" \
  "deploy-web $GITHUB_SHA $GITHUB_RUN_ID $GITHUB_RUN_ATTEMPT" || status=$?
# Only the local OpenSSH diagnostic can authorize a second runner. Remote stderr
# remains separate, including when the forced command itself returns 255.
if [[ -f $ssh_dir/client.log ]]; then
  cat "$ssh_dir/client.log" >&2
fi
if [[ $status == 255 && ${BAPX_ALLOW_CONNECT_RETRY:-} == 'true' &&
      -f $ssh_dir/client.log ]]; then
  diagnostic=$(tr -d '\r' < "$ssh_dir/client.log")
  if [[ $diagnostic == "ssh: connect to host $host port 22: Connection timed out" ]]; then
    echo 'retry_connect=true' >> "$GITHUB_OUTPUT"
    echo 'Initial TCP connection timed out. Scheduling one fresh runner.'
    exit 0
  fi
fi
exit "$status"
