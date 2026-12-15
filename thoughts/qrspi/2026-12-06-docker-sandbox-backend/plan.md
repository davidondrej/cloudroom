# Implementation Plan

## Overview
A new service, `gui/apps/sandbox-host`, stands in for the Cloudroom website's `/api/desktop/*` API for one user and runs each Cloud thread's Core in its own container (`runc`) or microVM (`kata`) on a Proxmox VM.
The app and Core are unchanged: the app only gets `CLOUDROOM_WEBSITE_URL=https://sandbox.example.com`, and the existing single-VM Core keeps working, selected by the `mode` setting.

## Facts this plan relies on
Verified while writing this plan, and re-verified on 2026-12-12 against `6ab7156e` (GUI v200, Core 0.1.157), so the implementer does not need to re-derive them.

**Sandbox image** (`ghcr.io/cloudroom-dev/sandbox`, public, amd64 only):
- The tag `0.1.157-b1e4ef1` matches this repo's Core (`6ab7156e`, Core 0.1.157), the installed app (v200), and the hosted service.
  Its manifest digest is `sha256:1c88547b7a18a3abf9e5ea0a36ff1a99ea795ee535c041099378aac209da8fb4`.
- The image config has no entrypoint, `Cmd: ["sleep","infinity"]`, no user, and no exposed ports.
  The download is about 2.4 GB; unpacked it takes about 9.4 GB of disk (`IMAGE_BYTES` in `gui/apps/vps/src/docker.ts`).
- It is amd64 only, so containers run on the Proxmox VM, not on the arm64 Mac.

**`core/install/sandbox-start.sh`:**
- It must run as root.
  It stays in the foreground as a supervisor that restarts Core, and writes `/run/cloudroom-supervisor.pid`.
  A second run exits 0 with "Core already running".
- It requires these files, otherwise it exits 1 with "Core is not configured":
  - `/usr/local/lib/cloudroom/cloudroom`
  - `/etc/cloudroom/core.env`
  - `/etc/cloudroom/storage.json`
- `image.env` is optional.
- It parses `image.env`, then `core.env`, as `CLOUDROOM_[A-Z0-9_]+=value` lines; the files are not sourced.
  It clears the environment, so only those keys reach Core.
- It greps `storage.json` for the literal `"cgroup_root":null`, which selects container mode.
  The JSON must be compact (`JSON.stringify` output).
- Core runs as user `cloudroom`.
  Its log is `/var/log/cloudroom/core.log`.

**Core config** (`core/src/config.rs`):
- Required:
  - `CLOUDROOM_TOKEN`: at least 32 printable characters.
  - `CLOUDROOM_STORAGE_POLICY`: the script sets it.
  - `CLOUDROOM_ACCOUNT_HOME`
  - `CLOUDROOM_STATE_DIR`
  - `CLOUDROOM_STORE`: `self-hosted` makes previews and Mac access run over Core's own port (`core/docs/setup.md:91,216`).
- `CLOUDROOM_LISTEN` defaults to `127.0.0.1:9840`.
  A non-loopback address needs `CLOUDROOM_ALLOW_NON_LOOPBACK_HTTP=1`.
- `CLOUDROOM_API_URL` may be absent only with `CLOUDROOM_LOCAL_HISTORY=1`.
- `CLOUDROOM_INSTANCE` is optional and limited to `[a-z0-9-]{1,63}`.
  A `room-` prefix only changes how preview pairing moves between Macs (`core/src/preview/mod.rs:132-134,262-270`).

**`storage.json`** (`core/src/workspace/storage.rs:16-70`, `deny_unknown_fields`):
- Fields: `agent_uid`, `agent_gid` (non-zero), `cache_dir`, `cgroup_root` (null), `agent_sudo` (must be true when `cgroup_root` is null), and optional `warning_bytes`, `pause_bytes`, `resume_bytes`.
- The file and every folder above it must not be owned by the agent uid, and must not be group- or world-writable.
- If `/etc/cloudroom/vps` exists, Core's disk notices tell the agent that the disk is shared with the host and to ask the user to free space there (`core/src/workspace/storage.rs:220-221,286-332`).
  That matches a sandbox-host VM, so Phase 2 writes the marker.

**Core API:**
- Auth is `Authorization: Bearer <token>` on every route, including `/v1/health`.
- `GET /v1/ready` returns 200 `{ready:true}` or 503.
- `GET /v1/capabilities` returns `{version:1, ...}`.
- `POST /v1/drain {hold:true}` returns `{drained:true, ...}`, or `{drained:false, reason}` while busy.
  `{hold:false}` cancels the hold.
  It never stops the process.
- `POST /v1/drain?archive=true {hold:true}` also ends any session whose first prompt has not started yet as interrupted, so a restore never runs it (`core/src/api/mod.rs:301-321`, `core/src/session/sleep.rs:291-301`).
  The website sends it before archiving.

**Core login routes** (`core/src/api/mod.rs:38-61,172-223`):
- `POST /v1/accounts/claude/token {request_id, token: "sk-ant-oat…", plan?}` and `POST /v1/accounts/claude/key {request_id, api_key}`.
  `request_id` must match `[A-Za-z0-9_-]{1,64}`.
- `POST /v1/accounts/codex/import`: the body is the raw `auth.json` object.
- `POST /v1/accounts/pi/import`: the body is a `{provider: entry}` object.
- `POST /v1/accounts/{claude,codex,cursor}/switched`: no body.

**Login values the app uploads** (`sandboxes.ts:593-599,2566-2598`; `account-auth.ts:399`):
- `claude`: `{"token","plan"?}` or `{"apiKey"}`.
- `codex`: the raw `auth.json`.
- `pi`: the raw `~/.pi/agent/auth.json`.
- `hermes`: `{"auth","env","config"}` as strings.
- The upload body is `{name, value}` and may also carry `chosen`, `accountMode`, `envId` and `thread` (`sandboxes.ts:2206-2222`); these are ignored.

**App contract** (`gui/apps/server/src/services/cloudroom/`):
- Every call is `POST {website}/api/desktop/<path>` with `Authorization: Basic base64(userId:sandboxToken)`.
- Error bodies are `{error, code?}`.
  A 5xx is retried, and a 409 whose message contains "busy" is retried.
- Sign-in:
  - The app opens `/desktop?callback=http://127.0.0.1:<p>/cloudroom/return&state=<64hex>&challenge=<sha256(verifier) hex>`.
  - The browser must reach `callback?code=<64hex>&state=<same>`.
  - The app then sends `POST /api/desktop/redeem {code, verifier}`.
    The reply must match the strict `handoffSchema`: `{account:{id:uuid,email}, connection?:{url,token>=32,gateToken?}, sandboxes?:{token:64hex}}`.
- Saving keeps the VM `url` and `token` next to `sandboxToken`.
  `mode` decides where new threads go (`runtime.ts:403-414`).
- The sign-in website is `CLOUDROOM_WEBSITE_URL`, read from the environment on each call.
  After sign-in, API calls go to the saved `websiteUrl` (`protocol.ts:84-89,116,252`).
- `viewSchema`: `{thread, state: new|awake|asleep|archived|deleted|failed, generation, issue|null, origin?: url, token?, startup?:{source, duration_ms}, vps?}`.
  `wake` throws unless `origin` and `token` are present.
- `awakeSchema`: `{sandboxes:[{thread, origin: url, token}], runs, recheck_ms: 1000..3600000}`.
- `remove` must reply `{thread, state:"deleted"}`.
- `capabilities: null` is skipped.
- A 400 on `threads` makes the app skip `records` and cross-device sync (`sandboxes.ts:2135-2150`).
- A sandbox `origin` must be https, or http on `127.0.0.1`, `localhost` or `[::1]`, with no path (`core/integrations/client/client.ts:370-390`).
- Mac helper (`core/src/helper/mod.rs:509-510,575-576`; `net.rs:386-405,596-660`):
  - It records `CLOUDROOM_WEBSITE_URL` (https only) as `website` in `~/.gui-cloudroom/cloudroom-preview/config.json` at setup.
  - It accepts the saved `websiteUrl` only if that is hosted, equal to that value, or loopback.
  - It calls `awake` every 60 s and `secrets`.

**Recorded hosted replies:** see research Q9.
The stub replies below copy their shapes.

## Conventions for every phase
- **Package:** `gui/apps/sandbox-host`, named `@cloudroom/sandbox-host`, ESM, Node 24, no runtime dependencies.
- **Code shape:** the `gui/apps/vps` style:
  - one `node:http` server
  - JSON logs: `console.log(JSON.stringify({...}))`
  - `HttpError`
  - atomic 0600 writes: tmp file, then rename
- **Tests:** vitest with the shared workspace config.
  The contract tests import the app's real client classes by relative path from `gui/apps/server/src/...`, the same way the server's own tests do, so the app's schemas judge every reply.
- **Commands, from `gui/`:**
  - `pnpm --filter @cloudroom/sandbox-host typecheck`
  - `pnpm --filter @cloudroom/sandbox-host test`
  - `pnpm --filter @cloudroom/sandbox-host build`
  - `pnpm lint`
  - `pnpm format:check`
- **Docker tests:** tests that need Docker are skipped when `/var/run/docker.sock` is missing.
  They run on the Proxmox test VM, on a clone of this repo with `pnpm install`.
- **Secrets:** never log a token, password, login value or `Authorization` header.
- **Writing style:** never use the em dash in code, comments or docs.

---

## Phase 0a: Observe the hosted service (done 2026-12-12)
Nothing left to implement.
The outputs are folded into `research.md` Q9.
The files are `gui/apps/sandbox-host/scripts/record-proxy.mjs` and `thoughts/qrspi/2026-12-06-docker-sandbox-backend/p0a-runbook.md`.

### Verification
#### Automated
- [x] `grep -ciE 'bearer|basic [a-z0-9]|[a-f0-9]{40,}' ~/cloudroom-recordings/desktop.jsonl` prints `0`

#### Manual
- [x] The self-hosted setup was restored, and `cloudroom.json` holds `url` and `token`

---

## Phase 0: Sandbox image spike
Prove by hand, on the Proxmox test VM, that Core starts inside `ghcr.io/cloudroom-dev/sandbox@sha256:1c88547b…` with our config and answers on a published port.
The script and doc written here become the recipe that `src/sandboxes.ts` codes in Phase 2.

