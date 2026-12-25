#!/usr/bin/env bash
# Remove an apply child cleanly: archive the thread, then delete its worktree.
#
#   cleanup.sh [--dry-run] <threadId> [environmentId]
#
# environmentId is read from the thread when omitted. Refuses to delete an
# unmanaged environment: this script is for apply-child worktrees, never the
# project checkout. `environment delete` refuses while the thread is live, so
# archive always comes first.
set -euo pipefail

dry_run=0
if [ "${1:-}" = "--dry-run" ]; then
  dry_run=1
  shift
fi

thread_id="${1:-}"
explicit_env="${2:-}"
if [ -z "$thread_id" ]; then
  echo "usage: cleanup.sh [--dry-run] <threadId> [environmentId]" >&2
  exit 2
fi

thread_json="$(
  if ! room-cli thread show "$thread_id" --json 2>/dev/null; then
    echo "cleanup: cannot read thread $thread_id" >&2
    exit 1
  fi
)"
archived_at="$(printf '%s\n' "$thread_json" | sed -n 's/.*"archivedAt": \([^,]*\).*/\1/p' | head -1)"
environment_id="${explicit_env:-$(printf '%s\n' "$thread_json" | sed -n 's/.*"environmentId": "\([^"]*\)".*/\1/p' | head -1)}"

if [ -z "$environment_id" ]; then
  echo "thread: $thread_id"
  echo "environment: none"
  [ "$dry_run" -eq 1 ] && { echo "dry run: would archive thread"; exit 0; }
  room-cli thread archive "$thread_id" >/dev/null
  echo "archived thread (no environment)"
  exit 0
fi

environment_json="$(room-cli environment show "$environment_id" --json 2>/dev/null || true)"
if [ -z "$environment_json" ]; then
  echo "cleanup: cannot read environment $environment_id" >&2
  exit 1
fi

is_worktree="$(printf '%s\n' "$environment_json" | sed -n 's/.*"isWorktree": \(true\|false\).*/\1/p' | head -1)"
managed="$(printf '%s\n' "$environment_json" | sed -n 's/.*"managed": \(true\|false\).*/\1/p' | head -1)"
environment_path="$(printf '%s\n' "$environment_json" | sed -n 's/.*"path": "\([^"]*\)".*/\1/p' | head -1)"

echo "thread: $thread_id"
echo "environment: $environment_id ($environment_path)"

if [ "$is_worktree" != "true" ] || [ "$managed" != "true" ]; then
  echo "cleanup: refusing to delete unmanaged or non-worktree environment" >&2
  echo "cleanup: archive it only if you are sure; this script only removes apply worktrees" >&2
  exit 1
fi

if [ "$dry_run" -eq 1 ]; then
  [ "$archived_at" = "null" ] && echo "dry run: would archive thread"
  echo "dry run: would delete environment"
  exit 0
fi

if [ "$archived_at" = "null" ]; then
  room-cli thread archive "$thread_id" >/dev/null
else
  echo "thread already archived"
fi

room-cli environment delete "$environment_id" >/dev/null

thread_after="$(room-cli thread show "$thread_id" --json 2>/dev/null || true)"
if printf '%s\n' "$thread_after" | grep -q '"archivedAt": null'; then
  echo "cleanup: thread is still not archived" >&2
  exit 1
fi

for _ in 1 2 3 4 5 6 7 8 9 10; do
  env_after="$(room-cli environment show "$environment_id" --json 2>/dev/null || true)"
  if printf '%s\n' "$env_after" | grep -q '"status": "destroyed"' \
    || printf '%s\n' "$env_after" | grep -q '"phase": "parked"' \
    || { [ -n "$environment_path" ] && [ ! -e "$environment_path" ]; }; then
    echo "done: thread archived, environment parked/destroyed"
    exit 0
  fi
  sleep 1
done

echo "cleanup: delete requested, environment still present at $environment_path; check $environment_id" >&2
exit 1
