#!/usr/bin/env bash
# Pure release-gate decisions for the cloudroom-npx workflow.
#
# This script has no side effects. The publish workflow calls it for the
# decisions it can make before a job starts (exact SHA, tag direction, channel,
# stable approval), and gui/packages/scripts/test/nightly-release-gates.test.ts
# exercises every branch without GitHub credentials.
set -euo pipefail

refuse() {
  printf '::error::%s\n' "$*" >&2
  return 1
}

note() {
  printf '%s\n' "$*"
}

usage() {
  cat <<'EOF'
Usage: nightly-release-gates.sh <command> [arguments]

Commands:
  exact-sha <sha>
      Accept only a full lowercase 40-character Git SHA.
  tag-direction <compare-status> [current-sha] [target-sha]
      Allow ahead|identical; refuse behind|diverged|anything else.
  scheduled-tag <event-name> <requested-tag>
      Print nightly for schedule; otherwise print the requested tag.
  channel <event-name> <npm-tag> <automated>
      Refuse scheduled or automated runs that are not nightlies.
  stable-approval <event-name> <npm-tag> <dry-run> <approve-latest> <automated>
      For latest, require workflow_dispatch, dry_run=false, explicit approval,
      and no automated flag. Other tags pass through.
  publish <event-name> <npm-tag> <dry-run> <approve-latest> <automated>
      Full gate for the publish job: no dry runs, channel rules, and stable
      approval.
EOF
}

exact_sha() {
  local sha="${1:-}"
  if [[ ! "${sha}" =~ ^[0-9a-f]{40}$ ]]; then
    refuse "commit_sha must be a full lowercase 40-character Git SHA, got '${sha}'."
    return 1
  fi
  note "commit_sha ${sha} is an exact SHA."
}

tag_direction() {
  local status="${1:-}"
  local current="${2:-nightly-latest}"
  local target="${3:-target}"
  case "${status}" in
    ahead)
      note "nightly-latest ${current} is an ancestor of ${target}; the tag may move forward."
      ;;
    identical)
      note "nightly-latest already points at ${target}; no move needed."
      ;;
    behind|diverged)
      refuse "Target ${target} is ${status} relative to nightly-latest ${current}; refusing to move nightly backwards."
      return 1
      ;;
    *)
      refuse "Unknown nightly-latest comparison '${status}' for ${current}...${target}; refusing to move the tag."
      return 1
      ;;
  esac
}

scheduled_tag() {
  local event="${1:-}"
  local requested="${2:-}"
  if [ "${event}" = "schedule" ]; then
    printf 'nightly\n'
  else
    printf '%s\n' "${requested}"
  fi
}

channel() {
  local event="${1:-}"
  local tag="${2:-}"
  local automated="${3:-false}"
  case "${tag}" in
    latest|nightly) ;;
    *)
      refuse "Unsupported npm tag: ${tag}"
      return 1
      ;;
  esac
  if [ "${event}" = "schedule" ] && [ "${tag}" != "nightly" ]; then
    refuse "Scheduled runs may only publish the nightly channel; got ${tag}."
    return 1
  fi
  if [ "${automated}" = "true" ] && [ "${tag}" != "nightly" ]; then
    refuse "Automated runs may only publish the nightly channel; got ${tag}."
    return 1
  fi
  note "channel gate passed: event=${event} tag=${tag} automated=${automated}"
}

stable_approval() {
  local event="${1:-}"
  local tag="${2:-}"
  local dry_run="${3:-}"
  local approve_latest="${4:-false}"
  local automated="${5:-false}"
  if [ "${tag}" != "latest" ]; then
    return 0
  fi
  if [ "${event}" != "workflow_dispatch" ]; then
    refuse "Stable latest requires a manual workflow_dispatch; got ${event}."
    return 1
  fi
  if [ "${dry_run}" != "false" ]; then
    refuse "Stable latest requires dry_run=false; got ${dry_run}."
    return 1
  fi
  if [ "${approve_latest}" != "true" ]; then
    refuse "Stable latest requires explicit approval: set approve_latest=true after user approval."
    return 1
  fi
  if [ "${automated}" = "true" ]; then
    refuse "Automated runs may not publish stable latest."
    return 1
  fi
  note "stable approval gate passed."
}

publish_gate() {
  local event="${1:-}"
  local tag="${2:-}"
  local dry_run="${3:-}"
  local approve_latest="${4:-false}"
  local automated="${5:-false}"
  if [ "${dry_run}" != "false" ]; then
    refuse "Dry run: no publish is allowed (dry_run=${dry_run})."
    return 1
  fi
  channel "${event}" "${tag}" "${automated}"
  if [ "${tag}" = "latest" ]; then
    stable_approval "${event}" "${tag}" "${dry_run}" "${approve_latest}" "${automated}"
    return 0
  fi
  note "nightly publish gate passed: event=${event}."
}

command="${1:-}"
if [ -z "${command}" ]; then
  usage >&2
  exit 2
fi
shift

case "${command}" in
  exact-sha) exact_sha "${1:-}" ;;
  tag-direction) tag_direction "${1:-}" "${2:-nightly-latest}" "${3:-target}" ;;
  scheduled-tag) scheduled_tag "${1:-}" "${2:-}" ;;
  channel) channel "${1:-}" "${2:-}" "${3:-false}" ;;
  stable-approval) stable_approval "${1:-}" "${2:-}" "${3:-}" "${4:-false}" "${5:-false}" ;;
  publish) publish_gate "${1:-}" "${2:-}" "${3:-}" "${4:-false}" "${5:-false}" ;;
  help|-h|--help) usage ;;
  *)
    printf '::error::Unknown command: %s\n' "${command}" >&2
    usage >&2
    exit 2
    ;;
esac