Done 2026-12-13 on `sandbox-vm` (Docker 29.1.3).
The committed script differs from the listing below: it uses the `1c88547b…` digest, writes `storage.json` with the image's `cache_dir`, and keeps `/etc/cloudroom` as `root:cloudroom-agent` 0750 (the listing's `chown root:root` made Core exit with EACCES).
Findings are in `gui/apps/sandbox-host/docs/image.md`.

### Changes

#### 1. Spike script
**File**: `gui/apps/sandbox-host/scripts/spike-image.sh`
**Action**: create

```bash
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
printf '{"agent_uid":%s,"agent_gid":%s,"cache_dir":"/var/cache/cloudroom","cgroup_root":null,"agent_sudo":true}' "$AGENT_UID" "$AGENT_GID" \
  | docker exec -i -u root "$NAME" bash -c 'cat > /etc/cloudroom/storage.json; chmod 0644 /etc/cloudroom/storage.json; chown root:root /etc/cloudroom /etc/cloudroom/*'
docker exec -d -u root "$NAME" /usr/local/lib/cloudroom/sandbox-start.sh
for i in $(seq 1 60); do
  curl -fsS -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:$PORT/v1/ready" >/dev/null 2>&1 && break
  sleep 1
done
curl -fsS -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:$PORT/v1/capabilities"; echo
docker exec -u root "$NAME" tail -n 30 /var/log/cloudroom/core.log
```

Decision rules, applied while running it and recorded in `docs/image.md`:
- `sandbox-start.sh` fails on the `/tmp` bind mount (`unshare` needs `CAP_SYS_ADMIN`, which a container lacks).
  - Add `-e CLOUDROOM_DISK_TMP=1` to the `docker exec -d` line.
  - Record that `CreateOpts` must carry it as container `Env`.
- `image.env` is missing or lacks a key Core needs. The script already fills the four keys above, so record which ones were filled.
- Core refuses `storage.json` because of ownership.
  - Change the owner and mode until `core.log` is clean.
  - Record the final `chown` and `chmod` for `src/sandboxes.ts`.
- Core reports a harness missing (Codex, Pi). Record it; v1 needs only Claude Code.
- The script cannot be made to start Core: build our own image (design decision 6).
  Stop here and tell the user, because that changes Phase 2.

#### 2. Findings document
**File**: `gui/apps/sandbox-host/docs/image.md`
**Action**: create
Sections:
- Image and digest.
- Users and uids.
- `image.env` keys.
- The final `core.env` key list.
- The final `storage.json` content and ownership.
- The start command and environment.
- Time from `docker start` to `/v1/ready`.
- Harnesses present.
- How to move to a newer image: pick the tag whose Core matches the app build, then take its digest.

```bash
curl -s "https://ghcr.io/token?scope=repository:cloudroom-dev/sandbox:pull" | jq -r .token
# then GET https://ghcr.io/v2/cloudroom-dev/sandbox/manifests/<tag> and read the docker-content-digest header
```

### Verification
#### Automated
- [x] On the test VM, `bash gui/apps/sandbox-host/scripts/spike-image.sh` ends by printing JSON that contains `"version":1`
- [x] `docker exec room-spike pgrep -u cloudroom -f /usr/local/lib/cloudroom/cloudroom` prints a pid

#### Manual
- [x] `docs/image.md` records every decision-rule outcome above
- [x] A second run of `docker exec -u root room-spike /usr/local/lib/cloudroom/sandbox-start.sh` prints "Core already running"
- [x] `docker stop room-spike && docker start room-spike`, then re-running only the `docker exec -d ... sandbox-start.sh` line and the ready loop, brings Core back with the same token. Config files survive a stop.
- [x] `docker rm -f room-spike` cleans up

---

## Phase 1: Sign-in, mode, and stubs (single-VM still works)
The app signs in to sandbox-host, which runs with Node on the Mac for this phase, and gets the existing VM connection plus a sandbox token.
`mode` answers `sandboxes:false`, so threads keep running on the single VM.

Implemented 2026-12-13. Differences from the text below:
- The server lives in `src/server.ts` (`startServer`), so tests import it without running the CLI; `src/main.ts` is only the CLI. `HttpError` and body helpers are in `src/http.ts`, the handler context in `src/context.ts`.
- `codes` is a `SignInCodes` class, one per server, so tests do not share codes.
- `tsconfig.json` uses `"rootDir": "../../.."`, like `apps/server`, because the tests import the app's client, which re-exports Core's `core/integrations/client/client.ts`.
- `logins deepapi` answers `{key:null, enabled:false}`: the app's schema refuses `key:""` (`sandboxes.ts`, `/^[\w-]+$/`).
- The Mac preview helper's check-in, `POST /api/desktop/previews`, also uses the VM Core token (`Core.prepare` in the helper's `client.py`), so `previews` accepts it too; found in the manual check as "Preview control returned HTTP 401".
- `onboarding` answers `{macConnectedAt, projectSelectedAt, firstMessageAt}`, and also accepts the VM Core token: the app sends it as `Basic id:<vm token>` and parses those fields (`status-previews.ts` `reportOnboarding`). `{ok:true}` would fail its parse every 30 s.
- `logins status` lists the 14 names the hosted reply has, all false.
- `bun check` needs Bun 1.4.4 (`gui/.bun-version`).
- `pnpm format:check` fails repo-wide on about 1400 files that were never formatted, none in `apps/sandbox-host`; `oxfmt apps/sandbox-host --check` passes.

### Changes

#### 1. Package files
**File**: `gui/apps/sandbox-host/package.json`
**Action**: create

```json
{
  "name": "@cloudroom/sandbox-host",
  "version": "0.1.0",
  "type": "module",
  "private": true,
  "scripts": {
    "build": "node ../../scripts/build-node-entry.mjs src/main.ts dist/main.js --clean-dist",
    "start": "node dist/main.js",
    "typecheck": "bun check",
    "test": "vitest run --config vitest.config.ts"
  },
  "devDependencies": {
    "@cloudroom/tsconfig": "workspace:*",
    "@types/node": "^22.0.0",
    "typescript": "npm:@typescript/typescript6@^6.0.2",
    "vitest": "<same version string as gui/apps/server/package.json>"
  }
}
```

**File**: `gui/apps/sandbox-host/tsconfig.json`
**Action**: create
Copy `gui/apps/vps/tsconfig.json`, with `"include": ["src", "test"]`.

**File**: `gui/apps/sandbox-host/vitest.config.ts`
**Action**: create

```ts
import { defineWorkspaceTestConfig, sharedWorkerProjects } from "../../vitest.shared.js";

export default defineWorkspaceTestConfig({
  test: {
    silent: "passed-only",
    env: { BB_DATA_DIR: "/tmp/cloudroom-sandbox-host-test" },
    projects: sharedWorkerProjects({ pkgDir: __dirname, name: "@cloudroom/sandbox-host", include: ["test/**/*.test.ts"] }),
  },
});
```

**File**: `gui/apps/sandbox-host/Dockerfile`
**Action**: create
Copy `gui/apps/vps/Dockerfile`, changing the comment and the copied entry.
Run it with `-v /var/run/docker.sock:/var/run/docker.sock -v /var/lib/sandbox-host:/data -e DATA_DIR=/data --network host`.

**File**: `gui/pnpm-lock.yaml`
**Action**: modify, by running `pnpm install` in `gui/` only.
It gains one importer entry and must not be hand-edited.

#### 2. Config
**File**: `gui/apps/sandbox-host/src/config.ts`
**Action**: create

```ts
export type Config = {
  listen: string;              // "127.0.0.1:8790" on the Mac in P1, "0.0.0.0:8790" on the VM
  publicOrigin: string;        // "http://127.0.0.1:8790" or "https://sandbox.example.com"; a bare origin
  sandboxDomain: string;       // "sandbox.example.com"; used only when publicOrigin is https
  dataDir: string;
  email: string;               // shown in the app's account panel
  passwordHash: string;        // "scrypt$<salt hex>$<key hex>", set by `node dist/main.js set-password`
  vm?: { url: string; token: string; gateToken?: string };  // the existing single-VM Core
  mode: "sandboxes" | "vm";
  driver: "runc" | "kata";
  kataRuntime: string;         // Docker runtime name for kata, default "kata"
  image: string;               // repository@sha256 digest
  idleMs: number;              // default 600_000
  memoryBytes: number;         // default 4 GiB
};
export const DEFAULTS = { listen: "127.0.0.1:8790", mode: "vm", driver: "runc", kataRuntime: "kata",
  image: "ghcr.io/cloudroom-dev/sandbox@sha256:1c88547b7a18a3abf9e5ea0a36ff1a99ea795ee535c041099378aac209da8fb4",
  idleMs: 600_000, memoryBytes: 4 * 1024 ** 3 } as const;
export async function loadConfig(dataDir = process.env.DATA_DIR ?? "/var/lib/sandbox-host"): Promise<Config>
```

- `loadConfig` reads `${dataDir}/config.json` and merges it over `DEFAULTS`.
- It validates:
  - `publicOrigin` must satisfy `new URL(v).origin === v` and be https or `http://127.0.0.1:<port>`.
  - `vm.token.length >= 32`.
  - `image` must contain `@sha256:`.
  - `idleMs >= 60_000`, except when `NODE_ENV=test`.
  - `email` must contain `@`.
- A failure throws with the field name.

#### 3. State
**File**: `gui/apps/sandbox-host/src/state.ts`
**Action**: create

```ts
/** Atomic 0600 JSON: write tmp, then rename. Folders are 0700. */
export async function writeJson(path: string, value: unknown): Promise<void>
export async function readJson<T>(path: string): Promise<T | null>  // null when missing
```

#### 4. Auth and account
**File**: `gui/apps/sandbox-host/src/auth.ts`
**Action**: create

