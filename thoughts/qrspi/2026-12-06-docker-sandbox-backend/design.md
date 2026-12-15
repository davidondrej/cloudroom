# Design Discussion

## Current State

- Self-hosted Cloud threads use **direct mode**: one Core URL and token saved in `cloudroom.json` (`gui/apps/server/src/services/cloudroom/runtime.ts:294-316,437-441`).
  - Every thread runs on the one Proxmox VM as the same `cloudroom-agent` uid, each in its own cgroup.
  - Threads share one home directory, the harness logins and the git credentials (`core/src/runtime/linux.rs:767-814`; `core/src/config.rs:96-205`).
  - There are no namespaces between threads.
- The hosted service uses **sandbox mode**: one Core per thread, which the app reaches by asking the website.
  - The app sends `POST /api/desktop/sandboxes {action:"wake"}`, and the website returns `{origin, token}` for that thread's Core (`gui/apps/server/src/services/cloudroom/sandboxes.ts:1235-1296`).
  - Provisioning happens on the website, which is not in this repo.
- The website address is configurable through `CLOUDROOM_WEBSITE_URL`, which must be https or `http://127.0.0.1:<port>` (`gui/apps/server/src/services/cloudroom/protocol.ts:75-87`).
  - Sign-in is a browser flow that ends in `POST /api/desktop/redeem`, returning `{account, connection?, sandboxes?}` (`gui/apps/server/src/services/cloudroom/account.ts:19-23,103-188`).
  - The app only drops a saved VM connection for the **hosted** website (`runtime.ts:334-349`). So a self-hosted website can hand back both a VM connection and a sandbox token.
  - The `mode` action then decides where each new thread goes (`runtime.ts:358-362`; `sandboxes.ts:1300-1312`).
- `gui/apps/vps` already runs one Core per thread in its own Docker container from `ghcr.io/cloudroom-dev/sandbox`, driven over the Docker Engine socket (`gui/apps/vps/src/docker.ts:6-113,204-242`). The website drives it through a relay (`gui/apps/vps/src/main.ts:1-3`).
- Core already supports container hosts (`core/install/sandbox-start.sh:34`, container mode). It can run with no website at all when `CLOUDROOM_LOCAL_HISTORY=1` is set (`core/src/config.rs:246-268`; `core/docs/setup.md:76`).
- The user's Proxmox setup already runs Caddy for `*.example.com` (the arr apps).

## Desired End State

A new service, `sandbox-host`, runs on a Proxmox VM and stands in for the website's sandbox API. The app is unchanged and only has `CLOUDROOM_WEBSITE_URL=https://sandbox.example.com`.

```
Mac app ──https://sandbox.example.com/api/desktop/*──> Caddy ──> sandbox-host (VM)
   │                                                          │ driver: runc | kata
   │                                                          ├─> container/microVM room-<thread>
   └──https://<thread>.sandbox.example.com (Core API, SSE)──> Caddy ──> sandbox-host proxy ──> 127.0.0.1:<port>
```

- **Sign-in:** "Sign in to Cloudroom" in the app opens `https://sandbox.example.com/desktop`. A one-user password page redeems into an account plus a sandbox token. The handoff can also include the existing single-VM Core connection.
- **Mode switch:** `mode` answers `sandboxes: true|false` from a setting in sandbox-host. New threads go to their own sandbox or to the existing single VM, and both keep working.
- **Lifecycle:**
  - The first message wakes the thread. sandbox-host creates `room-<thread>` from the sandbox image, writes `core.env` with a fresh token and `CLOUDROOM_LOCAL_HISTORY=1`, starts Core, waits for `/v1/health`, and returns `{state:"awake", origin, token}`.
  - When a sandbox has been idle past a timeout, sandbox-host calls `/v1/drain` and stops it, and the sandbox reports `asleep`.
  - Archive stops the sandbox. Remove deletes it.
- **Logins:** harness logins uploaded through `/api/desktop/logins` are stored on the VM. sandbox-host writes them into each sandbox through Core's login import and the `*_switched` routes (`core/src/api/mod.rs:238-245,345-360`).
- **Drivers:**
  - `runc`, plain Docker: v1.
  - `kata`: the same Docker API with `HostConfig.Runtime="kata-runtime"`, giving a real microVM per thread. This is the goal.
  - The driver is chosen per host by config.

