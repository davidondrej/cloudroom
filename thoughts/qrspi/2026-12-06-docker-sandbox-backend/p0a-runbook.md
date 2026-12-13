# P0a Runbook: Observe the Hosted Service

Goal: record the desktop app's calls to the hosted website, and inspect one hosted sandbox from the inside.
Your self-hosted Proxmox VM is not touched.
Only the Mac app's saved connection changes, and you restore it at the end.

Why the swap is needed:
- Signing in to the hosted account rewrites `~/.gui-cloudroom/cloudroom.json` with only `{account, websiteUrl, sandboxToken}`, so your VM `url` and `token` are dropped (`gui/apps/server/src/services/cloudroom/account-auth.ts:126-132`).
- While that is in effect, your existing self-hosted threads answer `cloudroom_sandbox_only` (`runtime.ts:327`).
- They come back unchanged once the file is restored.
- A separate app profile (`ROOM_DATA_DIR` and related settings) would avoid the swap. It still shares the Mac helper (previews), though, so the swap is the safer option.

Secrets: the proxy redacts tokens before writing, and recordings go to `~/cloudroom-recordings/` (mode 0700), outside the repo.
Never commit them.

---

## Step 1: Back up the local setup (app still on self-hosted)

1. Note which self-hosted threads you care about.
   Do not archive or delete anything during this runbook.
2. Quit Cloudroom completely (Cmd+Q).
3. In a terminal:

   ```sh
   mkdir -p ~/cloudroom-recordings && chmod 700 ~/cloudroom-recordings
   cp -p ~/.gui-cloudroom/cloudroom.json ~/cloudroom-recordings/cloudroom.json.selfhosted
   cp -p ~/.gui-cloudroom/cloudroom-capability-cache.json ~/cloudroom-recordings/ 2>/dev/null || true
   ls -l ~/cloudroom-recordings/
   ```

   The backup must show `-rw-------`.

## Step 2: Remove the local setup and sign in to the hosted account

1. Move the self-hosted connection aside, so the app starts with no Cloud configured:

   ```sh
   mv ~/.gui-cloudroom/cloudroom.json ~/cloudroom-recordings/cloudroom.json.moved
   ```

2. Start Cloudroom. Self-hosted threads will show an error. That is expected.
3. In the app, go to Settings, then Cloudroom account, then Sign in. Complete the browser sign-in with your hosted account.
4. Check that the sign-in saved an account and that the website is the hosted one:

   ```sh
   python3 -c 'import json,os;d=json.load(open(os.path.expanduser("~/.gui-cloudroom/cloudroom.json")));print(sorted(d), d.get("websiteUrl"))'
   ```

   It should list `account` and `sandboxToken`, and `websiteUrl` should be `None` (meaning hosted) or `https://www.cloudroom.dev`.

## Step 3: Route the app through the recording proxy

1. In a second terminal, start the proxy and leave it running:

   ```sh
   cd ~/Documents/development/projects/apps/cloudroom-core/gui/apps/sandbox-host
   node scripts/record-proxy.mjs --port 8787
   ```

2. Quit Cloudroom (Cmd+Q). Point its saved website at the proxy. A loopback address is accepted (`protocol.ts:73-87`).

   ```sh
   python3 - <<'EOF'
   import json, os
   p = os.path.expanduser("~/.gui-cloudroom/cloudroom.json")
   d = json.load(open(p)); d["websiteUrl"] = "http://127.0.0.1:8787"
   tmp = p + ".tmp"; fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
   os.write(fd, json.dumps(d).encode()); os.close(fd); os.replace(tmp, p)
   EOF
   ls -l ~/.gui-cloudroom/cloudroom.json
   ```

3. Start Cloudroom. Within a minute the proxy terminal file should show `mode` and `awake` lines:

   ```sh
   tail -f ~/cloudroom-recordings/desktop.jsonl | cut -c1-200
   ```

   If nothing appears, the app did not accept the address. Stop and tell me what the app shows.

## Step 4: Exercise the lifecycle (keeps credit use small)

Use one small project and the cheapest model available.
Write down the time of each step, so the recording can be matched to it.