```ts
export type Account = { id: string; email: string; sandboxToken: string };
/** `${dataDir}/account.json`, created once: id = randomUUID(), sandboxToken = randomBytes(32) hex. */
export async function loadAccount(config: Config): Promise<Account>
export async function rotateToken(config: Config, account: Account): Promise<void>  // on sign-out
/** Basic base64(id:token); compares sha256 digests with timingSafeEqual, as gui/apps/vps/src/main.ts:37-40 does. */
export function authorized(header: string | undefined, account: Account): boolean
export function hashPassword(password: string): string  // scrypt N=2^15, r=8, p=1, 16-byte salt, 32-byte key
export function checkPassword(password: string, stored: string): boolean
/** One-shot sign-in codes: code (64 hex) -> {challenge, expires: now + 5 min}. */
export const codes: { issue(challenge: string): string; redeem(code: string, verifier: string): boolean }
```

`redeem` deletes the code before checking it, so a code works once.
It returns true only if `sha256(verifier).hex === challenge` and the code has not expired.

#### 5. Sign-in page and redeem
**File**: `gui/apps/sandbox-host/src/desktop.ts`
**Action**: create
- `GET /desktop?callback&state&challenge[&provider]`:
  - Validate:
    - `callback` matches `^http://127\.0\.0\.1:\d{1,5}/cloudroom/return$`.
    - `state` and `challenge` match `^[a-f0-9]{64}$`.
    - `provider` is ignored.
    - On failure: 400 with a plain HTML message.
  - Otherwise return a minimal HTML form: one password field, the three values as hidden inputs, POST to `/desktop`.
    Headers: `Cache-Control: no-store`, `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; form-action 'self' http://127.0.0.1:*`.
- `POST /desktop` (form-urlencoded, at most 8 KB):
  - Validate the same fields.
  - A wrong password: wait 1 s, then 401 and the form again.
  - Otherwise `302 Location: ${callback}?code=${codes.issue(challenge)}&state=${state}`.
- `POST /api/desktop/redeem {code, verifier}`, unauthenticated:
  - `code` and `verifier` must match `^[a-f0-9]{64}$`.
  - `codes.redeem` false gives 401 `{error:"Sign-in expired or was already used."}`.
  - Otherwise 200:

```ts
{ account: { id: account.id, email: config.email },
  ...(config.vm ? { connection: config.vm } : {}),
  sandboxes: { token: account.sandboxToken } }
```

- `POST /api/desktop/sign-out`: authorized; `rotateToken`, then `{ok:true}`.

#### 6. Contract router and stubs
**File**: `gui/apps/sandbox-host/src/contract/stubs.ts`
**Action**: create

```ts
/** Valid replies for account features out of scope (design decision 4). Shapes copy the hosted replies (research Q9). */
export const STUBS: Record<string, (action: string | undefined) => unknown> = {
  environment: () => ({ variables: [], setup: "", repos: [], mcp: [], repoSync: [], commitEmail: "", commitSigning: { enabled: false }, envId: null, envName: "Default", githubAccountId: null }),
  automations: (a) => a === "list" ? { automations: [] } : a === "env" ? { updated: 0 } : { ok: true },
  org: () => ({ member: false }),
  snippets: () => ({ snippets: [] }),
  invites: () => ({ invites: [] }),
  vps: () => ({ connected: false, state: null, name: null, useForCloud: true, fallback: true, health: null, busy: null, critical: null }),
  "auto-delete": () => ({ threads: [] }),
  events: () => ({ saved: 0 }),
  "setup-events": () => ({ ok: true }),
  active: () => ({ ok: true, minutes: true }),
  onboarding: () => ({ ok: true }),
  "bug-reports": () => ({ ok: true }),
  popups: () => ({ closed: [], shown_at: null, credits: false, cards: [], corner: [] }),
  "project-shares": () => ({ shares: [], invites: [], hidden: [], taken: [], taken_at: {}, recheck_ms: 1_800_000, focus_ms: 600_000 }),
  projects: () => ({ saved: 0 }),
  leaderboard: () => ({ available: false }),
  referrals: () => ({ available: false }),
  gitlab: () => ({ available: false, login: null, expired: false, waiting: false }),
  antigravity: () => ({ connected: false, catalog: null, email: null, refreshDue: false }),
  "codex-accounts": () => ({ selected: null, accounts: [] }),
  "thread-access": () => ({ level: "full" }),
  "thread-title": () => ({ rename: false }),
  "skill-rank": () => ({ bottom: false }),
  uncensored: () => ({ eligible: false, accepted: false, acceptedAt: null, models: [] }),
  previews: () => ({}),
  "mac-reviews": () => ({}),
};
```

- Not stubbed, so they answer 404 `{error:"Not supported by sandbox-host", code:"not_supported"}`:
  - `config` (skill sync), `inference`, `transcribe`, `search-rank`, `project-suggest`, `wrapped`, `usage-request`, `gpu`, `shares`.
  - These fail in the app as "website returned an error" and are accepted for v1 (design open risks).

**File**: `gui/apps/sandbox-host/src/contract/sandboxes.ts`
**Action**: create (Phase 1 part)
`handleSandboxes(action, body)` covers:
- `mode`: `{sandboxes: config.mode === "sandboxes", limited:false, queue:null, capacity:null, region_blocked:false, plan:null, preload:false}`
- `threads`: throws `new HttpError(400, "threads are not supported")`.
  This is required: it turns off cross-device sync and `records` in the app.
- `usage`: `{plan:"self-hosted", credits:0, credits_limit:1_000_000, resets_at:null, extra_credits:0, extra_credits_total:0, threads_left:1000, threads_hour_left:1000, agents:0, agents_limit:1000, cpu_hours:0, cpu_hours_limit:1_000_000, recheck_seconds:600, call_eligible:false, burning:[]}`
- `capabilities`: `{capabilities:null}`
- `warm`: `{warming:true}`
- `label`: `{saved:true}`
- `secrets`: `{secrets:null, keys:null, allow_mac:true, found:true, environment:null}`
- `awake`: `{sandboxes:[], runs:[], recheck_ms:60_000}` in Phase 1.
- `wake`, `lookup`, `archive`, `restore`, `remove`: in Phase 1, `throw new HttpError(503, "Sandboxes are off", "sandbox_outage")`.
- Anything else: 404 JSON.

**File**: `gui/apps/sandbox-host/src/contract/logins.ts`
**Action**: create (Phase 1 part)
- `status`: all names false.
- `get`: `{value:null}`.
- `github`: `{account:null}`.
- `deepapi`: `{key:"", enabled:false}`.
- Upload: `{saved:true}`, and the value is discarded until Phase 5.
- `remove`: `{removed:true}`.

#### 7. Server
**File**: `gui/apps/sandbox-host/src/main.ts`
**Action**: create

```ts
// argv: `set-password` reads one line from stdin, writes passwordHash into config.json, and exits.
// Otherwise it serves.
class HttpError extends Error { constructor(readonly status: number, message: string, readonly code?: string) { super(message); } }
const MAX_BODY = 1024 * 1024;  // logins carry auth files; 1 MiB is ample

async function route(req, res) {
  const url = new URL(req.url ?? "/", config.publicOrigin);
  if (req.method === "GET" && url.pathname === "/health") return send(res, 200, await health());  // no auth, no secrets
  if (url.pathname === "/desktop") return desktop(req, res, url);
  if (req.method !== "POST" || !url.pathname.startsWith("/api/desktop/")) throw new HttpError(404, "Not found");
  const path = url.pathname.slice("/api/desktop/".length);
  if (path === "redeem") return send(res, 200, await redeem(await body(req)));
  if (!authorized(req.headers.authorization, account)) throw new HttpError(401, "Signed out", "desktop_signed_out");
  const input = await body<Record<string, unknown>>(req);
  if (path === "sign-out") return send(res, 200, await signOut());
  if (path === "sandboxes") return send(res, 200, await handleSandboxes(String(input.action ?? ""), input));
  if (path === "logins") return send(res, 200, await handleLogins(input));
  const stub = STUBS[path];
  if (stub) return send(res, 200, stub(typeof input.action === "string" ? input.action : undefined));
  throw new HttpError(404, "Not supported by sandbox-host", "not_supported");
}
// Errors reply {error: message, code?}. Log {path, action, status, ms} per request, never bodies or headers.
```

- `health()` returns `{ok:true, mode, driver}` in Phase 1.
  Phase 6 adds `kvm` and `runtime`.
- `listen` is parsed as `host:port`.

#### 8. Tests
**File**: `gui/apps/sandbox-host/test/helpers.ts`
**Action**: create
`startHost(overrides?: Partial<Config>)` writes a temp `dataDir` with `config.json` (password "test-password", loopback origin, port 0) and starts the server in-process.
It returns `{url, account, config, stop}`.
`main.ts` therefore exports `startServer(config): Promise<{port, close}>`, and the CLI entry calls it.

**File**: `gui/apps/sandbox-host/test/signin.test.ts`
**Action**: create
Model it on `gui/apps/server/test/services/cloudroom-account.test.ts:24-66`:
1. Import `createTestAppHarness` from `../../server/test/helpers/test-app.js` and `cloudroomAccount` from `../../server/src/services/cloudroom/account.js`.
2. Start sandbox-host with `vm: {url: "http://127.0.0.1:1", token: "x".repeat(32)}`.
3. Ask the harness to sign in with `websiteUrl` set to the sandbox-host origin, and read the returned browser URL.
4. Act as the browser:
   - `GET` the `/desktop` URL and expect 200.
   - `POST /desktop` with the password and expect a 302.
   - `GET` the `Location` on the app's callback listener.
5. Expect the saved `cloudroom.json` in the harness `dataDir` to have `account.id === host.account.id`, `sandboxToken === host.account.sandboxToken`, `url === "http://127.0.0.1:1"`, and `websiteUrl` equal to the host origin.
6. A second redeem of the same code returns 401, and a wrong password returns 401.

**File**: `gui/apps/sandbox-host/test/contract.test.ts`
**Action**: create
Build `new SandboxDirectory(async () => ({ website: host.url, userId: host.account.id, token: host.account.sandboxToken }))`, imported from `../../server/src/services/cloudroom/sandboxes.js`.
- `directory.forNewThreads()` resolves `false` with `mode:"vm"`, and `true` with `mode:"sandboxes"`.
- `directory.followsThreads()` resolves `false`, because of the 400.
- A wrong token gives a `CloudroomError` with code `desktop_signed_out`.
- Every `STUBS` key answers 200 JSON. An unknown path answers 404 with code `not_supported`.