**Verification:**
1. Unit tests cover each contract action against the client schemas (`viewSchema`, `awakeSchema`, `mode`, handoff).
2. A local end-to-end run: the app pointed at sandbox-host, two Cloud threads, each in its own container. Check that they have different hostnames and that a file in one `/code` is invisible from the other.
3. Sleep and wake: idle, stop, send a message, wake, and the session resumes with history.
4. The same suite with the `kata` driver on a Proxmox VM with CPU type `host`. Check that `uname -r` inside differs from the host.
5. With `mode` set to `sandboxes:false`, new threads land on the existing single-VM Core.

## Patterns to Follow

- **Docker Engine over the socket:** use the `gui/apps/vps/src/docker.ts` approach, not the `docker` CLI. It covers create, start, stop, remove, exec and the `writeFiles` tar upload.
  - Loopback-only port publishing in 20000-29999 (`:12-13,100`).
  - `PidsLimit`, `OomScoreAdj`, `cloudroom.slice` and labels (`:15-22,92-108`).
  - Serialized creates (`:85-87`).
- **Service shape:** `gui/apps/vps/src/main.ts`:
  - single `node:http` server
  - sha256 and `timingSafeEqual` token check (`:37-40`)
  - body cap (`:43-51`)
  - `HttpError` (`:53-55`)
  - JSON logs
- **Atomic 0600 state writes:** tmp file, then rename (`gui/apps/vps/src/main.ts:30-34`; `runtime.ts:308-316`; `core/src/workspace/mod.rs:204-208`). Use one JSON record per sandbox, keyed by thread id.
- **Reply shapes:** contract replies must parse with the app's own zod schemas. Import them from `gui/apps/server/src/services/cloudroom/sandboxes.ts:29-58` and `account.ts:19-23` in tests, so drift fails CI instead of failing at runtime.
- **Error codes the app understands:** `sandbox_restarting`, `sandbox_full`, `sandbox_outage` and `desktop_signed_out` (`sandboxes.ts:172-175,1002-1018`). Use these instead of inventing new ones.
- **Idempotency:** `wake` and `create` must be safe to repeat (the app retries with backoff, `sandboxes.ts:1274-1290`). `create` already returns `{created:false}` when the container exists (`docker.ts:87`).
- **Core in a container:** start it with `core/install/sandbox-start.sh` in container mode (`cgroup_root:null`, `:34`), the way the hosted sandboxes do.

**Do not copy:**
- `gui/apps/vps` reaches the website through the `cloudroom.run` relay (`tunnel.ts`). Here Caddy and the LAN replace it.
- Memory is 90% of host RAM per container (`docker.ts:91`). That is fine for one sandbox but wrong for several on one VM. Use a per-sandbox limit from config.
- Hardcoded hosted URLs in the app (inference, update check, billing). Leave them alone rather than patching the app.

## Design Decisions

1. **Placement:** a new standalone service, `gui/apps/sandbox-host` (TypeScript), with **no changes to app or Core code**.
   - Why: the repo tracks upstream releases, so app patches would conflict on every merge. The app already exposes the hook (`CLOUDROOM_WEBSITE_URL`).
2. **Driver interface:** `create`, `start` (returns the port), `stop`, `remove`, `status`, `exec`, `writeFiles`, `readFile`, `list`.
   - `runc` ships first to prove the contract. `kata` follows, differing only in `Runtime`. `gvisor` and `sbx` are possible later drivers.
   - Why: it separates contract bugs from nested-virtualization bugs and reuses the proven `docker.ts`.
3. **HTTPS and routing:** the existing Caddy gets one site, `sandbox.example.com`, and a wildcard, `*.sandbox.example.com`, both proxied to sandbox-host.
   - sandbox-host proxies by `Host` header to the right sandbox's loopback port, including SSE and `Upgrade` for preview tunnels.
   - Wildcard TLS via the DNS-01 challenge, using the `caddy-dns/<provider>` module and a DNS provider API key.
   - Caddy is rebuilt with `xcaddy` to include that module.
   - DNS-01 needs no inbound access, so the hosts can stay private.
   - Access is LAN/VPN only, enforced two ways:
     - `*.sandbox.example.com` resolves to the Caddy LAN IP, through a private A record or split DNS.
     - A Caddy `remote_ip` matcher (LAN and VPN ranges) returns 403 to everyone else.
   - Why: it reuses the user's Caddy and domain. Origins are bare https, as the app requires (`core/integrations/client/client.ts:370-390`). Caddy does not need reloading per sandbox.
