# Implementation Plan

## Overview

Turn `gui/apps/sandbox-host` from a one-account host into a family host.
Up to 6 users each get their own sign-in, sandboxes, logins, skills and awake caps.
An admin page manages users.
Sandboxes get no route out except a hostname-allowlist egress proxy, and they see read-only shared folders.
A family setup guide closes the work.
No app (`gui/apps/server`, `gui/apps/app`, `gui/apps/desktop`) or Core (`core/`) code changes.

## Conventions for every phase

- Paths are relative to `gui/apps/sandbox-host/` unless they start with `gui/`, `core/` or `thoughts/`.
- Commands run from `gui/` on the Proxmox test VM (Docker and Kata available), on a clone of this repo after `pnpm install`:
  - `pnpm --filter @cloudroom/sandbox-host typecheck`
  - `pnpm --filter @cloudroom/sandbox-host test`
  - `pnpm --filter @cloudroom/sandbox-host build`
  - `pnpm exec oxfmt apps/sandbox-host --check` (the repo-wide `pnpm format:check` fails on unrelated files; see the prior plan, `thoughts/qrspi/2026-12-06-docker-sandbox-backend/plan.md:249`)
  - `pnpm lint`
- Kata runs: `SANDBOX_HOST_TEST_DRIVER=kata pnpm --filter @cloudroom/sandbox-host test` (`test/helpers.ts:20-21`).
- Keep the existing style:
  - JSON logs, never bodies or tokens.
  - `HttpError(status, message, code?)` (`src/http.ts:4-12`).
  - Atomic 0600 writes via `writeJson` (`src/state.ts:6-11`).
  - One comment line above anything non-obvious.
- Never use the em dash in code, comments or docs.
- Every phase ends with a commit on the feature branch.
  End the commit message with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Decisions fixed while planning

These resolve details the design left open.
They follow from reading the code.

1. **The owner is the user whose email equals `config.email`.**
   The existing field already means "the owner's email" (`src/config.ts:12-13`), so no `ownerEmail` field is added.
   On load, that user is forced to role `owner`, and any other `owner` in `users.json` is downgraded to `admin` with a log line.
2. **`config.passwordHash` is read once, for migration only.**
   Afterwards `set-password <email>` writes to `users.json`.
3. **Only the owner gets the single-VM `connection` at redeem.**
   Other users get only `sandboxes: {token}`, which the app's `handoffSchema` accepts (`gui/apps/server/src/services/cloudroom/account.ts:19-23`).
   Family use needs `mode: "sandboxes"`; in `vm` mode a non-owner's wake gets the existing 503 "Sandboxes are off".
4. **`VM_TOKEN_PATHS` (`onboarding`, `previews`) still accept the VM token.**
   Those stubs need no user (`src/contract/stubs.ts:11,52-56,103`).
5. **Core never writes `state_dir/environment`.**
   It only reads it (`core/src/runtime/mod.rs:1468`; a grep finds no writer in `core/src`).
   On this host nothing else writes it either, because the app's environment settings go to the `environment` stub (`src/contract/stubs.ts:16-27`).
   So sandbox-host owns that file, and the Phase 0 check for an overwriting writer is dropped.
   Its directory is `CLOUDROOM_STATE_DIR` from the image's `image.env` (`/var/lib/cloudroom/history`, `docs/image.md:43`), falling back to the `coreEnv` default `/var/lib/cloudroom/state` (`src/sandboxes.ts:72`).
6. **The admin page uses HTML forms only.**
   There is no `/admin/api/*` JSON API: the page's CSP allows no scripts, matching `src/desktop.ts:40-41`.
   Structure listed a JSON API; forms do the same job with less surface.
7. **Config sync writes one tarball into the sandbox and extracts it there.**
   It does not call `writeFiles` once per file: that costs 3+ execs per file (`src/driver/docker.ts:522-554`), and skills can hold hundreds of files.
   The host validates every tar entry first.
   Extraction runs as `cloudroom-agent`.
8. **Existing sandboxes move to the isolated network on their next wake.**
   The move is Docker network disconnect then connect while stopped.
   If Phase 0 shows that fails under Kata, they stay on the default bridge, marked `legacy` and shown as "unrestricted" on the admin page, and only the owner's pre-existing threads are affected.
9. **Deleting a user removes their sandboxes (containers and disks), logins, config tar and record.**
   Only the owner can delete admins; admins can delete users.
10. **The egress proxy refuses IP literals.**
    The allowlist holds hostnames only.
11. **Tailnet addresses are allowed only for a host on that user's own allowlist (decided 2026-12-16).**
    `100.64.0.0/10` stays refused for every host except one the user's `extraDomains` names exactly or by wildcard.
    The baseline list never opens it.
    The sandbox needs a name server that knows the tailnet name: Phase 6 resolves on the host, which already does.
    The other refused ranges stay refused with no exception.

---

## Phase 0: Kata network spike

This phase proves the Phase 6 network assumptions on the sandbox VM under runc and Kata before any product code depends on them.

### Changes

#### 1. Spike script
**File**: `scripts/spike-network.sh`
**Action**: create

```bash
#!/usr/bin/env bash
# Phase 0: checks the isolated-network assumptions under one runtime. Usage: spike-network.sh runc|kata
set -euo pipefail
runtime=${1:?runc or kata}
net=sbx-spike; subnet=172.31.250.0/24
image=$(jq -r .image /var/lib/sandbox-host/config.json)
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
```

#### 2. Results document
**File**: `docs/network-spike.md`
**Action**: create
It holds a table with one row per check (gateway listener, other sandbox, LAN, internet, metadata, host to container, legacy move) and one column each for runc and Kata.
Add the date, Docker version (`docker version -f '{{.Server.Version}}'`) and Kata version.
Add one sentence on the decision taken: proceed with Phase 6 as planned, or the fallback in decision 8.

### Verification
#### Automated
- [x] `bash -n scripts/spike-network.sh` passes

#### Manual
- [x] `sudo scripts/spike-network.sh runc` on the sandbox VM prints the wanted value on every line
- [x] `sudo scripts/spike-network.sh kata` prints the wanted value on every line
- [x] `docs/network-spike.md` has every cell filled
- [x] If any Kata row differs from "want", stop and bring the result to the user before Phase 6 (Phases 1 to 5 can proceed)

---

## Phase 1: Users and per-user sign-in

Several users exist, each signs in with email and password, and each has their own desktop token.
The existing account becomes the owner with the same id.

### Changes

#### 1. User store
**File**: `src/users.ts`
**Action**: create

```ts
export type Role = "owner" | "admin" | "user";
export type User = {
  id: string; // uuid; the owner keeps the id from account.json
  email: string; // lowercased
  role: Role;
  passwordHash: string; // "" until the invite is accepted
  sandboxToken: string; // 64 hex, the app's desktop token
  awakeCap: number | null; // null: config.defaultAwakeCap (Phase 4)
  extraDomains: string[]; // Phase 6
  disabled: boolean;
  createdAt: number;
};
type Stored = { version: 1; users: User[] };

export class Users {
  constructor(private readonly config: Config) {}
  async load(): Promise<void>; // reads users.json, runs migrateLegacy when missing, enforces the owner rule
  list(): User[];
  byId(id: string): User | undefined;
  byEmail(email: string): User | undefined; // case-insensitive
  owner(): User;
  /** Basic base64(id:token) for an enabled user, digests compared in constant time. */
  authenticate(header: string | undefined): User | null;
  /** Null for an unknown, disabled or password-less user, or a wrong password. */
  checkPassword(email: string, password: string): User | null;
  async create(email: string, role: Exclude<Role, "owner">): Promise<User>;
  async update(user: User): Promise<void>; // saves; saves are chained like Logins.save (src/logins.ts:126-136)
  async remove(user: User): Promise<void>;
  async rotateToken(user: User): Promise<void>;
}
```

- Atomic writes go to `${dataDir}/users.json` via `writeJson`.
- `authenticate` reuses the digest compare from `src/auth.ts:44-57`.
  Split `"id:token"` at the first `:`, look up `byId`, and refuse a disabled user.
- `checkPassword` calls `checkPassword` from `src/auth.ts:67-72`.
  When the user is missing, still run one scrypt against a fixed dummy hash, so timing does not reveal which emails exist.
