#!/usr/bin/env bash
# Zero-token upstream watcher. Exits silently when there is nothing new.
# Never advances the ledger: that happens only after a digest is posted.
#
# When new commits appear, it parks them in pending.json and starts one fresh
# `Upstream review` run. A trigger marker suppresses duplicate starts while the
# review is working. The review thread deletes the marker after a successful
# digest; a stale marker is retried on a later tick.
set -euo pipefail

# The loop runner copies this file out of the repo, so do not derive the root
# from $BASH_SOURCE. Override with CLOUDROOM_REPO when the checkout moves.
repo_root="${CLOUDROOM_REPO:-/root/code/npx-Cloudroom}"
if [ ! -d "$repo_root/.git" ]; then
  echo "watcher: $repo_root is not a git checkout" >&2
  exit 1
fi
cd "$repo_root"

state_dir="$repo_root/automations/state"
mkdir -p "$state_dir"
seen="$state_dir/seen.txt"
pending="$state_dir/pending.json"
triggered="$state_dir/triggered"
touch "$seen"

# Real loop created by this change. Tests override this and ROOM_CLI.
review_loop_id="${CLOUDROOM_REVIEW_LOOP_ID:-auto_edzklb7bvn0}"
project_id="${ROOM_PROJECT_ID:-proj_ht6svf2z25}"
# Longer than a normal review, shorter than the real 2h watcher interval, so a
# failed review is retried on the next scheduled tick instead of every tick.
fresh_seconds="${CLOUDROOM_TRIGGER_FRESH_SECONDS:-5400}"

with_timeout() {
  local seconds="$1"
  shift
  if command -v timeout >/dev/null 2>&1; then
    timeout "$seconds" "$@"
  else
    "$@"
  fi
}

upstream_url="https://github.com/davidondrej/cloudroom.git"
if ! git remote get-url upstream >/dev/null 2>&1; then
  git remote add upstream "$upstream_url"
fi

# Offline, rate-limited, or upstream down: say nothing, try again next tick.
if ! with_timeout 30 git fetch --quiet upstream main 2>/dev/null; then
  exit 0
fi

upstream_sha="$(git rev-parse upstream/main)"

# Newest upstream commits the fork does not contain, oldest first, then drop
# the ones already recorded in the ledger.
mapfile -t recent < <(git rev-list --reverse --max-count=200 upstream/main --not HEAD)

declare -a unseen=()
for sha in "${recent[@]}"; do
  if ! grep -qx "$sha" "$seen"; then
    unseen+=("$sha")
  fi
done

if [ "${#unseen[@]}" -eq 0 ]; then
  rm -f "$pending" "$triggered"
  exit 0
fi

count="${#unseen[@]}"
oldest="$(git show -s --format=%h "${unseen[0]}")"
newest="$(git show -s --format=%h "${unseen[count-1]}")"

{
  printf '{\n'
  printf '  "checked_at": "%s",\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf '  "upstream_head": "%s",\n' "$upstream_sha"
  printf '  "count": %s,\n' "$count"
  printf '  "oldest": "%s",\n' "$oldest"
  printf '  "newest": "%s",\n' "$newest"
  printf '  "commits": [\n'
  first=1
  for sha in "${unseen[@]}"; do
    [ "$first" -eq 1 ] || printf ',\n'
    first=0
    printf '    {"sha": "%s", "subject": "%s"}' \
      "$sha" "$(git show -s --format=%s "$sha" | sed 's/\\/\\\\/g; s/"/\\"/g')"
  done
  printf '\n  ]\n'
  printf '}\n'
} > "$pending.tmp"
mv "$pending.tmp" "$pending"

# One trigger per batch. While the marker is fresh, a review is either running
# or has not yet cleared its marker. If it is stale, the review failed or was
# stopped: retry once on this tick.
now="$(date +%s)"
marker_epoch=""
if [ -f "$triggered" ]; then
  marker_epoch="$(sed -n '1p' "$triggered" | tr -cd '0-9')"
fi
if [ -n "$marker_epoch" ]; then
  age=$((now - marker_epoch))
  if [ "$age" -ge 0 ] && [ "$age" -lt "$fresh_seconds" ]; then
    exit 0
  fi
fi

cli="${ROOM_CLI:-}"
if [ -z "$cli" ] || [ ! -x "$cli" ]; then
  cli="$(command -v room-cli || true)"
fi
if [ -z "$cli" ]; then
  rm -f "$triggered"
  echo "watcher: room-cli not found; will retry next tick" >&2
  exit 0
fi
if [ -z "$review_loop_id" ]; then
  rm -f "$triggered"
  echo "watcher: review loop id is not configured; will retry next tick" >&2
  exit 0
fi

# Start the review loop. This returns when the run is recorded, not when the
# review finishes, so the watcher stays far inside its 120s timeout.
if trigger_output="$(with_timeout 30 "$cli" loop run "$review_loop_id" --project "$project_id" --json 2>&1)"; then
  run_id="$(printf '%s\n' "$trigger_output" | sed -n 's/.*"id": "\([^"]*\)".*/\1/p' | head -1)"
  {
    printf '%s\n' "$now"
    printf '%s\n' "${run_id:-unknown}"
  } > "$triggered.tmp"
  mv "$triggered.tmp" "$triggered"
else
  rm -f "$triggered"
  echo "watcher: could not trigger review loop $review_loop_id; will retry next tick" >&2
  printf '%s\n' "$trigger_output" >&2
  exit 0
fi

# Desktop notice where the platform supports it. No output: the loop stays quiet.
if command -v notify-send >/dev/null 2>&1; then
  notify-send -a Cloudroom "Upstream: ${count} new commit(s)" "${oldest}..${newest} — starting Upstream review." 2>/dev/null || true
fi

exit 0