### Verification
#### Automated
- [x] `cd gui && pnpm install` succeeds; `git diff --stat gui/pnpm-lock.yaml` shows only the new importer
- [x] `pnpm --filter @cloudroom/sandbox-host typecheck` passes
- [x] `pnpm --filter @cloudroom/sandbox-host test` passes (`signin`, `contract`)
- [x] `pnpm --filter @cloudroom/sandbox-host build` writes `dist/main.js`
- [ ] `pnpm lint` and `pnpm format:check` pass

#### Manual (on the Mac, single VM unchanged)
- [x] Back up first, with the app quit: `cp -p ~/.gui-cloudroom/cloudroom.json ~/cloudroom-recordings/cloudroom.json.before-p1`
- [x] Prepare `~/sandbox-host-dev/config.json`:
  - `listen` and `publicOrigin`: `127.0.0.1:8790` and `http://127.0.0.1:8790`.
  - `mode: "vm"`.
  - `vm`: the `url` and `token` from the backup.
  - Then run `echo -n '<password>' | DATA_DIR=~/sandbox-host-dev node dist/main.js set-password`.
- [x] Start the host: `DATA_DIR=~/sandbox-host-dev node gui/apps/sandbox-host/dist/main.js`
- [x] Run `launchctl setenv CLOUDROOM_WEBSITE_URL http://127.0.0.1:8790` and restart the app.
  - Check that `ps eww -p "$(pgrep -f 'Cloudroom.app/Contents' | head -1)" | tr ' ' '\n' | grep CLOUDROOM_WEBSITE_URL` prints the value.
  - If it does not, start the app from Terminal with the variable set.
- [x] Settings, Cloudroom account: click Disconnect first. The app hides "Sign in to Cloudroom" while it is connected to its own Core without an account (`CloudroomAccountSettings.tsx`, `!selfHosted`). Disconnect keeps the thread bindings, and the sign-in saves the same VM `url` and `token` again.
- [x] After sign-in, Settings shows "Sync belongs to another account/core": the sync client refuses a folder bound to `[url, no account]` once an account is signed in.
  Copy `~/.gui-cloudroom/cloudroom-sync` to `cloudroom-sync.before-p1`, then set only the account id in its `config.json` `binding` and restart the sync agent.
  Do not start a new folder: Core accepts one sync device id for good (`core/src/sync/mod.rs` `check_in`, 409 for any other), so a fresh folder stays offline.
- [x] Sign in to Cloudroom: the browser shows the password page, and after it the app shows the account.
- [x] `python3 -c 'import json,os;d=json.load(open(os.path.expanduser("~/.gui-cloudroom/cloudroom.json")));print(sorted(d), d["websiteUrl"])'` lists `account`, `sandboxToken`, `token`, `url` and `http://127.0.0.1:8790`
- [x] A new Cloud thread answers from the existing Proxmox VM, and an old thread still answers
- [x] The host log shows no 404 for a path that the UI then reports as an error.
  Accepted (2026-12-14): `config upload` answers 404 about once a minute, and Settings, Cloud environment shows "Skills could not be copied to the cloud: Not supported by sandbox-host". That is true: sandboxes do not get Mac skills in v1, and the VM still gets them through sync.
  If one does, add a stub and a test.
- [ ] To undo: `launchctl unsetenv CLOUDROOM_WEBSITE_URL`, quit the app, copy the backup back with `chmod 600`, replace `~/.gui-cloudroom/cloudroom-sync` with `cloudroom-sync.before-p1`, and restart.

---

## Phase 2: One thread, one container (`runc`, loopback)
With `mode:"sandboxes"`, `wake` creates and starts a container per thread and returns `origin = http://127.0.0.1:<port>`.
The image is amd64-only, so this phase runs and is verified on the Proxmox test VM, through the app's real `SandboxDirectory` and `CloudroomClient` in tests.
The Mac app first talks to sandboxes in Phase 3.
This differs from the structure, which planned a manual app run here; see the deviation notes at the end.

Implemented 2026-12-14. Differences from the text below:
- `writeFiles` writes base64 in 64 KiB chunks over several execs: one `bash -c` argument is capped at 128 KiB by Linux, and Phase 5 login values reach 1 MiB.
- `readFile` exits 3 for a missing file and throws on any other failure, so a read error is never taken for "missing".
- `prune` matches sandbox images by `RepoDigests` as well as tags: a `repo@sha256` pull has no tag, and vps's prune skips untagged images.
- `pull` skips the download when the pinned image is already here.
- Ports: creates are serialized across every driver in the process, a port something else holds on the loopback is skipped, and a never-started container whose first start finds its port taken is made again on another port (up to 3 times). Found as `port is already allocated` when `driver.test.ts` and `wake.test.ts` ran in parallel.
- `wake` waits up to 2 s for the startup image check before answering `sandbox_restarting`, so a wake right after startup does not get a 503 when the image is already here.
- `wake` writes the config when the container is new or `core.env` is missing, so a create interrupted before its config is repaired on the next wake. Any wake failure sets `failed` with an issue, not only the ready timeout.
- `startServer` always builds the registry but pulls and reconciles only in `mode:"sandboxes"`; `lookup` works in both modes.
- `test/sandboxes.test.ts` runs the wake flow with a fake driver (`test/fake-driver.ts`) on any machine.
- Docker tests also run on a Mac with OrbStack: `/var/run/docker.sock` exists there, and the amd64 image runs under Rosetta (wake took 10 s). The port-taken test is Linux only, because Docker on a Mac publishes ports through its VM.
- Test VM setup: the repo is synced to `~/sbx-repo` (`git ls-files -z gui core skills`), `pnpm` comes from `corepack enable --install-directory ~/.local/bin pnpm`, and `TURBO_TELEMETRY_DISABLED=1`. The signin test needs the top-level `skills/` folder.

### Changes

#### 1. Driver interface
**File**: `gui/apps/sandbox-host/src/driver/index.ts`
**Action**: create

```ts
export type Status = "running" | "stopped" | "missing";
export type ExecResult = { exitCode: number | null; output: string | null; timedOut: boolean };
export type CreateOpts = { image: string; memoryBytes: number; runtime?: string; env?: string[] };
export interface Driver {
  readonly name: "runc" | "kata";
  pull(image: string): Promise<void>;
  create(name: string, opts: CreateOpts): Promise<{ created: boolean }>;
  start(name: string): Promise<number>;           // the host loopback port of Core's 9840
  stop(name: string): Promise<void>;
  remove(name: string): Promise<void>;
  status(name: string): Promise<Status>;
  exec(name: string, command: string, opts?: { root?: boolean; detached?: boolean; timeoutMs?: number }): Promise<ExecResult>;
  writeFiles(name: string, files: { path: string; content: Buffer; mode: number; owner?: string }[]): Promise<void>;
  readFile(name: string, path: string): Promise<Buffer | null>;
  list(prefix: string): Promise<{ name: string; status: Status }[]>;
}
```

#### 2. Docker driver
**File**: `gui/apps/sandbox-host/src/driver/docker.ts`
**Action**: create, adapted from `gui/apps/vps/src/docker.ts` (copy, do not import)
Keep from vps:
- `api()` over the socket
- `ok()`
- the `named()` regex `^room-[a-z0-9-]{1,57}$`
- the label `cloudroom.sandbox`
- loopback ports 20000-29999, stored in the label `cloudroom.port`
- serialized creates
- `PidsLimit 8192`, `OomScoreAdj 500`, `ShmSize 1 GiB`, `Init true`
- `CgroupParent cloudroom.slice` with the systemd cgroup driver
- `RestartPolicy no`
- `stop` with `t=10`, `remove` with `force=1&v=1`, `demux`
- the `pending` set from #2429: a `remove` that arrives while its `create` is running marks it, and the create then deletes exactly the container it made, by ID

Changes:
- `Memory: opts.memoryBytes`, not 90% of host RAM.
- `Env: opts.env ?? []`.
- `HostConfig.Runtime` is set only when `opts.runtime` is set (Phase 6).
- `Cmd: ["sleep","infinity"]` stays; Core is started by exec.
- `pull(image)`: `POST /images/create?fromImage=${encodeURIComponent(image)}`, with the full `repo@sha256:…` reference and no `tag`.
  - A JSON line containing `"error"` is a failure.
  - Pulls are shared per image.
  - There is no `usableImage` fallback: the image is pinned.
  - Before pulling, check disk as vps's `roomFor` does (#3826): free space on Docker's data root must be at least 1.25 x the newest local sandbox image's `Size` (or 9.4 GB when there is none) plus 10% of the disk.
    When short, the pull fails with `Not enough disk to download <image>: <free> GB free, <needed> GB needed`, and the startup log says so.
  - After a successful pull, remove other `ghcr.io/cloudroom-dev/sandbox` images that no container uses, never forced, as vps's `prune(image, false)` does.
    Each one is about 9.4 GB, so an image pin change must not leave the old one behind.
- `exec` runs as `root` when `opts.root`, else as `cloudroom-agent`.
- `writeFiles` uses exec, not the archive endpoint, so it behaves the same under Kata in Phase 6.

```ts
async writeFiles(name, files) {
  for (const f of files) {
    const dir = f.path.replace(/\/[^/]+$/, "") || "/";
    const owner = f.owner ?? "root:root";
    // Values are base64, so no shell quoting issues; files are small (env, json, login blobs < 1 MiB).
    const cmd = `set -e; umask 077; mkdir -p '${dir}'; printf %s '${f.content.toString("base64")}' | base64 -d > '${f.path}.tmp'; chown ${owner} '${f.path}.tmp'; chmod ${f.mode.toString(8)} '${f.path}.tmp'; mv '${f.path}.tmp' '${f.path}'`;
    const r = await this.exec(name, cmd, { root: true });
    if (r.exitCode !== 0) throw new Error(`Write ${f.path} failed`);
  }
}
```

- Paths are produced by sandbox-host only.
  Assert `^/[A-Za-z0-9._/-]+$` and `owner` matching `^[a-z0-9_-]+:[a-z0-9_-]+$`, and throw otherwise.
- `readFile` runs exec `base64 '<path>'`, decodes stdout, and returns null on a non-zero exit.