- `migrateLegacy`: when `users.json` is missing, it reads `account.json` (`src/auth.ts:15,19-27`).
  The owner is `{id: saved.id ?? randomUUID(), email: config.email, role: "owner", passwordHash: config.passwordHash, sandboxToken: saved.sandboxToken ?? newToken(), awakeCap: null, extraDomains: [], disabled: false}`.
  It writes `users.json`, then renames `account.json` to `account.json.migrated`.
- Owner rule on every load: the user with `email === config.email.toLowerCase()` gets `role = "owner"` and `disabled = false`.
  Any other `owner` becomes `admin`, logged as `{owner_downgraded: id}`.
  If no user matches `config.email`, create the owner as in migration with an empty password, and log `{owner_created: true}`.
- Email check: `/^[^\s@]+@[^\s@]+$/`, at most 254 characters, stored lowercased, unique.
- At most 6 users, from `config.maxUsers` (default 6).
  `create` throws `HttpError(409, "The host already has its most users.")` past it.

#### 2. Auth helpers
**File**: `src/auth.ts`
**Action**: modify
- Remove `Account`, `loadAccount`, `rotateToken` and `authorized`.
  Their logic moves into `Users`.
- Keep `hashPassword` and `checkPassword`.
- Export `newToken = () => randomBytes(32).toString("hex")`.
- `SignInCodes` binds a user:

```ts
private readonly pending = new Map<string, { challenge: string; userId: string; expires: number }>();
issue(challenge: string, userId: string): string;
/** Deletes the code before checking it, so a code works once. */
redeem(code: string, verifier: string): { userId: string } | null;
```

#### 3. Config
**File**: `src/config.ts`
**Action**: modify
- Add `maxUsers: number` with `DEFAULTS.maxUsers = 6`, validated as an integer from 1 to 50.
- Change the doc comment on `email` to "The owner's email: that user is always the owner."
- Change the doc comment on `passwordHash` to "Read once, when users.json is first made."

#### 4. Host context
**File**: `src/context.ts`
**Action**: modify
Replace `account: Account` with `users: Users`.
Update the doc comment.

#### 5. Sign-in page and redeem
**File**: `src/desktop.ts`
**Action**: modify
- The form gets `<input type="email" name="email" autocomplete="username" required>` above the password field.
  Drop the `<p>${email}</p>` line.
- POST: `const user = host.users.checkPassword(fields.get("email") ?? "", fields.get("password") ?? "")`.
  On null, sleep `WRONG_PASSWORD_DELAY_MS` and re-render with "Wrong email or password."
  Keep the typed email in the field.
- On success: `host.codes.issue(signIn.challenge, user.id)`.
- `redeem` changes:

```ts
const redeemed = host.codes.redeem(code, verifier);
const user = redeemed && host.users.byId(redeemed.userId);
if (!user || user.disabled) throw new HttpError(401, "Sign-in expired or was already used.");
const vm = user.role === "owner" ? host.config.vm : undefined;
return {
  account: { id: user.id, email: user.email },
  ...(vm ? { connection: { url: vm.url, token: vm.token, ...(vm.gateToken ? { gateToken: vm.gateToken } : {}) } } : {}),
  sandboxes: { token: user.sandboxToken },
};
```

- `signOut(host, user)` calls `host.users.rotateToken(user)`.

#### 6. Routing
**File**: `src/server.ts`
**Action**: modify
- Replace lines 80-85:

```ts
const user = host.users.authenticate(request.headers.authorization);
const vmCaller =
  !user && VM_TOKEN_PATHS.has(path) && host.config.vm &&
  vmTokenMatches(request.headers.authorization, host.users.owner().id, host.config.vm.token);
if (!user && !vmCaller) throw new HttpError(401, "Signed out", "desktop_signed_out");
```

  `vmTokenMatches` is the old `authorized` digest compare for one `(id, token)`, kept in `src/auth.ts`.
- Pass `user` to `signOut`, `handleSandboxes` and `handleLogins`.
  When `user` is null, only stubs may run; any other path is refused with the 401 above.
- Add `user` to the `Log` type as `user?: string` (the id only).
- In `startServer`: `const users = new Users(config); await users.load();`, and put `users` in `Host`.
- Change the header comment from "for one user" to "for the family's users".

#### 7. CLI
**File**: `src/main.ts`
**Action**: modify
- `set-password <email>` reads one line from stdin (at least 8 characters), sets that user's `passwordHash`, and saves.
  An unknown email exits 1 with a JSON error.
- `add-user <email> [admin|user]` creates the user with an empty password and prints `{user: id}`.
  Phase 3 adds invite links.
- Startup warning: when `users.owner().passwordHash` is empty, print "No owner password set: run set-password <email>."

#### 8. Test helpers
**File**: `test/helpers.ts`
**Action**: modify
- `TestHost.account` becomes `owner: User`, and `member: User` is added.
- `startHost` loads the host, sets the owner password to `passwordHash`, and creates `member@example.invalid` with role `user` and the same password hash, through `running.host.users`.
- `desktopCall(host, path, body, user = host.owner, token = user.sandboxToken)`.
- Update every existing test that uses `host.account` to use `host.owner`, with the same assertions.

#### 9. Tests
**File**: `test/users.test.ts`
**Action**: create
- `migrateLegacy`: a data dir with `account.json` and `config.passwordHash` gives an owner with the same id and token.
  `account.json.migrated` exists afterwards.
- The owner rule: a `users.json` with two owners and `config.email` matching the second leaves exactly one owner, the second.
- `authenticate`: correct `id:token` works, a wrong token or another user's token fails, and a disabled user fails.
- `checkPassword`: right, wrong, unknown email, and an empty `passwordHash` all behave as expected.
- Creating past `maxUsers` throws 409.

**File**: `test/signin.test.ts`
**Action**: modify
- The form POST now includes `email`.
- Two users redeem and get different `account.id` and `sandboxes.token` values.
- Only the owner's redeem has `connection` when `vm` is set.
- `sign-out` by the member rotates only the member's token: the owner's calls still work.
- A disabled user's redeem gets 401, and their desktop calls get `desktop_signed_out`.

### Verification
#### Automated
- [x] `pnpm --filter @cloudroom/sandbox-host typecheck` passes
- [x] `pnpm --filter @cloudroom/sandbox-host test` passes, including `users.test.ts` and `signin.test.ts`
- [x] `pnpm --filter @cloudroom/sandbox-host build` passes
- [x] `pnpm exec oxfmt apps/sandbox-host --check` and `pnpm lint` pass

#### Manual
- [x] Deploy to the VM with the existing data dir. `users.json` appears, and the owner id equals the old `account.json` id.
- [x] Sign in from the Mac app with email and password; existing Cloud threads still open and wake.
- [x] `add-user` then `set-password` for a second email, and sign in as that user from a second app install: the account panel shows the second email.

---

## Phase 2: Ownership of sandboxes and logins

Every sandbox, wake, lookup and login is scoped to the calling user.

### Changes

#### 1. Sandbox records keyed by owner and thread
**File**: `src/sandboxes.ts`
**Action**: modify
- `SandboxRecord` gets `owner: string` (a user id).
- Add a key helper:

```ts
export type Key = `${string}/${string}`;
export const keyOf = (owner: string, thread: string): Key => `${owner}/${thread}`;
export const recordKey = (record: Pick<SandboxRecord, "owner" | "thread">) => keyOf(record.owner, record.thread);
```

- `records`, `wakes` and `chains` are keyed by `Key`.
- `serial(key: Key, action)`.
- `forget(record)` deletes `recordKey(record)`.
- `load(ownerId: string)`: a record without `owner` gets `ownerId` and is saved (migration).
  `startServer` passes `users.owner().id`.
- New and changed signatures:

```ts
view(owner: string, thread: string): View;
awake(owner: string): { thread: string; origin: string; token: string }[]; // only that owner's
awakeRecords(owner?: string): SandboxRecord[];
record(owner: string, thread: string): SandboxRecord | undefined;
wake(owner: User, thread: string): Promise<View>;
ownedBy(owner: string): SandboxRecord[]; // every state, for user deletion
```

- `doWake(owner, thread)` stores `owner: owner.id` on a new record.
  It applies `this.logins.forUser(record.owner)` instead of the global logins.
- `init()` applies each awake record's owner logins.
- `byId` stays global, for proxying.