1. **New thread:** start a Cloud thread with the prompt `reply with OK`. This records `mode`, `wake` (state `new`, then `awake`), `capabilities` and `secrets`.
2. **Typing wake:** start typing in the thread without sending. This records `wake` with `trigger: thread_typing`.
3. **Inspection:** send the inspection prompt from Step 5 in the same thread.
4. **Login sync:** in Settings, re-select or refresh your Claude login. This records the `logins` upload.
5. **Sleep:** leave the thread idle for about 35 min. Then open it and send `reply with OK`. This records the `asleep` to `awake` change, and `startup.source`.
6. **Archive:** archive the thread. This records `archive`.
7. **Restore:** restore it. This records `restore`.
8. **Delete:** delete it. This records `remove`.
9. **Child:** optionally, ask a thread to `run: room-cli thread spawn --help`. Do not spawn one; just look at the options.

## Step 5: Inspection prompt (paste into the hosted thread in Step 4.3)

```
Run these commands in this sandbox with sudo and show me the full output. Never print secret values:
any line from a .env file must be shown as KEY=<redacted>, and do not cat token files.

sudo bash -c '
echo "== virt";      systemd-detect-virt 2>/dev/null; uname -a; cat /sys/class/dmi/id/product_name 2>/dev/null; nproc; free -m
echo "== os";        . /etc/os-release; echo "$PRETTY_NAME"
echo "== pid1";      tr "\0" " " </proc/1/cmdline; echo
echo "== tree";      ps -eo user,pid,ppid,args --forest | grep -v "ps -eo" | head -80
echo "== listen";    ss -ltnp
echo "== env keys";  for f in /etc/cloudroom/*.env; do echo "-- $f"; sed -E "s/=.*/=<redacted>/" "$f"; done
echo "== storage";   cat /etc/cloudroom/storage.json; echo
echo "== cloudroom files"; ls -la /etc/cloudroom /usr/local/lib/cloudroom
echo "== version";   /usr/local/lib/cloudroom/cloudroom --version 2>&1 | head -3
echo "== users";     getent passwd | grep -i cloudroom; id cloudroom-agent
echo "== cgroup";    cat /proc/self/cgroup; ls /sys/fs/cgroup | head -30
echo "== mounts";    findmnt -no TARGET,SOURCE,FSTYPE / /code /tmp /home 2>/dev/null; df -h / /code /tmp
echo "== docker";    ls -l /var/run/docker.sock 2>&1; command -v docker
echo "== start";     ls -la /etc/systemd/system 2>/dev/null | grep -i cloud; ls -la /run/cloudroom-supervisor.pid 2>&1
echo "== logins";    ls -la ~cloudroom-agent ~cloudroom-agent/.claude 2>/dev/null | head -40
echo "== image";     cat /etc/cloudroom/image.env 2>/dev/null | sed -E "s/=.*/=<redacted>/"
'
```

Copy the agent's full reply to `~/cloudroom-recordings/sandbox-inspection.txt`.

## Step 6: Restore the local self-hosted setup

Do this when Step 4 is finished, or at any point if something goes wrong.

1. In the app, archive any hosted test threads that are still open, so they stop using credits.
2. In the app, go to Settings, then Cloudroom account, then Sign out. This revokes the desktop token on the website. With the proxy URL still saved, the revoke call is recorded too.
3. Quit Cloudroom (Cmd+Q). Stop the proxy (Ctrl+C).
4. Restore the self-hosted connection:

   ```sh
   cp -p ~/cloudroom-recordings/cloudroom.json.selfhosted ~/.gui-cloudroom/cloudroom.json
   chmod 600 ~/.gui-cloudroom/cloudroom.json
   cp -p ~/cloudroom-recordings/cloudroom-capability-cache.json ~/.gui-cloudroom/ 2>/dev/null || true
   ls -l ~/.gui-cloudroom/cloudroom.json
   ```

5. Start Cloudroom. Open one self-hosted thread and send a message. It must answer from the Proxmox VM.
6. Check a web preview from a self-hosted thread. If previews fail, reconnect the Core in Settings (same URL and token) so the Mac helper is paired again.
7. Hosted test threads may stay in the sidebar as archived or deleted. Delete them in the app if they are left over.

## Step 7: Hand back

Tell me when these exist, and I will fold them into `research.md` (Q9) and update P0:

- `~/cloudroom-recordings/desktop.jsonl`
- `~/cloudroom-recordings/sandbox-inspection.txt`
- your step timestamps from Step 4

Before sharing anything, run `grep -iE 'bearer|basic [a-z0-9]|[a-f0-9]{40,}' ~/cloudroom-recordings/desktop.jsonl`. It should find nothing.
