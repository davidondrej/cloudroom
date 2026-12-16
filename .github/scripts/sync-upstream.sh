#!/usr/bin/env bash
# Merge davidondrej/cloudroom main into the fork's default branch and ask
# publish-npx.yml to publish that exact commit. The workflow fetches
# upstream/main and provides the environment documented below.
#
# The fork keeps its own .github/workflows. GITHUB_TOKEN is a GitHub App token
# and cannot push workflow-file edits without the "workflows" permission, which
# the Actions token cannot be granted. Upstream code and docs merge normally;
# upstream CI workflow edits are intentionally left out.
set -euo pipefail

: "${DEFAULT_BRANCH:?DEFAULT_BRANCH is required}"
: "${GH_REPO:?GH_REPO is required}"

dry_run="${DRY_RUN:-false}"
event_name="${EVENT_NAME:-schedule}"
enable_nightly="${ENABLE_NIGHTLY:-false}"
tag_name="nightly-latest"
body_file=""
tag_error_file=""
cleanup() {
  rm -f "${body_file:-}" "${tag_error_file:-}"
}
trap cleanup EXIT

summary() {
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    printf '%s\n' "$@" >> "$GITHUB_STEP_SUMMARY"
  fi
}

write_summary() {
  summary "## Upstream sync"
  summary ""
  summary "- upstream: \`${upstream_sha}\`"
  summary "- npx before: \`${before_sha}\`"
  summary "- npx after: \`${after_sha}\`"
  summary "- merge: ${merge_result}"
  summary "- push: ${push_result}"
  summary "- nightly publish: ${dispatch_result}"
}

read_tag_sha() {
  local sha
  tag_error_file="$(mktemp)"
  if sha="$(gh api "repos/${GH_REPO}/git/ref/tags/${tag_name}" \
    --jq '.object.sha' 2>"${tag_error_file}")"; then
    printf '%s' "$sha"
    return 0
  fi
  if grep -q 'HTTP 404' "${tag_error_file}"; then
    printf ''
    return 0
  fi
  cat "${tag_error_file}" >&2
  return 1
}

dispatch_publish() {
  local sha="$1"
  gh workflow run publish-npx.yml \
    --ref "${DEFAULT_BRANCH}" \
    -f npm_tag=nightly \
    -f dry_run=false \
    -f commit_sha="${sha}" \
    -f automated=true
}

upstream_sha="$(git rev-parse upstream/main)"
upstream_short="$(git rev-parse --short upstream/main)"
before_sha="$(git rev-parse HEAD)"
after_sha="${before_sha}"
today="$(date -u +%Y-%m-%d)"
merge_result="not attempted"
push_result="not attempted"
dispatch_result="not attempted"

echo "upstream/main: ${upstream_sha}"
echo "npx before: ${before_sha}"
echo "event: ${event_name}; dry run: ${dry_run}; enable nightly: ${enable_nightly}"

if git merge-base --is-ancestor upstream/main HEAD; then
  echo "npx already contains upstream/main; no merge needed."
  merge_result="already current (upstream/main is an ancestor)"
  push_result="not needed"
