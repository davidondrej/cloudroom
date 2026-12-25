#!/usr/bin/env bash
# Pass 1 collector: every new upstream commit, metadata only, no diff bodies.
# Prints a markdown bundle for the agent. Exits 1 when there is nothing to do.
set -euo pipefail

# The loop runner copies this file out of the repo, so do not derive the root
# from $BASH_SOURCE. Override with CLOUDROOM_REPO when the checkout moves.
repo_root="${CLOUDROOM_REPO:-/root/code/npx-Cloudroom}"
if [ ! -d "$repo_root/.git" ]; then
  echo "watcher: $repo_root is not a git checkout" >&2
  exit 1
fi
cd "$repo_root"

# Range: explicit args win, else the SHAs the watcher parked in pending.json.
if [ "$#" -ge 2 ]; then
  from="$1"; to="$2"
  range="${from}..${to}"
  mapfile -t shas < <(git rev-list --reverse "$range")
else
  pending="$repo_root/automations/state/pending.json"
  if [ ! -s "$pending" ]; then
    exit 1
  fi
  seen="$repo_root/automations/state/seen.txt"
  mapfile -t pending_shas < <(sed -n 's/.*"sha": "\([0-9a-f]\{7,\}\)".*/\1/p' "$pending")
  shas=()
  for sha in "${pending_shas[@]}"; do
    if [ ! -f "$seen" ] || ! grep -qx "$sha" "$seen"; then
      shas+=("$sha")
    fi
  done
  range="pending batch"
fi

if [ "${#shas[@]}" -eq 0 ]; then
  exit 1
fi

fork_files="$(mktemp)"
git diff --name-only "$(git merge-base upstream/main HEAD)" HEAD | LC_ALL=C sort > "$fork_files"
trap 'rm -f "$fork_files"' EXIT

echo "# Upstream batch"
echo
echo "- range: \`${range}\`"
echo "- commits: ${#shas[@]}"
echo "- generated: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
echo

for sha in "${shas[@]}"; do
  short="$(git show -s --format=%h "$sha")"
  subject="$(git show -s --format=%s "$sha")"
  date="$(git show -s --format=%ad --date=short "$sha")"
  private="$(git show -s --format=%B "$sha" | sed -n 's/^Private-Commit: //p')"

  echo "## ${short} — ${subject}"
  echo
  echo "- date: ${date}"
  [ -n "$private" ] && echo "- private commit: \`${private}\` (not readable)"
  echo

  # Changelog entries: the only human-written feature list upstream publishes.
  changelog="$(git show "$sha" -- gui/CHANGELOG.md | sed -n 's/^+//p' | grep -v '^+++' | grep -E '^(## |### |\- )' || true)"
  if [ -n "$changelog" ]; then
    echo "### Changelog additions"
    echo
    printf '%s\n' "$changelog" | head -40
    echo
  fi

  # API surface changes are the fork's highest-risk category.
  api="$(git show "$sha" -- core/docs/api.md | sed -n 's/^+//p' | grep -v '^++' | grep -v '^$' || true)"
  if [ -n "$api" ]; then
    echo "### core/docs/api.md additions"
    echo
    printf '%s\n' "$api" | head -25
    echo
  fi

  # Collision forecast: files this commit touches that the fork has modified.
  echo "### Files"
  echo
  git show --name-only --format="" "$sha" | grep -v '^$' | LC_ALL=C sort > /tmp/batch_files.$$
  total="$(wc -l < /tmp/batch_files.$$ | tr -d ' ')"
  echo "- changed: ${total}"
  overlap="$(LC_ALL=C comm -12 /tmp/batch_files.$$ "$fork_files" || true)"
  if [ -n "$overlap" ]; then
    echo "- collides with fork: $(printf '%s\n' "$overlap" | wc -l | tr -d ' ')"
    printf '%s\n' "$overlap" | head -15 | sed 's/^/  - `/; s/$/`/'
  else
    echo "- collides with fork: 0"
  fi
  echo "- areas: $(awk -F/ '{print $1"/"$2}' /tmp/batch_files.$$ | sort | uniq -c | sort -rn | head -6 | awk '{printf "%s(%s) ", $2, $1}')"
  rm -f /tmp/batch_files.$$
  echo
done
