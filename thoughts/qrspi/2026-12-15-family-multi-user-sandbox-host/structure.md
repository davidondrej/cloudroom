# Structure Outline

Paths are relative to `gui/apps/sandbox-host/` unless they start with another top-level folder.
Test command for every phase: `cd gui/apps/sandbox-host && bun run test && bun run typecheck`.
Kata runs use `SANDBOX_HOST_TEST_DRIVER=kata` on the sandbox VM (`test/helpers.ts`).

## Approach

Make sandbox-host multi-user from the inside out.
The order is: real users and sign-in, then ownership of everything below the auth check, then the admin page and caps, then config sync.
Network isolation, egress, shares and the family guide come last.
A Kata network spike runs first, because the egress design rests on it and the sources conflict (design Open Risks).
No app or Core code changes.

## Phase 0: Kata network spike (not a vertical slice)

This phase proves the network assumptions before Phase 6 depends on them.
It is a runbook plus a throwaway script, with no product code.

**Files**: `scripts/spike-network.sh`, `docs/network-spike.md` (results)
**Checks on the sandbox VM, under both runc and Kata**:
- An `--internal`, `enable_icc=false` network is created; two containers join it.
- The host process reaches a container's Core at its network address on 9840.
- A container reaches a listener on the network's gateway address.
- A container cannot reach the other container, the LAN (10.10.10.10), the internet directly, or `169.254.169.254`.
- Environment-file test: write `HTTPS_PROXY` into `state_dir/environment` and confirm whether Core keeps or overwrites it when the app's environment settings are applied.

**Verify**: the results table in `docs/network-spike.md` has every cell filled for runc and Kata.
If any check fails under Kata, stop and revisit design decision 7 before Phase 6.

---

## Phase 1: Users and per-user sign-in

Several users exist, each signs in with email and password, and each gets their own desktop token.
The existing account becomes the owner.

**Files**: `src/users.ts` (new), `src/auth.ts`, `src/desktop.ts`, `src/server.ts`, `src/context.ts`, `src/config.ts`, `src/main.ts`, `test/helpers.ts`, `test/signin.test.ts`, `test/users.test.ts` (new)
**Key changes**:
- `type Role = "owner" | "admin" | "user"` (new).
- `User { id, email, role, passwordHash, sandboxToken, awakeCap: number | null, extraDomains: string[], disabled: boolean, createdAt }` (new).
- `class Users { load(); byId(id); byEmail(email); list(); authenticate(header?: string): User | null; signIn(email, password): Promise<User | null>; rotateToken(user); save() }` (new). It persists `users.json` via `writeJson`.
- `migrateLegacy(config, users)`: on first start, turns `account.json` plus `config.passwordHash` into the owner with the same id.
- `config.ownerEmail: string` (new, required). The owner is whoever matches it.
- `SignInCodes.issue(challenge, userId)` and `redeem(code, verifier): { userId } | null` are modified.
- `Host.account` is removed. `route()` resolves `user` once and passes it to every handler.
- `main.ts`: `add-user <email>` and `set-password <email>` CLI for bootstrap and tests.
- `test/helpers.ts`: `startHost` creates owner and member users, and `desktopCall(host, path, body, user?)` is added.

**Verify**: tests pass.
- Two users redeem and get different ids and tokens.
- A's token fails for B's id.
- Sign-out rotates only the caller's token.
- A disabled user gets `desktop_signed_out`.
- The legacy `account.json` migrates with its id unchanged.
- Manual: sign in from the Mac app as the owner, and existing threads still open.

---

## Phase 2: Ownership of sandboxes and logins

Every sandbox, wake, lookup and login is scoped to the calling user.

**Files**: `src/sandboxes.ts`, `src/contract/sandboxes.ts`, `src/lifecycle.ts`, `src/logins.ts`, `src/contract/logins.ts`, `src/proxy.ts`, tests `sandboxes`, `wake`, `logins`, `lifecycle`
**Key changes**:
- `SandboxRecord.owner: string` (new). On load, a record without an owner is assigned the owner user.
- `Sandboxes.records: Map<Key, SandboxRecord>` with `Key = \`${owner}/${thread}\``. `serial(key, fn)` uses the same key.
- `view`, `wake`, `archive`, `restore` and `remove` become `(owner: User, thread: string)`. `awakeRecords(owner?: string)` is modified.
- `class LoginStore { forUser(userId): UserLogins }` replaces `Logins`.
  - Values live in `logins/<userId>.json`, AES-GCM with AAD `${userId}:${name}`.
  - The legacy `logins.json` migrates to the owner.
- `applyLogins(record, logins: UserLogins)` applies the sandbox owner's values on wake, `init` and upload.