#### 2. Lifecycle by key
**File**: `src/lifecycle.ts`
**Action**: modify
- `retryAt` is keyed by `recordKey(record)`.
- `sweepAll` calls `serial(recordKey(record), ...)`.
- `archive(owner: string, thread: string)`, `restore(owner, thread)` and `remove(owner, thread)` use `keyOf(owner, thread)` and `this.sandboxes.record(owner, thread)`.
- Add `removeAll(owner: string): Promise<void>`, which removes every record from `ownedBy(owner)` through `remove`.
  It is used by user deletion in Phase 3.

#### 3. Sandbox contract
**File**: `src/contract/sandboxes.ts`
**Action**: modify
- The signature becomes `handleSandboxes(host, user: User, action, input)`.
- `awake` returns `host.sandboxes.awake(user.id)`.
- `wake` calls `host.sandboxes.wake(user, thread)`.
- `lookup`, `archive`, `restore` and `remove` pass `user.id`.

#### 4. Per-user logins
**File**: `src/logins.ts`
**Action**: modify
Replace the class `Logins` with `LoginStore` and `UserLogins`.

```ts
export class LoginStore {
  constructor(private readonly dataDir: string) {}
  /** Reads logins.key (created on first use) and migrates a legacy logins.json to `ownerId`. */
  async load(ownerId: string): Promise<void>;
  /** Loaded lazily from logins/<userId>.json; the same object for every call. */
  forUser(userId: string): Promise<UserLogins>;
  async drop(userId: string): Promise<void>; // deletes logins/<userId>.json
}
export class UserLogins {
  // put, get, remove and status, exactly as Logins today (src/logins.ts:139-166), saving to logins/<userId>.json
}
```

- Sealing uses the AAD `${userId}:${name}` in both `seal` and `open` (`src/logins.ts:100-124`).
- Migration in `load`: when `logins.json` exists, open each value with the old AAD (the name alone), and re-seal it into `logins/<ownerId>.json`.
  Then rename `logins.json` to `logins.json.migrated`.
  A value that does not open is dropped and logged as today (`src/logins.ts:71-74`).
- `CoreTarget` becomes `{ address?: string; port: number; token: string }`.
  Phase 6 uses `address`; until then it is undefined and means `127.0.0.1`.
- `applyLogins(target, logins: UserLogins, names?)`: the body is unchanged apart from the type.

#### 5. Logins contract
**File**: `src/contract/logins.ts`
**Action**: modify
- The signature becomes `handleLogins(host, user: User, input)`, with `const logins = await host.logins.forUser(user.id)`.
- An upload applies changed values only to `host.sandboxes.awakeRecords(user.id)`.

#### 6. Server wiring
**File**: `src/server.ts`, `src/context.ts`
**Action**: modify
- `Host.logins: LoginStore`.
- `startServer` loads users first, then `logins.load(users.owner().id)`.
- `sandboxes.load` and `sandboxes.init` get the owner id for migration.

#### 7. Tests
**Files**: `test/sandboxes.test.ts`, `test/wake.test.ts`, `test/logins.test.ts`, `test/lifecycle.test.ts`, `test/contract.test.ts`
**Action**: modify
- Existing tests run as `host.owner` and keep their assertions.
- New cases:
  - The owner and the member both wake thread `thr_same`: two records, two containers (`FakeDriver.sandboxes.size === 2`), and different tokens.
  - The member's `lookup`, `archive` and `remove` of the owner's thread see `new` and touch nothing: the owner's container stays running.
  - `awake` for each user lists only their own sandbox.
  - The member uploads a Claude login. The member's sandbox receives `/v1/accounts/claude/token` with the member's token, and the owner's sandbox receives nothing (`FakeDriver.posts`).
  - Migration: a data dir with a legacy `logins.json` and a record without `owner` loads, assigns both to the owner, and the owner's wake applies the old Claude login.
  - A sealed value copied from `logins/<a>.json` into `logins/<b>.json` does not open.

### Verification
#### Automated
- [x] `pnpm --filter @cloudroom/sandbox-host typecheck` passes
- [x] `pnpm --filter @cloudroom/sandbox-host test` passes, with the new cases
- [x] `pnpm --filter @cloudroom/sandbox-host build`, `pnpm exec oxfmt apps/sandbox-host --check` and `pnpm lint` pass

#### Manual
- [x] Two users on two Macs each start a Cloud thread. `docker ps` shows two `room-*` containers.
- [x] Inside each container, `/home/cloudroom-agent/.claude/.credentials.json` (or the file Core writes) belongs to that user's Claude account: run `claude /status` in each thread and compare.
- [x] The owner's pre-existing threads still open, and `logins.json.migrated` exists.

---

## Phase 3: Admin page, invites and roles

Users are managed from `/admin` without SSH.

### Changes

#### 1. Role policy
**File**: `src/admin/policy.ts`
**Action**: create

```ts
export type AdminAction =
  | "view-all" | "create" | "invite" | "promote" | "demote"
  | "disable" | "enable" | "delete" | "set-cap" | "set-domains" | "set-baseline";

/** The single role rule. The owner can never be the target of demote, disable or delete. */
export function can(actor: User, action: AdminAction, target?: User): boolean {
  if (actor.disabled) return false;
  if (target?.role === "owner" && ["demote", "disable", "delete", "invite"].includes(action)) {
    return action === "invite" && actor.role === "owner"; // the owner may make their own reset link
  }
  const staff = actor.role === "owner" || actor.role === "admin";
  switch (action) {
    case "set-domains": return staff || actor.id === target?.id;
    case "demote": return actor.role === "owner" && target?.role === "admin";
    case "promote": return staff && target?.role === "user";
    case "disable": case "enable": case "delete": case "invite":
      return actor.role === "owner" || (actor.role === "admin" && target?.role === "user");
    default: return staff; // view-all, create, set-cap, set-baseline
  }
}
```

#### 2. Sessions
**File**: `src/admin/session.ts`
**Action**: create

```ts
export type Session = { id: string; userId: string; csrf: string; expires: number };
export class Sessions {
  create(userId: string): Session; // 32-byte random id and csrf, 12 h TTL, in memory
  fromRequest(request: IncomingMessage): Session | null; // cookie sbx_admin, expiry checked
  end(id: string): void;
  endFor(userId: string): void; // on disable, delete or password change
}
export function sessionCookie(session: Session | null, secure: boolean): string;
```

- The cookie is `sbx_admin=<id>; Path=/; HttpOnly; SameSite=Strict; Max-Age=43200`, plus `; Secure` when `publicOrigin` is https.

#### 3. Invites
**File**: `src/invites.ts`
**Action**: create

```ts
type Invite = { tokenHash: string; userId: string; expires: number };
export class Invites {
  async load(): Promise<void>; // invites.json, expired entries dropped
  async issue(userId: string): Promise<string>; // 32-byte token, sha256 stored, 7 days; replaces the user's earlier invite
  find(token: string): Invite | null; // by sha256, constant-time, unexpired
  async use(token: string): Promise<string | null>; // deletes, returns userId
  async dropFor(userId: string): Promise<void>;
}
```

- Routes, served before `/api/desktop`, at `/invite/<64 hex>`:
  - GET shows a "Set your password" form: password and confirm, at least 8 characters.
  - POST checks the form, sets `passwordHash`, rotates `sandboxToken` (ending any old sign-in), and calls `invites.use`.
    It then shows "Your password is set. Sign in from the Cloudroom app with <email>."
  - An unknown or expired token gets a 404 page: "This invite link is not valid. Ask for a new one."
- An invite also works as a password reset: issuing one for an existing user does not clear their password until it is used.

#### 4. Admin pages
**File**: `src/admin/page.ts`
**Action**: create
- This file holds server-rendered HTML.
- It reuses the `escape` function and the page shell, with the CSP and headers from `src/desktop.ts:25-61`.
  Move those two functions into `src/html.ts` and import them from both files.
- `form-action` is `'self'`.
- Pages:
  - `GET /admin` without a session shows a login form (email, password).
  - `GET /admin` with a session shows the dashboard.
    A user who fails `can(actor, "view-all")` sees only their own panel.
  - Dashboard table, one row per user: email, role, status, awake count over cap (Phase 4), extra domains (Phase 6), and buttons allowed by `can()`.
  - "Add user" form: email and role (`user` or `admin` if `can(actor, "promote")`).
  - An invite link is shown once, in a notice after creation or after "New invite link".
  - "Change my password" form: current, new and confirm.

**File**: `src/admin/routes.ts`
**Action**: create

