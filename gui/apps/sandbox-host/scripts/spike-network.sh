#!/usr/bin/env bash
# Phase 0: checks the isolated-network assumptions under one runtime. Usage: spike-network.sh runc|kata
set -euo pipefail
runtime=${1:?runc or kata}
net=sbx-spike; subnet=172.31.250.0/24
# config.json omits "image" when it uses the built-in default (src/config.ts DEFAULTS.image).
default_image=ghcr.io/cloudroom-dev/sandbox@sha256:1c88547b7a18a3abf9e5ea0a36ff1a99ea795ee535c041099378aac209da8fb4
image=${IMAGE:-$(jq -r --arg d "$default_image" '.image // $d' /var/lib/sandbox-host/config.json)}
cleanup() { docker rm -f spike-a spike-b spike-legacy >/dev/null 2>&1 || true; docker network rm $net >/dev/null 2>&1 || true; kill "${listener:-0}" 2>/dev/null || true; }
trap cleanup EXIT
docker network create --internal --subnet $subnet \
  -o com.docker.network.bridge.enable_icc=false -o com.docker.network.bridge.name=br-sbx-spike $net
gateway=$(docker network inspect $net -f '{{(index .IPAM.Config 0).Gateway}}')
rt=(); [ "$runtime" = kata ] && rt=(--runtime kata)
for c in spike-a spike-b; do docker run -d "${rt[@]}" --name $c --network $net "$image" sleep infinity >/dev/null; done
ip_b=$(docker inspect spike-b -f "{{(index .NetworkSettings.Networks \"$net\").IPAddress}}")
# A host listener on the gateway stands in for the egress proxy.
python3 -m http.server 3128 --bind "$gateway" >/dev/null 2>&1 & listener=$!
sleep 1
check() { if docker exec spike-a bash -c "$2" >/dev/null 2>&1; then r=reachable; else r=blocked; fi; printf '%-34s %-10s (want %s)\n' "$1" "$r" "$3"; }
check "gateway listener"            "curl -sS -m 5 http://$gateway:3128/"            reachable
check "other sandbox ($ip_b:22)"    "timeout 5 bash -c '</dev/tcp/$ip_b/22'; curl -sS -m 5 http://$ip_b:9840/" blocked
check "LAN 10.10.10.10:53"          "timeout 5 bash -c '</dev/tcp/10.10.10.10/53'"   blocked
check "internet 1.1.1.1:443"        "timeout 5 bash -c '</dev/tcp/1.1.1.1/443'"      blocked
check "metadata 169.254.169.254:80" "timeout 5 bash -c '</dev/tcp/169.254.169.254/80'" blocked
# The host reaches a container on the internal network directly.
docker exec -d spike-b python3 -m http.server 9840 --bind 0.0.0.0
sleep 1
curl -sS -m 5 "http://$ip_b:9840/" >/dev/null && echo "host -> container: reachable (want reachable)" || echo "host -> container: blocked (want reachable)"
# A stopped container made on the default bridge moves to the internal network.
docker create "${rt[@]}" --name spike-legacy -p 127.0.0.1:29999:9840 "$image" sleep infinity >/dev/null
docker network disconnect bridge spike-legacy && docker network connect $net spike-legacy && docker start spike-legacy >/dev/null \
  && echo "legacy move: ok" || echo "legacy move: FAILED"
