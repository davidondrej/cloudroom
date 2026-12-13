# Structure Outline

## Approach
- A new, dependency-free Node service, `gui/apps/sandbox-host`, plays the website's `/api/desktop/*` role for one user. It runs each thread's Core in a container, behind a driver interface: `runc` first, `kata` later.
- App and Core code stay untouched. The app is pointed at the service through `CLOUDROOM_WEBSITE_URL`: `http://127.0.0.1:<port>` in development, `https://sandbox.example.com` deployed.

**Contract tests**
- The app's reply schemas are private: `viewSchema` and `awakeSchema` in `sandboxes.ts:29-58` and `handoffSchema` in `account.ts:19-23` are not exported.
- The tests therefore drive the **real** `SandboxDirectory` and `CloudroomAccountService` from `apps/server` against a running sandbox-host on loopback, without copying the schemas.

---

## Phase 0a: Observe the hosted service (done 2026-12-12, see research Q9)
Use the user's hosted account to record the real website contract and to inspect one hosted sandbox from the inside. The website server stays invisible. The Mac side and the sandbox side are both visible. The self-hosted VM is untouched, and the Mac's saved connection is swapped and then restored.

**Files**:
- `gui/apps/sandbox-host/scripts/record-proxy.mjs` (done).
  - It is a loopback recording proxy to `https://www.cloudroom.dev`.
  - It writes redacted JSONL to `~/cloudroom-recordings/`.
- `thoughts/qrspi/2026-12-06-docker-sandbox-backend/p0a-runbook.md` (done).
  - It covers backup, removing the local setup, hosted sign-in, routing through the proxy, a lifecycle script, the sandbox inspection prompt, and the restore.

**Outputs**:
- `desktop.jsonl`, which holds the real replies for `mode`, `wake`, `awake`, `lookup`, `archive`, `restore`, `remove` and `logins`, plus the timings.
- `sandbox-inspection.txt`, which records the VM or container type, how Core starts, its listen address, the config keys, `storage.json`, and where logins land.
- These are folded into `research.md` as Q9.

**Verify**:
- The proxy log shows `mode` and `awake` within a minute of starting the app. Every lifecycle step in the runbook has a matching line.
- `grep -iE 'bearer|basic [a-z0-9]|[a-f0-9]{40,}'` on the recording finds nothing.
- After the restore, a self-hosted thread answers from the Proxmox VM.

---

## Phase 0: Sandbox image spike
P0a results (research Q9) narrow this phase.
The hosted sandbox is a full KVM VM running systemd, with Core on `0.0.0.0:9840` over plain HTTP (`CLOUDROOM_ALLOW_NON_LOOPBACK_HTTP`) and TLS at the edge.
`image.env` is baked into the image, and `core.env` and `storage.json` are written at boot.
The spike confirms the same bootstrap works in a container from `ghcr.io/cloudroom-dev/sandbox`, using `sandbox-start.sh` container mode (`cgroup_root: null`).

Find out how `ghcr.io/cloudroom-dev/sandbox` starts Core in a container, and whether it needs the hosted website. The result is a working manual recipe, or a decision to build our own image.

**Files**:
- `gui/apps/sandbox-host/docs/image.md`: findings and the recipe.
- `gui/apps/sandbox-host/scripts/spike-image.sh`

**Key questions**:
- Entrypoint: whether `sandbox-start.sh` runs as PID 1 in a container, or needs an init.
- Whether the published image already contains `image.env` with `CLOUDROOM_LISTEN=0.0.0.0:9840` and `CLOUDROOM_ALLOW_NON_LOOPBACK_HTTP`. Q9 shows the hosted image does.
- `core.env`: `CLOUDROOM_TOKEN` and `CLOUDROOM_INSTANCE`, plus `CLOUDROOM_LOCAL_HISTORY=1` in place of `CLOUDROOM_STORE` and `CLOUDROOM_API_URL`. Confirm Core starts without the last two.
- `storage.json` with the 8 keys from Q9, and `cgroup_root: null`.
- Which boot-time setup files (the `*-fix.sh` scripts, `harness-updates.sh`, `mcp-servers.py`, `setup-files.sha256`) Core or the harnesses need. They are not in this repo. First check whether the published image already holds them; otherwise drop them for v1.
- Version: pin `0.1.157-b1e4ef1` by digest; it matches this repo (`6ab7156e`, merged from upstream 2026-12-12), the installed app (v200) and the hosted service.

