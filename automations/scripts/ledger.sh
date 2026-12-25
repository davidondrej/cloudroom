#!/usr/bin/env bash
# Upstream ledger: the only writer of automations/state/seen.txt.
#
#   ledger.sh add <sha>                          mark a SHA as digested
#   ledger.sh mark <sha> take                    record a decision
#   ledger.sh mark <sha> skip:<reason>           record a skip and its reason
#   ledger.sh mark <sha> mod:<constraint>        record a modified approval
#   ledger.sh list                               show the ledger and recent decisions
#
# seen.txt is one full SHA per line, append-only. decisions.md is the human
# decision log. A failure before the temp files are moved leaves both untouched.
set -euo pipefail

repo_root="${CLOUDROOM_REPO:-/root/code/npx-Cloudroom}"
if [ ! -d "$repo_root/.git" ]; then
  echo "ledger: $repo_root is not a git checkout" >&2
  exit 1
fi
cd "$repo_root"

state_dir="$repo_root/automations/state"
seen="$state_dir/seen.txt"
decisions="$repo_root/automations/decisions.md"
mkdir -p "$state_dir"
touch "$seen"
if [ ! -f "$decisions" ]; then
  printf '# Upstream decisions\n\nAppend-only. Written by `automations/scripts/ledger.sh mark`.\n\n' > "$decisions"
fi

usage() {
  sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'
  exit 2
}

resolve_sha() {
  local input="$1" full
  if ! full="$(git rev-parse --verify --quiet "${input}^{commit}")"; then
    echo "ledger: not a commit in this checkout: $input" >&2
    exit 1
  fi
  printf '%s\n' "$full"
}

clean_note() {
  printf '%s' "$1" | tr '\n\r\t' '   ' | sed 's/  */ /g; s/^ //; s/ $//; s/`/'"'"'/g'
}

append_seen() {
  local full="$1" tmp
  if grep -qx "$full" "$seen"; then
    return 0
  fi
  tmp="$(mktemp "${seen}.tmp.XXXXXX")"
  { cat "$seen"; printf '%s\n' "$full"; } > "$tmp"
  mv "$tmp" "$seen"
}

cmd_add() {
  [ "$#" -eq 1 ] || usage
  local full
  full="$(resolve_sha "$1")" || exit 1
  append_seen "$full"
}

cmd_mark() {
  [ "$#" -eq 2 ] || usage
  local full verb note tmp_seen tmp_decisions line
  full="$(resolve_sha "$1")" || exit 1
  case "$2" in
    take)     verb=take; note="" ;;
    skip:?*)  verb=skip; note="$(clean_note "${2#skip:}")" ;;
    mod:?*)   verb=mod;  note="$(clean_note "${2#mod:}")" ;;
    *) echo "ledger: decision must be take, skip:<reason>, or mod:<constraint>" >&2; exit 2 ;;
  esac

  line="- $(date -u +%Y-%m-%d) \`${full}\` ${verb}"
  [ -n "$note" ] && line="${line} — ${note}"

  tmp_seen="$(mktemp "${seen}.tmp.XXXXXX")"
  tmp_decisions="$(mktemp "${decisions}.tmp.XXXXXX")"
  if grep -qx "$full" "$seen"; then
    cat "$seen" > "$tmp_seen"
  else
    { cat "$seen"; printf '%s\n' "$full"; } > "$tmp_seen"
  fi
  { cat "$decisions"; printf '%s\n' "$line"; } > "$tmp_decisions"

  mv "$tmp_decisions" "$decisions"
  mv "$tmp_seen" "$seen"
}

cmd_list() {
  [ "$#" -eq 0 ] || usage
  local sha subject count
  count="$(grep -c . "$seen" || true)"
  printf 'Seen: %s\n' "$count"
  while IFS= read -r sha; do
    [ -n "$sha" ] || continue
    if subject="$(git show -s --format='%h %s' "$sha" 2>/dev/null)"; then
      printf '  %s\n' "$subject"
    else
      printf '  %s (not in this checkout)\n' "$sha"
    fi
  done < "$seen"
  printf '\nDecisions: %s\n' "$decisions"
  if [ -s "$decisions" ]; then
    grep '^- ' "$decisions" | tail -n 10 | sed 's/^/  /'
  fi
}

command="${1:-}"
[ "$#" -gt 0 ] && shift
case "$command" in
  add)  cmd_add "$@" ;;
  mark) cmd_mark "$@" ;;
  list) cmd_list "$@" ;;
  *)    usage ;;
esac