#### 3. Sandbox registry and bootstrap
**File**: `gui/apps/sandbox-host/src/sandboxes.ts`
**Action**: create

```ts
export type ViewState = "new" | "awake" | "asleep" | "archived" | "deleted" | "failed";
export type SandboxRecord = {
  thread: string;          // the app's thread id, e.g. thr_n2jdvnxhnk
  id: string;              // 20 hex; container room-<id>, host <id>.<sandboxDomain>
  token: string;           // Core token, 64 hex
  port: number;            // loopback port, from driver.start
  state: ViewState;
  generation: number;      // +1 on every start from new/asleep/archived
  issue: string | null;
  lastActive: number;      // ms; set at wake, updated by the proxy (P3)
  createdAt: number;
};
export type View = { thread: string; state: ViewState; generation: number; issue: string | null;
  origin?: string; token?: string; startup?: { source: "image" | "resume"; duration_ms: number };
  reach?: { keys: null; environment: null; allow_mac: true } };

export class Sandboxes {
  constructor(private config: Config, private driver: Driver) {}
  load(): Promise<void>                  // reads ${dataDir}/sandboxes/*.json
  view(thread: string): View             // unknown thread -> {thread, state:"new", generation:0, issue:null}
  wake(thread: string): Promise<View>    // one in flight per thread (Map<thread, Promise<View>>)
  awake(): { thread: string; origin: string; token: string }[]
  byHost(host: string): SandboxRecord | undefined   // P3
  origin(r: SandboxRecord): string
}
```

`wake(thread)` steps, idempotent at each one:
1. While the startup pull is still running, throw `HttpError(503, "The sandbox image is still downloading.", "sandbox_restarting")`.
   The app shows a notice and retries.
2. Find the record, or create one: `id = randomBytes(10) hex`, `token = randomBytes(32) hex`, `state "new"`, `generation 0`.
   Save it.
3. If the record is `awake`, `driver.status` is `running`, and `GET /v1/ready` answers 200, return the view with no `startup`.
4. Otherwise:
   - `t0 = Date.now()`.
   - `driver.create("room-"+id, {image, memoryBytes, runtime, env})`.
     `env` is empty: Phase 0 found `CLOUDROOM_DISK_TMP` unnecessary (`/tmp` and `/code` share the overlay).
   - `port = await driver.start(name)`.
5. If the container was just created, write the config with `writeFiles`, using the ownership Phase 0 settled on:
   - `/etc/cloudroom/core.env`, mode 0600, `root:root`: `coreEnv(record, imageKeys)`.
   - `/etc/cloudroom/storage.json`, mode 0644, `root:root`: `{"agent_uid":<uid>,"agent_gid":<gid>,"cache_dir":"/var/lib/cloudroom-cache","cgroup_root":null,"agent_sudo":true}`.
   - Never change `/etc/cloudroom` itself: it must stay `root:cloudroom-agent` 0750, because Core runs as `cloudroom`, an alias of the agent uid (`docs/image.md`).
   - `/etc/cloudroom/vps`, mode 0644, `root:root`, empty: the disk-sharing marker (see Facts).
   - `imageKeys` comes from `driver.readFile(name, "/etc/cloudroom/image.env")`.
   - `uid` and `gid` come from exec `id -u cloudroom-agent` and `id -g cloudroom-agent`.
6. If the container was just started (created, or started from stopped), run `rm -f /run/cloudroom-supervisor.pid` as root first: `/run` is not a tmpfs, so a stale pid survives `docker stop` (`docs/image.md`).
   Then `driver.exec(name, "/usr/local/lib/cloudroom/sandbox-start.sh", {root:true, detached:true})`.
   This is safe to repeat: the script exits when Core is already running.
7. Poll `GET http://127.0.0.1:${port}/v1/ready` with `Authorization: Bearer ${token}` every 500 ms for up to 90 s.
   - On timeout: read the last 40 lines of `/var/log/cloudroom/core.log` into the service log only, set `state "failed"` and `issue "Core did not start in the sandbox."`, save, and throw `HttpError(503, issue, "sandbox_outage")`.
8. Set:
   - `state = "awake"`
   - `generation += 1`
   - `port`
   - `lastActive = now`
   - `issue = null`

   Save, then return `{thread, state:"awake", generation, issue:null, origin, token, startup:{source: wasNew ? "image" : "resume", duration_ms: now - t0}, reach:{keys:null, environment:null, allow_mac:true}}`.

```ts
function coreEnv(r: SandboxRecord, imageKeys: Set<string>): string {
  const lines = [`CLOUDROOM_TOKEN=${r.token}`, "CLOUDROOM_STORE=self-hosted", `CLOUDROOM_INSTANCE=room-${r.id}`, "CLOUDROOM_LOCAL_HISTORY=1"];
  const fill: Record<string, string> = { CLOUDROOM_LISTEN: "0.0.0.0:9840", CLOUDROOM_ALLOW_NON_LOOPBACK_HTTP: "1",
    CLOUDROOM_ACCOUNT_HOME: "/home/cloudroom-agent", CLOUDROOM_STATE_DIR: "/var/lib/cloudroom/state" };
  for (const [k, v] of Object.entries(fill)) if (!imageKeys.has(k)) lines.push(`${k}=${v}`);
  return lines.join("\n") + "\n";
}
```

- `origin(r)`: `http://127.0.0.1:${r.port}` when `config.publicOrigin` is http.
  In Phase 3 it becomes `https://${r.id}.${config.sandboxDomain}`.
- Startup:
  - `void driver.pull(config.image)` sets a `pulling` flag until it settles.
  - `load()`, then reconcile: a record marked `awake` whose container is not running becomes `asleep`.
  - A container `room-*` with no record is logged, not removed.

#### 4. Contract actions
**File**: `gui/apps/sandbox-host/src/contract/sandboxes.ts`
**Action**: modify
- `wake`:
  - Require a string `thread`.
  - If `config.mode === "vm"`, keep the Phase 1 refusal.
  - Otherwise `return sandboxes.wake(thread)`.
  - Ignore `project`, `repository`, `folder`, `harnesses`, `trigger` and `launch`.
    Core clones the repository itself when the thread's first session starts.
- `awake`: `{sandboxes: sandboxes.awake(), runs: [], recheck_ms: 60_000}`.
- `lookup`: `sandboxes.view(thread)`, without `origin` or `token`.
- `capabilities` stays `{capabilities:null}`.
- `secrets` stays as in Phase 1.