```ts
/** Handles /admin and /admin/*; returns false for other paths. */
export async function handleAdmin(host: Host, request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean>;
```

- `POST /admin/login`: wrong credentials sleep 1 s and re-render.
  Success creates a session and redirects 303 to `/admin`.
- `POST /admin/logout`.
- `POST /admin/users` (create).
- `POST /admin/users/<id>` with `op` set to one of `promote`, `demote`, `disable`, `enable`, `delete`, `invite`, `cap`, `domains`.
- `POST /admin/password`.
- Every POST:
  - Requires a session and a form field `csrf` equal to `session.csrf`, compared in constant time.
  - Otherwise it gets 403.
  - Forms are read with `readText(request, 16 * 1024)`.
  - `can()` is checked against the target user loaded fresh. A refusal gets 403 "Not allowed."
- Effects:
  - `disable`: set `disabled = true`, `rotateToken`, `sessions.endFor`, then `lifecycle.sleep(record, true)` for each of that user's awake records inside `serial(recordKey(record))`.
  - `enable`: set `disabled = false`.
  - `delete`: `lifecycle.removeAll(id)`, `logins.drop(id)`, `invites.dropFor(id)`, `sessions.endFor(id)`, `users.remove(user)`.
    Phase 5 adds removal of the config tar.
  - `cap`: an integer from 0 to 10, or empty for the default (Phase 4 uses it).
  - `domains`: Phase 6 adds it.
    Until then the op returns 404.
- Each successful POST redirects 303 to `/admin` with a one-time notice held in the session.

#### 5. Server wiring
**File**: `src/server.ts`
**Action**: modify
- In `route`, before the `/desktop` check:
  - `if (await handleAdmin(host, request, response, url)) return;`
  - `if (url.pathname.startsWith("/invite/")) return invite(host, request, response, url);`
- `Host` gets `sessions: Sessions` and `invites: Invites`, loaded in `startServer`.

#### 6. CLI
**File**: `src/main.ts`
**Action**: modify
`add-user` also prints the invite link `${publicOrigin}/invite/<token>`.

#### 7. Tests
**File**: `test/admin.test.ts`
**Action**: create
- A table test of `can()` covers every actor role against every target role and action.
  Expected values are written out in the test, so a policy change shows up as a diff.
- Over HTTP:
  - The owner logs in, creates `kid@example.invalid`, and the reply HTML holds an invite link.
  - GET of the link gives 200. POST with a password sets it, and a second POST gives 404.
  - The kid's desktop sign-in then works.
  - An admin cannot demote another admin (403).
  - Nobody can POST `demote`, `disable` or `delete` on the owner (403), including the owner.
  - A POST without `csrf`, or with the wrong one, gives 403.
  - A disabled user's desktop calls get `desktop_signed_out`, and their awake sandbox is stopped (`FakeDriver` status `stopped`).
  - Delete removes the user's containers (`FakeDriver.sandboxes`) and `logins/<id>.json`.
- A test with an expired invite: `Invites` with an injected clock, past 7 days, gives 404.

### Verification
#### Automated
- [x] `pnpm --filter @cloudroom/sandbox-host typecheck` passes
- [x] `pnpm --filter @cloudroom/sandbox-host test` passes, with `admin.test.ts`
- [x] `pnpm --filter @cloudroom/sandbox-host build`, `pnpm exec oxfmt apps/sandbox-host --check` and `pnpm lint` pass

#### Manual
- [x] In a browser on Tailscale, `https://sbx.buecrew.com/admin` shows the login page, and the owner logs in.
- [x] The owner creates a user and opens the invite link on another device. The user sets a password and signs in from their Cloudroom app.
- [x] The page looks clean at desktop and phone widths, with no overflow, aligned table columns, and readable contrast in the dark theme used by `/desktop`.

---

## Phase 4: Awake caps

Per-user and global limits are enforced at wake.

### Changes

#### 1. Config
**File**: `src/config.ts`
**Action**: modify
- Add `defaultAwakeCap: number`, default 2, an integer from 1 to 10.
- Add `memoryBudgetBytes: number`, default `3 * DEFAULTS.memoryBytes` (12 GiB), validated as at least `memoryBytes`.
- Export `globalCap = (config) => Math.floor(config.memoryBudgetBytes / config.memoryBytes)`.

#### 2. Capacity
**File**: `src/capacity.ts`
**Action**: create

```ts
export class Capacity {
  /** Wakes admitted but not yet awake; counted against the caps. */
  private readonly waking = new Set<Key>();
  private turn: Promise<void> = Promise.resolve();
  constructor(config: Config, sandboxes: Sandboxes, lifecycle: Lifecycle) {}

  capOf(user: User): number; // user.awakeCap ?? config.defaultAwakeCap

  /** Reserves a slot for `key` or throws 503 sandbox_full. Runs one admission at a time.
   *  At the user's cap it puts that user's least recently active other sandbox to sleep, if it drains. */
  admit(user: User, key: Key): Promise<() => void>; // the returned release() drops the reservation
}
```

- Inside `admit`, holding `turn`:
  - `mine` is `awakeRecords(user.id)` minus `key`, plus that user's `waking` entries.
  - `all` is every awake record plus every `waking` entry, minus `key`.
- If `all.length >= globalCap(config)`, throw `HttpError(503, "Every sandbox slot is in use. Try again soon.", "sandbox_full")`.
- While `mine.length >= capOf(user)`: walk the user's awake records sorted by `lastActive`, oldest first.
  For each, `await sandboxes.serial(recordKey(r), () => lifecycle.sleep(r, false))`.
  Stop at the first `true`.
  If none drains, throw `HttpError(503, "Your other cloud threads are busy. Close one, or try again soon.", "sandbox_full")`.
- Add `key` to `waking` and return `release`.
- A cap of 0 means the user may not wake any sandbox.
  This is checked before eviction, so nothing is put to sleep for nothing.

#### 3. Wake uses capacity
**File**: `src/sandboxes.ts`
**Action**: modify
- Constructor option `admit?: (user: User, key: Key) => Promise<() => void>`.
  `startServer` sets it after building `Lifecycle` and `Capacity`.
- `doWake`: after the fast path returns (an already awake sandbox needs no slot), call `const release = await this.admit?.(owner, key)`.
  Call `release()` in a `finally` around the slow path.
  Once the record is `awake` it counts through `awakeRecords`.

#### 4. Contract replies
**File**: `src/contract/sandboxes.ts`
**Action**: modify
- `usage`: `agents: awakeRecords(user.id).length`, `agents_limit: capacity.capOf(user)`.
- `mode`: keep `capacity: null`.
  The app's schema for that field was not traced, so it stays as it is.

#### 5. Admin page
**File**: `src/admin/page.ts`, `src/admin/routes.ts`
**Action**: modify
- Each row shows `awake n / cap`.
- The `cap` op saves `awakeCap`.
- The dashboard header shows `awake total / globalCap`.

#### 6. Tests
**File**: `test/capacity.test.ts`
**Action**: create
These use `FakeDriver`, with `memoryBytes` 1 GiB and `memoryBudgetBytes` 3 GiB, so the global cap is 3.
- A member with cap 2 wakes t1, t2 and t3. t1 is asleep (`FakeDriver` status `stopped`), and t2 and t3 are awake.
- With `drainAnswer = {drained: false}`, the third wake gets 503 `sandbox_full`, and t1 and t2 stay awake.
- The owner (cap 2) wakes 2 and the member wakes 1, so the global total is 3. The member's next wake gets `sandbox_full`.
- A cap of 0 gets `sandbox_full` and puts nothing to sleep.
- Two concurrent wakes at the last global slot: exactly one succeeds.
- The reply parses as the app's wait code. Through `SandboxDirectory` (as in `test/contract.test.ts:20-25`), `wake` raises a `CloudroomError` with `code === "sandbox_full"`.

### Verification
#### Automated
- [x] `pnpm --filter @cloudroom/sandbox-host typecheck` passes
- [x] `pnpm --filter @cloudroom/sandbox-host test` passes, with `capacity.test.ts`
- [x] `pnpm --filter @cloudroom/sandbox-host build`, `pnpm exec oxfmt apps/sandbox-host --check` and `pnpm lint` pass