4. **Scope v1: lifecycle and logins.** Implemented:
   - `redeem` and `/desktop`
   - `sign-out`
   - `sandboxes` actions `mode`, `wake`, `awake`, `lookup`, `archive`, `restore`, `remove`, `capabilities`, `secrets`, `warm`
   - `logins` actions `status`, `get`, upload, `remove`

   Stubbed with valid empty replies:
   - `threads` (returns 400, which the app treats as an older website, `sandboxes.ts:1605`)
   - `usage`, `environment`, `automations`, `org`, `snippets`, `invites`, `vps`, `auto-delete`, `config`, `inference`, `events`, `onboarding`, `bug-reports`
   - Unknown paths reply 404 JSON.
5. **Core config per sandbox:**
   - `CLOUDROOM_LOCAL_HISTORY=1`.
   - A random 64-hex token per sandbox, stored by sandbox-host.
   - Children use `--shared-sandbox`. Own-sandbox children return 409 by design (`core/src/session/thread.rs:607-611`).
6. **Image:** use `ghcr.io/cloudroom-dev/sandbox` pinned by digest, with a fallback of building our own from the Core release plus `sandbox-start.sh` if the image turns out to depend on the hosted website.
   - Why: it is the image upstream already runs per thread (`docker.ts:9`).
7. **Single user:** one account. A password is set at install, and the account id and sandbox token are generated once.
   - Why: this is a personal homelab, and multi-tenant isolation is out of scope.
8. **Sleep policy:** stop a sandbox after an idle timeout (default 10 min, configurable), after `/v1/drain`. The hosted service sleeps after about 6.5 min idle (research Q9); Core's own session sleep is 30 min (`core/docs/session-lifecycle.md:25`). The idle signal is proxied non-GET traffic and open upgrades; the `awake`, `mode` and `warm` polls never count, because the app sends them every 30-60 s.
9. **Where it runs:** on a Proxmox VM with CPU type `host` and nested virtualization (required for `kata`). It can be the existing Core VM for `runc`, and a new test VM for `kata`.

## What We're NOT Doing

- No changes to `gui/` app code or `core/` code.
- No off-sandbox history, own-sandbox children, top-level `thread spawn`, automations, or cross-device thread sync (`threads`, `records`, `label`).
- No usage, billing, org, invites, snippets, inference or AI-helper endpoints beyond stubs.
- No Remote access relay (`cloudroom.run`) or phone access. That toggle stays off.
- No multi-user accounts, OAuth providers, or public internet exposure.
- No VPS placement (`target:"vps"`), `move` or `from_copy` in v1.
- No Firecracker, Cloud Hypervisor or `sbx` drivers in v1. The interface allows them later.
  Kata is the v1 VM driver (decided 2026-12-12).
  The hosted service is probably plain Firecracker VMs that each boot a full OS (research Q9), and Kata gives the same isolation of one kernel per thread.
  Later options, behind the same `Driver` interface: Kata with Firecracker as its VMM, a direct Firecracker driver, or a Proxmox linked-clone driver.
- No Proxmox API automation. The VMs are created by hand.

## Open Risks

- **Sandbox image contents are unknown.** How the hosted website bootstraps it (`image.env`, `core.env`, `storage.json`, start command) is not visible.
  - First step: pull the image and inspect it.
  - Fallback: build our own image (Decision 6).
- **Core listen address inside the container.** The default is `127.0.0.1:9840` (`core/docs/api.md:3`). Publishing needs `0.0.0.0` inside the container, so check which env setting the image uses.
- **Login injection:** the exact payloads for Core's login import routes, and which harnesses need files rather than API calls, still need reading (`core/src/runtime/auth.rs`, `*_auth.rs`).
- **Mac helper.** It only accepts a website override that starts with https, set at helper setup (`core/src/helper/mod.rs:486-490`). That is fine with `https://sandbox.example.com`, but the helper may need re-setup after the env change. Previews and Mac access depend on the helper's `awake` and `secrets` calls.
- **The app's contract may change** in upstream releases. Mitigation: the tests parse replies with the app's own schemas.
- **Kata on a Proxmox guest.** Nested KVM performance, and whether Kata works with Docker's `--runtime` on Ubuntu 24.04, are unverified.
- **Wildcard DNS-01 through the DNS provider** has three things to check:
  - The `caddy-dns/<provider>` module has to be built into the existing Caddy.
  - A DNS provider API key has to be created.
  - The module has to work with the current Caddy version.
  - Fallback: issue the certificate with `lego --dns <provider>` and load it as a static file.
- **Proxying many SSE streams and upgrades** through one Node process. It needs a load check with about 10 threads.
- **Unstubbed calls** may surface as UI errors, such as the usage panel or environment settings. These are accepted for v1 and listed as they are found.