**Verify**: `spike-image.sh` creates a container, writes the config, and runs `sandbox-start.sh`. `curl -H "Authorization: Bearer $T" http://127.0.0.1:<port>/v1/capabilities` returns `version: 1`.

---

## Phase 1: Sign-in, mode, and stubs (single-VM still works)
The app signs in to sandbox-host and gets both the existing single-VM Core connection and a sandbox token. `mode` answers `sandboxes:false`, so threads keep going to the single VM. This proves the hook with zero sandbox code.

**Files**:
- `gui/apps/sandbox-host/package.json`, `tsconfig.json`, `Dockerfile`
- `src/main.ts`: http server, routing, `HttpError`, body cap
- `src/config.ts`
- `src/state.ts`: atomic 0600 JSON
- `src/auth.ts`: password, Basic `userId:token`, sign-in codes
- `src/desktop.ts`: the `/desktop` page and `/api/desktop/redeem`
- `src/contract/stubs.ts`
- `test/signin.test.ts`

**Key changes**:
- `Config { listen: string; publicOrigin: string; sandboxDomain: string; dataDir: string; password: string; vm?: { url: string; token: string }; mode: "sandboxes" | "vm"; driver: "runc" | "kata"; image: string; idleMs: number; memoryBytes: number }`
- `Account { id: string /*uuid*/; email: string; sandboxToken: string /*64 hex*/ }`, generated once.
- `GET /desktop?callback&state&challenge` takes the password form, stores `{code, challenge}` and redirects to `callback?code&state`.
- `POST /api/desktop/redeem {code, verifier}` checks `sha256(verifier) == challenge` and returns `{account:{id,email}, connection?, sandboxes:{token}}`.
- `POST /api/desktop/sandboxes {action:"mode"}` returns `{sandboxes: config.mode === "sandboxes", limited:false, queue:null, region_blocked:false, capacity:null, plan:null, preload:false}`.
- `stub(path, action)` returns a valid empty reply or 404 JSON for each path listed in design decision 4.

**Verify**:
- `pnpm --filter @cloudroom/sandbox-host test`: `signin.test.ts` runs the real `CloudroomAccountService.signIn` against the service and expects a saved `account` and `sandboxToken`.
- Manual: run the app with `CLOUDROOM_WEBSITE_URL=http://127.0.0.1:<port>`, sign in, and start a Cloud thread. It runs on the existing VM.

---

## Phase 2: One thread, one container (`runc`, loopback)
With `mode:"sandboxes"`, a new Cloud thread wakes its own container. The service returns `origin=http://127.0.0.1:<port>`, and the agent runs. Development happens on one machine (Docker Desktop or a Linux box running the app).

**Files**:
- `src/driver/index.ts`: `Driver` interface.
- `src/driver/docker.ts`: Docker Engine socket client, adapted from `gui/apps/vps/src/docker.ts`.
- `src/sandboxes.ts`: the sandbox registry and bootstrap.
- `src/contract/sandboxes.ts`: action handlers.
- `test/wake.test.ts`

