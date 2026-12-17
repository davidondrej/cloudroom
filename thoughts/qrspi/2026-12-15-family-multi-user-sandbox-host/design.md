# Design Discussion

Paths are relative to the repo root.
`SH` = `gui/apps/sandbox-host`.
`S` = `gui/apps/server/src/services/cloudroom/sandboxes.ts`.

## Current State

- sandbox-host serves exactly one account.
  - `Host.account` is a single `{id, email, sandboxToken}` (`SH/src/context.ts:8-15`, `SH/src/auth.ts:13`), stored in `account.json` (`auth.ts:15,19-27`).
  - One password hash lives in `config.json` (`SH/src/config.ts:15`), checked on `/desktop` (`SH/src/desktop.ts:95-118`).
  - Every `/api/desktop/*` call except `redeem` must carry Basic `id:token` for that one account (`SH/src/server.ts:80-85`, `auth.ts:44-57`).
- Nothing below the auth check knows about accounts.
  - `SandboxRecord` has no owner and is keyed by thread (`SH/src/sandboxes.ts:21-37,92`).
  - Logins are one global `logins.json` keyed by login name, applied to every sandbox (`SH/src/logins.ts:16-31,100-124`, `sandboxes.ts:154-158,363-365`).
  - Per-thread work is serialized by thread id alone (`sandboxes.ts:125-137`).
- Sandboxes run on Docker's default bridge with `Memory` as the only resource limit (`SH/src/driver/docker.ts:316-335`).
  - There is no network, egress, CPU or mount configuration, and no limit on awake sandboxes (`sandboxes.ts:241-245`).
  - `sandbox_full` is never sent, but the app treats it as a transient wait code (`S:195-196`).
- `/api/desktop/config` falls through to 404 `not_supported` (`SH/src/server.ts:110`, `SH/src/contract/stubs.ts:15-105`).
  - The app uploads a gzip ustar to a returned URL with no Authorization header, then calls `push` (`S:2746-2890`).
  - Core has no route that accepts skills or instruction files; `/v1/sync` has no root for them (`core/src/sync/mod.rs:139-190`).
  - The one host-to-sandbox write path is `driver.writeFiles` and `exec` (`SH/src/driver/docker.ts:466-554`).
- The app supports one saved account per install (`gui/apps/server/src/services/cloudroom/protocol.ts:104,112-123`).
  - The saved `websiteUrl` wins over `CLOUDROOM_WEBSITE_URL` after the first sign-in (`protocol.ts:252,257`).
  - The org, invites and project-shares stubs return empty replies (`SH/src/contract/stubs.ts:34-36,69-77`).
- Core's agent env is rebuilt from `state_dir/environment`, so proxy variables reach agents only through that file (`core/src/runtime/mod.rs:1465-1476`).
- Core requires agent paths to share one device, but `/shared`-style paths are not in its list (`core/src/workspace/storage.rs:78-104`).

## Desired End State

Up to 6 family members, 3 to 4 active at once, each with their own sign-in, logins, skills, sandboxes and limits, on the existing sandbox-host.

```
Mac/Windows app ──https://sbx.buecrew.com/api/desktop/*──> Caddy ──> sandbox-host
                                                                       │ users.json, per-user logins, config tars
   sandbox (Kata VM, internal Docker network, no route out) ──proxy──> sandbox-host egress proxy ──> allowlisted hosts
                                  └── /shared/<name> (read-only bind)
```

- **Accounts:** the owner is fixed in config and cannot be demoted or removed. Admins can create users and promote users to admin. An admin page at `/admin` manages all of it.
- **Isolation:** sandboxes cannot reach each other, the host, the home LAN or private ranges. Their only exit is a hostname allowlist proxy, with a global baseline plus per-user extras.
- **Ownership:** every API call, proxy request and sandbox record is scoped to the calling user.
- **Caps:** each user has an awake cap, and a global cap comes from a memory budget.
- **Sync:** each user's skills and CLAUDE.md reach their own sandboxes, and logins stay per user.
- **Shared folders:** read-only host folders are visible at `/shared/<name>`. There are no write grants in v1.
- **Guide:** a family setup guide covers Tailscale split DNS plus Mac and Windows `CLOUDROOM_WEBSITE_URL`.