#### Manual
- [x] Set your cap to 1 on the admin page. Open a second Cloud thread: the first sleeps (`docker ps`), and the second answers.
- [x] Set `memoryBudgetBytes` to one sandbox's worth and restart. A second user's thread shows the app's waiting state, then recovers within a minute of the first thread sleeping.
- [x] On the VM, `free -m` with 3 awake Kata sandboxes at `memoryBytes` 4 GiB. Record the used and available memory in `deploy/kata.md`, and set the production `memoryBudgetBytes` from it.

---

## Phase 5: Skills and CLAUDE.md sync

The app's `config` upload and push work, and each user's files reach only their own sandboxes.

### Changes

#### 1. Raw body reader
**File**: `src/http.ts`
**Action**: modify
Add `readBuffer(request, max): Promise<Buffer>`, the same loop as `readText` without decoding.
`readText` calls it.

#### 2. Tar validation
**File**: `src/config-tar.ts`
**Action**: create

```ts
/** The app's sync roots (gui/apps/server/src/services/cloudroom/sandboxes.ts:201,205). Keep in step. */
export const SKILL_ROOTS = [".agents/skills", ".claude/skills", ".codex/skills", ".pi/agent/skills", ".cloudroom/skills"];
export const INSTRUCTION_FILES = [".claude/CLAUDE.md", ".codex/AGENTS.md", ".pi/agent/AGENTS.md", ".config/opencode/AGENTS.md"];

export type TarEntry = { path: string; type: "file" | "dir" | "link"; size: number; link?: string };

/** Gunzips (at most 200 MiB out) and walks ustar headers. Throws HttpError 400 naming the first bad entry. */
export function readConfigTar(gz: Buffer): TarEntry[];
export const allowedPath = (path: string) =>
  INSTRUCTION_FILES.includes(path) ||
  SKILL_ROOTS.some((root) => path === root || path === `${root}/` || path.startsWith(`${root}/`));
```

- Each header is 512 bytes.
  Read `name` (0-100), `size` (124-136, octal), `typeflag` (156), `linkname` (157-257), `magic` (257-263) and `prefix` (345-500).