else
  set +e
  git merge --no-ff --no-commit upstream/main
  merge_status=$?
  set -e

  if [ "${merge_status}" -ne 0 ]; then
    conflicts="$(git diff --name-only --diff-filter=U || true)"
    git merge --abort || true
    after_sha="${before_sha}"
    merge_result="conflict (merge aborted)"
    push_result="not attempted; npx unchanged at \`${before_sha}\`"
    dispatch_result="not attempted (merge conflict)"
    echo "Merge failed; aborted. Conflicting files:"
    printf '%s\n' "${conflicts}"

    write_summary

    if [ -z "${conflicts}" ]; then
      echo "::error::Upstream merge failed without reporting unmerged files."
      summary ""
      summary "The merge failed before conflicts were recorded; nothing was pushed."
      exit 1
    fi

    {
      summary ""
      summary "### Conflicting files"
      summary ""
      while IFS= read -r path; do
        if [ -n "${path}" ]; then
          summary "- \`${path}\`"
        fi
      done <<< "${conflicts}"
    }

    body_file="$(mktemp)"
    {
      echo "The upstream sync could not merge \`davidondrej/cloudroom\` \`main\` into \`${DEFAULT_BRANCH}\`."
      echo
      echo "- upstream: \`${upstream_sha}\`"
      echo "- npx before: \`${before_sha}\`"
      echo "- run: ${RUN_URL:-unavailable}"
      echo "- detected: ${today}"
      echo
      echo "The merge was aborted and nothing was pushed. \`${DEFAULT_BRANCH}\` still points at"
      echo "\`${before_sha}\`, and the nightly build uses that commit until the"
      echo "conflict is resolved."
      echo
      echo "### Conflicting files"
      echo
      while IFS= read -r path; do
        if [ -n "${path}" ]; then
          echo "- \`${path}\`"
        fi
      done <<< "${conflicts}"
      echo
      echo "Resolve the conflict locally, push the result to \`${DEFAULT_BRANCH}\`, then close this"
      echo "issue. The next sync run continues from there."
    } > "${body_file}"

    set +e
    gh label create upstream-sync --color B60205 \
      --description "Automatic upstream sync conflict" >/dev/null 2>&1
    issue_number="$(gh issue list --label upstream-sync --state all \
      --json number,title \
      --jq '.[] | select(.title == "Upstream sync conflict") | .number' 2>/dev/null \
      | head -n 1)"
    set -e

    issue_url=""
    issue_result=""
    if [ -n "${issue_number}" ]; then
      if gh issue edit "${issue_number}" \
        --title "Upstream sync conflict" --body-file "${body_file}" >/dev/null; then
        state="$(gh issue view "${issue_number}" --json state \
          --jq '.state' 2>/dev/null || true)"
        if [ "${state}" = "CLOSED" ]; then
          gh issue reopen "${issue_number}" >/dev/null || true
        fi
        issue_url="$(gh issue view "${issue_number}" --json url \
          --jq '.url' 2>/dev/null || true)"
        issue_result="updated #${issue_number} ${issue_url}"
      else
        issue_result="failed to update #${issue_number}"
      fi
    elif issue_url="$(gh issue create --title "Upstream sync conflict" \
      --label upstream-sync --body-file "${body_file}")"; then
      issue_result="opened ${issue_url}"
    else
      issue_result="failed to open the conflict issue"
    fi

    echo "Conflict issue: ${issue_result}"
    summary ""
    summary "- conflict issue: ${issue_result}"
    exit 1
  fi

  # GITHUB_TOKEN cannot push changes to workflow files. Keep the fork's CI
  # workflows exactly as they were before the merge; merge everything else.
  git rm -r -f --quiet --ignore-unmatch .github/workflows
  git checkout "${before_sha}" -- .github/workflows
  echo "Keeping the fork's .github/workflows unchanged."

  commit_message="Sync upstream Cloudroom ${upstream_short} (${today})"
  if ! git commit --allow-empty \
    -m "${commit_message}" \
    -m "Upstream commit: ${upstream_sha}"; then
    echo "::error::The clean merge could not be committed."
    merge_result="clean merge, commit failed"
    push_result="not attempted"
    dispatch_result="not attempted (commit failed)"
    write_summary
    exit 1
  fi

  after_sha="$(git rev-parse HEAD)"
  merge_result="clean merge commit \`${after_sha}\`"
  echo "Merge commit: ${after_sha}"

  if [ "${dry_run}" = "true" ]; then
    push_result="skipped (workflow_dispatch dry_run=true; commit is local only)"
    dispatch_result="skipped (dry run)"
    echo "Dry run: merge commit created locally but not pushed."
    write_summary
    exit 0
  fi

  push_log="$(mktemp)"
  set +e
  git push origin "HEAD:${DEFAULT_BRANCH}" > "${push_log}" 2>&1
  push_status=$?
  set -e
  cat "${push_log}"

  if [ "${push_status}" -ne 0 ]; then
    push_result="rejected (git push exit ${push_status})"
    dispatch_result="not attempted (push rejected)"
    echo "::error::Push to origin/${DEFAULT_BRANCH} was rejected; the branch was not updated."
    write_summary
    summary ""
    summary "### Push rejected"
    summary ""
    summary '```text'
    while IFS= read -r line; do
      summary "${line}"
    done < "${push_log}"
    summary '```'
    rm -f "${push_log}"
    exit 1
  fi
  rm -f "${push_log}"

  push_result="pushed to origin/${DEFAULT_BRANCH}"
fi

if [ "${dry_run}" = "true" ]; then
  dispatch_result="skipped (dry run)"
  write_summary
  exit 0
fi

if [ "${enable_nightly}" != "true" ]; then
  dispatch_result="skipped (ENABLE_NIGHTLY is not true)"
  write_summary
  exit 0
fi

if ! tag_sha="$(read_tag_sha)"; then
  dispatch_result="failed (could not read ${tag_name}; retry next hour)"
  echo "::error::Could not read the ${tag_name} tag; refusing to dispatch a duplicate publish."
  write_summary
  exit 1
fi

if [ "${tag_sha}" = "${after_sha}" ]; then
  dispatch_result="not needed (${tag_name} already points at \`${after_sha}\`)"
  echo "Nightly is already at ${after_sha}; not dispatching."
  write_summary
  exit 0
fi

echo "Dispatching publish-npx.yml for ${after_sha} (${tag_name}: ${tag_sha:-missing})"
if ! dispatch_publish "${after_sha}"; then
  dispatch_result="failed (workflow_dispatch rejected; retry next hour)"
  echo "::error::Could not dispatch publish-npx.yml; the next sync run will retry."
  write_summary
  exit 1
fi

dispatch_result="requested publish-npx.yml for \`${after_sha}\`"
write_summary
