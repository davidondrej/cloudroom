# Validation Report

**Date:** 2026-12-16
**Status:** pass-with-warnings

The functional gap (sandboxes could reach the host) and the high-severity deadlock were fixed and re-checked, see the two "Re-check" sections below.
All findings the user chose to fix are fixed. The rest are listed under Warnings.
All of `plan.md` is checked off except three boxes the user chose to skip.
Those three are noted in the plan.

## Functional Validation

Checked against "Desired End State" in `design.md`.

- [x] **Accounts:** the owner is fixed by `config.email` and cannot be demoted, disabled or deleted.
  Admins create, invite and promote. `/admin` manages it all.
  Covered by `users.test.ts` and `admin.test.ts`, and confirmed by hand on the VM.
- [x] **Isolation:** sandboxes cannot reach each other, the host, the home LAN or private ranges (the host gap is fixed, see "Re-check").
  - Met for other sandboxes, the LAN, `10.10.10.10` and the metadata address (driver test under runc and Kata, plus the user's check).
  - **Not met for the host.**
    From a sandbox on `sandbox-net`, `curl http://172.30.0.1:8790/health` returns 200.
    The service listens on `0.0.0.0:8790`, and the network gateway is the VM itself.
    Other host ports that listen on `0.0.0.0` are reachable the same way. Port 22 did not answer in my test.
  - The agent keeps `NET_RAW` (`CapEff` includes it), so it can spoof another sandbox's address to the egress proxy.
- [x] **Ownership:** every API call, proxy request and sandbox record is scoped to the caller (`ownership.test.ts`).
- [x] **Caps:** per-user cap, global cap from `memoryBudgetBytes`, `sandbox_full` reaches the app as a wait.
  The user confirmed the per-user cap on the VM.
  Edge cases are listed under Code Quality.
- [x] **Sync:** skills and CLAUDE.md reach each user's sandboxes (awake and sleeping), and the 404 is gone.
  Verified on the VM under Kata, and the user confirmed "all skills sync".
- [x] **Shared folders:** `/shared/<name>` is read-only.
  Tested under runc and Kata, and confirmed on the VM with a real virtiofs mount.
- [x] **Guide:** `deploy/family-setup.md` exists, with `README.md` linking it.
  The user reports the two-person Mac and Windows test passed.
- [x] **Original task** (`task.md`): up to 6 users, roles, per-user sign-in and ownership, awake caps, allowlisted egress per user, read-only shared folders, skills sync, setup guide.
  The "per-user write grants" part of the task was deliberately left out (design: read-only only).

Design points that differ from the text of `design.md`, all recorded in `plan.md`:
- No `/admin/api/*` JSON API. Forms only, because the page's CSP allows no scripts.
- No `ownerEmail` field. The existing `config.email` is the owner.
- Design decision 8 says deny wins over allow. There is no deny list, so the rule has nothing to apply to.
- Design decision 11 says 2 vCPUs under Kata. That is documented in `deploy/kata.md`, and the code does not set it.

Scope creep check: clean.
`git diff --stat 026c7922 HEAD -- gui/apps/server gui/apps/app gui/apps/desktop core` is empty.
Everything changed is under `gui/apps/sandbox-host/`, and the plan's phases cover it.

## Pattern Compliance

Conventions followed:
- State goes through `writeJson`/`readJson` (`state.ts`), with `{version: 1}` stored shapes and a serialized `saving` promise, in `users.ts`, `invites.ts`, `egress/policy.ts`, `logins.ts`.
- Request errors are `HttpError(status, message, code)`, including the existing `sandbox_full` and `not_supported` codes.
- Logging uses `JSON.stringify({snake_case: ...})` lines, and tokens are never logged.
- `handleConfig(host, user, input)` has the same shape as `handleLogins`.
- Admin pages reuse `html.ts` `sendPage` and `escape`, the wrong-password delay, and constant-time compares.
- Tests use `startHost`, `desktopCall` and `FakeDriver`, with an `afterEach` cleanup list and a `//` summary line.
- New driver methods are in the interface, in `DockerDriver` and in `FakeDriver`. `driver.start` has one caller.
- The new `/api/desktop/config` route is dispatched like `logins` and `sandboxes`. `/upload/<token>` is redacted in logs like `/invite/`.

Deviations found:
- `config-sync.ts:54`: writes `config.tgz` with `writeFile(..., {mode: 0o600})`, not tmp plus rename. Existing pattern: `state.ts:6` `writeJson`.
- `users.ts:56,79`: sync `statSync` and `readFileSync`. Other stores use async I/O only.
- `users.ts:243`: a plain `Error("unknown user")`. Existing request faults use `HttpError`.
- `egress/proxy.ts`: refusals go to `BlockLog`, with plain-text 403 bodies, not JSON log lines or `sendJson`.
- `admin/routes.ts:105-115`: renders `HttpError` as HTML with no `code`. `server.ts:260-271` returns `{error, code}` JSON.
- `admin/policy.ts` and `core-origin.ts`: no `//` file header.
- `server.ts:224`: `sandboxes.admit` is assigned after construction. `Sandboxes` options carry the other hooks.
- `server.ts:313`: `void egress?.close()` is not awaited. The HTTP server close is.
- Three places build the Core address: `coreOrigin`, an inline `?? "127.0.0.1"` in `proxy.ts:134,140,176`, and `endpoint.address === "127.0.0.1"` in `sandboxes.ts:438`.
- `config-tar.ts:6` and `contract/config.ts:15` cite app source lines in comments.
- Tests define their own `user()` and `stored()` helpers in `users.test.ts`, `admin.test.ts` and `egress.test.ts`.

The pattern agents had no shell, so base-version line numbers were not compared with `git show`.

## Code Quality

Issues found: 14 (0 critical, 1 high, 13 medium).
Each reviewer reproduced or traced its findings.
I re-checked items 2, 3 and 4 below myself: the gateway answers on 8790, the tar prefix check reads bytes 345-500 whenever bytes 257-263 start with `ustar`, and `changePassword` does not call `rotateToken`.

### Critical (blocks commit)
- None.

### High (should fix)
- `capacity.ts:67`, `sandboxes.ts:403`: **deadlock between `serial()` and admission.**
  `admit` runs while a wake holds `serial(key)`, and `take()` waits on `serial(otherKey)` to evict.
  With cap 2, if t1 is marked awake but its Core is dead, waking t1 and t3 together makes each wait on the other.
  Admission is one global queue, so every later wake for every user hangs until the service restarts.
  Reproduced with `FakeDriver`.
  Fix: evict outside the admission queue, or skip or time out on a candidate whose serial chain is busy.

### Medium (consider fixing)
- Security, `deploy/README.md:46,106` with `server.ts:302`: **sandboxes reach the host's services directly** (confirmed above).
  An agent can call port 8790 over plain HTTP, skipping Caddy and the egress proxy, and try `/admin/login` or `/desktop`.
  It can also use the sandbox-subdomain path (`Host: <id>.<sandboxDomain>`) to reach other users' sandboxes, guarded only by their bearer token.
  With `ufw` default-deny the egress port would be blocked instead, which breaks all egress.
  Fix: bind 8790 to the LAN or tailnet address, and drop inbound traffic from `network.subnet` except to `egressPort`.
- Security, `egress/proxy.ts:243-246` and `docker.ts` create: **a sandbox can pose as another sandbox to the proxy.**
  The proxy identifies callers by source IP, and the agent has sudo and `NET_RAW`, so it can spoof ARP and use another user's allowlist.
  Not exercised end to end.
  Fix: `CapDrop: ["NET_RAW"]`, or pin MAC and IP per sandbox.
- Security, `config-tar.ts:103-106`: **the path check can be bypassed.**
  The prefix field is used whenever bytes 257-263 start with `ustar`, which also matches the GNU variant where GNU tar ignores it.
  An entry named `pwned1` with prefix `.claude/skills` passes as `.claude/skills/pwned1` but extracts to `./pwned1`.
  Any path inside the agent's home can be written. The `..` and leading `/` checks still hold.
  Limited today because the agent already has sudo in its own sandbox.
  Fix: use the prefix only for the exact POSIX marker `ustar\0` with version `00`, and reject the GNU marker.
- Security, `admin/policy.ts:520`, `admin/routes.ts:336-354`, `egress/proxy.ts:276-279`: **tailnet access comes with any allowed site.**
  A user's own list may resolve into `100.64.0.0/10`, and the "Allow" button adds a site to that list.
  A prompt-injected agent can request `evil.example`, and one click on Allow lets it resolve into the owner's tailnet.
  The blocked list also has no entry for the home's global IPv6 prefix.
  This matches design decision 11 as written. Flagged because of the click path.
  Fix: a separate staff-only list for tailnet hosts, never granted by "Allow".
- Security, `admin/routes.ts:380-386`: **a password change does not end the app's access.**
  `changePassword` ends web sessions but does not rotate `sandboxToken` (confirmed).
  Fix: call `users.rotateToken(actor)`.
- `capacity.ts:64-69`, `lifecycle.ts:88-110`: **eviction can bring a removed record back.**
  `take()` picks its candidate before it waits for the serial turn, and `lifecycle.sleep` never checks state.
  After a remove or archive in between, the record is saved as `asleep` again.
  Reproduced: a removed thread's file is rewritten and returns after a restart.
  Fix: sleep only if the record is still present and `awake`, inside the serial callback.
- `sandboxes.ts:475-493`: **a failed wake leaves its container running and uncounted.**
  The record becomes `failed`, which neither cap counts, and the sweeper never stops it.
  Repeated failures can go past `memoryBudgetBytes`.
  Fix: best-effort `driver.stop` in the catch.
- `capacity.ts:51-58`: **the global cap is checked before the user's own eviction.**
  On a 3-slot host with the owner at 1 and the member at 2 (cap 2), the member's third wake gets `sandbox_full`, though evicting their own oldest would make room.
  Fix: evict first when the user is at their cap, then check the global count.
- `docker.ts:513-540`: **`joinOnly` can leave a container on no network.**
  It disconnects the others before it connects the target. If the connect fails, the container has none, is marked legacy, and stays broken.
  Fix: connect first, then disconnect.
- `sandboxes.ts:197`: **unhandled rejection at startup.**
  `void store.forUser(owner).then(applyLogins)` has no catch, and `main.ts` has no `unhandledRejection` handler.
  A corrupt `logins/<id>.json` exits the service on every start.
  Fix: add `.catch(log)`.
- `admin/policy.ts:537`: admins can set the owner's awake cap to 0 and edit the owner's domains, which disables the owner's sandboxes.
  Fix: limit those two actions on the owner to the owner.
- `config-tar.ts:404`, `contract/config.ts`: unlimited upload links, and each upload buffers up to 45 MiB and gunzips up to 200 MiB synchronously.
  Parallel uploads can exhaust memory.
  Fix: one pending link per user and a cap on concurrent uploads.
- `auth.ts:36`: synchronous scrypt with no rate limit, so parallel logins stall the whole service, including the egress proxy.
  Fix: async scrypt plus a per-IP limit.
- `routes.ts:399-418`: an invite can be redeemed twice in a race (find, update, delete).
  Fix: delete the invite before setting the password.

Lower confidence, not counted above:
- With an `http` `publicOrigin` the sweeper never runs, so a dead container stays `awake` and holds a slot.
- An eviction holds the global admission queue for up to the 12 s drain plus a 10 s stop.
- `Users.update` overwrites a whole user, so a CLI `set-password` during an admin edit can be lost. The window is small.

## Summary

### Must Fix Before Commit
- ~~**Functional:** sandboxes reach the host's services directly.~~ Fixed, see "Re-check".
- ~~**High:** the `serial()` and admission deadlock.~~ Fixed in `f2dee3df`.

### Warnings (Human Decision Needed)
- The other 13 medium issues above, especially the `NET_RAW` spoofing, the tar prefix bypass, the missing token rotation on password change, and the "Allow" button opening tailnet access.
- Design differences already recorded in the plan: no admin JSON API, no `ownerEmail` field, no deny list, vCPUs set by docs only.
- Pattern deviations listed under Pattern Compliance.
- Three plan boxes skipped by the user: the full Kata suite (Phases 6 and 7), and the other-sandbox-IP check.

## Re-check: sandboxes reaching the host (2026-12-16)

Fixed in `731bc25f` (the main listener drops connections from `network.subnet`) and `53166bb6` (`deploy/sandbox-guard.nft` and `.service`).
`ufw` was installed but not enabled on the VM, so there was no host firewall. The guard is its own nftables table.
Checked from inside sandbox `room-401d...` on the VM with the guard active:
- `172.30.0.1:8790` and `:9840`: no answer. `:22`: timed out.
- `api.github.com` through the proxy: 200. `example.com` (not allowed): 403.
- The VM reaching Core at the sandbox's address on 9840: 401, so Core answered.

Open from this report: the deadlock (high) and the 13 medium items. The `NET_RAW` spoofing item is not addressed by the guard, because the guard filters by source address.

## Re-check: findings fixed (2026-12-16)

Fixed in `f2dee3df`, each with a test that failed before the fix:
- **Deadlock** (high): eviction inside the admission queue now skips a sandbox that has work queued (`Sandboxes.serialIfIdle`) instead of waiting on it.
  A busy candidate is skipped, so a wake that is waiting for admission can no longer be waited on by an eviction.
- **Ghost record:** eviction sleeps a sandbox only if its record is still present and awake. A removed or archived one already gave its slot back.
- **Failed wake:** the container is stopped, best effort, so a `failed` record no longer keeps a running sandbox that no cap counts.
- **Cap order:** the host-full check counts the sleeps the user's own cap will cause, so a user at their cap is not refused when evicting their own sandbox would make room.
  A user under their cap still gets `sandbox_full` when the host is full of other people's sandboxes, and nothing of theirs is put to sleep.
- **Startup rejection:** applying the stored logins to running sandboxes at start now logs a failure instead of crashing the service.
- **Password change** now also rotates the app token. Changing a password signs the app out.
- **`NET_RAW`** is dropped from new sandboxes (`CapDrop`).
  A driver test on the VM, under runc and Kata, checks the bounding set for the agent and for root.
  Existing sandboxes keep their capabilities until removed and made again.

Checks: typecheck, 214 tests passed (13 skipped), build, `oxfmt --check` and `pnpm lint` pass.
On the VM, `driver.test.ts` passed 25 of 25 under runc and Kata.

## Re-check: remaining findings fixed (2026-12-16)

Fixed in `ff7ca690`, each with a test:
- **Tar prefix bypass:** the prefix field is used only for POSIX ustar (`ustar\0` and version `00`). A GNU entry is judged by its bare name, which is what GNU tar extracts.
- **Tailnet access:** a site resolves to a tailnet address only if staff put it on the user's new `tailnetDomains` list.
  A user's own list and the Allow button never open it. Existing `.ts.net` sites in a user's own list move to the new list at first start.
  The admin page has a staff-only "Tailnet sites" box, and `family-setup.md` and `README.md` explain it.
- **Owner edits:** only the owner changes the owner's awake cap and sites.
- **Sign-in:** password hashing runs on the thread pool, and after five wrong passwords for one email the next try waits 5 s, doubling to 60 s, until a right one clears it.
  The sign-in pages show the wait.
- **Uploads:** a user holds at most three upload links, two uploads unpack at once, and a slow sender loses its turn after two minutes.
  `config.tgz` is written by temp file and rename.
- **Invite race:** the lookup and the delete are one step, and the password is set only after the invite is taken.
- **`joinOnly`:** it connects to the new network first, and undoes the connect if it cannot leave the old one.
  A real Docker daemon accepts a connect to a missing network for a stopped container and fails only at start, so this is tested with a stubbed API (`docker-join.test.ts`), not with a real failure.

Checks: typecheck, 228 tests passed (13 skipped), build, `oxfmt --check` and `pnpm lint` pass.
On the VM, `driver.test.ts` passed under runc and Kata, including the real move from the default bridge onto `sandbox-net`.

## Warnings still open
- With an `http` `publicOrigin` the sweeper never runs.
  This is deliberate: activity is seen only through the proxy, so the sweeper would put active sandboxes to sleep. Deployments use `https`.
- The egress block list has no entry for the home's global IPv6 prefix. The prefix is not known to the code.
- Pattern deviations listed under Pattern Compliance, except the `config.tgz` write.
- Three plan boxes skipped by the user: the full Kata suite (Phases 6 and 7), and the other-sandbox-IP check.