- Full path: `prefix ? prefix + "/" + name : name`, with a trailing `/` stripped for directories.
- Verify the header checksum: bytes 148-156 hold the octal sum of the header with that field read as spaces.
- Two zero blocks end the archive.
- An all-zero 1024-byte tar (the app's empty upload, `S:1109-1123`) is valid and has no entries.
- Accepted type flags:
  - `0` and `\0` are files.
  - `5` is a directory.
  - `1` is a hard link, whose `link` must also pass the path rules.
- Any other type flag (symlink `2`, pax `x` and `g`, GNU `L` and `K`) throws.
- Path rules:
  - Not absolute.
  - No `..` segment.
  - No empty segment.
  - No NUL character.
  - At most 4096 bytes.
  - `allowedPath(path)` must be true.
- The gunzip runs with `zlib.gunzipSync(gz, { maxOutputLength: 200 * 1024 * 1024 })`.

#### 3. Config store and apply
**File**: `src/config-sync.ts`
**Action**: create

```ts
export const CONFIG_LIMIT = 45 * 1024 * 1024; // the app's own cap (S:206)
export class ConfigStore {
  constructor(dataDir: string) {}
  /** Single use, 10 minutes, bound to the user. */
  issueUpload(userId: string): string;
  takeUpload(token: string): string | null; // userId
  async save(userId: string, gz: Buffer, entries: TarEntry[]): Promise<void>; // users/<id>/config.tgz and config.json {digest, files}
  async current(userId: string): Promise<{ gz: Buffer; digest: string; files: string[] } | null>;
  async drop(userId: string): Promise<void>;
}

const HOME = "/home/cloudroom-agent";
const STAGE = `${HOME}/.cache/sandbox-host/config.tgz`;
const LIST = `${HOME}/.cache/sandbox-host/config.list`;

/** Writes the user's tarball into an awake sandbox and unpacks it as the agent, removing files the last apply
 *  added that the new one lacks. Skipped when record.configDigest already matches. */
export async function applyConfig(driver: Driver, record: SandboxRecord, config: { gz: Buffer; digest: string; files: string[] }): Promise<void>;
```

- `digest` is the sha256 hex of `gz`.
- `files` holds entry paths of type `file` or `link`.
- `applyConfig` steps:
  1. `driver.readFile(name, LIST)` gives the old list, or empty.
     Only lines passing `allowedPath` and the path rules are kept, because the file sits in the agent-writable home.
  2. `stale = old - new`.
  3. `driver.writeFiles(name, [{ path: STAGE, content: gz, mode: 0o600, owner: "cloudroom-agent:cloudroom-agent" }])`.
  4. `driver.exec(name, script)` as the agent, not root.
     `stale` paths are passed after `--` in batches of 200, each single-quoted (they passed the path rules, so they hold no quote).

     ```bash
     set -e; cd ~
     rm -f -- <stale...>
     tar -xzf .cache/sandbox-host/config.tgz --no-same-owner --no-same-permissions --delay-directory-restore
     printf '%s\n' <new files...> > .cache/sandbox-host/config.list   # written by a second writeFiles when long
     rm -f .cache/sandbox-host/config.tgz
     ```

     Write `config.list` through `writeFiles` with owner `cloudroom-agent:cloudroom-agent`, not `printf`, to avoid argument limits.
  5. Empty directories left by removed skills are removed with `find <root> -type d -empty -delete` for each `SKILL_ROOTS` root that exists.
  6. Set `record.configDigest = digest` and save.
- `SandboxRecord` gets `configDigest?: string`.
- A non-zero exit throws `Error("Config apply failed: <first 300 chars>")`.
  Callers log it as `{config_apply_failed: thread}` and do not fail the wake.

#### 4. Contract handler
**File**: `src/contract/config.ts`
**Action**: create

```ts
export async function handleConfig(host: Host, user: User, input: Record<string, unknown>): Promise<unknown> {
  switch (input.action) {
    case "upload": // `computer` and `claim` are accepted and ignored: every computer of a user uploads to the same place
      return { url: `${host.config.publicOrigin}/upload/${host.configs.issueUpload(user.id)}` };
    case "push": {
      const current = await host.configs.current(user.id);
      const records = host.sandboxes.awakeRecords(user.id);
      if (current) for (const record of records) void host.sandboxes.serial(recordKey(record), () =>
        record.state === "awake" ? applyConfig(host.driver, record, current) : Promise.resolve()).catch(logConfigFailure(record));
      return { pushed: records.length };
    }
    default:
      throw new HttpError(404, "Not supported by sandbox-host", "not_supported");
  }
}
```

The reply `{url}` matches the app's `configUploadReplySchema` second branch (`S:799-802`).
`skipped` and `owner` are never sent.

#### 5. Upload route
**File**: `src/server.ts`
**Action**: modify
- Before the POST-only check: `PUT /upload/<64 hex>`.
  - It is unauthenticated, since the app sends no Authorization header (`S:2872`).
  - `takeUpload(token)`, or 404.
  - `readBuffer(request, CONFIG_LIMIT)`, which gives 413 past the limit.
  - `readConfigTar(body)`, which gives 400 on a bad entry.
  - `configs.save(userId, body, entries)`.
  - Reply 200 `{}`.
- Route `config` to `handleConfig(host, user, input)`.
- `Host` gets `configs: ConfigStore` and `driver: Driver`.

#### 6. Apply on wake
**File**: `src/sandboxes.ts`
**Action**: modify
In `doWake`, after `applyLogins` and before `record.state = "awake"`, read the owner's config with `configs.current(owner.id)`.
When present, apply it in a `try`, logging `{config_apply_failed}` on error.
The `configDigest` check skips unchanged configs, so a resume costs one `readFile` at most.

#### 7. User deletion
**File**: `src/admin/routes.ts`
**Action**: modify
`delete` also calls `configs.drop(id)`.

#### 8. Tests
**File**: `test/config-sync.test.ts`
**Action**: create
- `readConfigTar`, with archives built in the test using `tar` (`spawnSync("tar", ["-czf", ...])`) and a small ustar writer helper for bad cases:
  - Accepts `.claude/CLAUDE.md` and `.claude/skills/a/SKILL.md`.
  - Accepts the 1024-zero-byte empty tar.
  - Rejects `../x`, `/etc/passwd`, `.ssh/id_rsa`, and a symlink entry.
  - Rejects a hard link whose target is `.ssh/x`.
  - Rejects a bad checksum.
- Contract through the app's own code:
  - Set `process.env.HOME` to a temp dir holding `.claude/CLAUDE.md` and `.claude/skills/demo/SKILL.md`.
  - Run `new SandboxDirectory(...).copyMacConfig(() => true, true)` against the host as the member.
  - It resolves without error, which proves the reply parsed with `configUploadReplySchema` and the PUT returned 200.
  - The member's awake `FakeDriver` sandbox got a `writeFiles` for `STAGE` and an exec containing `tar -xzf`.
  - The owner's sandbox got neither.
- A sleeping member sandbox gets the apply on its next wake.
  A second wake with the same digest does not write `STAGE` again.
- The upload token is single use: a second PUT gives 404.
  A PUT over 45 MiB gives 413.
- On a second upload without `demo`, the exec removes `.claude/skills/demo/SKILL.md`.
  `FakeDriver.readFile(LIST)` returns the old list through the files map.

### Verification
#### Automated
- [x] `pnpm --filter @cloudroom/sandbox-host typecheck` passes
- [x] `pnpm --filter @cloudroom/sandbox-host test` passes, with `config-sync.test.ts`
- [x] `pnpm --filter @cloudroom/sandbox-host build`, `pnpm exec oxfmt apps/sandbox-host --check` and `pnpm lint` pass
- [x] `SANDBOX_HOST_TEST_DRIVER=kata pnpm --filter @cloudroom/sandbox-host test` passes on the VM (real `tar` inside a Kata sandbox)

#### Manual
- [x] The Mac app's log no longer shows "Skills could not be copied to cloud sandboxes".
- [x] In a new Cloud thread, `ls ~/.claude/skills` shows your skills, and `cat ~/.claude/CLAUDE.md` matches the Mac file.
- [x] Delete a test skill on the Mac and wait 60 s. It disappears from an awake thread's `~/.claude/skills`.
- [x] A second user's thread shows their own skills, not yours.

---

## Phase 6: Network isolation and egress allowlist

Sandboxes have no route out except the allowlist proxy.
This phase starts only after Phase 0 passed under Kata, or after the user decided on its result.

### Changes

#### 1. Config
**File**: `src/config.ts`
**Action**: modify

```ts
/** Isolated sandbox network and its egress proxy. Unset: sandboxes use Docker's default bridge, unrestricted. */
network?: { name: string; subnet: string; egressPort: number };
```

- `name` must match `^[a-z0-9-]{1,32}$`.
- `subnet` must be an IPv4 CIDR from `/16` to `/28`.
- `egressPort` must be from 1024 to 65535.
- The production value is `{ "name": "sandbox-net", "subnet": "172.30.0.0/24", "egressPort": 3128 }`.

#### 2. Driver interface
**File**: `src/driver/index.ts`
**Action**: modify

```ts
export type Endpoint = { address: string; port: number };
export type CreateOpts = { /* existing */ network?: string; binds?: string[] /* Phase 7 */ };
export interface Driver {
  // start now returns where Core answers: the loopback and published port, or the container's network address and 9840.
  start(name: string): Promise<Endpoint>;
  /** Creates the internal network if missing and returns its gateway; refuses an existing one that is not internal with ICC off. */
  ensureNetwork(name: string, subnet: string): Promise<{ gateway: string }>;
  /** Moves a stopped sandbox onto `network`, off every other. False when the runtime cannot. */
  joinOnly(name: string, network: string): Promise<boolean>;
  networksOf(name: string): Promise<string[]>;
}
```

#### 3. Docker driver
**File**: `src/driver/docker.ts`
**Action**: modify
- `ensureNetwork`:
  - `GET /networks/<name>`. On 404, `POST /networks/create` with:

    ```json
    {"Name": name, "Driver": "bridge", "Internal": true, "CheckDuplicate": true,
     "IPAM": {"Config": [{"Subnet": subnet}]},
     "Options": {"com.docker.network.bridge.enable_icc": "false"},
     "Labels": {"cloudroom.sandbox": "true"}}
    ```

  - On an existing network, check `Internal === true` and `Options["com.docker.network.bridge.enable_icc"] === "false"`.
    If either fails, throw `Error("Network <name> exists but is not isolated; remove it or pick another name")`.
  - Return `IPAM.Config[0].Gateway`.
- `create` with `opts.network`:
  - `HostConfig.NetworkMode = opts.network`.
  - No `ExposedPorts`, no `PortBindings`, label `cloudroom.port` set to `"0"`.
  - Skip `freePort`.
- `start`:
  - Inspect gains `NetworkSettings.Networks`.
  - When the label port is `0`, return `{ address: Networks[<the one network>].IPAddress, port: 9840 }` after start (re-inspect after start; the IP is assigned then).
  - Otherwise return `{ address: "127.0.0.1", port }`.
  - The port-retry path passes `network` through.
- `joinOnly`: for each current network other than `network`, `POST /networks/<n>/disconnect {Container: name}`.
  Then `POST /networks/<network>/connect {Container: name}`.
  Return false on any non-2xx and log it.
- `networksOf`: `Object.keys(inspect.NetworkSettings.Networks)`.

#### 4. Core address everywhere
**Files**: `src/sandboxes.ts`, `src/lifecycle.ts`, `src/proxy.ts`, `src/logins.ts`
**Action**: modify
- `SandboxRecord` gets `address?: string` (unset means `127.0.0.1`) and `legacy?: boolean`.
- New helper in `src/sandboxes.ts`: `export const coreOrigin = (r: { address?: string; port: number }) => \`http://${r.address ?? "127.0.0.1"}:${r.port}\``.
- Replace the literals:
  - `src/sandboxes.ts:445` (`ready`) takes the record and uses `coreOrigin`.
    `waitReady` follows.
  - `src/lifecycle.ts:119` (`drain`) uses `coreOrigin(record)`.
  - `src/logins.ts:210` uses `coreOrigin(target)`.
  - `src/proxy.ts:133-139` uses `host: record.address ?? "127.0.0.1"` and the `host` header `${address}:${port}`.
  - `src/proxy.ts:173,180` (`connect(record.port, record.address ?? "127.0.0.1")`) gets the same Host rewrite.
- `origin()` for http `publicOrigin` (tests) stays `http://127.0.0.1:${port}` for loopback records.
  For network records it becomes `coreOrigin(record)`.
- `doWake`:
  - Pass `network: config.network?.name` to `create`.
  - Before `driver.start`, when `config.network` is set and the container existed (`!created`), call `networksOf(name)`.
    If it is not exactly `[network]`, and the container is not running, call `joinOnly`.
    A false result sets `record.legacy = true` and logs `{legacy_network: thread}`.
  - Store `record.address` and `record.port` from the returned `Endpoint`.

#### 5. Proxy environment for agents
**File**: `src/sandboxes.ts`
**Action**: modify
- In `configure()`, parse `CLOUDROOM_STATE_DIR` from the `image.env` text already read there.
  Store it in the record as `stateDir` (default `/var/lib/cloudroom/state`, from `coreEnv`).
- On every wake with `config.network` set, before `START`, write the environment file:

  ```ts
  { path: `${stateDir}/environment`, mode: 0o600, owner: "cloudroom-agent:cloudroom-agent",
    content: Buffer.from([
      `HTTP_PROXY=http://${gateway}:${egressPort}`, `HTTPS_PROXY=http://${gateway}:${egressPort}`,
      `http_proxy=http://${gateway}:${egressPort}`, `https_proxy=http://${gateway}:${egressPort}`,
      "NO_PROXY=localhost,127.0.0.1,::1", "no_proxy=localhost,127.0.0.1,::1", "NODE_USE_ENV_PROXY=1",
    ].join("\n") + "\n") }
  ```

  Core reads that file at every agent start (`core/src/runtime/mod.rs:1465-1476`).
- The gateway comes from `ensureNetwork`, called once in `Sandboxes.init()` and kept on the instance.

#### 6. Egress policy
**File**: `src/egress/policy.ts`
**Action**: create

```ts
export const BASELINE = [
  "api.anthropic.com", "claude.ai", "claude.com", "platform.claude.com", "sso.claude.com",
  "downloads.claude.ai", "mcp-proxy.anthropic.com", "storage.googleapis.com",
  "registry.npmjs.org", "github.com", "api.github.com", "raw.githubusercontent.com",
  "codeload.github.com", "objects.githubusercontent.com",
  "pypi.org", "files.pythonhosted.org", "nodejs.org",
  "api.openai.com", "auth.openai.com", "chatgpt.com",
];
export const PATTERN = /^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
export class Policy {
  constructor(dataDir: string) {}
  async load(): Promise<void>; // policy.json {version:1, baseline}; BASELINE when missing
  baseline(): string[];
  async setBaseline(list: string[]): Promise<void>; // each must match PATTERN, at most 500
  allowed(user: User, host: string): boolean; // baseline plus user.extraDomains
}
export function matches(pattern: string, host: string): boolean; // exact, or "*.x.y" for any subdomain of x.y (not x.y itself)
export function parseDomains(text: string): string[]; // one per line or comma, trimmed, lowercased, deduplicated; throws HttpError 400 naming a bad one
```

The baseline starts from the Claude Code network page (research Q8), plus package registries and the Codex hosts.
Admins change it on the admin page.

#### 7. Egress proxy
**File**: `src/egress/proxy.ts`
**Action**: create

```ts
export class EgressProxy {
  constructor(private readonly lookupOwner: (sourceIp: string) => User | null, private readonly policy: Policy,
              private readonly blocked: BlockLog, private readonly resolve = dnsLookupAll) {}
  listen(address: string, port: number): Promise<void>;
  close(): Promise<void>;
}
export function isPublic(ip: string): boolean; // net.BlockList of the refused ranges
```

- `lookupOwner` finds the awake record whose `address` equals the source IP (IPv4-mapped prefix stripped), then its user.
  None, or a disabled user, gets 403.
- CONNECT `host:port`:
  - The port must be 443.
  - The host must match `PATTERN` with no wildcard, and IP literals are refused.
  - `policy.allowed(user, host)` must be true.
  - Resolve with `dns.promises.lookup(host, { all: true })` and keep only addresses where `isPublic` is true.
  - None left means 403 with reason `private`.
  - Dial the first address, falling back to the next on error, with a 10 s connect timeout.
  - Reply `HTTP/1.1 200 Connection Established\r\n\r\n`, then pipe both ways.
- Plain HTTP (absolute-form `http://host[:80]/path`):
  - Apply the same checks with port 80.
  - Forward with `http.request({ host: ip, port: 80, path, method, headers })`.
    `Host` is kept, and `proxy-*` and hop-by-hop headers are dropped (reuse `endToEnd` from `src/proxy.ts:86-99`; export it).