**Verify**: tests pass.
- A cannot view, wake, archive or remove B's thread, including when both use the same thread id.
- A's `awake` list excludes B's sandboxes.
- B's sandbox receives B's Claude token, not A's.
- Manual: two users on two Macs each wake a thread. `docker ps` shows two sandboxes, each with its own login.

---

## Phase 3: Admin page, invites and roles

Users are managed from `/admin` without the CLI.

**Files**: `src/admin/page.ts`, `src/admin/api.ts`, `src/admin/session.ts`, `src/invites.ts` (all new), `src/server.ts`, `test/admin.test.ts` (new)
**Key changes**:
- `Session { id, userId, csrf, expires }` (new). Sessions are in memory with a 12 h TTL. The cookie is `sbx_admin` with `HttpOnly; Secure; SameSite=Strict`.
- `Invite { tokenHash, userId, expires }` (new). Invites persist in `invites.json`, last 7 days and are single use.
  - `GET` and `POST /invite/<token>` set the password.
- `can(actor: User, action: AdminAction, target?: User): boolean` (new) is the single role policy. It encodes these rules:
  - Admins can promote.
  - Only the owner can demote.
  - Nobody can demote, disable or delete the owner.
- Routes:
  - `GET /admin`
  - `POST /admin/login`
  - `POST /admin/logout`
  - `/admin/api/users` (list and create)
  - `/admin/api/users/<id>` (role, disabled, awakeCap, extraDomains, new invite)
- Users can open `/admin` and see and edit only their own entry (extra domains, Phase 6) and their own password.

**Verify**: tests pass.
- There is a table test of `can()` covering every role pair.
- Direct API calls cannot demote, disable or delete the owner.
- An invite works once, and an expired invite fails.
- A request without the CSRF token is refused.
- Manual: the owner invites a user from a browser, the user sets a password on another device and signs in from the app.

---

## Phase 4: Awake caps

Per-user and global limits are enforced at wake.

**Files**: `src/capacity.ts` (new), `src/sandboxes.ts`, `src/contract/sandboxes.ts`, `src/lifecycle.ts`, `src/config.ts`, `src/admin/*`, `test/capacity.test.ts` (new)
**Key changes**:
- `config.memoryBudgetBytes: number` (new) and `config.defaultAwakeCap: number` (default 2).
- `class Capacity { admit(user: User, waking: SandboxRecord): Promise<void> }` (new).
  - At the user's cap, it tries `Lifecycle.sleep(lru, force=false)` on the user's other awake sandboxes, least recently active first.
  - If no sandbox drains, or the global cap is reached, it throws `HttpError(503, …, "sandbox_full")`.
- `mode` and `usage` report the real caps.
- The admin page shows each user's awake count and their cap.

**Verify**: tests pass with `FakeDriver`.
- A third wake by a user with cap 2 sleeps that user's oldest sandbox.
- A busy oldest sandbox (`drained:false`) leads to `sandbox_full`.
- The global cap blocks a user who is under their own cap.
- Manual: the app shows its waiting state on `sandbox_full` and recovers when a slot frees.

---

## Phase 5: Skills and CLAUDE.md sync

The app's `config` upload and push work, and each user's files reach only their own sandboxes.

**Files**: `src/config-sync.ts` (new), `src/contract/config.ts` (new), `src/server.ts`, `src/sandboxes.ts`, `test/config-sync.test.ts` (new)
**Key changes**:
- `handleConfig(host, user, body)` (new).
  - `upload` returns `{ url }`.
  - `push` returns `{ ok: true }` and applies to the user's awake sandboxes.
- `UploadTokens.issue(userId): string` (new). Tokens are single use, last 10 minutes and are bound to the user.
- `PUT /upload/<token>` is unauthenticated, accepts at most 45 MiB of `application/gzip`, and stores `users/<id>/config.tgz`.
- `readConfigTar(gz: Buffer): SandboxFile[]` (new).
  - It parses ustar on the host.
  - Only regular files and directories under `SKILL_ROOTS` and `INSTRUCTION_FILES` are kept.
  - Absolute paths, `..` and links are rejected.
- `applyConfig(record, files)` uses `driver.writeFiles` with owner `cloudroom-agent`. It runs on push and on every wake after logins.

**Verify**: tests pass.
- Replies parse with the app's `configUploadReplySchema` (`S:799-802`).
- A tar with `../x` or a symlink is rejected.
- User A's skills never appear in B's sandbox.
- A sleeping sandbox gets the files on its next wake.
- Manual: from the Mac app, a skill and `~/.claude/CLAUDE.md` show up in `/home/cloudroom-agent` of a new thread. The upload no longer 404s in the app log.

---

