#!/usr/bin/env bash
# Pass 2 fan-out planner: count files and diff lines per area for a range.
#
#   plan-areas.sh [from [to]]
#   plan-areas.sh <from>..<to>
#
# Default range is HEAD..upstream/main. The fan-out thresholds are the locked
# SPEC values: more than 120 files or more than 4,000 diff lines, across at
# least two areas. FANOUT_FILE_LIMIT and FANOUT_LINE_LIMIT exist for tests; do
# not set them in normal use.
set -euo pipefail

repo_root="${CLOUDROOM_REPO:-/root/code/npx-Cloudroom}"
if [ ! -d "$repo_root/.git" ]; then
  echo "plan-areas: $repo_root is not a git checkout" >&2
  exit 1
fi
cd "$repo_root"

case "$#" in
  0) range="HEAD..upstream/main" ;;
  1)
    case "$1" in
      *..*) range="$1" ;;
      *) echo "plan-areas: range must be <from>..<to>" >&2; exit 2 ;;
    esac
    ;;
  2) range="$1..$2" ;;
  *) echo "usage: plan-areas.sh [from [to]] | plan-areas.sh <from>..<to>" >&2; exit 2 ;;
esac

file_limit="${FANOUT_FILE_LIMIT:-120}"
line_limit="${FANOUT_LINE_LIMIT:-4000}"

if ! commit_count="$(git rev-list --count "$range" 2>/dev/null)"; then
  echo "plan-areas: bad range: $range" >&2
  exit 2
fi

declare -A files lines
areas=(gui/apps gui/packages gui/plugins core other)
for area in "${areas[@]}"; do
  files["$area"]=0
  lines["$area"]=0
done

total_files=0
total_lines=0
while IFS=$'\t' read -r added deleted path; do
  [ -n "${path:-}" ] || continue
  case "$path" in
    gui/apps/*)     area=gui/apps ;;
    gui/packages/*) area=gui/packages ;;
    gui/plugins/*)  area=gui/plugins ;;
    core/*)         area=core ;;
    *)              area=other ;;
  esac
  delta=0
  [[ "$added" =~ ^[0-9]+$ ]] && delta=$((delta + added))
  [[ "$deleted" =~ ^[0-9]+$ ]] && delta=$((delta + deleted))
  files["$area"]=$((files["$area"] + 1))
  lines["$area"]=$((lines["$area"] + delta))
  total_files=$((total_files + 1))
  total_lines=$((total_lines + delta))
done < <(git diff --no-renames --numstat "$range")

changed_areas=0
for area in "${areas[@]}"; do
  case "$area" in
    other) continue ;;
  esac
  [ "${files[$area]}" -gt 0 ] && changed_areas=$((changed_areas + 1))
done

fanout=NO
reason="below threshold; one agent"
if [ "$total_files" -gt "$file_limit" ] || [ "$total_lines" -gt "$line_limit" ]; then
  if [ "$changed_areas" -ge 2 ]; then
    fanout=YES
    reason="split by area; max 4 children"
  else
    reason="single area; one agent"
  fi
fi

printf 'Range: %s\n' "$range"
printf 'Commits: %s\n' "$commit_count"
printf 'Files: %s, diff lines: %s\n\n' "$total_files" "$total_lines"
printf '%-14s %7s %9s\n' "Area" "Files" "Lines"
for area in "${areas[@]}"; do
  printf '%-14s %7s %9s\n' "$area" "${files[$area]}" "${lines[$area]}"
done
printf '\nThreshold: >%s files or >%s lines; areas with changes: %s' \
  "$file_limit" "$line_limit" "$changed_areas"
[ "${files[other]}" -gt 0 ] && printf ' (+%s other files, parent handles)' "${files[other]}"
printf '\nFan-out: %s (%s)\n' "$fanout" "$reason"