- Refusals answer 403 with the body `sandbox-host: <host> is not on your allowlist`.
  Each one appends `{at, host, port, reason}` to `blocked`.
- Decision 11: a host that matches the user's `extraDomains` (not the baseline) may resolve into `100.64.0.0/10`.
  `Policy` gets `allowedTailnet(user, host)`, and `EgressProxy` filters with `isPublic(ip) || (isTailnet(ip) && allowedTailnet(user, host))`.
  Add a unit test for it: allowed for an extra domain, refused for a baseline host and for another user.
- Refused ranges (`isPublic` is false for these):
  - IPv4: `0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10`, `127.0.0.0/8`, `169.254.0.0/16`, `172.16.0.0/12`, `192.0.0.0/24`, `192.168.0.0/16`, `198.18.0.0/15`, `224.0.0.0/4`, `240.0.0.0/4`.
  - IPv6: `::/128`, `::1/128`, `fc00::/7`, `fe80::/10`, `ff00::/8`.
  - IPv4-mapped IPv6 is checked as IPv4.
- Not logged: paths, queries, headers.

**File**: `src/egress/blocked.ts`
**Action**: create
`BlockLog` is an in-memory ring of 200 entries per user, with `add(userId, entry)` and `recent(userId)`.

#### 8. Wiring
**File**: `src/server.ts`
**Action**: modify
- When `config.network` is set and `mode === "sandboxes"`:
  - `const { gateway } = await driver.ensureNetwork(...)`.
  - Build `Policy` and `BlockLog`.
  - `new EgressProxy(ip => ..., policy, blocked).listen(gateway, config.network.egressPort)`.
  - Close it in `close()`.
- `Host` gets `policy` and `blocked`.

#### 9. Admin page
**Files**: `src/admin/page.ts`, `src/admin/routes.ts`
**Action**: modify
- The `domains` op is a textarea of the user's extra domains, allowed by `can(actor, "set-domains", target)`, so users can edit their own.
  It is saved with `parseDomains`, at most 100 per user.
- A "Baseline" section is shown to staff, with op `POST /admin/baseline`, allowed by `can(actor, "set-baseline")`.
- A "Recently blocked" list per user shows the last 20 hosts with counts.
  Each entry has an "Allow" button posting the host to that user's extras, when allowed.
- Records with `legacy` are shown as "unrestricted (made before isolation)", with a remove button for the owner.

#### 10. Deploy
**File**: `deploy/README.md`
**Action**: modify
- Add the `network` block to the example `config.json`.
- Note that the egress proxy listens on the network's gateway, with no firewall change needed on the VM.
  Phase 0 confirmed it reachable from sandboxes.
- The `sandbox-host.service` needs no change: binding to a bridge address needs no capability, because the port is at least 1024.

#### 11. Tests
**File**: `test/egress.test.ts`
**Action**: create
These are unit tests with no Docker:
- `matches`: `*.github.com` matches `api.github.com` but not `github.com` or `evilgithub.com`. Exact patterns match exactly.
- `isPublic`: false for each refused range example (`10.10.10.10`, `100.100.1.1`, `169.254.169.254`, `::ffff:192.168.1.5`, `fe80::1`), true for `1.1.1.1` and `2606:4700::1111`.
- The proxy on `127.0.0.1:0`, with `lookupOwner` returning the member for `127.0.0.1`, and an injected `resolve`:
  - CONNECT to an allowed host whose resolver returns a local test TLS-less TCP echo server address.
    The test injects `isPublic` as `() => true` for this case only.
    The CONNECT gets 200, and the bytes echo.
  - CONNECT to an unlisted host gets 403, with a `blocked` entry.
  - CONNECT to an allowed host resolving to `10.0.0.5` gets 403 with reason `private`.
  - CONNECT to port 22 gets 403.
  - A request from an unknown source gets 403.
  - An extra domain added to the member allows the host without restarting the proxy.
- `parseDomains` rejects `http://x.com`, `*.com` and `1.2.3.4`.

**File**: `test/driver.test.ts`
**Action**: modify, real Docker, skipped without a socket
- `ensureNetwork` creates an internal network with ICC off, and is idempotent.
  An existing non-internal network of the same name is refused.
- A sandbox created with `network` starts, and `start` returns its network address with port 9840.
  `curl http://<address>:9840/v1/health` from the test process answers.
- From inside the sandbox:
  - `curl -sS -m 5 https://example.com` fails (no route).
  - `curl -sS -m 10 -x http://<gateway>:<port> https://api.github.com/zen` succeeds once the test proxy allows `api.github.com`.
  - `curl -x ... https://example.com` gets 403.
  - `bash -c '</dev/tcp/<other sandbox ip>/9840'` fails.
  - `bash -c '</dev/tcp/10.10.10.10/53'` fails.

### Verification
#### Automated
- [x] `pnpm --filter @cloudroom/sandbox-host typecheck` passes
- [x] `pnpm --filter @cloudroom/sandbox-host test` passes, with `egress.test.ts`, and on the VM the network cases in `driver.test.ts`
- [ ] `SANDBOX_HOST_TEST_DRIVER=kata pnpm --filter @cloudroom/sandbox-host test` passes on the VM (skipped by the user: the VM has no repo or pnpm; `driver.test.ts` ran on the VM under runc and Kata)
- [x] `pnpm --filter @cloudroom/sandbox-host build`, `pnpm exec oxfmt apps/sandbox-host --check` and `pnpm lint` pass

#### Manual
- [x] With the `network` block set and Kata, a new Cloud thread completes a Claude Code turn that runs `npm view left-pad version`.
- [x] In that thread, `curl https://example.com` fails, and the admin page lists `example.com` under "Recently blocked".
- [x] Press "Allow" for `example.com`. Without restarting anything, `curl https://example.com` in the same thread works.
- [ ] In the thread, `curl -m 5 http://10.10.10.10` and `ping -c1 -W2 <the other user's sandbox ip>` fail. (10.10.10.10 confirmed unreachable; other-sandbox check skipped by the user, covered by the VM driver test.)
- [x] A Mac preview of a dev server in the thread still opens: the preview path is inbound through the proxy in `src/proxy.ts`, not egress.
- [x] An existing owner thread made before this phase wakes. It is either moved onto the network (`docker inspect` shows only `sandbox-net`) or shown as legacy on the admin page.