**Verification:**
1. Unit tests: two users cannot see or wake each other's threads, tokens, logins or config. Contract replies parse with the app's own zod schemas.
2. The owner can never be demoted, disabled or deleted, by any role, including through direct API calls.
3. Egress test from inside a Kata sandbox: baseline host works, a non-listed host is refused, a LAN IP and another sandbox's IP are unreachable, a direct connection bypassing proxy variables fails.
4. Cap tests: a user at their cap evicts their own idle sandbox, a global cap returns `sandbox_full`.
5. Config sync: the app's upload then push lands skills in the agent home on both an awake and a sleeping sandbox.
6. `touch`, `rm` and `echo >` under `/shared/<name>` fail as the agent user.
7. A real sign-in from a Mac and a Windows app on Tailscale, two users at once.

## Patterns to Follow

- **Atomic 0600 JSON state:** `writeJson` (tmp file, rename) for `users.json` and every per-user file (`SH/src/state.ts:6-11`).
- **Constant-time digest compare** for tokens, and scrypt for passwords (`SH/src/auth.ts:44-72`).
- **One-shot sign-in codes with PKCE:** keep, but bind each code to a user id (`auth.ts:74-101`).
- **Sealed logins:** AES-256-GCM with the name as AAD (`SH/src/logins.ts:100-124`). Extend the AAD with the user id so a value cannot be moved between users.
- **Host-to-Core calls:** per-sandbox Bearer token over loopback or bridge address (`SH/src/logins.ts:203-267`).
- **Files into a sandbox:** `driver.writeFiles` chunks and `exec` as `cloudroom-agent` (`docker.ts:466-554`).
- **Error codes the app understands:** `sandbox_full`, `sandbox_restarting`, `sandbox_outage`, `desktop_signed_out` (`S:195-196`, `SH/src/sandboxes.ts:292,301,359,391`).
- **Tests:** `startHost`, `desktopCall`, `FakeDriver` (`SH/test/helpers.ts:35-94`, `SH/test/fake-driver.ts`). Extend them with a user argument instead of replacing them.
- **Do not copy:**
  - `Host.account` as a global (`context.ts:8-15`). It becomes a per-request user.
  - Unauthenticated sandbox proxying that relies on Core's Bearer alone for ownership (`server.ts:152`). Keep the Bearer, but also require the record to resolve to the caller wherever the API hands out origins.
  - Serializing by thread only (`sandboxes.ts:125-137`), because two users can send the same thread id.
  - The `userId` field in test payloads. The server must derive the user from credentials, never from the body.
  - The 90%-of-RAM default from Docker Sandboxes (`thoughts/qrspi/2026-12-06-docker-sandbox-backend/research.md:92`).

## Design Decisions

1. **Accounts and sign-in** (Q1 A): per-user email and password.
   - `users.json` holds `{id, email, role: owner|admin|user, passwordHash, sandboxToken, awakeCap, extraDomains, disabled}`.
   - The existing `account.json` becomes the owner on first start, keeping its id so existing thread bindings stay valid.
   - The owner is named by `ownerEmail` in `config.json`, and the owner check is made in code, not data.
   - Sign-in codes carry the user id, and `redeem` returns that user's `{account, sandboxes:{token}}`.
   - Sign-out rotates only that user's token.
   - Why: matches the app's one-credential model (`protocol.ts:104`) and works from a shared family PC. Tailscale identity cannot work because TLS ends at Caddy on another host (`deploy/README.md:4`).