**Key changes**:
- `interface Driver { create(name: string, opts: CreateOpts): Promise<{created: boolean}>; start(name): Promise<number /*host port*/>; stop(name); remove(name); status(name): Promise<"running"|"stopped"|"missing">; exec(name, cmd, opts?): Promise<ExecResult>; writeFiles(name, files); readFile(name, path); list(prefix) }`
- `CreateOpts { image: string; memoryBytes: number; runtime?: string }`
- `SandboxRecord { thread: string; name: string /*room-<id>*/; token: string; port: number; state: ViewState; generation: number; issue: string|null; lastActive: number }`
- `wake(thread, place): Promise<View>`. It is idempotent: it creates if missing, writes `core.env`, starts, waits for `/v1/health`, and returns `{thread, state:"awake", generation, issue:null, origin, token, startup:{source, duration_ms}}`.
- `awake()` returns `{sandboxes:[{thread, origin, token}], runs:[], recheck_ms:60000}`.
- `lookup(thread)` returns a `View`. `capabilities` returns `{capabilities: null}`, as the hosted service does. `secrets(thread)` returns `{secrets: null, keys: null, allow_mac: true, found: true, environment: null}`. `warm` returns `{warming: true}`.
- The `wake` reply also carries `reach: {keys: null, environment: null, allow_mac: true}`. `startup.source` is `"image"` on first boot and `"resume"` after a sleep (Q9).
- `threads` returns 400, so the app treats sandbox-host as a website without cross-device sync and never calls `records` (`sandboxes.ts:1598-1612`). History comes from the live Core.
- `awake` lists only running sandboxes.
- Errors map to `sandbox_restarting` (starting) and `sandbox_outage` (driver failure).

**Verify**:
- `wake.test.ts` runs the real `SandboxDirectory.connection(thread, …, wake=true)` and checks it returns a reachable `{url, token}`. It is skipped when Docker is absent.
- Manual: two Cloud threads give two `room-*` containers. A file written in one thread's `/code` does not exist in the other. `hostname` differs between them.

---

## Phase 3: HTTPS on a home domain, deployed to Proxmox
The Mac reaches sandbox-host and every sandbox over `https://*.sandbox.example.com`, LAN and VPN only.

**Files**:
- `src/proxy.ts`: Host-header reverse proxy, with SSE and `Upgrade` passthrough.
- `deploy/Caddyfile.snippet`
- `deploy/sandbox-host.service` or `compose.yaml`
- `deploy/README.md`: xcaddy with `caddy-dns/<provider>`, the the DNS provider API key, split DNS, `remote_ip` ranges.

**Key changes**:
- `origin(record)` returns `https://${record.thread}.${config.sandboxDomain}` when `publicOrigin` is https, otherwise loopback.
- `proxy(req, socket)` resolves `Host` to a record, refreshes `lastActive`, and forwards to `127.0.0.1:${port}`. An unknown host gets 404.
- The Caddy sites `sandbox.example.com` and `*.sandbox.example.com` use `tls { dns <provider> {env.DNS_API_TOKEN} }`, a `remote_ip` allow-list, and `reverse_proxy <vm>:<listen>`.

**Verify**:
- `proxy.test.ts` checks that an SSE stream and a WebSocket upgrade pass through.
- Manual, from the Mac on VPN:
  - `curl https://sandbox.example.com/api/desktop/sandboxes` returns 401 without auth.
  - From an off-LAN address it returns 403.
  - A Cloud thread works end to end, including a web preview through the Mac helper.

---

## Phase 4: Sleep, archive, restore, remove
Idle sandboxes stop and wake on demand without losing history. The archive lifecycle is complete.

**Files**:
- `src/lifecycle.ts`: idle sweeper.
- `src/contract/sandboxes.ts`: adds `archive`, `restore` and `remove`.
- `test/lifecycle.test.ts`