#### 5. Tests
**File**: `gui/apps/sandbox-host/test/wake.test.ts`
**Action**: create
Skipped unless `/var/run/docker.sock` exists.
It uses `startHost({mode:"sandboxes", driver:"runc"})` and the real `SandboxDirectory`.
1. `conn = await directory.connection("thr_test_a", {id:"proj_test", repository:null, folder:"test"}, true)` returns `{url: "http://127.0.0.1:2xxxx", token}`.
2. `new CloudroomClient({ url: conn.url, token: conn.token })`, imported from `../../server/src/services/cloudroom/client.js` (the app's re-export of `core/integrations/client/client.ts`), reads capabilities with `version === 1`.
3. A second `connection(...)` for the same thread returns the same url, and `docker ps --filter name=room-` still shows one container.
4. Thread `thr_test_b` gets a different url.
   - `exec hostname` differs between the two containers.
   - A file written in A under `/home/cloudroom-agent/isolation-check` is absent in B (`driver.readFile` returns null).
5. `directory.awakeSandboxes()` lists both, after the awake poll.
6. `afterAll` removes both containers through the driver.

**File**: `gui/apps/sandbox-host/test/driver.test.ts`
**Action**: create (runc part; Phase 6 adds kata)
Skipped without Docker.
- create, start, status, exec, `writeFiles` (mode and owner checked with `stat -c '%a %U'`), `readFile`, stop, remove.
- `create` twice gives `{created:false}`.
- `named()` rejects `room-../x`.

### Verification
#### Automated
- [x] `pnpm --filter @cloudroom/sandbox-host typecheck` passes
- [x] On the Mac, `pnpm --filter @cloudroom/sandbox-host test` passes (with OrbStack the Docker tests run too; only the Linux-only port test is skipped)
- [x] On the test VM (Docker installed, repo cloned, `pnpm install`): `pnpm --filter @cloudroom/sandbox-host test` passes, including `wake.test.ts` and `driver.test.ts`
- [ ] `pnpm lint` and `pnpm format:check` pass

#### Manual (on the test VM)
- [x] With `mode:"sandboxes"` and `publicOrigin` `http://127.0.0.1:8790`, use `curl -u "$ID:$TOK" -d '{"action":"wake","thread":"thr_manual"}' http://127.0.0.1:8790/api/desktop/sandboxes`.
  `$ID` and `$TOK` come from `${dataDir}/account.json`.
  It returns `state "awake"`, an `origin`, a `token`, and `startup.source "image"`.
- [x] A second identical call returns quickly with the same `origin` and no `startup`
- [x] `docker exec -u root room-<id> ss -ltnp | grep 9840` shows Core on `0.0.0.0:9840`
- [x] `systemctl restart sandbox-host` (or a manual restart) keeps the record, and `awake` still lists the thread

---

## Phase 3: HTTPS on a home domain, deployed to Proxmox
sandbox-host runs on the Proxmox VM.
Caddy terminates TLS for `sandbox.example.com` and `*.sandbox.example.com`, LAN and VPN only.
sandbox-host routes sandbox hosts to their loopback ports, including SSE and WebSocket upgrades.
This is the first phase where the Mac app runs threads in sandboxes.

Implemented 2026-12-14. Differences from the text below:
- The request and upgrade handlers are in `server.ts`, where Phase 1 put the server; `main.ts` only parses the command line.
- `sandboxFor` returns `api`, `unknown` or the sandbox, so an unknown name under the domain gets 404 instead of reaching the API. It needs `Sandboxes.byId`. With an empty `sandboxDomain` every request is the API.
- `origin(r)` already returned the https form from Phase 2.
- The proxy drops hop-by-hop headers both ways, stops Core's side when the app closes a stream, and answers a failed upgrade with 502 before closing. Sandbox requests are not logged.
- `isActivity`: any GET other than the listed polls and SSE counts as activity.
- `close()` also ends upgraded sockets, which the HTTP server no longer tracks.
- `proxy.test.ts` also covers a 502 when Core does not answer, and that the API still answers on its own host.
- The unit uses `Group=sandbox-host` with `SupplementaryGroups=docker`, `ExecStart=/usr/bin/env node` (Node is in `/usr/local/bin` on sandbox-vm), `ProtectHome` and `UMask=0077`.
- The README keeps the Mac dev host's `account.json`: the Mac sync folder is bound to `[VM Core url, account id]`, and a new id makes sync refuse it, as in Phase 1.
- Checked on sandbox-vm against a real sandbox with `Host: <id>.sandbox.example.com`: `capabilities` 200 through the proxy (1.5 ms over direct), 401 without the Core token, and the API 401 on `sandbox.example.com`.
- Phase 5's login store (step 1, `src/logins.ts`) came forward: the app refuses to send in a Cloud thread until `logins status` reports `claude:true`, so with Phase 1's all-false stub no Cloud thread could start. Uploads are stored encrypted and reported; nothing puts them into sandboxes yet, so Claude Code in a sandbox has no login until Phase 5. A value that no longer decrypts is dropped and logged, not fatal. The plan's 512 KiB cap is not applied; the 1 MiB body limit is.
- The app saves the `websiteUrl` it signed in through and keeps calling it, so moving from the Mac dev host needs Sign out and Sign in (README updated). It also skips re-uploading a login whose digest it already sent, until it restarts.
- Requests for an unknown sandbox are logged with their path, never the query.
- Two stub replies fixed after the first app run against the VM: `referrals` now carries `joined:false, link:null` (the Account page failed to parse it), and a corner-card event to `popups` gets `{ok:false}` (the app expects `ok`).

### Changes

#### 1. Host-header proxy
**File**: `gui/apps/sandbox-host/src/proxy.ts`
**Action**: create

```ts
/** Requests whose Host is <id>.<sandboxDomain> go to that sandbox's Core; everything else is the API. */
export function sandboxFor(host: string | undefined, sandboxes: Sandboxes, domain: string): SandboxRecord | null
export function proxyRequest(req: IncomingMessage, res: ServerResponse, r: SandboxRecord): void
export function proxyUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, r: SandboxRecord): void
export function isActivity(req: IncomingMessage): boolean
```

- `sandboxFor`:
  - Strip the port from the host and lower-case it.
  - Match `^([a-f0-9]{20})\.${escaped domain}$`.
  - Return null for a host on the domain that is unknown.
- `proxyRequest`:
  - `http.request({host:"127.0.0.1", port:r.port, method, path:req.url, headers:{...req.headers, host:`127.0.0.1:${r.port}`}})`.
  - On the response: `res.writeHead(status, headers)`, `res.flushHeaders()`, then `pipe`.
    No buffering, so SSE streams flow.
  - Request and response sockets: `setTimeout(0)`.
  - A record that is not `awake` gets 503 `{error:"The sandbox is asleep."}`.
    The app wakes it through `wake`.
  - A connection error gets 502.
- `proxyUpgrade`:
  - `net.connect(r.port, "127.0.0.1")`.
  - Write the request line, headers with the rewritten `host`, a blank line, and `head`.
  - Then `socket.pipe(upstream).pipe(socket)`.
  - Destroy both sides on error or close.
- `isActivity(req)`:
  - True for any method other than GET or HEAD, and for every upgrade.
  - False for GET polls: `/v1/health`, `/v1/ready`, `/v1/capabilities`, `/v1/previews*`, and SSE streams.
  - So the Mac helper's 10 s and 60 s checks never keep a sandbox awake (research Q9).
  - On true, `r.lastActive = Date.now()`.
    It is not saved to disk on every request; the sweeper saves state when it changes.
- An open upgrade (terminal or preview tunnel) refreshes `lastActive` every 60 s while it is open.

**File**: `gui/apps/sandbox-host/src/main.ts`
**Action**: modify
- In the `request` handler, call `sandboxFor(req.headers.host, …)` before `route`.
  A sandbox host goes to `proxyRequest` and skips the API auth, because Core checks its own Bearer token.
- `server.on("upgrade", …)`: sandbox hosts go to `proxyUpgrade`, everything else gets `socket.destroy()`.
- `server.requestTimeout = 0` and `server.headersTimeout = 60_000`, for long SSE.

**File**: `gui/apps/sandbox-host/src/sandboxes.ts`
**Action**: modify
`origin(r)` returns `https://${r.id}.${config.sandboxDomain}` when `config.publicOrigin` starts with `https:`.

#### 2. Proxy test
**File**: `gui/apps/sandbox-host/test/proxy.test.ts`
**Action**: create
It needs no Docker; a fake Core is a local `http.Server` on port 0.
- Insert a record pointing at that port, `state "awake"`, `id "a".repeat(20)`.
- A request with `Host: aaaaaaaaaaaaaaaaaaaa.sbx.test` reaches the fake Core with `Authorization` intact.
- SSE: the fake Core writes `data: 1\n\n`, waits 200 ms, then writes `data: 2\n\n`.
  The client receives the first event before the second is sent.
- Upgrade: the fake Core answers `101` and echoes bytes, and the client gets the echo.
- An unknown host on the domain gets 404.
- An `asleep` record gets 503.
- `isActivity`: a POST updates `lastActive`, and `GET /v1/ready` does not.

#### 3. Deployment files
**File**: `gui/apps/sandbox-host/deploy/sandbox-host.service`
**Action**: create

```ini
[Unit]
Description=Cloudroom sandbox-host
After=docker.service network-online.target
Requires=docker.service

[Service]
User=sandbox-host
Group=docker
Environment=DATA_DIR=/var/lib/sandbox-host NODE_ENV=production
ExecStart=/usr/bin/node /opt/sandbox-host/main.js
Restart=on-failure
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/var/lib/sandbox-host
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

**File**: `gui/apps/sandbox-host/deploy/Caddyfile.snippet`
**Action**: create

```caddy
# Requires Caddy built with github.com/caddy-dns/<provider> (see README). Replace the CIDRs and <VM_IP>.
sandbox.example.com, *.sandbox.example.com {
	tls {
		dns <provider> {env.DNS_API_TOKEN}
	}
	@outside not remote_ip <LAN_CIDR> <VPN_CIDR>
	respond @outside 403
	reverse_proxy <VM_IP>:8790 {
		flush_interval -1
		transport http {
			read_timeout 0
		}
	}
}
```

**File**: `gui/apps/sandbox-host/deploy/README.md`
**Action**: create, one sentence per line.
Sections, each with exact commands:
1. **VM:**
   - Ubuntu 24.04 with Docker Engine from docker.com.
   - `useradd -r -G docker sandbox-host`.
   - `install -d -o sandbox-host -m 0700 /var/lib/sandbox-host`.
   - Node 24.
   - `install -D -m 0644 dist/main.js /opt/sandbox-host/main.js`.
   - The unit file.
   - `config.json` with `listen 0.0.0.0:8790`, `publicOrigin https://sandbox.example.com`, `sandboxDomain sandbox.example.com`, `vm` from the Mac backup, and `mode sandboxes`.
   - `sudo -u sandbox-host DATA_DIR=/var/lib/sandbox-host node /opt/sandbox-host/main.js set-password`.
   - Firewall: allow 8790 only from the Caddy host (`ufw allow from <CADDY_IP> to any port 8790`).
2. **Caddy:**
   - `xcaddy build --with github.com/caddy-dns/<provider>` on the Caddy host, swapping the binary.
   - Create a DNS provider API key and put `DNS_API_TOKEN` in Caddy's environment file.
   - Add the snippet, then `caddy validate` and `systemctl reload caddy`.
   - Fallback if the module fails: `lego --dns <provider> -d sandbox.example.com -d '*.sandbox.example.com' run`, then `tls /path/cert.pem /path/key.pem`.
3. **DNS:** in the LAN DNS (router or Pi-hole) and on the VPN, point `sandbox.example.com` and `*.sandbox.example.com` to the Caddy LAN IP.
   No public A record.
4. **Mac:**
   - `launchctl setenv CLOUDROOM_WEBSITE_URL https://sandbox.example.com`, restart the app, and sign in.
   - Check that `~/.gui-cloudroom/cloudroom-preview/config.json` has `"website": "https://sandbox.example.com"`.
     If not, restart the app once more, because helper setup runs at app start.
5. **Undo:** `launchctl unsetenv CLOUDROOM_WEBSITE_URL`, restore the `cloudroom.json` backup, and restart the app.

### Verification
#### Automated
- [x] `pnpm --filter @cloudroom/sandbox-host test` passes, including `proxy.test.ts`
- [ ] `pnpm --filter @cloudroom/sandbox-host typecheck`, `pnpm lint` and `pnpm format:check` pass
- [x] On the Caddy host: `caddy validate --config /etc/caddy/Caddyfile` passes

#### Manual
- [x] From the Mac on the LAN: `curl -s -o /dev/null -w '%{http_code}\n' -X POST https://sandbox.example.com/api/desktop/sandboxes` prints `401`
- [x] From a phone on mobile data with the VPN off, `https://sandbox.example.com/health` fails to resolve or gives 403
- [x] `curl -sv https://abc.sandbox.example.com/ 2>&1 | grep 'subject:'` shows the wildcard certificate
- [x] Mac, after the README steps: a new Cloud thread replies, and `docker ps --filter name=room-` on the VM shows its container
- [x] Two Cloud threads: `hostname` differs, and a file created in one thread's `/code` is absent in the other
- [x] A web preview from a sandbox thread opens on the Mac
- [x] An existing single-VM thread still answers
- [x] Load: 10 Cloud threads open with streams.
  The host's `ps -o rss= -p $(pgrep -f /opt/sandbox-host/main.js)` stays under 200 MB, and replies keep streaming.

---

## Phase 4: Sleep, archive, restore, remove
Idle sandboxes stop and wake on demand.
History survives, because Core keeps its journal on the container's disk, which `docker stop` keeps.

Implemented 2026-12-14, after Phase 5. Differences from the text below:
- The proxy answers an asleep or archived sandbox with 410 and no Cloudroom code, not Phase 3's 503: the app takes only a codeless 404, 410 or 401 as a stale address (`staleSandboxAddress` in `apps/server/src/services/cloudroom/protocol.ts`), forgets it and wakes the sandbox through the API; a 503 would make it retry the dead address.
- A refused drain does not move `lastActive`. The sandbox is asked again after another idle period, and stopped anyway once idle for 2 hours, like the hosted service (Core's ADR 0031 note in `drain`). Otherwise a preview dev server or another background job would keep a sandbox awake forever.
- Host startup counts as activity for the sandboxes still running, since activity is kept in memory only; without it the first sweep after a restart or upgrade would put threads in use to sleep.
- The per-thread chain is `Sandboxes.serial`; `wake` still shares one call among concurrent callers. `Sandboxes.save`, `forget` and `awakeRecords` are what `Lifecycle` uses.
- `archive`, `restore` and `remove` work in both modes, so a thread that got a sandbox keeps it after a switch to vm.
- The lifecycle is started in `server.ts` and stopped on close; the drain call times out after 12 s.
- Request log lines for `/api/desktop/sandboxes` carry the `thread`, so a wake, archive or remove can be tied to its sandbox.
- `lifecycle.test.ts` also runs the sweep, retry, 2-hour stop, archive, restore, remove and restart cases with the fake driver anywhere; the Docker case passes the time to `sweep` instead of sleeping (the repo's `no-fixed-sleep` lint rule). The app caches a thread's connection until it leaves the awake list, so the wake after a sleep uses a fresh `SandboxDirectory`.
- The Phase 5 login tests now wait on a signal from the fake Core instead of polling (`no-unsignaled-poll`).
- Activity, measured on the deployed host (a packet capture of request lines inside two sandboxes, 2 min): with no one using them, sandboxes still got `GET /v1/previews`, `POST /v1/previews/device` and `/report`, a `/v1/previews/<port>/tunnel` upgrade with `HEAD /` every 5-6 s, and `POST /v1/mac/helper` every few minutes, all from the Mac's helpers. Phase 3's `isActivity` counted the POSTs, the HEADs and the tunnel, so nothing ever slept. Now nothing under `/v1/previews` or `/v1/mac/helper` counts, by any method, nor does any HEAD; an upgrade counts, and keeps counting every 60 s while open, only outside those paths.

### Changes

#### 1. Sweeper and lifecycle
**File**: `gui/apps/sandbox-host/src/lifecycle.ts`
**Action**: create

```ts
export class Lifecycle {
  constructor(private config: Config, private sandboxes: Sandboxes, private driver: Driver) {}
  start(): void              // setInterval(sweep, 60_000).unref(); only when publicOrigin is https (activity comes from the proxy)
  sweep(now = Date.now()): Promise<void>
  sleep(r: SandboxRecord, force: boolean, archive?: boolean): Promise<boolean>
  archive(thread: string): Promise<View>
  restore(thread: string): Promise<View>
  remove(thread: string): Promise<{ thread: string; state: "deleted" }>
}
```

- `sweep`: for each record with `state "awake"` and `now - lastActive > idleMs`, run `sleep(r, false)` one record at a time.
- `sleep(r, force, archive = false)`:
  1. `POST /v1/drain {hold:true}`, or `POST /v1/drain?archive=true {hold:true}` when `archive`.
     If it answers `drained:false` and `!force`, set `r.lastActive = now`, log `{sleep_deferred, reason}`, and return false.
     Core is busy, so try again after another idle period.
  2. `driver.stop(name)`.
  3. Set `state "asleep"` and save.
     A drain call that fails, or a Core that is not running, counts as drained.
- `wake` for an `asleep` or `archived` record follows Phase 2 steps 4-8:
  - The container is not new, so `writeFiles` is skipped.
  - `generation += 1`.
  - `startup.source "resume"`.
- `archive(thread)`: `sleep(r, true, true)`, then `state "archived"`, then return the view.
  An unknown thread returns `{thread, state:"archived", generation:0, issue:null}`.
- `restore(thread)`: an `archived` record becomes `asleep`, and the view is returned.
  Other states are returned unchanged.
- `remove(thread)`: `driver.remove(name)`, then delete the record file, then `{thread, state:"deleted"}`.
  An unknown thread gives the same reply.
- Every action for one thread is serialized with the same per-thread promise chain as `wake`.

**File**: `gui/apps/sandbox-host/src/contract/sandboxes.ts`
**Action**: modify
Wire up `archive`, `restore` (it accepts `session` and ignores it), `remove` and `lookup`.
`awake` lists only `awake` records, so a sleeping thread drops out, as on the hosted service.

**File**: `gui/apps/sandbox-host/src/main.ts`
**Action**: modify
Call `lifecycle.start()` after `sandboxes.load()`.

#### 2. Tests
**File**: `gui/apps/sandbox-host/test/lifecycle.test.ts`
**Action**: create
Skipped without Docker; runs with `NODE_ENV=test` and `idleMs: 1000`.
1. Wake `thr_life` through `SandboxDirectory.connection`.
   Through `CloudroomClient`, start a session with a trivial prompt only if a harness login exists; otherwise write a marker file with `driver.exec`.
2. Wait 1.5 s, then call `lifecycle.sweep()`.
   `directory.state("thr_life")` returns `asleep`, and `driver.status` returns `stopped`.
3. `connection(..., wake=true)` again returns the same `origin` and `token`.
   `generation` is now 2, and the marker file (or session list) is still there.
4. `directory.archive` stops the container, and `state` is `archived`.
   A spy on `fetch` sees the drain sent to `/v1/drain?archive=true`; the idle sweep's drain has no query.
   `directory.restore` gives `asleep`.
5. `directory.remove("thr_life")` resolves, which means the app's own check of `{thread, state:"deleted"}` passed.
   `driver.status` returns `missing`.
6. Busy case:
   - Stub `fetch` for the drain call to return `{drained:false, reason:"session_busy"}`.
   - `sweep` leaves the record `awake` and moves `lastActive` forward.

### Verification
#### Automated
- [x] On the test VM: `pnpm --filter @cloudroom/sandbox-host test` passes, including `lifecycle.test.ts`
- [ ] `pnpm --filter @cloudroom/sandbox-host typecheck`, `pnpm lint` and `pnpm format:check` pass

#### Manual (deployed, Mac app)
- [x] Leave a sandbox thread idle for more than 10 min.
  The VM log shows the sleep, `docker ps` no longer lists it, and the app's sidebar marks it asleep.
  Checked 2026-12-14: 14 of 15 slept within 11 min, and the one with a preview dev server was deferred for `background_jobs`. The app's sidebar has no asleep mark (hosted looks the same), so that part checks only that no error shows.
- [x] Open the thread and send a message.
  It wakes in under 15 s, and earlier messages are still shown.
  Checked: history shown, a resume wake takes about 3 s, and the reply started in about 2 s after it.
- [x] Archive the thread in the app and the container stops.
  Restore it, then send a message, and it wakes.
- [x] Delete the thread in the app and `docker ps -a --filter name=room-` no longer lists it

---

## Phase 5: Harness logins synced into sandboxes
Logins uploaded by the app are stored on the VM and pushed into every sandbox through Core's own login routes, so a new thread runs Claude Code without a separate login.

### Changes

Step 1 (the login store) and the `status`/`get`/`remove`/upload replies were built in Phase 3; this phase adds applying logins and the Docker test.

Implemented 2026-12-14, done before Phase 4 because Phase 3's thread checks need a sandbox that can reply. Differences from the text below:
- `applyLogins(target, logins, names?)` takes `{port, token}`, and `names` limits it to the login that changed, so a new Codex login does not send Claude again.
- Host startup also applies the logins to every sandbox still awake, in the background: a sandbox that ran through a host restart or upgrade would otherwise keep missing them, because the app's wake of an awake sandbox does no startup.
- `Sandboxes` gets the store through its constructor; `Sandboxes.awakeRecords()` lists the targets.
- Failures log `{login_apply_failed, path, status}` or the error name, never a body.
- A removed login is not taken out of running sandboxes.
- Unit tests use the fake driver's Core, which now records the POSTs it gets; the Docker test is in `logins.test.ts` and also runs on the Mac with OrbStack.

#### 1. Login store
**File**: `gui/apps/sandbox-host/src/logins.ts`
**Action**: create

```ts
export const LOGIN_NAMES = ["claude", "codex", "pi", "opencode", "hermes", "devin", "antigravity", "kimi",
  "agent-zero", "openclaw", "github", "cursor", "environment", "mcp"] as const;
/** AES-256-GCM per value; the key is ${dataDir}/logins.key (32 random bytes, 0600), the data ${dataDir}/logins.json. */
export class Logins {
  load(): Promise<void>
  put(name: string, value: string): Promise<boolean>   // false when unchanged (same sha256)
  get(name: string): string | null
  remove(name: string): Promise<void>
  status(): Record<(typeof LOGIN_NAMES)[number], boolean>
}
```

`put` rejects an unknown name and a value over 512 KiB with `HttpError(400)`.

#### 2. Applying logins
**File**: `gui/apps/sandbox-host/src/logins.ts`
**Action**: same file

```ts
/** Writes the stored logins into one awake sandbox through Core's routes; never logs values. */
export async function applyLogins(r: SandboxRecord, logins: Logins, core: (path: string, body?: unknown) => Promise<Response>): Promise<void> {
  const claude = parse(logins.get("claude"));
  if (claude?.token) await core("/v1/accounts/claude/token", { request_id: `sbx-${randomBytes(8).toString("hex")}`, token: claude.token, ...(claude.plan ? { plan: claude.plan } : {}) });
  else if (claude?.apiKey) await core("/v1/accounts/claude/key", { request_id: `sbx-${randomBytes(8).toString("hex")}`, api_key: claude.apiKey });
  if (claude) await core("/v1/accounts/claude/switched");
  const codex = parse(logins.get("codex"));
  if (codex) { await core("/v1/accounts/codex/import", codex); await core("/v1/accounts/codex/switched"); }
  const pi = parse(logins.get("pi"));
  if (pi) await core("/v1/accounts/pi/import", pi);
}
```

- `core(path, body)` sends `POST http://127.0.0.1:${r.port}${path}` with the Bearer token and a 30 s timeout.
- Each step catches and logs `{login_apply_failed, name, status}` and goes on.
  A 409 from Core (an invalid login) is logged, not thrown.
- `plan` is passed only when it matches `^[a-z_]{1,32}$`, which is Core's rule.
- Not applied in v1, but stored and reported by `status` and `get`: `hermes`, `cursor`, `opencode`, `devin`, `kimi`, `openclaw`, `agent-zero`, `github`, `mcp` and `environment`.
  Core has no import route for them; the hosted website writes their files directly (research Q9).
- Callers:
  - `Sandboxes.wake` runs `applyLogins` after `/v1/ready` and before returning, so the first prompt already has the login.
  - `handleLogins` runs it, after a `put` that changed a value, for every `awake` record, in the background.

**File**: `gui/apps/sandbox-host/src/contract/logins.ts`
**Action**: modify

| request | reply |
|---|---|
| `{action:"status"}` | `logins.status()` |
| `{action:"get", name}` | `{value: logins.get(name)}` |
| `{action:"remove", name}` | `{removed:true}` |
| `{name, value, chosen?, accountMode?, envId?, thread?}` | `{saved:true}`, then `applyLogins` to awake sandboxes if changed; the optional fields are ignored |
| `{action:"github"}` | `{account:null}` |
| `{action:"deepapi"}` | `{key:"", enabled:false}` |

#### 3. Tests
**File**: `gui/apps/sandbox-host/test/logins.test.ts`
**Action**: create
- Unit, no Docker:
  - `put` and `get` round-trip.
  - `logins.json` does not contain the plain value.
  - `status` is true for a stored name only.
  - Through the app: `directory.logins()` from the real `SandboxDirectory` returns `claude:true` after an upload.
- Docker:
  - Upload `claude = {"token":"sk-ant-oat01-" + "a".repeat(40), "plan":"max"}` (fake, never valid) through `POST /api/desktop/logins`.
  - Wake a sandbox.
  - Expect `driver.readFile` of Core's Claude token file to start with the fake token.
    The path is `claude::token_path` in `core/src/runtime/claude.rs`; read it there and hard-code it in the test.
  - Expect the host log to contain no `sk-ant-` substring.

### Verification
#### Automated
- [x] `pnpm --filter @cloudroom/sandbox-host test` passes on the Mac (unit) and the test VM (Docker)
- [ ] `pnpm --filter @cloudroom/sandbox-host typecheck`, `pnpm lint` and `pnpm format:check` pass
- [x] `grep -c 'sk-ant-' /var/lib/sandbox-host/logins.json` prints `0`

#### Manual
- [x] With Claude Code logged in on the Mac, a new sandbox thread runs Claude Code and replies with no login prompt
- [x] Re-login Claude on the Mac; within about 1 min, an already awake sandbox thread keeps working without a restart

---

## Phase 6: Kata microVM driver
The parity target is one VM per thread (research Q9), and Kata is how we get there.
The driver gains a runtime option.
Everything else, contract and phases, is unchanged.

### Changes

#### 1. Runtime option and startup check
**File**: `gui/apps/sandbox-host/src/driver/docker.ts`
**Action**: modify
- `create` adds `HostConfig.Runtime = opts.runtime` when set.
- `runtimes()`: `GET /info`, then `Object.keys(info.Runtimes ?? {})`.

**File**: `gui/apps/sandbox-host/src/sandboxes.ts`
**Action**: modify
`create` passes `runtime: config.driver === "kata" ? config.kataRuntime : undefined`.

**File**: `gui/apps/sandbox-host/src/main.ts`
**Action**: modify
- At startup with `driver:"kata"`, refuse to start unless `runtimes()` includes `config.kataRuntime` and `/dev/kvm` exists.
  The error message names what is missing.
- `health()` adds `{runtime: config.driver === "kata" ? config.kataRuntime : "runc", kvm: existsSync("/dev/kvm")}`.

#### 2. Kata guide
**File**: `gui/apps/sandbox-host/deploy/kata.md`
**Action**: create, one sentence per line.
1. **Proxmox host:**
   - `cat /sys/module/kvm_intel/parameters/nested` prints `Y` (or `kvm_amd`).
   - If not: `echo "options kvm-intel nested=Y" > /etc/modprobe.d/kvm-intel.conf`, then reload the module with the VMs off.
2. **Test VM:** `qm set <vmid> --cpu host`, then a full stop and start.
   Inside it, `ls -l /dev/kvm` exists and `kvm-ok` passes.
3. **Kata:**
   - Download the static release `kata-static-<version>-amd64.tar.xz` from github.com/kata-containers/kata-containers/releases, using the latest 3.x.
   - `tar -xJf … -C /`, which installs to `/opt/kata`.
   - `ln -sf /opt/kata/bin/containerd-shim-kata-v2 /usr/local/bin/`.
   - `/opt/kata/bin/kata-runtime check` passes.
4. **Docker:** `/etc/docker/daemon.json` gets `{"runtimes":{"kata":{"runtimeType":"io.containerd.kata.v2"}}}`, then `systemctl restart docker`.
   Check with `docker run --rm --runtime kata alpine uname -r`, which prints a kernel different from `uname -r`.
5. **sandbox-host:** set `"driver":"kata"` in `config.json` and restart.
   `curl -s http://127.0.0.1:8790/health` shows `kvm:true` and `runtime:"kata"`.
6. **Known limits:**
   - Each sandbox's memory limit becomes the VM's memory.
   - Kata's VM-level `/dev/shm` follows `ShmSize`.
   - Start-up adds a few seconds compared with runc.

#### 3. Driver test
**File**: `gui/apps/sandbox-host/test/driver.test.ts`
**Action**: modify
Add a `describe` that runs the same cases with `runtime: "kata"`.
It is skipped unless `/info` lists `kata`.
It also checks that `exec uname -r` inside differs from the host's `os.release()`.

### Verification
#### Automated
- [x] On the Kata test VM: `pnpm --filter @cloudroom/sandbox-host test` passes, with the kata `describe` and `wake`, `lifecycle` and `logins` running under `driver:"kata"` (`SANDBOX_HOST_TEST_DRIVER=kata`, read by `test/helpers.ts`)
  Checked 2026-12-14 on sandbox-vm itself (CPU type `host`): 52 of 52 under kata and 52 of 52 under runc.
- [x] `docker inspect room-<id> --format '{{.HostConfig.Runtime}}'` prints `kata`

#### Manual
- [x] Phases 3-5 manual checks pass again with `driver:"kata"`
  Checked 2026-12-15 on a new thread: Claude with no login prompt, preview, sleep with the thread open on screen (after the workspace-poll fix), wake with history, archive and restore, delete with no QEMU left.
  A Kata wake took 13-16 s on the server with Kata's default of 1 vCPU per sandbox, against 3-4 s under runc.
  With `default_vcpus = 2` (now set on sandbox-vm and recommended in `deploy/kata.md`), a resume measured about 7 s in the test harness, against about 1 s under runc.
- [x] In a sandbox thread, ask the agent to run `uname -r`; it differs from the VM's `uname -r`
  Checked 2026-12-14: `6.18.62` inside, `6.8.0-155-generic` on the VM.
- [x] A host started with `driver:"kata"` on a VM without `/dev/kvm` exits with a clear message
  Accepted 2026-12-15 without a power cycle: the same check exited 1 on sandbox-vm before Kata was installed, naming the missing runtime, and a unit test covers the `/dev/kvm` message.

---

## Deviations from `structure.md`
- **Phase 2 manual check:** two app threads, each in its own container, moved from Phase 2 to Phase 3.
  - The sandbox image is amd64-only and the Mac is arm64.
  - A loopback origin must be on the app's own machine.
  - So Phase 2 proves the same thing on the VM through the app's real `SandboxDirectory` and `CloudroomClient` in `wake.test.ts`.
- **Phase 1:** runs sandbox-host on the Mac, which is possible because it needs no Docker.
- **Phase 2, `writeFiles`:** goes through `docker exec`, not the archive endpoint, so the runc and Kata paths are the same.
- **Phase 2, `capabilities`:** replies `{capabilities:null}`, as the hosted service does, instead of proxying Core.
- **Phase 3, activity:** comes from non-GET traffic and upgrades only, not from the `awake` poll.
  The poll runs every 30-60 s while the app is open, so counting it would keep every sandbox awake.
  `design.md` decision 8 says the opposite and is corrected to match.
- **Phase 5, applied logins:** only `claude`, `codex` and `pi`, the ones Core has import routes for.
  The others are stored and reported, but not written into sandboxes.
- **Phase 6, runtime name:** the Docker runtime is named `kata` through `runtimeType io.containerd.kata.v2`, the current Kata 3 setup, not `kata-runtime`.
  It is configurable.
- **Phase 6, open-thread poll:** the Kata sleep check found that a thread open on screen never slept.
  The app reads its checkout with `GET /v1/sessions/<id>/workspace` every 10 s, without waking it, and that GET counted as activity.
  It now does not; this was a Phase 3 activity bug, not a Kata one.
- **Phase 6, Kata version:** the latest release is 4.4.0, not 3.x.
  Its default shim is the Rust runtime-rs with QEMU, shipped as `.tar.zst`, at `/opt/kata/runtime-rs/bin/containerd-shim-kata-v2`.
  It has no `kata-runtime check`, so `deploy/kata.md` checks `/dev/kvm`, the CPU flags and `docker run --runtime kata alpine uname -r` instead.
- **Phase 6, test VM:** Kata runs on sandbox-vm itself after its CPU type became `host`, not on a separate VM.
- **Phase 6, runtime option:** `CreateOpts.runtime` and its use in `sandboxes.ts` already came with Phase 2, so Phase 6 adds only `runtimes()`, the start check and the health fields.
  The start check is `kataMissing` in `config.ts`, called from `main.ts`, so it can be unit tested.
- **Image:** pinned to `0.1.157-b1e4ef1` by digest, to match this repo's Core, the installed app and the hosted service.
- **Phase 2, image disk:** adds vps's disk check before a pull and removes unused old sandbox images after it, since each unpacked image is about 9.4 GB.
- **Phase 2, VPS marker:** writes `/etc/cloudroom/vps` so Core's disk notices name the shared host disk.
- **Phase 4, archive:** drains with `?archive=true`, as the website does since Core 0.1.157.