2. **Invites:** an admin creates a user and gets a one-time invite link (random token, 7-day expiry, single use) that opens a set-password page. Admins never see or set passwords.
3. **Roles:** owner and admins can create, disable and invite users and promote users to admin. Only the owner can demote an admin. The owner cannot be demoted, disabled or deleted. Why: your requirement says admins can promote, and it does not say admins can demote.
4. **Admin page:** server-rendered `/admin` and a small JSON API under `/admin/api/*`.
   - Own session cookie (`HttpOnly`, `Secure`, `SameSite=Strict`), separate from the desktop token.
   - Mutations require a CSRF token.
   - Functions: users list, invite, role, disable, awake cap, extra domains, baseline domains, blocked-request log.
   - Why: no framework needed, matches the existing `desktop.ts` page style.
5. **Ownership checks:** `SandboxRecord` gains `owner`.
   - The record key becomes `(owner, thread)` and `serial()` keys by the same pair.
   - Every `sandboxes` and `logins` action resolves the user from the Basic credential first and filters by owner.
   - `byId` for proxying stays global, but the API only returns origins and tokens for the caller's own records.
6. **Per-user logins:** `logins/<userId>.json` sealed with the user id in the AAD. `applyLogins` and the on-wake apply use the sandbox owner's values. The existing `logins.json` migrates to the owner.
7. **Network isolation** (Q2 A): fail closed.
   - Sandboxes join one Docker network created with `--internal` and `enable_icc=false`.
   - The only exit is a forward proxy in sandbox-host listening on that network's gateway address.
   - Sandbox-to-sandbox, host, LAN and private ranges are unreachable by construction. Tools that ignore proxy variables simply cannot connect.
   - sandbox-host reaches each Core at the container's address on the network instead of `127.0.0.1:<port>` (`docker.ts:325`). The record stores the address, and the public path through Caddy and the proxy is unchanged.
8. **Egress proxy:** HTTP CONNECT and plain HTTP forward, no TLS interception.
   - The caller is identified by source address, which maps to a container and then an owner.
   - It checks the hostname against that user's policy, resolves DNS itself, refuses loopback, link-local, metadata and RFC1918 results, and connects to the resolved IP.
   - Ports are limited to 80 and 443.
   - Why: hostname and policy are known without decrypting traffic, which avoids the CA and SNI-absence problems found in research Q8.
9. **Allowlist policy** (Q3 B): a global baseline edited by admins, plus extras per user.
   - Users edit their own extras on the admin page. Admins can edit anyone's.
   - Entries are exact hosts or `*.example.com`, and deny wins over allow.
   - The baseline starts from the Claude Code required list (`api.anthropic.com`, `claude.ai`, `claude.com`, `platform.claude.com`, `sso.claude.com`, `downloads.claude.ai`, `storage.googleapis.com`, `registry.npmjs.org`, `github.com`, `api.github.com`, `raw.githubusercontent.com`) plus other harness hosts.
   - Changes apply live, with no sandbox restart.
   - Blocked requests are logged per user and shown on the admin page. I assumed this because the proxy sees every block for free. Say if you do not want it.
10. **Telling tools to use the proxy:** write `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY` and `NODE_USE_ENV_PROXY=1` into `state_dir/environment` via `writeFiles` on wake. Core strips its own environment (`sandbox-start.sh:63`), and agents read only that file (`runtime/mod.rs:1465-1476`). Enforcement is the network, so these variables only make tools cooperate.
11. **Caps** (Q5 A): `awakeCap` per user, default 2, and a global cap of `floor(memoryBudgetBytes / memoryBytes)`.
    - At a user's cap, the least recently active sandbox of that user that drains cleanly is put to sleep and the new wake proceeds.
    - If none drains cleanly, or at the global cap, wake returns 503 `sandbox_full`.
    - `mode` and `usage` report the real cap instead of the 1000 placeholders (`SH/src/contract/sandboxes.ts:21-51`).
    - Under Kata, set 2 vCPUs per sandbox (`SH/deploy/kata.md:91-93`).
