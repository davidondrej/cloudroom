#!/usr/bin/env bash
# Approved private staging only. Validate immutable local image before Compose
# sees state mounts. Never install packages, mutate the host or configure routes.
set -euo pipefail
image="${BAPX_MAIL_IMAGE_ID:?immutable local image ID required}"
[[ "$image" =~ ^sha256:[a-f0-9]{64}$ ]] || { echo "Private stage requires an immutable local image ID" >&2; exit 1; }
[[ "$(docker image inspect --format '{{.Id}}' "$image")" = "$image" ]] || { echo "Reviewed local image ID unavailable" >&2; exit 1; }
project="${BAPX_MAIL_COMPOSE_PROJECT:-bapx-mail-stage}"
[[ "$project" = bapx-mail-stage || "$project" =~ ^bapx-mail-stage-qa-[0-9]+-[0-9]+$ ]] || { echo "Invalid private stage project name" >&2; exit 1; }
here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
exec docker compose -p "$project" -f "$here/compose.yml" up -d --no-build