---

## Phase 7: Read-only shared folders

Host folders appear read-only at `/shared/<name>` in new sandboxes.

### Changes

#### 1. Config
**File**: `src/config.ts`
**Action**: modify

```ts
/** Host folders every new sandbox sees read-only at /shared/<name>. */
shares: { name: string; hostPath: string }[]; // DEFAULTS.shares = []
```

- `name` must match `^[a-z0-9-]{1,32}$` and be unique.
- `hostPath` must be absolute, contain no `..`, and must not contain `:` or `,` (the Docker bind syntax).
- `startServer` checks that each `hostPath` is an existing directory and exits with `config.shares[i].hostPath: not a folder` if not.

#### 2. Driver binds
**File**: `src/driver/docker.ts`
**Action**: modify
- `create` adds `HostConfig.Binds = opts.binds` when non-empty.
- Every bind string must end in `:ro`.
  `create` throws on any other.
- The start-retry path re-reads `HostConfig.Binds` from the inspect and passes it on.

#### 3. Wake passes binds
**File**: `src/sandboxes.ts`
**Action**: modify
`create` options get `binds: config.shares.map(s => \`${s.hostPath}:/shared/${s.name}:ro\`)`.
Existing containers keep the binds they were created with.

#### 4. Admin page
**File**: `src/admin/page.ts`
**Action**: modify
A read-only "Shared folders" list shows name to `/shared/<name>`, so users know where to look.

#### 5. Deploy guide
**File**: `deploy/shares.md`
**Action**: create
Steps on the Proxmox host:
1. Datacenter, Directory Mappings: add a mapping per shared folder (for example `photos` to `/mnt/pool/photos`).
2. VM `cloudroom-pve`, Hardware, Add Virtiofs: pick the mapping.
   Set it read-only where the Proxmox version offers it.
   Otherwise rely on the guest mount and Docker `:ro`.
3. In the VM, add `/etc/fstab` entries: `photos /srv/shared/photos virtiofs ro,nofail 0 0`.
   Then run `mount -a`.
4. Make the files readable by uid 1000 (the agent): `ls -ln /srv/shared/photos`.
   If they are not world-readable, mount with an idmapped mount or adjust group read on the host.
   Never make them writable.
5. Add `"shares": [{"name": "photos", "hostPath": "/srv/shared/photos"}]` to `config.json` and restart sandbox-host.
6. Existing threads see shares only after their sandbox is removed and made again.
   The steps for this are to archive the thread, then remove it from the app.
   New threads see them at once.

Also state that the writable inbox share is never listed here.

#### 6. Tests
**File**: `test/driver.test.ts`
**Action**: modify, real Docker
- With a temp host folder holding `a.txt`, a sandbox created with `binds: [\`${dir}:/shared/t:ro\`]` can `cat /shared/t/a.txt` as `cloudroom-agent`.
- As `cloudroom-agent` and as root, `touch /shared/t/b`, `rm /shared/t/a.txt` and `echo x > /shared/t/a.txt` fail.
- `create` with a bind not ending in `:ro` throws.

**File**: `test/sandboxes.test.ts`
**Action**: modify
A config with one share gives `FakeDriver` a `create` with the matching `binds`.
To support this, record `opts` in `FakeDriver.create`.

### Verification
#### Automated
- [x] `pnpm --filter @cloudroom/sandbox-host typecheck` passes
- [x] `pnpm --filter @cloudroom/sandbox-host test` passes, and on the VM the bind cases in `driver.test.ts`
- [ ] `SANDBOX_HOST_TEST_DRIVER=kata pnpm --filter @cloudroom/sandbox-host test` passes on the VM (skipped by the user: the VM has no repo or pnpm; `driver.test.ts` ran on the VM under runc and Kata)
- [x] `pnpm --filter @cloudroom/sandbox-host build`, `pnpm exec oxfmt apps/sandbox-host --check` and `pnpm lint` pass

#### Manual
- [x] Follow `deploy/shares.md` for one real folder.
- [x] In a new Kata thread, `ls /shared/<name>` lists the files.
- [x] `touch`, `rm` and `echo >` fail with "Read-only file system".
- [x] The thread keeps working afterwards, so Core's storage policy did not object to the mount.

---

## Phase 8: Family setup guide and acceptance

The family can onboard from a single document.

### Changes

#### 1. Guide
**File**: `deploy/family-setup.md`
**Action**: create
One sentence per line, no em dashes.
Sections:
1. **What you get:** your own Cloudroom sign-in, your own cloud threads, your own Claude login, and web access limited to an allowlist.
2. **Before you start (Fred):**
   - The Tailscale admin console, DNS: add a split DNS nameserver `10.10.10.10` (Pi-hole) restricted to the domain `sbx.buecrew.com`.
   - Check that Pi-hole has local DNS records for `sbx.buecrew.com` and `*.sbx.buecrew.com` pointing to the Caddy host.
   - Each person must be in the tailnet, and the Caddy `remote_ip` list must include `100.64.0.0/10`.
3. **Accept your invite:** open the link on a device on Tailscale and set a password.
4. **Mac:**
   - Install Cloudroom.
   - In Terminal, run `launchctl setenv CLOUDROOM_WEBSITE_URL https://sbx.buecrew.com`.
   - Quit Cloudroom fully (Cmd-Q), then open it again.
   - In Settings, Account, sign out if signed in, then "Sign in to Cloudroom" with your email and password.
   - The value lasts until logout. To keep it across restarts, add a LaunchAgent plist that runs the same `launchctl setenv` at login.
5. **Windows:**
   - In PowerShell, run `setx CLOUDROOM_WEBSITE_URL https://sbx.buecrew.com`.
   - Quit Cloudroom from the tray, then open it again. A sign-out and sign-in is needed if you were signed in before.
   - `setx` persists for your Windows user.
6. **Check it worked:** the account panel shows your email, and a new Cloud thread answers.
7. **Claude login:** in Settings, Agents, connect Claude with your own subscription. Never use someone else's.
8. **When a website is blocked:** the agent says the connection was refused. Open `https://sbx.buecrew.com/admin`, sign in, find the host under "Recently blocked", and press "Allow".
9. **Limits:** you can have N threads awake at once (your cap). Older idle ones sleep to make room.
10. **Troubleshooting:**
    - "Signed out" means sign in again.
    - "Every sandbox slot is in use" means wait a minute.
    - If `sbx.buecrew.com` does not resolve, check that Tailscale is connected and "Use Tailscale DNS" is on.

#### 2. README link
**File**: `deploy/README.md`
**Action**: modify
Add a "Family" section linking `family-setup.md` and `shares.md`, and mention the invite flow.

### Verification
#### Automated
- [x] `pnpm exec oxfmt apps/sandbox-host --check` passes (Markdown included if oxfmt covers it; otherwise `markdownlint` is not required)
- [x] `grep -n $'—' apps/sandbox-host/deploy/*.md` (the em dash) prints nothing

#### Manual
- [x] Two family members at the same time, one on a Mac and one on Windows, both on Tailscale and away from the home Wi-Fi, follow only the guide.
  Each signs in, connects their own Claude, and runs a thread that edits a file and runs `npm view left-pad version`.
- [x] Each sees only their own threads and skills.
  Neither can reach `http://10.10.10.10` from a thread.
- [x] Note every place the guide was unclear and fix it in the same phase.

---

## Testing Checkpoints

- **After P0:** `docs/network-spike.md` records runc and Kata results, and any change to decision 8 is made.
- **After P1:** users sign in separately. The owner's id, threads and data survive the upgrade.
- **After P2:** sandboxes and logins are per user, including for the same thread id. Legacy files are migrated.
- **After P3:** users are created and managed from `/admin`, invites work once, and the owner is untouchable.
- **After P4:** per-user and global caps hold, and `sandbox_full` reaches the app as a wait.
- **After P5:** skills and CLAUDE.md sync from the app, per user, and the 404 is gone.
- **After P6:** sandboxes reach only allowlisted hosts through the proxy, never each other or the LAN, and allowlists change live.
- **After P7:** read-only shares are visible and cannot be changed.
- **After P8:** two real users on a Mac and on Windows onboard from the guide alone.