12. **Skills and CLAUDE.md sync:** implement `config` in sandbox-host.
    - `upload` returns `{url}` to `/upload/<token>`, a single-use, short-TTL, size-capped (45 MiB, `S:206`) PUT with no auth header. The token binds the user.
    - The tar is stored at `users/<id>/config.tgz`.
    - `push` and every wake unpack it into that user's sandbox home.
    - Extraction runs as `cloudroom-agent`, only under the app's known roots (`S:201,205`), rejecting absolute paths, `..`, and links leaving the root.
    - The reply never uses `skipped` or `owner`, so the app's per-computer ownership claim stays out of the way.
    - Why: Core cannot receive these files (`core/src/sync/mod.rs:139-190`), and `writeFiles` is the proven path.
13. **Shared folders** (Q4 B): read-only only.
    - `config.json` gets `shares: [{name, hostPath}]`.
    - Each is bind-mounted `:ro` at `/shared/<name>` for all users, outside `/code` so Core's same-device rule is not triggered.
    - The Proxmox host exports them to the VM by virtiofs, read-only on the Proxmox side where supported, and the Docker bind adds a second read-only layer.
    - Why: with no snapshots on ext4 and mergerfs, read-only removes the deletion risk entirely.
    - The writable inbox share is not mounted.
14. **Family guide:** `SH/deploy/family-setup.md` covers Tailscale split DNS for `sbx.buecrew.com` and its wildcard to Pi-hole (10.10.10.10), invites, Mac `launchctl setenv`, Windows `setx` plus a restart, and a required "sign out then sign in" step because the saved `websiteUrl` overrides the env var.
15. **Migration:** an existing install upgrades without manual steps: `account.json` and `logins.json` become the owner's, and existing sandbox records get `owner = owner.id`.

## What We're NOT Doing

- No home LAN, NAS or inbox access for sandboxes. It may come later.
- No writable shared folders, per-user write grants, or copy-on-write layers in v1.
- No Tailscale-identity sign-in, OAuth, or public internet exposure.
- No changes to the app or Core code, so upstream merges stay clean.
- No usage or billing accounting, org or invite features beyond the existing stubs, or cross-user thread sharing.
- No TLS interception, and no non-web egress such as SSH or arbitrary TCP.
- No Proxmox API automation. The VM and the virtiofs mapping are set up by hand.
- No snapshots or deletion recovery beyond the existing daily rsync.

## Open Risks

- **Internal network under Kata:** the Core address on an `--internal` network, `enable_icc=false`, and the proxy gateway address are untested with Kata's tcfilter networking. Sources conflict on whether host netfilter sees Kata traffic (research Q8), so test first.
- **Core address on an internal network:** whether the sandbox-host process can reach containers on an internal network is expected but unverified. Port publishing is not available there (`docker.ts:325`).
- **Environment file ownership:** `state_dir/environment` may also be written by Core from the app's environment settings, which sandbox-host stubs (`SH/src/contract/stubs.ts:16-27`). Proxy variables could be overwritten.
- **Node and other tools:** only Claude Code is documented to honor proxy variables. npm, pip, git, curl and non-Claude harnesses are unverified, and they fail closed if they do not.
- **Baseline completeness:** the baseline list is incomplete for other harnesses and the image's start-up downloads (Antigravity, `update.py`). Expect a few rounds of adding hosts from the blocked log.
- **Read-only shares:** file ownership and permissions through virtiofs, Kata shared_fs behavior with extra binds (not documented in `kata.md`), and Proxmox read-only virtiofs support are all unverified. Existing sandboxes need recreating to gain a bind.
- **Capacity:** the 15.6 GB RAM and 4 core figure is not recorded in any doc. 4 concurrent Kata sandboxes at 4 GiB each plus 2 vCPUs each is tight, so the memory budget needs measuring.
- **Eviction:** auto-sleep at the user's cap can interrupt work if `/v1/drain` answers `drained:true` while an agent is mid-task. This follows the existing idle sleep behavior.
- **Upstream contract drift:** the app's `config` reply schemas may change. Tests parse replies with the app's own schemas (`S:799-802`).
- **Single owner in the app:** one saved account per app install means a shared PC needs sign-out between users.