## Phase 6: Network isolation and egress allowlist

Sandboxes have no route out except the allowlist proxy. This phase depends on the Phase 0 results.

**Files**: `src/egress/proxy.ts`, `src/egress/policy.ts`, `src/egress/blocked.ts` (all new), `src/driver/index.ts`, `src/driver/docker.ts`, `src/sandboxes.ts`, `src/lifecycle.ts`, `src/proxy.ts`, `src/logins.ts`, `src/config.ts`, `src/admin/*`, `test/egress.test.ts` (new), `test/driver.test.ts`
**Key changes**:
- `Driver.ensureNetwork(name: string): Promise<{ gateway: string; subnet: string }>` (new). It creates the network with `Internal: true` and `enable_icc=false`.
- `CreateOpts.network?: string` (new). `Driver.start(name): Promise<Endpoint>` with `Endpoint { host: string; port: number }` (modified: was the loopback port).
- `SandboxRecord.address?: string` (new). `coreUrl(record): string` replaces the `127.0.0.1:${port}` literals in `lifecycle.ts`, `sandboxes.ts`, `proxy.ts` and `logins.ts`.
- `class EgressProxy { listen(gateway, port); owner(sourceIp): User | null }` (new). It handles CONNECT and plain HTTP forward, allows ports 80 and 443 only, resolves DNS itself, refuses private, loopback, link-local and metadata IPs, and dials the resolved IP.
- `Policy { baseline: string[] }` in `policy.json` (new). `allowed(user, host): boolean` supports exact hosts and `*.suffix`.
- `BlockLog` (new) is a per-user ring buffer shown on the admin page.
- `writeProxyEnv(record)` writes `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY` and `NODE_USE_ENV_PROXY=1` to `state_dir/environment` on wake. The file location follows the Phase 0 finding.
- Admin page: admins edit the baseline, and users edit their own extras.

**Verify**: tests pass.
- Unit tests cover `allowed()`, private-IP refusal and DNS-rebinding refusal.
- A runc integration test from inside a sandbox: the baseline host works, an unlisted host gets 403, a direct `curl --noproxy '*'` fails, and the other sandbox's IP and 10.10.10.10 time out.
- Manual on Kata: the same checks, plus a Claude Code turn that completes, and an added extra domain works without a restart.

---

## Phase 7: Read-only shared folders

Host folders appear read-only at `/shared/<name>`.

**Files**: `src/config.ts`, `src/driver/docker.ts`, `src/driver/index.ts`, `src/sandboxes.ts`, `deploy/shares.md` (new), `test/driver.test.ts`
**Key changes**:
- `config.shares: { name: string; hostPath: string }[]` (new). Names must match `^[a-z0-9-]{1,32}$`, and the host path must exist at startup.
- `CreateOpts.binds?: string[]` becomes `HostConfig.Binds` with `:ro`.
- The `docs` explain the Proxmox virtiofs mapping to the VM, read-only, and recreating existing sandboxes so they gain the bind.

**Verify**: tests pass. The driver test checks that `Binds` are `:ro`.
- Manual on Kata: as `cloudroom-agent`, `ls` works, while `touch`, `rm` and `echo >` fail. Core keeps running, so the storage policy is not tripped.

---

## Phase 8: Family setup guide and acceptance

The family can onboard from a single document.

**Files**: `deploy/family-setup.md` (new), `deploy/README.md` (link)
**Content**:
- Tailscale split DNS for `sbx.buecrew.com` and `*.sbx.buecrew.com` to Pi-hole 10.10.10.10.
- Accepting an invite.
- Mac `launchctl setenv`.
- Windows `setx CLOUDROOM_WEBSITE_URL` plus a full app restart.
- Sign out and sign in again to replace the saved `websiteUrl`.
- How to request a domain, by reading the blocked log.

**Verify**: manual acceptance with two real users at once, one on a Mac and one on Windows, both over Tailscale.
- Each user signs in and runs a thread.
- Each user's skills and logins are their own.
- Neither user can reach the LAN.

## Testing Checkpoints

- **After P0:** the Kata network behavior is known and recorded, and any design change is decided.
- **After P1:** multiple users can sign in. Behavior is otherwise unchanged, and the owner's existing data and threads still work.
- **After P2:** users are fully separated at the API and login level. This is safe to hand to family on the existing network.
- **After P3:** users can be onboarded without SSH.
- **After P4:** resource use is bounded, and `sandbox_full` is exercised.
- **After P5:** skills and CLAUDE.md sync works, and the 404 is gone.
- **After P6:** sandboxes are isolated from each other, the LAN and the open internet, with a live allowlist.
- **After P7:** read-only shares work.
- **After P8:** the guide is checked by real family use.
