#!/usr/bin/env bash
set -euo pipefail
umask 077

here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
repo=$(git -C "$here" rev-parse --show-toplevel)
keep=${BAPX_PILOT_KEEP:-0}
[[ "$keep" == 0 || "$keep" == 1 ]]
build_network=${BAPX_PILOT_BUILD_NETWORK:-default}
[[ "$build_network" == default || "$build_network" == host ]]
git_branch=
source_repo=$repo
git_url=https://github.com/getwinharris/agency.git
host=dynamic-check.example.test
if [[ "${1:-}" == --git ]]; then
    if [[ $# != 4 || "$keep" != 0 || ! "$3" =~ ^[0-9a-f]{40}$ || ! "$4" =~ ^[0-9a-f]{40}$ || "$3" == "$4" ]]; then
        echo 'Usage: verify.sh --git BRANCH EARLIER_SHA EXPECTED_BRANCH_SHA (without BAPX_PILOT_KEEP)' >&2
        exit 2
    fi
    git check-ref-format "refs/heads/$2"
    git_branch=$2
    baseline_sha=$3
    source_sha=$4
    host=git-rehearsal.app.bapx.in
else
    source_sha=$(git -C "$repo" rev-parse --verify "${1:-HEAD}^{commit}")
    baseline_sha=b5b01577d2991698f0ddac5d750ff23698b33a1a
fi

node_image=node:24-alpine@sha256:a0b9bf06e4e6193cf7a0f58816cc935ff8c2a908f81e6f1a95432d679c54fbfd
edge_image=nginx:1.28-alpine@sha256:a8b39bd9cf0f83869a2162827a0caf6137ddf759d50a171451b335cecc87d236
origin="https://$host:8443"
work=$(mktemp -d "${TMPDIR:-/tmp}/bapx-dynamic-hosting.XXXXXXXX")
suffix=${work##*.}
project="bapx-dynamic-${suffix,,}"
network="$project-edge"
ingress="$project-ingress"
data="$project-data"
fixture="$project-fixture"
edge="$project-proxy"
app=
volumes=()
port_binding=

cleanup() {
    local status=$? cleanup_failed=0 volume
    if (( status == 0 && keep == 1 )); then return; fi
    if (( status )); then
        if [[ -n "$app" ]]; then docker logs "$app" >&2 || true; fi
        if docker inspect "$edge" >/dev/null 2>&1; then docker logs "$edge" >&2 || true; fi
    fi
    if [[ -n "$app" ]]; then docker rm -f "$app" >/dev/null 2>&1 || true; fi
    docker rm -f "$edge" >/dev/null 2>&1 || true
    docker network rm "$network" >/dev/null 2>&1 || true
    if [[ -n "$port_binding" ]]; then docker network rm "$ingress" >/dev/null 2>&1 || true; fi
    for volume in ${volumes[@]+"${volumes[@]}"}; do
        docker volume rm "$volume" >/dev/null || cleanup_failed=1
    done
    rm -f -- "$work/owner-password" "$work/tls/key.pem" || cleanup_failed=1
    rm -rf -- "$work/source.git" "$work/source-baseline" "$work/source-candidate" || cleanup_failed=1
    if (( cleanup_failed )); then
        echo 'Could not remove all isolated fixture volumes or credentials.' >&2
        exit 1
    fi
    echo 'Removed isolated fixture volumes and credentials.'
    return "$status"
}
trap cleanup EXIT

if [[ -n "$git_branch" ]]; then
    source_repo="$work/source.git"
    git clone --quiet --bare --single-branch --no-tags --filter=blob:none --branch="$git_branch" "$git_url" "$source_repo"
    fetched=$(git -C "$source_repo" rev-parse --verify "refs/heads/$git_branch")
    if [[ "$fetched" != "$source_sha" ]] || ! git -C "$source_repo" merge-base --is-ancestor "$baseline_sha" "$fetched"; then
        echo 'Fetched branch or earlier commit does not match the exact rehearsal inputs.' >&2
        exit 1
    fi
fi
git -C "$source_repo" grep -q APP_BIND_ADDRESS "$source_sha" -- starters/app-admin/config.mjs

build() {
    local sha=$1 tag="$project:$2" context="$work/source-$2"
    mkdir "$context" || return
    git -C "$source_repo" archive "$sha" starters/app-admin |
        tar --same-permissions --no-same-owner -xf - -C "$context" || return
    docker build --network "$build_network" --file "$here/Dockerfile" \
        --build-arg "SOURCE_SHA=$sha" --tag "$tag" "$context" >&2 || return
    local id
    id=$(docker image inspect --format '{{.Id}}' "$tag") || return
    test "$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$id")" = "$sha" || return
    printf '%s\n' "$id"
}
baseline_image=$(build "$baseline_sha" baseline)
candidate_image=$(build "$source_sha" candidate)
test "$baseline_image" != "$candidate_image"

mkdir "$work/tls"
openssl rand -hex 24 > "$work/owner-password"
chmod 0444 "$work/owner-password"
openssl req -new -newkey rsa:2048 -noenc -x509 -days 1 -subj "/CN=$host" \
    -addext "subjectAltName=DNS:$host" -keyout "$work/tls/key.pem" -out "$work/tls/cert.pem" 2>/dev/null
chmod 0755 "$work/tls"
chmod 0444 "$work/tls/"{cert,key}.pem
docker network create --internal "$network" >/dev/null
docker volume create "$data" >/dev/null
volumes+=("$data")
docker volume create "$fixture" >/dev/null
volumes+=("$fixture")
docker run --rm --network none --mount "type=volume,source=$fixture,target=/fixture-data" \
    "$node_image" sh -ec 'chown 1000:1000 /fixture-data && chmod 0700 /fixture-data'

hardened=(--network "$network" --read-only --cap-drop ALL --security-opt no-new-privileges \
    --memory 256m --cpus .5 --pids-limit 64)
edge_ports=()
edge_config="$here/nginx.conf"
if [[ -n "$git_branch" ]]; then
    port_binding=127.0.0.1::8443
    edge_config="$work/nginx.conf"
    sed 's/dynamic-check\.example\.test/git-rehearsal.app.bapx.in/' "$here/nginx.conf" > "$edge_config"
    chmod 0444 "$edge_config"
elif (( keep == 1 )); then
    port_binding=127.0.0.1:8443:8443
fi
if [[ -n "$port_binding" ]]; then edge_ports=(--publish "$port_binding"); fi
docker run -d --name "$edge" --network-alias edge --user 101:101 "${hardened[@]}" "${edge_ports[@]}" \
    --tmpfs /tmp:rw,noexec,nosuid,nodev,size=16m \
    --mount "type=bind,src=$work/tls,dst=/tls,readonly" \
    --mount "type=bind,src=$edge_config,dst=/nginx.conf,readonly" \
    --entrypoint nginx "$edge_image" -c /nginx.conf -g 'daemon off;' >/dev/null
if [[ -n "$port_binding" ]]; then
    docker network create "$ingress" >/dev/null
    docker network connect "$ingress" "$edge"
    endpoint=$(docker port "$edge" 8443/tcp)
    [[ "$endpoint" =~ ^127\.0\.0\.1:([0-9]+)$ ]]
    host_port=${BASH_REMATCH[1]}
    origin="https://$host:$host_port"
fi

start() {
    local image_id=$1 data_volume=${3:-$data}
    app="$project-app-$2"
    docker run -d --name "$app" --network-alias app "${hardened[@]}" \
        --mount "type=volume,source=$data_volume,target=/private" \
        --mount "type=volume,source=$fixture,target=/fixture-data" \
        --mount "type=bind,source=$here/fixture.mjs,target=/fixture.mjs,readonly" \
        -e APP_ID=dynamic-pilot -e APP_NAME='Isolated Dynamic Pilot' -e "APP_ORIGIN=$origin" \
        --mount "type=bind,source=$work/owner-password,target=/owner-password,readonly" \
        -e APP_OWNER_PASSWORD_FILE=/owner-password \
        -e APP_DATA_DIR=/private -e APP_OWNER_EMAIL=owner@example.test \
        -e APP_EMAIL_FROM=sender@example.test -e APP_RESEND_API_KEY=fixture-only \
        -e APP_BIND_ADDRESS=0.0.0.0 -e NODE_OPTIONS=--import=/fixture.mjs \
        "$image_id" >/dev/null
    docker inspect "$app" | jq -e --arg net "$network" --arg image "$image_id" '
        .[0] | .Image == $image and ((.HostConfig.PortBindings // {}) | length) == 0
        and (.NetworkSettings.Networks | keys == [$net])' >/dev/null
    docker inspect "$edge" | jq -e --arg port "${host_port:-}" --arg net "$network" --arg ingress "$ingress" '
        .[0] | (.NetworkSettings.Networks | keys == (if $port != "" then [$net, $ingress] | sort else [$net] end)) and
        (.HostConfig.PortBindings // {} | keys == (if $port != "" then ["8443/tcp"] else [] end)) and
        (.NetworkSettings.Ports["8443/tcp"] // [] | if $port != "" then
          . == [{"HostIp":"127.0.0.1","HostPort":$port}]
        else length == 0 end)' >/dev/null
}

probe() {
    docker run --rm "${hardened[@]}" --user 1000:1000 -e "APP_ORIGIN=$origin" -e "EXPECTED_REVISION=$2" \
        --mount "type=volume,source=$fixture,target=/fixture-data" \
        --mount "type=bind,source=$work/tls/cert.pem,target=/tls/cert.pem,readonly" \
        --mount "type=bind,source=$here/probe.mjs,target=/probe.mjs,readonly" \
        --mount "type=bind,source=$work/owner-password,target=/owner-password,readonly" \
        "$node_image" node /probe.mjs "$1"
}

replace() {
    docker stop --time 10 "$app" >/dev/null
    docker rm "$app" >/dev/null
    start "$@"
}

if [[ -n "$git_branch" ]]; then
    preview_data="$project-preview-data"
    docker volume create "$preview_data" >/dev/null
    volumes+=("$preview_data")
    start "$baseline_image" preview-first "$preview_data"
    probe preview "$baseline_sha"
    printf 'First preview %s/ revision %s\nCA %s. Resolve %s to 127.0.0.1. Press Enter after checking it.\n' \
        "$origin" "$baseline_sha" "$work/tls/cert.pem" "$host"
    IFS= read -r
    replace "$candidate_image" preview-candidate "$preview_data"
    probe preview "$source_sha"
    printf 'Second preview %s/ revision %s\nApprove the isolated release by entering the exact revision and image ID below.\n%s %s\n' \
        "$origin" "$source_sha" "$source_sha" "$candidate_image"
    if ! IFS= read -r approval || [[ "$approval" != "$source_sha $candidate_image" ]]; then
        echo 'Approval did not match the previewed revision and image.' >&2
        exit 1
    fi
    printf 'repo=%s\nbranch=%s\nrevision=%s\nimage=%s\n' \
        "$git_url" "$git_branch" "$source_sha" "$candidate_image" > "$work/approval.txt"
    replace "$baseline_image" baseline
    probe seed-password "$baseline_sha"
else
    start "$baseline_image" baseline
    probe seed "$baseline_sha"
fi
replace "$candidate_image" candidate
probe upgrade "$source_sha"
if [[ -n "$git_branch" ]]; then
    printf 'Approved release %s/ revision %s. Press Enter after verifying the staged release.\n' "$origin" "$source_sha"
    IFS= read -r
fi
replace "$candidate_image" restarted
probe restart "$source_sha"
replace "$baseline_image" rollback
probe rollback "$baseline_sha"
if [[ -n "$git_branch" ]]; then
    printf 'Rolled back %s/ to %s. Press Enter after checking the rollback.\n' "$origin" "$baseline_sha"
    IFS= read -r
fi

if (( keep == 1 )); then
    replace "$candidate_image" staging
    probe restart "$source_sha"
    curl --noproxy '*' --fail --silent --show-error --max-time 10 \
        --cacert "$work/tls/cert.pem" --resolve "$host:8443:127.0.0.1" \
        --dump-header "$work/health.headers" --output /dev/null "$origin/healthz"
    tr -d '\r' < "$work/health.headers" | grep -Fxqi "X-BapX-App-Revision: $source_sha"
fi
printf 'Build SHA %s\nImage ID %s\nRollback SHA %s\nRollback image %s\nIsolated HTTPS %s/\nApp data volume %s\nFixture volume %s\n' \
    "$source_sha" "$candidate_image" "$baseline_sha" "$baseline_image" "$origin" "$data" "$fixture" |
    tee "$work/verification.txt"
if (( keep == 1 )); then
    printf 'Loopback staging is running. Use CA %s and resolve %s to 127.0.0.1.\n' "$work/tls/cert.pem" "$host"
fi
printf 'Private fixture evidence %s\n' "$work/verification.txt"
