# Sandbox image

How sandbox-host starts Core inside the hosted sandbox image.
Found with `scripts/spike-image.sh` on 2026-12-13, on an Ubuntu 24.04 Proxmox VM (x86_64, Docker 29.1.3, `runc`).
`src/sandboxes.ts` follows this recipe.

## Image and digest

- `ghcr.io/cloudroom-dev/sandbox@sha256:1c88547b7a18a3abf9e5ea0a36ff1a99ea795ee535c041099378aac209da8fb4`
- Tag `0.1.157-b1e4ef1`: Core 0.1.157, matching GUI v200.
- amd64 only.
- About 9.5 GB on disk after the pull (`docker system df`).
- No entrypoint, `Cmd: ["sleep","infinity"]`, no user, no exposed ports, and only `PATH` in the image environment.

## Users and uids

| User              | uid:gid   | Home                                  |
| ----------------- | --------- | ------------------------------------- |
| `cloudroom-agent` | 1000:1000 | `/home/cloudroom-agent`               |
| `cloudroom`       | 1000:1000 | `/var/lib/cloudroom`, shell `nologin` |

`cloudroom` is an alias of `cloudroom-agent`: same uid and gid.
In container mode `sandbox-start.sh` runs Core as `cloudroom` with no capabilities, so Core has exactly the agent's file access.

## Files the image ships

| Path                          | Owner                  | Mode |
| ----------------------------- | ---------------------- | ---- |
| `/etc/cloudroom/`             | `root:cloudroom-agent` | 0750 |
| `/etc/cloudroom/image.env`    | `root:cloudroom-agent` | 0640 |
| `/etc/cloudroom/storage.json` | `root:root`            | 0644 |
| `/var/lib/cloudroom/`         | `cloudroom-agent`      | 0700 |
| `/var/lib/cloudroom/history/` | `cloudroom-agent`      | 0700 |
| `/code/`                      | `cloudroom-agent`      | 0700 |

The image has no `core.env`.

## `image.env` keys

- `CLOUDROOM_LISTEN` (`0.0.0.0:9840`)
- `CLOUDROOM_ALLOW_NON_LOOPBACK_HTTP` (`1`)
- `CLOUDROOM_ACCOUNT_HOME` (`/home/cloudroom-agent`)
- `CLOUDROOM_STATE_DIR` (`/var/lib/cloudroom/history`)
- `CLOUDROOM_CODEX_BINARY`, `CLOUDROOM_CODEX_HOME`, `CLOUDROOM_CODEX_MODEL`
- `CLOUDROOM_PI_BINARY`, `CLOUDROOM_PI_HOME`, `CLOUDROOM_PI_MODEL`, `CLOUDROOM_PI_PROVIDER`

All four keys the spike fills when missing are already set, so with this image none were filled.
`coreEnv()` keeps the fallbacks for images that lack them.

## Final `core.env`

```
CLOUDROOM_TOKEN=<64 hex>
CLOUDROOM_STORE=self-hosted
CLOUDROOM_INSTANCE=room-<id>
CLOUDROOM_LOCAL_HISTORY=1
```

Owner `root:root`, mode 0600.
`sandbox-start.sh` reads it as root, so Core itself never needs to read it.

## Final `storage.json`

```json
{
  "agent_uid": 1000,
  "agent_gid": 1000,
  "cache_dir": "/var/lib/cloudroom-cache",
  "cgroup_root": null,
  "agent_sudo": true
}
```

- Compact, so the script's `"cgroup_root":null` grep matches.
- Same content as the image's own file; `cache_dir` is the image's `/var/lib/cloudroom-cache`, not `/var/cache/cloudroom`.
- Owner `root:root`, mode 0644.
- `/etc/cloudroom` must stay `root:cloudroom-agent` 0750.

Decision-rule outcome: the plan's first version ran `chown root:root /etc/cloudroom`.
Core (uid 1000) then could not enter the folder to read `storage.json` and exited in a loop with `Error: Os { code: 13, kind: PermissionDenied, message: "Permission denied" }`.
Restoring `root:cloudroom-agent` 0750 on the folder fixed it.
Write only the files; never change the folder's owner or mode.

## Start command and environment

```
docker create --name room-<id> --init --runtime runc --shm-size 1g --memory 4g --pids-limit 8192 \
  -p 127.0.0.1:<port>:9840 --label cloudroom.sandbox=true --label cloudroom.port=<port> <image> sleep infinity
docker start room-<id>
# write core.env and storage.json as above
docker exec -d -u root room-<id> /usr/local/lib/cloudroom/sandbox-start.sh
```

- No container `Env` is needed.
- `CLOUDROOM_DISK_TMP` is not needed: `/`, `/tmp` and `/code` are on the same overlay device, so the script skips the `unshare` bind mount.
- A second run of `sandbox-start.sh` while Core runs prints `Core already running` and exits 0.
- Config files survive `docker stop` and `docker start`, so a restarted container comes back with the same token.

### Stale supervisor pid after a restart

`/run` is part of the container's writable layer, not a tmpfs, so `/run/cloudroom-supervisor.pid` survives `docker stop`.
After `docker start` the script checks it with `kill -0`.
If an unrelated process in the new container happens to hold that pid, the script wrongly prints `Core already running` and Core never starts.
Before running `sandbox-start.sh` on a freshly started container, run `rm -f /run/cloudroom-supervisor.pid` as root.

## Time to `/v1/ready`

- First start, image already pulled: about 2 s from `sandbox-start.sh` to `/v1/ready`.
- `docker start` of a stopped container to `/v1/ready`: about 0.6 s.
- The image pull itself (about 2.4 GB download) dominates a first start on a new host.

## Harnesses present

`/v1/capabilities` returned `version: 1` and these harnesses: `codex`, `pi`, `cursor`, `claude-code`, `fx`, `opencode`, `hermes`, `devin`, `droid`, `kimi`, `antigravity`, `openclaw`, `agent-zero`.
`claude` is Claude Code 2.1.341.
`core.log` only noted `Cursor model catalog unavailable`, which needs a Cursor login.
No harness was reported missing.

## Moving to a newer image

Pick the tag whose Core version matches the app build, then take its digest:

```bash
TOKEN=$(curl -s "https://ghcr.io/token?scope=repository:cloudroom-dev/sandbox:pull" | jq -r .token)
curl -sI -H "Authorization: Bearer $TOKEN" \
  -H "Accept: application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.manifest.v1+json" \
  https://ghcr.io/v2/cloudroom-dev/sandbox/manifests/<tag> | grep -i docker-content-digest
```

Then rerun `scripts/spike-image.sh` with `IMAGE=ghcr.io/cloudroom-dev/sandbox@<digest>` and check this document still holds.
