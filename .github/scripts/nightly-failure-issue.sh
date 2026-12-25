#!/usr/bin/env bash
# Open or update the single nightly failure issue for the current workflow run.
#
# The workflow passes the run metadata in the environment. The issue body links
# the run, records the failed jobs, and includes the failed-job log tail when
# the token can read Actions logs. It never runs npm or moves a Git/npm tag.
set -euo pipefail

: "${GH_REPO:?GH_REPO is required}"
: "${RUN_URL:?RUN_URL is required}"

# Forks and mirrors often disable Issues. The reporter is best-effort: a
# disabled issue tracker must not turn an otherwise published nightly red.
issues_enabled="$(gh api "repos/${GH_REPO}" --jq '.has_issues' 2>/dev/null || echo true)"
if [ "${issues_enabled}" = "false" ]; then
  echo "::warning::GitHub Issues are disabled for ${GH_REPO}; skipping the nightly failure issue."
  exit 0
fi

title="${ISSUE_TITLE:-Cloudroom nightly pipeline failed}"
label="${ISSUE_LABEL:-nightly-failure}"
version="${PACKAGE_VERSION:-unknown}"
commit="${TARGET_SHA:-unknown}"
run_id="${RUN_ID:-}"
results="${NEEDS_RESULTS:-unknown}"

body_file="$(mktemp)"
logs_file="$(mktemp)"
cleanup() {
  rm -f "${body_file}" "${logs_file}"
}
trap cleanup EXIT

logs_available="false"
if [ -n "${run_id}" ] && gh run view "${run_id}" --repo "${GH_REPO}" --log-failed \
  > "${logs_file}" 2>/dev/null; then
  if [ -s "${logs_file}" ]; then
    logs_available="true"
  fi
fi

{
  echo "The Cloudroom nightly pipeline failed."
  echo
  echo "- Workflow run: ${RUN_URL}"
  echo "- Commit: \`${commit}\`"
  echo "- Version: \`${version}\`"
  echo "- Jobs: ${results}"
  echo
  echo "The previous nightly remains available on npm. This job only reports the"
  echo "failure; it does not roll back the npm \`nightly\` dist-tag or the"
  echo "\`nightly-latest\` Git tag automatically."
  echo
  echo "Follow [the nightly runbook](https://github.com/${GH_REPO}/blob/${DEFAULT_BRANCH:-npx}/docs/releases/nightly-runbook.md)."
  if [ "${logs_available}" = "true" ]; then
    echo
    echo "<details><summary>Failed job logs (last 200 lines)</summary>"
    echo
    echo '```text'
    tail -n 200 "${logs_file}"
    echo '```'
    echo
    echo "</details>"
  else
    echo
    echo "Failed-job logs are available on the workflow run page above."
  fi
} > "${body_file}"

set +e
gh label create "${label}" --repo "${GH_REPO}" --color B60205 \
  --description "Nightly pipeline failure" >/dev/null 2>&1
set -e

number=""
set +e
number="$(gh issue list --repo "${GH_REPO}" --label "${label}" --state all \
  --json number,title \
  --jq ".[] | select(.title == \"${title}\") | .number" 2>/dev/null \
  | head -n 1)"
set -e

if [ -n "${number}" ]; then
  state="$(gh issue view "${number}" --repo "${GH_REPO}" --json state \
    --jq '.state' 2>/dev/null || true)"
  gh issue comment "${number}" --repo "${GH_REPO}" --body-file "${body_file}" >/dev/null
  if [ "${state}" = "CLOSED" ]; then
    gh issue reopen "${number}" --repo "${GH_REPO}" >/dev/null || true
  fi
  issue_url="$(gh issue view "${number}" --repo "${GH_REPO}" --json url \
    --jq '.url' 2>/dev/null || true)"
  echo "Updated ${label} issue #${number} ${issue_url}"
else
  issue_url="$(gh issue create --repo "${GH_REPO}" --title "${title}" \
    --label "${label}" --body-file "${body_file}")"
  echo "Opened ${label} issue ${issue_url}"
fi