**Key changes**:
- `sweep()`: every minute, for each awake record with `now - lastActive > idleMs`, it calls `POST /v1/drain`, then `driver.stop`, then sets `state="asleep"`.
- `idleMs` defaults to 10 min. The hosted service slept about 6.5 min after the last reply (Q9). Waking from `resume` takes about 7 s there.
- `lastActive` comes from proxied traffic only. The `awake`, `mode` and `warm` polls run every 30-60 s while the app is open, so they must not count.
- `generation` goes up by one on each start from `asleep`.
- Action effects:
  - `archive(thread)`: drain, stop, then `state="archived"`.
  - `restore(thread, session?)`: `state="asleep"`. The next wake starts it.
  - `remove(thread)`: `driver.remove`, deletes the record, and returns `{thread, state:"deleted"}`.

**Verify**:
- Test with `idleMs=1s`: the sandbox sleeps, `lookup` shows `asleep`, and a wake brings it back with the same session history.
- Manual: archive a thread in the app and its container stops. Delete it and the container is gone.

---

## Phase 5: Harness logins synced into sandboxes
A login done once on the Mac works in every sandbox.

**Files**:
- `src/logins.ts`: stores logins encrypted at rest under `dataDir`.
- `src/contract/logins.ts`
- `test/logins.test.ts`

**Key changes**:
- `POST /api/desktop/logins`:
  - `{name, value, chosen?}` stores the login.
  - `{action:"status"}` returns a boolean for each harness.
  - `{action:"get", name}` returns `{value}`.
  - `{action:"remove", name}` deletes it.
- `applyLogins(record)` runs on every wake and after every upload to awake sandboxes. It writes through Core's login import routes and calls `claude_switched`, `cursor_switched` and `codex_switched` (`core/src/api/mod.rs:238-245,345-360`). The exact payloads come from reading `core/src/runtime/*_auth.rs` in the plan phase.

**Verify**:
- The test uploads a fake Claude login, wakes a sandbox, and finds the file in the agent home.
- Manual: a new Cloud thread runs Claude Code without logging in.

---

## Phase 6: Kata microVM driver
The parity target is one VM per thread, and Kata is our way to get there.
Q9 shows each hosted thread is its own KVM VM with its own kernel.
The hosted service is probably not Kata: the agent sees the whole VM (systemd as PID 1, kernel threads visible), which a Kata container would hide.
`runc` containers share the Proxmox VM's kernel, so they are a development step, not the end state.
Each sandbox becomes a microVM. The contract and the other phases are unchanged.

**Files**:
- `src/driver/docker.ts`: `runtime` option.
- `deploy/kata.md`: Proxmox CPU type `host`, nested virtualization, kata install, Docker `runtimes` config.
- `test/driver.test.ts`

**Key changes**:
- `CreateOpts.runtime = config.driver === "kata" ? "kata-runtime" : undefined`, passed as `HostConfig.Runtime`.
- `health()` reports the driver and `/dev/kvm` presence.
- A startup check refuses `driver:"kata"` when the runtime is missing.

**Verify**:
- On the Proxmox test VM, Phases 2-5 pass with `driver:"kata"`.
- Inside a sandbox, `uname -r` differs from the host.
- `docker inspect` shows `Runtime: kata-runtime`.

## Testing Checkpoints
| After | True |
|---|---|
| P0a | Redacted recordings of the hosted contract and the sandbox inspection exist. The self-hosted setup is restored and working |
| P0 | A documented manual recipe runs Core in the sandbox image, and `/v1/capabilities` answers |
| P1 | The app signs in to sandbox-host. Threads still run on the single VM. Stubs keep the UI quiet |
| P2 | Each new Cloud thread runs in its own container (loopback development) |
| P3 | The same works from the Mac over `https://*.sandbox.example.com`, LAN/VPN only, with previews working |
| P4 | Idle sandboxes sleep and wake with history intact. Archive and delete clean up |
| P5 | Logins carry into every sandbox automatically |
| P6 | Sandboxes are Kata microVMs on Proxmox |

**Note:** `gui/pnpm-lock.yaml` gains an importer entry for the new package. That is the only shared file touched, and it may conflict on upstream merges. Regenerating it with `pnpm install` resolves the conflict.
