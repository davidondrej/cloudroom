#!/usr/bin/env bash
# Starts one sandbox by hand, the way sandbox-host will: create, start, write config, run sandbox-start.sh.
set -euo pipefail
IMAGE="${IMAGE:-ghcr.io/cloudroom-dev/sandbox@sha256:1c88547b7a18a3abf9e5ea0a36ff1a99ea795ee535c041099378aac209da8fb4}"
NAME="${NAME:-room-spike}" PORT="${PORT:-20000}" RUNTIME="${RUNTIME:-runc}"
TOKEN="$(openssl rand -hex 32)"
docker pull "$IMAGE"
docker rm -f "$NAME" >/dev/null 2>&1 || true
docker create --name "$NAME" --init --runtime "$RUNTIME" --shm-size 1g --memory 4g --pids-limit 8192 \
  -p "127.0.0.1:$PORT:9840" --label cloudroom.sandbox=true --label "cloudroom.port=$PORT" "$IMAGE" sleep infinity
docker start "$NAME"
echo "== image facts"
docker exec "$NAME" bash -c 'id cloudroom-agent; id cloudroom; ls -la /etc/cloudroom /usr/local/lib/cloudroom | head -40; cat /etc/cloudroom/image.env 2>/dev/null | sed -E "s/=.*/=<value>/"; df -h / /code /tmp 2>/dev/null; stat -c "%d %n" / /tmp /code 2>/dev/null'
AGENT_UID="$(docker exec "$NAME" id -u cloudroom-agent)" AGENT_GID="$(docker exec "$NAME" id -g cloudroom-agent)"
# Keys image.env does not already set are added here (sandboxes.ts does the same in coreEnv()).
IMAGE_KEYS="$(docker exec "$NAME" bash -c 'grep -oE "^CLOUDROOM_[A-Z0-9_]+" /etc/cloudroom/image.env 2>/dev/null || true')"
{
  echo "CLOUDROOM_TOKEN=$TOKEN"
  echo "CLOUDROOM_STORE=self-hosted"
  echo "CLOUDROOM_INSTANCE=$NAME"
  echo "CLOUDROOM_LOCAL_HISTORY=1"
  grep -qx CLOUDROOM_LISTEN <<<"$IMAGE_KEYS" || echo "CLOUDROOM_LISTEN=0.0.0.0:9840"
  grep -qx CLOUDROOM_ALLOW_NON_LOOPBACK_HTTP <<<"$IMAGE_KEYS" || echo "CLOUDROOM_ALLOW_NON_LOOPBACK_HTTP=1"
  grep -qx CLOUDROOM_ACCOUNT_HOME <<<"$IMAGE_KEYS" || echo "CLOUDROOM_ACCOUNT_HOME=/home/cloudroom-agent"
  grep -qx CLOUDROOM_STATE_DIR <<<"$IMAGE_KEYS" || echo "CLOUDROOM_STATE_DIR=/var/lib/cloudroom/state"
} | docker exec -i -u root "$NAME" bash -c 'umask 077; mkdir -p /etc/cloudroom; cat > /etc/cloudroom/core.env'
# Same content as the image's own storage.json. Core runs as `cloudroom`, which shares the agent's uid in this image,
# so /etc/cloudroom keeps the image's root:cloudroom-agent 0750; root:root would hide storage.json from Core.
printf '{"agent_uid":%s,"agent_gid":%s,"cache_dir":"/var/lib/cloudroom-cache","cgroup_root":null,"agent_sudo":true}' "$AGENT_UID" "$AGENT_GID" \
  | docker exec -i -u root "$NAME" bash -c 'cat > /etc/cloudroom/storage.json; chown root:root /etc/cloudroom/storage.json /etc/cloudroom/core.env; chmod 0644 /etc/cloudroom/storage.json; chmod 0600 /etc/cloudroom/core.env; chown root:cloudroom-agent /etc/cloudroom; chmod 0750 /etc/cloudroom'
docker exec -d -u root "$NAME" /usr/local/lib/cloudroom/sandbox-start.sh
for i in $(seq 1 60); do
  curl -fsS -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:$PORT/v1/ready" >/dev/null 2>&1 && { echo "== ready after ${i}s"; break; }
  sleep 1
done
curl -fsS -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:$PORT/v1/capabilities"; echo
docker exec -u root "$NAME" tail -n 30 /var/log/cloudroom/core.log
