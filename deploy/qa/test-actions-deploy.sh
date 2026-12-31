#!/usr/bin/env bash
set -euo pipefail

work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
export RUNNER_TEMP=$work GITHUB_OUTPUT="$work/output"
export GITHUB_SHA=1111111111111111111111111111111111111111 GITHUB_RUN_ID=123 GITHUB_RUN_ATTEMPT=2
export VPS_SSH_HOST=fixture.invalid VPS_SSH_KNOWN_HOSTS=fixture VPS_SSH_PRIVATE_KEY=fixture
export PATH="$work:$PATH"
cat > "$work/ssh" <<'STUB'
#!/usr/bin/env bash
set -eu
[[ $1 == -E && ${!#} == "deploy-web $GITHUB_SHA $GITHUB_RUN_ID $GITHUB_RUN_ATTEMPT" ]]
printf '%s\r\n' "$CLIENT_LOG" > "$2"
printf '%s\n' "$REMOTE_ERROR" >&2
exit "$SSH_STATUS"
STUB
chmod 0700 "$work/ssh"
timeout_message="ssh: connect to host fixture.invalid port 22: Connection timed out"
check() {
  local expected=$1 expected_output=$2 result=0
  shift 2
  : > "$GITHUB_OUTPUT"
  env "$@" bash deploy/actions-deploy.sh > "$work/log" 2>&1 || result=$?
  if [[ $result != "$expected" || $(cat "$GITHUB_OUTPUT") != "$expected_output" ]]; then
    cat "$work/log" >&2
    echo "Unexpected exit $result or retry output for $*" >&2
    exit 1
  fi
}
export CLIENT_LOG='' REMOTE_ERROR='' SSH_STATUS=255 BAPX_ALLOW_CONNECT_RETRY=true
check 0 '' SSH_STATUS=0
check 0 retry_connect=true CLIENT_LOG="$timeout_message"
check 0 retry_connect=true VPS_SSH_HOST=FiXtUrE.InVaLiD CLIENT_LOG="$timeout_message"
check 255 '' CLIENT_LOG="$timeout_message" BAPX_ALLOW_CONNECT_RETRY=false
check 255 '' CLIENT_LOG='Host key verification failed.'
check 255 '' CLIENT_LOG='Permission denied (publickey).'
check 255 '' CLIENT_LOG='Connection reset by peer'
check 255 '' REMOTE_ERROR="$timeout_message"
check 42 '' SSH_STATUS=42
check 1 '' GITHUB_SHA=invalid
echo 'Production SSH dispatch regression checks passed.'
