#!/usr/bin/env bash
# Resolve the provider/model for one pass-2 area child.
#
#   resolve-model.sh <area>
#
# Reads automations/config.json (override with MODEL_CONFIG), tries the area
# entry, then each fallback, and checks the model really exists with
# `room-cli provider models <provider>`. Prints:
#
#   provider=<id>
#   model=<id>
#   source=area|fallback|unreviewed
#
# Exits 1 when nothing works, so the parent marks the area unreviewed instead
# of substituting silently.
set -euo pipefail

repo_root="${CLOUDROOM_REPO:-/root/code/npx-Cloudroom}"
config="${MODEL_CONFIG:-$repo_root/automations/config.json}"
room_cli="${ROOM_CLI:-room-cli}"
area="${1:-}"

if [ -z "$area" ]; then
  echo "usage: resolve-model.sh <area>" >&2
  exit 2
fi

if [ ! -f "$config" ]; then
  echo "resolve-model: no config at $config" >&2
  exit 1
fi

model_available() {
  local provider="$1" model="$2" models
  if ! models="$("$room_cli" provider models "$provider" --json 2>/dev/null)"; then
    return 1
  fi
  printf '%s' "$models" | grep -Fq "\"model\": \"$model\""
}

try_candidate() {
  local provider="$1" model="$2" source="$3"
  [ -n "$provider" ] && [ -n "$model" ] || return 1
  attempted+=("${provider}/${model}")
  if model_available "$provider" "$model"; then
    printf 'provider=%s\nmodel=%s\nsource=%s\n' "$provider" "$model" "$source"
    return 0
  fi
  return 1
}

declare -a attempted=()
area_line="$(grep -F "\"$area\":" "$config" | head -1 || true)"
if [ -n "$area_line" ]; then
  area_provider="$(printf '%s\n' "$area_line" | sed -n 's/.*"provider"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')"
  area_model="$(printf '%s\n' "$area_line" | sed -n 's/.*"model"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')"
  if try_candidate "$area_provider" "$area_model" area; then
    exit 0
  fi
fi

fallback_block="$(sed -n '/"fallback"[[:space:]]*:[[:space:]]*\[/,/\]/p' "$config")"
mapfile -t fallback_objects < <(printf '%s\n' "$fallback_block" | grep -o '{[^}]*}' || true)
for object in "${fallback_objects[@]}"; do
  provider="$(printf '%s\n' "$object" | sed -n 's/.*"provider"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')"
  model="$(printf '%s\n' "$object" | sed -n 's/.*"model"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')"
  if try_candidate "$provider" "$model" fallback; then
    exit 0
  fi
done

printf 'provider=\nmodel=\nsource=unreviewed\n'
printf 'failed=%s\n' "$(IFS=,; echo "${attempted[*]:-none}")"
exit 1
